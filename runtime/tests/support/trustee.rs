//! Protocol-real Trustee fixture: pinned launch quotes, EAR tokens and P-256 resource JWE.
#![allow(dead_code)]
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD as B64},
    Engine,
};
use openssl::{
    aes::{wrap_key, AesKey},
    bn::{BigNum, BigNumContext},
    derive::Deriver,
    ec::{EcGroup, EcKey, EcPoint},
    hash::MessageDigest,
    nid::Nid,
    pkey::{PKey, Private},
    sha::sha256,
    sign::{Signer, Verifier},
    symm::{encrypt_aead, Cipher},
};
use p256::ecdsa::{signature::Signer as _, Signature, SigningKey};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}
type UploadObserver = Box<dyn Fn(&str, &[u8]) + Send>;
#[derive(Clone)]
pub struct FakeTrustee {
    pub launch_key: PKey<Private>,
    pub anchor: SigningKey,
    pub admin_token: String,
    pub deny_attestation: Arc<AtomicBool>,
    pub token_lifetime: Arc<AtomicU64>,
    pub auth_count: Arc<AtomicUsize>,
    pub attest_count: Arc<AtomicUsize>,
    pub upload_count: Arc<AtomicUsize>,
    pub resource_count: Arc<AtomicUsize>,
    pub force_resource_reattest: Arc<AtomicBool>,
    pub fail_upload: Arc<AtomicBool>,
    pub before_upload: Arc<Mutex<Option<UploadObserver>>>,
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    pub resources: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}
#[derive(Clone)]
struct Session {
    nonce: String,
    claims: Option<Value>,
}
impl Default for FakeTrustee {
    fn default() -> Self {
        Self {
            launch_key: PKey::from_rsa(openssl::rsa::Rsa::generate(2048).unwrap()).unwrap(),
            anchor: SigningKey::from_slice(&[7; 32]).unwrap(),
            admin_token: "test-admin".into(),
            deny_attestation: Default::default(),
            token_lifetime: Arc::new(AtomicU64::new(300)),
            auth_count: Default::default(),
            attest_count: Default::default(),
            upload_count: Default::default(),
            resource_count: Default::default(),
            force_resource_reattest: Default::default(),
            fail_upload: Default::default(),
            before_upload: Default::default(),
            sessions: Default::default(),
            resources: Default::default(),
        }
    }
}
impl FakeTrustee {
    /// Seed the slot and index required by a guest's first generation fetch.
    pub fn seed_account_key(&self, account: &str, kid: &str, private: &[u8; 32]) {
        use unc_runtime::kbs::envelope;
        let slot = json!({"v":1,"accountId":account,"keys":[{
            "kid":kid,"status":"active",
            "publicKey":envelope::encode(&envelope::public_key(private).unwrap()),
            "privateKey":envelope::encode(private)
        }]});
        let index = json!({"v":1,"accountId":account,"revision":1,"generations":[{
            "slot":"current","kid":kid,"generation":1
        }]});
        let mut resources = self.resources.lock().unwrap();
        resources.insert(
            format!("{account}/account-key/current"),
            serde_json::to_vec(&slot).unwrap(),
        );
        resources.insert(
            format!("{account}/account-key/index"),
            serde_json::to_vec(&index).unwrap(),
        );
    }
    pub fn router(&self) -> Router {
        Router::new()
            .route("/kbs/v0/auth", post(auth))
            .route("/kbs/v0/attest", post(attest))
            .route("/kbs/v0/resource/{*path}", get(resource).post(upload))
            .with_state(self.clone())
    }
    pub async fn start(&self) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = self.router();
        (
            url,
            tokio::spawn(async move { axum::serve(listener, router).await.unwrap() }),
        )
    }
    pub fn anchor_jwk(&self) -> Value {
        let p = self.anchor.verifying_key().to_encoded_point(false);
        json!({"kty":"EC","crv":"P-256","x":B64.encode(p.x().unwrap()),"y":B64.encode(p.y().unwrap())})
    }
}
fn error(code: StatusCode) -> Response {
    (
        code,
        Json(json!({"type":"fixture-refusal","detail":"refused"})),
    )
        .into_response()
}
fn session_id(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|x| x.trim().strip_prefix("kbs-session-id="))
}
async fn auth(State(s): State<FakeTrustee>, Json(body): Json<Value>) -> Response {
    s.auth_count.fetch_add(1, Ordering::SeqCst);
    if body["tee"] != "tpm"
        || !body["extra-params"]["supported-hash-algorithms"]
            .as_array()
            .is_some_and(|a| a.contains(&json!("sha256")))
    {
        return error(StatusCode::UNAUTHORIZED);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let nonce = uuid::Uuid::new_v4().to_string();
    s.sessions.lock().unwrap().insert(
        id.clone(),
        Session {
            nonce: nonce.clone(),
            claims: None,
        },
    );
    (
        [(
            header::SET_COOKIE,
            format!("kbs-session-id={id}; Path=/kbs/v0; HttpOnly"),
        )],
        Json(json!({"nonce":nonce,"extra-params":{"selected-hash-algorithm":"sha256"}})),
    )
        .into_response()
}
async fn attest(
    State(s): State<FakeTrustee>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    s.attest_count.fetch_add(1, Ordering::SeqCst);
    if s.deny_attestation.load(Ordering::SeqCst) {
        return error(StatusCode::UNAUTHORIZED);
    }
    let Some(id) = session_id(&headers) else {
        return error(StatusCode::UNAUTHORIZED);
    };
    let Some(session) = s.sessions.lock().unwrap().get(id).cloned() else {
        return error(StatusCode::UNAUTHORIZED);
    };
    let result = (|| -> Result<Value, Box<dyn std::error::Error>> {
        if body["runtime-data"]["nonce"] != session.nonce {
            return Err("nonce".into());
        }
        // All keys are ASCII; serde_json's sorted map is JCS for this protocol shape.
        let report = sha256(&serde_json::to_vec(
            &json!({"nonce":session.nonce,"tee-pubkey":body["runtime-data"]["tee-pubkey"],"additional-evidence":body["tee-evidence"]["additional_evidence"]}),
        )?);
        let raw = body["init-data"]["body"].as_str().ok_or("init data")?;
        if body["init-data"]["format"] != "toml" {
            return Err("format".into());
        }
        let init: toml::Value = toml::from_str(raw)?;
        if init["algorithm"].as_str() != Some("sha256") {
            return Err("algorithm".into());
        }
        verify_quote(
            &s.launch_key.public_key_to_der()?,
            &body["tee-evidence"]["primary_evidence"],
            &report,
            raw.as_bytes(),
        )?;
        Ok(
            json!({"exp":now()+s.token_lifetime.load(Ordering::SeqCst),"submods":{"cpu0":{"ear.status":"affirming","ear.trustworthiness-vector":{"hardware":2,"executables":3,"configuration":2},"ear.veraison.annotated-evidence":{"tpm":true,"init_data_claims":init["data"],"runtime_data_claims":{"tee-pubkey":body["runtime-data"]["tee-pubkey"]}}}}}),
        )
    })();
    let Ok(claims) = result else {
        return error(StatusCode::UNAUTHORIZED);
    };
    let token = sign_jws(&s.anchor, &json!({"alg":"ES256","typ":"JWT"}), &claims);
    s.sessions.lock().unwrap().get_mut(id).unwrap().claims = Some(claims);
    Json(json!({"token":token})).into_response()
}
pub fn sign_jws(key: &SigningKey, header: &Value, claims: &Value) -> String {
    let input = format!(
        "{}.{}",
        B64.encode(serde_json::to_vec(header).unwrap()),
        B64.encode(serde_json::to_vec(claims).unwrap())
    );
    let sig: Signature = key.sign(input.as_bytes());
    format!("{input}.{}", B64.encode(sig.to_bytes()))
}
async fn resource(
    State(s): State<FakeTrustee>,
    Path(path): Path<String>,
    headers: HeaderMap,
) -> Response {
    s.resource_count.fetch_add(1, Ordering::SeqCst);
    if s.force_resource_reattest.swap(false, Ordering::SeqCst) {
        return error(StatusCode::UNAUTHORIZED);
    }
    let claims = session_id(&headers).and_then(|id| {
        s.sessions
            .lock()
            .unwrap()
            .get(id)
            .and_then(|x| x.claims.clone())
    });
    let Some(c) = claims else {
        return error(StatusCode::UNAUTHORIZED);
    };
    let parts: Vec<_> = path.split('/').collect();
    let ev = &c["submods"]["cpu0"]["ear.veraison.annotated-evidence"];
    if c["exp"].as_u64().unwrap_or(0) <= now()
        || parts.len() != 3
        || parts[1] != "account-key"
        || ev["init_data_claims"]["unc.account"] != parts[0]
    {
        return error(StatusCode::UNAUTHORIZED);
    }
    let Some(data) = s.resources.lock().unwrap().get(&path).cloned() else {
        return error(StatusCode::NOT_FOUND);
    };
    match encrypt_resource(&ev["runtime_data_claims"]["tee-pubkey"], &data) {
        Ok(jwe) => Json(jwe).into_response(),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR),
    }
}
async fn upload(
    State(s): State<FakeTrustee>,
    Path(path): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    s.upload_count.fetch_add(1, Ordering::SeqCst);
    if headers
        .get(header::AUTHORIZATION)
        .and_then(|x| x.to_str().ok())
        != Some(&format!("Bearer {}", s.admin_token))
    {
        return error(StatusCode::UNAUTHORIZED);
    }
    if s.fail_upload.load(Ordering::SeqCst) {
        return error(StatusCode::INTERNAL_SERVER_ERROR);
    }
    if let Some(observe) = s.before_upload.lock().unwrap().as_ref() {
        observe(&path, &body);
    }
    s.resources.lock().unwrap().insert(path, body.to_vec());
    StatusCode::OK.into_response()
}

pub fn verify_quote(
    pin: &[u8],
    evidence: &Value,
    report: &[u8],
    init: &[u8],
) -> Result<(), Box<dyn std::error::Error>> {
    if report.len() < 32 {
        return Err("short report data".into());
    }
    let decode = |v: &Value| -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        Ok(STANDARD.decode(v.as_str().ok_or("base64")?)?)
    };
    if decode(&evidence["ak_public"])? != pin {
        return Err("AK pin".into());
    }
    let q = &evidence["tpm_quote"];
    let msg = decode(&q["message"])?;
    let sig = decode(&q["signature"])?;
    if sig.len() < 6
        || sig[..4] != [0, 20, 0, 11]
        || u16::from_be_bytes([sig[4], sig[5]]) as usize != sig.len() - 6
    {
        return Err("signature format".into());
    }
    let pk = PKey::public_key_from_der(pin)?;
    let mut verifier = Verifier::new(MessageDigest::sha256(), &pk)?;
    verifier.update(&msg)?;
    if !verifier.verify(&sig[6..])? {
        return Err("signature".into());
    }
    let mut extended = [0; 64];
    extended[32..].copy_from_slice(&sha256(init));
    let mut pcrs = vec![[0; 32]; 24];
    pcrs[8] = sha256(&extended);
    for (i, pcr) in pcrs.iter().enumerate() {
        if q["pcrs"][i] != hex(pcr) {
            return Err("PCR".into());
        }
    }
    if q["pcrs"].as_array().map(Vec::len) != Some(24) {
        return Err("PCR count".into());
    }
    if msg != quote_message(report, &pcrs) {
        return Err("quote binding".into());
    }
    Ok(())
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|x| format!("{x:02x}")).collect()
}
fn quote_message(report: &[u8], pcrs: &[[u8; 32]]) -> Vec<u8> {
    let mut m = vec![0xff, 0x54, 0x43, 0x47, 0x80, 0x18, 0, 0, 0, 32];
    m.extend_from_slice(&report[..32]);
    m.extend([0; 16]);
    m.push(1);
    m.extend([0; 8]);
    m.extend([0, 0, 0, 1, 0, 11, 3, 255, 255, 255, 0, 32]);
    m.extend(sha256(&pcrs.concat()));
    m
}
pub fn make_quote(key: &PKey<Private>, report: &[u8], init: &[u8]) -> Value {
    let mut e = [0; 64];
    e[32..].copy_from_slice(&sha256(init));
    let mut pcrs = vec![[0; 32]; 24];
    pcrs[8] = sha256(&e);
    let m = quote_message(report, &pcrs);
    let mut signer = Signer::new(MessageDigest::sha256(), key).unwrap();
    signer.update(&m).unwrap();
    let raw = signer.sign_to_vec().unwrap();
    let mut sig = vec![0, 20, 0, 11];
    sig.extend((raw.len() as u16).to_be_bytes());
    sig.extend(raw);
    json!({"ak_public":STANDARD.encode(key.public_key_to_der().unwrap()),"tpm_quote":{"message":STANDARD.encode(m),"signature":STANDARD.encode(sig),"pcrs":pcrs.iter().map(|p|hex(p)).collect::<Vec<_>>()}})
}
pub fn encrypt_resource(
    jwk: &Value,
    data: &[u8],
) -> Result<kbs_types::Response, Box<dyn std::error::Error>> {
    if jwk["kty"] != "EC" || jwk["crv"] != "P-256" {
        return Err("key".into());
    }
    let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?;
    let mut ctx = BigNumContext::new()?;
    let x = BigNum::from_slice(&B64.decode(jwk["x"].as_str().ok_or("x")?)?)?;
    let y = BigNum::from_slice(&B64.decode(jwk["y"].as_str().ok_or("y")?)?)?;
    let mut pt = EcPoint::new(&group)?;
    pt.set_affine_coordinates_gfp(&group, &x, &y, &mut ctx)?;
    let peer = PKey::from_ec_key(EcKey::from_public_key(&group, &pt)?)?;
    let ep = EcKey::generate(&group)?;
    let (mut x, mut y) = (BigNum::new()?, BigNum::new()?);
    ep.public_key()
        .affine_coordinates_gfp(&group, &mut x, &mut y, &mut ctx)?;
    let epk = json!({"kty":"EC","crv":"P-256","x":B64.encode(x.to_vec_padded(32)?),"y":B64.encode(y.to_vec_padded(32)?)});
    let key = PKey::from_ec_key(ep)?;
    let mut derive = Deriver::new(&key)?;
    derive.set_peer(&peer)?;
    let z = derive.derive_to_vec()?;
    let alg = b"ECDH-ES+A256KW";
    let mut kdf = 1u32.to_be_bytes().to_vec();
    kdf.extend(z);
    kdf.extend((alg.len() as u32).to_be_bytes());
    kdf.extend(alg);
    kdf.extend([0; 8]);
    kdf.extend(256u32.to_be_bytes());
    let kek = AesKey::new_encrypt(&sha256(&kdf)).map_err(|_| "KEK")?;
    let mut cek = [0; 32];
    openssl::rand::rand_bytes(&mut cek)?;
    let mut wrapped = vec![0; 40];
    wrap_key(&kek, None, &mut wrapped, &cek).map_err(|_| "wrap")?;
    let protected = kbs_types::ProtectedHeader {
        alg: "ECDH-ES+A256KW".into(),
        enc: "A256GCM".into(),
        other_fields: json!({"epk":epk}).as_object().unwrap().clone(),
    };
    let mut iv = vec![0; 12];
    openssl::rand::rand_bytes(&mut iv)?;
    let mut tag = vec![0; 16];
    let ciphertext = encrypt_aead(
        Cipher::aes_256_gcm(),
        &cek,
        Some(&iv),
        &protected.generate_aad()?,
        data,
        &mut tag,
    )?;
    Ok(kbs_types::Response {
        protected,
        encrypted_key: wrapped,
        aad: None,
        iv,
        ciphertext,
        tag,
    })
}
