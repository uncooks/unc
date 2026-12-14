//! Local software KBS fixture. Never use its synthetic keys outside tests.
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use unc_runtime::kbs::envelope;
#[derive(Clone)]
struct Mock {
    account_id: String,
    api_key: String,
    generation: Arc<AtomicUsize>,
    first_generation: Arc<AtomicUsize>,
    tokens: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}
async fn auth() -> impl IntoResponse {
    (
        [(
            header::SET_COOKIE,
            "kbs-session-id=fixture; Path=/api/kbs/v0; HttpOnly",
        )],
        Json(json!({"nonce":envelope::encode(&[7;32]),"extra-params":""})),
    )
}
async fn attest(
    State(state): State<Mock>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if headers.get(header::COOKIE).and_then(|v| v.to_str().ok()) != Some("kbs-session-id=fixture")
        || body["tee-evidence"]["apiKey"] != state.api_key
        || body["tee-evidence"]["nonce"] != envelope::encode(&[7; 32])
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"unauthorized"})),
        );
    }
    let Some(public) = body["tee-pubkey"]["x"]
        .as_str()
        .and_then(|s| envelope::decode(s).ok())
    else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"unauthorized"})),
        );
    };
    let claims = json!({"sub":body["tee-evidence"]["runtimeId"],"exp":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()+86400,"cnf":{"x25519":body["tee-pubkey"]["x"]},"generation":state.generation.load(Ordering::SeqCst)});
    let token = format!(
        "e30.{}.fixture",
        envelope::encode(&serde_json::to_vec(&claims).unwrap())
    );
    state.tokens.lock().unwrap().insert(token.clone(), public);
    (
        StatusCode::OK,
        Json(json!({"token":token,"accountId":state.account_id})),
    )
}
async fn resource(
    State(state): State<Mock>,
    Path(account): Path<String>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let Some(public) = state.tokens.lock().unwrap().get(token).cloned() else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"unauthorized"})),
        );
    };
    if state.account_id != account {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"unauthorized"})),
        );
    }
    let mut keys = vec![];
    let generation = state.generation.load(Ordering::SeqCst);
    for g in state.first_generation.load(Ordering::SeqCst)..=generation {
        let private = [42u8.wrapping_add(g as u8); 32];
        let kid = format!("fixture-key-{g}");
        let (enc, ct) =
            envelope::seal(&public, &private, envelope::RELEASE_INFO, kid.as_bytes()).unwrap();
        keys.push(json!({"kid":kid,"status":if g==generation {"active"} else {"retiring"},"publicKey":envelope::encode(&envelope::public_key(&private).unwrap()),"enc":enc,"ct":ct}));
    }
    (
        StatusCode::OK,
        Json(json!({"accountId":account,"keys":keys})),
    )
}
async fn rotate(State(state): State<Mock>) -> Json<Value> {
    Json(json!({"generation":state.generation.fetch_add(1,Ordering::SeqCst)+1}))
}
async fn retire(State(state): State<Mock>) -> Json<Value> {
    let generation = state.generation.load(Ordering::SeqCst);
    state.first_generation.store(generation, Ordering::SeqCst);
    Json(json!({"generation":generation}))
}
#[tokio::main]
async fn main() {
    #[derive(clap::Parser)]
    struct Args {
        #[arg(long, default_value = "127.0.0.1:0")]
        listen: String,
        /// Account for which the mock admits runtimes and releases keys.
        #[arg(long, default_value = "fixture-account")]
        account_id: String,
        #[arg(long, default_value = "test-api-key")]
        api_key: String,
    }
    let args = <Args as clap::Parser>::parse();
    let listener = tokio::net::TcpListener::bind(args.listen).await.unwrap();
    println!("http://{}", listener.local_addr().unwrap());
    let state = Mock {
        account_id: args.account_id,
        api_key: args.api_key,
        generation: Arc::new(AtomicUsize::new(0)),
        first_generation: Arc::new(AtomicUsize::new(0)),
        tokens: Arc::new(Mutex::new(HashMap::new())),
    };
    let router = Router::new()
        .route("/api/kbs/v0/auth", post(auth))
        .route("/api/kbs/v0/attest", post(attest))
        .route(
            "/api/kbs/v0/resource/{account}/account-key/current",
            get(resource),
        )
        .route("/rotate", post(rotate))
        .route("/retire", post(retire))
        .with_state(state);
    axum::serve(listener, router).await.unwrap();
}
