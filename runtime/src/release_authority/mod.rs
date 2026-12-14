//! Trustee-fronting authority with public journals and indexed key generations.
use crate::kbs::client::{
    AccountKeyIndex, AccountKeyIndexEntry, AccountKeySlot, KeyStatus, ACCOUNT_KEY_MAX_ORDINAL,
};
const RELEASE_AUTHORITY_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

use axum::{
    body::{to_bytes, Body},
    extract::{ConnectInfo, DefaultBodyLimit, Path, State},
    http::{header, HeaderMap, HeaderName, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use ipnet::IpNet;
use p256::ecdsa::{
    signature::{Signer, Verifier},
    Signature, SigningKey,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::Write,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::{Arc, Weak},
    time::Instant,
};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

#[derive(Clone)]
pub struct Config {
    pub upstream: String,
    pub admin_token: Zeroizing<String>,
    pub signing_key: SigningKey,
    pub state_dir: PathBuf,
    pub provision_allow_cidr: Vec<IpNet>,
    pub trusted_proxy_cidr: Vec<IpNet>,
    /// Tokens replenished per minute; burst is twenty.
    pub provision_rate: f64,
    pub max_accounts: usize,
}
#[derive(Clone)]
pub struct Authority(Arc<Inner>);
struct Inner {
    config: Config,
    client: reqwest::Client,
    locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    bucket: Mutex<Bucket>,
}
struct Bucket {
    tokens: f64,
    at: Instant,
}
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bundle {
    pub account_id: String,
    pub kid: String,
    pub public_key: String,
    pub signature: String,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Generation {
    kid: String,
    generation: u64,
    slot: AccountKeySlot,
    public_key: String,
    signature: String,
    status: KeyStatus,
}
impl Generation {
    fn bundle(&self, id: &str) -> Bundle {
        Bundle {
            account_id: id.into(),
            kid: self.kid.clone(),
            public_key: self.public_key.clone(),
            signature: self.signature.clone(),
        }
    }
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Operation {
    Provision {
        slot: AccountKeySlot,
        generation: u64,
    },
    Rotate {
        slot: AccountKeySlot,
        generation: u64,
        #[serde(rename = "expectedKid")]
        expected_kid: String,
    },
    Retire {
        kid: String,
        phase: RetirePhase,
    },
}
#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
enum RetirePhase {
    Journaled,
    IndexPublished,
    Tombstoned,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct History {
    kind: String,
    from_kid: String,
    to_kid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    bundle: Option<Bundle>,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AccountState {
    revision: u64,
    generations: Vec<Generation>,
    index_published_revision: u64,
    op: Option<Operation>,
    history: Vec<History>,
}
impl AccountState {
    fn active(&self) -> Result<&Generation> {
        self.generations
            .iter()
            .find(|g| g.status == KeyStatus::Active)
            .ok_or_else(corrupt)
    }
    fn index(&self, id: &str) -> AccountKeyIndex {
        AccountKeyIndex {
            v: 1,
            account_id: id.into(),
            revision: self.revision,
            generations: self
                .generations
                .iter()
                .map(|g| AccountKeyIndexEntry {
                    slot: g.slot,
                    kid: g.kid.clone(),
                    generation: g.generation,
                })
                .collect(),
        }
    }
}
fn corrupt() -> Failure {
    fail(StatusCode::INTERNAL_SERVER_ERROR, "state_corrupt")
}
fn next_ordinal(n: u64) -> Result<u64> {
    n.checked_add(1)
        .filter(|n| *n <= ACCOUNT_KEY_MAX_ORDINAL)
        .ok_or_else(|| fail(StatusCode::CONFLICT, "generation_exhausted"))
}
#[derive(thiserror::Error, Debug)]
#[error("{code}")]
struct Failure {
    status: StatusCode,
    code: &'static str,
}
type Result<T> = std::result::Result<T, Failure>;
fn fail(status: StatusCode, code: &'static str) -> Failure {
    Failure { status, code }
}
fn io_error(_: impl std::fmt::Display) -> Failure {
    fail(StatusCode::INTERNAL_SERVER_ERROR, "state_io")
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.status, Json(json!({"error":self.code}))).into_response()
    }
}
static ALLOCATION: Mutex<()> = Mutex::const_new(());
impl Authority {
    pub fn new(config: Config) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        if !config.provision_rate.is_finite() || config.provision_rate < 0.0 {
            return Err("invalid provision rate".into());
        }
        fs::create_dir_all(&config.state_dir)?;
        let client = reqwest::Client::builder()
            .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
            .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
            .timeout(RELEASE_AUTHORITY_HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self(Arc::new(Inner {
            config,
            client,
            locks: Mutex::new(HashMap::new()),
            bucket: Mutex::new(Bucket {
                tokens: 20.0,
                at: Instant::now(),
            }),
        })))
    }
    pub fn router(&self) -> Router {
        Router::new()
            .route("/kbs/v0/auth", post(proxy))
            .route("/kbs/v0/attest", post(proxy))
            .route("/kbs/v0/resource/{*path}", get(proxy))
            .route(
                "/unc/v0/accounts/{id}/account-key",
                get(get_bundle).post(provision),
            )
            .route("/unc/v0/accounts/{id}/account-key/rotate", post(rotate))
            .route("/unc/v0/accounts/{id}/account-key/retire", post(retire))
            .method_not_allowed_fallback(|| async { StatusCode::NOT_FOUND })
            .layer(DefaultBodyLimit::max(1024 * 1024))
            .with_state(self.clone())
    }
    async fn account_lock(&self, id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.0.locks.lock().await;
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(id).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(id.into(), Arc::downgrade(&lock));
        lock
    }
    fn path(&self, id: &str, suffix: &str) -> PathBuf {
        self.0.config.state_dir.join(format!("{id}{suffix}"))
    }
    fn verify_bundle(&self, id: &str, b: &Bundle) -> Result<()> {
        let parts: Vec<_> = b.signature.split('.').collect();
        if parts.len() != 3 || b.account_id != id {
            return Err(corrupt());
        }
        let header: serde_json::Value =
            serde_json::from_slice(&B64.decode(parts[0]).map_err(|_| corrupt())?)
                .map_err(|_| corrupt())?;
        if header != json!({"alg":"ES256","typ":"unc-account-key"}) {
            return Err(corrupt());
        }
        let payload: serde_json::Value =
            serde_json::from_slice(&B64.decode(parts[1]).map_err(|_| corrupt())?)
                .map_err(|_| corrupt())?;
        if payload != json!({"accountId":id,"kid":b.kid,"publicKey":b.public_key})
            || B64.decode(&b.public_key).map_err(|_| corrupt())?.len() != 32
        {
            return Err(corrupt());
        }
        let sig = Signature::from_slice(&B64.decode(parts[2]).map_err(|_| corrupt())?)
            .map_err(|_| corrupt())?;
        self.0
            .config
            .signing_key
            .verifying_key()
            .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
            .map_err(|_| corrupt())?;
        Ok(())
    }
    fn committed(&self, id: &str) -> Result<Option<AccountState>> {
        let bytes = match fs::read(self.path(id, ".json")) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(e)),
        };
        // A signed standalone bundle identifies generation one in the current slot.
        let state = if let Ok(bundle) = serde_json::from_slice::<Bundle>(&bytes) {
            self.verify_bundle(id, &bundle)?;
            AccountState {
                revision: 1,
                index_published_revision: 0,
                op: None,
                history: vec![],
                generations: vec![Generation {
                    kid: bundle.kid,
                    generation: 1,
                    slot: AccountKeySlot::Current,
                    public_key: bundle.public_key,
                    signature: bundle.signature,
                    status: KeyStatus::Active,
                }],
            }
        } else {
            serde_json::from_slice::<AccountState>(&bytes).map_err(|_| corrupt())?
        };
        state.index(id).validate(id).map_err(|_| corrupt())?;
        if state.index_published_revision > state.revision
            || state
                .generations
                .iter()
                .filter(|g| g.status == KeyStatus::Active)
                .count()
                != 1
            || state.active()?.generation
                != state
                    .generations
                    .iter()
                    .map(|g| g.generation)
                    .max()
                    .ok_or_else(corrupt)?
        {
            return Err(corrupt());
        }
        for g in &state.generations {
            self.verify_bundle(id, &g.bundle(id))?;
        }
        for h in &state.history {
            if let Some(b) = &h.bundle {
                self.verify_bundle(id, b)?;
            }
        }
        match &state.op {
            Some(Operation::Provision { .. }) => return Err(corrupt()),
            Some(Operation::Rotate {
                slot,
                generation,
                expected_kid,
            }) if state.generations.len() != 1
                || *slot == state.active()?.slot
                || *generation != next_ordinal(state.active()?.generation)?
                || expected_kid != &state.active()?.kid =>
            {
                return Err(corrupt())
            }
            Some(Operation::Retire { kid, .. })
                if !state
                    .generations
                    .iter()
                    .any(|g| g.kid == *kid && g.status == KeyStatus::Retiring) =>
            {
                return Err(corrupt())
            }
            _ => {}
        }
        Ok(Some(state))
    }
    fn save(&self, id: &str, suffix: &str, state: &impl Serialize) -> Result<()> {
        let target = self.path(id, suffix);
        let tmp = self.path(id, &format!("{suffix}.tmp"));
        durable_write(&tmp, &serde_json::to_vec(state).map_err(io_error)?)?;
        fs::rename(tmp, target).map_err(io_error)?;
        self.sync_dir()
    }
    fn sync_dir(&self) -> Result<()> {
        File::open(&self.0.config.state_dir)
            .and_then(|d| d.sync_all())
            .map_err(io_error)
    }
    fn clear_pending(&self, id: &str) -> Result<()> {
        match fs::remove_file(self.path(id, ".pending.json")) {
            Ok(()) => self.sync_dir(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(io_error(e)),
        }
    }
    async fn upload(&self, id: &str, tag: &str, bytes: Vec<u8>) -> Result<()> {
        let res = self
            .0
            .client
            .post(format!(
                "{}/kbs/v0/resource/{id}/account-key/{tag}",
                self.0.config.upstream.trim_end_matches('/')
            ))
            .bearer_auth(self.0.config.admin_token.as_str())
            .header(header::CONTENT_TYPE, "application/json")
            .body(bytes::Bytes::from_owner(Zeroizing::new(bytes)))
            .send()
            .await
            .map_err(|_| fail(StatusCode::BAD_GATEWAY, "upload_failed"))?;
        if !res.status().is_success() {
            return Err(fail(StatusCode::BAD_GATEWAY, "upload_failed"));
        }
        Ok(())
    }
    async fn publish(&self, id: &str, state: &mut AccountState) -> Result<()> {
        if state.index_published_revision < state.revision {
            self.upload(
                id,
                "index",
                serde_json::to_vec(&state.index(id)).map_err(io_error)?,
            )
            .await?;
            state.index_published_revision = state.revision;
            self.save(id, ".json", state)?;
        }
        Ok(())
    }
    async fn finish_retire(
        &self,
        id: &str,
        state: &mut AccountState,
        kid: &str,
        phase: RetirePhase,
    ) -> Result<()> {
        let old = state
            .generations
            .iter()
            .find(|g| g.kid == kid && g.status == KeyStatus::Retiring)
            .ok_or_else(corrupt)?
            .clone();
        let mut index = state.index(id);
        index.revision = next_ordinal(state.revision)?;
        index.generations.retain(|g| g.kid != kid);
        if matches!(phase, RetirePhase::Journaled) {
            self.upload(id, "index", serde_json::to_vec(&index).map_err(io_error)?)
                .await?;
            state.op = Some(Operation::Retire {
                kid: kid.into(),
                phase: RetirePhase::IndexPublished,
            });
            self.save(id, ".json", state)?;
        }
        if !matches!(phase, RetirePhase::Tombstoned) {
            self.upload(
                id,
                old.slot.tag(),
                serde_json::to_vec(&json!({"v":1,"accountId":id,"keys":[]})).map_err(io_error)?,
            )
            .await?;
            state.op = Some(Operation::Retire {
                kid: kid.into(),
                phase: RetirePhase::Tombstoned,
            });
            self.save(id, ".json", state)?;
        }
        state.generations.retain(|g| g.kid != kid);
        state.revision = index.revision;
        state.index_published_revision = index.revision;
        state.op = None;
        state.history.push(History {
            kind: "retire".into(),
            from_kid: kid.into(),
            to_kid: state.active()?.kid.clone(),
            bundle: None,
        });
        self.save(id, ".json", state)
    }
    async fn recover(&self, id: &str) -> Result<Option<AccountState>> {
        let Some(mut state) = self.committed(id)? else {
            if self.path(id, ".pending.json").exists() {
                // The capacity reservation survives; an unreferenced upload can be replaced.
                self.save(id, ".pending.json", &json!({"accountId":id}))?;
            }
            return Ok(None);
        };
        match state.op.clone() {
            Some(Operation::Retire { kid, phase }) => {
                self.finish_retire(id, &mut state, &kid, phase).await?
            }
            Some(Operation::Rotate { .. }) => {
                state.op = None;
                self.save(id, ".json", &state)?;
            }
            Some(Operation::Provision { .. }) => return Err(corrupt()),
            None => {}
        }
        self.publish(id, &mut state).await?;
        self.clear_pending(id)?;
        Ok(Some(state))
    }
    /// Must succeed before binding the public listener. Safe to retry after failure.
    pub async fn initialize(&self) -> std::io::Result<usize> {
        let mut ids = HashSet::new();
        for entry in fs::read_dir(&self.0.config.state_dir)? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            if let Some(id) = name
                .strip_suffix(".pending.json")
                .or_else(|| name.strip_suffix(".json"))
            {
                valid_id(id).map_err(std::io::Error::other)?;
                ids.insert(id.to_string());
            }
        }
        let mut count = 0;
        for id in ids {
            let lock = self.account_lock(&id).await;
            let _guard = lock.lock().await;
            if self
                .recover(&id)
                .await
                .map_err(std::io::Error::other)?
                .is_some()
            {
                count += 1;
            }
        }
        Ok(count)
    }
    async fn perimeter(&self, peer: IpAddr, headers: &HeaderMap) -> Result<()> {
        let cfg = &self.0.config;
        let source = resolve_source(peer, headers, &cfg.trusted_proxy_cidr)
            .ok_or_else(|| fail(StatusCode::FORBIDDEN, "provision_source_refused"))?;
        if !cfg.provision_allow_cidr.iter().any(|n| n.contains(&source)) {
            return Err(fail(StatusCode::FORBIDDEN, "provision_source_refused"));
        }
        let mut bucket = self.0.bucket.lock().await;
        let at = Instant::now();
        bucket.tokens = (bucket.tokens
            + at.duration_since(bucket.at).as_secs_f64() * cfg.provision_rate / 60.0)
            .min(20.0);
        bucket.at = at;
        if bucket.tokens < 1.0 {
            return Err(fail(StatusCode::TOO_MANY_REQUESTS, "provision_rate"));
        }
        bucket.tokens -= 1.0;
        Ok(())
    }
    async fn allocate(
        &self,
        id: &str,
        peer: IpAddr,
        headers: &HeaderMap,
        reservation: &[u8],
    ) -> Result<()> {
        let cfg = &self.0.config;
        self.perimeter(peer, headers).await?;
        let _allocation = ALLOCATION.lock().await;
        if !self.path(id, ".pending.json").exists() {
            let count = fs::read_dir(&cfg.state_dir)
                .map_err(io_error)?
                .collect::<std::io::Result<Vec<_>>>()
                .map_err(io_error)?
                .into_iter()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().into_owned();
                    n.strip_suffix(".pending.json")
                        .or_else(|| n.strip_suffix(".json"))
                        .map(str::to_owned)
                })
                .collect::<HashSet<_>>()
                .len();
            if count >= cfg.max_accounts {
                return Err(fail(StatusCode::INSUFFICIENT_STORAGE, "account_cap"));
            }
        }
        // A pending file reserves capacity before any upstream request. It contains public data only.
        let reservation: serde_json::Value =
            serde_json::from_slice(reservation).map_err(io_error)?;
        self.save(id, ".pending.json", &reservation)?;
        File::open(&cfg.state_dir)
            .and_then(|d| d.sync_all())
            .map_err(io_error)?;
        Ok(())
    }
}
fn valid_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Err(fail(StatusCode::BAD_REQUEST, "invalid_account_id"))
    } else {
        Ok(())
    }
}
/// Forwarded addresses are authoritative only from explicitly trusted TCP peers.
pub fn resolve_source(peer: IpAddr, headers: &HeaderMap, trusted: &[IpNet]) -> Option<IpAddr> {
    let is_trusted = |ip: &IpAddr| trusted.iter().any(|n| n.contains(ip));
    if !is_trusted(&peer) {
        return Some(peer);
    }
    let values = headers
        .get_all("x-forwarded-for")
        .iter()
        .map(|v| v.to_str().ok())
        .collect::<Option<Vec<_>>>()?;
    if values.is_empty() {
        return None;
    }
    let chain = values
        .iter()
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().parse::<IpAddr>().ok())
        .collect::<Option<Vec<_>>>()?;
    chain.into_iter().rev().find(|ip| !is_trusted(ip))
}
fn durable_write(path: &std::path::Path, data: &[u8]) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .map_err(io_error)?;
    f.write_all(data)
        .and_then(|_| f.sync_all())
        .map_err(io_error)
}
async fn get_bundle(State(a): State<Authority>, Path(id): Path<String>) -> Result<Json<Bundle>> {
    valid_id(&id)?;
    let lock = a.account_lock(&id).await;
    let _guard = lock.lock().await;
    let state = a
        .recover(&id)
        .await?
        .ok_or_else(|| fail(StatusCode::NOT_FOUND, "not_found"))?;
    Ok(Json(state.active()?.bundle(&id)))
}
async fn generate(
    a: &Authority,
    id: &str,
    slot: AccountKeySlot,
    generation: u64,
) -> Result<Generation> {
    let mut private = Zeroizing::new([0; 32]);
    openssl::rand::rand_bytes(&mut *private).map_err(io_error)?;
    let public = B64.encode(crate::kbs::envelope::public_key(&*private).map_err(io_error)?);
    let kid = uuid::Uuid::new_v4().to_string();
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ReleasedKey<'a> {
        kid: &'a str,
        status: &'a str,
        public_key: &'a str,
        private_key: &'a str,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Resource<'a> {
        v: u8,
        account_id: &'a str,
        keys: [ReleasedKey<'a>; 1],
    }
    let private_b64 = Zeroizing::new(B64.encode(*private));
    let resource = Zeroizing::new(
        serde_json::to_vec(&Resource {
            v: 1,
            account_id: id,
            keys: [ReleasedKey {
                kid: &kid,
                status: "active",
                public_key: &public,
                private_key: &private_b64,
            }],
        })
        .map_err(io_error)?,
    );
    a.upload(id, slot.tag(), resource.to_vec()).await?;
    let payload = json!({"accountId":id,"kid":kid,"publicKey":public});
    let input = format!(
        "{}.{}",
        B64.encode(br#"{"alg":"ES256","typ":"unc-account-key"}"#),
        B64.encode(serde_json::to_vec(&payload).map_err(io_error)?)
    );
    let sig: Signature = a.0.config.signing_key.sign(input.as_bytes());
    Ok(Generation {
        kid,
        generation,
        slot,
        public_key: public,
        signature: format!("{input}.{}", B64.encode(sig.to_bytes())),
        status: KeyStatus::Active,
    })
}
async fn provision(
    State(a): State<Authority>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Bundle>> {
    valid_id(&id)?;
    let lock = a.account_lock(&id).await;
    let _guard = lock.lock().await;
    if let Some(state) = a.recover(&id).await? {
        return Ok(Json(state.active()?.bundle(&id)));
    }
    let op = Operation::Provision {
        slot: AccountKeySlot::Current,
        generation: 1,
    };
    a.allocate(
        &id,
        peer.ip(),
        &headers,
        &serde_json::to_vec(&json!({"accountId":id,"op":op})).map_err(io_error)?,
    )
    .await?;
    let generation = generate(&a, &id, AccountKeySlot::Current, 1).await?;
    let mut state = AccountState {
        revision: 1,
        generations: vec![generation],
        index_published_revision: 0,
        op: None,
        history: vec![],
    };
    a.save(&id, ".json", &state)?;
    a.publish(&id, &mut state).await?;
    a.clear_pending(&id)?;
    Ok(Json(state.active()?.bundle(&id)))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RotateRequest {
    expected_kid: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RotateReply {
    bundle: Bundle,
    previous_kid: String,
}
async fn rotate(
    State(a): State<Authority>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<RotateRequest>,
) -> Result<Json<RotateReply>> {
    valid_id(&id)?;
    a.perimeter(peer.ip(), &headers).await?;
    let lock = a.account_lock(&id).await;
    let _guard = lock.lock().await;
    let mut state = a
        .recover(&id)
        .await?
        .ok_or_else(|| fail(StatusCode::NOT_FOUND, "not_found"))?;
    let retiring = state
        .generations
        .iter()
        .find(|g| g.status == KeyStatus::Retiring);
    if retiring.is_some_and(|g| g.kid == request.expected_kid) {
        return Ok(Json(RotateReply {
            bundle: state.active()?.bundle(&id),
            previous_kid: request.expected_kid,
        }));
    }
    if state
        .history
        .iter()
        .any(|h| h.from_kid == request.expected_kid)
    {
        return Err(fail(StatusCode::CONFLICT, "stale_rotation"));
    }
    if state.active()?.kid != request.expected_kid {
        return Err(fail(StatusCode::CONFLICT, "kid_mismatch"));
    }
    if retiring.is_some() {
        return Err(fail(StatusCode::CONFLICT, "rotation_in_progress"));
    }
    let slot = state.active()?.slot.other();
    let generation = next_ordinal(state.active()?.generation)?;
    let revision = next_ordinal(state.revision)?;
    state.op = Some(Operation::Rotate {
        slot,
        generation,
        expected_kid: request.expected_kid.clone(),
    });
    a.save(&id, ".json", &state)?;
    let next = generate(&a, &id, slot, generation).await?;
    let bundle = next.bundle(&id);
    for g in &mut state.generations {
        g.status = KeyStatus::Retiring;
    }
    state.generations.push(next);
    state.revision = revision;
    state.op = None;
    state.history.push(History {
        kind: "rotate".into(),
        from_kid: request.expected_kid.clone(),
        to_kid: bundle.kid.clone(),
        bundle: Some(bundle.clone()),
    });
    a.save(&id, ".json", &state)?;
    a.publish(&id, &mut state).await?;
    Ok(Json(RotateReply {
        bundle,
        previous_kid: request.expected_kid,
    }))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RetireRequest {
    kid: String,
}
async fn retire(
    State(a): State<Authority>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(request): Json<RetireRequest>,
) -> Result<Json<serde_json::Value>> {
    valid_id(&id)?;
    a.perimeter(peer.ip(), &headers).await?;
    let lock = a.account_lock(&id).await;
    let _guard = lock.lock().await;
    let mut state = a
        .recover(&id)
        .await?
        .ok_or_else(|| fail(StatusCode::NOT_FOUND, "not_found"))?;
    if state
        .history
        .iter()
        .any(|h| h.kind == "retire" && h.from_kid == request.kid)
    {
        return Ok(Json(json!({"retiredKid":request.kid})));
    }
    if !state
        .generations
        .iter()
        .any(|g| g.kid == request.kid && g.status == KeyStatus::Retiring)
    {
        return Err(fail(StatusCode::CONFLICT, "not_retiring"));
    }
    next_ordinal(state.revision)?;
    state.op = Some(Operation::Retire {
        kid: request.kid.clone(),
        phase: RetirePhase::Journaled,
    });
    a.save(&id, ".json", &state)?;
    a.finish_retire(&id, &mut state, &request.kid, RetirePhase::Journaled)
        .await?;
    Ok(Json(json!({"retiredKid":request.kid})))
}
fn stripped_headers(headers: &HeaderMap) -> HeaderMap {
    let mut h = headers.clone();
    for v in headers.get_all(header::CONNECTION) {
        if let Ok(v) = v.to_str() {
            for name in v.split(',') {
                if let Ok(name) = HeaderName::from_bytes(name.trim().as_bytes()) {
                    h.remove(name);
                }
            }
        }
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "host",
        "content-length",
    ] {
        h.remove(name);
    }
    h
}
async fn proxy(State(a): State<Authority>, req: axum::extract::Request) -> Result<Response> {
    let (parts, body) = req.into_parts();
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| fail(StatusCode::PAYLOAD_TOO_LARGE, "body_limit"))?;
    let upstream =
        a.0.client
            .request(
                parts.method,
                format!("{}{}", a.0.config.upstream.trim_end_matches('/'), parts.uri),
            )
            .headers(stripped_headers(&parts.headers))
            .body(bytes)
            .send()
            .await
            .map_err(|_| fail(StatusCode::BAD_GATEWAY, "upstream_failed"))?;
    let status = upstream.status();
    let headers = stripped_headers(upstream.headers());
    let mut stream = upstream.bytes_stream();
    let mut body = Vec::new();
    use futures_util::StreamExt;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| fail(StatusCode::BAD_GATEWAY, "upstream_failed"))?;
        if body.len() + chunk.len() > 1024 * 1024 {
            return Err(fail(StatusCode::BAD_GATEWAY, "upstream_body_limit"));
        }
        body.extend(chunk);
    }
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    Ok(response)
}
