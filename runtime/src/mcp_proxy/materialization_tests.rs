use super::*;
use crate::materialization::{Execution, MaterializationContext, META_KEY};
use serde_json::json;

fn context() -> (tempfile::TempDir, MaterializationContext) {
    let dir = tempfile::tempdir().unwrap();
    let root = crate::safe_remove::PinnedRoot::admit(&dir.path().join("agents/7"), true).unwrap();
    let private =
        crate::safe_remove::PinnedRoot::admit(&dir.path().join("runtime/7"), true).unwrap();
    let context = MaterializationContext::new(
        Execution {
            agent_id: 7,
            execution_generation: 3,
            spawn_incarnation_id: uuid::Uuid::new_v4(),
        },
        root,
        private,
    );
    (dir, context)
}
async fn start(context: &MaterializationContext, app: Router) -> (McpProxy, JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: origin,
        session_token: "session".into(),
        agent_id: AgentId::new("7"),
        agent_root: Some(context.root.clone()),
        materialization: Some(context.clone()),
        repository_flush: None,
    })
    .await
    .unwrap();
    (proxy, server)
}
fn call(proxy: &McpProxy, path: &str) -> reqwest::RequestBuilder {
    tool_call(proxy, path, "read", json!({"ref":"unc://project/task/1"}))
}
fn tool_call(
    proxy: &McpProxy,
    path: &str,
    name: &str,
    arguments: Value,
) -> reqwest::RequestBuilder {
    reqwest::Client::new().post(format!("http://127.0.0.1:{}{path}",proxy.port))
        .bearer_auth(proxy.agent_token())
        .json(&json!({"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":name,"arguments":arguments}}))
}
#[tokio::test]
async fn json_without_descriptor_is_byte_identical() {
    let (_dir, context) = context();
    let original = b"{ \"jsonrpc\": \"2.0\", \"id\":42, \"result\":{\"content\": []} }";
    let app = Router::new().fallback(move || async {
        (
            [
                ("content-type", "application/json; charset=utf-8"),
                ("mcp-session-id", "kept"),
            ],
            original.as_slice(),
        )
    });
    let (proxy, server) = start(&context, app).await;
    let response = call(&proxy, "/mcp").send().await.unwrap();
    assert_eq!(response.headers()["mcp-session-id"], "kept");
    assert_eq!(response.bytes().await.unwrap().as_ref(), original);
    proxy.shutdown().await;
    server.abort();
}
#[tokio::test]
async fn proxy_materializes_tagged_todo_get_and_converts_failures_to_tool_errors() {
    let (_dir, context) = context();
    let envelope = json!({"jsonrpc":"2.0","id":42,"result":{"content":[{"type":"text","text":"inline"}],"_meta":{META_KEY:{"v":1,"execution":{"agentId":7,"executionGeneration":3,"spawnIncarnationId":context.execution.spawn_incarnation_id},"uploads":[],"files":[{"relativePath":"unc/file.md","content":[{"t":"text","value":"body"}]}],"text":[{"t":"file","index":0}]},"other":true}}});
    let app = Router::new().fallback(move || {
        let envelope = envelope.clone();
        async move { axum::Json(envelope) }
    });
    let (proxy, server) = start(&context, app).await;
    let get_todo =
        || tool_call(&proxy, "/mcp", "get_todo", json!({"id": 8})).header("x-unc-client", "todos");
    let response: Value = get_todo().send().await.unwrap().json().await.unwrap();
    assert_eq!(
        response["result"]["content"][0]["text"],
        context.root.path().join("unc/file.md").to_str().unwrap()
    );
    assert_eq!(response["result"]["_meta"], json!({"other":true}));
    assert_eq!(
        std::fs::read(context.root.path().join("unc/file.md")).unwrap(),
        b"body"
    );
    context.retire().await;
    let response: Value = get_todo().send().await.unwrap().json().await.unwrap();
    assert_eq!(response["id"], 42);
    assert_eq!(response["result"]["isError"], true);
    let message = response["result"]["content"][0]["text"].as_str().unwrap();
    assert!(message.starts_with("Materialization failed: "), "{message}");
    assert!(serde_json::from_str::<Value>(message).is_err());
    assert!(response["result"].get("_meta").is_none());
    proxy.shutdown().await;
    server.abort();
}
#[tokio::test]
async fn unknown_custom_paths_are_refused_and_non_json_passes_through() {
    let (_dir, context) = context();
    let original = "{\"result\":{\"_meta\":{\"unc/runtime-materialization\":{}}}}";
    for content_type in ["text/plain", "application/json"] {
        let app = Router::new()
            .fallback(move || async move { ([("content-type", content_type)], original) });
        let (proxy, server) = start(&context, app).await;
        let path = if content_type == "application/json" {
            "/api/mcp-proxy/custom"
        } else {
            "/mcp"
        };
        let response = call(&proxy, path).send().await.unwrap();
        if content_type == "application/json" {
            assert_eq!(response.status(), 404);
        } else {
            assert_eq!(response.text().await.unwrap(), original);
        }
        assert!(!context.root.path().join("unc").exists());
        proxy.shutdown().await;
        server.abort();
    }
}
#[tokio::test]
async fn sse_first_event_arrives_while_stream_remains_open() {
    let (_dir, context) = context();
    let app = Router::new().fallback(|| async {
        let head = futures_util::stream::once(async {
            Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"data: live\n\n"))
        });
        let stream = head.chain(futures_util::stream::pending());
        (
            [("content-type", "text/event-stream")],
            Body::from_stream(stream),
        )
    });
    let (proxy, server) = start(&context, app).await;
    // Both the long-lived GET channel and a tools/call SSE response stay streaming.
    for get in [true, false] {
        let request = if get {
            reqwest::Client::new()
                .get(format!("http://127.0.0.1:{}/mcp", proxy.port))
                .bearer_auth(proxy.agent_token())
        } else {
            call(&proxy, "/mcp")
        };
        let response = request.send().await.unwrap();
        let mut stream = response.bytes_stream();
        let head = tokio::time::timeout(Duration::from_secs(2), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(head.as_ref(), b"data: live\n\n");
        assert!(
            tokio::time::timeout(Duration::from_millis(20), stream.next())
                .await
                .is_err()
        );
        drop(stream);
    }
    proxy.shutdown().await;
    server.abort();
}
#[tokio::test]
async fn response_cap_is_incremental_without_content_length() {
    let (_dir, context) = context();
    let app = Router::new().fallback(|| async {
        let chunk = axum::body::Bytes::from(vec![b' '; 1024 * 1024]);
        let stream = futures_util::stream::iter(
            (0..65).map(move |_| Ok::<_, std::io::Error>(chunk.clone())),
        );
        (
            [("content-type", "application/json")],
            Body::from_stream(stream),
        )
    });
    let (proxy, server) = start(&context, app).await;
    let response: Value = call(&proxy, "/mcp")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(response["id"], 42);
    assert_eq!(response["result"]["isError"], true);
    assert!(response["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("64 MiB"));
    proxy.shutdown().await;
    server.abort();
}
