#[path = "support/trustee.rs"]
mod trustee;
use async_trait::async_trait;
use kbs_protocol::{evidence_provider::EvidenceProvider, KbsClientBuilder, KbsClientCapabilities};
use serde_json::{json, Value};
struct Evidence {
    key: openssl::pkey::PKey<openssl::pkey::Private>,
    init: String,
}
#[async_trait]
impl EvidenceProvider for Evidence {
    async fn get_tee_type(&self) -> kbs_protocol::Result<kbs_types::Tee> {
        Ok(kbs_types::Tee::Tpm)
    }
    async fn primary_evidence(&self, data: Vec<u8>) -> kbs_protocol::Result<Value> {
        Ok(trustee::make_quote(&self.key, &data, self.init.as_bytes()))
    }
    async fn get_additional_evidence(&self, _: Vec<u8>) -> kbs_protocol::Result<String> {
        Ok(String::new())
    }
}
#[tokio::test]
async fn real_rcar_and_jwe_with_resource_reattest() {
    let fake = trustee::FakeTrustee::default();
    fake.resources.lock().unwrap().insert(
        "account/account-key/current".into(),
        b"secret resource".to_vec(),
    );
    let dir = tempfile::tempdir().unwrap();
    let (url, server, upstream) = authority(&fake, dir.path(), 100, 10.0, true).await;
    let init =
        "version = \"0.1.0\"\nalgorithm = \"sha256\"\n[data]\n\"unc.account\" = \"account\"\n"
            .to_string();
    let ev = Evidence {
        key: fake.launch_key.clone(),
        init: init.clone(),
    };
    let mut client = KbsClientBuilder::with_evidence_provider(Box::new(ev), &url)
        .add_initdata(init)
        .build()
        .unwrap();
    let (token, _) = client.get_token().await.unwrap();
    use base64::Engine;
    let claims: Value = serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(token.content.split('.').nth(1).unwrap())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        claims["submods"]["cpu0"]["ear.trustworthiness-vector"]["executables"],
        json!(3)
    );
    fake.force_resource_reattest
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let data = client
        .get_resource("kbs:///account/account-key/current".try_into().unwrap())
        .await
        .unwrap();
    assert_eq!(data, b"secret resource");
    assert_eq!(
        fake.attest_count.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    server.abort();
    upstream.abort();
}
#[test]
fn quote_refuses_binding_tampering() {
    let fake = trustee::FakeTrustee::default();
    let report = [3; 32];
    let q = trustee::make_quote(&fake.launch_key, &report, b"init");
    let pin = fake.launch_key.public_key_to_der().unwrap();
    trustee::verify_quote(&pin, &q, &report, b"init").unwrap();
    assert!(trustee::verify_quote(&pin, &q, &[4; 32], b"init").is_err());
    assert!(trustee::verify_quote(&pin, &q, &report, b"tamper").is_err());
}

#[tokio::test]
async fn hardened_bootstrap_retains_final_cookie_session_token_and_same_key_refresh() {
    use unc_runtime::kbs::{
        bootstrap::{AdmissionMode, BootstrapPayload, ConnectTarget},
        trustee::{self as runtime_trustee, TrusteeIdentity},
    };
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let (kbs_url, kbs_server, kbs_upstream) = authority(&fake, dir.path(), 10, 10.0, true).await;
    let private = [42; 32];
    fake.seed_account_key("account", "fixture-key", &private);
    let signer = fake.clone();
    let router=axum::Router::new().route("/api/kbs/v0/launch-statement",axum::routing::post(move |axum::Json(body):axum::Json<Value>|{
        let signer=signer.clone();async move {
            use base64::Engine;
            assert_eq!(body["apiKey"],"test-key");
            assert_eq!(body["teePublicKey"]["crv"],"P-256");
            let data=base64::engine::general_purpose::STANDARD.decode(body["reportData"].as_str().unwrap()).unwrap();
            axum::Json(json!({"evidence":trustee::make_quote(&signer.launch_key,&data,body["initData"].as_str().unwrap().as_bytes())}))
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cp = listener.local_addr().unwrap();
    let cp_server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let init=format!("version = \"0.1.0\"\nalgorithm = \"sha256\"\n[data]\n\"unc.account\" = \"account\"\n\"unc.runtime_id\" = \"runtime\"\n\"unc.runtime_image\" = \"sha256:image\"\n\"unc.toolchain\" = \"sha256:image\"\n\"unc.kbs_url\" = \"{kbs_url}\"\n");
    let identity = TrusteeIdentity::new(init.into()).unwrap();
    let target =
        ConnectTarget::new(&format!("ws://{cp}/ws/runtime"), "runtime".into(), None).unwrap();
    fake.force_resource_reattest
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let admission = runtime_trustee::fetch(&target, &"test-key".into(), &identity)
        .await
        .unwrap();
    assert_eq!(
        *admission.account_keys.get("fixture-key").unwrap().private,
        private
    );
    assert_eq!(
        fake.attest_count.load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    let bytes = BootstrapPayload::from_admission(&target, &"test-key".into(), &admission)
        .encode()
        .unwrap();
    let wire: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(wire["v"], 3);
    assert_eq!(wire["accountId"], "account");
    assert!(wire.get("ownerType").is_none());
    assert!(wire["admission"].get("ownerType").is_none());
    let mut invalid = wire.clone();
    invalid["ownerType"] = json!("account");
    assert!(BootstrapPayload::decode(&serde_json::to_vec(&invalid).unwrap()).is_err());
    let mut invalid = wire.clone();
    invalid["admission"]["ownerType"] = json!("account");
    assert!(BootstrapPayload::decode(&serde_json::to_vec(&invalid).unwrap()).is_err());
    let mut invalid = wire.clone();
    invalid["accountId"] = json!("foreign");
    invalid["accountKeys"][0]["accountId"] = json!("foreign");
    assert!(BootstrapPayload::decode(&serde_json::to_vec(&invalid).unwrap()).is_err());
    let mut invalid = wire.clone();
    invalid["accountKeys"][0]["accountId"] = json!("foreign");
    assert!(BootstrapPayload::decode(&serde_json::to_vec(&invalid).unwrap()).is_err());
    let (_, opened) = BootstrapPayload::decode(&bytes)
        .unwrap()
        .into_admission(&target)
        .unwrap();
    assert_eq!(opened.account_id, "account");
    let AdmissionMode::Trustee(held) = opened.mode else {
        panic!("software fallback")
    };
    assert_eq!(held.public_key().unwrap(), identity.public_key().unwrap());
    let refreshed = runtime_trustee::refresh(&target, &"test-key".into(), &held)
        .await
        .unwrap();
    assert!(!refreshed.is_empty());
    assert_eq!(
        fake.attest_count.load(std::sync::atomic::Ordering::SeqCst),
        3
    );
    cp_server.abort();
    kbs_server.abort();
    kbs_upstream.abort();
}

#[tokio::test]
async fn launch_signer_denial_is_typed_and_does_not_wait_for_protocol_retries() {
    use unc_runtime::kbs::{
        bootstrap::{ConnectTarget, FetchError},
        launch_statement::{LaunchStatementEvidence, SignerStatus},
        trustee::TrusteeIdentity,
    };
    for status_code in [401, 403, 429, 503] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = axum::Router::new().route(
            "/api/kbs/v0/launch-statement",
            axum::routing::post(move || async move {
                axum::http::StatusCode::from_u16(status_code).unwrap()
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let target =
            ConnectTarget::new(&format!("ws://{addr}/ws/runtime"), "runtime".into(), None).unwrap();
        let init="version='0.1.0'\nalgorithm='sha256'\n[data]\n'unc.account'='account'\n'unc.runtime_id'='runtime'\n'unc.runtime_image'='digest'\n'unc.toolchain'='digest'\n'unc.kbs_url'='http://localhost'";
        let identity = TrusteeIdentity::new(init.into()).unwrap();
        let status = SignerStatus::default();
        let evidence = LaunchStatementEvidence::new(
            &target,
            "secret".into(),
            init.into(),
            identity.public_key().unwrap(),
            status.clone(),
        )
        .unwrap();
        assert!(evidence.primary_evidence(vec![1; 48]).await.is_err());
        assert!(matches!(
            (status_code, status.error().unwrap()),
            (401 | 403, FetchError::Unauthorized) | (429 | 503, FetchError::Retry { .. })
        ));
        server.abort();
    }
}
async fn authority(
    fake: &trustee::FakeTrustee,
    dir: &std::path::Path,
    cap: usize,
    rate: f64,
    allow: bool,
) -> (
    String,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    use unc_runtime::release_authority::{Authority, Config};
    let (upstream, up) = fake.start().await;
    let a = Authority::new(Config {
        upstream,
        admin_token: zeroize::Zeroizing::new(fake.admin_token.clone()),
        signing_key: fake.anchor.clone(),
        state_dir: dir.into(),
        provision_allow_cidr: if allow {
            vec!["127.0.0.0/8".parse().unwrap()]
        } else {
            vec![]
        },
        trusted_proxy_cidr: vec![],
        provision_rate: rate,
        max_accounts: cap,
    })
    .unwrap();
    a.initialize().await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            a.router()
                .into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap()
    });
    (url, task, up)
}
#[tokio::test]
async fn authority_durable_idempotent_bundle_and_upload_shape() {
    use base64::Engine;
    use p256::ecdsa::{signature::Verifier, Signature};
    use std::sync::atomic::Ordering::SeqCst;
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let client = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 1, 0.0, true).await;
    let path = "/unc/v0/accounts/account/account-key";
    let first = client.post(format!("{url}{path}")).send().await.unwrap();
    assert_eq!(first.status(), 200);
    let bundle: Value = first.json().await.unwrap();
    let token = bundle["signature"].as_str().unwrap();
    let p: Vec<_> = token.split('.').collect();
    let sig = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(p[2])
        .unwrap();
    assert_eq!(sig.len(), 64);
    fake.anchor
        .verifying_key()
        .verify(
            format!("{}.{}", p[0], p[1]).as_bytes(),
            &Signature::from_slice(&sig).unwrap(),
        )
        .unwrap();
    let upload: Value = serde_json::from_slice(
        fake.resources
            .lock()
            .unwrap()
            .get("account/account-key/current")
            .unwrap(),
    )
    .unwrap();
    assert_eq!(upload["v"], 1);
    assert_eq!(upload["accountId"], "account");
    assert_eq!(upload["keys"][0]["status"], "active");
    assert_eq!(upload["keys"][0]["publicKey"], bundle["publicKey"]);
    assert!(!dir.path().join("account.pending.json").exists());
    let disk = std::fs::read_to_string(dir.path().join("account.json")).unwrap();
    assert!(!disk.contains("privateKey"));
    for method in [reqwest::Method::POST, reqwest::Method::GET] {
        let next: Value = client
            .request(method, format!("{url}{path}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(next, bundle);
    }
    task.abort();
    up.abort();
    let (url, task, up) = authority(&fake, dir.path(), 0, 0.0, false).await;
    let next: Value = client
        .post(format!("{url}{path}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(next, bundle);
    assert_eq!(fake.upload_count.load(SeqCst), 2);
    std::fs::write(dir.path().join("account.json"), b"corrupt").unwrap();
    let bad = client.post(format!("{url}{path}")).send().await.unwrap();
    assert_eq!(bad.status(), 500);
    assert_eq!(bad.json::<Value>().await.unwrap()["error"], "state_corrupt");
    assert_eq!(fake.upload_count.load(SeqCst), 2);
    task.abort();
    up.abort();
}
#[tokio::test]
async fn authority_pending_reservation_retry_and_concurrent_cap() {
    use std::sync::atomic::Ordering::SeqCst;
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let c = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 1, 0.0, true).await;
    fake.fail_upload.store(true, SeqCst);
    let post = |id: &str| c.post(format!("{url}/unc/v0/accounts/{id}/account-key"));
    let (a, b) = tokio::join!(post("a").send(), post("b").send());
    let a = a.unwrap();
    let b = b.unwrap();
    assert!(matches!(
        (a.status().as_u16(), b.status().as_u16()),
        (502, 507) | (507, 502)
    ));
    let id = if a.status() == 502 { "a" } else { "b" };
    assert_eq!(fake.upload_count.load(SeqCst), 1);
    assert!(dir.path().join(format!("{id}.pending.json")).exists());
    // Simulate a crash after upstream upload: pending must permit a replacement at cap.
    fake.fail_upload.store(false, SeqCst);
    task.abort();
    up.abort();
    let (url, task, up) = authority(&fake, dir.path(), 1, 0.0, true).await;
    assert_eq!(
        c.post(format!("{url}/unc/v0/accounts/{id}/account-key"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(fake.upload_count.load(SeqCst), 3);
    task.abort();
    up.abort();
}
#[tokio::test]
async fn authority_boundary_rate_and_admin_refusals_do_not_upload() {
    use std::sync::atomic::Ordering::SeqCst;
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let c = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 100, 0.0, false).await;
    assert_eq!(
        c.post(format!("{url}/unc/v0/accounts/a/account-key"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    assert_eq!(fake.upload_count.load(SeqCst), 0);
    for p in [
        "/kbs/v0/resource/a/account-key/current",
        "/kbs/v0/resource-policy",
        "/kbs/v0/attestation-policy",
    ] {
        assert_eq!(
            c.post(format!("{url}{p}")).send().await.unwrap().status(),
            404
        );
    }
    task.abort();
    up.abort();
    let (url, task, up) = authority(&fake, dir.path(), 100, 0.0, true).await;
    for i in 0..20 {
        assert_eq!(
            c.post(format!("{url}/unc/v0/accounts/id{i}/account-key"))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
    }
    assert_eq!(
        c.post(format!("{url}/unc/v0/accounts/over/account-key"))
            .send()
            .await
            .unwrap()
            .status(),
        429
    );
    assert!(!dir.path().join("over.pending.json").exists());
    assert_eq!(
        c.post(format!("{url}/unc/v0/accounts/id0/account-key"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    for (operation, body) in [
        ("rotate", json!({"expectedKid":"unimportant"})),
        ("retire", json!({"kid":"unimportant"})),
    ] {
        assert_eq!(
            c.post(format!("{url}/unc/v0/accounts/id0/account-key/{operation}"))
                .json(&body)
                .send()
                .await
                .unwrap()
                .status(),
            429
        );
    }
    assert_eq!(fake.upload_count.load(SeqCst), 40);
    task.abort();
    up.abort();
}
#[test]
fn authority_rightmost_untrusted_source() {
    use axum::http::HeaderMap;
    use unc_runtime::release_authority::resolve_source;
    let peer = "10.0.0.2".parse().unwrap();
    let trusted = vec!["10.0.0.0/8".parse().unwrap()];
    for (xff, expected) in [
        (None, None),
        (Some("10.1.2.3"), None),
        (Some("not-ip"), None),
        (Some("192.0.2.1, bad, 10.0.0.1"), None),
        (
            Some("192.0.2.1, 198.51.100.2, 10.0.0.1"),
            Some("198.51.100.2"),
        ),
    ] {
        let mut h = HeaderMap::new();
        if let Some(x) = xff {
            h.insert("x-forwarded-for", x.parse().unwrap());
        }
        assert_eq!(
            resolve_source(peer, &h, &trusted),
            expected.map(|s| s.parse().unwrap())
        );
        assert_eq!(
            resolve_source("192.0.2.5".parse().unwrap(), &h, &trusted),
            Some("192.0.2.5".parse().unwrap())
        );
    }
}

#[tokio::test]
async fn authority_trusted_proxy_boundary_and_cookie_isolation() {
    use std::sync::atomic::Ordering::SeqCst;
    use unc_runtime::release_authority::{Authority, Config};
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let (upstream, up) = fake.start().await;
    let a = Authority::new(Config {
        upstream,
        admin_token: zeroize::Zeroizing::new(fake.admin_token.clone()),
        signing_key: fake.anchor.clone(),
        state_dir: dir.path().into(),
        provision_allow_cidr: vec!["192.0.2.0/24".parse().unwrap()],
        trusted_proxy_cidr: vec![
            "127.0.0.0/8".parse().unwrap(),
            "10.0.0.0/8".parse().unwrap(),
        ],
        provision_rate: 0.0,
        max_accounts: 10,
    })
    .unwrap();
    a.initialize().await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            a.router()
                .into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap()
    });
    let client = reqwest::Client::new();
    for xff in [
        None,
        Some("invalid"),
        Some("127.0.0.2,10.0.0.1"),
        Some("192.0.2.1,198.51.100.1,10.0.0.1"),
    ] {
        let mut req = client.post(format!("{url}/unc/v0/accounts/refused/account-key"));
        if let Some(x) = xff {
            req = req.header("x-forwarded-for", x);
        }
        assert_eq!(req.send().await.unwrap().status(), 403);
    }
    assert_eq!(fake.upload_count.load(SeqCst), 0);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    assert_eq!(
        client
            .post(format!("{url}/unc/v0/accounts/allowed/account-key"))
            .header("x-forwarded-for", "198.51.100.1, 192.0.2.1, 10.0.0.1")
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let response = client
        .post(format!("{url}/kbs/v0/auth"))
        .json(&json!({"tee":"tpm","extra-params":{"supported-hash-algorithms":["sha256"]}}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.headers().get("set-cookie").is_some());
    // Without forwarding the guest cookie the authority must not borrow another guest's session.
    assert_eq!(
        client
            .post(format!("{url}/kbs/v0/attest"))
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .get(format!("{url}/kbs/v0/resource/allowed/account-key/current"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    task.abort();
    up.abort();
}
#[tokio::test]
async fn authority_crash_after_upload_regenerates_pending_key() {
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let pending = json!({"accountId":"crash","kid":"uncommitted","publicKey":"not-committed"});
    std::fs::write(dir.path().join("crash.pending.json"), pending.to_string()).unwrap();
    fake.resources
        .lock()
        .unwrap()
        .insert("crash/account-key/current".into(), b"old upload".to_vec());
    let (url, task, up) = authority(&fake, dir.path(), 1, 0.0, true).await;
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{url}/unc/v0/accounts/crash/account-key"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let bundle: Value = response.json().await.unwrap();
    assert_ne!(bundle["kid"], "uncommitted");
    let resource: Value = serde_json::from_slice(
        fake.resources
            .lock()
            .unwrap()
            .get("crash/account-key/current")
            .unwrap(),
    )
    .unwrap();
    assert_eq!(resource["keys"][0]["kid"], bundle["kid"]);
    task.abort();
    up.abort();
}

#[test]
fn ts_launch_statement_vector_verifies_and_rust_reproduces_it() {
    use base64::Engine;
    let vectors: Value =
        serde_json::from_str(include_str!("fixtures/sealed_secret_vectors.json")).unwrap();
    let v = &vectors["launchStatement"];
    let key =
        openssl::pkey::PKey::private_key_from_pem(v["privateKeyPem"].as_str().unwrap().as_bytes())
            .unwrap();
    let init = v["initData"].as_str().unwrap().as_bytes();
    let b64 = &base64::engine::general_purpose::STANDARD;
    assert_eq!(
        b64.decode(v["initDataBase64"].as_str().unwrap()).unwrap(),
        init
    );
    let report = b64.decode(v["reportData"].as_str().unwrap()).unwrap();
    trustee::verify_quote(
        &key.public_key_to_der().unwrap(),
        &v["evidence"],
        &report,
        init,
    )
    .unwrap();
    assert_eq!(trustee::make_quote(&key, &report, init), v["evidence"]);
}

#[tokio::test]
async fn authority_rotation_retirement_and_stale_requests_are_fenced() {
    use std::sync::atomic::Ordering::SeqCst;
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let c = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 1, 10.0, true).await;
    let path = format!("{url}/unc/v0/accounts/account/account-key");
    let a: Value = c.post(&path).send().await.unwrap().json().await.unwrap();
    let rotate = |kid: Value| {
        c.post(format!("{path}/rotate"))
            .json(&json!({"expectedKid":kid}))
    };
    let b: Value = rotate(a["kid"].clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b["previousKid"], a["kid"]);
    let index: Value =
        serde_json::from_slice(&fake.resources.lock().unwrap()["account/account-key/index"])
            .unwrap();
    assert_eq!(index["revision"], 2);
    assert_eq!(index["generations"].as_array().unwrap().len(), 2);
    let before = fake.upload_count.load(SeqCst);
    assert_eq!(
        rotate(a["kid"].clone())
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        b
    );
    assert_eq!(fake.upload_count.load(SeqCst), before);
    let conflict = rotate(b["bundle"]["kid"].clone()).send().await.unwrap();
    assert_eq!(conflict.status(), 409);
    assert_eq!(
        conflict.json::<Value>().await.unwrap()["error"],
        "rotation_in_progress"
    );
    let conflict = rotate(json!("unknown")).send().await.unwrap();
    assert_eq!(conflict.status(), 409);
    assert_eq!(
        conflict.json::<Value>().await.unwrap()["error"],
        "kid_mismatch"
    );
    assert_eq!(
        c.post(format!("{path}/retire"))
            .json(&json!({"kid":b["bundle"]["kid"]}))
            .send()
            .await
            .unwrap()
            .status(),
        409
    );
    let retired = c
        .post(format!("{path}/retire"))
        .json(&json!({"kid":a["kid"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(retired.status(), 200);
    assert_eq!(
        retired.json::<Value>().await.unwrap(),
        json!({"retiredKid":a["kid"]})
    );
    let tombstone: Value =
        serde_json::from_slice(&fake.resources.lock().unwrap()["account/account-key/current"])
            .unwrap();
    assert_eq!(tombstone["keys"], json!([]));
    let third: Value = rotate(b["bundle"]["kid"].clone())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let index: Value =
        serde_json::from_slice(&fake.resources.lock().unwrap()["account/account-key/index"])
            .unwrap();
    assert_eq!(index["revision"], 4);
    assert_eq!(index["generations"][1]["generation"], 3);
    let before = fake.upload_count.load(SeqCst);
    let stale = rotate(a["kid"].clone()).send().await.unwrap();
    assert_eq!(stale.status(), 409);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["error"],
        "stale_rotation"
    );
    assert_eq!(
        c.post(format!("{path}/retire"))
            .json(&json!({"kid":a["kid"]}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(fake.upload_count.load(SeqCst), before);
    assert_eq!(
        c.get(&path)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        third["bundle"]
    );
    task.abort();
    up.abort();
    let (url, task, up) = authority(&fake, dir.path(), 0, 10.0, false).await;
    let path = format!("{url}/unc/v0/accounts/account/account-key");
    for (operation, body) in [
        ("rotate", json!({"expectedKid":third["bundle"]["kid"]})),
        ("retire", json!({"kid":b["bundle"]["kid"]})),
    ] {
        assert_eq!(
            c.post(format!("{path}/{operation}"))
                .json(&body)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    assert_eq!(fake.upload_count.load(SeqCst), before);
    task.abort();
    up.abort();
}

type DiskImage = std::collections::HashMap<String, Vec<u8>>;
fn disk_image(dir: &std::path::Path) -> DiskImage {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            (
                entry.file_name().to_string_lossy().into_owned(),
                std::fs::read(entry.path()).unwrap(),
            )
        })
        .collect()
}
#[derive(Clone)]
struct CrashImage {
    disk: DiskImage,
    resources: DiskImage,
    path: String,
    upload: Vec<u8>,
}

#[tokio::test]
async fn authority_restart_at_each_upload_commit_and_retirement_boundary() {
    use std::sync::{Arc, Mutex};
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let images = Arc::new(Mutex::new(Vec::<CrashImage>::new()));
    let capture = images.clone();
    let resources = fake.resources.clone();
    let state_dir = dir.path().to_owned();
    *fake.before_upload.lock().unwrap() = Some(Box::new(move |path, body| {
        let disk = disk_image(&state_dir);
        let upload: Value = serde_json::from_slice(body).unwrap();
        if path.ends_with("/index") {
            // Every published key must already have a durable signed public commit.
            let committed: Value = serde_json::from_slice(&disk["account.json"]).unwrap();
            for entry in upload["generations"].as_array().unwrap() {
                assert!(committed["generations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|g| g["kid"] == entry["kid"]));
            }
        }
        if let Some(key) = upload["keys"].as_array().and_then(|keys| keys.first()) {
            if let Some(bytes) = resources.lock().unwrap().get("account/account-key/index") {
                let indexed: Value = serde_json::from_slice(bytes).unwrap();
                assert!(!indexed["generations"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| entry["kid"] == key["kid"]));
            }
        }
        capture.lock().unwrap().push(CrashImage {
            disk,
            resources: resources.lock().unwrap().clone(),
            path: path.into(),
            upload: body.to_vec(),
        });
    }));
    let c = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 10, 10.0, true).await;
    let path = format!("{url}/unc/v0/accounts/account/account-key");
    let a: Value = c.post(&path).send().await.unwrap().json().await.unwrap();
    let b: Value = c
        .post(format!("{path}/rotate"))
        .json(&json!({"expectedKid":a["kid"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(b.get("bundle").is_some(), "{b}");
    assert_eq!(
        c.post(format!("{path}/retire"))
            .json(&json!({"kid":a["kid"]}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let final_disk = disk_image(dir.path());
    let final_resources = fake.resources.lock().unwrap().clone();
    task.abort();
    up.abort();
    *fake.before_upload.lock().unwrap() = None;
    let images = images.lock().unwrap().clone();
    assert_eq!(images.len(), 6); // provision slot/index, rotate slot/index, retire index/tombstone
    for (boundary, image) in images.iter().enumerate() {
        for uploaded in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            for (name, bytes) in &image.disk {
                std::fs::write(dir.path().join(name), bytes).unwrap();
            }
            // An fsynced, unrenamed temp file must never become authoritative on recovery.
            std::fs::write(
                dir.path().join("account.json.tmp"),
                b"interrupted temp write",
            )
            .unwrap();
            let mut persisted = image.resources.clone();
            if uploaded {
                persisted.insert(image.path.clone(), image.upload.clone());
            }
            *fake.resources.lock().unwrap() = persisted;
            let before_slot: Option<Value> = fake
                .resources
                .lock()
                .unwrap()
                .get("account/account-key/next")
                .map(|b| serde_json::from_slice(b).unwrap());
            let (url, task, up) = authority(&fake, dir.path(), 1, 10.0, true).await;
            let path = format!("{url}/unc/v0/accounts/account/account-key");
            let reply: Value = c.post(&path).send().await.unwrap().json().await.unwrap();
            match boundary {
                0 => {
                    // no public commit, so provisioning may replace the unindexed upload
                    if uploaded {
                        let old: Value = serde_json::from_slice(&image.upload).unwrap();
                        assert_ne!(reply["kid"], old["keys"][0]["kid"]);
                    }
                }
                1 => assert_eq!(reply, a), // public provision commit, even if publication was interrupted
                2 => {
                    // pre-commit rotate: the old key stays active until a retry commits
                    assert_eq!(reply, a);
                    let rotated: Value = c
                        .post(format!("{path}/rotate"))
                        .json(&json!({"expectedKid":a["kid"]}))
                        .send()
                        .await
                        .unwrap()
                        .json()
                        .await
                        .unwrap();
                    if uploaded {
                        assert_ne!(
                            rotated["bundle"]["kid"],
                            before_slot.unwrap()["keys"][0]["kid"]
                        );
                    }
                }
                3..=5 => assert_eq!(reply, b["bundle"]),
                _ => unreachable!(),
            }
            if boundary >= 4 {
                let resource: Value = serde_json::from_slice(
                    &fake.resources.lock().unwrap()["account/account-key/index"],
                )
                .unwrap();
                assert_eq!(resource["generations"].as_array().unwrap().len(), 1);
                assert_eq!(resource["generations"][0]["kid"], b["bundle"]["kid"]);
                let tombstone: Value = serde_json::from_slice(
                    &fake.resources.lock().unwrap()["account/account-key/current"],
                )
                .unwrap();
                assert_eq!(tombstone["keys"], json!([]));
                assert_eq!(
                    c.post(format!("{path}/retire"))
                        .json(&json!({"kid":a["kid"]}))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    200
                );
            }
            assert_public_state(&disk_image(dir.path()), &fake.resources.lock().unwrap());
            task.abort();
            up.abort();
        }
    }
    for (image, phase) in [(&images[4], None), (&images[5], Some("tombstoned"))] {
        let dir = tempfile::tempdir().unwrap();
        let mut disk = image.disk.clone();
        let mut state: Value = serde_json::from_slice(&disk["account.json"]).unwrap();
        match phase {
            None => state["op"] = Value::Null,
            Some(phase) => state["op"]["phase"] = json!(phase),
        }
        disk.insert("account.json".into(), serde_json::to_vec(&state).unwrap());
        for (name, bytes) in disk {
            std::fs::write(dir.path().join(name), bytes).unwrap();
        }
        let mut resources = image.resources.clone();
        if phase.is_some() {
            resources.insert(image.path.clone(), image.upload.clone());
        }
        *fake.resources.lock().unwrap() = resources;
        let before = fake.upload_count.load(std::sync::atomic::Ordering::SeqCst);
        let (url, task, up) = authority(&fake, dir.path(), 1, 10.0, true).await;
        assert_eq!(
            c.get(format!("{url}/unc/v0/accounts/account/account-key"))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap(),
            b["bundle"]
        );
        // A durable published marker/tombstone phase requires no repeated upstream writes.
        assert_eq!(
            fake.upload_count.load(std::sync::atomic::Ordering::SeqCst),
            before
        );
        task.abort();
        up.abort();
    }
    // Restart after the final retirement commit and after the index-publication marker commits.
    for source in [final_disk.clone(), {
        let mut source = final_disk;
        let mut state: Value = serde_json::from_slice(&source["account.json"]).unwrap();
        state["indexPublishedRevision"] = json!(0);
        source.insert("account.json".into(), serde_json::to_vec(&state).unwrap());
        source
    }] {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes) in source {
            std::fs::write(dir.path().join(name), bytes).unwrap();
        }
        *fake.resources.lock().unwrap() = final_resources.clone();
        let (url, task, up) = authority(&fake, dir.path(), 1, 10.0, true).await;
        assert_eq!(
            c.get(format!("{url}/unc/v0/accounts/account/account-key"))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap(),
            b["bundle"]
        );
        task.abort();
        up.abort();
    }
}
fn assert_public_state(disk: &DiskImage, resources: &DiskImage) {
    for bytes in disk.values() {
        let text = String::from_utf8_lossy(bytes);
        assert!(!text.contains("privateKey"));
        for resource in resources.values() {
            if let Ok(value) = serde_json::from_slice::<Value>(resource) {
                if let Some(keys) = value["keys"].as_array() {
                    for key in keys {
                        if let Some(private) = key["privateKey"].as_str() {
                            assert!(!text.contains(private));
                        }
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn authority_legacy_backfill_finishes_before_serving_and_refuses_corruption() {
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let c = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 10, 10.0, true).await;
    let bundle: Value = c
        .post(format!("{url}/unc/v0/accounts/account/account-key"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    task.abort();
    up.abort();
    std::fs::write(
        dir.path().join("account.json"),
        serde_json::to_vec(&bundle).unwrap(),
    )
    .unwrap();
    fake.resources
        .lock()
        .unwrap()
        .remove("account/account-key/index");
    let (url, task, up) = authority(&fake, dir.path(), 0, 0.0, false).await;
    let index: Value =
        serde_json::from_slice(&fake.resources.lock().unwrap()["account/account-key/index"])
            .unwrap();
    assert_eq!(
        index,
        json!({"v":1,"accountId":"account","revision":1,"generations":[{"slot":"current","kid":bundle["kid"],"generation":1}]})
    );
    assert_eq!(
        c.get(format!("{url}/unc/v0/accounts/account/account-key"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        bundle
    );
    task.abort();
    up.abort();
}

#[tokio::test]
async fn authority_backfill_retries_without_regenerating_a_committed_key() {
    use std::sync::atomic::Ordering::SeqCst;
    use unc_runtime::release_authority::{Authority, Config};
    let fake = trustee::FakeTrustee::default();
    let dir = tempfile::tempdir().unwrap();
    let c = reqwest::Client::new();
    let (url, task, up) = authority(&fake, dir.path(), 10, 10.0, true).await;
    let bundle: Value = c
        .post(format!("{url}/unc/v0/accounts/account/account-key"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    task.abort();
    up.abort();
    std::fs::write(
        dir.path().join("account.json"),
        serde_json::to_vec(&bundle).unwrap(),
    )
    .unwrap();
    fake.resources
        .lock()
        .unwrap()
        .remove("account/account-key/index");
    let slot = fake.resources.lock().unwrap()["account/account-key/current"].clone();
    let (upstream, up) = fake.start().await;
    let a = Authority::new(Config {
        upstream,
        admin_token: zeroize::Zeroizing::new(fake.admin_token.clone()),
        signing_key: fake.anchor.clone(),
        state_dir: dir.path().into(),
        provision_allow_cidr: vec![],
        trusted_proxy_cidr: vec![],
        provision_rate: 0.0,
        max_accounts: 0,
    })
    .unwrap();
    let before = fake.upload_count.load(SeqCst);
    fake.fail_upload.store(true, SeqCst);
    assert!(a.initialize().await.is_err());
    assert!(!fake
        .resources
        .lock()
        .unwrap()
        .contains_key("account/account-key/index"));
    fake.fail_upload.store(false, SeqCst);
    assert_eq!(a.initialize().await.unwrap(), 1);
    assert_eq!(fake.upload_count.load(SeqCst), before + 2);
    assert_eq!(
        fake.resources.lock().unwrap()["account/account-key/current"],
        slot
    );
    let before = fake.upload_count.load(SeqCst);
    assert_eq!(a.initialize().await.unwrap(), 1);
    assert_eq!(fake.upload_count.load(SeqCst), before);
    assert_public_state(&disk_image(dir.path()), &fake.resources.lock().unwrap());
    // Signed material is verified before any resource can be republished.
    let mut state: Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("account.json")).unwrap()).unwrap();
    state["generations"][0]["publicKey"] = json!("corrupt");
    state["indexPublishedRevision"] = json!(0);
    std::fs::write(
        dir.path().join("account.json"),
        serde_json::to_vec(&state).unwrap(),
    )
    .unwrap();
    assert!(a.initialize().await.is_err());
    assert_eq!(fake.upload_count.load(SeqCst), before);
    up.abort();
}
