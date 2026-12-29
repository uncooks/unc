//! Shared software admission and bounded, inherited-fd bootstrap custody.
const BOOTSTRAP_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

use super::{
    client::{KeyStatus, ReleasedAccountKey},
    envelope,
    key_store::AccountKeyStore,
    SecretString,
};
use clap::Parser;
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    io::Read,
    os::fd::{FromRawFd, RawFd},
    path::Path,
    time::Duration,
};
use zeroize::Zeroizing;

pub const MAX_BOOTSTRAP_BYTES: usize = 64 * 1024;
const BOOTSTRAP_VERSION: u8 = 3;
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
#[derive(Debug, Clone)]
pub struct ConnectTarget {
    pub control_plane_url: url::Url,
    pub runtime_id: String,
    pub kbs_url: Option<url::Url>,
}
pub type ConnectParseError = String;
impl ConnectTarget {
    pub fn from_child_argv(argv: &[OsString]) -> Option<Result<Self, ConnectParseError>> {
        let mut args = argv;
        if args.first().is_some_and(|s| {
            Path::new(s)
                .file_name()
                .is_some_and(|n| n == "runtime-home")
        }) {
            args = &args[1..];
        }
        if !args
            .first()
            .is_some_and(|s| Path::new(s).file_name().is_some_and(|n| n == "runtime"))
            || args.get(1).is_none_or(|s| s != "connect")
        {
            return None;
        }
        #[derive(Parser)]
        struct Parse {
            #[command(flatten)]
            args: crate::connect_args::ConnectArgs,
        }
        Some(
            Parse::try_parse_from(
                std::iter::once(OsString::from("runtime connect")).chain(args[2..].iter().cloned()),
            )
            .map_err(|e| e.to_string())
            .and_then(|p| Self::new(&p.args.url, p.args.runtime_id, p.args.kbs_url)),
        )
    }
    pub fn new(url: &str, runtime_id: String, kbs_url: Option<url::Url>) -> Result<Self, String> {
        let control_plane_url = url::Url::parse(url).map_err(|_| "invalid control-plane URL")?;
        if !matches!(control_plane_url.scheme(), "ws" | "wss")
            || control_plane_url.host_str().is_none()
            || !control_plane_url.username().is_empty()
            || control_plane_url.password().is_some()
            || runtime_id.is_empty()
        {
            return Err("invalid connect target".into());
        }
        let target = Self {
            control_plane_url,
            runtime_id,
            kbs_url,
        };
        target.endpoint()?;
        Ok(target)
    }
    pub fn endpoint(&self) -> Result<url::Url, String> {
        let mut base = self.control_plane_url.clone();
        let scheme = if base.scheme() == "wss" {
            "https"
        } else {
            "http"
        };
        base.set_scheme(scheme).map_err(|_| "invalid broker URL")?;
        base.set_path("/api/kbs/v0/");
        base.set_query(None);
        base.set_fragment(None);
        if let Some(requested) = &self.kbs_url {
            // Software evidence is sent only to the authenticated control-plane origin.
            let mut normalized = requested.clone();
            match normalized.scheme() {
                "ws" => {
                    normalized
                        .set_scheme("http")
                        .map_err(|_| "invalid broker URL")?;
                }
                "wss" => {
                    normalized
                        .set_scheme("https")
                        .map_err(|_| "invalid broker URL")?;
                }
                _ => {}
            }
            if normalized.origin() != base.origin()
                || !normalized.username().is_empty()
                || normalized.password().is_some()
            {
                return Err("software KBS must use the control-plane origin".into());
            }
        }
        Ok(base)
    }
}
#[derive(Clone)]
pub struct RuntimeKeypair {
    pub private: Zeroizing<[u8; 32]>,
    pub public: [u8; 32],
}
impl RuntimeKeypair {
    pub fn generate() -> Self {
        let (private, public) = envelope::generate_keypair();
        Self { private, public }
    }
}
#[derive(Clone)]
pub enum AdmissionMode {
    Local { keypair: RuntimeKeypair },
    Trustee(super::trustee::TrusteeIdentity),
}
#[derive(Clone)]
pub struct Admission {
    pub mode: AdmissionMode,
    pub token: SecretString,
    pub account_id: String,
    pub account_keys: AccountKeyStore,
}
impl Admission {
    /// The broker authenticates this token; local expiry decoding is a scheduling hint only.
    pub fn expires_soon(&self) -> bool {
        self.expires_at().is_none_or(|exp| {
            exp <= crate::types::emission_time_ms() / 1000
                + if matches!(self.mode, AdmissionMode::Trustee(_)) {
                    60
                } else {
                    3600
                }
        })
    }
    pub fn expires_at(&self) -> Option<u64> {
        self.token
            .split('.')
            .nth(1)
            .and_then(|s| envelope::decode(s).ok())
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .and_then(|v| v["exp"].as_u64())
    }
}
#[derive(Debug, thiserror::Error)]
pub enum FetchError {
    #[error("key broker temporarily unavailable")]
    Retry { retry_after: Option<Duration> },
    #[error("key broker admission changed; restart admission")]
    Restart,
    #[error("key broker refused runtime credentials")]
    Unauthorized,
    #[error("key broker returned unexpected HTTP {status} for {path}")]
    UnexpectedStatus { status: u16, path: String },
    #[error("key broker admission failed")]
    Fatal,
    #[error("Trustee protocol failed")]
    Trustee,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BootstrapAccountKey {
    pub account_id: String,
    pub kid: String,
    pub status: KeyStatus,
    pub public_key: String,
    #[serde(serialize_with = "super::serialize_wire_secret")]
    pub private_key: SecretString,
}
/// Maximum UTF-8 length of a reported device-token generation.
pub const MAX_STORE_KID_BYTES: usize = 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    deny_unknown_fields,
    try_from = "RawStoreReport"
)]
pub struct StoreReport {
    pub encrypted: bool,
    pub token_kid: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawStoreReport {
    encrypted: bool,
    #[serde(deserialize_with = "required_token_kid")]
    token_kid: Option<String>,
}
fn required_token_kid<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}
impl TryFrom<RawStoreReport> for StoreReport {
    type Error = &'static str;
    fn try_from(raw: RawStoreReport) -> Result<Self, Self::Error> {
        let report = Self {
            encrypted: raw.encrypted,
            token_kid: raw.token_kid,
        };
        report.validate()?;
        Ok(report)
    }
}
impl StoreReport {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.encrypted != self.token_kid.is_some()
            || self
                .token_kid
                .as_ref()
                .is_some_and(|kid| kid.is_empty() || kid.len() > MAX_STORE_KID_BYTES)
        {
            return Err("invalid store report");
        }
        Ok(())
    }
    pub fn preflight() -> Self {
        Self {
            encrypted: true,
            token_kid: Some("\0".repeat(MAX_STORE_KID_BYTES)),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BootstrapPayload {
    pub store: StoreReport,
    pub v: u8,
    pub runtime_id: String,
    pub control_plane_url: String,
    #[serde(serialize_with = "super::serialize_wire_secret")]
    pub api_key: SecretString,
    pub admission: BootstrapAdmission,
    pub account_id: String,
    pub account_keys: Vec<BootstrapAccountKey>,
}
#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum BootstrapAdmission {
    Local {
        #[serde(
            rename = "runtimePrivateKey",
            serialize_with = "super::serialize_wire_secret"
        )]
        runtime_private_key: SecretString,
        #[serde(
            rename = "admissionToken",
            serialize_with = "super::serialize_wire_secret"
        )]
        admission_token: SecretString,
    },
    Trustee {
        #[serde(rename = "teeKeyPem", serialize_with = "super::serialize_wire_secret")]
        tee_key_pem: SecretString,
        #[serde(
            rename = "attestationToken",
            serialize_with = "super::serialize_wire_secret"
        )]
        attestation_token: SecretString,
        #[serde(rename = "initData", serialize_with = "super::serialize_wire_secret")]
        init_data: SecretString,
        #[serde(rename = "kbsUrl")]
        kbs_url: url::Url,
    },
}
impl BootstrapPayload {
    pub fn from_admission(
        target: &ConnectTarget,
        api_key: &SecretString,
        admission: &Admission,
    ) -> Self {
        Self {
            store: StoreReport::default(),
            v: BOOTSTRAP_VERSION,
            runtime_id: target.runtime_id.clone(),
            control_plane_url: target.control_plane_url.to_string(),
            api_key: api_key.clone(),
            admission: match &admission.mode {
                AdmissionMode::Local { keypair: key } => BootstrapAdmission::Local {
                    runtime_private_key: envelope::encode(&*key.private).into(),
                    admission_token: admission.token.clone(),
                },
                AdmissionMode::Trustee(identity) => BootstrapAdmission::Trustee {
                    tee_key_pem: identity.tee_key_pem.clone(),
                    attestation_token: admission.token.clone(),
                    init_data: identity.init_data.clone(),
                    kbs_url: identity.kbs_url.clone(),
                },
            },
            account_id: admission.account_id.clone(),
            account_keys: admission
                .account_keys
                .iter()
                .map(|(kid, k)| BootstrapAccountKey {
                    account_id: k.account_id.clone(),
                    kid: kid.into(),
                    status: k.status,
                    public_key: envelope::encode(&k.public),
                    private_key: envelope::encode(&*k.private).into(),
                })
                .collect(),
        }
    }
    pub fn encode(&self) -> Result<Zeroizing<Vec<u8>>, String> {
        let bytes =
            Zeroizing::new(serde_json::to_vec(self).map_err(|_| "invalid bootstrap payload")?);
        if bytes.len() > MAX_BOOTSTRAP_BYTES {
            return Err("bootstrap payload too large".into());
        }
        Ok(bytes)
    }
    pub fn decode(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_BOOTSTRAP_BYTES {
            return Err("bootstrap payload too large".into());
        }
        let payload: Self =
            serde_json::from_slice(bytes).map_err(|_| "invalid bootstrap payload")?;
        payload.validate()?;
        Ok(payload)
    }
    fn validate(&self) -> Result<AccountKeyStore, String> {
        self.store.validate()?;
        if self.v != BOOTSTRAP_VERSION || self.api_key.is_empty() {
            return Err("invalid bootstrap payload".into());
        }
        match &self.admission {
            BootstrapAdmission::Local {
                runtime_private_key,
                admission_token,
            } => {
                envelope::key_bytes(runtime_private_key)?;
                if admission_token.is_empty() {
                    return Err("empty admission token".into());
                }
            }
            BootstrapAdmission::Trustee {
                tee_key_pem,
                attestation_token,
                init_data,
                kbs_url,
            } => {
                let identity = super::trustee::TrusteeIdentity {
                    tee_key_pem: tee_key_pem.clone(),
                    init_data: init_data.clone(),
                    kbs_url: kbs_url.clone(),
                };
                identity.public_key().map_err(|_| "invalid Trustee key")?;
                let claims =
                    super::trustee::init_claims(init_data).map_err(|_| "invalid init data")?;
                if attestation_token.is_empty()
                    || claims["unc.kbs_url"] != kbs_url.as_str().trim_end_matches('/')
                    || claims["unc.runtime_id"] != self.runtime_id
                    || self.account_id != claims["unc.account"]
                {
                    return Err("invalid Trustee bootstrap".into());
                }
            }
        }
        let mut store = AccountKeyStore::default();
        for key in &self.account_keys {
            let private = envelope::key_bytes(&key.private_key)?;
            if envelope::public_key(&*private)? != *envelope::key_bytes(&key.public_key)? {
                return Err("bootstrap key pair mismatch".into());
            }
            store.insert_released(key.account_id.clone(), key.kid.clone(), key.status, private)?;
        }
        store.validate_admission(&self.account_id)?;
        Ok(store)
    }
    pub fn into_admission(
        self,
        target: &ConnectTarget,
    ) -> Result<(SecretString, Admission), String> {
        let account_keys = self.validate()?;
        if self.runtime_id != target.runtime_id
            || self.control_plane_url != target.control_plane_url.as_str()
        {
            return Err("bootstrap target mismatch".into());
        }
        let (mode, token) = match self.admission {
            BootstrapAdmission::Local {
                runtime_private_key,
                admission_token,
            } => {
                let private = envelope::key_bytes(&runtime_private_key)?;
                let public = envelope::public_key(&*private)?;
                (
                    AdmissionMode::Local {
                        keypair: RuntimeKeypair { private, public },
                    },
                    admission_token,
                )
            }
            BootstrapAdmission::Trustee {
                tee_key_pem,
                attestation_token,
                init_data,
                kbs_url,
            } => (
                AdmissionMode::Trustee(super::trustee::TrusteeIdentity {
                    tee_key_pem,
                    init_data,
                    kbs_url,
                }),
                attestation_token,
            ),
        };
        Ok((
            self.api_key,
            Admission {
                mode,
                token,
                account_id: self.account_id,
                account_keys,
            },
        ))
    }
}
/// Reject ambiguous credential sources after consuming and closing the descriptor.
pub fn read_bootstrap_fd_with_env(
    fd: RawFd,
    environment_key_present: bool,
) -> Result<BootstrapPayload, String> {
    let payload = read_bootstrap_fd(fd)?;
    if environment_key_present {
        return Err("bootstrap fd cannot be combined with environment API key".into());
    }
    Ok(payload)
}
/// Takes ownership of the inherited descriptor, checks seals, reads bounded data and closes it.
pub fn read_bootstrap_fd(fd: RawFd) -> Result<BootstrapPayload, String> {
    if fd < 3 {
        return Err("invalid bootstrap fd".into());
    }
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    #[cfg(target_os = "linux")]
    {
        let seals = unsafe { libc::fcntl(fd, libc::F_GET_SEALS) };
        let required =
            libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
        if seals < 0 || seals & required != required {
            return Err("bootstrap fd must be sealed".into());
        }
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(MAX_BOOTSTRAP_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read bootstrap fd")?;
    BootstrapPayload::decode(&bytes)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceResponse {
    pub account_id: String,
    pub keys: Vec<ResourceKey>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceKey {
    pub kid: String,
    pub status: KeyStatus,
    pub public_key: String,
    pub enc: String,
    pub ct: String,
}
pub fn unwrap_resource(
    private: &[u8; 32],
    resource: ResourceResponse,
    store: &mut AccountKeyStore,
) -> Result<(), String> {
    for k in resource.keys {
        super::client::insert_release(
            private,
            ReleasedAccountKey {
                account_id: resource.account_id.clone(),
                kid: k.kid,
                status: k.status,
                public_key: k.public_key,
                enc: k.enc,
                ct: k.ct,
            },
            store,
        )?;
    }
    Ok(())
}

fn network_error(_: reqwest::Error) -> FetchError {
    FetchError::Retry { retry_after: None }
}

async fn response_json<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T, FetchError> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err(FetchError::Fatal);
    }
    let mut body = Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err(FetchError::Fatal);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| FetchError::Fatal)
}

async fn response(response: reqwest::Response) -> Result<reqwest::Response, FetchError> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let retry_after = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .map(|s| Duration::from_secs(s.min(30)));
    let path = response.url().path().to_owned();
    let body = if matches!(status.as_u16(), 401 | 409) {
        response_json::<serde_json::Value>(response).await?
    } else {
        serde_json::Value::Null
    };
    match (status.as_u16(), body["error"].as_str()) {
        (401, Some("session_expired")) | (409, Some("stale_admission")) => Err(FetchError::Restart),
        (401, _) => Err(FetchError::Unauthorized),
        (429, _) | (500..=599, _) => Err(FetchError::Retry { retry_after }),
        _ => Err(FetchError::UnexpectedStatus {
            status: status.as_u16(),
            path,
        }),
    }
}
pub async fn fetch_admission(
    target: &ConnectTarget,
    api_key: &SecretString,
) -> Result<Admission, FetchError> {
    let http = reqwest::Client::builder()
        .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
        .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
        .timeout(BOOTSTRAP_HTTP_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| FetchError::Fatal)?;
    fetch_admission_with_client(target, api_key, &http).await
}

async fn fetch_admission_with_client(
    target: &ConnectTarget,
    api_key: &SecretString,
    http: &reqwest::Client,
) -> Result<Admission, FetchError> {
    let base = target.endpoint().map_err(|_| FetchError::Fatal)?;
    let auth=response(http.post(base.join("auth").map_err(|_|FetchError::Fatal)?).json(&serde_json::json!({"version":"0.1.0","tee":"unc-software","extra-params":{"runtimeId":target.runtime_id}})).send().await.map_err(network_error)?).await?;
    let cookie = auth
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|s| {
            s.split(';')
                .next()
                .filter(|s| s.starts_with("kbs-session-id="))
                .map(str::to_owned)
        })
        .ok_or(FetchError::Fatal)?;
    let auth: serde_json::Value = response_json(auth).await?;
    let nonce = auth["nonce"].as_str().ok_or(FetchError::Fatal)?;
    let keypair = RuntimeKeypair::generate();
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Attested {
        token: SecretString,
        account_id: String,
    }
    #[derive(Serialize)]
    struct EvidenceRequest<'a> {
        #[serde(rename = "tee-pubkey")]
        public_key: serde_json::Value,
        #[serde(rename = "tee-evidence")]
        evidence: Evidence<'a>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Evidence<'a> {
        runtime_id: &'a str,
        api_key: &'a str,
        nonce: &'a str,
    }
    struct SecretBody(Zeroizing<Vec<u8>>);
    impl AsRef<[u8]> for SecretBody {
        fn as_ref(&self) -> &[u8] {
            self.0.as_slice()
        }
    }
    let evidence = Zeroizing::new(serde_json::to_vec(&EvidenceRequest {
        public_key: serde_json::json!({"kty":"OKP","crv":"X25519","x":envelope::encode(&keypair.public)}),
        evidence: Evidence {runtime_id:&target.runtime_id,api_key:api_key.as_str(),nonce},
    }).map_err(|_|FetchError::Fatal)?);
    let attest = response(
        http.post(base.join("attest").map_err(|_| FetchError::Fatal)?)
            .header(reqwest::header::COOKIE, cookie)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(bytes::Bytes::from_owner(SecretBody(evidence)))
            .send()
            .await
            .map_err(network_error)?,
    )
    .await?;
    let attested: Attested = response_json(attest).await?;
    if attested.account_id.is_empty() || attested.token.is_empty() {
        return Err(FetchError::Fatal);
    }
    let mut endpoint = base;
    endpoint
        .path_segments_mut()
        .map_err(|_| FetchError::Fatal)?
        .pop_if_empty()
        .extend(["resource", &attested.account_id, "account-key", "current"]);
    let resource = response(
        http.get(endpoint)
            .bearer_auth(attested.token.as_str())
            .send()
            .await
            .map_err(network_error)?,
    )
    .await?;
    let resource: ResourceResponse = response_json(resource).await?;
    let account_keys = import_account_resource(&keypair.private, &attested.account_id, resource)
        .map_err(|_| FetchError::Fatal)?;
    Ok(Admission {
        mode: AdmissionMode::Local { keypair },
        token: attested.token,
        account_id: attested.account_id,
        account_keys,
    })
}

fn import_account_resource(
    private: &[u8; 32],
    account_id: &str,
    resource: ResourceResponse,
) -> Result<AccountKeyStore, String> {
    if resource.account_id != account_id {
        return Err("released resource account mismatch".into());
    }
    let mut keys = AccountKeyStore::default();
    unwrap_resource(private, resource, &mut keys)?;
    keys.validate_admission(account_id)?;
    Ok(keys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn target() -> ConnectTarget {
        ConnectTarget::new(
            "ws://localhost:3000/ws/runtime",
            "runtime-fixture".into(),
            None,
        )
        .unwrap()
    }
    fn admission() -> Admission {
        let mut account_keys = AccountKeyStore::default();
        account_keys
            .insert_released(
                "account".into(),
                "kid".into(),
                KeyStatus::Active,
                Zeroizing::new([42; 32]),
            )
            .unwrap();
        Admission {
            mode: AdmissionMode::Local {
                keypair: RuntimeKeypair::generate(),
            },
            token: "e30.eyJleHAiOjQwMDAwMDAwMDB9.sig".into(),
            account_id: "account".into(),
            account_keys,
        }
    }
    #[test]
    fn store_report_handoff_is_required_and_validated() {
        let mut payload = BootstrapPayload::from_admission(&target(), &"key".into(), &admission());
        payload.store = StoreReport {
            encrypted: true,
            token_kid: Some("old".into()),
        };
        let bytes = payload.encode().unwrap();
        assert_eq!(
            BootstrapPayload::decode(&bytes).unwrap().store,
            payload.store
        );
        let mut value = serde_json::to_value(&payload).unwrap();
        value.as_object_mut().unwrap().remove("store");
        assert!(BootstrapPayload::decode(&serde_json::to_vec(&value).unwrap()).is_err());
        for value in [
            serde_json::json!({"encrypted":true,"tokenKid":null}),
            serde_json::json!({"encrypted":false,"tokenKid":"old"}),
            serde_json::json!({"encrypted":true,"tokenKid":"x".repeat(MAX_STORE_KID_BYTES+1)}),
        ] {
            assert!(serde_json::from_value::<StoreReport>(value).is_err());
        }
    }
    #[test]
    fn child_argv_distinguishes_non_runtime_invalid_and_valid_connect() {
        let parse = |args: &[&str]| {
            ConnectTarget::from_child_argv(&args.iter().map(OsString::from).collect::<Vec<_>>())
        };
        assert!(parse(&["bash", "-c", "true"]).is_none());
        assert!(parse(&["runtime"]).is_none());
        assert!(parse(&["unc", "connect"]).is_none());
        assert!(parse(&["runtime", "connect", "--url", "bad"])
            .unwrap()
            .is_err());
        assert!(parse(&["runtime", "connect", "--api-key", "secret"])
            .unwrap()
            .is_err());
        assert!(parse(&[
            "/usr/local/bin/runtime-home",
            "/usr/local/bin/runtime",
            "connect",
            "--url",
            "ws://localhost/ws/runtime",
            "--runtime-id",
            "id",
            "--repos-dir",
            "/repos"
        ])
        .unwrap()
        .is_ok());
    }
    #[test]
    fn payload_round_trip_validates_binding_and_key_metadata() {
        let target = target();
        let admitted = admission();
        let payload = BootstrapPayload::from_admission(&target, &"key".into(), &admitted);
        let bytes = payload.encode().unwrap();
        let wire: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(wire.get("ownerType").is_none());
        assert_eq!(wire["v"], 3);
        assert_eq!(wire["accountId"], "account");
        assert!(wire["admission"].get("ownerType").is_none());
        let (api_key, opened) = BootstrapPayload::decode(&bytes)
            .unwrap()
            .into_admission(&target)
            .unwrap();
        assert_eq!(api_key.as_str(), "key");
        assert_eq!(*opened.account_keys.get("kid").unwrap().private, [42; 32]);
        assert_eq!(opened.account_id, "account");
        let AdmissionMode::Local {
            keypair: opened_key,
        } = &opened.mode
        else {
            panic!("expected local admission");
        };
        let AdmissionMode::Local {
            keypair: admitted_key,
        } = &admitted.mode
        else {
            panic!("expected local admission");
        };
        assert_eq!(opened_key.public, admitted_key.public);
        let mut wrong = target.clone();
        wrong.runtime_id = "different".into();
        assert!(BootstrapPayload::decode(&bytes)
            .unwrap()
            .into_admission(&wrong)
            .is_err());
        wrong = target.clone();
        wrong.control_plane_url.set_path("/other");
        assert!(BootstrapPayload::decode(&bytes)
            .unwrap()
            .into_admission(&wrong)
            .is_err());
        let mut bad: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        bad["accountKeys"][0]["publicKey"] = json!(envelope::encode(&[8; 32]));
        assert!(BootstrapPayload::decode(&serde_json::to_vec(&bad).unwrap()).is_err());
        assert!(BootstrapPayload::decode(&vec![0; MAX_BOOTSTRAP_BYTES + 1]).is_err());
    }
    #[test]
    fn payload_rejects_other_versions_and_legacy_fields() {
        let payload = BootstrapPayload::from_admission(&target(), &"key".into(), &admission());
        let mut wire = serde_json::to_value(&payload).unwrap();
        wire["v"] = json!(2);
        assert!(BootstrapPayload::decode(&serde_json::to_vec(&wire).unwrap()).is_err());
        wire["v"] = json!(3);
        wire["admission"]["ownerType"] = json!("account");
        assert!(BootstrapPayload::decode(&serde_json::to_vec(&wire).unwrap()).is_err());
        wire["admission"]
            .as_object_mut()
            .unwrap()
            .remove("ownerType");
        wire.as_object_mut().unwrap().remove("accountId");
        wire["accounts"] = json!(["account"]);
        assert!(BootstrapPayload::decode(&serde_json::to_vec(&wire).unwrap()).is_err());
    }

    #[test]
    fn payload_requires_one_active_key_for_its_account() {
        let payload = BootstrapPayload::from_admission(&target(), &"key".into(), &admission());
        let wire = serde_json::to_value(&payload).unwrap();
        let decode =
            |wire: &serde_json::Value| BootstrapPayload::decode(&serde_json::to_vec(wire).unwrap());
        let mut release = wire.clone();
        release["accountKeys"][0]["status"] = json!("retiring");
        assert!(decode(&release).is_err());
        let mut next = wire["accountKeys"][0].clone();
        next["kid"] = json!("next");
        release["accountKeys"].as_array_mut().unwrap().push(next);
        assert!(decode(&release).is_ok());
        release["accountKeys"][0]["status"] = json!("active");
        assert!(decode(&release).is_err());
        release["accountKeys"][0]["status"] = json!("retiring");
        release["accountKeys"][0]["accountId"] = json!("foreign");
        assert!(decode(&release).is_err());
        let mut empty = wire;
        empty["accountId"] = json!("");
        assert!(decode(&empty).is_err());
    }

    #[test]
    fn software_release_requires_matching_account_and_one_active_generation() {
        let pair = RuntimeKeypair::generate();
        let key = |kid: &str, private: &[u8; 32], status| {
            let (enc, ct) = envelope::seal(
                &pair.public,
                private,
                envelope::RELEASE_INFO,
                kid.as_bytes(),
            )
            .unwrap();
            ResourceKey {
                kid: kid.into(),
                status,
                public_key: envelope::encode(&envelope::public_key(private).unwrap()),
                enc,
                ct,
            }
        };
        let import = |account: &str, keys| {
            import_account_resource(
                &pair.private,
                "account",
                ResourceResponse {
                    account_id: account.into(),
                    keys,
                },
            )
        };
        assert!(import("account", vec![]).is_err());
        assert!(import("foreign", vec![key("old", &[42; 32], KeyStatus::Active)]).is_err());
        for status in [KeyStatus::Active, KeyStatus::Retiring] {
            assert!(import(
                "account",
                vec![key("old", &[42; 32], status), key("new", &[43; 32], status)],
            )
            .is_err());
        }
        let keys = import(
            "account",
            vec![
                key("old", &[42; 32], KeyStatus::Retiring),
                key("new", &[43; 32], KeyStatus::Active),
            ],
        )
        .unwrap();
        assert_eq!(keys.iter().count(), 2);
        assert_eq!(keys.sealing_context("old").unwrap().active_kid, "new");
    }
    #[test]
    fn token_expiry_is_only_a_refresh_hint() {
        let mut admission = admission();
        assert!(!admission.expires_soon());
        admission.token = "invalid-token".into();
        assert!(admission.expires_soon());
        admission.token = "e30.eyJleHAiOjF9.sig".into();
        assert!(admission.expires_soon());
    }
    #[test]
    fn endpoint_keeps_software_evidence_on_control_plane_origin() {
        let target = target();
        assert_eq!(
            target.endpoint().unwrap().as_str(),
            "http://localhost:3000/api/kbs/v0/"
        );
        assert!(ConnectTarget::new(
            target.control_plane_url.as_str(),
            "id".into(),
            Some(url::Url::parse("https://attacker.example").unwrap())
        )
        .is_err());
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn sealed_descriptor_is_bounded_consumed_and_closed() {
        use std::{
            io::{Seek, Write},
            os::{
                fd::{AsRawFd, IntoRawFd},
                unix::fs::MetadataExt,
            },
        };
        let payload = BootstrapPayload::from_admission(&target(), &"key".into(), &admission());
        let fd = unsafe {
            libc::memfd_create(
                c"bootstrap-test".as_ptr(),
                libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
            )
        };
        assert!(fd >= 0);
        let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
        file.write_all(&payload.encode().unwrap()).unwrap();
        file.rewind().unwrap();
        let required =
            libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
        assert_eq!(
            unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, required) },
            0
        );
        let metadata = file.metadata().unwrap();
        let identity = (metadata.dev(), metadata.ino());
        let conflicting_fd = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
        assert!(conflicting_fd >= 3);
        assert!(read_bootstrap_fd_with_env(conflicting_fd, true).is_err());
        file.rewind().unwrap();
        let fd = file.into_raw_fd();
        let read = read_bootstrap_fd(fd).unwrap();
        assert_eq!(read.runtime_id, "runtime-fixture");
        // Parallel tests may reuse the number, but must not retain this memfd.
        assert!(std::fs::metadata(format!("/proc/self/fd/{fd}"))
            .map(|metadata| (metadata.dev(), metadata.ino()) != identity)
            .unwrap_or(true));
        let file = tempfile::tempfile().unwrap();
        let fd = file.into_raw_fd();
        assert!(read_bootstrap_fd(fd).is_err());
    }
    #[tokio::test]
    async fn client_carries_cookie_and_opens_resource_keys() {
        use axum::{
            extract::State,
            http::{header, HeaderMap},
            routing::{get, post},
            Json, Router,
        };
        let public = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let state = public.clone();
        let router=Router::new().route("/api/kbs/v0/auth",post(||async { ([(header::SET_COOKIE,"kbs-session-id=fixture; HttpOnly")],Json(json!({"nonce":"nonce","extra-params":""}))) }))
        .route("/api/kbs/v0/attest",post(|State(public):State<std::sync::Arc<std::sync::Mutex<Vec<u8>>>>,headers:HeaderMap,Json(body):Json<serde_json::Value>|async move {
            assert_eq!(headers[header::COOKIE],"kbs-session-id=fixture");
            assert_eq!(body["tee-evidence"]["apiKey"],"api-key");
            *public.lock().unwrap()=envelope::decode(body["tee-pubkey"]["x"].as_str().unwrap()).unwrap();
            Json(json!({"token":"token","accountId":"account"}))
        }))
        .route("/api/kbs/v0/resource/account/account-key/current",get(|State(public):State<std::sync::Arc<std::sync::Mutex<Vec<u8>>>>,headers:HeaderMap|async move {
            assert_eq!(headers[header::AUTHORIZATION],"Bearer token");
            let (enc,ct)=envelope::seal(&public.lock().unwrap(),&[42;32],envelope::RELEASE_INFO,b"kid").unwrap();
            Json(json!({"accountId":"account","keys":[{"kid":"kid","status":"active","publicKey":envelope::encode(&envelope::public_key(&[42;32]).unwrap()),"enc":enc,"ct":ct}]}))
        })).with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = ConnectTarget::new(
            &format!("ws://{}/ws/runtime", listener.local_addr().unwrap()),
            "runtime".into(),
            None,
        )
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let admission = fetch_admission(&target, &"api-key".into()).await.unwrap();
        assert!(matches!(admission.mode, AdmissionMode::Local { .. }));
        assert_eq!(admission.account_id, "account");
        assert_eq!(
            *admission.account_keys.get("kid").unwrap().private,
            [42; 32]
        );
        server.abort();
    }
    #[tokio::test]
    async fn client_classifies_restart_unauthorized_busy_and_throttled() {
        use axum::{
            http::{header, StatusCode},
            routing::post,
            Json, Router,
        };
        for (status, code, expected) in [
            (401, "session_expired", "restart"),
            (409, "stale_admission", "restart"),
            (401, "unauthorized", "unauthorized"),
            (503, "busy", "retry"),
            (429, "throttled", "retry"),
        ] {
            let router = Router::new().route(
                "/api/kbs/v0/auth",
                post(move || async move {
                    (
                        StatusCode::from_u16(status).unwrap(),
                        [(header::RETRY_AFTER, "7")],
                        Json(json!({"error":code})),
                    )
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let target = ConnectTarget::new(
                &format!("ws://{}/ws/runtime", listener.local_addr().unwrap()),
                "id".into(),
                None,
            )
            .unwrap();
            let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let error = fetch_admission(&target, &"key".into()).await.err().unwrap();
            match (error, expected) {
                (FetchError::Restart, "restart") | (FetchError::Unauthorized, "unauthorized") => {}
                (FetchError::Retry { retry_after }, "retry") => {
                    assert_eq!(retry_after, Some(Duration::from_secs(7)))
                }
                _ => panic!("wrong error class"),
            }
            server.abort();
        }
    }
    #[tokio::test]
    async fn unexpected_http_status_reports_only_status_and_endpoint_path() {
        use axum::{http::StatusCode, routing::post, Router};
        let router = Router::new().route(
            "/api/kbs/v0/auth",
            post(|| async { (StatusCode::UPGRADE_REQUIRED, "secret response body") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = ConnectTarget::new(
            &format!("ws://{}/ws/runtime", listener.local_addr().unwrap()),
            "id".into(),
            None,
        )
        .unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let error = fetch_admission(&target, &"secret-api-key".into())
            .await
            .err()
            .unwrap();
        assert!(matches!(
            error,
            FetchError::UnexpectedStatus { status: 426, .. }
        ));
        assert_eq!(
            error.to_string(),
            "key broker returned unexpected HTTP 426 for /api/kbs/v0/auth"
        );
        server.abort();
    }

    #[derive(Clone, Copy, Debug)]
    enum BodyFault {
        Truncated,
        Stalled,
        Malformed,
        InvalidSchema,
        OversizedLength,
        OversizedStream,
    }

    async fn body_fault_server(
        stage: usize,
        fault: BodyFault,
    ) -> (ConnectTarget, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = ConnectTarget::new(
            &format!("ws://{}/ws/runtime", listener.local_addr().unwrap()),
            "runtime".into(),
            None,
        )
        .unwrap();
        let task = tokio::spawn(async move {
            let paths = ["auth", "attest", "resource/account/account-key/current"];
            let script = (0..=stage)
                .map(|step| (step, step == stage))
                .chain((0..3).map(|step| (step, false)));
            let mut public = Vec::new();
            let mut stalled = tokio::task::JoinSet::new();
            for (step, fail) in script {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let end = loop {
                    if let Some(end) = request.windows(4).position(|s| s == b"\r\n\r\n") {
                        break end + 4;
                    }
                    assert!(stream.read_buf(&mut request).await.unwrap() > 0);
                    assert!(request.len() < MAX_BOOTSTRAP_BYTES);
                };
                let headers = std::str::from_utf8(&request[..end]).unwrap();
                assert_eq!(
                    headers.split_whitespace().nth(1).unwrap(),
                    format!("/api/kbs/v0/{}", paths[step])
                );
                let length = headers
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .map(|(_, length)| length.trim().parse::<usize>().unwrap())
                    .unwrap_or_default();
                while request.len() < end + length {
                    assert!(stream.read_buf(&mut request).await.unwrap() > 0);
                }
                let body = match step {
                    0 => json!({"nonce":"fixture-nonce"}),
                    1 => {
                        let posted: serde_json::Value =
                            serde_json::from_slice(&request[end..end + length]).unwrap();
                        public =
                            envelope::decode(posted["tee-pubkey"]["x"].as_str().unwrap()).unwrap();
                        assert_eq!(posted["tee-evidence"]["nonce"], "fixture-nonce");
                        json!({"token":"fixture-token","accountId":"account"})
                    }
                    _ => {
                        let (enc, ct) =
                            envelope::seal(&public, &[42; 32], envelope::RELEASE_INFO, b"kid")
                                .unwrap();
                        json!({"accountId":"account","keys":[{"kid":"kid","status":"active","publicKey":envelope::encode(&envelope::public_key(&[42;32]).unwrap()),"enc":enc,"ct":ct}]})
                    }
                };
                let (body, length) = if fail {
                    match fault {
                        BodyFault::Truncated | BodyFault::Stalled => (vec![b'{'], Some(100)),
                        BodyFault::Malformed => (vec![b'{'], Some(1)),
                        BodyFault::InvalidSchema => (b"{}".to_vec(), Some(2)),
                        BodyFault::OversizedLength => (Vec::new(), Some(MAX_RESPONSE_BYTES + 1)),
                        BodyFault::OversizedStream => (vec![b' '; MAX_RESPONSE_BYTES + 1], None),
                    }
                } else {
                    let body = serde_json::to_vec(&body).unwrap();
                    let length = body.len();
                    (body, Some(length))
                };
                let length = length
                    .map(|length| format!("Content-Length: {length}\r\n"))
                    .unwrap_or_default();
                stream.write_all(format!("HTTP/1.1 200 OK\r\n{length}Set-Cookie: kbs-session-id=fixture\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
                // An oversized response may be rejected before the peer reads all bytes.
                let _ = stream.write_all(&body).await;
                if fail && matches!(fault, BodyFault::Truncated) {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                if fail && matches!(fault, BodyFault::Stalled) {
                    stalled.spawn(async move {
                        std::future::pending::<()>().await;
                        drop(stream);
                    });
                }
            }
        });
        (target, task)
    }

    #[tokio::test]
    async fn interrupted_response_bodies_retry_from_auth_and_then_complete_admission() {
        for stage in 0..3 {
            for fault in [BodyFault::Truncated, BodyFault::Stalled] {
                let (target, server) = body_fault_server(stage, fault).await;
                let http = reqwest::Client::builder()
                    .timeout(Duration::from_millis(250))
                    .build()
                    .unwrap();
                let first = fetch_admission_with_client(&target, &"api-key".into(), &http).await;
                assert!(
                    matches!(first, Err(FetchError::Retry { retry_after: None })),
                    "stage {stage}, fault {fault:?} must retry"
                );
                let admission = fetch_admission(&target, &"api-key".into()).await.unwrap();
                assert_eq!(
                    *admission.account_keys.get("kid").unwrap().private,
                    [42; 32]
                );
                server.await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn malformed_and_oversized_response_bodies_are_fatal() {
        for stage in 0..3 {
            for fault in [
                BodyFault::Malformed,
                BodyFault::InvalidSchema,
                BodyFault::OversizedLength,
                BodyFault::OversizedStream,
            ] {
                let (target, server) = body_fault_server(stage, fault).await;
                let first = fetch_admission(&target, &"api-key".into()).await;
                assert!(
                    matches!(first, Err(FetchError::Fatal)),
                    "stage {stage}, fault {fault:?} must be fatal"
                );
                let admission = fetch_admission(&target, &"api-key".into()).await.unwrap();
                assert_eq!(
                    *admission.account_keys.get("kid").unwrap().private,
                    [42; 32]
                );
                server.await.unwrap();
            }
        }
    }
}
