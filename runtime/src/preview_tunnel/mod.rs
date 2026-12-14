//! Per-agent preview-tunnel reverse proxy.
//!
//! The runtime opens a WebSocket to the control plane (`tunnel_url`), then
//! bridges HTTP and WebSocket traffic between the control plane and the agent's
//! local dev server on `127.0.0.1:<port>`.
//!
//! # Frame protocol
//!
//! All tunnel WS messages are **binary**.  Each message is:
//! ```text
//! [4 bytes big-endian uint32 headerLen]
//! [headerLen bytes UTF-8 JSON header]
//! [remaining bytes = payload]
//! ```
//! The JSON header has a `"type"` discriminant (see [`FrameHeader`]).
//!
//! # HTTP proxy
//!
//! `httpReq` → (`httpReqBody`*) → `httpReqEnd` from control plane:
//! the runtime buffers the body, fires a `reqwest` request to
//! `http://127.0.0.1:<port><path>`, then streams back
//! `httpResHead` → `httpResBody`* → `httpResEnd`.
//! Errors produce `httpError`.  `httpAbort` cancels an in-flight request.
//!
//! # WebSocket proxy
//!
//! `wsOpen{id, path, headers}` from control plane:
//! the runtime dials `ws://127.0.0.1:<port><path>`, sends `wsOpenAck` or
//! `wsOpenErr`, then bridges `wsData` in both directions and `wsClose` on
//! either side closing.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::ws_timeouts::{bounded, close_bounded, send_bounded};
use futures_util::{SinkExt, StreamExt};
use reqwest::header::{HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

// ── Dev-server proxy timeouts ──────────────────────────────────────────────────
// Guards so a stalled/unreachable dev server can never hang a proxied request
// indefinitely (the control plane has matching guards on its side).

const TUNNEL_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const DEV_WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Max time to establish the TCP connection to the local dev server.
const DEV_SERVER_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Absolute cap on a single proxied HTTP request (connect + headers + body).
const DEV_SERVER_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Default max gap between body chunks once the response has started streaming.
const DEV_SERVER_BODY_IDLE_TIMEOUT_DEFAULT: Duration = Duration::from_secs(30);

/// Body-idle timeout, overridable via `UNC_PREVIEW_BODY_IDLE_MS` (for tuning /
/// tests). Falls back to [`DEV_SERVER_BODY_IDLE_TIMEOUT_DEFAULT`].
fn body_idle_timeout() -> Duration {
    std::env::var("UNC_PREVIEW_BODY_IDLE_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&ms| ms > 0)
        .map(Duration::from_millis)
        .unwrap_or(DEV_SERVER_BODY_IDLE_TIMEOUT_DEFAULT)
}

/// Shared HTTP client for proxying to the local dev server. Built once with
/// connect + overall timeouts so every proxied request is bounded.
///
/// Redirects are intentionally NOT followed (`Policy::none()`): the proxy must
/// forward 3xx responses (status + `Location`) verbatim to the browser, which
/// resolves them itself. The playwright dashboard relies on this — its
/// `GET / → 302 /index.html?ws=<token>` redirect carries the live-view WS token
/// in the query string; if the proxy follows it internally, the browser receives
/// the final body under the `/` URL, loses the `?ws=<token>`, and the live socket
/// connects to `/` (no token) → reset.
fn dev_http_client() -> Result<&'static reqwest::Client, &'static reqwest::Error> {
    static CLIENT: OnceLock<Result<reqwest::Client, reqwest::Error>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(DEV_SERVER_CONNECT_TIMEOUT)
                .timeout(DEV_SERVER_REQUEST_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
        })
        .as_ref()
}

// ── Frame codec ───────────────────────────────────────────────────────────────

/// JSON header for every tunnel frame.  Discriminated on `"type"`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum FrameHeader {
    // ── HTTP (control plane → runtime) ───────────────────────────────────────
    /// Start of an HTTP request.  `path` includes the query string.
    /// `headers` are already lowercased name → value.
    #[serde(rename = "httpReq")]
    HttpReq {
        id: String,
        method: String,
        path: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
    /// Chunk of the request body.
    #[serde(rename = "httpReqBody")]
    HttpReqBody { id: String },
    /// End of the request body — execute the request now.
    #[serde(rename = "httpReqEnd")]
    HttpReqEnd { id: String },
    /// Cancel an in-flight request (either direction).
    #[serde(rename = "httpAbort")]
    HttpAbort { id: String },

    // ── HTTP (runtime → control plane) ───────────────────────────────────────
    #[serde(rename = "httpResHead")]
    HttpResHead {
        id: String,
        status: u16,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
    #[serde(rename = "httpResBody")]
    HttpResBody { id: String },
    #[serde(rename = "httpResEnd")]
    HttpResEnd { id: String },
    #[serde(rename = "httpError")]
    HttpError { id: String, message: String },

    // ── WebSocket proxy (control plane → runtime) ─────────────────────────
    /// Open a proxied WS to `ws://127.0.0.1:<port><path>`.
    #[serde(rename = "wsOpen")]
    WsOpen {
        id: String,
        path: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
    /// Forward a WS message to the dev server.
    #[serde(rename = "wsData")]
    WsData { id: String, binary: bool },
    /// Close the proxied WS.
    #[serde(rename = "wsClose")]
    WsClose {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },

    // ── WebSocket proxy (runtime → control plane) ─────────────────────────
    #[serde(rename = "wsOpenAck")]
    WsOpenAck { id: String },
    #[serde(rename = "wsOpenErr")]
    WsOpenErr { id: String, message: String },
}

/// Encode a tunnel frame: `[4-byte big-endian headerLen][header JSON][payload]`.
pub fn encode_frame(header: &FrameHeader, payload: &[u8]) -> Vec<u8> {
    let header_json = serde_json::to_vec(header).expect("FrameHeader serialization is infallible");
    let header_len = header_json.len() as u32;
    let mut out = Vec::with_capacity(4 + header_json.len() + payload.len());
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(&header_json);
    out.extend_from_slice(payload);
    out
}

/// Decode a tunnel frame.  Returns `(header, payload_bytes)`.
pub fn decode_frame(data: &[u8]) -> Result<(FrameHeader, Vec<u8>), String> {
    if data.len() < 4 {
        return Err(format!("frame too short: {} bytes", data.len()));
    }
    let header_len = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let body_start = 4 + header_len;
    if body_start > data.len() {
        return Err(format!(
            "frame header overflow: headerLen={header_len}, total={}",
            data.len()
        ));
    }
    let header: FrameHeader = serde_json::from_slice(&data[4..body_start])
        .map_err(|e| format!("frame header parse error: {e}"))?;
    let payload = data[body_start..].to_vec();
    Ok((header, payload))
}

// ── Hop-by-hop header filter ──────────────────────────────────────────────────

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
];

fn is_hop_by_hop(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    HOP_BY_HOP.iter().any(|h| *h == lower) || lower.starts_with("proxy-")
}

/// Headers that tungstenite sets automatically during the WS handshake.
/// Forwarding them would cause duplicate / conflicting values.
const WS_HANDSHAKE_HEADERS: &[&str] = &[
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-accept",
    "sec-websocket-extensions",
    "host",
];

fn is_ws_handshake_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    WS_HANDSHAKE_HEADERS.iter().any(|h| *h == lower)
}

/// The dev server's own loopback origin (`http://127.0.0.1:<port>`).
///
/// Proxied requests carry the browser's preview-subdomain `Origin`, which Next.js
/// dev-server cross-origin guards reject. Next hard-allows loopback origins
/// regardless of Host, so we rewrite `Origin` to this value on every proxied
/// request/upgrade to make them pass as same-origin.
fn loopback_origin(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// The dev server's own loopback host authority (`127.0.0.1:<port>`).
///
/// Some proxied services (e.g. the `playwright-cli show` dashboard) enforce a
/// Host-header allowlist that only accepts loopback/`localhost` hosts (DNS-rebind
/// protection) and reject the browser's preview-subdomain Host with `403`. For
/// those services we rewrite `Host` to this value on every proxied HTTP request.
fn loopback_host(port: u16) -> String {
    format!("127.0.0.1:{port}")
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/// Return `true` when the tunnel should be torn down because no Pong has been
/// received within `deadline` of the last recorded pong timestamp.
///
/// Pure function so it can be unit-tested without a live socket.
fn should_terminate(last_pong: Instant, now: Instant, deadline: Duration) -> bool {
    now.checked_duration_since(last_pong)
        .map(|elapsed| elapsed > deadline)
        .unwrap_or(false)
}

/// Enqueue an encoded tunnel frame on the outbound channel.
///
/// The channel carries [`tungstenite::Message`] values so that keepalive
/// `Ping` frames can be routed through the same writer task as data frames.
fn send_frame(
    tx: &mpsc::UnboundedSender<tungstenite::Message>,
    header: &FrameHeader,
    payload: &[u8],
) {
    // Ignore send errors — the writer task may have exited on a WS error.
    let bytes = encode_frame(header, payload);
    let _ = tx.send(tungstenite::Message::Binary(bytes.into()));
}

// ── HTTP stream state (buffering phase) ───────────────────────────────────────

struct HttpStreamState {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

// ── WS proxy inbound message ──────────────────────────────────────────────────

enum WsProxyMsg {
    Data {
        binary: bool,
        payload: Vec<u8>,
    },
    Close {
        code: Option<u16>,
        reason: Option<String>,
    },
}

// ── Tunnel URL resolution ──────────────────────────────────────────────────────

/// Build the preview-tunnel WebSocket URL the runtime should dial.
///
/// The control plane is reachable by the runtime ONLY at the base URL the
/// runtime connected with (`/ws/runtime`). The public origin may be fronted by
/// a CDN that does not proxy the `/ws/preview-tunnel` upgrade, so we must dial
/// the tunnel over that same base host instead of trusting an absolute URL from
/// the control plane.
///
/// Keeps `base`'s scheme (`ws`/`wss`), host and port, replaces the path with
/// `/ws/preview-tunnel`, and sets the `tunnelId` / `token` query params
/// (percent-encoded).
pub fn build_tunnel_url(base: &url::Url, tunnel_id: &str, token: &str) -> String {
    let mut u = base.clone();
    u.set_path("/ws/preview-tunnel");
    u.set_query(None);
    u.query_pairs_mut()
        .append_pair("tunnelId", tunnel_id)
        .append_pair("token", token);
    u.into()
}

// ── Main tunnel entry point ───────────────────────────────────────────────────

/// Connect to `tunnel_url` and proxy traffic to/from the local service on
/// `127.0.0.1:<port>`.  Returns when the tunnel WS closes or on error.
///
/// `rewrite_origin` — when `true` the proxy rewrites the `Origin` header on
/// every proxied HTTP request and WS upgrade to `http://127.0.0.1:<port>`.
/// This is required for Next.js dev servers (which enforce loopback-only
/// Origin) but must be **disabled** for other services (e.g. the playwright
/// dashboard, which is a plain HTTP server that does not enforce Origin).
///
/// `rewrite_host` — when `true` the proxy rewrites the `Host` header on every
/// proxied HTTP request to `127.0.0.1:<port>`. Required for services that
/// enforce a Host-header allowlist (e.g. `playwright-cli show`, which 403s any
/// non-loopback Host); disabled for Next.js dev servers (which accept the
/// forwarded preview-subdomain Host).
///
/// Designed to be spawned with `tokio::spawn` and cancelled via
/// `JoinHandle::abort()` for `StopPreviewTunnel` / runtime shutdown.
pub async fn run_tunnel(
    port: u16,
    tunnel_url: String,
    _token: String,
    rewrite_origin: bool,
    rewrite_host: bool,
) {
    // Strip query string before logging to avoid leaking the auth token.
    let tunnel_url_redacted = tunnel_url.split('?').next().unwrap_or("").to_string();
    tracing::info!(port, tunnel_url = %tunnel_url_redacted, "preview tunnel connecting");

    let ws_stream = match bounded(
        "preview tunnel WebSocket connect",
        TUNNEL_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(&tunnel_url),
    )
    .await
    {
        Ok((ws, _)) => ws,
        Err(e) => {
            tracing::warn!(port, tunnel_url = %tunnel_url_redacted, "preview tunnel connect failed: {e}");
            return;
        }
    };
    tracing::info!(port, tunnel_url = %tunnel_url_redacted, "preview tunnel connected");
    let (sink, mut stream) = ws_stream.split();

    // Outbound channel: sub-tasks enqueue WS messages; the writer task
    // forwards them to the tunnel WS sink.  Using tungstenite::Message (not
    // raw bytes) allows routing keepalive Ping frames through the same path.
    let (frame_tx, frame_rx) = mpsc::unbounded_channel::<tungstenite::Message>();

    // Writer task: frame_rx → tunnel WS sink.  Exits when the channel closes
    // (frame_tx dropped) or the WS sink errors.
    let writer_handle = tokio::spawn(writer_task(sink, frame_rx));

    // Per-stream state tables.
    let mut http_pending: HashMap<String, HttpStreamState> = HashMap::new();
    let mut http_inflight: HashMap<String, tokio::task::AbortHandle> = HashMap::new();
    let mut ws_proxies: HashMap<String, mpsc::UnboundedSender<WsProxyMsg>> = HashMap::new();

    // Application-level keepalive: send a Ping every 15 s; terminate if no
    // Pong has been received within 30 s.  We initialise last_pong to "now"
    // so a freshly-opened connection is not immediately considered stale.
    let mut last_pong = Instant::now();
    const PONG_DEADLINE: Duration = Duration::from_secs(30);
    // Start the first tick 15 s after connect so we don't ping immediately.
    let mut ping_interval = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(15),
        Duration::from_secs(15),
    );

    loop {
        tokio::select! {
            msg = stream.next() => {
                match msg {
                    Some(Ok(tungstenite::Message::Binary(data))) => match decode_frame(&data) {
                        Ok((header, payload)) => {
                            dispatch(
                                header,
                                payload,
                                port,
                                rewrite_origin,
                                rewrite_host,
                                &frame_tx,
                                &mut http_pending,
                                &mut http_inflight,
                                &mut ws_proxies,
                            )
                            .await;
                        }
                        Err(e) => tracing::warn!("preview tunnel: bad frame: {e}"),
                    },
                    Some(Ok(tungstenite::Message::Close(_))) => {
                        tracing::info!(port, "preview tunnel: close frame from control plane");
                        break;
                    }
                    Some(Ok(tungstenite::Message::Pong(_))) => {
                        // Record that the peer is alive.
                        last_pong = Instant::now();
                    }
                    Some(Ok(_)) => {} // ping/text — tungstenite handles inbound Ping→Pong
                    Some(Err(e)) => {
                        tracing::warn!(port, "preview tunnel WS error: {e}");
                        break;
                    }
                    None => {
                        tracing::info!(port, "preview tunnel: closed by control plane");
                        break;
                    }
                }
            }

            _ = ping_interval.tick() => {
                // Check liveness before sending the next ping.
                if should_terminate(last_pong, Instant::now(), PONG_DEADLINE) {
                    tracing::warn!(
                        port,
                        "preview tunnel: no pong received for >30s, closing stale connection"
                    );
                    break;
                }
                // Enqueue a Ping through the same channel as data frames so
                // the writer task serialises it correctly.
                let _ = frame_tx.send(tungstenite::Message::Ping(Vec::new().into()));
            }
        }
    }

    // Dropping frame_tx closes the outbound channel and causes the writer task
    // to exit naturally.  Also abort all in-flight sub-tasks.
    drop(frame_tx);
    for (_, handle) in http_inflight {
        handle.abort();
    }
    for (_, sender) in ws_proxies {
        let _ = sender.send(WsProxyMsg::Close {
            code: None,
            reason: None,
        });
    }
    writer_handle.abort();
}

// ── Writer task ───────────────────────────────────────────────────────────────

async fn writer_task<S>(mut sink: S, mut rx: mpsc::UnboundedReceiver<tungstenite::Message>)
where
    S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
{
    while let Some(msg) = rx.recv().await {
        if let Err(error) = send_bounded(&mut sink, msg, "preview tunnel writer send").await {
            tracing::warn!(%error, "preview tunnel writer failed");
            break;
        }
    }
    let _ = close_bounded(&mut sink, "preview tunnel writer close").await;
}

// ── Frame dispatch ────────────────────────────────────────────────────────────

#[allow(clippy::too_many_arguments)]
async fn dispatch(
    header: FrameHeader,
    payload: Vec<u8>,
    port: u16,
    rewrite_origin: bool,
    rewrite_host: bool,
    frame_tx: &mpsc::UnboundedSender<tungstenite::Message>,
    http_pending: &mut HashMap<String, HttpStreamState>,
    http_inflight: &mut HashMap<String, tokio::task::AbortHandle>,
    ws_proxies: &mut HashMap<String, mpsc::UnboundedSender<WsProxyMsg>>,
) {
    match header {
        // ── HTTP buffering ────────────────────────────────────────────────────
        FrameHeader::HttpReq {
            id,
            method,
            path,
            headers,
        } => {
            http_pending.insert(
                id,
                HttpStreamState {
                    method,
                    path,
                    headers,
                    body: Vec::new(),
                },
            );
        }

        FrameHeader::HttpReqBody { id } => {
            if let Some(state) = http_pending.get_mut(&id) {
                state.body.extend_from_slice(&payload);
            }
        }

        FrameHeader::HttpReqEnd { id } => {
            let Some(state) = http_pending.remove(&id) else {
                tracing::warn!(stream_id = %id, "httpReqEnd for unknown stream");
                return;
            };
            tracing::debug!(stream_id = %id, body_len = state.body.len(), "dispatch httpReqEnd → run_http_req");
            // Clone id for the HashMap key before moving into the async block.
            let map_id = id.clone();
            let tx = frame_tx.clone();
            let jh = tokio::spawn(async move {
                run_http_req(id, state, port, tx, rewrite_origin, rewrite_host).await;
            });
            http_inflight.insert(map_id, jh.abort_handle());
        }

        FrameHeader::HttpAbort { id } => {
            tracing::debug!(stream_id = %id, "dispatch httpAbort");
            http_pending.remove(&id);
            if let Some(handle) = http_inflight.remove(&id) {
                handle.abort();
            }
        }

        // ── WS proxy ─────────────────────────────────────────────────────────
        FrameHeader::WsOpen { id, path, headers } => {
            tracing::debug!(stream_id = %id, %path, "dispatch wsOpen → run_ws_proxy");
            let (ws_tx, ws_rx) = mpsc::unbounded_channel::<WsProxyMsg>();
            ws_proxies.insert(id.clone(), ws_tx);
            let tx = frame_tx.clone();
            tokio::spawn(async move {
                run_ws_proxy(id, path, headers, port, tx, ws_rx, rewrite_origin).await;
            });
        }

        FrameHeader::WsData { id, binary } => {
            let msg = WsProxyMsg::Data { binary, payload };
            if let Some(sender) = ws_proxies.get(&id) {
                if sender.send(msg).is_err() {
                    ws_proxies.remove(&id);
                }
            }
        }

        FrameHeader::WsClose { id, code, reason } => {
            if let Some(sender) = ws_proxies.remove(&id) {
                let _ = sender.send(WsProxyMsg::Close { code, reason });
            }
        }

        // Outbound-only headers — should never arrive from control plane.
        FrameHeader::HttpResHead { .. }
        | FrameHeader::HttpResBody { .. }
        | FrameHeader::HttpResEnd { .. }
        | FrameHeader::HttpError { .. }
        | FrameHeader::WsOpenAck { .. }
        | FrameHeader::WsOpenErr { .. } => {
            tracing::warn!("preview tunnel: unexpected outbound frame type received");
        }
    }
}

// ── HTTP request proxy ────────────────────────────────────────────────────────

#[tracing::instrument(
    name = "preview.http_req",
    skip_all,
    fields(stream_id = %id, method = %state.method, path = %state.path, port)
)]
async fn run_http_req(
    id: String,
    state: HttpStreamState,
    port: u16,
    tx: mpsc::UnboundedSender<tungstenite::Message>,
    rewrite_origin: bool,
    rewrite_host: bool,
) {
    let started = Instant::now();
    let url = format!("http://127.0.0.1:{}{}", port, state.path);

    let method = match reqwest::Method::from_bytes(state.method.as_bytes()) {
        Ok(m) => m,
        Err(_) => {
            tracing::warn!(stream_id = %id, method = %state.method, "invalid HTTP method");
            send_frame(
                &tx,
                &FrameHeader::HttpError {
                    id,
                    message: format!("invalid HTTP method: {}", state.method),
                },
                &[],
            );
            return;
        }
    };

    let client = match dev_http_client() {
        Ok(client) => client,
        Err(error) => {
            send_frame(
                &tx,
                &FrameHeader::HttpError {
                    id,
                    message: format!("preview HTTP client: {error}"),
                },
                &[],
            );
            return;
        }
    };
    let mut builder = client.request(method, &url);

    // Forward request headers (strip hop-by-hop). When `rewrite_origin` is
    // enabled, `origin` is rewritten below to the dev server's own loopback
    // origin, so skip the browser's value; otherwise forward it unchanged.
    for (k, v) in &state.headers {
        if is_hop_by_hop(k) {
            continue;
        }
        if rewrite_origin && k.eq_ignore_ascii_case("origin") {
            continue;
        }
        // When `rewrite_host` is set, drop the browser's forwarded Host so the
        // loopback Host set below is the only one sent (services with a Host
        // allowlist, e.g. playwright-cli show, 403 a non-loopback Host).
        if rewrite_host && k.eq_ignore_ascii_case("host") {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            builder = builder.header(name, val);
        }
    }
    // Rewrite Origin to the dev server's own loopback origin so Next.js dev-server
    // cross-origin guards (which hard-allow loopback regardless of Host) treat the
    // proxied request as same-origin. Otherwise the browser's preview-subdomain Origin
    // gets cross-origin dev resources (`/_next/*`) rejected with 403, blocking
    // hydration. Skipped for non-Next.js services (e.g. playwright dashboard).
    if rewrite_origin {
        if let Ok(val) = HeaderValue::from_str(&loopback_origin(port)) {
            builder = builder.header(reqwest::header::ORIGIN, val);
        }
    }
    // Rewrite Host to the service's own loopback authority so a Host-allowlist
    // (DNS-rebind) guard accepts the proxied request. Required for the playwright
    // dashboard, which 403s any non-loopback Host. Skipped for Next.js dev servers.
    if rewrite_host {
        if let Ok(val) = HeaderValue::from_str(&loopback_host(port)) {
            builder = builder.header(reqwest::header::HOST, val);
        }
    }

    if !state.body.is_empty() {
        builder = builder.body(state.body);
    }

    tracing::debug!(stream_id = %id, %url, "proxying request to dev server");
    let resp = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(
                stream_id = %id, %url, elapsed_ms = started.elapsed().as_millis() as u64,
                "dev server request failed: {e}"
            );
            send_frame(
                &tx,
                &FrameHeader::HttpError {
                    id,
                    message: e.to_string(),
                },
                &[],
            );
            return;
        }
    };

    // Send response head.
    let status = resp.status().as_u16();
    tracing::debug!(stream_id = %id, status, "dev server response head");
    let mut res_headers: HashMap<String, String> = HashMap::new();
    for (k, v) in resp.headers() {
        if is_hop_by_hop(k.as_str()) {
            continue;
        }
        if let Ok(val) = v.to_str() {
            res_headers.insert(k.as_str().to_string(), val.to_string());
        }
    }
    send_frame(
        &tx,
        &FrameHeader::HttpResHead {
            id: id.clone(),
            status,
            headers: res_headers,
        },
        &[],
    );

    // Stream response body, bounding the gap between chunks so a stalled
    // upstream (headers sent, body never completes) cannot hang forever.
    let mut body_stream = resp.bytes_stream();
    let mut total_bytes: u64 = 0;
    let idle_timeout = body_idle_timeout();
    loop {
        match tokio::time::timeout(idle_timeout, body_stream.next()).await {
            // Idle timeout elapsed waiting for the next chunk.
            Err(_) => {
                tracing::warn!(
                    stream_id = %id, total_bytes, idle_ms = idle_timeout.as_millis() as u64,
                    "dev server body idle timeout"
                );
                send_frame(
                    &tx,
                    &FrameHeader::HttpError {
                        id,
                        message: "upstream body idle timeout".to_string(),
                    },
                    &[],
                );
                return;
            }
            // Stream finished.
            Ok(None) => break,
            // Got a chunk (or an error reading it).
            Ok(Some(Ok(bytes))) => {
                total_bytes += bytes.len() as u64;
                send_frame(&tx, &FrameHeader::HttpResBody { id: id.clone() }, &bytes);
            }
            Ok(Some(Err(e))) => {
                tracing::warn!(stream_id = %id, total_bytes, "dev server body stream error: {e}");
                send_frame(
                    &tx,
                    &FrameHeader::HttpError {
                        id,
                        message: e.to_string(),
                    },
                    &[],
                );
                return;
            }
        }
    }

    tracing::debug!(
        stream_id = %id, status, total_bytes, elapsed_ms = started.elapsed().as_millis() as u64,
        "dev server response complete"
    );
    send_frame(&tx, &FrameHeader::HttpResEnd { id }, &[]);
}

// ── WebSocket proxy ───────────────────────────────────────────────────────────

#[tracing::instrument(name = "preview.ws_proxy", skip_all, fields(stream_id = %id, path = %path, port))]
async fn run_ws_proxy(
    id: String,
    path: String,
    headers: HashMap<String, String>,
    port: u16,
    tx: mpsc::UnboundedSender<tungstenite::Message>,
    mut inbound: mpsc::UnboundedReceiver<WsProxyMsg>,
    rewrite_origin: bool,
) {
    let dev_url = format!("ws://127.0.0.1:{port}{path}");

    // Build the WS handshake request via IntoClientRequest so tungstenite
    // generates a valid handshake (fresh Sec-WebSocket-Key / -Version plus the
    // Connection/Upgrade/Host headers). A hand-built `Request<()>` is passed
    // through unchanged and would be missing Sec-WebSocket-Key, failing the
    // handshake with "Missing, duplicated or incorrect header sec-websocket-key".
    // We then layer the forwarded app headers (cookie, origin, subprotocol),
    // still skipping hop-by-hop and WS-handshake headers so the browser's stale
    // handshake headers are not reintroduced.
    let mut request = match dev_url.as_str().into_client_request() {
        Ok(r) => r,
        Err(e) => {
            send_frame(
                &tx,
                &FrameHeader::WsOpenErr {
                    id,
                    message: e.to_string(),
                },
                &[],
            );
            return;
        }
    };
    {
        let req_headers = request.headers_mut();
        for (k, v) in &headers {
            // When `rewrite_origin` is enabled, skip the browser's Origin and
            // set the loopback origin below. Otherwise forward it unchanged.
            if is_hop_by_hop(k) || is_ws_handshake_header(k) {
                continue;
            }
            if rewrite_origin && k.eq_ignore_ascii_case("origin") {
                continue;
            }
            if let (Ok(name), Ok(val)) = (
                tungstenite::http::HeaderName::from_bytes(k.as_bytes()),
                tungstenite::http::HeaderValue::from_str(v),
            ) {
                req_headers.append(name, val);
            }
        }
        // Rewrite Origin to the dev server's own loopback origin. Next.js dev-server
        // cross-origin guards hard-allow loopback (127.0.0.1/localhost) regardless of
        // Host, so this makes the proxied HMR upgrade pass as same-origin. Forwarding
        // the browser's preview-subdomain Origin gets rejected with a bare
        // (non-HTTP) "Unauthorized", which the client parses as "invalid HTTP version".
        // Skipped for non-Next.js services (e.g. playwright dashboard).
        if rewrite_origin {
            if let Ok(val) = tungstenite::http::HeaderValue::from_str(&loopback_origin(port)) {
                req_headers.insert(tungstenite::http::header::ORIGIN, val);
            }
        }
    }

    tracing::debug!(stream_id = %id, %dev_url, "dialing dev server websocket");
    let (dev_ws, _) = match bounded(
        "dev server WebSocket connect",
        DEV_WS_CONNECT_TIMEOUT,
        tokio_tungstenite::connect_async(request),
    )
    .await
    {
        Ok(pair) => pair,
        Err(e) => {
            tracing::warn!(stream_id = %id, %dev_url, "dev server ws connect failed: {e}");
            send_frame(
                &tx,
                &FrameHeader::WsOpenErr {
                    id,
                    message: e.to_string(),
                },
                &[],
            );
            return;
        }
    };

    tracing::debug!(stream_id = %id, "dev server ws connected; sending wsOpenAck");
    send_frame(&tx, &FrameHeader::WsOpenAck { id: id.clone() }, &[]);

    let (mut dev_sink, mut dev_stream) = dev_ws.split();

    loop {
        tokio::select! {
            // Control plane → dev server.
            msg = inbound.recv() => {
                match msg {
                    Some(WsProxyMsg::Data { binary, payload }) => {
                        let ws_msg = if binary {
                            tungstenite::Message::Binary(payload.into())
                        } else {
                            match String::from_utf8(payload) {
                                Ok(text) => tungstenite::Message::Text(text.into()),
                                Err(_) => {
                                    // Invalid UTF-8 in a text frame — close.
                                    break;
                                }
                            }
                        };
                        if let Err(error) = send_bounded(&mut dev_sink, ws_msg, "dev server WebSocket send").await {
                            tracing::warn!(%error, stream_id = %id, "dev server WebSocket write failed");
                            break;
                        }
                    }
                    Some(WsProxyMsg::Close { code, reason }) => {
                        // RFC 6455 §7.4.2: codes 1005 and 1006 MUST NOT appear
                        // in a Close frame on the wire — treat them as "no code".
                        let normalized_code = code.filter(|&c| c != 1005 && c != 1006);
                        let close_frame = normalized_code.map(|c| tungstenite::protocol::CloseFrame {
                            code: tungstenite::protocol::frame::coding::CloseCode::from(c),
                            reason: reason.unwrap_or_default().into(),
                        });
                        let _ = send_bounded(&mut dev_sink, tungstenite::Message::Close(close_frame), "dev server WebSocket Close send").await;
                        break;
                    }
                    None => break, // inbound channel closed (tunnel closed)
                }
            }

            // Dev server → control plane.
            msg = dev_stream.next() => {
                match msg {
                    Some(Ok(tungstenite::Message::Text(text))) => {
                        let bytes = text.as_bytes().to_vec();
                        send_frame(
                            &tx,
                            &FrameHeader::WsData { id: id.clone(), binary: false },
                            &bytes,
                        );
                    }
                    Some(Ok(tungstenite::Message::Binary(data))) => {
                        send_frame(
                            &tx,
                            &FrameHeader::WsData { id: id.clone(), binary: true },
                            &data,
                        );
                    }
                    Some(Ok(tungstenite::Message::Close(frame))) => {
                        let (code, reason) = match frame {
                            Some(f) => (Some(u16::from(f.code)), Some(f.reason.to_string())),
                            None => (None, None),
                        };
                        send_frame(
                            &tx,
                            &FrameHeader::WsClose {
                                id: id.clone(),
                                code,
                                reason,
                            },
                            &[],
                        );
                        break;
                    }
                    Some(Ok(_)) => {} // ping/pong handled by tungstenite
                    Some(Err(_)) | None => {
                        // Dev server WS closed unexpectedly.
                        send_frame(
                            &tx,
                            &FrameHeader::WsClose {
                                id: id.clone(),
                                code: None,
                                reason: None,
                            },
                            &[],
                        );
                        break;
                    }
                }
            }
        }
    }

    let _ = close_bounded(&mut dev_sink, "dev server WebSocket close").await;
}

// ── Unit tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    // ── encode/decode round-trip ──────────────────────────────────────────────

    #[test]
    fn round_trip_http_req() {
        let mut headers = HashMap::new();
        headers.insert("content-type".to_string(), "application/json".to_string());
        let original = FrameHeader::HttpReq {
            id: "req-1".to_string(),
            method: "POST".to_string(),
            path: "/api/data?foo=bar".to_string(),
            headers,
        };
        let payload = b"hello world";
        let encoded = encode_frame(&original, payload);
        let (decoded, decoded_payload) = decode_frame(&encoded).unwrap();
        assert_eq!(decoded_payload, payload);
        match decoded {
            FrameHeader::HttpReq {
                id,
                method,
                path,
                headers,
            } => {
                assert_eq!(id, "req-1");
                assert_eq!(method, "POST");
                assert_eq!(path, "/api/data?foo=bar");
                assert_eq!(headers.get("content-type").unwrap(), "application/json");
            }
            _ => panic!("expected HttpReq"),
        }
    }

    #[test]
    fn round_trip_empty_payload() {
        let original = FrameHeader::HttpResEnd {
            id: "res-42".to_string(),
        };
        let encoded = encode_frame(&original, &[]);
        let (decoded, payload) = decode_frame(&encoded).unwrap();
        assert!(payload.is_empty());
        match decoded {
            FrameHeader::HttpResEnd { id } => assert_eq!(id, "res-42"),
            _ => panic!("expected HttpResEnd"),
        }
    }

    #[test]
    fn round_trip_ws_data() {
        let original = FrameHeader::WsData {
            id: "ws-7".to_string(),
            binary: true,
        };
        let payload = &[0x01u8, 0x02, 0x03];
        let encoded = encode_frame(&original, payload);
        let (decoded, decoded_payload) = decode_frame(&encoded).unwrap();
        assert_eq!(&decoded_payload, payload);
        match decoded {
            FrameHeader::WsData { id, binary } => {
                assert_eq!(id, "ws-7");
                assert!(binary);
            }
            _ => panic!("expected WsData"),
        }
    }

    #[test]
    fn round_trip_ws_close_with_code() {
        let original = FrameHeader::WsClose {
            id: "ws-3".to_string(),
            code: Some(1000),
            reason: Some("normal".to_string()),
        };
        let encoded = encode_frame(&original, &[]);
        let (decoded, _) = decode_frame(&encoded).unwrap();
        match decoded {
            FrameHeader::WsClose { id, code, reason } => {
                assert_eq!(id, "ws-3");
                assert_eq!(code, Some(1000));
                assert_eq!(reason.as_deref(), Some("normal"));
            }
            _ => panic!("expected WsClose"),
        }
    }

    #[test]
    fn round_trip_http_res_head() {
        let mut headers = HashMap::new();
        headers.insert("content-type".to_string(), "text/html".to_string());
        headers.insert("x-custom".to_string(), "value".to_string());
        let original = FrameHeader::HttpResHead {
            id: "r1".to_string(),
            status: 200,
            headers,
        };
        let encoded = encode_frame(&original, &[]);
        let (decoded, _) = decode_frame(&encoded).unwrap();
        match decoded {
            FrameHeader::HttpResHead {
                id,
                status,
                headers,
            } => {
                assert_eq!(id, "r1");
                assert_eq!(status, 200);
                assert_eq!(headers.get("content-type").unwrap(), "text/html");
            }
            _ => panic!("expected HttpResHead"),
        }
    }

    #[test]
    fn round_trip_ws_open_err() {
        let original = FrameHeader::WsOpenErr {
            id: "ws-9".to_string(),
            message: "connection refused".to_string(),
        };
        let encoded = encode_frame(&original, &[]);
        let (decoded, payload) = decode_frame(&encoded).unwrap();
        assert!(payload.is_empty());
        match decoded {
            FrameHeader::WsOpenErr { id, message } => {
                assert_eq!(id, "ws-9");
                assert_eq!(message, "connection refused");
            }
            _ => panic!("expected WsOpenErr"),
        }
    }

    #[test]
    fn decode_rejects_truncated_header_len() {
        let err = decode_frame(&[0x00, 0x01]).unwrap_err();
        assert!(err.contains("too short"), "unexpected: {err}");
    }

    #[test]
    fn decode_rejects_header_overflow() {
        // Claims headerLen = 1000 but total data is only 7 bytes.
        let mut data = Vec::new();
        data.extend_from_slice(&1000u32.to_be_bytes());
        data.extend_from_slice(b"hi!");
        let err = decode_frame(&data).unwrap_err();
        assert!(err.contains("overflow"), "unexpected: {err}");
    }

    #[test]
    fn decode_rejects_invalid_json() {
        let header_bytes = b"not-valid-json";
        let header_len = (header_bytes.len() as u32).to_be_bytes();
        let mut data = Vec::new();
        data.extend_from_slice(&header_len);
        data.extend_from_slice(header_bytes);
        let err = decode_frame(&data).unwrap_err();
        assert!(err.contains("parse error"), "unexpected: {err}");
    }

    #[test]
    fn header_len_is_big_endian() {
        let header = FrameHeader::HttpReqEnd {
            id: "x".to_string(),
        };
        let encoded = encode_frame(&header, &[]);
        let stated_len = u32::from_be_bytes([encoded[0], encoded[1], encoded[2], encoded[3]]);
        // No payload, so the total after the 4-byte prefix is all header JSON.
        let actual_json_len = (encoded.len() - 4) as u32;
        assert_eq!(stated_len, actual_json_len);
    }

    #[test]
    fn payload_appended_after_header() {
        let header = FrameHeader::HttpReqBody {
            id: "b1".to_string(),
        };
        let payload = b"binary payload bytes";
        let encoded = encode_frame(&header, payload);
        let header_len =
            u32::from_be_bytes([encoded[0], encoded[1], encoded[2], encoded[3]]) as usize;
        // The last `payload.len()` bytes must equal the payload.
        let tail = &encoded[4 + header_len..];
        assert_eq!(tail, payload);
    }

    // ── tunnel URL resolution ─────────────────────────────────────────────────

    #[test]
    fn tunnel_url_from_ws_base() {
        let base = url::Url::parse("ws://localhost:3000/ws/runtime").unwrap();
        let url = build_tunnel_url(&base, "tid-123", "tok.abc");
        assert_eq!(
            url,
            "ws://localhost:3000/ws/preview-tunnel?tunnelId=tid-123&token=tok.abc"
        );
    }

    #[test]
    fn tunnel_url_preserves_wss_and_port() {
        let base = url::Url::parse("wss://unc.example.com:8443/ws/runtime").unwrap();
        let url = build_tunnel_url(&base, "tid", "tok");
        assert!(
            url.starts_with("wss://unc.example.com:8443/ws/preview-tunnel?"),
            "unexpected: {url}"
        );
    }

    #[test]
    fn tunnel_url_replaces_any_base_path_and_query() {
        let base = url::Url::parse("ws://host/some/other/path?foo=bar").unwrap();
        let url = build_tunnel_url(&base, "tid", "tok");
        assert!(
            url.starts_with("ws://host/ws/preview-tunnel?"),
            "unexpected: {url}"
        );
        assert!(!url.contains("foo=bar"), "stale base query leaked: {url}");
        assert!(
            !url.contains("/some/other/path"),
            "stale base path leaked: {url}"
        );
    }

    #[test]
    fn tunnel_url_percent_encodes_token() {
        let base = url::Url::parse("ws://localhost:3000/ws/runtime").unwrap();
        // A token containing characters that must be escaped in a query value.
        let url = build_tunnel_url(&base, "t/i+d", "a b&c=d");
        assert!(
            url.contains("tunnelId=t%2Fi%2Bd"),
            "tunnelId not encoded: {url}"
        );
        assert!(
            url.contains("token=a+b%26c%3Dd"),
            "token not encoded: {url}"
        );
        // Parsing back yields the original values.
        let parsed = url::Url::parse(&url).unwrap();
        let pairs: HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("tunnelId").unwrap(), "t/i+d");
        assert_eq!(pairs.get("token").unwrap(), "a b&c=d");
    }

    // ── pong deadline / should_terminate ─────────────────────────────────────

    #[test]
    fn should_terminate_false_when_pong_is_recent() {
        let now = Instant::now();
        // Last pong 10 s ago — well within the 30 s deadline.
        let last_pong = now - Duration::from_secs(10);
        assert!(!should_terminate(last_pong, now, Duration::from_secs(30)));
    }

    #[test]
    fn should_terminate_false_at_exact_deadline() {
        let now = Instant::now();
        // Exactly at the deadline — `elapsed == deadline`, not `elapsed > deadline`.
        let last_pong = now - Duration::from_secs(30);
        assert!(!should_terminate(last_pong, now, Duration::from_secs(30)));
    }

    #[test]
    fn should_terminate_true_when_pong_overdue() {
        let now = Instant::now();
        // 31 s elapsed — just over the 30 s deadline.
        let last_pong = now - Duration::from_secs(31);
        assert!(should_terminate(last_pong, now, Duration::from_secs(30)));
    }

    #[test]
    fn should_terminate_false_when_now_equals_last_pong() {
        let now = Instant::now();
        assert!(!should_terminate(now, now, Duration::from_secs(30)));
    }

    #[test]
    fn should_terminate_false_when_now_before_last_pong() {
        // checked_duration_since returns None when now < last_pong (clock
        // skew / monotonic anomaly) — should return false, not panic.
        let now = Instant::now();
        let future_pong = now + Duration::from_secs(1);
        assert!(!should_terminate(future_pong, now, Duration::from_secs(30)));
    }

    // ── hop-by-hop filter ─────────────────────────────────────────────────────

    #[test]
    fn hop_by_hop_filter() {
        assert!(is_hop_by_hop("connection"));
        assert!(is_hop_by_hop("Connection")); // case-insensitive
        assert!(is_hop_by_hop("keep-alive"));
        assert!(is_hop_by_hop("transfer-encoding"));
        assert!(is_hop_by_hop("upgrade"));
        assert!(is_hop_by_hop("proxy-authorization"));
        assert!(is_hop_by_hop("proxy-connection"));
        assert!(is_hop_by_hop("PROXY-anything")); // prefix match
        assert!(!is_hop_by_hop("content-type"));
        assert!(!is_hop_by_hop("authorization"));
        assert!(!is_hop_by_hop("x-custom-header"));
        assert!(!is_hop_by_hop("accept"));
    }

    // ── dev-server HTTP proxy timeouts ────────────────────────────────────────

    #[test]
    fn dev_http_client_is_memoized() {
        // The shared client must be built once (carries the connect/overall
        // timeouts) and reused across requests.
        let a = dev_http_client().unwrap();
        let b = dev_http_client().unwrap();
        assert!(std::ptr::eq(a, b));
    }

    #[test]
    fn body_idle_timeout_defaults_when_env_absent() {
        // Don't assert on a specific value under a potentially-set env; just
        // confirm the helper returns a positive duration.
        assert!(body_idle_timeout() > Duration::ZERO);
    }

    /// A dev server that sends response headers + a partial body, then stalls
    /// forever, must trip the body-idle timeout and surface an `httpError`
    /// instead of hanging the proxied request indefinitely.
    #[tokio::test]
    async fn body_idle_timeout_emits_http_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Short idle window for a fast test.
        std::env::set_var("UNC_PREVIEW_BODY_IDLE_MS", "300");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        // Stalling origin: reply with head + partial body, then never finish.
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await; // consume the request line/headers
                                                   // No Content-Length and connection kept open → body is delimited
                                                   // by close, which never comes: the reader stalls.
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\npartial")
                    .await;
                let _ = sock.flush().await;
                // Hold the connection open well past the idle window.
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });

        let (tx, mut rx) = mpsc::unbounded_channel::<tungstenite::Message>();
        let state = HttpStreamState {
            method: "GET".to_string(),
            path: "/".to_string(),
            headers: HashMap::new(),
            body: Vec::new(),
        };
        run_http_req("s1".to_string(), state, port, tx, false, false).await;

        // Collect emitted frame headers.
        let mut types = Vec::new();
        let mut idle_error = false;
        while let Ok(msg) = rx.try_recv() {
            if let tungstenite::Message::Binary(bytes) = msg {
                let (header, _) = decode_frame(&bytes).unwrap();
                match header {
                    FrameHeader::HttpResHead { .. } => types.push("head"),
                    FrameHeader::HttpResBody { .. } => types.push("body"),
                    FrameHeader::HttpResEnd { .. } => types.push("end"),
                    FrameHeader::HttpError { message, .. } => {
                        types.push("error");
                        if message.contains("idle") {
                            idle_error = true;
                        }
                    }
                    _ => {}
                }
            }
        }

        std::env::remove_var("UNC_PREVIEW_BODY_IDLE_MS");
        server.abort();

        assert!(
            types.contains(&"head"),
            "expected a head frame, got {types:?}"
        );
        assert!(
            idle_error,
            "expected an idle-timeout httpError, got {types:?}"
        );
        assert!(
            !types.contains(&"end"),
            "must not emit a normal end on a stalled body: {types:?}"
        );
    }

    // ── WS proxy handshake ────────────────────────────────────────────────────

    /// Proxying a WebSocket to the local dev server must succeed: the runtime
    /// has to generate a valid handshake (Sec-WebSocket-Key et al.). A regression
    /// guard for the bug where a hand-built request lacked Sec-WebSocket-Key and
    /// every proxied WS failed with "Missing ... sec-websocket-key" (browser saw
    /// a 1014 close + endless HMR reconnect loop, blocking dev-server hydration).
    #[tokio::test]
    async fn ws_proxy_handshake_succeeds_and_echoes() {
        use futures_util::{SinkExt, StreamExt};

        // Local echo WS server.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                if let Ok(ws) = tokio_tungstenite::accept_async(stream).await {
                    let (mut sink, mut src) = ws.split();
                    while let Some(Ok(msg)) = src.next().await {
                        match msg {
                            tungstenite::Message::Text(_) | tungstenite::Message::Binary(_) => {
                                if sink.send(msg).await.is_err() {
                                    break;
                                }
                            }
                            tungstenite::Message::Close(_) => break,
                            _ => {}
                        }
                    }
                }
            }
        });

        let (tx, mut rx) = mpsc::unbounded_channel::<tungstenite::Message>();
        let (in_tx, in_rx) = mpsc::unbounded_channel::<WsProxyMsg>();

        let proxy = tokio::spawn(run_ws_proxy(
            "ws-1".to_string(),
            "/".to_string(),
            HashMap::new(),
            port,
            tx,
            in_rx,
            false, // no origin rewrite needed for this echo test
        ));

        // Read the next decoded frame header, with a timeout so a failed
        // handshake (which would emit WsOpenErr or nothing) cannot hang the test.
        async fn next_header(
            rx: &mut mpsc::UnboundedReceiver<tungstenite::Message>,
        ) -> Option<(FrameHeader, Vec<u8>)> {
            let msg = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("timed out waiting for a tunnel frame")?;
            match msg {
                tungstenite::Message::Binary(bytes) => Some(decode_frame(&bytes).unwrap()),
                _ => None,
            }
        }

        // First frame must be the ack, not an error.
        let (head, _) = next_header(&mut rx).await.expect("expected a frame");
        match head {
            FrameHeader::WsOpenAck { id } => assert_eq!(id, "ws-1"),
            FrameHeader::WsOpenErr { message, .. } => {
                panic!("handshake failed with WsOpenErr: {message}")
            }
            other => panic!("expected WsOpenAck, got {other:?}"),
        }

        // Send a text message; the echo server bounces it back as wsData.
        in_tx
            .send(WsProxyMsg::Data {
                binary: false,
                payload: b"ping".to_vec(),
            })
            .unwrap();

        let (head, payload) = next_header(&mut rx).await.expect("expected an echo frame");
        match head {
            FrameHeader::WsData { id, binary } => {
                assert_eq!(id, "ws-1");
                assert!(!binary);
                assert_eq!(payload, b"ping");
            }
            other => panic!("expected echoed WsData, got {other:?}"),
        }

        // Clean shutdown.
        in_tx
            .send(WsProxyMsg::Close {
                code: Some(1000),
                reason: None,
            })
            .unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(5), proxy).await;
        server.abort();
    }

    /// The proxy must rewrite `Origin` to the dev server's own loopback origin so
    /// Next.js dev-server cross-origin guards accept the upgrade. Regression guard for
    /// the bug where the browser's preview-subdomain `Origin` was forwarded verbatim
    /// and the dev server rejected the HMR upgrade with a bare (non-HTTP)
    /// "Unauthorized", surfacing as tungstenite "invalid HTTP version" → 1014.
    #[tokio::test]
    async fn ws_proxy_rewrites_origin_to_loopback() {
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected_origin = format!("http://127.0.0.1:{port}");

        // Upstream WS server that mimics Next's guard: only complete the handshake
        // when Origin is the loopback origin; otherwise reject the handshake.
        let server = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                // Signature (and its `Result<Response, ErrorResponse>` Err
                // type) is mandated by tungstenite's `Callback` trait via
                // `accept_hdr_async` — can't box the error without
                // reimplementing that trait ourselves.
                #[allow(clippy::result_large_err)]
                let check = |req: &Request, resp: Response| match req
                    .headers()
                    .get("origin")
                    .and_then(|v| v.to_str().ok())
                {
                    Some(o) if o == expected_origin => Ok(resp),
                    _ => Err(tungstenite::http::Response::builder()
                        .status(403)
                        .body(None)
                        .unwrap()),
                };
                let _ = tokio_tungstenite::accept_hdr_async(stream, check).await;
            }
        });

        let (tx, mut rx) = mpsc::unbounded_channel::<tungstenite::Message>();
        let (_in_tx, in_rx) = mpsc::unbounded_channel::<WsProxyMsg>();

        // Forward a browser cross-origin Origin — it must NOT reach the upstream.
        let mut headers = HashMap::new();
        headers.insert("origin".to_string(), "https://530.unc.ex.test".to_string());

        let proxy = tokio::spawn(run_ws_proxy(
            "ws-origin".to_string(),
            "/".to_string(),
            headers,
            port,
            tx,
            in_rx,
            true, // rewrite_origin=true: mimics Next.js dev-server path
        ));

        let first = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timed out waiting for a tunnel frame")
            .expect("expected a frame");
        match first {
            tungstenite::Message::Binary(bytes) => {
                match decode_frame(&bytes).unwrap().0 {
                    FrameHeader::WsOpenAck { id } => assert_eq!(id, "ws-origin"),
                    FrameHeader::WsOpenErr { message, .. } => {
                        panic!("upstream rejected the proxied upgrade (origin not rewritten): {message}")
                    }
                    other => panic!("expected WsOpenAck, got {other:?}"),
                }
            }
            other => panic!("expected a binary frame, got {other:?}"),
        }

        proxy.abort();
        server.abort();
    }

    /// The HTTP proxy must rewrite `Origin` to the dev server's loopback origin so
    /// cross-origin `/_next/*` dev assets are not rejected with 403 (which otherwise
    /// blocks hydration). Regression guard mirroring the WS fix on the HTTP path.
    #[tokio::test]
    async fn http_proxy_rewrites_origin_to_loopback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected_origin = format!("http://127.0.0.1:{port}");

        // Origin-checking origin server: 403 unless Origin is the loopback origin.
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let ok = req
                    .lines()
                    .filter_map(|l| l.strip_prefix("origin:"))
                    .any(|v| v.trim() == expected_origin);
                let resp = if ok {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"
                } else {
                    "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
                };
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.flush().await;
            }
        });

        let (tx, mut rx) = mpsc::unbounded_channel::<tungstenite::Message>();
        let mut headers = HashMap::new();
        headers.insert("origin".to_string(), "https://530.unc.ex.test".to_string());
        let state = HttpStreamState {
            method: "GET".to_string(),
            path: "/_next/static/chunks/main.js".to_string(),
            headers,
            body: Vec::new(),
        };
        run_http_req("h1".to_string(), state, port, tx, true, false).await;

        // First response frame must be a non-403 head.
        let mut status = None;
        while let Ok(msg) = rx.try_recv() {
            if let tungstenite::Message::Binary(bytes) = msg {
                if let FrameHeader::HttpResHead { status: s, .. } = decode_frame(&bytes).unwrap().0
                {
                    status = Some(s);
                    break;
                }
            }
        }
        server.abort();
        assert_eq!(
            status,
            Some(200),
            "expected 200 (origin rewritten to loopback), got {status:?}"
        );
    }

    /// The HTTP proxy must rewrite `Host` to the service's loopback authority when
    /// `rewrite_host` is set, so a Host-allowlist guard accepts the request.
    /// Regression guard for the playwright dashboard (`playwright-cli show`), which
    /// 403s any non-loopback Host (e.g. the browser's `<id>-playwright.<base>`).
    #[tokio::test]
    async fn http_proxy_rewrites_host_to_loopback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected_host = format!("127.0.0.1:{port}");

        // Host-checking origin server: 403 unless Host is the loopback authority.
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let ok = req
                    .lines()
                    .filter_map(|l| l.strip_prefix("host:"))
                    .any(|v| v.trim() == expected_host);
                let resp = if ok {
                    "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"
                } else {
                    "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
                };
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.flush().await;
            }
        });

        let (tx, mut rx) = mpsc::unbounded_channel::<tungstenite::Message>();
        // Forward a browser preview-subdomain Host — it must NOT reach the upstream.
        let mut headers = HashMap::new();
        headers.insert("host".to_string(), "549-playwright.unc.ex.test".to_string());
        let state = HttpStreamState {
            method: "GET".to_string(),
            path: "/".to_string(),
            headers,
            body: Vec::new(),
        };
        // rewrite_origin=false, rewrite_host=true → mimics the playwright path.
        run_http_req("hp1".to_string(), state, port, tx, false, true).await;

        let mut status = None;
        while let Ok(msg) = rx.try_recv() {
            if let tungstenite::Message::Binary(bytes) = msg {
                if let FrameHeader::HttpResHead { status: s, .. } = decode_frame(&bytes).unwrap().0
                {
                    status = Some(s);
                    break;
                }
            }
        }
        server.abort();
        assert_eq!(
            status,
            Some(200),
            "expected 200 (host rewritten to loopback), got {status:?}"
        );
    }

    // Regression: the proxy must NOT follow upstream redirects. The playwright
    // dashboard's `GET / → 302 /index.html?ws=<token>` carries the live-view WS
    // token in the Location query; if reqwest follows it internally the browser
    // gets the final body under `/` and loses the token. The proxy must forward
    // the 302 + Location verbatim so the browser resolves it itself.
    #[tokio::test]
    async fn http_proxy_does_not_follow_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        // Mimic the dashboard: `/` → 302 to `/index.html?ws=<token>`. If the
        // client followed it, the next accept() would serve the 200 below;
        // since it must NOT follow, only the 302 is ever read by the client.
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let resp = "HTTP/1.1 302 Found\r\nLocation: /index.html?ws=TESTTOKEN\r\nContent-Length: 0\r\n\r\n";
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.flush().await;
            }
            // A second connection would only happen if the client followed the
            // redirect; serve a distinguishable 200 so a follow would surface.
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                    .await;
                let _ = sock.flush().await;
            }
        });

        let (tx, mut rx) = mpsc::unbounded_channel::<tungstenite::Message>();
        let state = HttpStreamState {
            method: "GET".to_string(),
            path: "/".to_string(),
            headers: HashMap::new(),
            body: Vec::new(),
        };
        // rewrite_origin=false, rewrite_host=true → mimics the playwright path.
        run_http_req("rd1".to_string(), state, port, tx, false, true).await;

        let mut head: Option<(u16, HashMap<String, String>)> = None;
        while let Ok(msg) = rx.try_recv() {
            if let tungstenite::Message::Binary(bytes) = msg {
                if let FrameHeader::HttpResHead {
                    status, headers, ..
                } = decode_frame(&bytes).unwrap().0
                {
                    head = Some((status, headers));
                    break;
                }
            }
        }
        server.abort();

        let (status, headers) = head.expect("expected an HttpResHead frame");
        assert_eq!(status, 302, "redirect must pass through, not be followed");
        let location = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("location"))
            .map(|(_, v)| v.as_str());
        assert_eq!(
            location,
            Some("/index.html?ws=TESTTOKEN"),
            "Location (with ws token) must be forwarded to the browser"
        );
    }
}
