//! The labeling docker proxy.
//!
//! One unix socket per agent, pointed at by that agent's `DOCKER_HOST`. Every
//! SDK and CLI honours `DOCKER_HOST` — testcontainers included, which is the
//! whole reason this is a proxy and not a `docker` CLI wrapper: testcontainers
//! never shells out, it speaks the Engine API directly.
//!
//! Four requests are rewritten, everything else is forwarded untouched:
//!
//! | request | rewrite |
//! |---|---|
//! | `POST /containers/create` | inject `Labels` |
//! | `POST /volumes/create` | inject `Labels` |
//! | `POST /networks/create` | inject `Labels` |
//! | `POST /build` | merge the `labels` query param |
//!
//! Untouched means untouched: `GET /events` and `logs?follow` stream through
//! chunk by chunk, and the `101 Switching Protocols` hijack behind
//! `docker run -it` / `docker exec` is spliced in both directions.
//!
//! ## The request filter
//!
//! Before forwarding, requests the policy ([`super::policy`]) gates are checked
//! and refused with a 403 (400 for a malformed body or path):
//!
//! - create/exec/update: a privileged flag, an added capability, a host
//!   namespace, a device, a security-profile downgrade, a daemon-managed
//!   restart policy, or a bind mount outside the agent's worktree/agent dir.
//! - volume create: a bind/proc/sysfs/device local-driver option.
//! - plugin install and swarm entry: refused outright (they run code the
//!   daemon never routes through `/containers/create`).
//! - start, restart, and the archive/export reads that remount the container
//!   filesystem: the proxy inspects the container and re-checks its mounts and
//!   host config first, because the sources are resolved again at that point.
//!
//! Paths are matched on the daemon's own view: percent-decoded once and
//! version-prefix stripped, with an encoded alias that is still non-canonical
//! rejected. Bodies are parsed rejecting duplicate keys (the daemon folds field
//! names case-insensitively and a trailing `null` does not clear a `bool`), and
//! the proxy forwards the re-serialized body it validated, not the raw bytes.
//!
//! One race is accepted: between the start-time inspect and the daemon's own
//! `mount(2)`, an agent could swap a bind source it owns for a symlink. The
//! window is sub-millisecond and the create-time restart-policy denial keeps a
//! daemon-managed restart from reopening it. The group fence
//! ([`crate::process_hardening`]) is the backstop for the direct-socket path a
//! filter cannot see at all.
//!
//! HTTP trailers are the one thing not covered by a test. hyper's http1 stack
//! does not surface them to a client even on a direct connection with no proxy
//! in the middle (measured), so a test here would be asserting hyper's
//! behaviour rather than ours — and the Docker Engine API sends no trailers on
//! any endpoint.
//!
//! ## Why hyper and not a byte splice
//!
//! Rewriting a request body means understanding HTTP framing, and a proxy that
//! only parses the *first* request on a connection would label the first
//! container and miss the rest — testcontainers reuses one keep-alive
//! connection for every container it creates. hyper gives correct framing for
//! every request on the connection, plus upgrade handling, for less code than
//! a hand-rolled splice would need to get wrong.

use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, LengthLimitError, Limited};
use hyper::body::Incoming;
use hyper::header::{HeaderValue, CONTENT_LENGTH, TRANSFER_ENCODING};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Map, Value};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinHandle;

use super::policy::{self, Policy, Reason};
use super::{LABEL_AGENT_ID, LABEL_GENERATION, LABEL_INCARNATION, LABEL_RUNTIME_ID, UNATTRIBUTED};

/// Largest create body we will buffer to rewrite. Real ones are a few KB; a
/// body past this cap is forwarded unmodified (and unlabeled) rather than held
/// in memory, with a warning.
const MAX_REWRITE_BODY: usize = 1024 * 1024;

/// Source of [`DockerProxy::incarnation`] ids. Process-local and monotonic:
/// unique within one runtime process, which is all the incarnation label needs
/// to be, since startup cleanup removes everything labeled by any previous one.
static NEXT_INCARNATION: AtomicU64 = AtomicU64::new(1);

type ProxyError = Box<dyn std::error::Error + Send + Sync>;
type ProxyBody = BoxBody<Bytes, ProxyError>;

const DOCKER_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const DOCKER_UPGRADE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const DOCKER_HEADER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const DOCKER_METADATA_BODY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const DOCKER_BODY_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

async fn docker_bound<T>(
    name: &str,
    duration: std::time::Duration,
    future: impl std::future::Future<Output = T>,
) -> Result<T, String> {
    tokio::time::timeout(duration, future)
        .await
        .map_err(|_| format!("docker {name} timed out"))
}

async fn connect_upstream(path: &Path) -> Result<UnixStream, String> {
    docker_bound("connect", DOCKER_CONNECT_TIMEOUT, UnixStream::connect(path))
        .await?
        .map_err(|error| format!("connect {}: {error}", path.display()))
}

fn long_lived(method: &Method, uri: &hyper::Uri) -> bool {
    let path = policy::normalize_path(uri.path()).unwrap_or_default();
    let segments: Vec<_> = path.trim_matches('/').split('/').collect();
    match segments.as_slice() {
        ["events"] | ["build"] | ["images", "create"] => true,
        ["images", .., "push"] | ["exec", _, "start"] | ["containers", _, "attach", "ws"] => true,
        ["containers", _, "wait" | "attach" | "stop" | "restart" | "kill"] => true,
        ["containers", _, "archive"] => *method == Method::GET || *method == Method::PUT,
        ["containers", _, "logs"] => url::form_urlencoded::parse(
            uri.query().unwrap_or_default().as_bytes(),
        )
        .any(|(key, value)| {
            key == "follow" && matches!(value.as_ref(), "1" | "t" | "T" | "true" | "TRUE" | "True")
        }),
        _ => false,
    }
}

struct IdleBody<B> {
    inner: B,
    timer: std::pin::Pin<Box<tokio::time::Sleep>>,
    done: bool,
}
impl<B> IdleBody<B> {
    fn new(inner: B) -> Self {
        Self {
            inner,
            timer: Box::pin(tokio::time::sleep(DOCKER_BODY_IDLE_TIMEOUT)),
            done: false,
        }
    }
}
impl<B> hyper::body::Body for IdleBody<B>
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: Into<ProxyError>,
{
    type Data = Bytes;
    type Error = ProxyError;
    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<hyper::body::Frame<Bytes>, ProxyError>>> {
        use std::{future::Future, task::Poll};
        let this = self.get_mut();
        if this.done {
            return Poll::Ready(None);
        }
        match std::pin::Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Ready(Some(frame)) => {
                this.timer
                    .as_mut()
                    .reset(tokio::time::Instant::now() + DOCKER_BODY_IDLE_TIMEOUT);
                Poll::Ready(Some(frame.map_err(Into::into)))
            }
            Poll::Ready(None) => {
                this.done = true;
                Poll::Ready(None)
            }
            Poll::Pending => {
                if this.timer.as_mut().poll(cx).is_ready() {
                    this.done = true;
                    Poll::Ready(Some(Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "docker finite body read idle timed out",
                    )
                    .into())))
                } else {
                    Poll::Pending
                }
            }
        }
    }

    // Both decide how hyper frames the forwarded message. With the defaults a
    // request without a body goes out chunked, and the daemon refuses a
    // container start that announces one.
    fn is_end_stream(&self) -> bool {
        self.done || self.inner.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.inner.size_hint()
    }
}

/// The labels stamped onto everything created through one proxy.
#[derive(Debug, Clone)]
pub struct Labels {
    entries: Vec<(String, String)>,
}

impl Labels {
    /// Labels for a specific agent incarnation.
    pub fn for_agent(
        agent_id: &str,
        runtime_id: &str,
        incarnation: u64,
        generation: Option<u64>,
    ) -> Self {
        let mut entries = vec![
            (LABEL_AGENT_ID.to_string(), agent_id.to_string()),
            (LABEL_RUNTIME_ID.to_string(), runtime_id.to_string()),
            (LABEL_INCARNATION.to_string(), incarnation.to_string()),
        ];
        if let Some(g) = generation {
            entries.push((LABEL_GENERATION.to_string(), g.to_string()));
        }
        Self { entries }
    }

    /// Labels for the fallback socket, where the creator is unknown: an agent
    /// that ignored `DOCKER_HOST` and opened the default path directly. Marked
    /// [`UNATTRIBUTED`] and reclaimed at the next runtime startup — there is no
    /// agent exit to hang it off.
    pub fn unattributed(runtime_id: &str) -> Self {
        Self {
            entries: vec![
                (LABEL_AGENT_ID.to_string(), UNATTRIBUTED.to_string()),
                (LABEL_RUNTIME_ID.to_string(), runtime_id.to_string()),
            ],
        }
    }

    /// `["k=v", …]`, the shape docker's label filter wants.
    pub fn as_filters(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect()
    }

    /// Merge into a `Labels` object inside a create body, creating it when the
    /// caller sent none. Ours win over an agent-supplied key of the same name;
    /// every other label the agent set is preserved (testcontainers relies on
    /// its own labels to find its containers again).
    fn merge_into(&self, target: &mut Map<String, Value>) {
        let labels = target
            .entry("Labels")
            .or_insert_with(|| Value::Object(Map::new()));
        if !labels.is_object() {
            // `"Labels": null` is legal in the API and means "none".
            *labels = Value::Object(Map::new());
        }
        let obj = labels.as_object_mut().expect("labels object");
        for (k, v) in &self.entries {
            obj.insert(k.clone(), Value::String(v.clone()));
        }
    }
}

/// A running proxy: an accept loop on a unix socket, plus the socket file.
pub struct DockerProxy {
    socket_path: PathBuf,
    incarnation: u64,
    accept: JoinHandle<()>,
    closed: Arc<AtomicBool>,
}

impl DockerProxy {
    /// Bind `socket_path` and start forwarding to `upstream`.
    ///
    /// A stale socket file from a previous process is removed first — the
    /// runtime may have been SIGKILLed, and `bind` on an existing path fails
    /// with `EADDRINUSE` even when nothing is listening.
    pub async fn start(
        upstream: PathBuf,
        socket_path: PathBuf,
        labels: Labels,
        policy: Policy,
        incarnation: u64,
    ) -> std::io::Result<Self> {
        Self::start_tracked(upstream, socket_path, labels, policy, incarnation, None).await
    }

    pub(super) async fn start_tracked(
        upstream: PathBuf,
        socket_path: PathBuf,
        labels: Labels,
        policy: Policy,
        incarnation: u64,
        creates: Option<(
            std::sync::Weak<super::claim::ProxyState>,
            crate::types::AgentId,
        )>,
    ) -> std::io::Result<Self> {
        if let Some(parent) = socket_path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let _ = tokio::fs::remove_file(&socket_path).await;
        let listener = UnixListener::bind(&socket_path)?;
        // Same uid as the agents either way; 0600 keeps a shared-host mount
        // from widening access by accident.
        let _ = tokio::fs::set_permissions(
            &socket_path,
            <std::fs::Permissions as std::os::unix::fs::PermissionsExt>::from_mode(0o600),
        )
        .await;

        let closed = Arc::new(AtomicBool::new(false));
        let admission = closed.clone();
        let accept = tokio::spawn(async move {
            loop {
                let stream = match listener.accept().await {
                    Ok((s, _)) => s,
                    Err(e) => {
                        tracing::warn!("docker proxy: accept failed: {e}");
                        return;
                    }
                };
                let upstream = upstream.clone();
                let labels = labels.clone();
                let policy = policy.clone();
                let admission = admission.clone();
                let creates = creates.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        forward(
                            req,
                            upstream.clone(),
                            labels.clone(),
                            policy.clone(),
                            admission.clone(),
                            creates.clone(),
                        )
                    });
                    if let Err(e) = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await
                    {
                        // A client that hangs up mid-request is routine.
                        tracing::debug!("docker proxy: connection ended: {e}");
                    }
                });
            }
        });

        Ok(Self {
            socket_path,
            incarnation,
            accept,
            closed,
        })
    }

    /// [`start`](Self::start), unless something already listens on
    /// `socket_path`. Returns `Ok(None)` and leaves the path untouched in that
    /// case.
    ///
    /// The fallback proxy needs this. A nested `unc` in a runtime pod resolves
    /// the same fallback path as its parent, and `start` would unlink the
    /// parent's live socket and bind its own. When the nested runtime exits,
    /// nothing listens behind `/var/run/docker.sock` and the pod's `docker
    /// info` liveness probe fails. Per-agent proxies keep `start`: a duplicate
    /// spawn of the same agent replaces the previous incarnation's socket.
    ///
    /// The check and the unlink are two steps, so two runtimes binding at the
    /// same instant can still race.
    pub async fn start_unless_live(
        upstream: PathBuf,
        socket_path: PathBuf,
        labels: Labels,
        policy: Policy,
        incarnation: u64,
    ) -> std::io::Result<Option<Self>> {
        if has_live_listener(&socket_path).await {
            return Ok(None);
        }
        Self::start(upstream, socket_path, labels, policy, incarnation)
            .await
            .map(Some)
    }

    /// Value for the agent's `DOCKER_HOST`.
    pub fn docker_host(&self) -> String {
        format!("unix://{}", self.socket_path.display())
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub fn incarnation(&self) -> u64 {
        self.incarnation
    }

    /// Stop accepting and fence creates on already-open connections.
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.accept.abort();
        let _ = tokio::fs::remove_file(&self.socket_path).await;
    }
}

/// Whether a listener answers on `path`.
///
/// tokio's connect is a nonblocking `connect(2)`, so a live listener whose
/// backlog is full returns `EAGAIN` (`WouldBlock`) at once instead of blocking;
/// that counts as live. A dead socket file or a regular file gives
/// `ECONNREFUSED`, a missing path or dangling symlink `ENOENT`: both mean
/// nobody is there.
async fn has_live_listener(path: &Path) -> bool {
    match docker_bound(
        "preflight connect",
        DOCKER_CONNECT_TIMEOUT,
        UnixStream::connect(path),
    )
    .await
    {
        Ok(Ok(_)) => true,
        Ok(Err(e)) => e.kind() == std::io::ErrorKind::WouldBlock,
        Err(error) => {
            tracing::warn!(%error);
            true
        }
    }
}

/// Next process-local incarnation id.
pub fn next_incarnation() -> u64 {
    NEXT_INCARNATION.fetch_add(1, Ordering::SeqCst)
}

/// Handle one request: filter and rewrite what the policy gates, forward the
/// rest untouched.
async fn forward(
    mut req: Request<Incoming>,
    upstream: PathBuf,
    labels: Labels,
    policy: Policy,
    closed: Arc<AtomicBool>,
    creates: Option<(
        std::sync::Weak<super::claim::ProxyState>,
        crate::types::AgentId,
    )>,
) -> Result<Response<ProxyBody>, Infallible> {
    // Claim the client-side upgrade future before the body is touched; on a 101
    // this is one half of the splice.
    let client_upgrade = hyper::upgrade::on(&mut req);

    let (mut parts, body) = req.into_parts();
    let raw_path = parts.uri.path().to_string();

    // Match the path the daemon routes on, rejecting encoded aliases.
    let normalized = match policy::normalize_path(&raw_path) {
        Ok(p) => p,
        Err(reason) => return Ok(reason_response(&reason)),
    };

    let is_post = parts.method == Method::POST;
    let route = if is_post {
        policy::classify_post(&normalized)
    } else {
        // Archive and export remount the container filesystem without a start.
        policy::classify_remount_read(&normalized)
    };

    let creating = is_post
        && (normalized == "/networks/create"
            || matches!(
                route,
                Some(policy::Route::ContainerCreate | policy::Route::VolumeCreate)
            ));
    let create = if creating {
        let create = creates
            .as_ref()
            .and_then(|(registry, agent)| Some(registry.upgrade()?.begin_create(agent)));
        if closed.load(Ordering::SeqCst) {
            return Ok(docker_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "unc docker proxy is closed",
            ));
        }
        create
    } else {
        None
    };

    // Requests that carry a JSON body we validate (and sometimes relabel).
    let needs_body = matches!(
        route,
        Some(policy::Route::ContainerCreate)
            | Some(policy::Route::VolumeCreate)
            | Some(policy::Route::ExecCreate { .. })
            | Some(policy::Route::ContainerUpdate { .. })
    );

    let body: ProxyBody = match &route {
        Some(policy::Route::PrivilegedManagement) => {
            return Ok(reason_response(&policy::Reason::Denied(format!(
                "unc docker proxy: {} is not allowed",
                normalized
            ))));
        }
        Some(policy::Route::Remount { container }) => {
            if let Err(reason) = remount_check(&upstream, container, &policy).await {
                return Ok(reason_response(&reason));
            }
            BoxBody::new(body.map_err(ProxyError::from))
        }
        _ if needs_body => {
            let bytes = match buffer_body(body).await {
                BufferedBody::Body(b) => b,
                BufferedBody::TooLarge => {
                    tracing::warn!(path = %raw_path, "docker proxy: body over {MAX_REWRITE_BODY} bytes, refusing");
                    return Ok(payload_too_large());
                }
                BufferedBody::Unreadable => {
                    return Ok(docker_error(
                        StatusCode::BAD_REQUEST,
                        "unc docker proxy: could not read the request body",
                    ))
                }
            };
            match filter_and_relabel(&bytes, route.as_ref().unwrap(), &labels, &policy) {
                Ok(rewritten) => {
                    parts.headers.remove(TRANSFER_ENCODING);
                    parts.headers.insert(
                        CONTENT_LENGTH,
                        HeaderValue::from_str(&rewritten.len().to_string())
                            .unwrap_or_else(|_| HeaderValue::from_static("0")),
                    );
                    BoxBody::new(Full::new(rewritten).map_err(|e: Infallible| match e {}))
                }
                Err(reason) => return Ok(reason_response(&reason)),
            }
        }
        _ => {
            // networks/create still gets labels (no privilege concern there);
            // /build takes its labels in the query string.
            if is_post && normalized == "/networks/create" {
                let bytes = match buffer_body(body).await {
                    BufferedBody::Body(b) => b,
                    BufferedBody::TooLarge => return Ok(payload_too_large()),
                    BufferedBody::Unreadable => {
                        return Ok(docker_error(
                            StatusCode::BAD_REQUEST,
                            "unc docker proxy: could not read the request body",
                        ))
                    }
                };
                let rewritten = inject_labels(&bytes, &labels);
                parts.headers.remove(TRANSFER_ENCODING);
                parts.headers.insert(
                    CONTENT_LENGTH,
                    HeaderValue::from_str(&rewritten.len().to_string())
                        .unwrap_or_else(|_| HeaderValue::from_static("0")),
                );
                BoxBody::new(Full::new(rewritten).map_err(|e: Infallible| match e {}))
            } else {
                if is_post && normalized == "/build" {
                    parts.uri = merge_build_labels(&parts.uri, &labels);
                }
                BoxBody::new(body.map_err(ProxyError::from))
            }
        }
    };

    let body = if long_lived(&parts.method, &parts.uri) {
        body
    } else {
        BoxBody::new(IdleBody::new(body))
    };
    let outgoing = Request::from_parts(parts, body);
    let result = if let Some(create) = create {
        // A disconnected client cannot cancel a create already sent upstream.
        tokio::spawn(async move {
            let _create = create;
            send_upstream(&upstream, outgoing, client_upgrade).await
        })
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result)
    } else {
        send_upstream(&upstream, outgoing, client_upgrade).await
    };
    match result {
        Ok(res) => Ok(res),
        Err(e) => {
            tracing::warn!(path = %raw_path, "docker proxy: upstream failed: {e}");
            Ok(bad_gateway(&e))
        }
    }
}

/// Run the policy over a gated request body and, for creates, inject the
/// attribution labels. Returns the bytes to forward, or the refusal reason.
fn filter_and_relabel(
    bytes: &Bytes,
    route: &policy::Route,
    labels: &Labels,
    policy: &Policy,
) -> Result<Bytes, Reason> {
    let mut value = if bytes.is_empty() {
        Value::Object(Map::new())
    } else {
        policy::parse_strict(bytes)?
    };
    match route {
        policy::Route::ContainerCreate => {
            policy.check_container_create(&value)?;
            relabel(&mut value, labels);
        }
        policy::Route::VolumeCreate => {
            policy.check_volume_create(&value)?;
            relabel(&mut value, labels);
        }
        policy::Route::ExecCreate { .. } => policy.check_exec_create(&value)?,
        policy::Route::ContainerUpdate { .. } => policy.check_container_update(&value)?,
        // The caller only routes the four body endpoints here.
        _ => {}
    }
    Ok(Bytes::from(value.to_string()))
}

fn relabel(value: &mut Value, labels: &Labels) {
    if let Value::Object(obj) = value {
        labels.merge_into(obj);
    }
}

/// 400 for a malformed body/path, 403 for a denied one.
fn reason_response(reason: &Reason) -> Response<ProxyBody> {
    let status = match reason {
        Reason::Malformed(_) => StatusCode::BAD_REQUEST,
        Reason::Denied(_) => StatusCode::FORBIDDEN,
    };
    docker_error(status, reason.message())
}

/// Re-check a container against the policy before the daemon remounts its
/// sources (start, restart, archive, export). Returns `Some(error response)`
/// to refuse, `None` to let the request through.
async fn remount_check(upstream: &Path, container: &str, policy: &Policy) -> Result<(), Reason> {
    let path = format!("/containers/{container}/json");
    let (status, body) = match inspect(upstream, &path).await {
        Ok(pair) => pair,
        // A failed inspect is not the agent's fault; refuse the remount rather
        // than let it through unchecked.
        Err(e) => {
            return Err(Reason::Denied(format!(
                "unc docker proxy: inspect failed: {e}"
            )))
        }
    };
    // The container is gone (or never existed): let the daemon answer.
    if status == StatusCode::NOT_FOUND {
        return Ok(());
    }
    if !status.is_success() {
        return Err(Reason::Denied(format!(
            "unc docker proxy: inspect returned {status}"
        )));
    }
    let container_json = policy::parse_strict(&body)
        .map_err(|_| Reason::Denied("unc docker proxy: inspect response was not JSON".into()))?;
    policy.check_inspect(&container_json)?;

    // Named volumes a container reuses carry their backing options on the
    // volume, not on the mount, so fetch and check each one.
    if let Some(Value::Array(mounts)) = policy::get_ci(&container_json, "Mounts") {
        for m in mounts {
            let is_volume = policy::get_ci(m, "Type").and_then(Value::as_str) == Some("volume");
            let name = policy::get_ci(m, "Name").and_then(Value::as_str);
            if let (true, Some(name)) = (is_volume, name) {
                let vpath = format!("/volumes/{name}");
                match inspect(upstream, &vpath).await {
                    Ok((s, vbody)) if s.is_success() => {
                        if let Ok(vol) = policy::parse_strict(&vbody) {
                            policy.check_volume(&vol)?;
                        }
                    }
                    // A volume the daemon cannot describe is treated as absent.
                    _ => {}
                }
            }
        }
    }
    Ok(())
}

/// A plain `GET` against the daemon, buffered. Used by the remount check.
async fn inspect(upstream: &Path, path: &str) -> Result<(StatusCode, Bytes), String> {
    let stream = connect_upstream(upstream).await?;
    let (mut sender, conn) = docker_bound(
        "HTTP handshake",
        DOCKER_CONNECT_TIMEOUT,
        hyper::client::conn::http1::handshake(TokioIo::new(stream)),
    )
    .await?
    .map_err(|e| e.to_string())?;
    let driver = tokio::spawn(async move {
        let _ = conn.await;
    });
    let req = Request::builder()
        .method(Method::GET)
        .uri(path)
        .header(hyper::header::HOST, "localhost")
        .body(Full::new(Bytes::new()))
        .map_err(|e| e.to_string())?;
    let res = docker_bound(
        "inspect headers",
        DOCKER_HEADER_TIMEOUT,
        sender.send_request(req),
    )
    .await?
    .map_err(|e| e.to_string())?;
    let status = res.status();
    let body = docker_bound(
        "inspect body",
        DOCKER_METADATA_BODY_TIMEOUT,
        res.into_body().collect(),
    )
    .await?
    .map_err(|e| e.to_string())?
    .to_bytes();
    driver.abort();
    Ok((status, body))
}

/// Buffer a create body so its labels can be rewritten, or `None` when it is
/// over [`MAX_REWRITE_BODY`].
///
/// The limit is enforced by `Limited`, not by reading `Content-Length`: a
/// chunked body declares no length at all, and trusting the header would let a
/// client stream gigabytes into the runtime's memory through an agent socket.
///
/// Over the cap the request is refused with 413 rather than forwarded unlabeled.
/// By the time the limit trips the stream is partly consumed and cannot be
/// replayed, and forwarding an unlabeled create would leak a container nothing
/// could ever attribute. Real create bodies are a few KB; `/build`, the one
/// endpoint that legitimately carries megabytes, is never buffered — only its
/// query string is touched.
async fn buffer_body(body: Incoming) -> BufferedBody {
    match Limited::new(IdleBody::new(body), MAX_REWRITE_BODY)
        .collect()
        .await
    {
        Ok(collected) => BufferedBody::Body(collected.to_bytes()),
        // Two very different failures arrive on the same channel, and answering
        // 413 to both would blame the client for a connection it did not break.
        Err(e) if e.downcast_ref::<LengthLimitError>().is_some() => BufferedBody::TooLarge,
        Err(e) => {
            tracing::warn!("docker proxy: reading create body failed: {e}");
            BufferedBody::Unreadable
        }
    }
}

enum BufferedBody {
    Body(Bytes),
    TooLarge,
    Unreadable,
}

/// Add our labels to a JSON create body. A body that is absent or is not a JSON
/// object is passed through as-is: the daemon's own error message is more
/// useful to the agent than anything we could invent.
fn inject_labels(body: &Bytes, labels: &Labels) -> Bytes {
    if body.is_empty() {
        let mut obj = Map::new();
        labels.merge_into(&mut obj);
        return Bytes::from(Value::Object(obj).to_string());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(mut obj)) => {
            labels.merge_into(&mut obj);
            Bytes::from(Value::Object(obj).to_string())
        }
        _ => body.clone(),
    }
}

/// `POST /build` takes its labels as a JSON object in the `labels` query
/// parameter, not in the body (the body is the build context tarball, which we
/// never read).
fn merge_build_labels(uri: &hyper::Uri, labels: &Labels) -> hyper::Uri {
    let existing: Vec<(String, String)> = uri
        .query()
        .map(|q| {
            url::form_urlencoded::parse(q.as_bytes())
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect()
        })
        .unwrap_or_default();

    let mut merged: Map<String, Value> = existing
        .iter()
        .find(|(k, _)| k == "labels")
        .and_then(|(_, v)| serde_json::from_str::<Value>(v).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    for (k, v) in &labels.entries {
        merged.insert(k.clone(), Value::String(v.clone()));
    }

    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in existing.iter().filter(|(k, _)| k != "labels") {
        serializer.append_pair(k, v);
    }
    serializer.append_pair("labels", &Value::Object(merged).to_string());
    let query = serializer.finish();

    let mut parts = uri.clone().into_parts();
    parts.path_and_query = Some(
        format!("{}?{}", uri.path(), query)
            .parse()
            .expect("path and query rebuild"),
    );
    hyper::Uri::from_parts(parts).expect("uri rebuild")
}

/// Open a connection to the daemon, send the request, and hand the response
/// back — splicing the connection instead if the daemon answers `101`.
async fn send_upstream(
    upstream: &Path,
    req: Request<ProxyBody>,
    client_upgrade: hyper::upgrade::OnUpgrade,
) -> Result<Response<ProxyBody>, String> {
    let stream = connect_upstream(upstream).await?;
    let (mut sender, conn) = docker_bound(
        "HTTP handshake",
        DOCKER_CONNECT_TIMEOUT,
        hyper::client::conn::http1::handshake(TokioIo::new(stream)),
    )
    .await?
    .map_err(|e| e.to_string())?;
    // `with_upgrades` keeps the connection task alive past the response so an
    // upgraded stream stays usable. The task ends on its own when the
    // connection closes.
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
    });

    let streaming = long_lived(req.method(), req.uri());
    let res = if streaming {
        sender.send_request(req).await.map_err(|e| e.to_string())?
    } else {
        docker_bound(
            "response headers",
            DOCKER_HEADER_TIMEOUT,
            sender.send_request(req),
        )
        .await?
        .map_err(|e| e.to_string())?
    };

    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        let (parts, body) = res.into_parts();
        // Rebuild the response to hand back, and take the daemon-side upgrade
        // future off a clone of it.
        let mut upstream_res = Response::from_parts(parts.clone(), body);
        let upstream_upgrade = hyper::upgrade::on(&mut upstream_res);
        tokio::spawn(async move {
            match docker_bound("upgrade handshake", DOCKER_UPGRADE_TIMEOUT, async {
                tokio::try_join!(client_upgrade, upstream_upgrade)
            })
            .await
            .and_then(|result| result.map_err(|e| e.to_string()))
            {
                Ok((client, daemon)) => {
                    let mut client = TokioIo::new(client);
                    let mut daemon = TokioIo::new(daemon);
                    if let Err(e) = tokio::io::copy_bidirectional(&mut client, &mut daemon).await {
                        tracing::debug!("docker proxy: hijacked stream ended: {e}");
                    }
                }
                Err(e) => tracing::warn!("docker proxy: upgrade failed: {e}"),
            }
        });
        // The 101 itself must reach the client for hyper to perform its side of
        // the upgrade; the body is empty by definition.
        return Ok(Response::from_parts(
            parts,
            BoxBody::new(Full::new(Bytes::new()).map_err(|e: Infallible| match e {})),
        ));
    }

    let (parts, body) = res.into_parts();
    Ok(Response::from_parts(
        parts,
        if streaming {
            BoxBody::new(body.map_err(ProxyError::from))
        } else {
            BoxBody::new(IdleBody::new(body))
        },
    ))
}

/// 413 for a create body too large to rewrite. Shaped like a docker error so
/// the client prints something intelligible.
fn payload_too_large() -> Response<ProxyBody> {
    docker_error(
        StatusCode::PAYLOAD_TOO_LARGE,
        &format!("unc docker proxy: create body over {MAX_REWRITE_BODY} bytes"),
    )
}

fn bad_gateway(message: &str) -> Response<ProxyBody> {
    docker_error(
        StatusCode::BAD_GATEWAY,
        &format!("unc docker proxy: {message}"),
    )
}

fn docker_error(status: StatusCode, message: &str) -> Response<ProxyBody> {
    let body = serde_json::json!({ "message": message }).to_string();
    Response::builder()
        .status(status)
        .header(hyper::header::CONTENT_TYPE, "application/json")
        .body(BoxBody::new(
            Full::new(Bytes::from(body)).map_err(|e: Infallible| match e {}),
        ))
        .expect("docker error response")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::fake::FakeDaemon;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn removal_tracks_creates_after_proxy_shutdown_and_client_disconnect() {
        let daemon = FakeDaemon::start().await;
        let root = tempfile::tempdir().unwrap();
        let socket = root.path().join("proxy.sock");
        let agent = crate::types::AgentId::new("15");
        let registry = super::super::claim::ProxyRegistry::default();
        let proxy = DockerProxy::start_tracked(
            daemon.socket().to_path_buf(),
            socket.clone(),
            Labels::for_agent("15", "test-runtime", 1, None),
            Policy::new(Vec::new(), Vec::new()),
            1,
            Some((Arc::downgrade(&registry), agent.clone())),
        )
        .await
        .unwrap();
        let mut client = UnixStream::connect(&socket).await.unwrap();
        client.write_all(
            b"POST /containers/create?holdForTest=1 HTTP/1.1\r\nHost: local\r\nContent-Length: 2\r\n\r\n{}"
        ).await.unwrap();
        tokio::time::timeout(DOCKER_CONNECT_TIMEOUT, async {
            while daemon.requests_to("/containers/create").await.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the request reached the daemon");
        drop(client);
        proxy.shutdown().await;
        assert!(!socket.exists());
        drop(proxy);
        let wait = registry.wait_for_creates(&agent);
        tokio::pin!(wait);
        assert!(futures_util::poll!(wait.as_mut()).is_pending());
        daemon.release_stream();
        wait.await;
    }

    #[test]
    fn endpoint_timeout_policy() {
        for path in [
            "/v1.45/containers/id/wait",
            "/build",
            "/events",
            "/containers/id/logs?follow=1",
            "/containers/id/attach",
            "/containers/id/restart",
            "/images/a/b/push",
            "/exec/id/start",
        ] {
            assert!(long_lived(&Method::POST, &path.parse().unwrap()), "{path}");
        }
        assert!(long_lived(
            &Method::GET,
            &"/containers/id/archive".parse().unwrap()
        ));
        for path in [
            "/containers/json",
            "/containers/id/json",
            "/containers/id/logs?follow=0",
            "/_ping",
        ] {
            assert!(!long_lived(&Method::GET, &path.parse().unwrap()), "{path}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn finite_body_idle_timeout() {
        let stream =
            futures_util::stream::pending::<Result<hyper::body::Frame<Bytes>, std::io::Error>>();
        let body = IdleBody::new(http_body_util::StreamBody::new(stream));
        let error = body.collect().await.unwrap_err();
        assert!(error
            .to_string()
            .contains("docker finite body read idle timed out"));
    }

    #[tokio::test]
    async fn finite_incoming_body_stalls_after_headers() {
        let harness = Harness::start().await;
        let mut client = harness.client().await;
        let mut response = client.get("/_stream").await;
        let first = response.body_mut().frame().await.unwrap().unwrap();
        assert!(first.is_data());
        tokio::time::pause();
        let stalled = tokio::spawn(async move { response.into_body().collect().await });
        tokio::time::advance(DOCKER_BODY_IDLE_TIMEOUT).await;
        assert!(stalled.await.unwrap().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn connect_deadline_rejects_stalled_dial() {
        let result = docker_bound(
            "connect",
            DOCKER_CONNECT_TIMEOUT,
            std::future::pending::<()>(),
        )
        .await;
        assert_eq!(result.unwrap_err(), "docker connect timed out");
    }

    /// Client side of the proxy: a raw HTTP/1.1 conversation on the proxy's
    /// socket, so tests exercise exactly what `docker` and testcontainers do
    /// (including reusing one connection for several requests).
    struct Client {
        sender: hyper::client::conn::http1::SendRequest<Full<Bytes>>,
    }

    impl Client {
        async fn connect(socket: &Path) -> Self {
            let stream = UnixStream::connect(socket).await.unwrap();
            let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
                .await
                .unwrap();
            tokio::spawn(async move {
                let _ = conn.await;
            });
            Self { sender }
        }

        async fn post_json(&mut self, path: &str, body: Value) -> Response<Incoming> {
            let payload = Bytes::from(body.to_string());
            let req = Request::builder()
                .method(Method::POST)
                .uri(path)
                .header(hyper::header::HOST, "localhost")
                .header(hyper::header::CONTENT_TYPE, "application/json")
                .header(CONTENT_LENGTH, payload.len().to_string())
                .body(Full::new(payload))
                .unwrap();
            self.sender.send_request(req).await.unwrap()
        }

        async fn get(&mut self, path: &str) -> Response<Incoming> {
            // `TE: trailers` is how a client says it will accept trailers;
            // hyper drops them silently otherwise, on both hops.
            let req = Request::builder()
                .method(Method::GET)
                .uri(path)
                .header(hyper::header::HOST, "localhost")
                .header(hyper::header::TE, "trailers")
                .body(Full::new(Bytes::new()))
                .unwrap();
            self.sender.send_request(req).await.unwrap()
        }

        /// POST an exact byte body, so a test can send JSON `Value` cannot
        /// hold (duplicate keys).
        async fn post_raw(&mut self, path: &str, body: &[u8]) -> Response<Incoming> {
            let payload = Bytes::copy_from_slice(body);
            let req = Request::builder()
                .method(Method::POST)
                .uri(path)
                .header(hyper::header::HOST, "localhost")
                .header(hyper::header::CONTENT_TYPE, "application/json")
                .header(CONTENT_LENGTH, payload.len().to_string())
                .body(Full::new(payload))
                .unwrap();
            self.sender.send_request(req).await.unwrap()
        }
    }

    /// A raw chunked `POST /containers/create` head, kept on one line on
    /// purpose: a Rust string continuation leaves the next line's indentation
    /// inside the literal, HTTP reads that as an obs-fold of the previous
    /// header, and hyper answers 400. Cost me a debugging round.
    const CHUNKED_CREATE_HEAD: &[u8] = b"POST /containers/create HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";

    struct Harness {
        daemon: FakeDaemon,
        proxy: DockerProxy,
        _dir: tempfile::TempDir,
    }

    /// A filtering-but-rootless policy: it denies privilege and every host
    /// bind, which is all the labeling tests need (they send neither).
    fn test_policy() -> Policy {
        Policy::new(Vec::new(), Vec::new())
    }

    impl Harness {
        async fn start() -> Self {
            Self::start_with(Labels::for_agent("agent1", "rt1", 7, Some(3))).await
        }

        async fn start_with(labels: Labels) -> Self {
            Self::start_with_policy(labels, test_policy()).await
        }

        async fn start_with_policy(labels: Labels, policy: Policy) -> Self {
            let daemon = FakeDaemon::start().await;
            let dir = tempfile::tempdir().unwrap();
            let proxy = DockerProxy::start(
                daemon.socket().to_path_buf(),
                dir.path().join("agent.sock"),
                labels,
                policy,
                7,
            )
            .await
            .unwrap();
            Self {
                daemon,
                proxy,
                _dir: dir,
            }
        }

        async fn client(&self) -> Client {
            Client::connect(self.proxy.socket_path()).await
        }
    }

    fn labels_of(v: &Value) -> Map<String, Value> {
        v.get("Labels")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn container_create_gets_the_agent_labels() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        client
            .post_json("/containers/create", serde_json::json!({"Image": "alpine"}))
            .await;

        let seen = h.daemon.requests_to("/containers/create").await;
        let body = seen[0].json();
        assert_eq!(body["Image"], "alpine");
        let labels = labels_of(&body);
        assert_eq!(labels[LABEL_AGENT_ID], "agent1");
        assert_eq!(labels[LABEL_RUNTIME_ID], "rt1");
        assert_eq!(labels[LABEL_INCARNATION], "7");
        assert_eq!(labels[LABEL_GENERATION], "3");
        // Content-Length must describe the rewritten body, not the original.
        assert_eq!(
            seen[0].header("content-length").unwrap(),
            seen[0].body.len().to_string()
        );
    }

    #[tokio::test]
    async fn versioned_paths_are_matched_too() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        client
            .post_json(
                "/v1.51/containers/create?name=pg",
                serde_json::json!({"Image": "postgres"}),
            )
            .await;
        let seen = h.daemon.requests_to("/v1.51/containers/create").await;
        assert_eq!(labels_of(&seen[0].json())[LABEL_AGENT_ID], "agent1");
        // The query survives the rewrite — `docker run --name` depends on it.
        assert!(h.daemon.requests().await[0].path.ends_with("?name=pg"));
    }

    #[tokio::test]
    async fn existing_labels_are_preserved() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        client
            .post_json(
                "/containers/create",
                serde_json::json!({"Labels": {"org.testcontainers": "true"}}),
            )
            .await;
        let labels = labels_of(&h.daemon.requests_to("/containers/create").await[0].json());
        assert_eq!(labels["org.testcontainers"], "true");
        assert_eq!(labels[LABEL_AGENT_ID], "agent1");
    }

    #[tokio::test]
    async fn null_labels_are_replaced_rather_than_crashing() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        client
            .post_json(
                "/volumes/create",
                serde_json::json!({"Name": "v", "Labels": null}),
            )
            .await;
        let labels = labels_of(&h.daemon.requests_to("/volumes/create").await[0].json());
        assert_eq!(labels[LABEL_AGENT_ID], "agent1");
    }

    /// The regression a splice-only proxy would fail: testcontainers creates
    /// many containers over one keep-alive connection.
    #[tokio::test]
    async fn every_create_on_a_reused_connection_is_labeled() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        for image in ["alpine", "postgres", "redis"] {
            client
                .post_json("/containers/create", serde_json::json!({"Image": image}))
                .await;
        }
        let seen = h.daemon.requests_to("/containers/create").await;
        assert_eq!(seen.len(), 3);
        for req in seen {
            assert_eq!(labels_of(&req.json())[LABEL_AGENT_ID], "agent1");
        }
    }

    #[tokio::test]
    async fn networks_and_volumes_are_labeled() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        client
            .post_json("/networks/create", serde_json::json!({"Name": "n"}))
            .await;
        client
            .post_json("/volumes/create", serde_json::json!({"Name": "v"}))
            .await;
        assert_eq!(
            labels_of(&h.daemon.requests_to("/networks/create").await[0].json())[LABEL_AGENT_ID],
            "agent1"
        );
        assert_eq!(
            labels_of(&h.daemon.requests_to("/volumes/create").await[0].json())[LABEL_AGENT_ID],
            "agent1"
        );
    }

    #[tokio::test]
    async fn build_labels_ride_the_query_and_keep_other_params() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        client
            .post_json(
                "/v1.51/build?t=myimage&labels=%7B%22mine%22%3A%22kept%22%7D",
                serde_json::json!({}),
            )
            .await;
        let req = &h.daemon.requests().await[0];
        let query: Map<String, Value> =
            url::form_urlencoded::parse(req.path.split_once('?').unwrap().1.as_bytes())
                .map(|(k, v)| (k.into_owned(), Value::String(v.into_owned())))
                .collect();
        assert_eq!(query["t"], "myimage");
        let labels: Value = serde_json::from_str(query["labels"].as_str().unwrap()).unwrap();
        assert_eq!(labels["mine"], "kept");
        assert_eq!(labels[LABEL_AGENT_ID], "agent1");
        // The tarball body is never read or rewritten.
        assert_eq!(req.body, Bytes::from("{}"));
    }

    #[tokio::test]
    async fn unattributed_labels_carry_no_agent_id() {
        let h = Harness::start_with(Labels::unattributed("rt1")).await;
        let mut client = h.client().await;
        client
            .post_json("/containers/create", serde_json::json!({"Image": "alpine"}))
            .await;
        let labels = labels_of(&h.daemon.requests_to("/containers/create").await[0].json());
        assert_eq!(labels[LABEL_AGENT_ID], UNATTRIBUTED);
        assert_eq!(labels[LABEL_RUNTIME_ID], "rt1");
        assert!(!labels.contains_key(LABEL_INCARNATION));
    }

    /// A chunked create body declares no length, so a `Content-Length` check
    /// would wave it through and the proxy would buffer however much the client
    /// cared to send. The cap has to be enforced on the stream itself.
    #[tokio::test]
    async fn an_oversized_chunked_create_body_is_refused_not_buffered() {
        let h = Harness::start().await;
        let stream = UnixStream::connect(h.proxy.socket_path()).await.unwrap();
        let (mut read_half, mut write_half) = tokio::io::split(stream);

        // Write and read concurrently: the proxy answers as soon as the limit
        // trips, while the client is still sending. A test that wrote
        // everything first would race the connection teardown.
        let writer = tokio::spawn(async move {
            write_half.write_all(CHUNKED_CREATE_HEAD).await.unwrap();
            // 2 MiB in 64 KiB chunks, twice the cap.
            let chunk = vec![b'x'; 64 * 1024];
            let mut sent = 0usize;
            while sent < 2 * 1024 * 1024 {
                let header = format!("{:x}\r\n", chunk.len());
                if write_half.write_all(header.as_bytes()).await.is_err()
                    || write_half.write_all(&chunk).await.is_err()
                    || write_half.write_all(b"\r\n").await.is_err()
                {
                    // The proxy hung up once the limit tripped. That is a pass.
                    return sent;
                }
                sent += chunk.len();
            }
            let _ = write_half.write_all(b"0\r\n\r\n").await;
            sent
        });

        let mut response = Vec::new();
        let mut buf = [0u8; 1024];
        loop {
            match read_half.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    response.extend_from_slice(&buf[..n]);
                    if response.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = writer.await;

        let head = String::from_utf8_lossy(&response);
        assert!(head.starts_with("HTTP/1.1 413"), "{head}");
        // And nothing reached the daemon: an unlabeled create is worse than none.
        assert!(h.daemon.requests_to("/containers/create").await.is_empty());
    }

    #[tokio::test]
    async fn a_create_body_under_the_cap_still_goes_through() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let big = "y".repeat(512 * 1024);
        client
            .post_json(
                "/containers/create",
                serde_json::json!({"Image": "alpine", "Cmd": [big]}),
            )
            .await;
        let seen = h.daemon.requests_to("/containers/create").await;
        assert_eq!(seen.len(), 1);
        assert_eq!(labels_of(&seen[0].json())[LABEL_AGENT_ID], "agent1");
    }

    #[tokio::test]
    async fn non_create_requests_pass_through_untouched() {
        let h = Harness::start().await;
        h.daemon
            .respond("/containers/json", serde_json::json!([{"Id": "abc"}]))
            .await;
        let mut client = h.client().await;
        let res = client.get("/containers/json?all=true").await;
        assert_eq!(res.status(), StatusCode::OK);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            serde_json::json!([{"Id": "abc"}])
        );
        let seen = &h.daemon.requests().await[0];
        assert_eq!(seen.method, "GET");
        assert_eq!(seen.path, "/containers/json?all=true");
        assert!(seen.body.is_empty());
    }

    /// `docker logs --follow` is useless if the proxy waits for the body to
    /// end, so assert the first chunk arrives before the second is sent.
    #[tokio::test]
    async fn streamed_responses_arrive_chunk_by_chunk() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        tokio::time::timeout(Duration::from_secs(60), async {
            let res = client.get("/_stream").await;
            let mut body = res.into_body();
            let first = body.frame().await.unwrap().unwrap();
            assert_eq!(first.into_data().unwrap(), Bytes::from("chunk0\n"));
            h.daemon.release_stream();
            let second = body.frame().await.unwrap().unwrap();
            assert_eq!(second.into_data().unwrap(), Bytes::from("chunk1\n"));
            assert!(body.frame().await.is_none());
        })
        .await
        .expect("streaming proxy must deliver chunk0 while chunk1 is held");
    }

    /// `docker run -it` and `docker exec` hijack the connection after a 101.
    #[tokio::test]
    async fn upgraded_connections_are_spliced_both_ways() {
        let h = Harness::start().await;
        let mut stream = UnixStream::connect(h.proxy.socket_path()).await.unwrap();
        stream
            .write_all(
                b"POST /_upgrade HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
            )
            .await
            .unwrap();

        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            let n = stream.read(&mut byte).await.unwrap();
            assert_ne!(n, 0, "connection closed before the 101");
            head.push(byte[0]);
        }
        let head = String::from_utf8(head).unwrap();
        assert!(head.starts_with("HTTP/1.1 101"), "{head}");

        stream.write_all(b"ping over the hijack").await.unwrap();
        let mut echoed = vec![0u8; 20];
        stream.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"ping over the hijack");
    }

    #[tokio::test]
    async fn a_dead_daemon_answers_502_in_dockers_error_shape() {
        let dir = tempfile::tempdir().unwrap();
        let proxy = DockerProxy::start(
            dir.path().join("absent-daemon.sock"),
            dir.path().join("agent.sock"),
            Labels::for_agent("agent1", "rt1", 1, None),
            test_policy(),
            1,
        )
        .await
        .unwrap();
        let mut client = Client::connect(proxy.socket_path()).await;
        let res = client.get("/containers/json").await;
        assert_eq!(res.status(), StatusCode::BAD_GATEWAY);
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert!(json["message"]
            .as_str()
            .unwrap()
            .contains("unc docker proxy"));
    }

    /// The kata deployment binds the fallback at `/var/run/docker.sock`, which
    /// is a symlink into a directory the unprivileged runtime owns. Binding
    /// *through* a symlink has to work for that to hold up.
    #[tokio::test]
    async fn binds_behind_a_symlink_and_serves_through_it() {
        let daemon = FakeDaemon::start().await;
        let dir = tempfile::tempdir().unwrap();
        let real_dir = dir.path().join("real");
        std::fs::create_dir(&real_dir).unwrap();
        let link = dir.path().join("docker.sock");
        std::os::unix::fs::symlink(real_dir.join("docker.sock"), &link).unwrap();

        let proxy = DockerProxy::start(
            daemon.socket().to_path_buf(),
            real_dir.join("docker.sock"),
            Labels::unattributed("rt1"),
            test_policy(),
            1,
        )
        .await
        .unwrap();

        // Connect via the symlink, the way a client that only knows the default
        // path would.
        let mut client = Client::connect(&link).await;
        let res = client.get("/_ping").await;
        assert_eq!(res.status(), StatusCode::OK);
        proxy.shutdown().await;
    }

    #[tokio::test]
    async fn shutdown_removes_the_socket_file() {
        let h = Harness::start().await;
        let path = h.proxy.socket_path().to_path_buf();
        assert!(path.exists());
        h.proxy.shutdown().await;
        assert!(!path.exists());
        assert!(UnixStream::connect(&path).await.is_err());
    }

    #[tokio::test]
    async fn a_stale_socket_file_does_not_block_bind() {
        let daemon = FakeDaemon::start().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.sock");
        std::fs::write(&path, b"stale").unwrap();
        let proxy = DockerProxy::start(
            daemon.socket().to_path_buf(),
            path.clone(),
            Labels::unattributed("rt1"),
            test_policy(),
            1,
        )
        .await
        .unwrap();
        assert_eq!(proxy.docker_host(), format!("unix://{}", path.display()));
    }

    fn inode(path: &Path) -> u64 {
        std::os::unix::fs::MetadataExt::ino(&std::fs::symlink_metadata(path).unwrap())
    }

    /// A second runtime in the same pod resolves the same fallback path. It
    /// must leave the first runtime's socket and listener in place.
    #[tokio::test]
    async fn start_unless_live_keeps_a_live_listener() {
        let daemon = FakeDaemon::start().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("docker.sock");
        let first = DockerProxy::start(
            daemon.socket().to_path_buf(),
            path.clone(),
            Labels::unattributed("rt1"),
            test_policy(),
            0,
        )
        .await
        .unwrap();
        let before = inode(&path);

        let second = DockerProxy::start_unless_live(
            daemon.socket().to_path_buf(),
            path.clone(),
            Labels::unattributed("rt2"),
            test_policy(),
            0,
        )
        .await
        .unwrap();
        assert!(second.is_none());
        assert_eq!(inode(&path), before);

        let mut client = Client::connect(&path).await;
        assert_eq!(client.get("/_ping").await.status(), StatusCode::OK);
        first.shutdown().await;
    }

    /// A busy listener with a full backlog is still live. The probe must say so
    /// promptly rather than block in `connect(2)`.
    #[tokio::test]
    async fn start_unless_live_keeps_a_listener_with_a_full_backlog() {
        let daemon = FakeDaemon::start().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("docker.sock");
        let socket = tokio::net::UnixSocket::new_stream().unwrap();
        socket.bind(&path).unwrap();
        let _listener = socket.listen(1).unwrap();
        let before = inode(&path);

        // Never accepted: connect until the kernel refuses with EAGAIN.
        let mut pending = Vec::new();
        let mut full = false;
        for _ in 0..64 {
            match UnixStream::connect(&path).await {
                Ok(s) => pending.push(s),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    full = true;
                    break;
                }
                Err(e) => panic!("unexpected connect error: {e}"),
            }
        }
        assert!(full, "backlog never filled");
        assert!(connect_upstream(&path).await.is_err());

        let second = tokio::time::timeout(
            Duration::from_secs(5),
            DockerProxy::start_unless_live(
                daemon.socket().to_path_buf(),
                path.clone(),
                Labels::unattributed("rt2"),
                test_policy(),
                0,
            ),
        )
        .await
        .expect("probe blocked on a full backlog")
        .unwrap();
        assert!(second.is_none());
        assert_eq!(inode(&path), before);
    }

    /// A socket file whose process died (SIGKILL, or a runtime that exited
    /// without unlinking) is replaced.
    #[tokio::test]
    async fn start_unless_live_replaces_a_dead_socket_file() {
        let daemon = FakeDaemon::start().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("docker.sock");
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
        assert!(path.exists());

        let proxy = DockerProxy::start_unless_live(
            daemon.socket().to_path_buf(),
            path.clone(),
            Labels::unattributed("rt1"),
            test_policy(),
            0,
        )
        .await
        .unwrap()
        .expect("dead socket should be replaced");

        let mut client = Client::connect(&path).await;
        assert_eq!(client.get("/_ping").await.status(), StatusCode::OK);
        proxy.shutdown().await;
    }

    /// testcontainers clients do send chunked create bodies. The rewrite path
    /// has to handle one, not just `Content-Length` requests.
    #[tokio::test]
    async fn a_chunked_create_body_is_buffered_labeled_and_forwarded() {
        let h = Harness::start().await;
        let mut stream = UnixStream::connect(h.proxy.socket_path()).await.unwrap();
        stream.write_all(CHUNKED_CREATE_HEAD).await.unwrap();
        let payload = br#"{"Image":"alpine"}"#;
        stream
            .write_all(format!("{:x}\r\n", payload.len()).as_bytes())
            .await
            .unwrap();
        stream.write_all(payload).await.unwrap();
        stream.write_all(b"\r\n0\r\n\r\n").await.unwrap();

        let mut buf = vec![0u8; 128];
        let n = stream.read(&mut buf).await.unwrap();
        assert!(
            String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 200"),
            "{}",
            String::from_utf8_lossy(&buf[..n])
        );
        let seen = h.daemon.requests_to("/containers/create").await;
        assert_eq!(labels_of(&seen[0].json())[LABEL_AGENT_ID], "agent1");
        // Rewritten to a known length, so the daemon never sees chunked framing.
        assert_eq!(
            seen[0].header("content-length").unwrap(),
            seen[0].body.len().to_string()
        );
    }

    // --- request filter --------------------------------------------------

    async fn status_of(res: Response<Incoming>) -> StatusCode {
        res.status()
    }

    #[tokio::test]
    async fn privileged_create_is_refused_and_not_forwarded() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let res = client
            .post_json(
                "/containers/create",
                serde_json::json!({"Image": "alpine", "HostConfig": {"Privileged": true}}),
            )
            .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(h.daemon.requests_to("/containers/create").await.is_empty());
    }

    #[tokio::test]
    async fn proc_bind_is_refused() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let res = client
            .post_json(
                "/containers/create",
                serde_json::json!({"Image": "alpine", "HostConfig": {"Binds": ["/proc:/hostproc"]}}),
            )
            .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(h.daemon.requests_to("/containers/create").await.is_empty());
    }

    #[tokio::test]
    async fn host_namespace_and_caps_are_refused() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        for hc in [
            serde_json::json!({"PidMode": "host"}),
            serde_json::json!({"NetworkMode": "host"}),
            serde_json::json!({"CapAdd": ["SYS_ADMIN"]}),
            serde_json::json!({"Devices": [{"PathOnHost": "/dev/kvm"}]}),
            serde_json::json!({"SecurityOpt": ["seccomp=unconfined"]}),
            serde_json::json!({"RestartPolicy": {"Name": "always"}}),
        ] {
            let res = client
                .post_json("/containers/create", serde_json::json!({"HostConfig": hc}))
                .await;
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "{hc:?}");
        }
    }

    #[tokio::test]
    async fn privileged_exec_is_refused_plain_passes() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let refused = client
            .post_json(
                "/containers/abc/exec",
                serde_json::json!({"Privileged": true}),
            )
            .await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        let ok = client
            .post_json("/containers/abc/exec", serde_json::json!({"Cmd": ["sh"]}))
            .await;
        assert_eq!(ok.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn plugin_and_swarm_management_is_refused() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        for path in [
            "/plugins/pull",
            "/plugins/create",
            "/plugins/x/enable",
            "/swarm/init",
        ] {
            let res = client.post_json(path, serde_json::json!({})).await;
            assert_eq!(status_of(res).await, StatusCode::FORBIDDEN, "{path}");
        }
        // Reads still forward.
        let read = client.get("/plugins").await;
        assert_eq!(read.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn volume_bind_options_are_refused() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let res = client
            .post_json(
                "/volumes/create",
                serde_json::json!({"Name": "v", "DriverOpts": {"type": "none", "o": "bind", "device": "/proc"}}),
            )
            .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(h.daemon.requests_to("/volumes/create").await.is_empty());
    }

    #[tokio::test]
    async fn encoded_privileged_create_is_classified() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let res = client
            .post_json(
                "/containers/%63reate",
                serde_json::json!({"HostConfig": {"Privileged": true}}),
            )
            .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(h.daemon.requests().await.is_empty());
    }

    #[tokio::test]
    async fn duplicate_key_body_is_rejected_400() {
        let h = Harness::start().await;
        let mut client = h.client().await;
        let res = client
            .post_raw(
                "/containers/abc/exec",
                br#"{"Cmd":["sh"],"Privileged":true,"Privileged":null}"#,
            )
            .await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert!(h.daemon.requests().await.is_empty());
    }

    /// A per-agent proxy whose single bind root is a real worktree directory.
    async fn harness_with_worktree() -> (Harness, tempfile::TempDir, PathBuf) {
        let repos = tempfile::tempdir().unwrap();
        let worktree = repos.path().join("worktrees").join("repo").join("agent1");
        std::fs::create_dir_all(&worktree).unwrap();
        let anchor = crate::safe_remove::PinnedRoot::admit(repos.path(), false).unwrap();
        let root = policy::BindRoot::new(
            anchor,
            PathBuf::from("worktrees").join("repo").join("agent1"),
        );
        let policy = Policy::new(vec![root], Vec::new());
        let h = Harness::start_with_policy(Labels::for_agent("agent1", "rt1", 7, Some(3)), policy)
            .await;
        (h, repos, worktree)
    }

    #[tokio::test]
    async fn a_bind_under_the_worktree_is_allowed() {
        let (h, _repos, worktree) = harness_with_worktree().await;
        let data = worktree.join("data");
        std::fs::create_dir(&data).unwrap();
        let mut client = h.client().await;
        let res = client
            .post_json(
                "/containers/create",
                serde_json::json!({"Image": "alpine", "HostConfig": {"Binds": [format!("{}:/w", data.display())]}}),
            )
            .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(h.daemon.requests_to("/containers/create").await.len(), 1);
    }

    #[tokio::test]
    async fn start_reinspection_refuses_a_mount_outside_the_roots() {
        let (h, _repos, _worktree) = harness_with_worktree().await;
        // The daemon reports a bind source the policy forbids.
        h.daemon
            .respond(
                "/containers/abc/json",
                serde_json::json!({
                    "HostConfig": {"Privileged": false},
                    "Mounts": [{"Type": "bind", "Source": "/proc", "Destination": "/hostproc"}]
                }),
            )
            .await;
        let mut client = h.client().await;
        let start = client
            .post_json("/containers/abc/start", serde_json::json!({}))
            .await;
        assert_eq!(start.status(), StatusCode::FORBIDDEN);
        let restart = client
            .post_json("/containers/abc/restart", serde_json::json!({}))
            .await;
        assert_eq!(restart.status(), StatusCode::FORBIDDEN);
        // The start never reached the daemon.
        assert!(h
            .daemon
            .requests_to("/containers/abc/start")
            .await
            .is_empty());
    }

    #[tokio::test]
    async fn start_with_ordinary_volumes_is_allowed() {
        let (h, _repos, _worktree) = harness_with_worktree().await;
        h.daemon
            .respond(
                "/containers/abc/json",
                serde_json::json!({
                    "HostConfig": {"Privileged": false},
                    "Mounts": [
                        {"Type": "volume", "Name": "named", "Source": "/var/lib/docker/volumes/named/_data"},
                        {"Type": "volume", "Source": "/var/lib/docker/volumes/anon/_data"}
                    ]
                }),
            )
            .await;
        // The named volume's backing options are plain.
        h.daemon
            .respond("/volumes/named", serde_json::json!({"Driver": "local"}))
            .await;
        let mut client = h.client().await;
        let start = client
            .post_json("/containers/abc/start", serde_json::json!({}))
            .await;
        assert_eq!(start.status(), StatusCode::OK);
    }

    /// Some clients send a bodyless POST without `Content-Length`. Docker
    /// answers 400 to a container start that arrives chunked.
    #[tokio::test]
    async fn a_bodyless_post_is_not_forwarded_as_chunked() {
        let (h, _repos, _worktree) = harness_with_worktree().await;
        h.daemon
            .respond(
                "/containers/abc/json",
                serde_json::json!({"HostConfig": {"Privileged": false}, "Mounts": []}),
            )
            .await;
        let mut stream = UnixStream::connect(h.proxy.socket_path()).await.unwrap();
        stream
            .write_all(b"POST /containers/abc/start HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        assert!(
            response.starts_with(b"HTTP/1.1 200"),
            "{}",
            String::from_utf8_lossy(&response)
        );
        let requests = h.daemon.requests_to("/containers/abc/start").await;
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].header("transfer-encoding"), None);
        assert!(requests[0].body.is_empty());
    }

    #[tokio::test]
    async fn archive_read_runs_the_remount_check() {
        let (h, _repos, _worktree) = harness_with_worktree().await;
        h.daemon
            .respond(
                "/containers/abc/json",
                serde_json::json!({
                    "HostConfig": {},
                    "Mounts": [{"Type": "bind", "Source": "/proc", "Destination": "/w"}]
                }),
            )
            .await;
        let mut client = h.client().await;
        let res = client.get("/containers/abc/archive?path=/w").await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn fallback_policy_refuses_host_binds() {
        let policy = Policy::fallback(Vec::new());
        let h = Harness::start_with_policy(Labels::unattributed("rt1"), policy).await;
        let mut client = h.client().await;
        let res = client
            .post_json(
                "/containers/create",
                serde_json::json!({"HostConfig": {"Binds": ["/home:/h"]}}),
            )
            .await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }
}
