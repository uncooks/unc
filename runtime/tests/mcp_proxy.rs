use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::IntoResponse;
use axum::Router;
use serde_json::json;
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use unc_runtime::mcp_proxy::{McpProxy, McpProxyClaim, McpProxyConfig, McpProxyRegistry};
use unc_runtime::types::AgentId;

/// Captured request from the mock control plane.
#[derive(Debug, Clone)]
struct CapturedRequest {
    method: String,
    path: String,
    auth_header: Option<String>,
    auth_header_count: usize,
    content_type: Option<String>,
    mcp_session_id: Option<String>,
    body: Vec<u8>,
}

#[derive(Clone)]
struct MockState {
    captured: Arc<Mutex<Vec<CapturedRequest>>>,
    response_body: String,
    response_status: u16,
}

/// A client that presents `proxy`'s bearer on every request.
fn client_for(proxy: &McpProxy) -> reqwest::Client {
    let mut headers = reqwest::header::HeaderMap::new();
    for (name, value) in proxy.agent_facing_headers() {
        headers.insert(
            reqwest::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
            reqwest::header::HeaderValue::from_str(&value).unwrap(),
        );
    }
    reqwest::Client::builder()
        .default_headers(headers)
        .build()
        .unwrap()
}

async fn mock_mcp_handler(
    State(state): State<MockState>,
    method: Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Body,
) -> impl IntoResponse {
    let body_bytes = axum::body::to_bytes(body, 16 * 1024 * 1024)
        .await
        .unwrap_or_default();

    let captured = CapturedRequest {
        method: method.to_string(),
        path: uri
            .path_and_query()
            .map(|pq| pq.as_str().to_string())
            .unwrap_or_else(|| uri.path().to_string()),
        auth_header: headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .map(String::from),
        auth_header_count: headers.get_all("authorization").iter().count(),
        content_type: headers
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(String::from),
        mcp_session_id: headers
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(String::from),
        body: body_bytes.to_vec(),
    };

    state.captured.lock().await.push(captured);

    let status = StatusCode::from_u16(state.response_status).unwrap_or(StatusCode::OK);
    (
        status,
        [("content-type", "application/json")],
        state.response_body.clone(),
    )
}

/// Start a mock MCP control plane server. Returns (port, captured_requests, shutdown_tx).
async fn start_mock_control_plane(
    response_body: &str,
    response_status: u16,
) -> (
    u16,
    Arc<Mutex<Vec<CapturedRequest>>>,
    tokio::sync::watch::Sender<bool>,
) {
    let captured = Arc::new(Mutex::new(Vec::new()));
    let state = MockState {
        captured: captured.clone(),
        response_body: response_body.to_string(),
        response_status,
    };

    let app = Router::new().fallback(mock_mcp_handler).with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    tokio::spawn(async move {
        let mut rx = shutdown_rx;
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.wait_for(|v| *v).await;
            })
            .await
            .ok();
    });

    // Give the server a moment to bind.
    tokio::time::sleep(Duration::from_millis(50)).await;

    (port, captured, shutdown_tx)
}

#[tokio::test]
async fn proxy_forwards_request_with_bearer_auth() {
    let response_json = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#;
    let (mock_port, captured, mock_shutdown) = start_mock_control_plane(response_json, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "test-jwt-token-abc".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    // Send a request to the proxy.
    let client = client_for(&proxy);
    let body = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#;
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    let resp_body = resp.text().await.unwrap();
    assert_eq!(resp_body, response_json);

    // Verify the mock received the right auth header and body.
    let reqs = captured.lock().await;
    assert_eq!(reqs.len(), 1);
    assert_eq!(
        reqs[0].auth_header.as_deref(),
        Some("Bearer test-jwt-token-abc")
    );
    assert_eq!(reqs[0].content_type.as_deref(), Some("application/json"));
    assert_eq!(reqs[0].body, body.as_bytes());
    assert_eq!(reqs[0].method, "POST");
    // Path is preserved end-to-end: agent hit the proxy at `/mcp`, upstream sees `/mcp`.
    assert_eq!(reqs[0].path, "/mcp");

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

/// The agent CLI sends the proxy bearer its MCP config carries. The upstream
/// sees only the agent's own session token.
#[tokio::test]
async fn proxy_replaces_agent_bearer_with_session_token() {
    let response_json = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#;
    let (mock_port, captured, mock_shutdown) = start_mock_control_plane(response_json, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "test-jwt-token-abc".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let resp = client_for(&proxy)
        .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let reqs = captured.lock().await;
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].auth_header_count, 1);
    assert_eq!(
        reqs[0].auth_header.as_deref(),
        Some("Bearer test-jwt-token-abc")
    );

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

/// OAuth metadata probes get a JSON 404 from the proxy itself. Forwarded, they
/// reach the control plane's HTML app shell and fail as a JSON parse error.
#[tokio::test]
async fn proxy_answers_well_known_locally() {
    let (mock_port, captured, mock_shutdown) = start_mock_control_plane("<html></html>", 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "test-jwt-token-abc".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let client = reqwest::Client::new();
    for path in [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource/mcp",
    ] {
        let resp = client
            .get(format!("http://127.0.0.1:{}{path}", proxy.port))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "{path}");
        assert_eq!(
            resp.headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("application/json"),
            "{path}"
        );
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_eq!(body["error"], "not_found", "{path}");
    }
    assert!(captured.lock().await.is_empty());

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn proxy_refuses_unconfigured_custom_paths() {
    // Custom integrations require a configured local upstream route.
    let response_json = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#;
    let (mock_port, captured, mock_shutdown) = start_mock_control_plane(response_json, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-custom".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let proxy_url = format!(
        "http://127.0.0.1:{}/api/mcp-proxy/srv_abc123?cursor=7",
        proxy.port
    );
    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);

    assert!(captured.lock().await.is_empty());

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn proxy_forwards_mcp_headers() {
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(r#"{"ok":true}"#, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-123".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .header("mcp-session-id", "session-xyz")
        .body("{}")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);

    let reqs = captured.lock().await;
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0].mcp_session_id.as_deref(), Some("session-xyz"));

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn proxy_shutdown_stops_accepting() {
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(r#"{"ok":true}"#, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-456".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let port = proxy.port;
    let url = format!("http://127.0.0.1:{port}/mcp");

    // While running, an authorized request reaches the mock control plane.
    let resp = client_for(&proxy)
        .post(&url)
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    assert_eq!(captured.lock().await.len(), 1);

    // A fresh client with the same bearer, so no pooled connection is reused.
    let after_shutdown = client_for(&proxy);
    proxy.shutdown().await;

    // Tests in this binary run in parallel and each binds 127.0.0.1:0, so the
    // freed port can already belong to another test's listener. A connection
    // error is the usual outcome. A response is allowed only if it did not
    // come through this proxy, which would have forwarded it to the mock.
    let result = after_shutdown
        .post(&url)
        .timeout(Duration::from_secs(1))
        .body("{}")
        .send()
        .await;
    assert_eq!(
        captured.lock().await.len(),
        1,
        "request after shutdown was forwarded by the proxy: {result:?}"
    );

    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn proxy_handles_concurrent_requests() {
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(r#"{"result":"ok"}"#, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-concurrent".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);
    let client = client_for(&proxy);

    // Fire 5 requests concurrently.
    let mut handles = Vec::new();
    for i in 0..5 {
        let url = proxy_url.clone();
        let c = client.clone();
        handles.push(tokio::spawn(async move {
            let body = format!(r#"{{"id":{i}}}"#);
            let resp = c
                .post(&url)
                .header("content-type", "application/json")
                .body(body)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), 200);
        }));
    }

    for h in handles {
        h.await.unwrap();
    }

    let reqs = captured.lock().await;
    assert_eq!(reqs.len(), 5);
    // All should have the auth header.
    for req in reqs.iter() {
        assert_eq!(req.auth_header.as_deref(), Some("Bearer tok-concurrent"));
    }

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

// ---------------------------------------------------------------------------
// submit_plan file-path interception (end-to-end)
// ---------------------------------------------------------------------------

async fn write_plan_file(content: &str) -> NamedTempFile {
    let f = NamedTempFile::new().unwrap();
    let mut h = tokio::fs::File::create(f.path()).await.unwrap();
    h.write_all(content.as_bytes()).await.unwrap();
    h.flush().await.unwrap();
    f
}

#[tokio::test]
async fn submit_plan_injects_file_content_before_forwarding() {
    let upstream_response = r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true,"approval_status":"pending","plan_id":"01ABC"}}"#;
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(upstream_response, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-plan".into(),
        agent_id: AgentId::new("1"),
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
        agent_root: Some(
            unc_runtime::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                .unwrap(),
        ),
    })
    .await
    .unwrap();
    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let plan_text = "# Plan\n\nBuild the thing.\n";
    let plan_file = write_plan_file(plan_text).await;
    let plan_path = plan_file.path().to_string_lossy().to_string();

    let request_body = json!({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "tools/call",
        "params": { "name": "submit_plan", "arguments": { "path": plan_path } },
    });

    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&request_body).unwrap())
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), upstream_response);

    let reqs = captured.lock().await;
    assert_eq!(
        reqs.len(),
        1,
        "upstream should have received exactly one request"
    );
    let forwarded: serde_json::Value = serde_json::from_slice(&reqs[0].body).unwrap();
    let args = forwarded
        .pointer("/params/arguments")
        .and_then(serde_json::Value::as_object)
        .expect("arguments object");
    // The proxy overwrites `path` in place with the file contents, so the
    // server receives a single field whose value is the plan markdown.
    assert_eq!(
        args.get("path").and_then(serde_json::Value::as_str),
        Some(plan_text),
    );
    assert!(!args.contains_key("content"));

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn submit_plan_short_circuits_on_missing_file() {
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(r#"{"should":"not-reach"}"#, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-missing".into(),
        agent_id: AgentId::new("1"),
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
        agent_root: Some(
            unc_runtime::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                .unwrap(),
        ),
    })
    .await
    .unwrap();
    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let request_body = json!({
        "jsonrpc": "2.0",
        "id": 99,
        "method": "tools/call",
        "params": {
            "name": "submit_plan",
            "arguments": { "path": "/tmp/__unc_nonexistent_plan_path__.md" },
        },
    });

    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&request_body).unwrap())
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    let parsed: serde_json::Value = serde_json::from_str(&resp.text().await.unwrap()).unwrap();
    assert_eq!(parsed["id"], json!(99));
    assert_eq!(parsed["result"]["isError"], json!(true));
    let msg = parsed["result"]["content"][0]["text"].as_str().unwrap();
    assert!(msg.contains("Cannot open"), "got: {msg}");

    // Upstream must not have been contacted.
    let reqs = captured.lock().await;
    assert!(
        reqs.is_empty(),
        "upstream should not have been contacted on missing file"
    );

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn replaced_agent_root_never_forwards_file_input() {
    for symlink in [true, false] {
        let repos = tempfile::tempdir().unwrap();
        let agents = repos.path().join("agents");
        std::fs::create_dir(&agents).unwrap();
        let root = unc_runtime::safe_remove::PinnedRoot::admit(&agents, false)
            .unwrap()
            .child(std::path::Path::new("1"), true)
            .unwrap();
        let private = repos.path().join("runtime/1");
        std::fs::create_dir_all(&private).unwrap();
        std::fs::write(private.join(".mcp.json"), b"secret").unwrap();
        let (port, captured, shutdown) =
            start_mock_control_plane(r#"{"should":"not-reach"}"#, 200).await;
        let proxy = McpProxy::start(McpProxyConfig {
            direct: None,
            upstream_origin: format!("http://127.0.0.1:{port}"),
            session_token: "token".into(),
            agent_id: AgentId::new("1"),
            agent_root: Some(root.clone()),
            materialization: None,
            created_agent_root: false,
            repository_flush: None,
        })
        .await
        .unwrap();
        std::fs::rename(root.path(), agents.join("old")).unwrap();
        if symlink {
            std::os::unix::fs::symlink(&private, root.path()).unwrap();
        } else {
            std::fs::rename(&private, root.path()).unwrap();
        }
        let response = client_for(&proxy)
            .post(format!("http://127.0.0.1:{}/mcp", proxy.port))
            .json(&json!({
                "jsonrpc": "2.0", "id": 99, "method": "tools/call",
                "params": {"name": "create_task", "arguments": {
                    "content_path": "$UNC_AGENT_DIR/.mcp.json"
                }}
            }))
            .send()
            .await
            .unwrap();
        let body: serde_json::Value = response.json().await.unwrap();
        assert_eq!(body["result"]["isError"], true);
        assert!(captured.lock().await.is_empty());
        proxy.shutdown().await;
        let _ = shutdown.send(true);
    }
}

#[tokio::test]
async fn submit_plan_short_circuits_on_relative_path() {
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(r#"{"should":"not-reach"}"#, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-rel".into(),
        agent_id: AgentId::new("1"),
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
        agent_root: Some(
            unc_runtime::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                .unwrap(),
        ),
    })
    .await
    .unwrap();
    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let request_body = json!({
        "jsonrpc": "2.0",
        "id": 12,
        "method": "tools/call",
        "params": { "name": "submit_plan", "arguments": { "path": "plan.md" } },
    });

    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&request_body).unwrap())
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    let parsed: serde_json::Value = serde_json::from_str(&resp.text().await.unwrap()).unwrap();
    assert_eq!(parsed["result"]["isError"], json!(true));
    let msg = parsed["result"]["content"][0]["text"].as_str().unwrap();
    assert!(msg.contains("Cannot open"), "got: {msg}");

    let reqs = captured.lock().await;
    assert!(
        reqs.is_empty(),
        "upstream should not have been contacted on relative path"
    );

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn non_submit_plan_tool_call_passes_through_unchanged() {
    let upstream_response = r#"{"jsonrpc":"2.0","id":3,"result":{"tools":[]}}"#;
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(upstream_response, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-other".into(),
        agent_id: AgentId::new("1"),
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
        agent_root: Some(
            unc_runtime::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                .unwrap(),
        ),
    })
    .await
    .unwrap();
    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let request_body = json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": { "name": "get_task", "arguments": {} },
    });
    let request_bytes = serde_json::to_vec(&request_body).unwrap();

    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(request_bytes.clone())
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    assert_eq!(resp.text().await.unwrap(), upstream_response);

    let reqs = captured.lock().await;
    assert_eq!(reqs.len(), 1);
    assert_eq!(
        reqs[0].body, request_bytes,
        "non-submit_plan body should reach upstream byte-for-byte",
    );

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

#[tokio::test]
async fn submit_plan_short_circuits_on_empty_file() {
    let (mock_port, captured, mock_shutdown) =
        start_mock_control_plane(r#"{"should":"not-reach"}"#, 200).await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-empty".into(),
        agent_id: AgentId::new("1"),
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
        agent_root: Some(
            unc_runtime::safe_remove::PinnedRoot::admit(std::path::Path::new("/tmp"), false)
                .unwrap(),
        ),
    })
    .await
    .unwrap();
    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let plan_file = write_plan_file("   \n\n  \n").await;
    let plan_path = plan_file.path().to_string_lossy().to_string();

    let request_body = json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "tools/call",
        "params": { "name": "submit_plan", "arguments": { "path": plan_path } },
    });

    let client = client_for(&proxy);
    let resp = client
        .post(&proxy_url)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&request_body).unwrap())
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);
    let parsed: serde_json::Value = serde_json::from_str(&resp.text().await.unwrap()).unwrap();
    assert_eq!(parsed["result"]["isError"], json!(true));

    let reqs = captured.lock().await;
    assert!(
        reqs.is_empty(),
        "upstream should not have been contacted for empty plan"
    );

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

// ---------------------------------------------------------------------------
// SSE streaming and response header tests
// ---------------------------------------------------------------------------

async fn start_sse_mock() -> (u16, tokio::sync::watch::Sender<bool>) {
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

    let app = Router::new().fallback(sse_handler);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    tokio::spawn(async move {
        let mut rx = shutdown_rx;
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.wait_for(|v| *v).await;
            })
            .await
            .ok();
    });

    tokio::time::sleep(Duration::from_millis(50)).await;
    (port, shutdown_tx)
}

async fn sse_handler() -> impl IntoResponse {
    let stream = futures_util::stream::iter(vec![
        Ok::<_, std::io::Error>(axum::body::Bytes::from("event: message\ndata: chunk1\n\n")),
        Ok(axum::body::Bytes::from("event: message\ndata: chunk2\n\n")),
    ]);
    let body = Body::from_stream(stream);
    (
        StatusCode::OK,
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache"),
            ("mcp-session-id", "sess-42"),
            ("mcp-protocol-version", "2024-11-05"),
        ],
        body,
    )
}

#[tokio::test]
async fn proxy_streams_sse_and_forwards_response_headers() {
    let (mock_port, mock_shutdown) = start_sse_mock().await;

    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-sse".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap();

    let proxy_url = format!("http://127.0.0.1:{}/mcp", proxy.port);

    let client = client_for(&proxy);
    let resp = client
        .get(&proxy_url)
        .header("accept", "text/event-stream")
        .send()
        .await
        .unwrap();

    assert_eq!(resp.status(), 200);

    // Verify all response headers are forwarded.
    assert_eq!(
        resp.headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "text/event-stream"
    );
    assert_eq!(
        resp.headers()
            .get("mcp-session-id")
            .unwrap()
            .to_str()
            .unwrap(),
        "sess-42"
    );
    assert_eq!(
        resp.headers()
            .get("mcp-protocol-version")
            .unwrap()
            .to_str()
            .unwrap(),
        "2024-11-05"
    );
    assert_eq!(
        resp.headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap(),
        "no-cache"
    );

    // Verify the full SSE body streams through.
    let body = resp.text().await.unwrap();
    assert!(body.contains("data: chunk1"), "expected chunk1 in SSE body");
    assert!(body.contains("data: chunk2"), "expected chunk2 in SSE body");

    proxy.shutdown().await;
    let _ = mock_shutdown.send(true);
}

/// A manual Start (`respawnAgent`) stops a still-live agent and spawns its
/// replacement immediately, so the new proxy is registered under the same agent
/// id while the outgoing supervisor is still tearing down. That teardown must
/// not take the replacement's proxy with it — before claims it did, and the
/// fresh agent CLI came up against a dead port ("MCP unc reported failed: SSE
/// error: Unable to connect").
#[tokio::test]
async fn stale_claim_leaves_the_replacement_proxy_alone() {
    let (mock_port, _, mock_shutdown) = start_mock_control_plane(r#"{"ok":true}"#, 200).await;
    let config = || McpProxyConfig {
        direct: None,
        upstream_origin: format!("http://127.0.0.1:{mock_port}"),
        session_token: "tok-claim".into(),
        agent_id: AgentId::new("1"),
        agent_root: None,
        materialization: None,
        created_agent_root: false,
        repository_flush: None,
    };

    let registry: McpProxyRegistry = Arc::new(tokio::sync::RwLock::new(HashMap::new()));
    let agent = AgentId::new("7");

    let outgoing = McpProxy::start(config()).await.unwrap();
    registry.write().await.insert(agent.clone(), outgoing);
    let outgoing_claim = McpProxyClaim::capture(registry.clone(), agent.clone()).await;

    // Respawn: the replacement takes the outgoing proxy's place in the registry.
    let replacement = McpProxy::start(config()).await.unwrap();
    let replacement_port = replacement.port;
    let displaced = registry.write().await.insert(agent.clone(), replacement);
    displaced.unwrap().shutdown().await;

    // The outgoing supervisor now finishes its teardown — a no-op.
    outgoing_claim.shutdown().await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    assert!(
        registry.read().await.contains_key(&agent),
        "replacement proxy was unregistered by the outgoing incarnation"
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(1))
        .build()
        .unwrap();
    let resp = client
        .post(format!("http://127.0.0.1:{replacement_port}/mcp"))
        .body("{}")
        .send()
        .await;
    assert!(
        resp.is_ok(),
        "replacement proxy stopped accepting connections: {resp:?}"
    );

    // Its own claim still tears it down.
    let replacement_claim = McpProxyClaim::capture(registry.clone(), agent.clone()).await;
    replacement_claim.shutdown().await;
    assert!(registry.read().await.is_empty());

    let _ = mock_shutdown.send(true);
}
