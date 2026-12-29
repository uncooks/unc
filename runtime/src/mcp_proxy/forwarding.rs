//! Safe, pre-dispatch outage holding for unc requests. A dispatched request's
//! read failure is ambiguous and must never become an automatic replay.

use std::sync::Arc;
use std::time::Duration;

use axum::http::{HeaderMap, Method};
use futures_util::{StreamExt, TryStreamExt};
use tokio::sync::{Mutex, Semaphore};
use tokio::time::Instant;

use super::{catalog, ProxyState, RepositoryFlush, CALL_ID_HEADER, FORWARD_REQUEST_HEADERS};

pub(super) const OUTAGE_BUDGET: Duration = Duration::from_secs(240);
/// Whole-budget attempts reuse the proxy pool without rebuilding TLS roots.
/// Leave a small margin so the connect cap fits the request's absolute budget.
pub(super) const SHARED_CONNECT_TIMEOUT: Duration = Duration::from_secs(239);
const HELD_LIMIT: usize = 32;
const GATEWAY_BODY_LIMIT: usize = 64 * 1024;
const BACKOFF: [u64; 5] = [1, 2, 4, 8, 15];

#[derive(Default)]
struct Reachability {
    failures: usize,
    retry_at: Option<Instant>,
}

pub(super) struct Forwarder {
    held: Arc<Semaphore>,
    reachability: Mutex<Reachability>,
    #[cfg(test)]
    read_timeout: std::sync::Mutex<Option<Duration>>,
}

impl Default for Forwarder {
    fn default() -> Self {
        Self {
            held: Arc::new(Semaphore::new(HELD_LIMIT)),
            reachability: Mutex::new(Reachability::default()),
            #[cfg(test)]
            read_timeout: std::sync::Mutex::new(None),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(super) enum ForwardError {
    #[error("unc MCP outage budget exhausted")]
    Unavailable,
    #[error("too many held unc MCP requests")]
    Capacity,
    #[error(transparent)]
    Transport(#[from] reqwest::Error),
}

pub(super) struct Request<'a> {
    pub method: Method,
    pub url: &'a str,
    pub headers: &'a HeaderMap,
    pub body: Vec<u8>,
    pub call_id: Option<&'a str>,
    pub flush: Option<&'a RepositoryFlush>,
    /// False for workers and todo mutations: a gateway can lose the reply after
    /// commit, and a replay can be refused before any receipt check.
    pub retry_gateway: bool,
}

impl Forwarder {
    #[cfg(test)]
    pub(super) fn held_count(&self) -> usize {
        HELD_LIMIT - self.held.available_permits()
    }

    async fn wait(&self, deadline: Instant) -> Result<(), ForwardError> {
        let now = Instant::now();
        if now >= deadline {
            return Err(ForwardError::Unavailable);
        }
        let at = {
            let mut reach = self.reachability.lock().await;
            // Requests that fail together share the same next reachability
            // probe time instead of multiplying the backoff or queueing serially.
            if reach.retry_at.is_none_or(|at| at <= now) {
                let delay = BACKOFF[reach.failures.min(BACKOFF.len() - 1)];
                reach.failures = reach.failures.saturating_add(1);
                reach.retry_at = Some(now + Duration::from_secs(delay));
            }
            reach.retry_at.unwrap().min(deadline)
        };
        tokio::time::sleep_until(at).await;
        if Instant::now() >= deadline {
            Err(ForwardError::Unavailable)
        } else {
            Ok(())
        }
    }

    async fn reachable(&self, state: &Arc<ProxyState>) {
        let recovered = {
            let mut reach = self.reachability.lock().await;
            let recovered = reach.failures != 0;
            *reach = Reachability::default();
            recovered
        };
        if recovered {
            tracing::info!(agent = %state.config.agent_id, "unc MCP control plane reachable after outage");
            catalog::refresh(state.clone());
        }
    }

    pub(super) async fn request(
        &self,
        state: &Arc<ProxyState>,
        request: Request<'_>,
    ) -> Result<reqwest::Response, ForwardError> {
        // This deadline is shared by the flush and every connection attempt.
        // It does not wrap send(): headers may legitimately take >240 seconds.
        let deadline = Instant::now() + OUTAGE_BUDGET;
        // Include initial establishment: a blackholed first connect must not
        // bypass the cap. Admission ends at final headers, never after the body.
        let _permit = self
            .held
            .clone()
            .try_acquire_owned()
            .map_err(|_| ForwardError::Capacity)?;
        if let Some(flush) = request.flush {
            let started = Instant::now();
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(ForwardError::Unavailable);
                }
                if super::await_repository_flush(
                    flush,
                    remaining.min(super::REPOSITORY_FLUSH_TIMEOUT),
                )
                .await
                {
                    tracing::info!(agent = %state.config.agent_id,
                        elapsed_ms = started.elapsed().as_millis() as u64,
                        "flushed repository signals before submit_result");
                    break;
                }
                tracing::debug!(agent = %state.config.agent_id,
                    "holding submit_result until repository signals are acknowledged");
                self.wait(deadline).await?;
            }
        }
        let mut attempts = 0_u32;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(ForwardError::Unavailable);
            }
            let read_timeout = super::UPSTREAM_READ_TIMEOUT;
            #[cfg(test)]
            let read_timeout = self.read_timeout.lock().unwrap().unwrap_or(read_timeout);
            // Reuse the pool when its connection cap fits the remaining budget;
            // retries near the deadline get a precisely shorter connect cap.
            // Neither client has a total timeout, or implicit replay policy.
            let client = if remaining >= SHARED_CONNECT_TIMEOUT
                && read_timeout == super::UPSTREAM_READ_TIMEOUT
            {
                state.client.clone()
            } else {
                reqwest::Client::builder()
                    .connect_timeout(remaining)
                    .read_timeout(read_timeout)
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
                    .build()?
            };
            let mut upstream = client
                .request(request.method.clone(), request.url)
                .bearer_auth(&state.config.session_token)
                .body(request.body.clone());
            for &header in FORWARD_REQUEST_HEADERS {
                if let Some(value) = request.headers.get(header) {
                    upstream = upstream.header(header, value);
                }
            }
            if let Some(id) = request.call_id {
                upstream = upstream.header(CALL_ID_HEADER, id);
            }
            attempts = attempts.saturating_add(1);
            match upstream.send().await {
                Ok(response) if !request.retry_gateway && is_gateway(response.status()) => {
                    return Ok(response);
                }
                Ok(response) => match inspect_gateway(response).await? {
                    Some(response) => {
                        self.reachable(state).await;
                        return Ok(response);
                    }
                    None => {
                        tracing::debug!(agent = %state.config.agent_id, attempts,
                            "holding unc MCP request after gateway outage");
                        self.wait(deadline).await?;
                    }
                },
                Err(error) if error.is_connect() => {
                    tracing::debug!(agent = %state.config.agent_id, attempts,
                        source_chain = %super::error_source_chain(&error),
                        "holding unc MCP request after connection failure");
                    // reqwest's connect tag covers DNS/TCP/TLS establishment,
                    // never a read timeout/reset after HTTP dispatch.
                    self.wait(deadline).await?;
                }
                Err(error) => return Err(error.into()),
            }
        }
    }
}

fn is_gateway(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 502..=504)
}

/// Only gateway responses are read for classification. Bounded bytes are parsed
/// irrespective of Content-Type. Oversized, partial or unreadable bodies are
/// ambiguous: pass through (or fail the read), never retry them.
async fn inspect_gateway(
    response: reqwest::Response,
) -> Result<Option<reqwest::Response>, reqwest::Error> {
    if !is_gateway(response.status()) {
        return Ok(Some(response));
    }
    let status = response.status();
    let headers = response.headers().clone();
    let mut stream = response.bytes_stream();
    let mut chunks = Vec::new();
    let mut bytes = Vec::new();
    let mut complete = true;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        let fits = bytes.len().saturating_add(chunk.len()) <= GATEWAY_BODY_LIMIT;
        if fits {
            bytes.extend_from_slice(&chunk);
        }
        chunks.push(chunk);
        if !fits || has_rpc_envelope(&bytes) {
            complete = false;
            break;
        }
    }
    if complete && !has_rpc_envelope(&bytes) {
        return Ok(None);
    }
    let prefix = futures_util::stream::iter(chunks.into_iter().map(Ok));
    let body = reqwest::Body::wrap_stream(prefix.chain(stream).map_err(std::io::Error::other));
    let mut response = axum::http::Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    Ok(Some(response.into()))
}

fn has_rpc_envelope(bytes: &[u8]) -> bool {
    fn envelope(value: &serde_json::Value) -> bool {
        value.get("jsonrpc").and_then(serde_json::Value::as_str) == Some("2.0")
            && (value.get("result").is_some()
                || value.get("error").is_some()
                || value
                    .get("method")
                    .and_then(serde_json::Value::as_str)
                    .is_some())
    }
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(bytes) {
        if envelope(&value)
            || value
                .as_array()
                .is_some_and(|batch| batch.iter().any(envelope))
        {
            return true;
        }
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let text = text.replace("\r\n", "\n");
    for event in text.split("\n\n").take(text.matches("\n\n").count()) {
        let data = event
            .lines()
            .filter_map(|line| line.strip_prefix("data:").map(str::trim_start))
            .collect::<Vec<_>>()
            .join("\n");
        if serde_json::from_str::<serde_json::Value>(&data).is_ok_and(|value| envelope(&value)) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::super::tests::{authorized_client, sibling_config, tool_call};
    use super::super::McpProxy;
    use super::*;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::StatusCode;
    use axum::response::IntoResponse;
    use axum::Router;
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::sync::{watch, Notify};

    /// Every upstream call the stub received: headers and body.
    type SeenCalls = Arc<std::sync::Mutex<Vec<(HeaderMap, Vec<u8>)>>>;

    #[derive(Clone)]
    struct Stub {
        status: Arc<AtomicUsize>,
        fail_first: bool,
        body: Vec<u8>,
        seen: SeenCalls,
        entered: Arc<Notify>,
        release: watch::Receiver<bool>,
    }

    impl Stub {
        fn new(status: u16, body: Vec<u8>, fail_first: bool) -> (Self, watch::Sender<bool>) {
            let (release, released) = watch::channel(true);
            (
                Self {
                    status: Arc::new(AtomicUsize::new(status as usize)),
                    fail_first,
                    body,
                    seen: Arc::new(std::sync::Mutex::new(Vec::new())),
                    entered: Arc::new(Notify::new()),
                    release: released,
                },
                release,
            )
        }

        async fn serve(self, listener: tokio::net::TcpListener) -> tokio::task::JoinHandle<()> {
            let app = Router::new()
                .fallback(
                    |State(stub): State<Stub>, headers: HeaderMap, body: Bytes| async move {
                        let count = {
                            let mut seen = stub.seen.lock().unwrap();
                            seen.push((headers, body.to_vec()));
                            seen.len()
                        };
                        stub.entered.notify_one();
                        let mut release = stub.release.clone();
                        release.wait_for(|ready| *ready).await.ok();
                        let status = if stub.fail_first && count > 1 {
                            200
                        } else {
                            stub.status.load(Ordering::SeqCst) as u16
                        };
                        // Deliberately mislabel gateway JSON to exercise byte parsing.
                        (
                            StatusCode::from_u16(status).unwrap(),
                            [("content-type", "text/plain")],
                            stub.body,
                        )
                            .into_response()
                    },
                )
                .with_state(self);
            tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            })
        }

        async fn start(self) -> (String, tokio::task::JoinHandle<()>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            (origin, self.serve(listener).await)
        }
    }

    async fn held(proxy: &McpProxy, count: usize) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while proxy.state.forwarding.held_count() != count {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn gateway_outages_retry_identical_payload_and_call_id_for_all_dialects() {
        for (status, dialect, tool) in [
            (502, "normal", "get_task"),
            (503, "mem", "get_task"),
            (504, "doc", "get_task"),
            (504, "workers", "get_agent"),
            (504, "workers", "list_agents"),
            (502, "todos", "list_todos"),
            (503, "todos", "get_todo"),
        ] {
            let (stub, _) = Stub::new(status, b"gateway unavailable".to_vec(), true);
            let seen = stub.seen.clone();
            let (origin, task) = stub.start().await;
            let proxy = McpProxy::start(sibling_config(&origin, "cp-token", "held"))
                .await
                .unwrap();
            let body = tool_call(tool);
            let response = authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .header("x-unc-client", dialect)
                .body(body.clone())
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 200);
            response.bytes().await.unwrap();
            {
                let calls = seen.lock().unwrap();
                assert_eq!(calls.len(), 2);
                assert_eq!(calls[0].1, body.as_bytes());
                assert_eq!(calls[0].1, calls[1].1);
                let first_id = calls[0].0.get(CALL_ID_HEADER).unwrap();
                assert_eq!(first_id, calls[1].0.get(CALL_ID_HEADER).unwrap());
                assert_eq!(calls[0].0["authorization"], "Bearer cp-token");
                assert_eq!(calls[1].0["x-unc-client"], dialect);
            }
            assert!(
                proxy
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
            task.abort();
        }
    }

    #[tokio::test]
    async fn connect_refused_is_held_then_executes_once() {
        // A bound socket that never listens refuses connections while keeping
        // the port reserved, so a parallel test cannot bind it in between.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let addr = socket.local_addr().unwrap();
        let proxy = McpProxy::start(sibling_config(&format!("http://{addr}"), "token", "held"))
            .await
            .unwrap();
        let state = proxy.state.clone();
        let call = tokio::spawn(
            authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(tool_call("get_task"))
                .send(),
        );
        held(&proxy, 1).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while state.forwarding.reachability.lock().await.failures == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let identity = state
            .calls
            .lock()
            .await
            .values()
            .next()
            .unwrap()
            .call_id
            .clone();
        let (stub, _) = Stub::new(200, b"ok".to_vec(), false);
        let seen = stub.seen.clone();
        let task = stub.serve(socket.listen(1024).unwrap()).await;
        let response = call.await.unwrap().unwrap();
        assert_eq!(response.status(), 200);
        response.bytes().await.unwrap();
        {
            let calls = seen.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].0[CALL_ID_HEADER], identity);
            assert_eq!(calls[0].1, tool_call("get_task").as_bytes());
        }
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn semantic_gateway_auth_and_oversized_responses_are_never_retried() {
        for (status, body) in [
            (502,json!({"jsonrpc":"2.0","id":7,"error":{"code":-32000,"message":"application failure"}}).to_string().into_bytes()),
            (503,b"data: {\"jsonrpc\":\"2.0\",\"id\":7,\"error\":{\"code\":-32000}}\n\n".to_vec()),
            (502, br#"{"jsonrpc":"2.0","method":"notifications/message","params":{}}"#.to_vec()),
            (401,b"unauthorized".to_vec()),(403,b"forbidden".to_vec()),
            (502,vec![b'x';GATEWAY_BODY_LIMIT+1]),
        ] {
            let (stub, _) = Stub::new(status,body.clone(),false);
            let seen = stub.seen.clone();let (origin,task)=stub.start().await;
            let proxy=McpProxy::start(sibling_config(&origin,"token","semantic")).await.unwrap();
            let response=authorized_client(&proxy).post(format!("http://127.0.0.1:{}/mcp",proxy.port)).body(tool_call("get_task")).send().await.unwrap();
            assert_eq!(response.status(),status);
            assert_eq!(response.bytes().await.unwrap().as_ref(),body.as_slice());
            assert_eq!(seen.lock().unwrap().len(),1);
            assert_eq!(proxy.state.forwarding.held_count(),0);
            proxy.shutdown().await; task.abort();
        }
    }

    #[tokio::test]
    async fn valid_rpc_gateway_and_success_streams_do_not_wait_for_eof() {
        let bytes = Bytes::from_static(
            b"data: {\"jsonrpc\":\"2.0\",\"id\":7,\"error\":{\"code\":-32000}}\n\n",
        );
        for status in [200, 503] {
            let prefix = futures_util::stream::iter([Ok::<_, std::io::Error>(bytes.clone())]);
            let body = reqwest::Body::wrap_stream(prefix.chain(futures_util::stream::pending()));
            let response = axum::http::Response::builder()
                .status(status)
                .header("content-type", "application/octet-stream")
                .body(body)
                .unwrap();
            let forwarded =
                tokio::time::timeout(Duration::from_millis(100), inspect_gateway(response.into()))
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
            assert_eq!(forwarded.status(), status);
            assert_eq!(
                forwarded.bytes_stream().next().await.unwrap().unwrap(),
                bytes
            );
        }
    }

    #[tokio::test]
    async fn held_retry_reuses_file_transformation_even_if_source_changes() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("plan.md");
        std::fs::write(&path, "first plan contents").unwrap();
        let (stub, _) = Stub::new(503, b"gateway unavailable".to_vec(), true);
        let seen = stub.seen.clone();
        let entered = stub.entered.clone();
        let (origin, task) = stub.start().await;
        let mut config = sibling_config(&origin, "token", "file-retry");
        config.agent_root =
            Some(crate::safe_remove::PinnedRoot::admit(root.path(), false).unwrap());
        let proxy = McpProxy::start(config).await.unwrap();
        let body = json!({"jsonrpc":"2.0","id":7,"method":"tools/call",
            "params":{"name":"submit_plan","arguments":{"path":path}}});
        let call = tokio::spawn(
            authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .json(&body)
                .send(),
        );
        entered.notified().await;
        std::fs::write(&path, "second plan contents").unwrap();
        let response = call.await.unwrap().unwrap();
        assert_eq!(response.status(), 200);
        response.bytes().await.unwrap();
        {
            let calls = seen.lock().unwrap();
            assert_eq!(calls.len(), 2);
            assert_eq!(calls[0].1, calls[1].1);
            assert_eq!(
                serde_json::from_slice::<Value>(&calls[1].1).unwrap()["params"]["arguments"]
                    ["path"],
                "first plan contents"
            );
            assert_eq!(calls[0].0[CALL_ID_HEADER], calls[1].0[CALL_ID_HEADER]);
        }
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn dispatched_timeout_is_not_retried() {
        let (stub, release) = Stub::new(200, b"ok".to_vec(), false);
        release.send_replace(false);
        let seen = stub.seen.clone();
        let (origin, task) = stub.start().await;
        let proxy = McpProxy::start(sibling_config(&origin, "token", "timeout"))
            .await
            .unwrap();
        *proxy.state.forwarding.read_timeout.lock().unwrap() = Some(Duration::from_millis(100));
        let response = authorized_client(&proxy)
            .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
            .body(tool_call("get_task"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 502);
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert_eq!(proxy.state.forwarding.held_count(), 0);
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn reset_after_dispatch_and_failure_after_downstream_bytes_are_not_retried() {
        for partial in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let count = Arc::new(AtomicUsize::new(0));
            let requests = count.clone();
            let task = tokio::spawn(async move {
                loop {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let requests = requests.clone();
                    tokio::spawn(async move {
                        let mut data = vec![0; 4096];
                        let _ = socket.read(&mut data).await.unwrap();
                        requests.fetch_add(1, Ordering::SeqCst);
                        if partial {
                            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 10000\r\n\r\ndata: partial\n\n").await.unwrap();
                            tokio::time::sleep(Duration::from_millis(30)).await;
                        }
                    });
                }
            });
            let proxy = McpProxy::start(sibling_config(&origin, "token", "reset"))
                .await
                .unwrap();
            let response = authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(tool_call("get_task"))
                .send()
                .await
                .unwrap();
            if partial {
                assert_eq!(response.status(), 200);
                let mut stream = response.bytes_stream();
                assert_eq!(stream.next().await.unwrap().unwrap(), "data: partial\n\n");
                assert!(stream.next().await.unwrap().is_err());
            } else {
                assert_eq!(response.status(), 502);
            }
            assert_eq!(count.load(Ordering::SeqCst), 1);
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
            proxy.shutdown().await;
            task.abort();
        }
    }

    #[tokio::test]
    async fn healthy_dispatched_work_outlives_outage_budget() {
        let (stub, release) = Stub::new(200, b"slow success".to_vec(), false);
        release.send_replace(false);
        let entered = stub.entered.clone();
        let seen = stub.seen.clone();
        let (origin, task) = stub.start().await;
        let proxy = McpProxy::start(sibling_config(&origin, "token", "slow"))
            .await
            .unwrap();
        let call = tokio::spawn(
            authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(tool_call("present_file"))
                .send(),
        );
        entered.notified().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(300)).await;
        assert!(!call.is_finished());
        release.send_replace(true);
        tokio::time::resume();
        let response = call.await.unwrap().unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.bytes().await.unwrap(), "slow success");
        assert_eq!(seen.lock().unwrap().len(), 1);
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn stalled_tls_connect_uses_only_remaining_budget_after_flush() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("https://{}", listener.local_addr().unwrap());
        let accepted = Arc::new(Notify::new());
        let notify = accepted.clone();
        let task = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.unwrap();
            notify.notify_one();
            std::future::pending::<()>().await;
        });
        let (ready, rx) = watch::channel(false);
        let flush: RepositoryFlush = Arc::new(move || {
            let mut rx = rx.clone();
            Box::pin(async move {
                rx.wait_for(|v| *v).await.ok();
                true
            })
        });
        let mut config = sibling_config(&origin, "token", "connect");
        config.repository_flush = Some(flush);
        let proxy = McpProxy::start(config).await.unwrap();
        let call = tokio::spawn(
            authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(tool_call("submit_result"))
                .send(),
        );
        held(&proxy, 1).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(125)).await;
        ready.send_replace(true);
        tokio::time::resume();
        accepted.notified().await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(114)).await;
        assert!(!call.is_finished());
        tokio::time::advance(Duration::from_secs(2)).await;
        tokio::time::resume();
        let response = tokio::time::timeout(Duration::from_secs(3), call)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), 502);
        assert_eq!(proxy.state.forwarding.held_count(), 0);
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn outage_budget_exhausts_and_shared_backoff_is_coalesced() {
        let forwarder = Forwarder::default();
        let deadline = Instant::now() + OUTAGE_BUDGET;
        let first = forwarder.wait(deadline);
        let second = forwarder.wait(deadline);
        let (a, b) = tokio::join!(first, second);
        assert!(a.is_ok() && b.is_ok());
        assert_eq!(forwarder.reachability.lock().await.failures, 1);
        let start = Instant::now();
        while forwarder.wait(deadline).await.is_ok() {}
        assert_eq!(
            Instant::now() - start,
            OUTAGE_BUDGET - Duration::from_secs(1)
        );
    }

    #[tokio::test]
    async fn submit_result_flush_waits_through_outage_and_then_forwards_once() {
        let (stub, _) = Stub::new(200, b"submitted".to_vec(), false);
        let seen = stub.seen.clone();
        let (origin, task) = stub.start().await;
        let ready = Arc::new(AtomicBool::new(false));
        let reads = Arc::new(AtomicUsize::new(0));
        let mut config = sibling_config(&origin, "token", "flush");
        config.repository_flush = Some(Arc::new({
            let ready = ready.clone();
            let reads = reads.clone();
            move || {
                let ready = ready.clone();
                let reads = reads.clone();
                Box::pin(async move {
                    reads.fetch_add(1, Ordering::SeqCst);
                    ready.load(Ordering::SeqCst)
                })
            }
        }));
        let proxy = McpProxy::start(config).await.unwrap();
        let call = tokio::spawn(
            authorized_client(&proxy)
                .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .body(tool_call("submit_result"))
                .send(),
        );
        held(&proxy, 1).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(125)).await;
        assert!(seen.lock().unwrap().is_empty());
        assert!(!call.is_finished());
        ready.store(true, Ordering::SeqCst);
        tokio::time::advance(Duration::from_secs(16)).await;
        tokio::time::resume();
        let response = call.await.unwrap().unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.bytes().await.unwrap(), "submitted");
        assert!(reads.load(Ordering::SeqCst) > 1);
        assert_eq!(seen.lock().unwrap().len(), 1);
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn held_requests_are_bounded_and_retirement_cancels_them() {
        let (stub, release) = Stub::new(503, Vec::new(), false);
        release.send_replace(false);
        let (origin, task) = stub.start().await;
        let mut config = sibling_config(&origin, "token", "bound");
        config.repository_flush = Some(Arc::new(|| Box::pin(std::future::pending())));
        let proxy = McpProxy::start(config).await.unwrap();
        let client = authorized_client(&proxy);
        let url = format!("http://127.0.0.1:{}/mcp", proxy.port);
        let mut calls = Vec::new();
        for id in 0..HELD_LIMIT {
            let mut body: Value = serde_json::from_str(&tool_call("submit_result")).unwrap();
            body["id"] = json!(id);
            calls.push(tokio::spawn(client.post(&url).json(&body).send()));
        }
        held(&proxy, HELD_LIMIT).await;
        let rejected = client
            .post(&url)
            .body(tool_call("submit_result"))
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), 502);
        assert!(rejected.text().await.unwrap().contains("upstream error"));
        proxy.retire().await;
        for call in calls {
            assert_eq!(call.await.unwrap().unwrap().status(), 502);
        }
        held(&proxy, 0).await;
        proxy.shutdown().await;
        task.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn refused_connections_exhaust_one_absolute_budget_and_leave_call_undelivered() {
        // Keep the refused port reserved; see connect_refused_is_held_then_executes_once.
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let origin = format!("http://{}", socket.local_addr().unwrap());
        let proxy = McpProxy::start(sibling_config(&origin, "token", "deadline"))
            .await
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            proxy.state.agent_authorization.parse().unwrap(),
        );
        let start = Instant::now();
        let response = super::super::proxy_handler(
            State(proxy.state.clone()),
            Method::POST,
            "/mcp".parse().unwrap(),
            headers,
            axum::body::Body::from(tool_call("get_task")),
        )
        .await
        .into_response();
        assert_eq!(response.status(), 502);
        assert_eq!(start.elapsed(), OUTAGE_BUDGET);
        assert_eq!(proxy.state.forwarding.held_count(), 0);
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
        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn client_disconnect_drops_held_future_and_permit() {
        let mut config = sibling_config("http://127.0.0.1:1", "token", "disconnect");
        config.repository_flush = Some(Arc::new(|| Box::pin(std::future::pending())));
        let proxy = McpProxy::start(config).await.unwrap();
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", proxy.port))
            .await
            .unwrap();
        let body = tool_call("submit_result");
        socket.write_all(format!("POST /mcp HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\n\r\n{}",proxy.agent_token(),body.len(),body).as_bytes()).await.unwrap();
        held(&proxy, 1).await;
        drop(socket);
        held(&proxy, 0).await;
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
        proxy.shutdown().await;
    }
}
