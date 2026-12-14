use super::*;
use crate::adapter::{AdapterCatalog, AdapterInfo};

fn command(model: &str) -> Command {
    command_with_effort(model, None)
}

fn command_with_effort(model: &str, effort: Option<&str>) -> Command {
    Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new("model-resolution"),
        adapter: "mock".into(),
        spawn: Box::new(SpawnConfig {
            model: model.into(),
            effort: effort.map(Into::into),
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: None,
        session_id: None,
        session_resume_policy: crate::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".into(),
        files: vec![],
    }
}

fn engine(root: &std::path::Path, models: Vec<crate::types::ModelEntry>) -> RuntimeEngine {
    RuntimeEngine::new()
        .with_repos_dir(Some(root.to_path_buf()))
        .with_adapter_catalog(Arc::new(AdapterCatalog::new(vec![AdapterInfo {
            id: "mock".into(),
            name: "Mock".into(),
            models,
        }])))
}

#[tokio::test]
async fn failed_discovery_fallback_family_launch_snapshot_uses_concrete_model() {
    let _executors = crate::blocking::isolate_test_executors(4, 4);
    let root = tempfile::tempdir().unwrap();
    let models = crate::adapter::codex_models::fallback_catalog();
    let engine = engine(root.path(), models);
    let mut signals = engine.subscribe_signals();
    engine.handle_command(command("sol")).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match signals.recv().await.unwrap() {
                Signal::AgentSpawned { .. } => break,
                Signal::SpawnFailed { error, .. } => panic!("{error}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let snapshot: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            root.path()
                .join("runtime/model-resolution/spawn/config.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(snapshot["model"], "gpt-6-sol");
    engine.stop_all_agents().await;
}

#[tokio::test]
async fn provider_scoped_family_launches_its_newest_concrete_model_with_the_effort() {
    let _executors = crate::blocking::isolate_test_executors(4, 4);
    let root = tempfile::tempdir().unwrap();
    let opus = |release: &str| serde_json::json!({"release_date": release, "variants": {"high": {}, "max": {}}});
    let models = crate::adapter::models_from_provider_response(&serde_json::json!({
        "all": [
            {"id": "github-copilot", "models": {"claude-opus-5.5": opus("2026-09-22")}},
            {"id": "anthropic", "models": {
                "claude-opus-5": opus("2026-07-24"),
                "claude-opus-5-5": opus("2026-09-22"),
            }},
        ],
        "connected": ["github-copilot", "anthropic"],
    }));
    let engine = engine(root.path(), models);
    let mut signals = engine.subscribe_signals();
    engine
        .handle_command(command_with_effort("anthropic/opus", Some("high")))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match signals.recv().await.unwrap() {
                Signal::AgentSpawned { .. } => break,
                Signal::SpawnFailed { error, .. } => panic!("{error}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let snapshot: serde_json::Value = serde_json::from_slice(
        &std::fs::read(
            root.path()
                .join("runtime/model-resolution/spawn/config.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(snapshot["model"], "anthropic/claude-opus-5-5");
    assert_eq!(snapshot["effort"], "high");
    engine.stop_all_agents().await;
}

#[tokio::test]
async fn unknown_concrete_model_reports_async_permanent_spawn_failure() {
    let root = tempfile::tempdir().unwrap();
    let engine = engine(
        root.path(),
        crate::adapter::codex_models::fallback_catalog(),
    );
    let mut signals = engine.subscribe_signals();
    assert!(engine
        .handle_command(command("gpt-99-sol"))
        .await
        .unwrap()
        .is_none());
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match signals.recv().await.unwrap() {
                Signal::SpawnFailed {
                    error, error_class, ..
                } => {
                    assert!(error.contains("gpt-99-sol"));
                    assert_eq!(error_class, Some(crate::types::ErrorClass::Permanent));
                    break;
                }
                Signal::AgentSpawned { .. } => panic!("unknown model launched"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    engine.stop_all_agents().await;
}
