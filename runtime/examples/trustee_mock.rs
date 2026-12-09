//! Protocol-real hardened bootstrap fixture. Keys and credentials are test-only.
#[path = "../tests/support/trustee.rs"]
mod trustee;
use axum::{extract::State, http::StatusCode, routing::post, Json};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
async fn launch(
    State(fake): State<trustee::FakeTrustee>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    if body["runtimeId"] != "root-test" || body["apiKey"] != "test-api-key" {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let init = body["initData"].as_str().ok_or(StatusCode::BAD_REQUEST)?;
    let data = STANDARD
        .decode(body["reportData"].as_str().ok_or(StatusCode::BAD_REQUEST)?)
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    if !(32..=64).contains(&data.len())
        || body["teePublicKey"]["kty"] != "EC"
        || body["teePublicKey"]["crv"] != "P-256"
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(Json(
        json!({"evidence":trustee::make_quote(&fake.launch_key,&data,init.as_bytes())}),
    ))
}
#[tokio::main]
async fn main() {
    let fake = trustee::FakeTrustee::default();
    fake.force_resource_reattest
        .store(true, std::sync::atomic::Ordering::SeqCst);
    fake.seed_account_key("fixture-account", "fixture-key-0", &[42; 32]);
    let router = fake.router().merge(
        axum::Router::new()
            .route("/api/kbs/v0/launch-statement", post(launch))
            .with_state(fake),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    println!("http://{}", listener.local_addr().unwrap());
    axum::serve(listener, router).await.unwrap();
}
