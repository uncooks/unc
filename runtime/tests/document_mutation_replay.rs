use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Router;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use unc_runtime::document_mutation::{
    NormalizedDocumentMutationRequest, PendingMutationError, PendingMutationLock,
    DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME, DOCUMENT_INVOCATION_HEADER,
};
use unc_runtime::mcp_proxy::{McpProxy, McpProxyConfig};
use unc_runtime::types::AgentId;

#[derive(Default)]
struct UpstreamState {
    requests: usize,
    logical_mutations: HashSet<String>,
    leaked_private_header: bool,
}

async fn upstream(
    State(state): State<Arc<Mutex<UpstreamState>>>,
    headers: HeaderMap,
    _body: Body,
) -> impl IntoResponse {
    let call_id = headers
        .get("x-unc-mcp-call-id")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let mut state = state.lock().await;
    state.requests += 1;
    state.logical_mutations.insert(call_id.clone());
    state.leaked_private_header |= headers.contains_key(DOCUMENT_INVOCATION_HEADER);
    assert_eq!(
        headers
            .get(DOCUMENT_CLIENT_HEADER)
            .and_then(|value| value.to_str().ok()),
        Some(DOCUMENT_CLIENT_NAME)
    );
    (
        StatusCode::OK,
        [("content-type", "application/json")],
        json!({ "jsonrpc": "2.0", "id": 1, "result": { "callId": call_id } }).to_string(),
    )
}

async fn dispatch(
    client: &reqwest::Client,
    proxy: &McpProxy,
    jsonrpc_id: Value,
    invocation_id: uuid::Uuid,
    request: &NormalizedDocumentMutationRequest,
) -> reqwest::Response {
    client
        .post(format!("http://127.0.0.1:{}{}", proxy.port, request.path))
        .bearer_auth(proxy.agent_token())
        .header(DOCUMENT_CLIENT_HEADER, DOCUMENT_CLIENT_NAME)
        .header(DOCUMENT_INVOCATION_HEADER, invocation_id.to_string())
        .json(&json!({
            "jsonrpc": "2.0",
            "id": jsonrpc_id,
            "method": "tools/call",
            "params": { "name": request.tool, "arguments": request.arguments },
        }))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn crash_after_delivered_response_replays_one_logical_mutation() {
    let state = Arc::new(Mutex::new(UpstreamState::default()));
    let app = Router::new().fallback(upstream).with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://{address}"),
        session_token: "runtime-token".to_string(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let requested = NormalizedDocumentMutationRequest::new(
        "/mcp",
        "update_document",
        json!({ "ref": "unc://project/document/1-1", "body": "first" }),
    );

    let lock = PendingMutationLock::acquire(scratch.path()).unwrap();
    let pending = lock.prepare(requested.clone()).unwrap();
    assert!(matches!(
        PendingMutationLock::acquire(scratch.path()),
        Err(PendingMutationError::Busy)
    ));
    assert_eq!(
        state.lock().await.requests,
        0,
        "the lock loser sends no HTTP"
    );

    let client = reqwest::Client::new();
    let first = dispatch(
        &client,
        &proxy,
        json!(1),
        pending.envelope.invocation_id,
        &pending.envelope.request,
    )
    .await;
    assert_eq!(first.status(), StatusCode::OK);
    first.bytes().await.unwrap();
    drop(lock); // Simulated crash before the conclusive response clears state.

    let replay_lock = PendingMutationLock::acquire(scratch.path()).unwrap();
    let changed = NormalizedDocumentMutationRequest::new(
        "/mcp",
        "update_document",
        json!({ "ref": "unc://project/document/1-1", "body": "changed" }),
    );
    let replay = replay_lock.prepare(changed).unwrap();
    assert!(replay.replaying);
    assert_eq!(replay.envelope.request, requested);
    let second = dispatch(
        &client,
        &proxy,
        json!(99),
        replay.envelope.invocation_id,
        &replay.envelope.request,
    )
    .await;
    assert_eq!(second.status(), StatusCode::OK);
    second.bytes().await.unwrap();
    replay_lock.complete(&replay.envelope).unwrap();

    let observed = state.lock().await;
    assert_eq!(observed.requests, 2);
    assert_eq!(observed.logical_mutations.len(), 1);
    assert!(!observed.leaked_private_header);
    drop(observed);
    proxy.shutdown().await;
    server.abort();
}
