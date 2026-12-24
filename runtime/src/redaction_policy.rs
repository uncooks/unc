//! Outbound content fields and protocol size limits.

use crate::redaction::Redactor;
use serde_json::Value;

#[cfg(test)]
#[path = "fixture_json.rs"]
mod fixture_json;

pub(crate) const TRUNCATED: &str = "[truncated]";

// Protocol maxima mirror the control plane's wire-schema limits. Streaming data is
// split by the sending caller after byte redaction and before base64 encoding.
pub(crate) const SHORT_TEXT: usize = 65_535;
pub(crate) const LONG_TEXT: usize = 2_000_000;

const LABEL_TEXT: usize = 256;
const QUESTION_TEXT: usize = 1024;
const URL_TEXT: usize = 4096;
const AUTH_CODE_TEXT: usize = 64;
const PUSH_ERROR_TEXT: usize = 33 * 1024;
const PROVIDER_DIAGNOSTIC_BYTES: usize = 1536;
const WIREFRAME_TEXT: usize = 1024 * 1024;
pub(crate) const ARTIFACT_BYTES: usize = 8 * 1024 * 1024;

/// End a content frame at a character and complete redaction-marker boundary.
pub(crate) fn content_chunk_len(bytes: &[u8], cap: usize, utf8: bool) -> usize {
    let mut end = bytes.len().min(cap);
    for marker in [crate::redaction::REDACTED, TRUNCATED.as_bytes()] {
        let start = end.saturating_sub(marker.len() - 1);
        for index in start..end {
            if bytes[index..].starts_with(marker) && index + marker.len() > end {
                end = index;
                break;
            }
        }
    }
    if utf8 {
        while end > 0 && std::str::from_utf8(&bytes[..end]).is_err() {
            end -= 1;
        }
    }
    end
}

pub(crate) fn artifact_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut bytes = crate::redaction::redact_bytes(bytes);
    if bytes.len() > ARTIFACT_BYTES {
        let end = content_chunk_len(&bytes, ARTIFACT_BYTES - TRUNCATED.len(), false);
        bytes.truncate(end);
        bytes.extend_from_slice(TRUNCATED.as_bytes());
    }
    bytes
}

pub(crate) fn text_at(redactor: &Redactor, value: &mut Value, pointer: &str, max: usize) {
    if let Some(Value::String(text)) = value.pointer_mut(pointer) {
        let bytes = redactor.redact_bytes(text.as_bytes());
        *text = String::from_utf8_lossy(&bytes).into_owned();
        // A byte cap also bounds the UTF-16 code-unit cap in the app schema.
        if text.len() > max {
            let end = content_chunk_len(text.as_bytes(), max.saturating_sub(TRUNCATED.len()), true);
            text.truncate(end);
            text.push_str(TRUNCATED);
        }
    }
}

fn each_at(value: &mut Value, pointer: &str, mut apply: impl FnMut(&mut Value)) {
    if let Some(Value::Array(items)) = value.pointer_mut(pointer) {
        for item in items {
            apply(item);
        }
    }
}

fn models(redactor: &Redactor, value: &mut Value, pointer: &str) {
    each_at(value, pointer, |model| {
        text_at(redactor, model, "/label", LABEL_TEXT)
    });
}

fn adapters(redactor: &Redactor, value: &mut Value, pointer: &str) {
    each_at(value, pointer, |adapter| {
        text_at(redactor, adapter, "/name", LABEL_TEXT);
        models(redactor, adapter, "/models");
    });
}

fn questions(redactor: &Redactor, value: &mut Value, pointer: &str) {
    each_at(value, pointer, |question| {
        text_at(redactor, question, "/title", QUESTION_TEXT);
        each_at(question, "/options", |option| {
            text_at(redactor, option, "/label", QUESTION_TEXT)
        });
    });
}

pub(crate) fn encoded_bytes(
    redactor: &Redactor,
    value: &mut Value,
    pointer: &str,
    max: Option<usize>,
) {
    use base64::Engine;
    if let Some(Value::String(encoded)) = value.pointer_mut(pointer) {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded.as_bytes()) {
            let mut bytes = redactor.redact_bytes(&bytes);
            if let Some(max) = max {
                if bytes.len() > max {
                    let end = content_chunk_len(&bytes, max - TRUNCATED.len(), false);
                    bytes.truncate(end);
                    bytes.extend_from_slice(TRUNCATED.as_bytes());
                }
            }
            *encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        }
    }
}

pub(crate) fn redact_protocol_content(redactor: &Redactor, value: &mut Value) {
    if value.get("kind").and_then(Value::as_str) == Some("commandAck") {
        text_at(redactor, value, "/error", SHORT_TEXT);
        if let Some(result) = value.get_mut("result") {
            // Serialized ACKs without command context retain all declared
            // content policies. The live ACK sender selects its typed policy.
            for policy in [
                AckContentPolicy::Structural,
                AckContentPolicy::Commits,
                AckContentPolicy::Opencode,
            ] {
                ack_content(redactor, result, policy);
            }
        }
        return;
    }
    if value.get("kind").and_then(Value::as_str) == Some("signal") {
        if let Some(signal) = value.get_mut("signal") {
            signal_content(redactor, signal);
        }
    } else if value.get("type").is_some() {
        signal_content(redactor, value);
    }
}

fn signal_content(redactor: &Redactor, value: &mut Value) {
    use crate::wire::WireSignal;
    // Match the typed signal so additions require an explicit policy decision.
    // Preserve the source JSON itself, including omitted fields and wire ids.
    let Ok(signal) = serde_json::from_value::<WireSignal>(value.clone()) else {
        redactor.redact_json_strings(value);
        tracing::warn!("outbound signal does not match WireSignal; applied fallback redaction");
        debug_assert!(false, "outbound signal does not match WireSignal");
        return;
    };
    match signal {
        WireSignal::ExternalMcpCall { .. } => {
            for field in ["/tool", "/alias", "/error"] {
                text_at(redactor, value, field, SHORT_TEXT);
            }
        }
        WireSignal::McpStdioExited { .. } => {
            text_at(redactor, value, "/alias", 128);
            text_at(redactor, value, "/package", 256);
            text_at(redactor, value, "/stderrTail", 4096);
        }
        WireSignal::McpCredentialsStale { .. } => {
            text_at(redactor, value, "/alias", SHORT_TEXT);
        }
        WireSignal::Handshake { .. }
        | WireSignal::ActiveAgents { .. }
        | WireSignal::ToolchainsInstallStarted(_)
        | WireSignal::RuntimeDraining { .. }
        | WireSignal::AgentSpawned { .. }
        | WireSignal::ForkContextCaptured { .. }
        | WireSignal::InputDeliveryDropped { .. }
        | WireSignal::AgentExited { .. }
        | WireSignal::AgentInactivityObserved { .. }
        | WireSignal::ContextLength { .. }
        | WireSignal::WorktreeChanged { .. }
        | WireSignal::SpawnProgress { .. }
        | WireSignal::RepoFetchDue { .. }
        | WireSignal::BranchStatus { .. }
        | WireSignal::AuthComplete { .. }
        | WireSignal::GitPushSshPermissionRequested(_)
        | WireSignal::GitPushCredentialRenewalRequested { .. }
        | WireSignal::PrePushHookStarted { .. }
        | WireSignal::SessionStarted { .. }
        | WireSignal::SessionResumable { .. }
        | WireSignal::TokenUsage { .. }
        | WireSignal::ClaudeUsageReport { .. }
        | WireSignal::CodexUsageReport { .. }
        | WireSignal::DevServerStarted { .. }
        | WireSignal::DevServerStopped { .. }
        | WireSignal::PlaywrightSessionsChanged { .. } => {}
        WireSignal::AdapterCatalogUpdated { .. } => adapters(redactor, value, "/adapters"),
        WireSignal::SpawnFailed { .. }
        | WireSignal::ForkContextFailed { .. }
        | WireSignal::AuthFailed { .. }
        | WireSignal::DevServerFailed { .. } => text_at(redactor, value, "/error", SHORT_TEXT),
        WireSignal::ToolchainsInstallFinished(_) => {
            text_at(redactor, value, "/error", 256);
            text_at(redactor, value, "/errorTail", 2048);
        }
        WireSignal::RuntimeOperationFailed(_) => text_at(
            redactor,
            value,
            "/error",
            crate::types::OPERATION_ERROR_BYTES,
        ),
        WireSignal::GitPushFinished { .. } => text_at(redactor, value, "/error", PUSH_ERROR_TEXT),
        WireSignal::AgentStateChanged { .. } => {
            text_at(redactor, value, "/state/errorMessage", URL_TEXT);
            match value
                .pointer("/state/activity/type")
                .and_then(Value::as_str)
            {
                Some("tool_call" | "mcp_tool_call") => {
                    text_at(redactor, value, "/state/activity/detail", LABEL_TEXT)
                }
                Some("subagent" | "responding") => {
                    text_at(redactor, value, "/state/activity/detail", QUESTION_TEXT)
                }
                Some("asking_user") => questions(redactor, value, "/state/activity/detail"),
                Some("retrying") => {
                    text_at(redactor, value, "/state/activity/detail/reason", LABEL_TEXT)
                }
                _ => {}
            }
        }
        WireSignal::InputSent { .. } | WireSignal::AgentMessage { .. } => {
            text_at(redactor, value, "/text", LONG_TEXT)
        }
        WireSignal::SubagentMessage { .. } => {
            text_at(redactor, value, "/description", SHORT_TEXT);
            text_at(redactor, value, "/prompt", LONG_TEXT);
            text_at(redactor, value, "/response", LONG_TEXT);
        }
        WireSignal::AgentResponseDelta { .. } => text_at(redactor, value, "/delta", LONG_TEXT),
        WireSignal::CommitDetected { .. } => {
            text_at(redactor, value, "/message", SHORT_TEXT);
        }
        WireSignal::AuthRequired { .. } => text_at(redactor, value, "/code", AUTH_CODE_TEXT),
        WireSignal::PtyOutput { .. } => encoded_bytes(redactor, value, "/data", None),
        WireSignal::FeedbackRequested { .. } => {
            text_at(redactor, value, "/request/question", QUESTION_TEXT);
            each_at(value, "/request/options", |option| {
                text_at(redactor, option, "/label", LABEL_TEXT)
            });
        }
        WireSignal::AgentArtifactFailed { .. } => text_at(redactor, value, "/error", SHORT_TEXT),
        WireSignal::AgentArtifact { .. } => {
            text_at(redactor, value, "/title", SHORT_TEXT);
            encoded_bytes(redactor, value, "/contents", Some(ARTIFACT_BYTES));
        }
        WireSignal::WireframePresented { .. } => {
            text_at(redactor, value, "/contents", WIREFRAME_TEXT)
        }
    }
}

pub(crate) fn redact_command_ack(redactor: &Redactor, value: &mut Value, policy: AckContentPolicy) {
    text_at(redactor, value, "/error", SHORT_TEXT);
    if let Some(result) = value.get_mut("result") {
        ack_content(redactor, result, policy);
    }
}

fn ack_content(redactor: &Redactor, result: &mut Value, policy: AckContentPolicy) {
    match policy {
        AckContentPolicy::Structural => {}
        AckContentPolicy::Provider => redact_provider_result(redactor, result),
        AckContentPolicy::Commits => each_at(result, "/commits", |commit| {
            text_at(redactor, commit, "/message", SHORT_TEXT)
        }),
        AckContentPolicy::Opencode => opencode_content(redactor, result),
        AckContentPolicy::AgentRemoval => text_at(redactor, result, "/error", SHORT_TEXT),
    }
}

pub(crate) fn provider_diagnostic(redactor: &Redactor, text: &str) -> String {
    let stripped = strip_ansi_escapes::strip(text.as_bytes());
    crate::types::failure_diagnostic_with_redactor(
        redactor,
        &String::from_utf8_lossy(&stripped),
        PROVIDER_DIAGNOSTIC_BYTES,
    )
    .replace('\n', " ")
}

/// Preserve public causes, component identifiers and fixed protocol markers
/// even when their spelling matches a registered secret.
pub(crate) fn redact_provider_result(redactor: &Redactor, result: &mut Value) {
    let callback_mismatch = result.pointer("/error/class").and_then(Value::as_str)
        == Some("invalid")
        && result.pointer("/error/message").and_then(Value::as_str)
            == Some(crate::provider::HOOK_CALLBACK_MISMATCH);
    let public_code = result.pointer_mut("/error/publicCode").map(Value::take);
    let branch_codes = [
        "/value/signing/error/publicCode",
        "/value/existence/error/publicCode",
    ]
    .map(|path| {
        let code = result
            .pointer_mut(path)
            .filter(|code| crate::provider::is_public_error_code(code))
            .map(Value::take);
        (path, code)
    });
    let components = result
        .pointer_mut("/value/componentErrors")
        .map(Value::take);
    let missing_commit =
        result.pointer("/value/status").and_then(Value::as_str) == Some("missing_commit");
    // A redacted route or ID is not a repository observation. Check a copy
    // without restoring any credential-shaped strings to the ACK.
    let changed = |observation: &Value| {
        let mut candidate = observation.clone();
        redactor.redact_json_strings(&mut candidate);
        candidate != *observation
    };
    if let Some(value) = result.get_mut("value").and_then(Value::as_object_mut) {
        if value.get("repositoryObservation").is_some_and(changed) {
            value.remove("repositoryObservation");
        }
        if let Some(observations) = value
            .get_mut("repositoryObservations")
            .and_then(Value::as_array_mut)
        {
            let count = observations.len();
            observations.retain(|entry| !changed(entry));
            if count != observations.len() {
                if observations.is_empty() {
                    *result = serde_json::json!({"ok":false,"error":{
                        "class":"invalid","message":"Provider repository observations could not be verified"
                    }});
                } else {
                    *value = serde_json::Map::from_iter([
                        ("denied".into(), Value::String("unverified".into())),
                        (
                            "repositoryObservations".into(),
                            Value::Array(std::mem::take(observations)),
                        ),
                    ]);
                }
            }
        }
    }
    redactor.redact_json_strings(result);
    if callback_mismatch {
        result["error"]["class"] = Value::String("invalid".into());
        result["error"]["message"] = Value::String(crate::provider::HOOK_CALLBACK_MISMATCH.into());
    }
    if let Some(code) = public_code {
        result["error"]["publicCode"] = code;
    }
    for (path, code) in branch_codes {
        if let (Some(slot), Some(code)) = (result.pointer_mut(path), code) {
            *slot = code;
        }
    }
    if let Some(mut components) = components {
        if let Some(items) = components.as_array_mut() {
            for item in items {
                if let Some(Value::String(message)) = item.get_mut("message") {
                    *message = provider_diagnostic(redactor, message);
                }
            }
        }
        result["value"]["componentErrors"] = components;
    }
    if missing_commit {
        result["value"]["status"] = Value::String("missing_commit".into());
    }
    crate::provider::enforce_forge_item_result_caps(result);
}

fn opencode_content(redactor: &Redactor, result: &mut Value) {
    models(redactor, result, "/models/entries");
    text_at(redactor, result, "/url", URL_TEXT);
    text_at(redactor, result, "/login/url", URL_TEXT);
    text_at(redactor, result, "/instructions", URL_TEXT);
    text_at(redactor, result, "/login/instructions", URL_TEXT);
    text_at(redactor, result, "/authContent/parseError", LABEL_TEXT);
    text_at(redactor, result, "/headlessMethod/label", LABEL_TEXT);
    each_at(result, "/providers", |provider| {
        text_at(redactor, provider, "/name", LABEL_TEXT);
        each_at(provider, "/methods", |method| {
            text_at(redactor, method, "/label", LABEL_TEXT);
            each_at(method, "/prompts", |prompt| {
                text_at(redactor, prompt, "/message", QUESTION_TEXT);
                text_at(redactor, prompt, "/placeholder", LABEL_TEXT);
                each_at(prompt, "/options", |option| {
                    text_at(redactor, option, "/label", LABEL_TEXT);
                    text_at(redactor, option, "/hint", LABEL_TEXT);
                });
            });
        });
    });
}

pub(crate) const PTY_BYTES_PER_FRAME: usize = 12_000;

/// Live stream matching precedes frame sizing. Templates retain only metadata.
#[derive(Default)]
pub(crate) struct SignalStreams {
    streams: crate::redaction::StreamRedactor,
    templates: std::collections::HashMap<crate::redaction::StreamKey, Value>,
}

impl SignalStreams {
    pub(crate) fn with_redactor(redactor: Redactor) -> Self {
        Self {
            streams: crate::redaction::StreamRedactor::with_redactor(redactor),
            templates: Default::default(),
        }
    }

    pub(crate) fn push(&mut self, mut envelope: Value, now: std::time::Instant) -> Vec<Value> {
        use base64::Engine;
        let Some(signal) = envelope.get("signal") else {
            return vec![];
        };
        let (field, bytes, stream) = match signal.get("type").and_then(Value::as_str) {
            Some("PtyOutput") => {
                let Some(data) = signal.get("data").and_then(Value::as_str) else {
                    return vec![];
                };
                let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data) else {
                    return vec![];
                };
                ("data", bytes, "pty".to_string())
            }
            Some("AgentResponseDelta") => {
                let Some(delta) = signal.get("delta").and_then(Value::as_str) else {
                    return vec![];
                };
                (
                    "delta",
                    delta.as_bytes().to_vec(),
                    format!("response:{}:{}", signal["turnEpoch"], signal["responseId"]),
                )
            }
            _ => return vec![],
        };
        let key = crate::redaction::StreamKey::new(
            signal["agentId"].as_str().unwrap_or_default(),
            signal["spawnIncarnationId"].as_str().unwrap_or_default(),
            format!("{}:{stream}", signal["executionGeneration"]),
        );
        envelope["signal"][field] = Value::String(String::new());
        self.templates.insert(key.clone(), envelope);
        let bytes = self.streams.push(&key, &bytes, now);
        self.frames(&key, &bytes)
    }

    pub(crate) fn next_deadline(&self) -> Option<std::time::Instant> {
        self.streams.next_deadline()
    }

    pub(crate) fn flush_due(&mut self, now: std::time::Instant) -> Vec<Value> {
        self.streams
            .flush_due(now)
            .into_iter()
            .flat_map(|(key, bytes)| self.frames(&key, &bytes))
            .collect()
    }

    pub(crate) fn remove_agent(&mut self, agent_id: &str) {
        self.streams.remove_agent(agent_id);
        self.templates.retain(|key, _| key.agent_id != agent_id);
    }

    fn frames(&self, key: &crate::redaction::StreamKey, bytes: &[u8]) -> Vec<Value> {
        use base64::Engine;
        let Some(template) = self.templates.get(key) else {
            return vec![];
        };
        let pty = template["signal"]["type"] == "PtyOutput";
        let cap = if pty { PTY_BYTES_PER_FRAME } else { LONG_TEXT };
        let mut remaining = bytes;
        let mut frames = vec![];
        while !remaining.is_empty() {
            let end = content_chunk_len(remaining, cap, !pty);
            if end == 0 {
                break;
            }
            let mut frame = template.clone();
            frame["signalId"] = Value::String(uuid::Uuid::new_v4().to_string());
            if pty {
                frame["signal"]["data"] = Value::String(
                    base64::engine::general_purpose::STANDARD.encode(&remaining[..end]),
                );
            } else {
                frame["signal"]["delta"] =
                    Value::String(String::from_utf8_lossy(&remaining[..end]).into_owned());
            }
            frames.push(frame);
            remaining = &remaining[end..];
        }
        frames
    }
}

/// Size an already-sanitized streaming frame without changing content.
pub(crate) fn rechunk_stream_frame(envelope: Value) -> Vec<Value> {
    SignalStreams::with_redactor(Redactor::default()).push(envelope, std::time::Instant::now())
}

/// Every command declares the content carried by its ACK result. New commands
/// must choose a policy even when their result consists entirely of metadata.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AckContentPolicy {
    #[default]
    Structural,
    Provider,
    Commits,
    Opencode,
    AgentRemoval,
}

pub(crate) fn command_ack_policy(command: &crate::wire::WireCommand) -> AckContentPolicy {
    use crate::wire::WireCommand;
    match command {
        WireCommand::ConfigureToolchains(_) | WireCommand::RewrapAccountSecrets { .. } => {
            AckContentPolicy::Structural
        }
        WireCommand::ProviderOp { .. } => AckContentPolicy::Provider,
        WireCommand::McpOAuthRefresh { .. } | WireCommand::UpdateMcpServers { .. } => {
            AckContentPolicy::Structural
        }
        WireCommand::SpawnAgent { .. } => AckContentPolicy::Structural,
        WireCommand::GetGitPushStatus { .. }
        | WireCommand::SetGitPushSshPermission(_)
        | WireCommand::RefuseGitPushCredentialRenewal { .. }
        | WireCommand::RenewGitPushCredential { .. } => AckContentPolicy::Structural,
        WireCommand::GitPush { .. } => AckContentPolicy::Structural,
        WireCommand::GitPushSsh { .. } => AckContentPolicy::Structural,
        WireCommand::StopAgent { .. } => AckContentPolicy::Structural,
        WireCommand::RemoveWorktree { .. } => AckContentPolicy::Structural,
        WireCommand::CleanWorktree { .. } => AckContentPolicy::Structural,
        WireCommand::RemoveCheckout(_) | WireCommand::RemoveAgent(_) => {
            AckContentPolicy::AgentRemoval
        }
        WireCommand::ListAgentIds(_)
        | WireCommand::ListRetainedMetadata { .. }
        | WireCommand::ReconcileRetainedMetadata { .. }
        | WireCommand::PruneBranches { .. }
        | WireCommand::ListWorktrees { .. } => AckContentPolicy::Structural,
        WireCommand::WorktreeStatus { .. } => AckContentPolicy::Structural,
        WireCommand::InspectGitMerge { .. } | WireCommand::InspectGitMergeability { .. } => {
            AckContentPolicy::Structural
        }
        WireCommand::ListBranchCommits { .. } => AckContentPolicy::Commits,
        WireCommand::RefreshWorktree { .. } => AckContentPolicy::Structural,
        WireCommand::PrepareRepo { .. } | WireCommand::FetchRepo { .. } => {
            AckContentPolicy::Structural
        }
        WireCommand::SendInput { .. } => AckContentPolicy::Structural,
        WireCommand::CheckoutReviewHead { .. } => AckContentPolicy::Structural,
        WireCommand::CancelQueuedInput { .. } => AckContentPolicy::Structural,
        WireCommand::InterruptAgent { .. } => AckContentPolicy::Structural,
        WireCommand::CompactAgent { .. } => AckContentPolicy::Structural,
        WireCommand::AuthenticateCLI { .. } => AckContentPolicy::Structural,
        WireCommand::ProvideAuthInput { .. } => AckContentPolicy::Structural,
        WireCommand::OpencodeAuth { .. } => AckContentPolicy::Opencode,
        WireCommand::PtyInput { .. } => AckContentPolicy::Structural,
        WireCommand::PtyResize { .. } => AckContentPolicy::Structural,
        WireCommand::PtyStreamStart { .. } => AckContentPolicy::Structural,
        WireCommand::PtyStreamStop { .. } => AckContentPolicy::Structural,
        WireCommand::PtyStreamStopAll { .. } => AckContentPolicy::Structural,
        WireCommand::ProvideAnswers { .. } => AckContentPolicy::Structural,
        WireCommand::ProvideFeedback { .. } => AckContentPolicy::Structural,
        WireCommand::WriteAgentFiles { .. } => AckContentPolicy::Structural,
        WireCommand::AttachUploads { .. } => AckContentPolicy::Structural,
        WireCommand::AttachTaskRef { .. } => AckContentPolicy::Structural,
        WireCommand::AttachWireframeBundle { .. } => AckContentPolicy::Structural,
        WireCommand::QueryClaudeUsage { .. } => AckContentPolicy::Structural,
        WireCommand::RunDevServer { .. } => AckContentPolicy::Structural,
        WireCommand::StopDevServer { .. } => AckContentPolicy::Structural,
        WireCommand::PresentFile { .. } => AckContentPolicy::Structural,
        WireCommand::PresentWireframe { .. } => AckContentPolicy::Structural,
        WireCommand::ExportAgentSession { .. } => AckContentPolicy::Structural,
        WireCommand::StartPreviewTunnel { .. } => AckContentPolicy::Structural,
        WireCommand::StopPreviewTunnel { .. } => AckContentPolicy::Structural,
        WireCommand::PurgeAgentSession { .. } => AckContentPolicy::Structural,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn persistence_metadata_without_signal_discriminator_keeps_structural_strings() {
        let redactor = Redactor::default();
        redactor.register(b"metadata").unwrap();
        let original = json!({"streamEpoch":"metadata","envelopeJson":"metadata"});
        let mut value = original.clone();
        redact_protocol_content(&redactor, &mut value);
        assert_eq!(value, original);
    }

    #[test]
    fn malformed_signal_falls_back_to_redacting_every_string() {
        let redactor = Redactor::default();
        redactor.register(b"fallback-secret").unwrap();
        let mut signal = json!({"type":"UnknownSignal", "nested":[{"text":"fallback-secret"}]});
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            signal_content(&redactor, &mut signal);
        }));
        assert_eq!(result.is_err(), cfg!(debug_assertions));
        assert_eq!(signal["nested"][0]["text"], "[redacted]");
    }

    #[test]
    fn responding_activity_detail_is_redacted_without_touching_its_tags() {
        let redactor = Redactor::default();
        redactor.register(b"preview-secret").unwrap();
        let mut signal = json!({
            "type": "AgentStateChanged",
            "streamEpoch": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "stateSequence": 3,
            "agentId": "1",
            "state": {
                "newState": "working",
                "activity": { "type": "responding", "detail": "Using preview-secret now" },
            },
            "spawnIncarnationId": "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
            "turnEpoch": 4,
        });
        signal_content(&redactor, &mut signal);
        assert_eq!(
            signal["state"],
            json!({
                "newState": "working",
                "activity": { "type": "responding", "detail": "Using [redacted] now" },
            })
        );
    }

    #[test]
    fn typed_ack_policy_selects_only_the_command_content() {
        let redactor = Redactor::default();
        redactor.register(b"policy-secret").unwrap();
        let original = json!({"commandId":"policy-secret", "error":"policy-secret",
            "result":{"content":"policy-secret", "files":[{"path":"policy-secret","diff":"policy-secret"}],
            "commits":[{"sha":"policy-secret","message":"policy-secret"}],
            "models":{"entries":[{"id":"policy-secret","label":"policy-secret"}]}}});
        for (policy, pointer) in [
            (AckContentPolicy::Commits, "/result/commits/0/message"),
            (AckContentPolicy::Opencode, "/result/models/entries/0/label"),
        ] {
            let mut value = original.clone();
            redact_command_ack(&redactor, &mut value, policy);
            assert_eq!(value.pointer(pointer).unwrap(), "[redacted]");
            assert_eq!(value["error"], "[redacted]");
            assert_eq!(value["commandId"], "policy-secret");
            assert_eq!(value["result"]["files"][0]["path"], "policy-secret");
            assert_eq!(value["result"]["content"], "policy-secret");
        }
    }

    #[test]
    fn check_start_branch_redacts_lane_diagnostics_but_keeps_public_codes() {
        let redactor = Redactor::default();
        for secret in [b"permission_denied".as_slice(), b"start-signing-sentinel"] {
            redactor.register(secret).unwrap();
        }
        let mut result = json!({"ok":true,"value":{
            "signing":{"ok":false,"error":{"class":"forbidden","message":"start-signing-sentinel",
                "publicCode":"permission_denied"}},
            "existence":{"ok":false,"error":{"class":"forbidden","message":"Provider request failed",
                "diagnostic":"permission_denied start-signing-sentinel","publicCode":"permission_denied"}}
        }});
        redact_provider_result(&redactor, &mut result);
        assert_eq!(result["value"]["signing"]["error"]["message"], "[redacted]");
        assert_eq!(
            result["value"]["existence"]["error"]["diagnostic"],
            "[redacted] [redacted]"
        );
        for lane in ["signing", "existence"] {
            assert_eq!(
                result["value"][lane]["error"]["publicCode"],
                "permission_denied"
            );
        }
    }

    #[test]
    fn provider_component_details_redact_nested_messages_without_mutating_enums() {
        let redactor = Redactor::default().with_min_secret_bytes(1);
        redactor.register(b"trace").unwrap();
        redactor.register(b"missing_commit").unwrap();
        let mut result = json!({"ok":true,"value":{"status":"missing_commit","componentErrors":[{
            "component":"trace","publicCode":"provider_not_found","httpStatus":404,
            "message":"\u{1b}[31mtrace\u{1b}[0m https://private.example/path\u{0007}"
        }]}});
        redact_provider_result(&redactor, &mut result);
        assert_eq!(result["value"]["status"], "missing_commit");
        assert_eq!(
            result["value"]["componentErrors"][0],
            json!({
                "component":"trace","publicCode":"provider_not_found","httpStatus":404,
                "message":"[redacted] [url]"
            })
        );

        let mut ack = json!({"result":result});
        let item = &mut ack["result"]["value"]["componentErrors"][0];
        item["message"] = json!(format!(
            "new-ack-secret https://private.example/path {}",
            "é".repeat(1024)
        ));
        redactor.register(b"new-ack-secret").unwrap();
        redact_command_ack(&redactor, &mut ack, AckContentPolicy::Provider);
        let item = &ack["result"]["value"]["componentErrors"][0];
        assert_eq!(item["component"], "trace");
        let message = item["message"].as_str().unwrap();
        assert!(message.starts_with("[redacted] [url] "));
        assert!(message.len() <= PROVIDER_DIAGNOSTIC_BYTES);
    }

    #[test]
    fn bound_hook_manual_marker_survives_ack_redaction() {
        let redactor = Redactor::default().with_min_secret_bytes(1);
        let marker = crate::provider::HOOK_CALLBACK_MISMATCH;
        redactor.register(marker.as_bytes()).unwrap();
        redactor.register(b"invalid").unwrap();
        let mut ack = json!({"result":{"ok":false,"error":{
            "class":"invalid","message":marker,"diagnostic":"private invalid state","unsent":true
        }}});
        redact_command_ack(&redactor, &mut ack, AckContentPolicy::Provider);
        assert_eq!(
            ack["result"]["error"],
            json!({
                "class":"invalid","message":marker,"diagnostic":"private [redacted] state","unsent":true
            })
        );
    }

    #[test]
    fn provider_observations_do_not_attest_redacted_coordinates() {
        let redactor = Redactor::default();
        redactor.register(b"credential-shaped-project").unwrap();
        let hidden = json!({"gitProvider":"gitlab","repoId":"8",
            "repoUrl":"https://gitlab.example/team/credential-shaped-project"});
        let visible = json!({"gitProvider":"gitlab","repoId":"9",
            "repoUrl":"https://gitlab.example/team/safe"});
        let mut single = json!({"ok":true,"value":{
            "denied":"write_denied","repositoryObservation":hidden
        }});
        redact_provider_result(&redactor, &mut single);
        assert_eq!(single, json!({"ok":true,"value":{"denied":"write_denied"}}));

        let mut inventory = json!({"ok":true,"value":{
            "memberships":[],"repositoryObservations":[hidden,visible]
        }});
        redact_provider_result(&redactor, &mut inventory);
        assert_eq!(
            inventory,
            json!({"ok":true,"value":{
                "denied":"unverified","repositoryObservations":[visible]
            }})
        );
    }

    #[test]
    fn command_to_log_contains_lengths_for_free_text() {
        use crate::types::{AgentId, Command, McpConfig, SessionResumePolicy, SpawnConfig};
        let agent = AgentId::new("1");
        let incarnation = uuid::Uuid::nil();
        let commands = [
            Command::ProvideAuthInput {
                adapter_type: "codex".into(),
                input: "S3CR3T".into(),
            },
            Command::SendInput {
                agent_id: agent.clone(),
                text: "S3CR3T".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
                expected_execution_generation: 7,
                expected_spawn_incarnation_id: incarnation,
                review_head_sha: None,
            },
            Command::RunDevServer {
                agent_id: agent.clone(),
                expected_execution_generation: 7,
                expected_spawn_incarnation_id: incarnation,
                dev_server_id: "server".into(),
                command: "S3CR3T".into(),
                cwd: "S3CR3T".into(),
            },
            Command::SpawnAgent {
                task_id: "1".into(),
                agent_id: agent,
                adapter: "codex".into(),
                spawn: Box::new(SpawnConfig::default()),
                mcp: McpConfig::default(),
                git: None,
                linked_repos: vec![],
                initial_prompt: Some("S3CR3T".into()),
                session_id: None,
                session_resume_policy: SessionResumePolicy::default(),
                fork_from: None,
                project_slug: "test".into(),
                files: vec![],
            },
        ];
        for command in commands {
            let line = command.to_log();
            assert!(!line.contains("S3CR3T"), "{line}");
            assert!(line.contains("len="), "{line}");
        }
    }

    fn frame(kind: &str, content: &str) -> Value {
        let mut value = json!({"v":crate::wire::PROTOCOL_VERSION,"kind":"signal",
            "signalId":"123e4567-e89b-12d3-a456-426614174000", "signal":{
                "type":kind,"agentId":"1","executionGeneration":7,
                "spawnIncarnationId":"6ba7b810-9dad-41d1-80b4-00c04fd430c8"}});
        if kind == "PtyOutput" {
            value["signal"]["data"] = content.into();
        } else {
            value["signal"]["delta"] = content.into();
            value["signal"]["turnEpoch"] = 1.into();
            value["signal"]["responseId"] = 1.into();
        }
        value
    }

    #[test]
    fn redaction_stream_frames_rechunk_after_expansion() {
        use base64::Engine;
        let redactor = Redactor::default().with_min_secret_bytes(1);
        redactor.register(b"0").unwrap();
        let mut streams = SignalStreams::with_redactor(redactor);
        let value = frame(
            "PtyOutput",
            &base64::engine::general_purpose::STANDARD.encode([b'0'; 4096]),
        );
        let frames = streams.push(value, std::time::Instant::now());
        assert!(frames.len() > 1);
        let mut decoded = vec![];
        for frame in frames {
            assert!(frame["signal"]["data"].as_str().unwrap().len() <= 16_000);
            decoded.extend(
                base64::engine::general_purpose::STANDARD
                    .decode(frame["signal"]["data"].as_str().unwrap())
                    .unwrap(),
            );
            let envelope: crate::wire::SignalEnvelope = serde_json::from_value(frame).unwrap();
            crate::wire::validate_signal_envelope(&envelope).unwrap();
        }
        assert_eq!(decoded, crate::redaction::REDACTED.repeat(4096));
    }

    #[test]
    fn redaction_delta_flush_keeps_continuation_matching_and_metadata() {
        let redactor = Redactor::default();
        redactor.register(b"private-value").unwrap();
        let mut streams = SignalStreams::with_redactor(redactor);
        let now = std::time::Instant::now();
        let first = frame("AgentResponseDelta", "private-");
        assert!(streams.push(first.clone(), now).is_empty());
        let flushed = streams.flush_due(now + crate::redaction::MASKED_FLUSH_DELAY);
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0]["signal"]["delta"], "[redacted]");
        let after = streams.push(frame("AgentResponseDelta", "value!"), now);
        assert_eq!(after[0]["signal"]["delta"], "[redacted]!");
        for value in flushed.into_iter().chain(after) {
            for key in [
                "agentId",
                "spawnIncarnationId",
                "executionGeneration",
                "turnEpoch",
                "responseId",
            ] {
                assert_eq!(value["signal"][key], first["signal"][key]);
            }
            serde_json::from_value::<crate::wire::SignalEnvelope>(value).unwrap();
        }
        streams.remove_agent("1");
        assert!(streams.next_deadline().is_none());
    }

    #[test]
    fn redaction_corpus_generation_preserves_protocol_and_structural_strings() {
        let original: Vec<Value> =
            serde_json::from_str(include_str!("../tests/fixtures/protocol_signals.json")).unwrap();
        let redactor = Redactor::default().with_min_secret_bytes(1);
        // Every structural string contributes one-character needles.
        fn register_strings(redactor: &Redactor, value: &Value) {
            match value {
                Value::String(text) => {
                    for ch in text.chars() {
                        redactor.register(ch.to_string().as_bytes()).unwrap();
                    }
                }
                Value::Array(values) => {
                    for value in values {
                        register_strings(redactor, value);
                    }
                }
                Value::Object(values) => {
                    for value in values.values() {
                        register_strings(redactor, value);
                    }
                }
                _ => {}
            }
        }
        for value in &original {
            register_strings(&redactor, value);
        }
        let mut sanitized = original.clone();
        for (value, before) in sanitized.iter_mut().zip(&original) {
            redactor.redact_content_json(value);
            let envelope =
                serde_json::from_value::<crate::wire::SignalEnvelope>(value.clone()).unwrap();
            crate::wire::validate_signal_envelope(&envelope).unwrap();
            for key in ["v", "kind", "signalId", "emittedAt", "ordinal"] {
                assert_eq!(value.get(key), before.get(key), "{key}");
            }
            for key in [
                "type",
                "agentId",
                "spawnIncarnationId",
                "installRunId",
                "instanceId",
                "outcome",
                "waitedAgents",
                "streamEpoch",
                "snapshotDigest",
                "stateSequence",
                "exitReason",
                "adapterType",
                "pushId",
                "permissionId",
                "errorClass",
                "sha",
                "patchId",
                "failureId",
                "operation",
                "scope",
                "cause",
                "phase",
                "mimeType",
            ] {
                assert_eq!(value["signal"].get(key), before["signal"].get(key), "{key}");
            }
            for key in ["error", "errorTail", "text", "description", "message"] {
                if let Some(text) = before["signal"]
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    assert_ne!(value["signal"][key], text);
                    assert!(value["signal"][key]
                        .as_str()
                        .unwrap()
                        .contains("[redacted]"));
                }
            }
        }
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/protocol_signals_redacted.json");
        if std::env::var_os("UNC_GENERATE_REDACTION_CORPUS").is_some() {
            std::fs::write(&path, fixture_json::formatted_json(&sanitized).unwrap()).unwrap();
        }
        let saved: Value = serde_json::from_slice(
            &std::fs::read(&path)
                .expect("generate redaction corpus with UNC_GENERATE_REDACTION_CORPUS=1"),
        )
        .unwrap();
        assert_eq!(saved, serde_json::to_value(sanitized).unwrap());
    }
}
