#[path = "support/execution_identity.rs"]
mod execution_identity;

#[path = "support/command_policy_live.rs"]
mod command_policy_live;

const DEFAULT_MODEL: &str = "haiku";

fn model() -> String {
    std::env::var("UNC_CLAUDE_POLICY_MODEL").unwrap_or_else(|_| DEFAULT_MODEL.to_string())
}

#[tokio::test]
async fn behavior_and_resume_lifecycle_contract() {
    let version = command_policy_live::require_cli("claude");
    command_policy_live::run_claude_behavior_resume_and_evidence(&model(), &version).await;
}

#[tokio::test]
async fn malformed_policy_is_pre_spawn_failure() {
    command_policy_live::malformed_is_rejected_before_reservation("claude", &model()).await;
}
