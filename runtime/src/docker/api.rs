//! Minimal Docker Engine API client over a unix socket.
//!
//! Only what cleanup needs: a `_ping` probe, label-filtered listing and removal
//! of containers/networks/volumes, and the prune endpoints. Everything here is
//! best-effort — a failure is logged by the caller and never propagated into an
//! agent's lifecycle. Reclaiming disk is not worth breaking a spawn over.
//!
//! Written directly on `hyper` rather than through `reqwest` because the
//! sibling [`proxy`](super::proxy) module needs raw `hyper` anyway, and reqwest
//! has no unix-socket transport.

use std::path::Path;
use std::time::Duration;

use bytes::Bytes;
use chrono::{DateTime, TimeDelta, Utc};
use http_body_util::{BodyExt, Full};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio::net::UnixStream;

/// Timeout for an ordinary API call (list, delete, ping).
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// Timeout for a prune. `POST /images/prune` on a fat data-root genuinely takes
/// minutes; cutting it short would leave the reclaim half-done every time.
const PRUNE_TIMEOUT: Duration = Duration::from_secs(300);

/// Docker's own marker for a volume it minted itself, rather than one a client
/// named. Set by the daemon on every implicit `VOLUME` mount; the only handle
/// there is on such a volume, since none of our labels can reach one.
const ANONYMOUS_VOLUME_LABEL: &str = "com.docker.volume.anonymous";

#[derive(Debug, thiserror::Error)]
pub enum DockerApiError {
    #[error("connect {path}: {source}")]
    Connect {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("http: {0}")]
    Http(String),
    #[error("timed out after {0:?}")]
    Timeout(Duration),
    #[error("daemon returned {status}: {body}")]
    Status { status: StatusCode, body: String },
    #[error("malformed response: {0}")]
    Malformed(String),
}

type Result<T> = std::result::Result<T, DockerApiError>;

/// What one reap actually removed. Logged, and asserted on in tests.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Reaped {
    pub containers: usize,
    pub networks: usize,
    pub volumes: usize,
}

impl Reaped {
    pub fn is_empty(&self) -> bool {
        self.containers == 0 && self.networks == 0 && self.volumes == 0
    }
}

/// `GET /_ping`. The gate on the whole feature: no answer, no docker.
pub async fn ping(socket: &Path) -> Result<()> {
    request(socket, Method::GET, "/_ping", CALL_TIMEOUT).await?;
    Ok(())
}

/// Delete every container, network and named volume carrying all of `labels`.
///
/// Order matters: containers first, because a network or volume still attached
/// to a running container cannot be removed. Containers go with `force=true`
/// (kill it if it is running — the whole point) and `v=true`, which is what
/// takes the *anonymous* volumes that images like postgres declare with
/// `VOLUME` and that no label of ours can ever reach.
pub async fn reap_labeled(socket: &Path, labels: &[String]) -> Reaped {
    let filters = label_filters(labels);
    let mut out = Reaped::default();

    for id in list_container_ids(socket, &filters).await {
        let path = format!("/containers/{id}?force=true&v=true");
        match request(socket, Method::DELETE, &path, CALL_TIMEOUT).await {
            Ok(_) => out.containers += 1,
            Err(e) => tracing::warn!(container = %id, "docker: container removal failed: {e}"),
        }
    }
    for id in list_network_ids(socket, &filters).await {
        let path = format!("/networks/{id}");
        match request(socket, Method::DELETE, &path, CALL_TIMEOUT).await {
            Ok(_) => out.networks += 1,
            Err(e) => tracing::warn!(network = %id, "docker: network removal failed: {e}"),
        }
    }
    for name in list_volume_names(socket, &filters).await {
        let path = format!("/volumes/{name}?force=true");
        match request(socket, Method::DELETE, &path, CALL_TIMEOUT).await {
            Ok(_) => out.volumes += 1,
            Err(e) => tracing::warn!(volume = %name, "docker: volume removal failed: {e}"),
        }
    }
    out
}

/// Delete the dangling *anonymous* volumes older than `min_age`.
///
/// [`reap_labeled`] cannot see these. The proxy labels `POST /volumes/create`,
/// which covers every volume a client names, but the daemon mints an anonymous
/// one itself during container create and copies no labels onto it. The only
/// label it ever carries is [`ANONYMOUS_VOLUME_LABEL`]. `v=true` on the
/// container delete takes the ones still attached at agent exit; this takes the
/// ones whose container the agent removed itself.
///
/// It runs without [`prune_unused`]'s idle gate. A dangling anonymous volume is
/// already garbage: the daemon creates it attached to the container that owns
/// it, so it only becomes dangling once that container is gone, and nothing
/// re-attaches one. `min_age` is margin for a daemon that lists a volume before
/// the create owning it finishes.
///
/// A volume with no labels at all stays. That is a *named* volume somebody
/// created deliberately.
pub async fn reap_orphan_anonymous_volumes(socket: &Path, min_age: Duration) -> usize {
    let filters = encode_filters(&serde_json::json!({"dangling": ["true"]}));
    let now = Utc::now();
    let mut removed = 0;

    for volume in list_volumes(socket, &filters).await {
        let Some(name) = volume.get("Name").and_then(Value::as_str) else {
            continue;
        };
        if !is_anonymous(&volume) || !old_enough(&volume, min_age, now) {
            continue;
        }
        let path = format!("/volumes/{name}");
        match request(socket, Method::DELETE, &path, CALL_TIMEOUT).await {
            Ok(_) => removed += 1,
            // 409 = something claimed it between the listing and now. Expected.
            Err(DockerApiError::Status { status, .. }) if status == StatusCode::CONFLICT => {}
            Err(e) => tracing::warn!(volume = %name, "docker: orphan volume removal failed: {e}"),
        }
    }
    removed
}

fn is_anonymous(volume: &Value) -> bool {
    volume
        .get("Labels")
        .and_then(Value::as_object)
        .is_some_and(|labels| labels.contains_key(ANONYMOUS_VOLUME_LABEL))
}

/// A missing `CreatedAt` and an unparseable one both answer "no". The sweep
/// deletes on evidence of age, and neither shape is any.
fn old_enough(volume: &Value, min_age: Duration, now: DateTime<Utc>) -> bool {
    let Some(created) = volume.get("CreatedAt").and_then(Value::as_str) else {
        return false;
    };
    let Ok(created) = DateTime::parse_from_rfc3339(created) else {
        tracing::debug!(%created, "docker: unparseable volume timestamp, keeping the volume");
        return false;
    };
    now.signed_duration_since(created.with_timezone(&Utc))
        >= TimeDelta::seconds(min_age.as_secs() as i64)
}

/// One step of a prune, and whether the caller should keep going.
///
/// A prune used to be five bulk `POST /*/prune` calls. That was wrong under
/// concurrency: `/images/prune` runs for minutes on a full data-root, and an
/// agent spawning during it could pull an image that the still-running prune
/// then deleted out from under its `docker run`. Bulk calls cannot be stopped
/// once issued.
///
/// So a prune is now a list followed by individual deletes, and the caller gets
/// to say "stop" between each one. The window where a newly spawned agent can
/// lose an image shrinks from the length of the whole prune to the length of a
/// single delete.
pub enum Step {
    Continue,
    Stop,
}

/// Delete everything on the daemon that nothing is using: stopped containers,
/// dangling networks and volumes, every unused image, and the build cache.
///
/// Only ever called for a daemon this runtime owns — see
/// [`DockerContext::owned`](super::DockerContext::owned) — and only while no
/// agent is live. `keep_going` is consulted before every single delete and the
/// prune abandons the rest the moment it returns [`Step::Stop`], which is how a
/// spawn that lands mid-prune stops it.
///
/// Deletes are unforced on purpose: docker answers 409 for an image or volume
/// something still uses, and skipping those is exactly the behaviour we want.
pub async fn prune_unused<F, Fut>(socket: &Path, keep_going: F) -> u64
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Step>,
{
    let mut reclaimed = 0u64;

    // Stopped containers first: they hold references to images and volumes that
    // the later passes want to remove. `created` counts as stopped here, and is
    // safe only because no agent is live — a live one creates then starts.
    let stopped = list_container_ids(
        socket,
        &encode_filters(&serde_json::json!({"status": ["exited", "created", "dead"]})),
    )
    .await;
    for id in stopped {
        if matches!(keep_going().await, Step::Stop) {
            return reclaimed;
        }
        let _ = request(
            socket,
            Method::DELETE,
            &format!("/containers/{id}?v=true"),
            CALL_TIMEOUT,
        )
        .await;
    }

    for name in list_volume_names(
        socket,
        &encode_filters(&serde_json::json!({"dangling": ["true"]})),
    )
    .await
    {
        if matches!(keep_going().await, Step::Stop) {
            return reclaimed;
        }
        let _ = request(
            socket,
            Method::DELETE,
            &format!("/volumes/{name}"),
            CALL_TIMEOUT,
        )
        .await;
    }

    for id in list_network_ids(
        socket,
        &encode_filters(&serde_json::json!({"dangling": ["true"]})),
    )
    .await
    {
        if matches!(keep_going().await, Step::Stop) {
            return reclaimed;
        }
        let _ = request(
            socket,
            Method::DELETE,
            &format!("/networks/{id}"),
            CALL_TIMEOUT,
        )
        .await;
    }

    // Images last, and one at a time. This is the pass that used to be able to
    // ruin a concurrent agent's day.
    for id in list_image_ids(socket).await {
        if matches!(keep_going().await, Step::Stop) {
            return reclaimed;
        }
        match request(
            socket,
            Method::DELETE,
            &format!("/images/{id}"),
            PRUNE_TIMEOUT,
        )
        .await
        {
            Ok(body) => reclaimed += deleted_bytes(&body),
            // 409 = still in use. Expected, not a problem.
            Err(DockerApiError::Status { status, .. }) if status == StatusCode::CONFLICT => {}
            Err(e) => tracing::debug!(image = %id, "docker: image removal skipped: {e}"),
        }
    }

    // Build cache is one bulk call and stays one: deleting it costs a slower
    // rebuild later, never a broken run.
    if matches!(keep_going().await, Step::Continue) {
        match request(socket, Method::POST, "/build/prune?all=true", PRUNE_TIMEOUT).await {
            Ok(body) => reclaimed += space_reclaimed(&body),
            Err(e) => tracing::warn!("docker: build cache prune failed: {e}"),
        }
    }

    reclaimed
}

/// `DELETE /images/{id}` answers a list of `{"Deleted"|"Untagged": …}` records
/// with no sizes, so bytes are counted from the daemon's own accounting where
/// it gives one and skipped otherwise.
fn deleted_bytes(body: &Bytes) -> u64 {
    serde_json::from_slice::<Vec<Value>>(body)
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.get("Size").and_then(Value::as_u64))
        .sum()
}

fn space_reclaimed(body: &Bytes) -> u64 {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("SpaceReclaimed").and_then(Value::as_u64))
        .unwrap_or(0)
}

/// Every top-level image on the daemon. The delete pass sorts out which of them
/// are actually removable; docker refuses (409) for anything in use.
async fn list_image_ids(socket: &Path) -> Vec<String> {
    json_array(socket, "/images/json", "images")
        .await
        .iter()
        .filter_map(|v| v.get("Id").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// Percent-encoded value for a `filters=` query parameter.
fn encode_filters(filter: &Value) -> String {
    url::form_urlencoded::byte_serialize(filter.to_string().as_bytes()).collect()
}

async fn list_container_ids(socket: &Path, filters: &str) -> Vec<String> {
    let path = format!("/containers/json?all=true&filters={filters}");
    json_array(socket, &path, "containers")
        .await
        .iter()
        .filter_map(|v| v.get("Id").and_then(Value::as_str).map(str::to_string))
        .collect()
}

pub(crate) async fn checked_container_ids(socket: &Path, labels: &[String]) -> Result<Vec<String>> {
    let path = format!(
        "/containers/json?all=true&filters={}",
        label_filters(labels)
    );
    let body = request(socket, Method::GET, &path, CALL_TIMEOUT).await?;
    #[derive(serde::Deserialize)]
    struct Container {
        #[serde(rename = "Id")]
        id: String,
    }
    serde_json::from_slice::<Vec<Container>>(&body)
        .map_err(|error| DockerApiError::Malformed(error.to_string()))?
        .into_iter()
        .map(|container| {
            if container.id.is_empty() || !container.id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(DockerApiError::Malformed("invalid container id".into()));
            }
            Ok(container.id)
        })
        .collect()
}

pub(crate) async fn remove_container(socket: &Path, id: &str) -> Result<()> {
    match request(
        socket,
        Method::DELETE,
        &format!("/containers/{id}?force=true&v=true"),
        CALL_TIMEOUT,
    )
    .await
    {
        Ok(_)
        | Err(DockerApiError::Status {
            status: StatusCode::NOT_FOUND | StatusCode::CONFLICT,
            ..
        }) => Ok(()),
        Err(error) => Err(error),
    }
}

async fn list_network_ids(socket: &Path, filters: &str) -> Vec<String> {
    let path = format!("/networks?filters={filters}");
    json_array(socket, &path, "networks")
        .await
        .iter()
        .filter_map(|v| v.get("Id").and_then(Value::as_str).map(str::to_string))
        .collect()
}

/// Volumes are the odd one out: the response is an object with a `Volumes` key
/// that is `null` — not `[]` — when nothing matches.
///
/// The whole object is kept rather than just the name, because the orphan sweep
/// decides on `Labels` and `CreatedAt`, and the listing already carries both.
async fn list_volumes(socket: &Path, filters: &str) -> Vec<Value> {
    let path = format!("/volumes?filters={filters}");
    let body = match request(socket, Method::GET, &path, CALL_TIMEOUT).await {
        Ok(b) => b,
        Err(e) => {
            tracing::warn!("docker: listing volumes failed: {e}");
            return vec![];
        }
    };
    serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| v.get("Volumes").cloned())
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
}

async fn list_volume_names(socket: &Path, filters: &str) -> Vec<String> {
    list_volumes(socket, filters)
        .await
        .iter()
        .filter_map(|v| v.get("Name").and_then(Value::as_str).map(str::to_string))
        .collect()
}

async fn json_array(socket: &Path, path: &str, what: &str) -> Vec<Value> {
    match request(socket, Method::GET, path, CALL_TIMEOUT).await {
        Ok(body) => serde_json::from_slice::<Vec<Value>>(&body).unwrap_or_else(|e| {
            tracing::warn!("docker: listing {what} returned unparseable JSON: {e}");
            vec![]
        }),
        Err(e) => {
            tracing::warn!("docker: listing {what} failed: {e}");
            vec![]
        }
    }
}

/// Percent-encoded `filters={"label":["k=v",…]}` query value.
fn label_filters(labels: &[String]) -> String {
    encode_filters(&serde_json::json!({ "label": labels }))
}

/// One request/response round trip on a fresh connection.
///
/// A connection per call is deliberate: these are a handful of calls at two
/// moments in the process lifetime, and pooling would buy nothing but a pool to
/// reason about.
async fn request(
    socket: &Path,
    method: Method,
    path_and_query: &str,
    timeout: Duration,
) -> Result<Bytes> {
    request_with_body(socket, method, path_and_query, None, timeout).await
}

/// [`request`] with an optional `(body, content type)`.
pub(crate) async fn request_with_body(
    socket: &Path,
    method: Method,
    path_and_query: &str,
    body: Option<(Bytes, &'static str)>,
    timeout: Duration,
) -> Result<Bytes> {
    let fut = async {
        let stream =
            UnixStream::connect(socket)
                .await
                .map_err(|source| DockerApiError::Connect {
                    path: socket.display().to_string(),
                    source,
                })?;
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .map_err(|e| DockerApiError::Http(e.to_string()))?;
        // The connection task drives the IO; it ends when the response is done.
        let driver = tokio::spawn(async move {
            let _ = conn.await;
        });

        let mut builder = Request::builder()
            .method(method)
            .uri(path_and_query)
            // A Go net/http server rejects an HTTP/1.1 request with no Host.
            // The value is ignored by the daemon; the CLI sends the same thing.
            .header(hyper::header::HOST, "localhost");
        let payload = match body {
            Some((bytes, content_type)) => {
                builder = builder.header(hyper::header::CONTENT_TYPE, content_type);
                bytes
            }
            None => Bytes::new(),
        };
        let req = builder
            .body(Full::new(payload))
            .map_err(|e| DockerApiError::Http(e.to_string()))?;

        let res = sender
            .send_request(req)
            .await
            .map_err(|e| DockerApiError::Http(e.to_string()))?;
        let status = res.status();
        let body = res
            .into_body()
            .collect()
            .await
            .map_err(|e| DockerApiError::Http(e.to_string()))?
            .to_bytes();
        driver.abort();

        if !status.is_success() {
            // 404 on a delete means somebody else already removed it, which is
            // a success for our purposes; the caller decides.
            return Err(DockerApiError::Status {
                status,
                body: String::from_utf8_lossy(&body).chars().take(200).collect(),
            });
        }
        Ok(body)
    };

    match tokio::time::timeout(timeout, fut).await {
        Ok(r) => r,
        Err(_) => Err(DockerApiError::Timeout(timeout)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::docker::fake::FakeDaemon;

    #[test]
    fn label_filters_encodes_a_docker_filter_object() {
        let encoded = label_filters(&["unc.agent-id=a1".to_string()]);
        let decoded: String = url::form_urlencoded::parse(encoded.as_bytes())
            .map(|(k, v)| format!("{k}{v}"))
            .collect();
        assert_eq!(decoded, r#"{"label":["unc.agent-id=a1"]}"#);
    }

    #[tokio::test]
    async fn ping_succeeds_against_a_live_daemon() {
        let daemon = FakeDaemon::start().await;
        ping(daemon.socket()).await.unwrap();
        assert_eq!(daemon.requests().await[0].path, "/_ping");
    }

    #[tokio::test]
    async fn ping_fails_when_nothing_is_listening() {
        let dir = tempfile::tempdir().unwrap();
        let err = ping(&dir.path().join("absent.sock")).await.unwrap_err();
        assert!(matches!(err, DockerApiError::Connect { .. }), "{err:?}");
    }

    #[tokio::test]
    async fn reap_removes_containers_then_networks_then_volumes() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/containers/json", serde_json::json!([{"Id": "c1"}]))
            .await;
        daemon
            .respond("/networks", serde_json::json!([{"Id": "n1"}]))
            .await;
        daemon
            .respond("/volumes", serde_json::json!({"Volumes": [{"Name": "v1"}]}))
            .await;

        let reaped = reap_labeled(daemon.socket(), &["unc.agent-id=a1".to_string()]).await;
        assert_eq!(
            reaped,
            Reaped {
                containers: 1,
                networks: 1,
                volumes: 1
            }
        );

        let deletes: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE")
            .map(|r| r.path)
            .collect();
        assert_eq!(
            deletes,
            vec![
                "/containers/c1?force=true&v=true",
                "/networks/n1",
                "/volumes/v1?force=true",
            ]
        );
    }

    /// The label filter has to reach the daemon, or a reap would delete
    /// everything on the host.
    #[tokio::test]
    async fn reap_filters_by_the_labels_it_was_given() {
        let daemon = FakeDaemon::start().await;
        reap_labeled(
            daemon.socket(),
            &[
                "unc.agent-id=a1".to_string(),
                "unc.incarnation=7".to_string(),
            ],
        )
        .await;
        let list = daemon.requests().await.into_iter().next().unwrap();
        let query = list.path.split_once("filters=").unwrap().1;
        let decoded: String = url::form_urlencoded::parse(query.as_bytes())
            .map(|(k, v)| format!("{k}{v}"))
            .collect();
        assert_eq!(
            decoded,
            r#"{"label":["unc.agent-id=a1","unc.incarnation=7"]}"#
        );
    }

    /// A daemon with nothing to reap must issue no DELETEs at all — including
    /// the `"Volumes": null` shape, which is what a real daemon returns for an
    /// empty volume list and which trips a naive `as_array().unwrap()`.
    #[tokio::test]
    async fn reap_of_an_empty_daemon_deletes_nothing() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/containers/json", serde_json::json!([]))
            .await;
        daemon.respond("/networks", serde_json::json!([])).await;
        daemon
            .respond("/volumes", serde_json::json!({"Volumes": null}))
            .await;
        let reaped = reap_labeled(daemon.socket(), &["unc.agent-id=a1".to_string()]).await;
        assert!(reaped.is_empty());
        assert!(daemon.requests().await.iter().all(|r| r.method != "DELETE"));
    }

    /// Volume listings the sweep must walk past: too young to be evidence, and
    /// named rather than anonymous. Only the old anonymous one is garbage.
    #[tokio::test]
    async fn the_orphan_sweep_takes_only_aged_anonymous_volumes() {
        let daemon = FakeDaemon::start().await;
        let anonymous = serde_json::json!({ ANONYMOUS_VOLUME_LABEL: "" });
        daemon
            .respond(
                "/volumes",
                serde_json::json!({"Volumes": [
                    {"Name": "old-anon", "CreatedAt": "2020-01-01T00:00:00Z", "Labels": anonymous},
                    {"Name": "young-anon", "CreatedAt": Utc::now().to_rfc3339(), "Labels": anonymous},
                    {"Name": "old-named", "CreatedAt": "2020-01-01T00:00:00Z", "Labels": null},
                    {"Name": "old-labeled", "CreatedAt": "2020-01-01T00:00:00Z",
                     "Labels": {"unc.agent-id": "a1"}},
                ]}),
            )
            .await;

        let removed =
            reap_orphan_anonymous_volumes(daemon.socket(), Duration::from_secs(300)).await;
        assert_eq!(removed, 1);

        let deletes: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE")
            .map(|r| r.path)
            .collect();
        assert_eq!(deletes, vec!["/volumes/old-anon"]);
    }

    /// The listing has to ask for dangling volumes, or the sweep would delete
    /// the volume a running container is using.
    #[tokio::test]
    async fn the_orphan_sweep_lists_only_dangling_volumes() {
        let daemon = FakeDaemon::start().await;
        reap_orphan_anonymous_volumes(daemon.socket(), Duration::from_secs(300)).await;
        let list = daemon.requests().await.into_iter().next().unwrap();
        let decoded: String =
            url::form_urlencoded::parse(list.path.split_once("filters=").unwrap().1.as_bytes())
                .map(|(k, v)| format!("{k}{v}"))
                .collect();
        assert_eq!(decoded, r#"{"dangling":["true"]}"#);
    }

    /// A volume claimed between the listing and the delete answers 409. That is
    /// the race the age margin exists for, and it must not abort the sweep.
    #[tokio::test]
    async fn a_conflicting_orphan_volume_is_skipped_not_fatal() {
        let daemon = FakeDaemon::start().await;
        let anonymous = serde_json::json!({ ANONYMOUS_VOLUME_LABEL: "" });
        daemon
            .respond(
                "/volumes",
                serde_json::json!({"Volumes": [
                    {"Name": "busy", "CreatedAt": "2020-01-01T00:00:00Z", "Labels": anonymous},
                    {"Name": "free", "CreatedAt": "2020-01-01T00:00:00Z", "Labels": anonymous},
                ]}),
            )
            .await;
        daemon.respond_status("/volumes/busy", 409).await;

        let removed =
            reap_orphan_anonymous_volumes(daemon.socket(), Duration::from_secs(300)).await;
        assert_eq!(removed, 1, "the 409 must not be counted, nor stop the pass");
        let deletes: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE")
            .map(|r| r.path)
            .collect();
        assert_eq!(deletes, vec!["/volumes/busy", "/volumes/free"]);
    }

    /// Age is decided on evidence: no timestamp and an unreadable one both mean
    /// "keep it", never "it must be old".
    #[test]
    fn an_unusable_timestamp_is_never_old_enough() {
        let now = Utc::now();
        let age = Duration::from_secs(300);
        fn at(created: &str) -> Value {
            serde_json::json!({ "CreatedAt": created })
        }

        assert!(old_enough(&at("2020-01-01T00:00:00Z"), age, now));
        assert!(!old_enough(&at(&now.to_rfc3339()), age, now));
        assert!(!old_enough(&at("last tuesday"), age, now));
        assert!(!old_enough(&serde_json::json!({}), age, now));
    }

    #[test]
    fn only_dockers_own_marker_makes_a_volume_anonymous() {
        assert!(is_anonymous(
            &serde_json::json!({"Labels": {ANONYMOUS_VOLUME_LABEL: ""}})
        ));
        assert!(!is_anonymous(
            &serde_json::json!({"Labels": {"unc.agent-id": "a1"}})
        ));
        assert!(!is_anonymous(&serde_json::json!({"Labels": null})));
        assert!(!is_anonymous(&serde_json::json!({})));
    }

    #[tokio::test]
    async fn prune_deletes_unused_resources_one_at_a_time() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond("/containers/json", serde_json::json!([{"Id": "stopped1"}]))
            .await;
        daemon
            .respond(
                "/volumes",
                serde_json::json!({"Volumes": [{"Name": "vol1"}]}),
            )
            .await;
        daemon
            .respond("/networks", serde_json::json!([{"Id": "net1"}]))
            .await;
        daemon
            .respond("/images/json", serde_json::json!([{"Id": "img1"}]))
            .await;
        daemon
            .respond("/build/prune", serde_json::json!({"SpaceReclaimed": 42}))
            .await;

        let reclaimed = prune_unused(daemon.socket(), || async { Step::Continue }).await;
        assert_eq!(reclaimed, 42);

        let issued: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method != "GET")
            .map(|r| format!("{} {}", r.method, r.path))
            .collect();
        assert_eq!(
            issued,
            vec![
                // `v=true` takes the anonymous volumes with the container.
                "DELETE /containers/stopped1?v=true",
                "DELETE /volumes/vol1",
                "DELETE /networks/net1",
                // Unforced: docker answers 409 for anything still in use.
                "DELETE /images/img1",
                "POST /build/prune?all=true",
            ]
        );
    }

    /// The whole reason the prune is a list-then-delete instead of five bulk
    /// calls: a spawn mid-prune has to be able to stop it before it deletes an
    /// image the new agent just pulled.
    #[tokio::test]
    async fn prune_stops_as_soon_as_the_gate_says_so() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond(
                "/containers/json",
                serde_json::json!([{"Id": "c1"}, {"Id": "c2"}, {"Id": "c3"}]),
            )
            .await;
        daemon
            .respond("/images/json", serde_json::json!([{"Id": "img1"}]))
            .await;

        // Allow one delete, then refuse.
        let allowed = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(1));
        let gate = || {
            let allowed = allowed.clone();
            async move {
                if allowed.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                    Step::Continue
                } else {
                    Step::Stop
                }
            }
        };
        prune_unused(daemon.socket(), gate).await;

        let deletes: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE")
            .map(|r| r.path)
            .collect();
        assert_eq!(deletes, vec!["/containers/c1?v=true"]);
        assert!(
            !daemon
                .requests()
                .await
                .iter()
                .any(|r| r.path.contains("/images/") || r.path.contains("/build/prune")),
            "images and build cache must not be touched after the gate closed"
        );
    }

    /// A daemon that refuses an image deletion (409, still in use) is normal and
    /// must not stop the rest of the pass.
    #[tokio::test]
    async fn a_conflicting_image_is_skipped_not_fatal() {
        let daemon = FakeDaemon::start().await;
        daemon
            .respond(
                "/images/json",
                serde_json::json!([{"Id": "busy"}, {"Id": "free"}]),
            )
            .await;
        daemon.respond_status("/images/busy", 409).await;

        prune_unused(daemon.socket(), || async { Step::Continue }).await;
        let deletes: Vec<String> = daemon
            .requests()
            .await
            .into_iter()
            .filter(|r| r.method == "DELETE" && r.path.starts_with("/images/"))
            .map(|r| r.path)
            .collect();
        assert_eq!(deletes, vec!["/images/busy", "/images/free"]);
    }
}
