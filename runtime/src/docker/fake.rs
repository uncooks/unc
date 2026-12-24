//! A fake Docker daemon on a unix socket, for tests.
//!
//! Records every request it receives and answers from a table of canned JSON
//! responses, so both the [`api`](super::api) client and the
//! [`proxy`](super::proxy) can be exercised without a real daemon (CI has
//! none). Two synthetic paths cover the proxy's harder behaviours:
//!
//! * `/_stream` — a chunked response delivered in pieces, with a gate between
//!   them, so a test can prove the proxy forwards chunks as they arrive instead
//!   of buffering the whole body (`docker logs --follow` depends on this).
//! * `/_upgrade` — answers `101 Switching Protocols` and then echoes bytes back
//!   over the upgraded connection, which is how `docker run -it` and
//!   `docker exec` actually work.

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::net::UnixListener;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

/// One request as the daemon saw it.
#[derive(Debug, Clone)]
pub struct RecordedRequest {
    pub method: String,
    /// Path *and* query, exactly as it arrived.
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Bytes,
}

impl RecordedRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    /// Body parsed as JSON. Panics on malformed input — a test asserting on a
    /// body it did not send is a broken test, not a runtime condition.
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("recorded body is not JSON")
    }
}

type Shared<T> = Arc<Mutex<T>>;

pub struct FakeDaemon {
    _dir: tempfile::TempDir,
    socket: PathBuf,
    requests: Shared<Vec<RecordedRequest>>,
    responses: Shared<HashMap<String, VecDeque<Value>>>,
    statuses: Shared<HashMap<String, u16>>,
    accept: JoinHandle<()>,
    stream_release: tokio::sync::watch::Sender<bool>,
}

impl Drop for FakeDaemon {
    fn drop(&mut self) {
        self.stream_release.send_replace(true);
        self.accept.abort();
    }
}

impl FakeDaemon {
    pub async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("docker.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let requests: Shared<Vec<RecordedRequest>> = Arc::new(Mutex::new(vec![]));
        let responses: Shared<HashMap<String, VecDeque<Value>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let statuses: Shared<HashMap<String, u16>> = Arc::new(Mutex::new(HashMap::new()));

        let (stream_release, stream_gate) = tokio::sync::watch::channel(false);
        let accept = {
            let requests = requests.clone();
            let responses = responses.clone();
            let statuses = statuses.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        return;
                    };
                    let requests = requests.clone();
                    let responses = responses.clone();
                    let statuses = statuses.clone();
                    let stream_gate = stream_gate.clone();
                    tokio::spawn(async move {
                        let service = hyper::service::service_fn(move |req| {
                            handle(
                                req,
                                requests.clone(),
                                responses.clone(),
                                statuses.clone(),
                                stream_gate.clone(),
                            )
                        });
                        let _ = hyper::server::conn::http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), service)
                            .with_upgrades()
                            .await;
                    });
                }
            })
        };

        Self {
            _dir: dir,
            socket,
            requests,
            responses,
            statuses,
            accept,
            stream_release,
        }
    }

    pub fn release_stream(&self) {
        self.stream_release.send_replace(true);
    }

    pub fn socket(&self) -> &Path {
        &self.socket
    }

    /// Canned JSON for every request whose path (query stripped) starts with
    /// `path_prefix`. Anything unmatched gets `{}` with a 200.
    pub async fn respond(&self, path_prefix: &str, body: Value) {
        self.responses
            .lock()
            .await
            .insert(path_prefix.to_string(), VecDeque::from([body]));
    }

    pub async fn respond_in_order(&self, path_prefix: &str, responses: impl Into<VecDeque<Value>>) {
        self.responses
            .lock()
            .await
            .insert(path_prefix.into(), responses.into());
    }

    /// Answer requests to `path_prefix` with this status instead of 200. Used
    /// for the 409 a real daemon returns for an image that is still in use.
    pub async fn respond_status(&self, path_prefix: &str, status: u16) {
        self.statuses
            .lock()
            .await
            .insert(path_prefix.to_string(), status);
    }

    pub async fn requests(&self) -> Vec<RecordedRequest> {
        self.requests.lock().await.clone()
    }

    /// Requests whose path (query stripped) equals `path`.
    pub async fn requests_to(&self, path: &str) -> Vec<RecordedRequest> {
        self.requests()
            .await
            .into_iter()
            .filter(|r| r.path.split('?').next() == Some(path))
            .collect()
    }
}

async fn handle(
    mut req: Request<Incoming>,
    requests: Shared<Vec<RecordedRequest>>,
    responses: Shared<HashMap<String, VecDeque<Value>>>,
    statuses: Shared<HashMap<String, u16>>,
    stream_gate: tokio::sync::watch::Receiver<bool>,
) -> Result<Response<BoxBody<Bytes, Infallible>>, Infallible> {
    // Claim the upgrade before the body is consumed — `hyper::upgrade::on`
    // needs the request, and collecting it below moves the body out.
    let on_upgrade = hyper::upgrade::on(&mut req);

    let method = req.method().to_string();
    let path = req
        .uri()
        .path_and_query()
        .map(|p| p.to_string())
        .unwrap_or_default();
    let headers: Vec<(String, String)> = req
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or_default().to_string()))
        .collect();
    let bare = path.split('?').next().unwrap_or_default().to_string();

    if bare == "/_upgrade" {
        requests.lock().await.push(RecordedRequest {
            method,
            path,
            headers,
            body: Bytes::new(),
        });
        tokio::spawn(async move {
            if let Ok(upgraded) = on_upgrade.await {
                // Echo whatever the client sends, so the test can prove both
                // directions survived the splice.
                let (mut read, mut write) = tokio::io::split(TokioIo::new(upgraded));
                let _ = tokio::io::copy(&mut read, &mut write).await;
            }
        });
        let res = Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header(hyper::header::CONNECTION, "upgrade")
            .header(hyper::header::UPGRADE, "tcp")
            .body(empty())
            .unwrap();
        return Ok(res);
    }

    let gated_create = bare == "/containers/create" && path.ends_with("?holdForTest=1");
    let body = req
        .into_body()
        .collect()
        .await
        .map(|c| c.to_bytes())
        .unwrap_or_default();
    requests.lock().await.push(RecordedRequest {
        method,
        path,
        headers,
        body,
    });

    if bare == "/_stream" {
        // The second chunk stays held until the client receives the first.
        let stream =
            futures_util::stream::unfold((0usize, stream_gate), |(i, mut gate)| async move {
                if i >= 2 {
                    return None;
                }
                if i > 0 {
                    let _ = gate.wait_for(|released| *released).await;
                }
                let frame = Frame::data(Bytes::from(format!("chunk{i}\n")));
                Some((Ok::<_, Infallible>(frame), (i + 1, gate)))
            });
        return Ok(Response::new(BoxBody::new(StreamBody::new(stream))));
    }

    if gated_create {
        let mut gate = stream_gate;
        let _ = gate.wait_for(|released| *released).await;
    }

    let canned = {
        let mut table = responses.lock().await;
        table
            .iter_mut()
            .filter(|(prefix, _)| bare.starts_with(prefix.as_str()))
            // Longest prefix wins, so `/containers/prune` can be registered
            // alongside `/containers/json`.
            .max_by_key(|(prefix, _)| prefix.len())
            .and_then(|(_, v)| {
                if v.len() > 1 {
                    v.pop_front()
                } else {
                    v.front().cloned()
                }
            })
            .unwrap_or_else(|| serde_json::json!({}))
    };
    let status = statuses
        .lock()
        .await
        .iter()
        .filter(|(prefix, _)| bare.starts_with(prefix.as_str()))
        .max_by_key(|(prefix, _)| prefix.len())
        .map(|(_, s)| *s)
        .unwrap_or(200);
    Ok(Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header(hyper::header::CONTENT_TYPE, "application/json")
        .body(full(Bytes::from(canned.to_string())))
        .unwrap())
}

fn empty() -> BoxBody<Bytes, Infallible> {
    BoxBody::new(Full::new(Bytes::new()))
}

fn full(b: Bytes) -> BoxBody<Bytes, Infallible> {
    BoxBody::new(Full::new(b))
}
