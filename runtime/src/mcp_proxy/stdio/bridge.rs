//! One Streamable HTTP session per integration process. No public-network or
//! credential refresh behavior is shared with the HTTP upstream transport.
use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use bytes::Bytes;
use futures_util::stream;
use serde_json::{json, Value};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    sync::{mpsc, oneshot, watch},
};
use uuid::Uuid;

use super::{LaunchError, RunningChild, StdioRoute, MCP_CALL_TIMEOUT, STDIO_WRITE_TIMEOUT};
use crate::{
    mcp_proxy::direct::{call_error, clean_text, tool_failure, CallObservation, DIAGNOSTICS_BYTES},
    redaction::Redactor,
    types::{McpCallStatus, McpStdioError},
};

const MAX_PENDING: usize = 256;
const MAX_LINE: usize = 16 * 1024 * 1024;
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);
const RPC_TIMEOUT_MESSAGE: &str = "MCP stdio RPC timed out";
const EXIT_MESSAGE: &str = "MCP server process exited";
const LOG_HEADER: &str = "MCP server error log:";
const CONCURRENT_LOG_HEADER: &str =
    "MCP server error log (other calls were running; entries may belong to them):";
type SessionResult = Option<String>;

#[derive(Default)]
pub(super) struct Bridge {
    state: Mutex<State>,
    operations: tokio::sync::Mutex<()>,
    /// Masks the route's env values in server-log diagnostics. `None` when
    /// registration failed: no diagnostics or tool text are recorded then.
    redactor: Option<Redactor>,
}
#[derive(Default)]
struct State {
    retired: bool,
    epoch: u64,
    child: Option<Arc<RunningChild>>,
    session: Option<String>,
    initializing: Option<Uuid>,
    initializing_key: Option<String>,
    // Disconnected RPCs retain only their id until the late response arrives,
    // preventing that response from being delivered to a reused request id.
    inflight: HashSet<String>,
    sequence: u64,
    pending: HashMap<String, Pending>,
    get: Option<Output>,
}
struct Output {
    token: Uuid,
    tx: mpsc::Sender<Bytes>,
    cancel: Option<watch::Sender<bool>>,
}
struct Pending {
    _timeout_cancel: oneshot::Sender<()>,
    output: Output,
    sequence: u64,
    // Reserve terminal capacity independently of unsolicited server messages.
    terminal: mpsc::OwnedPermit<Bytes>,
    open: bool,
    id: Value,
    initialize: Option<oneshot::Sender<SessionResult>>,
    observer: Option<CallObservation>,
    redactor: Option<Redactor>,
    /// Error-level server-log entries received while this call was pending.
    diagnostics: String,
    diagnostics_full: bool,
    /// Another tracked call was pending when an entry arrived. Notifications
    /// carry no request id, so such entries may belong to that call.
    concurrent: bool,
}
impl Pending {
    fn tracks(&self) -> bool {
        self.observer.as_ref().is_some_and(CallObservation::tracks)
    }
    fn collect(&mut self, entry: &str, concurrent: bool) {
        if self.diagnostics_full {
            return;
        }
        self.concurrent |= concurrent;
        self.diagnostics_full = !append_entry(&mut self.diagnostics, entry);
    }
    fn block(&self) -> Option<String> {
        if self.diagnostics.is_empty() {
            return None;
        }
        let header = if self.concurrent {
            CONCURRENT_LOG_HEADER
        } else {
            LOG_HEADER
        };
        Some(format!("{header}\n{}", self.diagnostics))
    }
    fn finish(mut self, mut message: Value, success: bool, session: SessionResult) {
        let mut outcome = (McpCallStatus::Ok, None);
        if success && self.tracks() {
            if let Some(text) = tool_failure(&message) {
                let block = self.block();
                if let Some(block) = &block {
                    append_block(&mut message, block);
                }
                let error = self
                    .redactor
                    .as_ref()
                    .and_then(|redactor| call_error(redactor, &text, block.as_deref()));
                outcome = (McpCallStatus::Error, error);
            }
        }
        // A dropped/full receiver is a disconnected HTTP request, not a JSON-RPC
        // cancellation. Its late response is discarded without stopping the child.
        let delivered = !self.output.tx.is_closed();
        self.terminal.send(event(&message));
        if let Some(done) = self.initialize.take() {
            let _ = done.send(session);
        }
        match self.observer.take() {
            Some(mut observer) if delivered && success => {
                observer.resolve(&self.id.to_string(), 200, outcome.0, outcome.1);
            }
            Some(observer) if delivered => {
                let error = if message["error"]["message"] == RPC_TIMEOUT_MESSAGE {
                    RPC_TIMEOUT_MESSAGE
                } else {
                    EXIT_MESSAGE
                };
                observer.complete(0, Some(error.into()));
            }
            _ => {}
        }
    }
}
/// Appends one entry within the block budget. The longer header is reserved so
/// the block fits whichever header it gets. An entry that does not fully fit is
/// cut at a char boundary and returns false: collection stops there.
fn append_entry(diagnostics: &mut String, entry: &str) -> bool {
    let budget = DIAGNOSTICS_BYTES - CONCURRENT_LOG_HEADER.len() - 1;
    let separator = usize::from(!diagnostics.is_empty());
    let remaining = budget.saturating_sub(diagnostics.len() + separator);
    let mut end = entry.len().min(remaining);
    while !entry.is_char_boundary(end) {
        end -= 1;
    }
    if end > 0 {
        if separator == 1 {
            diagnostics.push('\n');
        }
        diagnostics.push_str(&entry[..end]);
    }
    end == entry.len()
}
/// The agent sees the server-log block with the failed result: as an extra
/// text item of an `isError` result, or after a JSON-RPC error message.
fn append_block(message: &mut Value, block: &str) {
    if let Some(error) = message.get_mut("error").and_then(Value::as_object_mut) {
        let text = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let text = format!("{text}\n\n{block}");
        error.insert("message".into(), Value::String(text));
    } else if let Some(result) = message.get_mut("result").and_then(Value::as_object_mut) {
        if let Some(content) = result
            .entry("content")
            .or_insert_with(|| json!([]))
            .as_array_mut()
        {
            content.push(json!({"type": "text", "text": block}));
        }
    }
}
/// Error-or-higher `notifications/message` as `[level] logger: data`.
fn log_entry(message: &Value) -> Option<String> {
    if message.get("method")?.as_str()? != "notifications/message" {
        return None;
    }
    let params = message.get("params")?;
    let level = params.get("level")?.as_str()?;
    if !matches!(level, "error" | "critical" | "alert" | "emergency") {
        return None;
    }
    let data = match params.get("data") {
        Some(Value::String(data)) => data.clone(),
        Some(data) => data.to_string(),
        None => String::new(),
    };
    Some(match params.get("logger").and_then(Value::as_str) {
        Some(logger) => format!("[{level}] {logger}: {data}"),
        None => format!("[{level}] {data}"),
    })
}
impl Bridge {
    pub(super) fn new(redactor: Option<Redactor>) -> Self {
        Self {
            redactor,
            ..Self::default()
        }
    }
    pub(super) fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.retired = true;
        state.reset(true);
    }
    fn ended(&self, launch: Uuid) {
        let mut state = self.state.lock().unwrap();
        if state
            .child
            .as_ref()
            .is_some_and(|child| child.launch_id == launch)
        {
            state.reset(false);
        }
    }
    async fn route_message(
        &self,
        launch: Uuid,
        message: Value,
        kind: MessageKind,
    ) -> Option<Value> {
        // Redacted once outside the lock; `take` keeps routing retries from
        // collecting the same notification twice.
        let mut entry = match (&kind, &self.redactor) {
            (MessageKind::Notification, Some(redactor)) => {
                log_entry(&message).map(|entry| clean_text(redactor, &entry, DIAGNOSTICS_BYTES))
            }
            _ => None,
        };
        loop {
            let destination = {
                let mut state = self.state.lock().unwrap();
                if state.retired
                    || state
                        .child
                        .as_ref()
                        .is_none_or(|child| child.launch_id != launch)
                {
                    return None;
                }
                if let Some(entry) = entry.take().filter(|entry| !entry.is_empty()) {
                    state.collect(&entry);
                }
                match &kind {
                    MessageKind::Response { key } => {
                        state.inflight.remove(key);
                        let session = if state.initializing_key.as_ref() == Some(key) {
                            state.initializing = None;
                            state.initializing_key = None;
                            if initialize_result(&message) {
                                let session = Uuid::new_v4().to_string();
                                state.session = Some(session.clone());
                                Some(session)
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if let Some(pending) = state.pending.remove(key) {
                            pending.finish(message, true, session);
                        }
                        return None;
                    }
                    MessageKind::Request { .. } | MessageKind::Notification => state
                        .get
                        .as_ref()
                        .filter(|output| !output.tx.is_closed())
                        .or_else(|| {
                            state
                                .pending
                                .values()
                                .filter(|p| p.open && !p.output.tx.is_closed())
                                .max_by_key(|p| p.sequence)
                                .map(|p| &p.output)
                        })
                        .map(|output| (output.tx.clone(), output.cancel.clone())),
                }
            };
            let delivered = match destination {
                Some((output, cancel)) => {
                    let mut cancel = cancel.map(|cancel| cancel.subscribe());
                    let sent = tokio::select! {
                        biased;
                        _ = cancelled(&mut cancel) => false,
                        sent = output.send(event(&message)) => sent.is_ok(),
                    };
                    if !sent {
                        continue;
                    }
                    true
                }
                None => false,
            };
            return if !delivered && matches!(kind, MessageKind::Request { .. }) {
                Some(
                    json!({"jsonrpc":"2.0","id":message["id"],"error":{"code":-32603,"message":"No HTTP stream available"}}),
                )
            } else {
                None
            };
        }
    }
}
impl State {
    fn collect(&mut self, entry: &str) {
        let tracked = self.pending.values().filter(|p| p.tracks()).count();
        for pending in self.pending.values_mut().filter(|p| p.tracks()) {
            pending.collect(entry, tracked > 1);
        }
    }
    fn reset(&mut self, intentional: bool) {
        self.epoch = self.epoch.wrapping_add(1);
        self.session = None;
        self.initializing = None;
        self.initializing_key = None;
        self.inflight.clear();
        if let Some(output) = self.get.take() {
            if let Some(cancel) = output.cancel {
                cancel.send_replace(true);
            }
        }
        if let Some(child) = self.child.take() {
            child.request_stop(intentional, None);
        }
        for (_, pending) in self.pending.drain() {
            let message = exit_response(&pending.id);
            pending.finish(message, false, None);
        }
    }
    fn check_session(&self, headers: &HeaderMap, initialize: bool) -> Result<(), StatusCode> {
        if self.retired {
            return Err(StatusCode::NOT_FOUND);
        }
        match headers.get("mcp-session-id") {
            Some(id)
                if self
                    .session
                    .as_deref()
                    .is_none_or(|session| id.as_bytes() != session.as_bytes()) =>
            {
                Err(StatusCode::NOT_FOUND)
            }
            None if self.session.is_some() && !initialize => Err(StatusCode::BAD_REQUEST),
            _ => Ok(()),
        }
    }
}
/// Body and in-flight initialize ownership. Drop removes only this request's
/// registration; it never sends notifications/cancelled or stops the process.
struct Registration {
    bridge: Arc<Bridge>,
    token: Uuid,
    key: Option<String>,
    initialize: bool,
    cancel: Option<watch::Sender<bool>>,
}
impl Drop for Registration {
    fn drop(&mut self) {
        let mut state = self.bridge.state.lock().unwrap();
        if let Some(key) = &self.key {
            if state
                .pending
                .get(key)
                .is_some_and(|p| p.output.token == self.token)
            {
                state.pending.remove(key);
            }
        } else if state
            .get
            .as_ref()
            .is_some_and(|output| output.token == self.token)
        {
            state.get = None;
        }
        if self.initialize && state.initializing == Some(self.token) {
            state.initializing = None;
        }
    }
}
async fn cancelled(cancel: &mut Option<watch::Receiver<bool>>) {
    match cancel {
        Some(cancel) => {
            let _ = cancel.wait_for(|stop| *stop).await;
        }
        None => std::future::pending::<()>().await,
    }
}
fn event(value: &Value) -> Bytes {
    Bytes::from(format!("event: message\ndata: {}\n\n", value))
}
fn exit_response(id: &Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":EXIT_MESSAGE}})
}
fn sse(rx: mpsc::Receiver<Bytes>, registration: Registration, session: SessionResult) -> Response {
    let cancel = registration.cancel.as_ref().map(watch::Sender::subscribe);
    let body = Body::from_stream(stream::unfold(
        (rx, registration, cancel),
        |(mut rx, guard, mut cancel)| async move {
            let bytes = tokio::select! {
                biased;
                _ = cancelled(&mut cancel) => None,
                bytes = rx.recv() => bytes,
            };
            bytes.map(|bytes| (Ok::<_, Infallible>(bytes), (rx, guard, cancel)))
        },
    ));
    let mut response = (
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache"),
        ],
        body,
    )
        .into_response();
    if let Some(session) = session {
        response
            .headers_mut()
            .insert("mcp-session-id", HeaderValue::from_str(&session).unwrap());
    }
    response
}
#[derive(Debug)]
pub(in crate::mcp_proxy) enum MessageKind {
    Request { key: String, method: String },
    Notification,
    Response { key: String },
}
pub(in crate::mcp_proxy) fn classify(message: &Value) -> Option<MessageKind> {
    let object = message.as_object()?;
    if object.get("jsonrpc")?.as_str()? != "2.0" {
        return None;
    }
    if let Some(method) = object.get("method") {
        let method = method.as_str()?.to_string();
        if method.is_empty() || object.contains_key("result") || object.contains_key("error") {
            return None;
        }
        if object
            .get("params")
            .is_some_and(|p| !p.is_object() && !p.is_array())
        {
            return None;
        }
        return match object.get("id") {
            None => Some(MessageKind::Notification),
            Some(id) if id.is_string() || id.is_number() => Some(MessageKind::Request {
                key: id.to_string(),
                method,
            }),
            _ => None,
        };
    }
    let id = object.get("id")?;
    if !id.is_null() && !id.is_string() && !id.is_number() {
        return None;
    }
    match (object.get("result"), object.get("error")) {
        (Some(_), None) => {}
        (None, Some(error))
            if error.get("code").is_some_and(Value::is_i64)
                && error.get("message").is_some_and(Value::is_string) => {}
        _ => return None,
    }
    Some(MessageKind::Response {
        key: id.to_string(),
    })
}
fn initialize_result(message: &Value) -> bool {
    let result = &message["result"];
    result.get("protocolVersion").is_some_and(Value::is_string)
        && result.get("capabilities").is_some_and(Value::is_object)
        && result
            .pointer("/serverInfo/name")
            .is_some_and(Value::is_string)
        && result
            .pointer("/serverInfo/version")
            .is_some_and(Value::is_string)
}
impl StdioRoute {
    pub(in crate::mcp_proxy) async fn forward(
        self: &Arc<Self>,
        method: Method,
        headers: HeaderMap,
        body: Vec<u8>,
        observer: Option<CallObservation>,
    ) -> Response {
        let bridge = &self.bridge;
        let value: Value = if method == Method::POST {
            match serde_json::from_slice(&body) {
                Ok(value) => value,
                Err(_) => return StatusCode::BAD_REQUEST.into_response(),
            }
        } else {
            Value::Null
        };
        let kind = if method == Method::POST {
            match classify(&value) {
                Some(kind) => Some(kind),
                None => return StatusCode::BAD_REQUEST.into_response(),
            }
        } else {
            None
        };
        let initialize =
            matches!(&kind, Some(MessageKind::Request { method, .. }) if method == "initialize");
        let token = Uuid::new_v4();
        // Reserve before waiting on the launch gate: overlapping initializes
        // conflict even when exec or predecessor cleanup is still in progress.
        let mut init_guard = if initialize {
            let mut state = bridge.state.lock().unwrap();
            if let Err(status) = state.check_session(&headers, true) {
                return status.into_response();
            }
            if state.initializing.is_some() {
                return StatusCode::CONFLICT.into_response();
            }
            state.initializing = Some(token);
            Some(Registration {
                bridge: bridge.clone(),
                token,
                key: None,
                initialize: true,
                cancel: None,
            })
        } else {
            None
        };
        let serial = bridge.operations.lock().await;
        {
            let mut state = bridge.state.lock().unwrap();
            if let Err(status) = state.check_session(&headers, initialize) {
                return status.into_response();
            }
            if method == Method::GET {
                if state.session.is_none() {
                    return StatusCode::BAD_REQUEST.into_response();
                }
                let (tx, rx) = mpsc::channel(64);
                let cancel = watch::channel(false).0;
                if let Some(previous) = state.get.take() {
                    if let Some(cancel) = previous.cancel {
                        cancel.send_replace(true);
                    }
                }
                state.get = Some(Output {
                    token,
                    tx,
                    cancel: Some(cancel.clone()),
                });
                return sse(
                    rx,
                    Registration {
                        bridge: bridge.clone(),
                        token,
                        key: None,
                        initialize: false,
                        cancel: Some(cancel),
                    },
                    None,
                );
            }
            if method == Method::DELETE {
                if state.session.is_none() {
                    return StatusCode::BAD_REQUEST.into_response();
                }
                state.reset(true);
                return StatusCode::NO_CONTENT.into_response();
            }
            if method != Method::POST {
                return StatusCode::METHOD_NOT_ALLOWED.into_response();
            }
            if initialize && state.session.is_some() {
                state.reset(true);
                state.initializing = Some(token);
                self.stop_active();
            }
            if let Some(MessageKind::Request { key, .. }) = &kind {
                if state.inflight.contains(key) {
                    return StatusCode::CONFLICT.into_response();
                }
                if state.inflight.len() >= MAX_PENDING {
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
            }
        }
        let epoch = bridge.state.lock().unwrap().epoch;
        let child = match self.ensure_started().await {
            Ok(child) => child,
            Err(error) => {
                let message = match error {
                    LaunchError::Cooldown => "MCP server is cooling down",
                    LaunchError::Unavailable => "stdio MCP transport is unavailable",
                    LaunchError::Failed(_) => EXIT_MESSAGE,
                };
                if let Some(observer) = observer {
                    observer.complete(0, Some(message.into()));
                }
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    axum::Json(exit_response(&value["id"])),
                )
                    .into_response();
            }
        };
        let installed = {
            let state = bridge.state.lock().unwrap();
            state
                .child
                .as_ref()
                .is_some_and(|active| active.launch_id == child.launch_id)
        };
        if !installed {
            let stdout = child.take_stdout().await;
            let mut state = bridge.state.lock().unwrap();
            if state.retired || state.epoch != epoch {
                child.stop();
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            state.child = Some(child.clone());
            if let Some(stdout) = stdout {
                tokio::spawn(read_stdout(Arc::downgrade(bridge), child.clone(), stdout));
            }
        }
        let mut guard = None;
        let mut output = None;
        let mut initialized = None;
        let deadline = tokio::time::Instant::now() + INITIALIZE_TIMEOUT;
        if let Some(MessageKind::Request { key, .. }) = kind {
            let (tx, rx) = mpsc::channel(64);
            let (done, received) = oneshot::channel();
            let mut state = bridge.state.lock().unwrap();
            if state.retired || state.epoch != epoch {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            state.sequence = state.sequence.wrapping_add(1);
            let sequence = state.sequence;
            let terminal = tx.clone().try_reserve_owned().unwrap();
            state.inflight.insert(key.clone());
            if initialize {
                state.initializing_key = Some(key.clone());
                // After commitment, disconnect removes the HTTP pending entry,
                // not the initialize operation or its independent deadline.
                init_guard.as_mut().unwrap().initialize = false;
                let bridge = Arc::downgrade(bridge);
                let child = child.clone();
                tokio::spawn(async move {
                    tokio::time::sleep_until(deadline).await;
                    if let Some(bridge) = bridge.upgrade() {
                        let state = bridge.state.lock().unwrap();
                        let due = state.initializing == Some(token)
                            && state
                                .child
                                .as_ref()
                                .is_some_and(|active| active.launch_id == child.launch_id);
                        if due {
                            child.fail(McpStdioError::InitializeTimedOut);
                        }
                        drop(state);
                        if due {
                            bridge.ended(child.launch_id);
                        }
                    }
                });
            }
            let timeout_bridge = Arc::downgrade(bridge);
            let timeout_key = key.clone();
            let (timeout_cancel, timeout_cancelled) = oneshot::channel::<()>();
            let call_deadline = tokio::time::Instant::now() + MCP_CALL_TIMEOUT;
            tokio::spawn(async move {
                tokio::select! {
                    _ = timeout_cancelled => return,
                    _ = tokio::time::sleep_until(call_deadline) => {},
                }
                if let Some(bridge) = timeout_bridge.upgrade() {
                    let mut state = bridge.state.lock().unwrap();
                    if state
                        .pending
                        .get(&timeout_key)
                        .is_some_and(|pending| pending.output.token == token)
                    {
                        let pending = state.pending.remove(&timeout_key).unwrap();
                        let message = json!({"jsonrpc":"2.0", "id":pending.id, "error":{"code":-32000,"message":RPC_TIMEOUT_MESSAGE}});
                        tracing::warn!("MCP stdio RPC timed out");
                        // Keep inflight's id reservation until the late response or child exit.
                        pending.finish(message, false, None);
                    }
                }
            });
            state.pending.insert(
                key.clone(),
                Pending {
                    _timeout_cancel: timeout_cancel,
                    output: Output {
                        token,
                        tx,
                        cancel: None,
                    },
                    sequence,
                    terminal,
                    open: false,
                    id: value["id"].clone(),
                    initialize: initialize.then_some(done),
                    observer,
                    redactor: bridge.redactor.clone(),
                    diagnostics: String::new(),
                    diagnostics_full: false,
                    concurrent: false,
                },
            );
            if initialize {
                initialized = Some(received);
            }
            guard = Some(Registration {
                bridge: bridge.clone(),
                token,
                key: Some(key),
                initialize: false,
                cancel: None,
            });
            output = Some(rx);
        }
        drop(serial);
        // The write is owned independently of the HTTP future. A disconnected
        // caller removes its pending receiver but cannot cancel a queued RPC.
        let writer = child.clone();
        let write_bridge = bridge.clone();
        let bytes = serde_json::to_vec(&value).unwrap();
        let sent = tokio::spawn(async move {
            let mut exit = writer.exited();
            let sent = tokio::select! {
                sent = tokio::time::timeout(STDIO_WRITE_TIMEOUT, writer.stdin.send(bytes)) => matches!(sent, Ok(Ok(()))),
                _ = exit.wait_for(|exit| exit.is_some()) => false,
            };
            if !sent {
                tracing::warn!("MCP stdio write queue failed or timed out");
                writer.request_stop(false, None);
                write_bridge.ended(writer.launch_id);
            }
            sent
        })
        .await
        .unwrap_or(false);
        let session = if let Some(initialized) = initialized {
            initialized.await.ok().flatten()
        } else {
            None
        };
        drop(init_guard);
        // Initialize headers wait for its successful result and session id. It
        // cannot accept fallback server messages while no HTTP stream is open.
        if !initialize && sent {
            if let Some(guard) = &guard {
                let mut state = bridge.state.lock().unwrap();
                if let Some(pending) = guard
                    .key
                    .as_ref()
                    .and_then(|key| state.pending.get_mut(key))
                {
                    if pending.output.token == token {
                        pending.open = true;
                    }
                }
            }
        }
        match (output, guard) {
            (Some(rx), Some(guard)) => sse(rx, guard, session),
            _ if sent => StatusCode::ACCEPTED.into_response(),
            _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        }
    }
}
async fn read_stdout(
    bridge: Weak<Bridge>,
    child: Arc<RunningChild>,
    stdout: tokio::process::ChildStdout,
) {
    let mut reader = BufReader::new(stdout);
    let mut exit = child.exited();
    let mut malformed = 0;
    loop {
        let line = tokio::select! {
            line = read_frame(&mut reader) => line,
            _ = exit.wait_for(|exit| exit.is_some()) => break,
        };
        let line = match line {
            Ok(Some(line)) => line,
            Ok(None) | Err(FrameError::Io) => break,
            Err(FrameError::Limit) => {
                child.fail(McpStdioError::StdoutMessageExceededLimit);
                break;
            }
        };
        let message = serde_json::from_slice(&line)
            .ok()
            .and_then(|value| classify(&value).map(|kind| (value, kind)));
        let Some((message, kind)) = message else {
            malformed += 1;
            if malformed > 16 {
                child.fail(McpStdioError::MalformedStdout);
                break;
            }
            continue;
        };
        let Some(bridge) = bridge.upgrade() else {
            child.stop();
            break;
        };
        let response = tokio::select! {
            response = bridge.route_message(child.launch_id, message, kind) => response,
            _ = exit.wait_for(|exit| exit.is_some()) => break,
        };
        if let Some(response) = response {
            let mut exit = child.exited();
            tokio::select! {
                result = tokio::time::timeout(STDIO_WRITE_TIMEOUT, child.stdin.send(serde_json::to_vec(&response).unwrap())) => {
                    if !matches!(result, Ok(Ok(()))) {
                        tracing::warn!("MCP stdio response write failed or timed out");
                        child.request_stop(false, None);
                        break;
                    }
                },
                _ = exit.wait_for(|exit| exit.is_some()) => break
            }
        }
    }
    if let Some(bridge) = bridge.upgrade() {
        bridge.ended(child.launch_id);
    }
}
enum FrameError {
    Io,
    Limit,
}
async fn read_frame<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>, FrameError> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(|_| FrameError::Io)?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Ok(Some(line))
            };
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let count = end.unwrap_or(available.len());
        if line.len() + count > MAX_LINE {
            return Err(FrameError::Limit);
        }
        line.extend_from_slice(&available[..count]);
        reader.consume(count + usize::from(end.is_some()));
        if end.is_some() {
            return Ok(Some(line));
        }
    }
}

#[cfg(test)]
pub(in crate::mcp_proxy) mod tests {
    use super::super::tests::{finish, Fixture};
    use super::*;
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    const SERVER: &str = r#"
import json,sys,os,signal
held=[]
def emit(v): print(json.dumps(v),flush=True)
for line in sys.stdin:
    q=json.loads(line)
    with open('received','a') as f: f.write(json.dumps(q)+'\n')
    method=q.get('method')
    action=q.get('params',{}).get('name') if method=='tools/call' else method
    if action=='initialize':
        if q.get('params',{}).get('hold'): continue
        result={'protocolVersion':'2025-03-26','capabilities':{},'serverInfo':{'name':'fixture','version':'1'}}
        for i in range(q.get('params',{}).get('warmup',0)):
            emit({'jsonrpc':'2.0','method':'notifications/message','params':{'message':str(i)}})
        if q.get('params',{}).get('ask'):
            emit({'jsonrpc':'2.0','id':'init-server','method':'ping'})
            result['preInitializeReply']=json.loads(sys.stdin.readline())
    elif action=='hold': held.append(q); continue
    elif action=='holdfail':
        cause=q['params'].get('arguments',{}).get('cause','')
        emit({'jsonrpc':'2.0','method':'notifications/message','params':{'level':'error','logger':'fixture','data':cause+' '+os.getenv('TOKEN','')}})
        held.append(q); continue
    elif action=='toolfail':
        cause=q['params'].get('arguments',{}).get('cause','')
        emit({'jsonrpc':'2.0','method':'notifications/message','params':{'level':'warning','data':'warning-noise'}})
        emit({'jsonrpc':'2.0','method':'notifications/message','params':{'level':'error','logger':'fixture','data':cause+' '+os.getenv('TOKEN','')}})
        result={'content':[{'type':'text','text':'Error executing tool toolfail'}],'isError':True}
    elif action=='flush':
        for h in held:
            if h.get('params',{}).get('name')=='holdfail': emit({'jsonrpc':'2.0','id':h['id'],'result':{'content':[{'type':'text','text':'Error executing tool holdfail'}],'isError':True}})
            else: emit({'jsonrpc':'2.0','id':h['id'],'result':{'held':True}})
        held=[]; result={}
    elif action=='notify':
        emit({'jsonrpc':'2.0','method':'notifications/fixture','params':{'marker':q.get('params',{})}})
        result={}
    elif action=='ask':
        emit({'jsonrpc':'2.0','id':'server-id','method':'sampling/createMessage','params':{}})
        result={}
    elif action=='pause':
        os.kill(os.getpid(),signal.SIGSTOP);result={}
    elif action=='die':
        sys.stderr.write('secret-one 🌍 '+os.getenv('TOKEN','')+'\n');sys.stderr.flush();sys.exit(7)
    elif action=='malformed':
        for i in range(17): print('not json',flush=True)
        continue
    elif action=='oversize': print('x'*(16*1024*1024+1),flush=True); continue
    elif action=='error':
        emit({'jsonrpc':'2.0','id':q['id'],'error':{'code':-32601,'message':'fixture error'}});continue
    else: result={'echo':q.get('params',{})}
    if 'id' in q and method: emit({'jsonrpc':'2.0','id':q['id'],'result':result})
"#;
    pub(in crate::mcp_proxy) fn fixture() -> Option<Fixture> {
        Fixture::new(&format!(
            "exec /usr/bin/python3 -u -c '{}'",
            SERVER.replace('\'', "'\\''")
        ))
    }
    async fn request(
        route: &Arc<StdioRoute>,
        method: Method,
        session: Option<&str>,
        value: Value,
    ) -> Response {
        let mut headers = HeaderMap::new();
        if let Some(session) = session {
            headers.insert("mcp-session-id", session.parse().unwrap());
        }
        route
            .forward(method, headers, serde_json::to_vec(&value).unwrap(), None)
            .await
    }
    async fn post(route: &Arc<StdioRoute>, session: Option<&str>, value: Value) -> Response {
        request(route, Method::POST, session, value).await
    }
    async fn messages(response: Response) -> Vec<Value> {
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "text/event-stream");
        let body = axum::body::to_bytes(response.into_body(), MAX_LINE * 2)
            .await
            .unwrap();
        String::from_utf8(body.to_vec())
            .unwrap()
            .lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| serde_json::from_str(data).unwrap())
            .collect()
    }
    async fn initialize(route: &Arc<StdioRoute>) -> String {
        let response = post(
            route,
            None,
            json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let session = response.headers()["mcp-session-id"]
            .to_str()
            .unwrap()
            .to_string();
        assert_eq!(
            messages(response).await[0]["result"]["serverInfo"]["name"],
            "fixture"
        );
        session
    }
    async fn cleanup(route: &Arc<StdioRoute>) {
        let active = route.state.lock().unwrap().active.clone();
        route.retire();
        if let Some(child) = active {
            finish(&child).await;
        }
    }
    async fn next(
        stream: &mut (impl futures_util::Stream<Item = Result<Bytes, axum::Error>> + Unpin),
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
    async fn wait_pending(route: &Arc<StdioRoute>, count: usize) {
        while route.bridge.state.lock().unwrap().pending.len() != count {
            tokio::task::yield_now().await;
        }
    }

    #[test]
    fn server_log_block_stays_within_budget_and_keeps_the_first_entry() {
        let mut diagnostics = String::new();
        let first = format!("[error] {}", "a".repeat(500));
        assert!(append_entry(&mut diagnostics, &first));
        let mut full = false;
        for _ in 0..10 {
            if !append_entry(&mut diagnostics, &"b".repeat(500)) {
                full = true;
                break;
            }
        }
        assert!(full);
        assert!(diagnostics.starts_with(&first));
        let block = format!("{CONCURRENT_LOG_HEADER}\n{diagnostics}");
        assert_eq!(block.len(), DIAGNOSTICS_BYTES);
        // An oversized first entry is cut at a char boundary to fill the budget.
        let mut diagnostics = String::new();
        assert!(!append_entry(
            &mut diagnostics,
            &"é".repeat(DIAGNOSTICS_BYTES)
        ));
        assert!(CONCURRENT_LOG_HEADER.len() + 1 + diagnostics.len() <= DIAGNOSTICS_BYTES);
        assert!(diagnostics.len() > DIAGNOSTICS_BYTES - CONCURRENT_LOG_HEADER.len() - 3);
    }
    #[test]
    fn only_error_or_higher_log_notifications_become_entries() {
        let log = |level: &str, data: Value| json!({"jsonrpc":"2.0","method":"notifications/message","params":{"level":level,"logger":"aws","data":data}});
        assert_eq!(log_entry(&log("warning", json!("x"))), None);
        assert_eq!(log_entry(&log("info", json!("x"))), None);
        assert_eq!(
            log_entry(&log("error", json!("denied"))).as_deref(),
            Some("[error] aws: denied")
        );
        assert_eq!(
            log_entry(&log("critical", json!({"code":1}))).as_deref(),
            Some("[critical] aws: {\"code\":1}")
        );
        assert_eq!(
            log_entry(&json!({"jsonrpc":"2.0","method":"notifications/message","params":{"level":"alert","data":"x"}})).as_deref(),
            Some("[alert] x")
        );
        assert_eq!(
            log_entry(
                &json!({"jsonrpc":"2.0","method":"notifications/progress","params":{"level":"error"}})
            ),
            None
        );
    }

    #[tokio::test]
    async fn lazy_launch_strict_jsonrpc_and_initialize_session_validation() {
        crate::test_clock::frozen(async {
            let Some(fx)=fixture() else{return}; let route=fx.route();
            assert!(route.state.lock().unwrap().active.is_none());
            for value in [json!([]), json!([{"jsonrpc":"2.0","id":1,"method":"x"}]), json!({"id":1,"method":"x"}), json!({"jsonrpc":"2.0","id":null,"method":"x"}), json!({"jsonrpc":"2.0","id":1,"result":{},"error":{}})] {
                assert_eq!(post(&route,None,value).await.status(),StatusCode::BAD_REQUEST);
            }
            assert!(route.state.lock().unwrap().active.is_none());
            let session=initialize(&route).await;
            for method in [Method::POST,Method::GET,Method::DELETE] {
                let body=json!({"jsonrpc":"2.0","id":1,"method":"echo"});
                assert_eq!(request(&route,method.clone(),None,body.clone()).await.status(),StatusCode::BAD_REQUEST);
                assert_eq!(request(&route,method,Some("stale"),body).await.status(),StatusCode::NOT_FOUND);
            }
            let response=post(&route,Some(&session),json!({"jsonrpc":"2.0","id":"1","method":"error"})).await;
            assert_eq!(messages(response).await[0]["error"]["code"],-32601);
            for value in [json!({"jsonrpc":"2.0","method":"notifications/initialized"}),json!({"jsonrpc":"2.0","id":"server","result":{}}),json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99}})] {
                assert_eq!(post(&route,Some(&session),value).await.status(),StatusCode::ACCEPTED);
            }
            assert_eq!(request(&route,Method::DELETE,Some(&session),Value::Null).await.status(),StatusCode::NO_CONTENT);
            assert_eq!(request(&route,Method::GET,Some(&session),Value::Null).await.status(),StatusCode::NOT_FOUND);
            cleanup(&route).await;
        }).await;
    }
    #[tokio::test]
    async fn initialize_warmup_notifications_do_not_block_session_headers() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let response = post(
                &route,
                None,
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"warmup":100}}),
            )
            .await;
            assert!(response.headers().contains_key("mcp-session-id"));
            let output = messages(response).await;
            assert_eq!(output.len(), 1);
            assert_eq!(output[0]["result"]["serverInfo"]["name"], "fixture");
            cleanup(&route).await;
        })
        .await;
    }
    #[tokio::test]
    async fn initialize_server_request_without_an_open_stream_gets_a_bridge_error() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let response = post(
                &route,
                None,
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"ask":true}}),
            )
            .await;
            assert!(response.headers().contains_key("mcp-session-id"));
            let output = messages(response).await;
            assert_eq!(output.len(), 1);
            assert_eq!(
                output[0]["result"]["preInitializeReply"]["id"],
                "init-server"
            );
            assert_eq!(
                output[0]["result"]["preInitializeReply"]["error"]["code"],
                -32603
            );
            cleanup(&route).await;
        })
        .await;
    }

    #[tokio::test]
    async fn get_replacement_and_server_message_routing_have_one_destination() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let session = initialize(&route).await;
            let old = request(&route, Method::GET, Some(&session), Value::Null).await;
            let get = request(&route, Method::GET, Some(&session), Value::Null).await;
            assert!(messages(old).await.is_empty());
            let mut get = get.into_body().into_data_stream();
            let response = post(
                &route,
                Some(&session),
                json!({"jsonrpc":"2.0","id":1,"method":"notify","params":{"get":true}}),
            )
            .await;
            assert_eq!(messages(response).await.len(), 1);
            assert_eq!(next(&mut get).await["method"], "notifications/fixture");
            let response = post(
                &route,
                Some(&session),
                json!({"jsonrpc":"2.0","id":2,"method":"ask"}),
            )
            .await;
            assert_eq!(messages(response).await.len(), 1);
            assert_eq!(next(&mut get).await["id"], "server-id");
            drop(get);
            let response = post(
                &route,
                Some(&session),
                json!({"jsonrpc":"2.0","id":3,"method":"notify"}),
            )
            .await;
            let output = messages(response).await;
            assert_eq!(output.len(), 2);
            assert_eq!(output[0]["method"], "notifications/fixture");
            assert_eq!(output[1]["id"], 3);
            // No GET or pending POST: the server request gets a JSON-RPC error.
            assert_eq!(
                post(
                    &route,
                    Some(&session),
                    json!({"jsonrpc":"2.0","method":"ask"})
                )
                .await
                .status(),
                StatusCode::ACCEPTED
            );
            let record = fx.context.snapshot().unwrap().working_dir.join("received");
            loop {
                let received = std::fs::read_to_string(&record).unwrap();
                if received.lines().any(|line| {
                    serde_json::from_str::<Value>(line)
                        .unwrap()
                        .pointer("/error/code")
                        == Some(&json!(-32603))
                }) {
                    break;
                }
                tokio::task::yield_now().await;
            }
            cleanup(&route).await;
        })
        .await;
    }
    #[tokio::test]
    async fn replacing_a_backpressured_get_releases_the_stdout_router() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let session = initialize(&route).await;
            let old = request(&route, Method::GET, Some(&session), Value::Null).await;
            for marker in 0..70 {
                assert_eq!(
                    post(
                        &route,
                        Some(&session),
                        json!({"jsonrpc":"2.0","method":"notify","params":{"marker":marker}})
                    )
                    .await
                    .status(),
                    StatusCode::ACCEPTED
                );
            }
            let new = request(&route, Method::GET, Some(&session), Value::Null).await;
            assert!(messages(old).await.is_empty());
            let mut new = new.into_body().into_data_stream();
            assert_eq!(next(&mut new).await["method"], "notifications/fixture");
            drop(new);
            cleanup(&route).await;
        })
        .await;
    }

    #[tokio::test]
    async fn typed_ids_duplicates_disconnect_and_latest_post_fallback() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let session = initialize(&route).await;
            let a = post(
                &route,
                Some(&session),
                json!({"jsonrpc":"2.0","id":1,"method":"hold"}),
            )
            .await;
            let b = post(
                &route,
                Some(&session),
                json!({"jsonrpc":"2.0","id":"1","method":"hold"}),
            )
            .await;
            assert_eq!(
                post(
                    &route,
                    Some(&session),
                    json!({"jsonrpc":"2.0","id":1,"method":"hold"})
                )
                .await
                .status(),
                StatusCode::CONFLICT
            );
            assert_eq!(
                post(
                    &route,
                    Some(&session),
                    json!({"jsonrpc":"2.0","method":"notify"})
                )
                .await
                .status(),
                StatusCode::ACCEPTED
            );
            let mut b = b.into_body().into_data_stream();
            assert_eq!(next(&mut b).await["method"], "notifications/fixture");
            drop(a);
            wait_pending(&route, 1).await;
            assert_eq!(
                post(
                    &route,
                    Some(&session),
                    json!({"jsonrpc":"2.0","id":1,"method":"hold"})
                )
                .await
                .status(),
                StatusCode::CONFLICT
            );
            let launch = route.ensure_started().await.unwrap().launch_id;
            tokio::time::advance(Duration::from_secs(7200)).await;
            assert_eq!(
                messages(
                    post(
                        &route,
                        Some(&session),
                        json!({"jsonrpc":"2.0","id":2,"method":"flush"})
                    )
                    .await
                )
                .await[0]["id"],
                2
            );
            assert_eq!(next(&mut b).await["id"], "1");
            assert!(b.next().await.is_none());
            assert_eq!(route.ensure_started().await.unwrap().launch_id, launch);
            let record = std::fs::read_to_string(
                fx.context.snapshot().unwrap().working_dir.join("received"),
            )
            .unwrap();
            assert!(!record.contains("notifications/cancelled"));
            cleanup(&route).await;
        })
        .await;
    }
    #[tokio::test]
    async fn pending_bound_and_initialization_serialization_timeout() {
        crate::test_clock::frozen(async {
            let Some(fx)=fixture() else{return};let route=fx.route();
            let init={let route=route.clone();tokio::spawn(async move{post(&route,None,json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{"hold":true}})).await})};
            wait_pending(&route,1).await;
            assert_eq!(post(&route,None,json!({"jsonrpc":"2.0","id":9,"method":"initialize"})).await.status(),StatusCode::CONFLICT);
            tokio::time::advance(INITIALIZE_TIMEOUT+Duration::from_millis(1)).await;
            let result=messages(init.await.unwrap()).await;
            assert_eq!(result[0]["error"]["code"],-32000);
            let child=route.state.lock().unwrap().active.clone().unwrap();finish(&child).await;
            let session=initialize(&route).await;
            let mut responses=Vec::new();
            for id in 0..MAX_PENDING { responses.push(post(&route,Some(&session),json!({"jsonrpc":"2.0","id":id,"method":"hold"})).await); }
            assert_eq!(post(&route,Some(&session),json!({"jsonrpc":"2.0","id":999,"method":"hold"})).await.status(),StatusCode::SERVICE_UNAVAILABLE);
            drop(responses);wait_pending(&route,0).await;cleanup(&route).await;
        }).await;
    }
    #[tokio::test]
    async fn reinitialize_relaunches_and_stale_launch_output_is_discarded() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let first = initialize(&route).await;
            let old = route.ensure_started().await.unwrap();
            let held = post(
                &route,
                Some(&first),
                json!({"jsonrpc":"2.0","id":1,"method":"hold"}),
            )
            .await;
            let init = {
                let route = route.clone();
                tokio::spawn(async move { initialize(&route).await })
            };
            while !*old.stop.borrow() {
                tokio::task::yield_now().await;
            }
            finish(&old).await;
            let second = init.await.unwrap();
            assert_ne!(first, second);
            assert_eq!(messages(held).await[0]["error"]["code"], -32000);
            let response = post(
                &route,
                Some(&second),
                json!({"jsonrpc":"2.0","id":1,"method":"hold"}),
            )
            .await;
            route
                .bridge
                .route_message(
                    old.launch_id,
                    json!({"jsonrpc":"2.0","id":1,"result":"stale"}),
                    MessageKind::Response { key: "1".into() },
                )
                .await;
            assert_eq!(route.bridge.state.lock().unwrap().pending.len(), 1);
            drop(response);
            cleanup(&route).await;
        })
        .await;
    }
    #[tokio::test]
    async fn unexpected_exit_stdout_limit_and_malformed_lines_fail_pending_calls() {
        crate::test_clock::frozen(async {
            for method in ["die", "malformed", "oversize"] {
                let Some(mut fx) = fixture() else { return };
                fx.config.env.insert("TOKEN".into(), "secret-value".into());
                let route = fx.route();
                let session = initialize(&route).await;
                let response = post(
                    &route,
                    Some(&session),
                    json!({"jsonrpc":"2.0","id":1,"method":method}),
                )
                .await;
                let output = messages(response).await;
                assert_eq!(output[0]["error"]["message"], EXIT_MESSAGE);
                assert!(route.bridge.state.lock().unwrap().session.is_none());
                let child = route.state.lock().unwrap().active.clone().unwrap();
                let mut exit = child.exited();
                exit.wait_for(|exit| exit.is_some()).await.unwrap();
                tokio::time::advance(super::super::GRACE + Duration::from_millis(1)).await;
                child.wait_finished().await;
                assert!(!exit.borrow().unwrap().intentional);
                let error = exit.borrow().unwrap().error;
                if method == "malformed" {
                    assert_eq!(error, Some(McpStdioError::MalformedStdout));
                }
                if method == "oversize" {
                    assert_eq!(error, Some(McpStdioError::StdoutMessageExceededLimit));
                }
                cleanup(&route).await;
            }
        })
        .await;
    }
    #[tokio::test]
    async fn disconnected_initialize_keeps_serialization_and_its_timeout() {
        crate::test_clock::frozen(async {
            let Some(fx)=fixture() else{return};let route=fx.route();
            let init={let route=route.clone();tokio::spawn(async move{post(&route,None,json!({"jsonrpc":"2.0","id":0,"method":"initialize","params":{"hold":true}})).await})};
            wait_pending(&route,1).await;
            let child=route.ensure_started().await.unwrap();
            init.abort();let _=init.await;wait_pending(&route,0).await;
            assert_eq!(post(&route,None,json!({"jsonrpc":"2.0","id":9,"method":"initialize"})).await.status(),StatusCode::CONFLICT);
            tokio::time::advance(INITIALIZE_TIMEOUT+Duration::from_millis(1)).await;
            let mut exit=child.exited();exit.wait_for(|exit|exit.is_some()).await.unwrap();
            assert_eq!(exit.borrow().unwrap().error,Some(McpStdioError::InitializeTimedOut));
            assert!(!exit.borrow().unwrap().intentional);finish(&child).await;cleanup(&route).await;
        }).await;
    }
    #[tokio::test]
    async fn stdin_backpressure_and_http_disconnect_do_not_cancel_queued_rpc() {
        crate::test_clock::frozen(async {
            let Some(fx)=fixture() else{return};let route=fx.route();let session=initialize(&route).await;
            let child=route.ensure_started().await.unwrap();
            assert_eq!(post(&route,Some(&session),json!({"jsonrpc":"2.0","method":"pause"})).await.status(),StatusCode::ACCEPTED);
            let record=fx.context.snapshot().unwrap().working_dir.join("received");
            while !std::fs::read_to_string(&record).unwrap().contains("pause"){tokio::task::yield_now().await;}
            let mut blocked=Vec::new();
            for _ in 0..96 {
                let route=route.clone();let session=session.clone();
                blocked.push(tokio::spawn(async move{post(&route,Some(&session),json!({"jsonrpc":"2.0","method":"notifications/fill","params":{"padding":"x".repeat(8192)}})).await}));
            }
            while child.stdin.capacity()!=0{tokio::task::yield_now().await;}
            let request={let route=route.clone();let session=session.clone();tokio::spawn(async move{post(&route,Some(&session),json!({"jsonrpc":"2.0","id":1234,"method":"echo"})).await})};
            wait_pending(&route,1).await;request.abort();let _=request.await;wait_pending(&route,0).await;
            assert_eq!(child.stdin.capacity(),0);
            unsafe{libc::kill(child.pid().unwrap() as i32,libc::SIGCONT);}
            for blocked in blocked {assert_eq!(blocked.await.unwrap().status(),StatusCode::ACCEPTED);}
            while !route.bridge.state.lock().unwrap().inflight.is_empty(){tokio::task::yield_now().await;}
            let received=std::fs::read_to_string(&record).unwrap();assert!(received.contains("1234"));assert!(!received.contains("notifications/cancelled"));
            assert_eq!(child.launch_id,route.ensure_started().await.unwrap().launch_id);cleanup(&route).await;
        }).await;
    }

    #[tokio::test]
    async fn pending_rpc_deadline_reports_error_and_reserves_id() {
        crate::test_clock::frozen(async {
            let Some(fx) = fixture() else { return };
            let route = fx.route();
            let session = initialize(&route).await;
            let response = post(
                &route,
                Some(&session),
                json!({"jsonrpc":"2.0","id":41,"method":"hold"}),
            )
            .await;
            wait_pending(&route, 1).await;
            tokio::time::advance(MCP_CALL_TIMEOUT + Duration::from_millis(1)).await;
            let output = messages(response).await;
            assert_eq!(output[0]["error"]["message"], "MCP stdio RPC timed out");
            assert!(route.bridge.state.lock().unwrap().pending.is_empty());
            assert!(!route.bridge.state.lock().unwrap().inflight.is_empty());
            cleanup(&route).await;
        })
        .await;
    }

    #[tokio::test]
    async fn frame_limit_is_bounded_and_message_validation_rejects_non_rpc() {
        let (mut input, output) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let _ = input.write_all(&vec![b'x'; MAX_LINE + 1]).await;
        });
        assert!(matches!(
            read_frame(&mut BufReader::new(output)).await,
            Err(FrameError::Limit)
        ));
        assert!(classify(&json!({"jsonrpc":"2.0","id":1,"result":null})).is_some());
        assert!(!initialize_result(
            &json!({"jsonrpc":"2.0","id":1,"result":{}})
        ));
        assert!(!initialize_result(
            &json!({"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"x"}})
        ));
        assert!(
            classify(&json!({"jsonrpc":"2.0","id":1,"error":{"code":"bad","message":"x"}}))
                .is_none()
        );
    }
}
