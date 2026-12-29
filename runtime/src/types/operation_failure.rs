use serde::{Deserialize, Serialize};

use super::AgentId;

pub(crate) const OPERATION_ERROR_BYTES: usize = 2048;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeOperation {
    CleanWorktree,
    LinkedRepoCheckout,
    LinkedRepoReconcile,
    GitSetup,
    PrepareRepo,
    CommitMonitor,
    WorktreeStatus,
    SnapshotCapture,
    SnapshotUpload,
    UsageProbe,
    DockerProxy,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeFailureCause {
    AccessMissing,
    RuntimeAuthRejected,
    GitCommandFailed,
    Timeout,
    DiskIo,
    ConnectFailed,
    ProviderUnavailable,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RuntimeFailureScope {
    Execution {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
        #[serde(skip_serializing_if = "Option::is_none")]
        command_id: Option<String>,
    },
    Cleanup {
        agent_id: AgentId,
        execution_generation: u64,
        command_id: String,
    },
    Command {
        command_id: String,
    },
    Runtime {},
}

impl RuntimeFailureScope {
    pub(crate) fn execution(
        agent_id: &AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
    ) -> Option<Self> {
        let spawn_incarnation_id = spawn_incarnation_id.filter(|id| !id.is_nil())?;
        Some(Self::Execution {
            agent_id: agent_id.clone(),
            execution_generation: execution_generation?,
            spawn_incarnation_id,
            command_id: None,
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeOperationFailure {
    pub failure_id: String,
    pub operation: RuntimeOperation,
    pub scope: RuntimeFailureScope,
    pub cause: RuntimeFailureCause,
    pub error: String,
}

impl RuntimeOperationFailure {
    pub fn new(
        operation: RuntimeOperation,
        scope: RuntimeFailureScope,
        cause: RuntimeFailureCause,
        error: impl std::fmt::Display,
    ) -> Self {
        Self {
            failure_id: uuid::Uuid::new_v4().to_string(),
            operation,
            scope,
            cause,
            error: failure_diagnostic(&error.to_string(), OPERATION_ERROR_BYTES),
        }
    }

    pub(crate) fn validate(&self) -> Result<(), &'static str> {
        use RuntimeFailureScope as Scope;
        use RuntimeOperation as Op;

        if !matches!(
            (&self.operation, &self.scope),
            (Op::CleanWorktree | Op::GitSetup, Scope::Cleanup { .. })
                | (
                    Op::LinkedRepoCheckout
                        | Op::LinkedRepoReconcile
                        | Op::GitSetup
                        | Op::CommitMonitor
                        | Op::WorktreeStatus
                        | Op::SnapshotCapture
                        | Op::SnapshotUpload
                        | Op::DockerProxy,
                    Scope::Execution { .. }
                )
                | (Op::PrepareRepo | Op::UsageProbe, Scope::Command { .. })
                | (Op::SnapshotCapture | Op::SnapshotUpload, Scope::Runtime {})
        ) {
            return Err("runtime operation failure has invalid scope for operation");
        }
        if self.operation == Op::WorktreeStatus
            && !matches!(
                self.cause,
                RuntimeFailureCause::Timeout | RuntimeFailureCause::GitCommandFailed
            )
        {
            return Err("invalid cause for WorktreeStatus failure");
        }

        let valid_id = |id: &str| !id.is_empty() && id.len() <= 256;
        let valid_agent = |agent_id: &AgentId, generation: u64| {
            valid_id(&agent_id.0) && generation <= 9_007_199_254_740_991
        };
        let valid_scope = match &self.scope {
            Scope::Execution {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                command_id,
            } => {
                valid_agent(agent_id, *execution_generation)
                    && !spawn_incarnation_id.is_nil()
                    && command_id.as_deref().is_none_or(valid_id)
            }
            Scope::Cleanup {
                agent_id,
                execution_generation,
                command_id,
            } => valid_agent(agent_id, *execution_generation) && valid_id(command_id),
            Scope::Command { command_id } => valid_id(command_id),
            Scope::Runtime {} => true,
        };
        let valid_uuid = |id: &str| {
            uuid::Uuid::parse_str(id)
                .is_ok_and(|uuid| !uuid.is_nil() && uuid.hyphenated().to_string() == id)
        };
        let valid_snapshot_id = matches!(self.operation, Op::SnapshotCapture | Op::SnapshotUpload)
            && self
                .failure_id
                .strip_prefix("snapshot:")
                .and_then(|key| key.split_once(':'))
                .is_some_and(|(id, stage)| valid_uuid(id) && matches!(stage, "capture" | "upload"));
        if !valid_scope
            || !(valid_uuid(&self.failure_id) || valid_snapshot_id)
            || self.error.is_empty()
            || self.error.len() > OPERATION_ERROR_BYTES
        {
            return Err("invalid runtime operation failure");
        }
        Ok(())
    }
}

const URL_PATTERN: &str = r#"(?i)[a-z][a-z0-9+.-]*://[^\s"'<>]+"#;

/// The last `max_bytes` of a command's captured output, with registered
/// secrets, the needles of `extra` and URLs masked before the cut.
pub(crate) fn captured_output_diagnostic(
    bytes: &[u8],
    extra: &crate::redaction::Redactor,
    max_bytes: usize,
) -> String {
    captured_output_diagnostic_with(crate::redaction::global(), bytes, extra, max_bytes)
}

fn captured_output_diagnostic_with(
    registry: &crate::redaction::Redactor,
    bytes: &[u8],
    extra: &crate::redaction::Redactor,
    max_bytes: usize,
) -> String {
    use std::sync::LazyLock;
    static URL: LazyLock<regex::bytes::Regex> =
        LazyLock::new(|| regex::bytes::Regex::new(URL_PATTERN).expect("URL diagnostic pattern"));
    let clean = crate::redaction::Redactor::redact_capture(
        bytes,
        &[registry, extra],
        URL.find_iter(bytes).map(|url| url.range()),
    );
    let text: String = String::from_utf8_lossy(&clean)
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect();
    let text = text.trim();
    let mut start = text.len().saturating_sub(max_bytes);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_owned()
}

/// Redact registered secrets and omit URL tokens before diagnostics reach the
/// observer ring, outbox, or logs. Preserve UTF-8 when applying the byte cap.
pub(crate) fn failure_diagnostic(text: &str, max_bytes: usize) -> String {
    failure_diagnostic_with_redactor(crate::redaction::global(), text, max_bytes)
}

pub(crate) fn failure_diagnostic_with_redactor(
    redactor: &crate::redaction::Redactor,
    text: &str,
    max_bytes: usize,
) -> String {
    use std::sync::LazyLock;
    static URL: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(URL_PATTERN).expect("URL diagnostic pattern"));
    let redacted = redactor.redact_bytes(text.as_bytes());
    let text = String::from_utf8_lossy(&redacted);
    let text = URL.replace_all(&text, "[url]");
    let mut result: String = text
        .trim()
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect();
    let mut end = result.len().min(max_bytes);
    while !result.is_char_boundary(end) {
        end -= 1;
    }
    result.truncate(end);
    if result.is_empty() {
        "Operation failed".into()
    } else {
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ProjectionStreamClass, Signal};

    #[test]
    fn runtime_operation_failure_wire_round_trip_and_scope_validation() {
        let failure = RuntimeOperationFailure::new(
            RuntimeOperation::CleanWorktree,
            RuntimeFailureScope::Cleanup {
                agent_id: AgentId::new("42"),
                execution_generation: 7,
                command_id: "cleanup-command".into(),
            },
            RuntimeFailureCause::GitCommandFailed,
            "remote https://secret@example.com/repo?token=secret denied",
        );
        let signal = Signal::RuntimeOperationFailed(failure);
        assert_eq!(
            signal.projection_stream_class(),
            ProjectionStreamClass::SignalIdOnly
        );
        let envelope =
            crate::wire::signal_to_wire(&signal, None).into_envelope(uuid::Uuid::new_v4());
        let mut value = serde_json::to_value(envelope).unwrap();
        assert_eq!(value["signal"]["type"], "RuntimeOperationFailed");
        assert_eq!(
            value["signal"]["scope"],
            serde_json::json!({
                "kind":"cleanup","agentId":"42","executionGeneration":7,"commandId":"cleanup-command"
            })
        );
        assert_eq!(value["signal"]["error"], "remote [url] denied");
        let envelope = serde_json::from_value(value.clone()).unwrap();
        crate::wire::validate_signal_envelope(&envelope).unwrap();
        value["signal"]["operation"] = "prepare_repo".into();
        let wrong_scope = serde_json::from_value(value).unwrap();
        assert!(crate::wire::validate_signal_envelope(&wrong_scope).is_err());
    }
}
