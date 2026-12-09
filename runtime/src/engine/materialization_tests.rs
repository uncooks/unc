use super::*;
use crate::materialization::{process_response, Execution, MaterializationContext, META_KEY};
use crate::mcp_proxy::McpProxyConfig;
use serde_json::{json, Value};

fn context(engine: &RuntimeEngine, incarnation: uuid::Uuid) -> MaterializationContext {
    let id = AgentId::new("7");
    MaterializationContext::new(
        Execution {
            agent_id: 7,
            execution_generation: 3,
            spawn_incarnation_id: incarnation,
        },
        engine.pin_agent_root_for_spawn(&id).unwrap().0,
        engine.pin_runtime_root_for_proxy(&id).unwrap().0,
    )
}
fn response(context: &MaterializationContext, uploads: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"inline"}],"_meta":{META_KEY:{"v":1,"execution":{"agentId":7,"executionGeneration":3,"spawnIncarnationId":context.execution.spawn_incarnation_id},"uploads":uploads,"files":[{"relativePath":"unc/file.md","content":[{"t":"text","value":"complete"}]}],"text":[{"t":"file","index":0}]}}}})).unwrap()
}
async fn proxy(context: &MaterializationContext, origin: &str) -> McpProxy {
    McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: origin.into(),
        session_token: "test".into(),
        agent_id: AgentId::new("7"),
        agent_root: Some(context.root.clone()),
        materialization: Some(context.clone()),
        created_agent_root: false,
        repository_flush: None,
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn materialization_replacement_retires_delayed_old_http_response_before_writes() {
    use axum::{
        routing::{get, post},
        Router,
    };
    let repos = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    let old = context(&engine, uuid::Uuid::new_v4());
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let body = response(
        &old,
        json!([{"uploadId":"u","filename":"a","url":format!("{origin}/upload"),"sizeBytes":4,"projectSlug":"unc","taskNumber":1}]),
    );
    let app = Router::new()
        .route(
            "/mcp",
            post(move || {
                let body = body.clone();
                async move { ([("content-type", "application/json")], body) }
            }),
        )
        .route(
            "/upload",
            get({
                let started = started.clone();
                let release = release.clone();
                move || {
                    let started = started.clone();
                    let release = release.clone();
                    async move {
                        started.notify_one();
                        release.notified().await;
                        "data"
                    }
                }
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let old_proxy = proxy(&old, &origin).await;
    let client = reqwest::Client::new();
    let request = client.post(format!("http://127.0.0.1:{}/mcp", old_proxy.port)).bearer_auth(old_proxy.agent_token()).json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read","arguments":{}}}));
    engine
        .register_mcp_proxy(AgentId::new("7"), old_proxy)
        .await;
    let old_claim = McpProxyClaim::capture(engine.mcp_proxies.clone(), AgentId::new("7")).await;
    let pending =
        tokio::spawn(async move { request.send().await.unwrap().json::<Value>().await.unwrap() });
    started.notified().await;
    let replacement = context(&engine, uuid::Uuid::new_v4());
    assert_eq!(
        old.execution.execution_generation,
        replacement.execution.execution_generation
    );
    assert_eq!(
        old.root.identity().unwrap(),
        replacement.root.identity().unwrap()
    );
    let replacement_proxy = proxy(&replacement, &origin).await;
    let replacement_port = replacement_proxy.port;
    engine
        .register_mcp_proxy(AgentId::new("7"), replacement_proxy)
        .await;
    release.notify_one();
    let failed = pending.await.unwrap();
    assert_eq!(failed["id"], 1);
    assert_eq!(failed["result"]["isError"], true);
    assert!(failed["result"]["_meta"].is_null());
    assert!(failed["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("retired"));
    assert!(!old.root.path().join("unc").exists());
    assert_eq!(
        std::fs::read_dir(repos.path().join("runtime/7"))
            .unwrap()
            .count(),
        0
    );
    old_claim.shutdown().await;
    assert_eq!(
        engine.mcp_proxy_port(&AgentId::new("7")).await,
        Some(replacement_port)
    );
    process_response(Some(&replacement), response(&replacement, json!([])))
        .await
        .unwrap();
    assert_eq!(
        std::fs::read(replacement.root.path().join("unc/file.md")).unwrap(),
        b"complete"
    );
    engine.stop_mcp_proxy_for_agent(&AgentId::new("7")).await;
    server.abort();
}

#[tokio::test]
async fn materialization_exit_claim_and_stop_agent_retire_before_returning() {
    let repos = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    let id = AgentId::new("7");
    let exited = context(&engine, uuid::Uuid::new_v4());
    engine
        .register_mcp_proxy(id.clone(), proxy(&exited, "http://127.0.0.1:1").await)
        .await;
    let claim = McpProxyClaim::capture(engine.mcp_proxies.clone(), id.clone()).await;
    // This is the claim shutdown invoked by both HTTP and PTY terminal paths.
    claim.shutdown().await;
    assert!(
        process_response(Some(&exited), response(&exited, json!([])))
            .await
            .is_err()
    );
    let stopped = context(&engine, uuid::Uuid::new_v4());
    engine
        .register_mcp_proxy(id.clone(), proxy(&stopped, "http://127.0.0.1:1").await)
        .await;
    engine
        .install_exact_agent_for_test(id.clone(), 3, stopped.execution.spawn_incarnation_id)
        .await;
    {
        let mut agents = engine.agents.write().await;
        let handle = agents.get_mut(&id).unwrap();
        handle.join.abort();
        let (tx, rx) = mpsc::unbounded_channel();
        drop(rx);
        handle.tx = tx;
    }
    engine
        .handle_command(Command::StopAgent {
            agent_id: id.clone(),
            reason: None,
            keep_worktree: true,
            expected_execution_generation: Some(3),
            expected_spawn_incarnation_id: Some(stopped.execution.spawn_incarnation_id),
        })
        .await
        .unwrap();
    assert!(
        process_response(Some(&stopped), response(&stopped, json!([])))
            .await
            .is_err()
    );
    assert!(!stopped.root.path().join("unc").exists());
}

#[tokio::test]
async fn write_agent_files_fences_execution_and_returns_paths_after_publication() {
    let repos = tempfile::tempdir().unwrap();
    let engine = RuntimeEngine::new().with_repos_dir(Some(repos.path().into()));
    let id = AgentId::new("7");
    let incarnation = uuid::Uuid::new_v4();
    engine
        .install_exact_agent_for_test(id.clone(), 3, incarnation)
        .await;
    let root = engine
        .agent_root_for_execution(&id, 3, incarnation)
        .await
        .unwrap();
    let command = |generation, incarnation| Command::WriteAgentFiles {
        agent_id: id.clone(),
        project_slug: "unc".into(),
        expected_execution_generation: generation,
        expected_spawn_incarnation_id: incarnation,
        // ACK order is request order, independent of publication order.
        files: vec![
            crate::types::AgentFile {
                relative_path: "unc/mem/.42.md.version".into(),
                content: "sAb.7".into(),
            },
            crate::types::AgentFile {
                relative_path: "unc/mem/42.md".into(),
                content: "conflict".into(),
            },
        ],
    };
    for invalid in [command(2, incarnation), command(3, uuid::Uuid::new_v4())] {
        assert!(engine.handle_command(invalid).await.is_err());
        assert!(!root.path().join("unc").exists());
    }
    let result = engine
        .handle_command(command(3, incarnation))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        result,
        json!({"files":[
            {"relativePath":"unc/mem/.42.md.version","path":root.path().join("unc/mem/.42.md.version")},
            {"relativePath":"unc/mem/42.md","path":root.path().join("unc/mem/42.md")}
        ]})
    );
    assert_eq!(
        std::fs::read_to_string(root.path().join("unc/mem/42.md")).unwrap(),
        "conflict"
    );
    assert_eq!(
        std::fs::read_to_string(root.path().join("unc/mem/.42.md.version")).unwrap(),
        "sAb.7"
    );
    std::fs::remove_file(root.path().join("unc/mem/.42.md.version")).unwrap();
    std::fs::create_dir(root.path().join("unc/mem/.42.md.version")).unwrap();
    assert!(engine
        .handle_command(command(3, incarnation))
        .await
        .is_err());
    assert_eq!(
        std::fs::read_to_string(root.path().join("unc/mem/42.md")).unwrap(),
        "conflict"
    );
    engine
        .agents
        .write()
        .await
        .remove(&id)
        .unwrap()
        .join
        .abort();
}
