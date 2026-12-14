//! Agent-local custom MCP routes. Credentials stay in this module.
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use tokio::sync::{watch, Mutex, RwLock};
use uuid::Uuid;

use super::{
    public_transport::PublicTransportOptions,
    stdio::bridge::{classify, MessageKind},
};
use crate::{
    engine::SignalSender,
    redaction::Redactor,
    types::{AgentId, McpCallStatus, McpCredentialsStaleReason, McpUpstreamServer, Signal},
};
use serde_json::Value;

const REFRESH_WAIT: Duration = Duration::from_secs(15);
/// Cap on the recorded `ExternalMcpCall.error` text.
pub(super) const CALL_ERROR_BYTES: usize = 4096;
/// Cap on the stdio server-log block, header and separators included.
pub(super) const DIAGNOSTICS_BYTES: usize = 2048;
/// Buffer cap for one observed HTTP JSON body or one SSE line/event.
const OBSERVED_BODY_BYTES: usize = 1024 * 1024;

#[derive(Clone)]
pub struct DirectMcpConfig {
    pub execution_generation: u64,
    pub spawn_incarnation_id: Uuid,
    pub revision: u64,
    pub servers: HashMap<String, McpUpstreamServer>,
    pub signals: SignalSender,
    pub transport: PublicTransportOptions,
    pub stdio_launchers: crate::ws_client::StdioMcpLaunchers,
}

#[derive(Clone)]
struct Route {
    alias: String,
    server: McpUpstreamServer,
    cancelled: watch::Sender<bool>,
    stdio: Option<Arc<super::stdio::StdioRoute>>,
}
struct Routes {
    revision: u64,
    by_id: HashMap<String, Route>,
    tombstones: HashSet<String>,
}
pub(super) struct DirectRoutes {
    agent_id: AgentId,
    generation: u64,
    incarnation: Uuid,
    routes: RwLock<Routes>,
    changed: watch::Sender<u64>,
    stop: watch::Sender<bool>,
    stale_revisions: Mutex<HashMap<String, u64>>,
    signals: SignalSender,
    transport: PublicTransportOptions,
    launch_context: Arc<super::stdio::LaunchContextSlot>,
    stdio_launchers: crate::ws_client::StdioMcpLaunchers,
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn upstream_headers(
    server: &crate::types::McpHttpUpstreamServer,
    incoming: &HeaderMap,
) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    for name in [
        "content-type",
        "accept",
        "mcp-session-id",
        "mcp-protocol-version",
        "last-event-id",
    ] {
        if let Some(value) = incoming.get(name) {
            headers.insert(HeaderName::from_static(name), value.clone());
        }
    }
    let auth = &server.auth;
    if auth.bearer.is_some() && auth.oauth_access.is_some() {
        return Err("ambiguous MCP authorization".into());
    }
    let token = auth.oauth_access.as_ref().or(auth.bearer.as_ref());
    for (name, value) in &auth.headers {
        let name =
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| "invalid MCP header name")?;
        if matches!(
            name.as_str(),
            "host"
                | "connection"
                | "content-length"
                | "transfer-encoding"
                | "upgrade"
                | "trailer"
                | "te"
                | "proxy-authorization"
                | "proxy-authenticate"
        ) || name.as_str().starts_with("x-unc-")
            || name == axum::http::header::AUTHORIZATION && token.is_some()
        {
            return Err("reserved MCP upstream header".into());
        }
        let value =
            HeaderValue::from_str(value.as_str()).map_err(|_| "invalid MCP header value")?;
        headers.insert(name, value);
    }
    if let Some(token) = token {
        headers.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", token.as_str()))
                .map_err(|_| "invalid MCP bearer")?,
        );
    }
    Ok(headers)
}
fn validate_servers(servers: &HashMap<String, McpUpstreamServer>) -> Result<(), String> {
    let mut ids = HashSet::new();
    for (alias, server) in servers {
        if alias.is_empty()
            || alias == "unc"
            || !safe_id(server.integration_id())
            || !ids.insert(server.integration_id())
        {
            return Err("invalid or duplicate MCP integration".into());
        }
        let server = match server {
            McpUpstreamServer::Http(server) => server,
            McpUpstreamServer::Stdio(server) => {
                server.validate()?;
                continue;
            }
        };
        crate::kbs::envelope::canonical_server_url(&server.url)?;
        let mut names = HashSet::new();
        for name in server.auth.headers.keys() {
            if !names.insert(name.to_ascii_lowercase()) {
                return Err("duplicate MCP upstream header".into());
            }
        }
        if server.auth.oauth_access.is_some()
            && server
                .auth
                .credential_revision
                .is_none_or(|r| r > 9_007_199_254_740_991)
        {
            return Err("OAuth MCP credentials require credentialRevision".into());
        }
        if let Some(expiry) = &server.auth.oauth_expires_at {
            chrono::DateTime::parse_from_rfc3339(expiry).map_err(|_| "invalid MCP OAuth expiry")?;
        }
        upstream_headers(server, &HeaderMap::new())?;
    }
    Ok(())
}

impl DirectRoutes {
    pub(super) fn new(agent_id: AgentId, config: DirectMcpConfig) -> Result<Arc<Self>, String> {
        if config.execution_generation > 9_007_199_254_740_991 || config.revision == 0 {
            return Err("direct MCP requires execution identity and revision".into());
        }
        validate_servers(&config.servers)?;
        let launch_context = Arc::new(super::stdio::LaunchContextSlot::default());
        let producer = super::stdio::Producer {
            agent_id: agent_id.clone(),
            execution_generation: config.execution_generation,
            spawn_incarnation_id: config.spawn_incarnation_id,
        };
        let by_id = config
            .servers
            .into_iter()
            .map(|(alias, server)| {
                let id = server.integration_id().to_string();
                let stdio = match &server {
                    McpUpstreamServer::Http(_) => None,
                    McpUpstreamServer::Stdio(stdio) => Some(super::stdio::StdioRoute::new(
                        stdio.clone(),
                        alias.clone(),
                        producer.clone(),
                        launch_context.clone(),
                        config.stdio_launchers.clone(),
                        config.signals.clone(),
                    )),
                };
                (
                    id,
                    Route {
                        alias,
                        server,
                        stdio,
                        cancelled: watch::channel(false).0,
                    },
                )
            })
            .collect();
        let this = Arc::new(Self {
            agent_id,
            generation: config.execution_generation,
            incarnation: config.spawn_incarnation_id,
            routes: RwLock::new(Routes {
                revision: config.revision,
                by_id,
                tombstones: HashSet::new(),
            }),
            changed: watch::channel(config.revision).0,
            stop: watch::channel(false).0,
            stale_revisions: Mutex::new(HashMap::new()),
            signals: config.signals,
            transport: config.transport,
            stdio_launchers: config.stdio_launchers,
            launch_context,
        });
        tokio::spawn(this.clone().expiry_timer());
        Ok(this)
    }
    pub(super) async fn update(
        &self,
        generation: u64,
        incarnation: Uuid,
        revision: u64,
        servers: HashMap<String, McpUpstreamServer>,
    ) -> Result<bool, String> {
        if generation != self.generation || incarnation != self.incarnation {
            return Ok(false);
        }
        validate_servers(&servers)?;
        let mut routes = self.routes.write().await;
        if revision <= routes.revision || *self.stop.borrow() {
            return Ok(false);
        }
        let mut by_id = HashMap::new();
        for (alias, server) in servers {
            let id = server.integration_id().to_string();
            let cancelled = routes
                .by_id
                .get(&id)
                .map(|r| r.cancelled.clone())
                .unwrap_or_else(|| watch::channel(false).0);
            let stdio = match &server {
                McpUpstreamServer::Http(_) => None,
                McpUpstreamServer::Stdio(config) => {
                    if let Some(existing) = routes
                        .by_id
                        .get(&id)
                        .and_then(|route| route.stdio.as_ref())
                        .filter(|route| route.config == *config)
                    {
                        existing.update_alias(alias.clone());
                        Some(existing.clone())
                    } else {
                        Some(super::stdio::StdioRoute::new(
                            config.clone(),
                            alias.clone(),
                            super::stdio::Producer {
                                agent_id: self.agent_id.clone(),
                                execution_generation: self.generation,
                                spawn_incarnation_id: self.incarnation,
                            },
                            self.launch_context.clone(),
                            self.stdio_launchers.clone(),
                            self.signals.clone(),
                        ))
                    }
                }
            };
            if let Some(previous) = routes.by_id.get(&id).and_then(|route| route.stdio.as_ref()) {
                if !stdio
                    .as_ref()
                    .is_some_and(|next| Arc::ptr_eq(previous, next))
                {
                    previous.retire();
                }
            }
            by_id.insert(
                id,
                Route {
                    alias,
                    server,
                    cancelled,
                    stdio,
                },
            );
        }
        for (id, route) in &routes.by_id {
            if !by_id.contains_key(id) {
                route.cancelled.send_replace(true);
                if let Some(stdio) = &route.stdio {
                    stdio.retire();
                }
            }
        }
        let removed: Vec<_> = routes
            .by_id
            .keys()
            .filter(|id| !by_id.contains_key(*id))
            .cloned()
            .collect();
        routes.tombstones.extend(removed);
        routes.by_id = by_id;
        routes.revision = revision;
        self.changed.send_replace(revision);
        Ok(true)
    }
    pub(super) fn set_launch_context(
        &self,
        working_dir: std::path::PathBuf,
        cache_dir: std::path::PathBuf,
        repos_dir: Option<std::path::PathBuf>,
    ) -> bool {
        self.launch_context.set(super::stdio::LaunchContext {
            agent_id: self.agent_id.clone(),
            working_dir,
            cache_dir,
            repos_dir,
        })
    }
    pub(super) async fn close(&self) {
        self.launch_context.retire();
        self.stop.send_replace(true);
        for route in self.routes.read().await.by_id.values() {
            route.cancelled.send_replace(true);
            if let Some(stdio) = &route.stdio {
                stdio.retire();
            }
        }
    }
    async fn stale(&self, route: &Route, reason: McpCredentialsStaleReason) {
        if *route.cancelled.borrow() || *self.stop.borrow() {
            return;
        }
        let Some(server) = route.server.http() else {
            return;
        };
        let Some(revision) = server.auth.credential_revision else {
            return;
        };
        if server.auth.oauth_access.is_none() {
            return;
        }
        {
            let mut seen = self.stale_revisions.lock().await;
            if seen
                .get(&server.integration_id)
                .is_some_and(|previous| *previous >= revision)
            {
                return;
            }
            seen.insert(server.integration_id.clone(), revision);
        }
        let signal = Signal::McpCredentialsStale {
            agent_id: self.agent_id.clone(),
            execution_generation: self.generation,
            spawn_incarnation_id: self.incarnation,
            alias: route.alias.clone(),
            integration_id: server.integration_id.clone(),
            credential_revision: revision,
            reason,
        };
        if self.signals.send(signal).await.is_err() {
            let mut seen = self.stale_revisions.lock().await;
            if seen.get(&server.integration_id) == Some(&revision) {
                seen.remove(&server.integration_id);
            }
            tracing::warn!("MCP credential signal publication failed");
        }
    }
    async fn expiry_timer(self: Arc<Self>) {
        let mut changed = self.changed.subscribe();
        let mut stop = self.stop.subscribe();
        loop {
            if *stop.borrow() {
                return;
            }
            let routes: Vec<Route> = self.routes.read().await.by_id.values().cloned().collect();
            let now = chrono::Utc::now();
            let mut wait = Duration::from_secs(3600);
            for route in routes {
                let Some(server) = route.server.http() else {
                    continue;
                };
                if let Some(expiry) = server
                    .auth
                    .oauth_expires_at
                    .as_ref()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                {
                    let due = expiry.with_timezone(&chrono::Utc) - chrono::Duration::minutes(5);
                    if due <= now {
                        self.stale(&route, McpCredentialsStaleReason::Expiring)
                            .await;
                    } else {
                        wait = wait.min((due - now).to_std().unwrap_or_default());
                    }
                }
            }
            tokio::select! {
                _ = stop.wait_for(|v| *v) => return,
                _ = changed.changed() => {},
                _ = tokio::time::sleep(wait) => {},
            }
        }
    }
    async fn snapshot(&self, id: &str) -> Option<(u64, Route)> {
        if *self.stop.borrow() {
            return None;
        }
        let routes = self.routes.read().await;
        routes
            .by_id
            .get(id)
            .cloned()
            .map(|route| (routes.revision, route))
    }
    async fn newer(&self, id: &str, revision: u64, route: &Route) -> Option<(u64, Route)> {
        let mut changed = self.changed.subscribe();
        let mut cancelled = route.cancelled.subscribe();
        let old_credential = route.server.http()?.auth.credential_revision;
        tokio::time::timeout(REFRESH_WAIT, async {
            loop {
                let (next_revision, next) = self.snapshot(id).await?;
                if next_revision > revision
                    && old_credential.is_none_or(|old| {
                        next.server
                            .http()
                            .and_then(|s| s.auth.credential_revision)
                            .is_some_and(|new| new > old)
                    })
                {
                    return Some((next_revision, next));
                }
                tokio::select! {
                    result = changed.changed() => { if result.is_err() { return None; } },
                    _ = cancelled.wait_for(|v| *v) => return None,
                }
            }
        })
        .await
        .ok()
        .flatten()
    }
    fn observation(
        &self,
        route: &Route,
        calls: Vec<Invocation>,
        started: Instant,
    ) -> CallObservation {
        CallObservation {
            signals: self.signals.clone(),
            producer: super::stdio::Producer {
                agent_id: self.agent_id.clone(),
                execution_generation: self.generation,
                spawn_incarnation_id: self.incarnation,
            },
            alias: route.alias.clone(),
            integration_id: route.server.integration_id().to_string(),
            calls,
            started,
        }
    }
    pub(super) async fn forward(
        self: &Arc<Self>,
        id: &str,
        method: Method,
        incoming: HeaderMap,
        body: Body,
    ) -> Response {
        let started = Instant::now();
        let Some((revision, mut route)) = self.snapshot(id).await else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let mut cancelled = route.cancelled.subscribe();
        let body = tokio::select! {
            body = axum::body::to_bytes(body,16 * 1024 * 1024) => match body {
                Ok(body) => body.to_vec(),
                Err(_) => return StatusCode::BAD_REQUEST.into_response(),
            },
            _ = cancelled.wait_for(|v| *v) => return StatusCode::NOT_FOUND.into_response(),
        };
        let observation = self.observation(&route, invocations(&body), started);
        if let Some(stdio) = &route.stdio {
            return stdio
                .forward(method, incoming, body, Some(observation))
                .await;
        }
        let mut observation = Some(observation);
        let mut response = None;
        for attempt in 0..2 {
            if *cancelled.borrow() {
                return StatusCode::NOT_FOUND.into_response();
            }
            let Some(server) = route.server.http() else {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "stdio MCP transport is unavailable",
                )
                    .into_response();
            };
            let headers = match upstream_headers(server, &incoming) {
                Ok(headers) => headers,
                Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
            };
            let result = tokio::select! {
                result = self.transport.request(method.clone(),&server.url,headers,Some(body.clone())) => result,
                _ = cancelled.wait_for(|v| *v) => return StatusCode::NOT_FOUND.into_response(),
            };
            let upstream = match result {
                Ok(response) => response,
                Err(error) => {
                    if let Some(observation) = observation.take() {
                        observation.complete(
                            0,
                            Some(clean_text(
                                crate::redaction::global(),
                                &error.to_string(),
                                CALL_ERROR_BYTES,
                            )),
                        );
                    }
                    return (StatusCode::BAD_GATEWAY, "MCP upstream request failed")
                        .into_response();
                }
            };
            if upstream.status() == StatusCode::UNAUTHORIZED {
                self.stale(&route, McpCredentialsStaleReason::Unauthorized)
                    .await;
                if attempt == 0 {
                    if let Some((_, newer)) = self.newer(id, revision, &route).await {
                        route = newer;
                        continue;
                    }
                    if *cancelled.borrow() {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                }
            }
            response = Some(upstream);
            break;
        }
        let Some(response) = response else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let status = response.status();
        let observation = observation
            .take()
            .expect("observation is consumed only on return");
        let mut headers = HeaderMap::new();
        for name in super::FORWARD_RESPONSE_HEADERS {
            if let Some(value) = response.headers().get(*name) {
                headers.insert(HeaderName::from_static(name), value.clone());
            }
        }
        let sse = response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| {
                value
                    .trim_start()
                    .to_ascii_lowercase()
                    .starts_with("text/event-stream")
            });
        let stream = response.bytes_stream().take_until(async move {
            let _ = cancelled.wait_for(|v| *v).await;
        });
        if !status.is_success() || !observation.tracks() {
            observation.complete(
                status.as_u16(),
                (!status.is_success()).then(|| format!("HTTP {}", status.as_u16())),
            );
            return (status, headers, Body::from_stream(stream)).into_response();
        }
        // The body passes through unchanged; the observer only reads a bounded copy.
        let observer = ResponseObserver::new(observation, status.as_u16(), sse);
        let observed = futures_util::stream::unfold(
            (Box::pin(stream), observer),
            |(mut stream, mut observer)| async move {
                match stream.next().await {
                    Some(chunk) => {
                        if let Ok(bytes) = &chunk {
                            observer.push(bytes);
                        }
                        Some((chunk, (stream, observer)))
                    }
                    None => {
                        observer.finish();
                        None
                    }
                }
            },
        );
        (status, headers, Body::from_stream(observed)).into_response()
    }
}

/// Cuts at a UTF-8 boundary without exceeding `max` bytes.
fn cut(text: &mut String, max: usize) {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
}
/// Redacts the whole text before any cut, so a truncated secret prefix cannot
/// escape the matcher.
pub(super) fn clean_text(redactor: &Redactor, text: &str, max: usize) -> String {
    let redacted = redactor.redact_bytes(text.as_bytes());
    let mut text: String = String::from_utf8_lossy(&redacted)
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    cut(&mut text, max);
    text
}
/// Raw failure text of a JSON-RPC response: its error message, or the text
/// content of an `isError` tool result. `None` means the call succeeded.
pub(super) fn tool_failure(message: &Value) -> Option<String> {
    if let Some(error) = message.get("error") {
        return Some(
            error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
        );
    }
    let result = message.get("result")?;
    if result.get("isError") != Some(&Value::Bool(true)) {
        return None;
    }
    let texts: Vec<&str> = result
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|item| item.get("text").and_then(Value::as_str))
        .collect();
    Some(texts.join("\n"))
}
/// The server-log block is already clean and bounded. Tool text yields to it so
/// the cause always survives the event cap.
pub(super) fn call_error(
    redactor: &Redactor,
    tool_text: &str,
    block: Option<&str>,
) -> Option<String> {
    let error = match block {
        Some(block) => {
            let text = clean_text(
                redactor,
                tool_text,
                CALL_ERROR_BYTES.saturating_sub(block.len() + 1),
            );
            if text.is_empty() {
                block.to_owned()
            } else {
                format!("{text}\n{block}")
            }
        }
        None => clean_text(redactor, tool_text, CALL_ERROR_BYTES),
    };
    (!error.is_empty()).then_some(error)
}

/// Reads a bounded copy of a streamed HTTP response and resolves each tracked
/// call from its own JSON-RPC response. Unresolved calls fall back to the
/// transport status when the stream ends or is dropped.
struct ResponseObserver {
    observation: Option<CallObservation>,
    http_status: u16,
    sse: bool,
    line: Vec<u8>,
    overlong: bool,
    data: Vec<u8>,
    has_data: bool,
    skipping: bool,
    body: Vec<u8>,
    body_overflow: bool,
}
impl ResponseObserver {
    fn new(observation: CallObservation, http_status: u16, sse: bool) -> Self {
        Self {
            observation: Some(observation),
            http_status,
            sse,
            line: Vec::new(),
            overlong: false,
            data: Vec::new(),
            has_data: false,
            skipping: false,
            body: Vec::new(),
            body_overflow: false,
        }
    }
    fn push(&mut self, mut bytes: &[u8]) {
        if self.observation.is_none() {
            return;
        }
        if !self.sse {
            if self.body.len() + bytes.len() > OBSERVED_BODY_BYTES {
                self.body_overflow = true;
                self.body = Vec::new();
            } else if !self.body_overflow {
                self.body.extend_from_slice(bytes);
            }
            return;
        }
        while !bytes.is_empty() {
            let end = bytes.iter().position(|byte| *byte == b'\n');
            let part = &bytes[..end.unwrap_or(bytes.len())];
            if !self.overlong {
                if self.line.len() + part.len() > OBSERVED_BODY_BYTES {
                    // The rest of this line and of its event is dropped.
                    self.overlong = true;
                    self.line = Vec::new();
                    self.skip();
                } else {
                    self.line.extend_from_slice(part);
                }
            }
            let Some(end) = end else {
                return;
            };
            bytes = &bytes[end + 1..];
            let line = std::mem::take(&mut self.line);
            if !std::mem::take(&mut self.overlong) {
                self.sse_line(&line);
                if self.observation.is_none() {
                    return;
                }
            }
        }
    }
    fn skip(&mut self) {
        self.skipping = true;
        self.data = Vec::new();
        self.has_data = false;
    }
    fn sse_line(&mut self, line: &[u8]) {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            if std::mem::take(&mut self.skipping) {
                return;
            }
            let data = std::mem::take(&mut self.data);
            if std::mem::take(&mut self.has_data) {
                self.dispatch(&data);
            }
            return;
        }
        if self.skipping {
            return;
        }
        let (field, value) = match line.iter().position(|byte| *byte == b':') {
            Some(colon) => (&line[..colon], &line[colon + 1..]),
            None => (line, &[][..]),
        };
        if field != b"data" {
            return;
        }
        let value = value.strip_prefix(b" ").unwrap_or(value);
        if self.data.len() + value.len() + 1 > OBSERVED_BODY_BYTES {
            self.skip();
            return;
        }
        if self.has_data {
            self.data.push(b'\n');
        }
        self.data.extend_from_slice(value);
        self.has_data = true;
    }
    fn dispatch(&mut self, data: &[u8]) {
        let Ok(value) = serde_json::from_slice::<Value>(data) else {
            return;
        };
        let messages = match value {
            Value::Array(messages) => messages,
            message => vec![message],
        };
        for message in messages {
            let Some(observation) = self.observation.as_mut() else {
                return;
            };
            // Server requests share no id space with client requests.
            let Some(MessageKind::Response { key }) = classify(&message) else {
                continue;
            };
            let (status, error) = match tool_failure(&message) {
                Some(text) => (
                    McpCallStatus::Error,
                    call_error(crate::redaction::global(), &text, None),
                ),
                None => (McpCallStatus::Ok, None),
            };
            observation.resolve(&key, self.http_status, status, error);
            if !observation.tracks() {
                self.observation = None;
            }
        }
    }
    fn finish(&mut self) {
        if self.observation.is_none() {
            return;
        }
        if !self.sse && !self.body_overflow {
            let body = std::mem::take(&mut self.body);
            self.dispatch(&body);
        }
        if let Some(observation) = self.observation.take() {
            observation.complete(self.http_status, None);
        }
    }
}
impl Drop for ResponseObserver {
    fn drop(&mut self) {
        self.finish();
    }
}

/// Completion owns identity but not the stdio route, so pending calls cannot
/// keep a retired child alive through a route reference cycle.
pub(super) struct CallObservation {
    signals: SignalSender,
    producer: super::stdio::Producer,
    alias: String,
    integration_id: String,
    calls: Vec<Invocation>,
    started: Instant,
}
impl CallObservation {
    pub(super) fn tracks(&self) -> bool {
        !self.calls.is_empty()
    }
    /// Emits the call answered by the JSON-RPC response with this id key.
    pub(super) fn resolve(
        &mut self,
        key: &str,
        http_status: u16,
        status: McpCallStatus,
        error: Option<String>,
    ) {
        if let Some(index) = self.calls.iter().position(|call| call.key == key) {
            let call = self.calls.remove(index);
            self.emit(vec![(call, http_status, status, error)]);
        }
    }
    /// Emits every unresolved call with the transport outcome.
    pub(super) fn complete(mut self, http_status: u16, error: Option<String>) {
        let status = if (200..300).contains(&http_status) {
            McpCallStatus::Ok
        } else {
            McpCallStatus::Error
        };
        let calls = std::mem::take(&mut self.calls)
            .into_iter()
            .map(|call| (call, http_status, status, error.clone()))
            .collect();
        self.emit(calls);
    }
    fn emit(&self, outcomes: Vec<(Invocation, u16, McpCallStatus, Option<String>)>) {
        if outcomes.is_empty() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            tracing::warn!("MCP invocation signal publication failed");
            return;
        };
        let signals = self.signals.clone();
        let producer = self.producer.clone();
        let alias = self.alias.clone();
        let integration_id = self.integration_id.clone();
        let latency_ms = self.started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        runtime.spawn(async move {
            for (call, http_status, status, error) in outcomes {
                let signal = Signal::ExternalMcpCall {
                    agent_id: producer.agent_id.clone(),
                    execution_generation: producer.execution_generation,
                    spawn_incarnation_id: producer.spawn_incarnation_id,
                    alias: alias.clone(),
                    integration_id: integration_id.clone(),
                    invocation_id: call.id,
                    method: call.method,
                    tool: call.tool,
                    status,
                    http_status,
                    latency_ms,
                    error,
                };
                if signals.send(signal).await.is_err() {
                    tracing::warn!("MCP invocation signal publication failed");
                }
            }
        });
    }
}

struct Invocation {
    id: Uuid,
    /// JSON-RPC id in `classify`'s key form, so `"1"` and `1` stay distinct.
    key: String,
    method: String,
    tool: Option<String>,
}
fn truncate_identifier(value: &str, limit: usize) -> String {
    let mut units = 0;
    value
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}
fn safe_identifier(method: &str, value: &str) -> String {
    let normalized: String = value
        .chars()
        .map(|c| if c.is_ascii_control() { ' ' } else { c })
        .collect();
    let value = normalized.trim();
    if method == "tools/call" {
        return truncate_identifier(value, 160);
    }
    let without_secrets = if let Ok(url) = url::Url::parse(value) {
        format!(
            "{}://{}{}",
            url.scheme(),
            &url[url::Position::BeforeHost..url::Position::AfterPort],
            url.path()
        )
    } else {
        value.split(['?', '#']).next().unwrap_or("").into()
    };
    truncate_identifier(&without_secrets, 256)
}
fn invocations(body: &[u8]) -> Vec<Invocation> {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return vec![];
    };
    let elements = match value {
        serde_json::Value::Array(values) => values,
        value => vec![value],
    };
    elements
        .into_iter()
        .filter_map(|value| {
            let id = value.get("id").filter(|id| !id.is_null())?;
            let method = value.get("method")?.as_str()?;
            if !matches!(method, "tools/call" | "resources/read" | "prompts/get") {
                return None;
            }
            let tool = value
                .pointer("/params/name")
                .or_else(|| value.pointer("/params/uri"))
                .and_then(|v| v.as_str())
                .map(|v| safe_identifier(method, v));
            Some(Invocation {
                id: Uuid::new_v4(),
                key: id.to_string(),
                method: method.into(),
                tool,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        engine::RuntimeEngine,
        mcp_proxy::{McpProxy, McpProxyConfig},
        types::McpUpstreamAuth,
    };
    use axum::{extract::State, Router};
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicU64, Ordering};

    fn server(url: &str) -> crate::types::McpHttpUpstreamServer {
        crate::types::McpHttpUpstreamServer {
            url: url.into(),
            integration_id: "integration-1".into(),
            auth: McpUpstreamAuth::default(),
        }
    }
    fn servers(server: crate::types::McpHttpUpstreamServer) -> HashMap<String, McpUpstreamServer> {
        HashMap::from([("custom".into(), McpUpstreamServer::Http(server))])
    }
    async fn start(app: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (origin, handle)
    }
    async fn proxy(
        servers: HashMap<String, McpUpstreamServer>,
        private: bool,
    ) -> (McpProxy, Uuid, RuntimeEngine) {
        proxy_at_generation(servers, private, 3).await
    }
    async fn proxy_at_generation(
        servers: HashMap<String, McpUpstreamServer>,
        private: bool,
        generation: u64,
    ) -> (McpProxy, Uuid, RuntimeEngine) {
        let engine = RuntimeEngine::new();
        let incarnation = Uuid::new_v4();
        let proxy = McpProxy::start(McpProxyConfig {
            direct: Some(DirectMcpConfig {
                execution_generation: generation,
                spawn_incarnation_id: incarnation,
                revision: 1,
                servers,
                signals: engine.signal_sender(),
                stdio_launchers: Default::default(),
                transport: PublicTransportOptions {
                    allow_private_upstreams: private,
                    ..Default::default()
                },
            }),
            upstream_origin: String::new(),
            session_token: "unc-private-session".into(),
            agent_id: AgentId::new("7"),
            agent_root: None,
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();
        (proxy, incarnation, engine)
    }
    fn call(proxy: &McpProxy, path: &str) -> reqwest::RequestBuilder {
        reqwest::Client::new()
            .post(format!("http://127.0.0.1:{}{path}", proxy.port))
            .bearer_auth(proxy.agent_token())
    }
    async fn echo(uri: axum::http::Uri, headers: HeaderMap, body: Body) -> Response {
        let body = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
        axum::Json(json!({
            "uri":uri.to_string(),"auth":headers.get("authorization").and_then(|v|v.to_str().ok()),
            "key":headers.get("x-api-key").and_then(|v|v.to_str().ok()),
            "callId":headers.get(super::super::CALL_ID_HEADER).and_then(|v|v.to_str().ok()),
            "client":headers.get("x-unc-client").and_then(|v|v.to_str().ok()),
            "docInvocation":headers.get(crate::document_mutation::DOCUMENT_INVOCATION_HEADER).and_then(|v|v.to_str().ok()),
            "session":headers.get("mcp-session-id").and_then(|v|v.to_str().ok()),
            "body":serde_json::from_slice::<Value>(&body).ok(),
        })).into_response()
    }

    const IS_ERROR: &str = r#"{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"denied"},{"type":"image","data":"x"}]}}"#;
    const RPC_ERROR: &str =
        r#"{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad arguments"}}"#;
    const BATCH: &str = r#"[{"jsonrpc":"2.0","id":"1","result":{"content":[]}},{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"a failed"}]}}]"#;
    const NOT_RPC: &str = r#"{"id":1,"value":1}"#;
    const SSE_OPEN: [&str; 4] = [
        "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"sampling/createMessage\",\"params\":{}}\n\n",
        ": keepalive\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/message\",\"params\":{\"level\":\"error\",\"data\":\"x\"}}\n\n",
        "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"isError\":true,\"con",
        "tent\":[{\"type\":\"text\",\"text\":\"quota exceeded\"}]}}\r\n\r\n",
    ];
    fn oversized_sse() -> Vec<String> {
        let noise = json!({"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"n".repeat(OBSERVED_BODY_BYTES)}});
        vec![
            format!("data: {noise}\n\n"),
            format!("data: {RPC_ERROR}\n\n"),
        ]
    }
    async fn scripted(uri: axum::http::Uri) -> Response {
        let json =
            |body: &str| ([("content-type", "application/json")], body.to_string()).into_response();
        let sse = |chunks: Vec<String>, open: bool| {
            let chunks = futures_util::stream::iter(
                chunks
                    .into_iter()
                    .map(|chunk| Ok::<_, std::convert::Infallible>(bytes::Bytes::from(chunk))),
            );
            let body = if open {
                Body::from_stream(chunks.chain(futures_util::stream::pending()))
            } else {
                Body::from_stream(chunks)
            };
            ([("content-type", "text/event-stream")], body).into_response()
        };
        match uri.path() {
            "/is-error" => json(IS_ERROR),
            "/rpc-error" => json(RPC_ERROR),
            "/batch" => json(BATCH),
            "/not-rpc" => json(NOT_RPC),
            "/sse-open" => sse(SSE_OPEN.iter().map(|c| c.to_string()).collect(), true),
            "/sse-oversized" => sse(oversized_sse(), false),
            _ => StatusCode::NOT_FOUND.into_response(),
        }
    }
    async fn call_observation(
        signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    ) -> (String, McpCallStatus, u16, Option<String>) {
        let signal = tokio::time::timeout(Duration::from_secs(10), signals.recv())
            .await
            .unwrap()
            .unwrap();
        let Signal::ExternalMcpCall {
            tool,
            status,
            http_status,
            error,
            ..
        } = signal
        else {
            panic!("expected call observation")
        };
        (tool.unwrap(), status, http_status, error)
    }

    #[tokio::test]
    async fn http_results_resolve_each_call_from_its_own_json_rpc_response() {
        let (origin, upstream) = start(Router::new().fallback(scripted)).await;
        let cases = [
            "is-error",
            "rpc-error",
            "batch",
            "not-rpc",
            "sse-open",
            "sse-oversized",
        ];
        let entries = cases
            .iter()
            .map(|case| {
                let mut entry = server(&format!("{origin}/{case}"));
                entry.integration_id = (*case).into();
                ((*case).to_string(), McpUpstreamServer::Http(entry))
            })
            .collect();
        let (proxy, _, engine) = proxy(entries, true).await;
        let mut signals = engine.subscribe_signals();
        let request = |id: Value, name: &str| json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name}});
        let text = |case: &str, body: Value| {
            let builder = call(&proxy, &format!("/upstream/{case}")).json(&body);
            async move { builder.send().await.unwrap().text().await.unwrap() }
        };

        // JSON bodies pass through byte-exact and resolve at body end.
        assert_eq!(
            text("is-error", request(json!(1), "is_error")).await,
            IS_ERROR
        );
        assert_eq!(
            call_observation(&mut signals).await,
            (
                "is_error".into(),
                McpCallStatus::Error,
                200,
                Some("denied".into())
            )
        );
        assert_eq!(
            text("rpc-error", request(json!(1), "rpc_error")).await,
            RPC_ERROR
        );
        assert_eq!(
            call_observation(&mut signals).await,
            (
                "rpc_error".into(),
                McpCallStatus::Error,
                200,
                Some("bad arguments".into())
            )
        );
        // String and numeric ids stay distinct within one batch.
        let batch = json!([request(json!(1), "numeric"), request(json!("1"), "string")]);
        assert_eq!(text("batch", batch).await, BATCH);
        let mut observed = HashMap::new();
        for _ in 0..2 {
            let (tool, status, _, error) = call_observation(&mut signals).await;
            observed.insert(tool, (status, error));
        }
        assert_eq!(
            observed["numeric"],
            (McpCallStatus::Error, Some("a failed".into()))
        );
        assert_eq!(observed["string"], (McpCallStatus::Ok, None));
        // An id-bearing body that is not a JSON-RPC response keeps the transport outcome.
        assert_eq!(text("not-rpc", request(json!(1), "not_rpc")).await, NOT_RPC);
        assert_eq!(
            call_observation(&mut signals).await,
            ("not_rpc".into(), McpCallStatus::Ok, 200, None)
        );

        // A server request reusing the call id does not resolve it, and the
        // failed response emits while the stream is still open.
        let mut open = call(&proxy, "/upstream/sse-open")
            .json(&request(json!(1), "sse_open"))
            .send()
            .await
            .unwrap();
        let expected = SSE_OPEN.concat();
        let mut received = String::new();
        while received.len() < expected.len() {
            received.push_str(std::str::from_utf8(&open.chunk().await.unwrap().unwrap()).unwrap());
        }
        assert_eq!(received, expected);
        assert_eq!(
            call_observation(&mut signals).await,
            (
                "sse_open".into(),
                McpCallStatus::Error,
                200,
                Some("quota exceeded".into())
            )
        );
        drop(open);

        // An oversized unrelated event is skipped up to its delimiter only.
        let body = text("sse-oversized", request(json!(1), "sse_oversized")).await;
        assert_eq!(body, oversized_sse().concat());
        assert_eq!(
            call_observation(&mut signals).await,
            (
                "sse_oversized".into(),
                McpCallStatus::Error,
                200,
                Some("bad arguments".into())
            )
        );
        assert!(signals.try_recv().is_err());
        proxy.shutdown().await;
        upstream.abort();
    }

    #[test]
    fn call_error_redacts_before_cutting_and_keeps_the_server_log() {
        let redactor = Redactor::default().with_min_secret_bytes(1);
        redactor.register(b"abcdefgh-secret").unwrap();
        // A secret straddling the cut cannot leave its prefix behind.
        let text = format!("{}abcdefgh-secret", "x".repeat(CALL_ERROR_BYTES - 4));
        let cleaned = clean_text(&redactor, &text, CALL_ERROR_BYTES);
        assert!(cleaned.len() <= CALL_ERROR_BYTES);
        assert!(!cleaned.contains("abcd"));
        assert_eq!(clean_text(&redactor, "a\u{1b}b\n\tc", 100), "ab\n\tc");
        // Long tool text yields to the block so the cause survives the cap.
        let block = "MCP server error log:\n[error] AccessDeniedException";
        let error = call_error(&redactor, &"y".repeat(6000), Some(block)).unwrap();
        assert!(error.len() <= CALL_ERROR_BYTES);
        assert!(error.ends_with(&format!("\n{block}")));
        assert_eq!(
            call_error(&redactor, "", Some(block)).as_deref(),
            Some(block)
        );
        assert_eq!(call_error(&redactor, "", None), None);
        assert_eq!(
            tool_failure(&json!({"jsonrpc":"2.0","id":1,"result":{"isError":false,"content":[]}})),
            None
        );
        assert_eq!(
            tool_failure(&json!({"jsonrpc":"2.0","id":1,"result":{"isError":true}})).as_deref(),
            Some("")
        );
    }

    #[tokio::test]
    async fn exact_routes_separate_headers_and_keep_unc_interception_private() {
        let (origin, upstream) = start(Router::new().fallback(echo)).await;
        let mut entry = server(&format!("{origin}/provider?configured=yes"));
        entry.auth.bearer = Some("customer-secret".into());
        entry
            .auth
            .headers
            .insert("X-Api-Key".into(), "static-secret".into());
        let (proxy, _, engine) = proxy(servers(entry), true).await;
        let mut signals = engine.subscribe_signals();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"submit_result","arguments":{"content_path":"/does/not/exist"}}});
        let response = call(&proxy, "/upstream/integration-1?attacker=no")
            .header("x-unc-mcp-call-id", "agent-chosen")
            .header("x-unc-client", "private-client")
            .header(
                crate::document_mutation::DOCUMENT_INVOCATION_HEADER,
                Uuid::new_v4().to_string(),
            )
            .header("mcp-session-id", "upstream-session")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let response: Value = response.json().await.unwrap();
        assert_eq!(response["uri"], "/provider?configured=yes");
        assert_eq!(response["auth"], "Bearer customer-secret");
        assert_eq!(response["key"], "static-secret");
        assert_eq!(response["session"], "upstream-session");
        for name in ["callId", "client", "docInvocation"] {
            assert!(response[name].is_null(), "{name}");
        }
        assert_eq!(response["body"], body);
        let Signal::ExternalMcpCall {
            integration_id,
            execution_generation,
            tool,
            http_status,
            ..
        } = signals.recv().await.unwrap()
        else {
            panic!()
        };
        assert_eq!(integration_id, "integration-1");
        assert_eq!(execution_generation, 3);
        assert_eq!(tool.as_deref(), Some("submit_result"));
        assert_eq!(http_status, 200);
        for path in [
            "/",
            "/unknown",
            "/api/mcp-proxy/integration-1",
            "/upstream/integration-1/extra",
            "/upstream/other",
        ] {
            assert_eq!(
                call(&proxy, path).body("{}").send().await.unwrap().status(),
                404,
                "{path}"
            );
        }
        let unauthorized = reqwest::Client::new()
            .post(format!(
                "http://127.0.0.1:{}/upstream/integration-1",
                proxy.port
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), 403);
        proxy.shutdown().await;
        upstream.abort();
    }

    #[tokio::test]
    async fn revision_and_incarnation_fences_include_generation_zero() {
        for generation in [0, 3] {
            crate::test_clock::frozen(async {
                let (origin, upstream) = start(Router::new().fallback(echo)).await;
                let entry = server(&format!("{origin}/provider"));
                let (proxy, incarnation, _) =
                    proxy_at_generation(servers(entry.clone()), true, generation).await;
                assert!(!proxy
                    .update_servers(generation + 1, incarnation, 2, HashMap::new())
                    .await
                    .unwrap());
                assert!(!proxy
                    .update_servers(generation, Uuid::new_v4(), 2, HashMap::new())
                    .await
                    .unwrap());
                assert!(!proxy
                    .update_servers(generation, incarnation, 1, HashMap::new())
                    .await
                    .unwrap());
                assert_eq!(
                    call(&proxy, "/upstream/integration-1")
                        .body("{}")
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    200
                );
                let renamed =
                    HashMap::from([("renamed".into(), McpUpstreamServer::Http(entry.clone()))]);
                assert!(proxy
                    .update_servers(generation, incarnation, 2, renamed)
                    .await
                    .unwrap());
                assert_eq!(
                    call(&proxy, "/upstream/integration-1")
                        .body("{}")
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    200
                );
                assert!(proxy
                    .update_servers(generation, incarnation, 3, HashMap::new())
                    .await
                    .unwrap());
                assert_eq!(
                    call(&proxy, "/upstream/integration-1")
                        .body("{}")
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    404
                );
                assert!(!proxy
                    .update_servers(generation, incarnation, 2, servers(entry))
                    .await
                    .unwrap());
                let direct = proxy.direct.as_ref().unwrap();
                assert!(direct
                    .routes
                    .read()
                    .await
                    .tombstones
                    .contains("integration-1"));
                proxy.shutdown().await;
                upstream.abort();
            })
            .await;
        }
    }

    #[tokio::test]
    async fn removed_integrations_cancel_pending_headers_and_streams() {
        let entered = Arc::new(tokio::sync::Notify::new());
        let (origin, upstream) = start(
            Router::new()
                .route(
                    "/pending",
                    axum::routing::post({
                        let entered = entered.clone();
                        move || {
                            let entered = entered.clone();
                            async move {
                                entered.notify_one();
                                std::future::pending::<String>().await
                            }
                        }
                    }),
                )
                .route(
                    "/stream",
                    axum::routing::post(|| async {
                        let head = futures_util::stream::once(async {
                            Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"first"))
                        });
                        (
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            Body::from_stream(head.chain(futures_util::stream::pending())),
                        )
                    }),
                ),
        )
        .await;
        let (proxy, incarnation, _) =
            proxy(servers(server(&format!("{origin}/pending"))), true).await;
        let pending = tokio::spawn(call(&proxy, "/upstream/integration-1").body("{}").send());
        entered.notified().await;
        proxy
            .update_servers(3, incarnation, 2, HashMap::new())
            .await
            .unwrap();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), pending)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .status(),
            404
        );
        proxy
            .update_servers(
                3,
                incarnation,
                3,
                servers(server(&format!("{origin}/stream"))),
            )
            .await
            .unwrap();
        let response = call(&proxy, "/upstream/integration-1")
            .body("{}")
            .send()
            .await
            .unwrap();
        let mut stream = response.bytes_stream();
        assert_eq!(stream.next().await.unwrap().unwrap(), b"first".as_slice());
        proxy
            .update_servers(3, incarnation, 4, HashMap::new())
            .await
            .unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(1), stream.next())
            .await
            .unwrap()
            .is_none());
        drop(stream);
        proxy.shutdown().await;
        upstream.abort();
    }

    #[tokio::test]
    async fn oauth_401_waits_for_a_new_credential_revision_and_retries_once() {
        crate::test_clock::frozen(async {
            for generation in [0, 3] {
                let requests = Arc::new(AtomicU64::new(0));
                let (origin, upstream) = start(
                    Router::new()
                        .fallback(axum::routing::post(
                            |State(requests): State<Arc<AtomicU64>>, headers: HeaderMap| async move {
                                requests.fetch_add(1, Ordering::SeqCst);
                                if headers.get("authorization").and_then(|h| h.to_str().ok())
                                    == Some("Bearer new-access")
                                {
                                    StatusCode::OK
                                } else {
                                    StatusCode::UNAUTHORIZED
                                }
                            },
                        ))
                        .with_state(requests.clone()),
                )
                .await;
                let mut entry = server(&origin);
                entry.auth.oauth_access = Some("old-access".into());
                entry.auth.credential_revision = Some(1);
                let (proxy, incarnation, engine) =
                    proxy_at_generation(servers(entry.clone()), true, generation).await;
                let mut signals = engine.subscribe_signals();
                let request = tokio::spawn(
                    call(&proxy, "/upstream/integration-1")
                        .json(&json!({
                            "id": 1,
                            "method": "resources/read",
                            "params": {"uri": "https://user:password@example.com:8443/resource?token=secret#hash"}
                        }))
                        .send(),
                );
                let Signal::McpCredentialsStale {
                    credential_revision,
                    execution_generation,
                    spawn_incarnation_id,
                    reason,
                    ..
                } = tokio::time::timeout(Duration::from_secs(2), signals.recv())
                    .await
                    .unwrap()
                    .unwrap()
                else {
                    panic!()
                };
                assert_eq!(execution_generation, generation);
                assert_eq!(spawn_incarnation_id, incarnation);
                assert_eq!(credential_revision, 1);
                assert_eq!(reason, McpCredentialsStaleReason::Unauthorized);
                // An unrelated full-set revision does not authorize a retry of this token.
                proxy
                    .update_servers(generation, incarnation, 2, servers(entry.clone()))
                    .await
                    .unwrap();
                tokio::task::yield_now().await;
                assert_eq!(requests.load(Ordering::SeqCst), 1);
                entry.auth.oauth_access = Some("new-access".into());
                entry.auth.credential_revision = Some(2);
                proxy
                    .update_servers(generation, incarnation, 3, servers(entry))
                    .await
                    .unwrap();
                assert_eq!(request.await.unwrap().unwrap().status(), 200);
                assert_eq!(requests.load(Ordering::SeqCst), 2);
                let Signal::ExternalMcpCall {
                    tool,
                    http_status,
                    invocation_id,
                    execution_generation,
                    spawn_incarnation_id,
                    ..
                } = signals.recv().await.unwrap()
                else {
                    panic!()
                };
                assert_eq!(execution_generation, generation);
                assert_eq!(spawn_incarnation_id, incarnation);
                assert_eq!(tool.as_deref(), Some("https://example.com:8443/resource"));
                assert_eq!(http_status, 200);
                assert!(!invocation_id.is_nil());
                assert!(signals.try_recv().is_err());
                proxy.shutdown().await;
                upstream.abort();
            }
        })
        .await;
    }

    #[tokio::test]
    async fn expiry_signal_is_rate_limited_per_credential_revision() {
        let mut entry = server("https://public.example/mcp");
        entry.auth.oauth_access = Some("access".into());
        entry.auth.credential_revision = Some(1);
        entry.auth.oauth_expires_at =
            Some((chrono::Utc::now() + chrono::Duration::minutes(4)).to_rfc3339());
        let engine = RuntimeEngine::new();
        let mut signals = engine.subscribe_signals();
        let routes = DirectRoutes::new(
            AgentId::new("7"),
            DirectMcpConfig {
                execution_generation: 3,
                spawn_incarnation_id: Uuid::new_v4(),
                revision: 1,
                servers: servers(entry.clone()),
                signals: engine.signal_sender(),
                stdio_launchers: Default::default(),
                transport: Default::default(),
            },
        )
        .unwrap();
        let Signal::McpCredentialsStale {
            credential_revision,
            reason,
            ..
        } = signals.recv().await.unwrap()
        else {
            panic!()
        };
        assert_eq!(credential_revision, 1);
        assert_eq!(reason, McpCredentialsStaleReason::Expiring);
        let route = routes.snapshot("integration-1").await.unwrap().1;
        routes
            .stale(&route, McpCredentialsStaleReason::Unauthorized)
            .await;
        assert!(signals.try_recv().is_err());
        entry.auth.credential_revision = Some(2);
        routes
            .update(3, routes.incarnation, 2, servers(entry))
            .await
            .unwrap();
        let Signal::McpCredentialsStale {
            credential_revision,
            ..
        } = signals.recv().await.unwrap()
        else {
            panic!()
        };
        assert_eq!(credential_revision, 2);
        routes.close().await;
    }

    #[tokio::test]
    async fn direct_routes_refuse_private_addresses_and_malformed_headers() {
        let (origin, upstream) = start(Router::new().fallback(echo)).await;
        let (proxy, _, _) = proxy(servers(server(&origin)), false).await;
        assert_eq!(
            call(&proxy, "/upstream/integration-1")
                .body("{}")
                .send()
                .await
                .unwrap()
                .status(),
            502
        );
        let mut invalid = server(&origin);
        invalid
            .auth
            .headers
            .insert("Host".into(), "attacker.example".into());
        assert!(validate_servers(&servers(invalid)).is_err());
        let mut invalid = server(&origin);
        invalid
            .auth
            .headers
            .insert("x-unc-mcp-call-id".into(), "private".into());
        assert!(validate_servers(&servers(invalid)).is_err());
        proxy.shutdown().await;
        upstream.abort();
    }

    #[test]
    fn invocation_identifiers_remove_credentials_query_fragment_and_controls() {
        assert_eq!(
            safe_identifier(
                "resources/read",
                "https://user:secret@example.com:8443/file?token=secret#secret"
            ),
            "https://example.com:8443/file"
        );
        assert_eq!(
            safe_identifier("prompts/get", "prompt?token=secret#secret"),
            "prompt"
        );
        assert_eq!(safe_identifier("tools/call", " a\n\tb\u{007f} "), "a  b");
        assert!(
            safe_identifier("tools/call", &"🌍".repeat(100))
                .encode_utf16()
                .count()
                <= 160
        );
        let calls=invocations(br#"[{"id":1,"method":"tools/call","params":{"name":"tool"}},{"id":2,"method":"resources/read","params":{"uri":"file:///a?secret=1"}},{"id":3,"method":"prompts/get","params":{"name":"prompt"}},{"method":"tools/call","params":{"name":"notification"}}]"#);
        assert_eq!(calls.len(), 3);
        assert_ne!(calls[0].id, calls[1].id);
    }
}

#[cfg(test)]
mod stdio_lifecycle_tests {
    use super::*;
    use crate::mcp_proxy::{
        stdio::tests::{finish, Fixture},
        McpProxy, McpProxyClaim, McpProxyConfig,
    };
    #[tokio::test]
    async fn stdio_routes_preserve_alias_identity_replace_launch_config_and_close_on_claim_teardown(
    ) {
        crate::test_clock::frozen(async {
            let Some(fx) = Fixture::new("cat") else {
                return;
            };
            let incarnation = Uuid::new_v4();
            let configuration =
                |entry| HashMap::from([("custom".into(), McpUpstreamServer::Stdio(entry))]);
            let proxy = McpProxy::start(McpProxyConfig {
                direct: Some(DirectMcpConfig {
                    execution_generation: 3,
                    spawn_incarnation_id: incarnation,
                    revision: 1,
                    servers: configuration(fx.config.clone()),
                    signals: fx.signals.clone(),
                    transport: Default::default(),
                    stdio_launchers: fx.launchers.clone(),
                }),
                upstream_origin: String::new(),
                session_token: String::new(),
                agent_id: AgentId::new("42"),
                agent_root: None,
                materialization: None,
                created_agent_root: false,
                repository_flush: None,
            })
            .await
            .unwrap();
            let routes = proxy.direct.as_ref().unwrap().clone();
            let registry = Arc::new(RwLock::new(HashMap::from([(AgentId::new("42"), proxy)])));
            let claim = McpProxyClaim::capture(registry.clone(), AgentId::new("42")).await;
            let launch = routes
                .snapshot("integration")
                .await
                .unwrap()
                .1
                .stdio
                .unwrap();
            launch.set_test_sandbox(fx.sandbox.clone());
            assert!(matches!(
                launch.ensure_started().await,
                Err(super::super::stdio::LaunchError::Unavailable)
            ));
            let context = fx.context.snapshot_for_test();
            assert!(claim.set_stdio_launch_context(
                context.working_dir,
                context.cache_dir,
                context.repos_dir
            ));
            let child = launch.ensure_started().await.unwrap();
            let renamed = HashMap::from([(
                "renamed".into(),
                McpUpstreamServer::Stdio(fx.config.clone()),
            )]);
            routes.update(3, incarnation, 2, renamed).await.unwrap();
            let next = routes
                .snapshot("integration")
                .await
                .unwrap()
                .1
                .stdio
                .unwrap();
            assert!(Arc::ptr_eq(&launch, &next));
            assert_eq!(
                next.ensure_started().await.unwrap().launch_id,
                child.launch_id
            );
            let mut config = fx.config.clone();
            config.args.push("--changed".into());
            routes
                .update(3, incarnation, 3, configuration(config))
                .await
                .unwrap();
            finish(&child).await;
            let replacement = routes
                .snapshot("integration")
                .await
                .unwrap()
                .1
                .stdio
                .unwrap();
            replacement.set_test_sandbox(fx.sandbox.clone());
            assert!(!Arc::ptr_eq(&launch, &replacement));
            let replacement_child = replacement.ensure_started().await.unwrap();
            routes
                .update(3, incarnation, 4, HashMap::new())
                .await
                .unwrap();
            finish(&replacement_child).await;
            assert!(routes.snapshot("integration").await.is_none());
            routes
                .update(3, incarnation, 5, configuration(fx.config.clone()))
                .await
                .unwrap();
            let readded = routes
                .snapshot("integration")
                .await
                .unwrap()
                .1
                .stdio
                .unwrap();
            readded.set_test_sandbox(fx.sandbox.clone());
            let readded_child = readded.ensure_started().await.unwrap();
            claim.shutdown().await;
            assert!(registry.read().await.is_empty());
            assert!(!claim.set_stdio_launch_context(
                std::env::temp_dir(),
                std::env::temp_dir(),
                None
            ));
            finish(&readded_child).await;
            assert!(matches!(
                readded.ensure_started().await,
                Err(super::super::stdio::LaunchError::Unavailable)
            ));
        })
        .await;
    }
}

#[cfg(test)]
mod stdio_bridge_tests {
    use super::*;
    use crate::{engine::RuntimeEngine, mcp_proxy::stdio::bridge::tests::fixture};
    use serde_json::{json, Value};

    #[tokio::test]
    async fn stdio_dispatch_observes_rpc_results_and_process_failures_without_credentials_refresh()
    {
        crate::test_clock::frozen(async {
            let Some(mut fx)=fixture() else{return};
            fx.config.env.insert("TOKEN".into(),"secret-value".into());
            let engine=RuntimeEngine::new();let mut signals=engine.subscribe_signals();
            let incarnation=Uuid::new_v4();
            let routes=DirectRoutes::new(AgentId::new("42"),DirectMcpConfig {
                execution_generation:3,spawn_incarnation_id:incarnation,revision:1,
                servers:HashMap::from([("custom".into(),McpUpstreamServer::Stdio(fx.config.clone()))]),
                signals:engine.signal_sender(),transport:Default::default(),stdio_launchers:fx.launchers.clone(),
            }).unwrap();
            let launch=routes.snapshot("integration").await.unwrap().1.stdio.unwrap();
            launch.set_test_sandbox(fx.sandbox.clone());
            let call=|value: Value| { let routes=routes.clone(); async move {
                routes.forward("integration",Method::POST,HeaderMap::new(),Body::from(value.to_string())).await
            }};
            // Context is mandatory and the refusal is an invocation transport failure.
            assert_eq!(call(json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo"}})).await.status(),StatusCode::SERVICE_UNAVAILABLE);
            let signal=signals.recv().await.unwrap();assert!(matches!(signal,Signal::ExternalMcpCall{http_status:0,status:McpCallStatus::Error,..}));
            let context=fx.context.snapshot_for_test();routes.set_launch_context(context.working_dir,context.cache_dir,context.repos_dir);
            let mut last_child = None;
            for (id,name,expect_status) in [(1,"echo",200),(2,"error",200),(3,"die",0)] {
                if name == "die" { last_child = Some(launch.ensure_started().await.unwrap()); }
                let response=call(json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name}})).await;
                let bytes=axum::body::to_bytes(response.into_body(),1024*1024).await.unwrap();
                if name=="die" {assert!(std::str::from_utf8(&bytes).unwrap().contains("MCP server process exited"));}
                let Signal::ExternalMcpCall{agent_id,execution_generation,spawn_incarnation_id,alias,integration_id,http_status,status,error,..}=signals.recv().await.unwrap() else{panic!("expected call observation")};
                assert_eq!(agent_id,AgentId::new("42"));assert_eq!(execution_generation,3);assert_eq!(spawn_incarnation_id,incarnation);
                assert_eq!(alias,"custom");assert_eq!(integration_id,"integration");assert_eq!(http_status,expect_status);
                assert_eq!(status,if name=="echo"{McpCallStatus::Ok}else{McpCallStatus::Error});
                assert_eq!(error.as_deref(),match name {"echo"=>None,"error"=>Some("fixture error"),_=>Some("MCP server process exited")});
            }
            let child = last_child.unwrap();
            let mut exit=child.exited();exit.wait_for(|exit|exit.is_some()).await.unwrap();
            tokio::time::advance(Duration::from_secs(5)+Duration::from_millis(1)).await;child.wait_finished().await;
            let Signal::McpStdioExited{exit_code,stderr_tail,error,..}=signals.recv().await.unwrap() else{panic!("expected exit signal")};
            assert_eq!(exit_code,Some(7));assert_eq!(error,None);assert!(stderr_tail.contains("[redacted]"));assert!(!stderr_tail.contains("secret-value"));
            assert!(signals.try_recv().is_err());routes.close().await;
            // A route with a missing selected launcher signals exactly one launch failure.
            let routes=DirectRoutes::new(AgentId::new("42"),DirectMcpConfig {
                execution_generation:3,spawn_incarnation_id:incarnation,revision:1,
                servers:HashMap::from([("custom".into(),McpUpstreamServer::Stdio(fx.config.clone()))]),
                signals:engine.signal_sender(),transport:Default::default(),stdio_launchers:Default::default(),
            }).unwrap();
            let context=fx.context.snapshot_for_test();routes.set_launch_context(context.working_dir,context.cache_dir,context.repos_dir);
            for _ in 0..3 {
                assert_eq!(routes.forward("integration",Method::POST,HeaderMap::new(),Body::from(json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo"}}).to_string())).await.status(),StatusCode::SERVICE_UNAVAILABLE);
                assert!(matches!(signals.recv().await.unwrap(),Signal::McpStdioExited{error:Some(crate::types::McpStdioError::LauncherNotFound),..}));
                assert!(matches!(signals.recv().await.unwrap(),Signal::ExternalMcpCall{http_status:0,..}));
            }
            assert_eq!(routes.forward("integration",Method::POST,HeaderMap::new(),Body::from(json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo"}}).to_string())).await.status(),StatusCode::SERVICE_UNAVAILABLE);
            let Signal::ExternalMcpCall{http_status,error,..}=signals.recv().await.unwrap() else{panic!()};
            assert_eq!(http_status,0);assert_eq!(error.as_deref(),Some("MCP server is cooling down"));assert!(signals.try_recv().is_err());routes.close().await;
        }).await;
    }

    fn session_headers(session: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("mcp-session-id", session.parse().unwrap());
        headers
    }
    async fn sse_messages(response: Response) -> Vec<Value> {
        let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec())
            .unwrap()
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| serde_json::from_str(data).unwrap())
            .collect()
    }
    async fn next_message(
        stream: &mut (impl futures_util::Stream<Item = Result<bytes::Bytes, axum::Error>> + Unpin),
    ) -> Value {
        let bytes = stream.next().await.unwrap().unwrap();
        let text = std::str::from_utf8(&bytes).unwrap();
        serde_json::from_str(
            text.lines()
                .find_map(|line| line.strip_prefix("data: "))
                .unwrap(),
        )
        .unwrap()
    }
    fn log(level: &str, logger: Option<&str>, data: &str) -> Value {
        let mut params = json!({"level": level, "data": data});
        if let Some(logger) = logger {
            params["logger"] = json!(logger);
        }
        json!({"jsonrpc":"2.0","method":"notifications/message","params":params})
    }
    fn tool_call(id: u64, name: &str, cause: &str) -> Value {
        json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":name,"arguments":{"cause":cause}}})
    }
    async fn call_signal(
        signals: &mut tokio::sync::broadcast::Receiver<Signal>,
    ) -> (Option<String>, McpCallStatus, u16, Option<String>) {
        let Signal::ExternalMcpCall {
            tool,
            status,
            http_status,
            error,
            ..
        } = signals.recv().await.unwrap()
        else {
            panic!("expected call observation")
        };
        (tool, status, http_status, error)
    }
    fn appended_block(response: &Value) -> String {
        let content = response["result"]["content"].as_array().unwrap();
        assert_eq!(content.len(), 2, "{response}");
        content[1]["text"].as_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn stdio_failed_calls_carry_redacted_server_log_diagnostics() {
        crate::test_clock::frozen(async {
            let Some(mut fx) = fixture() else { return };
            fx.config.env.insert("TOKEN".into(), "secret-value".into());
            let engine = RuntimeEngine::new();
            let mut signals = engine.subscribe_signals();
            let routes = DirectRoutes::new(
                AgentId::new("42"),
                DirectMcpConfig {
                    execution_generation: 3,
                    spawn_incarnation_id: Uuid::new_v4(),
                    revision: 1,
                    servers: HashMap::from([(
                        "custom".into(),
                        McpUpstreamServer::Stdio(fx.config.clone()),
                    )]),
                    signals: engine.signal_sender(),
                    transport: Default::default(),
                    stdio_launchers: fx.launchers.clone(),
                },
            )
            .unwrap();
            let launch = routes.snapshot("integration").await.unwrap().1.stdio.unwrap();
            launch.set_test_sandbox(fx.sandbox.clone());
            let context = fx.context.snapshot_for_test();
            routes.set_launch_context(context.working_dir, context.cache_dir, context.repos_dir);
            let initialized = routes
                .forward(
                    "integration",
                    Method::POST,
                    HeaderMap::new(),
                    Body::from(json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}).to_string()),
                )
                .await;
            let session = initialized.headers()["mcp-session-id"].to_str().unwrap().to_string();
            sse_messages(initialized).await;
            // Notifications route to the open GET stream, independent of POST timing.
            let mut get = routes
                .forward("integration", Method::GET, session_headers(&session), Body::empty())
                .await
                .into_body()
                .into_data_stream();
            let post = |value: Value| {
                let routes = routes.clone();
                let headers = session_headers(&session);
                async move {
                    routes
                        .forward("integration", Method::POST, headers, Body::from(value.to_string()))
                        .await
                }
            };

            // One failing call: the block reaches the agent and the event, redacted.
            let response = sse_messages(post(tool_call(1, "toolfail", "cause-one")).await).await;
            assert_eq!(response.len(), 1);
            let block = appended_block(&response[0]);
            assert_eq!(
                block,
                "MCP server error log:\n[error] fixture: cause-one [redacted]"
            );
            assert_eq!(response[0]["result"]["content"][0]["text"], "Error executing tool toolfail");
            // Forwarded notifications are unchanged, raw text included.
            assert_eq!(next_message(&mut get).await, log("warning", None, "warning-noise"));
            assert_eq!(
                next_message(&mut get).await,
                log("error", Some("fixture"), "cause-one secret-value")
            );
            let (tool, status, http_status, error) = call_signal(&mut signals).await;
            assert_eq!(tool.as_deref(), Some("toolfail"));
            assert_eq!((status, http_status), (McpCallStatus::Error, 200));
            assert_eq!(error.as_deref(), Some(format!("Error executing tool toolfail\n{block}").as_str()));

            // Success keeps the response untouched.
            let response = sse_messages(post(tool_call(2, "echo", "")).await).await;
            assert_eq!(response[0]["result"], json!({"echo":{"name":"echo","arguments":{"cause":""}}}));
            let (_, status, _, error) = call_signal(&mut signals).await;
            assert_eq!((status, error), (McpCallStatus::Ok, None));

            // Overlapping failures: entries cannot be attributed, so both say so.
            let held = post(tool_call(3, "holdfail", "cause-a")).await;
            assert_eq!(
                next_message(&mut get).await,
                log("error", Some("fixture"), "cause-a secret-value")
            );
            let response = sse_messages(post(tool_call(4, "toolfail", "cause-b")).await).await;
            let concurrent = "MCP server error log (other calls were running; entries may belong to them):";
            assert_eq!(
                appended_block(&response[0]),
                format!("{concurrent}\n[error] fixture: cause-b [redacted]")
            );
            next_message(&mut get).await;
            next_message(&mut get).await;
            let (tool, status, _, error) = call_signal(&mut signals).await;
            assert_eq!((tool.as_deref(), status), (Some("toolfail"), McpCallStatus::Error));
            assert!(!error.unwrap().contains("cause-a"));
            sse_messages(post(tool_call(5, "flush", "")).await).await;
            let response = sse_messages(held).await;
            let block = appended_block(&response[0]);
            assert_eq!(
                block,
                format!("{concurrent}\n[error] fixture: cause-a [redacted]\n[error] fixture: cause-b [redacted]")
            );
            let mut observed = HashMap::new();
            for _ in 0..2 {
                let (tool, status, _, error) = call_signal(&mut signals).await;
                observed.insert(tool.unwrap(), (status, error));
            }
            assert_eq!(observed["flush"], (McpCallStatus::Ok, None));
            assert_eq!(
                observed["holdfail"],
                (McpCallStatus::Error, Some(format!("Error executing tool holdfail\n{block}")))
            );
            assert!(signals.try_recv().is_err());
            routes.close().await;
        })
        .await;
    }
}
