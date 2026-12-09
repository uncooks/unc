//! Register the same incarnation-owned unc proxy that the WS spawn path creates.
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::mcp_proxy::{McpProxy, McpProxyConfig};
use unc_runtime::types::{AgentId, McpServerEntry};

pub async fn registered_unc(
    engine: &RuntimeEngine,
    agent: &AgentId,
    upstream: &str,
) -> McpServerEntry {
    let mut origin = url::Url::parse(upstream).unwrap();
    assert_eq!(origin.path(), "/mcp", "unc fixture endpoint");
    origin.set_path("");
    let (root, created) = engine.pin_agent_root_for_spawn(agent).unwrap();
    let proxy = McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: origin.to_string().trim_end_matches('/').into(),
        session_token: "test-control-plane-token".into(),
        agent_id: agent.clone(),
        agent_root: Some(root),
        materialization: None,
        created_agent_root: created,
        repository_flush: None,
    })
    .await
    .unwrap();
    let entry = McpServerEntry {
        url: format!("http://127.0.0.1:{}/mcp", proxy.port),
        headers: proxy.agent_facing_headers(),
    };
    engine.register_mcp_proxy(agent.clone(), proxy).await;
    entry
}
