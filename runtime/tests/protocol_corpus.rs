use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{json, Value};
use unc_runtime::wire::{validate_signal_envelope, SignalEnvelope, WireSignal};

#[test]
fn agent_data_commands_match_the_shared_fixture() {
    use unc_runtime::types::Command;
    use unc_runtime::wire::{
        validate_protocol_compatibility, wire_command_to_command, ControlPlaneMessage, WireCommand,
    };

    let path = fixture_path().with_file_name("protocol_agent_data_commands.json");
    let cases: Vec<Value> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(cases.len(), 4);
    for (index, case) in cases.into_iter().enumerate() {
        let frame: ControlPlaneMessage = serde_json::from_value(case["command"].clone()).unwrap();
        validate_protocol_compatibility(&frame).unwrap();
        let converted = wire_command_to_command(frame.command).unwrap();
        match (index, converted) {
            (0, Command::RemoveCheckout { agent_id }) => {
                assert_eq!(agent_id.0, "1");
                assert_eq!(
                    case["ackResults"][1]["session"],
                    json!({
                        "id": "kept-session", "resumable": true, "replaces": "previous-session",
                    })
                );
            }
            (1, Command::RemoveAgent { agent_id }) => {
                assert_eq!(agent_id.0, i32::MAX.to_string());
                assert_eq!(case["ackResults"][0], json!({"done": true}));
                assert_eq!(case["ackResults"][1]["retrySoon"], true);
                assert_eq!(case["ackResults"][2]["done"], false);
            }
            (2, Command::ListAgentIds { after: None }) => {
                assert_eq!(case["ackResults"][0], json!({"ids": [1, 21], "next": 21}));
            }
            (3, Command::ListAgentIds { after: Some(21) }) => {
                assert_eq!(
                    case["ackResults"][0],
                    json!({"ids": [42, i32::MAX], "next": null})
                );
            }
            _ => panic!("unexpected agent data fixture: {case}"),
        }

        let field = if index < 2 { "agentId" } else { "after" };
        let body = &case["command"]["command"];
        for invalid in [
            json!("1"),
            json!(-1),
            json!(0),
            json!(1.5),
            json!(2_147_483_648u64),
        ] {
            let mut bad = body.clone();
            bad[field] = invalid;
            assert!(serde_json::from_value::<WireCommand>(bad).is_err());
        }
        let mut missing = body.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<WireCommand>(missing).is_err());
        let mut extra = body.clone();
        extra["extra"] = true.into();
        assert!(serde_json::from_value::<WireCommand>(extra).is_err());
        if index < 2 {
            let mut null = body.clone();
            null[field] = Value::Null;
            assert!(serde_json::from_value::<WireCommand>(null).is_err());
        }
    }
}

const EXPECTED_VARIANTS: &[&str] = &[
    "ToolchainsInstallStarted",
    "ToolchainsInstallFinished",
    "RuntimeOperationFailed:snapshot_upload",
    "RuntimeOperationFailed:worktree_status",
    "SpawnProgress",
    "RepoFetchDue",
    "ExternalMcpCall",
    "McpCredentialsStale",
    "McpStdioExited",
    "AdapterCatalogUpdated",
    "Handshake",
    "ActiveAgents",
    "RuntimeDraining",
    "AgentSpawned",
    "SpawnFailed",
    "ForkContextCaptured",
    "ForkContextFailed",
    "AgentStateChanged",
    "InputSent",
    "AgentExited",
    "AgentInactivityObserved",
    "ContextLength",
    "AgentMessage",
    "SubagentMessage",
    "AgentResponseDelta",
    "WorktreeChanged",
    "CommitDetected",
    "BranchStatus",
    "AuthRequired",
    "AuthComplete",
    "AuthFailed",
    "SessionStarted",
    "SessionResumable",
    "PtyOutput",
    "FeedbackRequested",
    "TokenUsage",
    "ClaudeUsageReport",
    "CodexUsageReport",
    "DevServerStarted",
    "DevServerStopped",
    "DevServerFailed",
    "AgentArtifact",
    "AgentArtifactFailed",
    "WireframePresented",
    "PlaywrightSessionsChanged",
    "InputDeliveryDropped",
    "GitPushCredentialRenewalRequested",
    "GitPushSshPermissionRequested",
    "PrePushHookStarted",
    "GitPushFinished",
];

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/protocol_signals.json")
}

fn corpus() -> Vec<Value> {
    serde_json::from_str(&std::fs::read_to_string(fixture_path()).unwrap()).unwrap()
}

// Deliberately exhaustive: adding a WireSignal variant must update the corpus.
fn variant_name(signal: &WireSignal) -> &'static str {
    match signal {
        WireSignal::ToolchainsInstallStarted(_) => "ToolchainsInstallStarted",
        WireSignal::ToolchainsInstallFinished(_) => "ToolchainsInstallFinished",
        WireSignal::RuntimeOperationFailed(failure) => match failure.operation {
            unc_runtime::types::RuntimeOperation::SnapshotUpload => {
                "RuntimeOperationFailed:snapshot_upload"
            }
            unc_runtime::types::RuntimeOperation::WorktreeStatus => {
                "RuntimeOperationFailed:worktree_status"
            }
            _ => "RuntimeOperationFailed",
        },
        WireSignal::SpawnProgress { .. } => "SpawnProgress",
        WireSignal::RepoFetchDue { .. } => "RepoFetchDue",
        WireSignal::ExternalMcpCall { .. } => "ExternalMcpCall",
        WireSignal::McpStdioExited { .. } => "McpStdioExited",
        WireSignal::McpCredentialsStale { .. } => "McpCredentialsStale",
        WireSignal::AdapterCatalogUpdated { .. } => "AdapterCatalogUpdated",
        WireSignal::Handshake { .. } => "Handshake",
        WireSignal::ActiveAgents { .. } => "ActiveAgents",
        WireSignal::RuntimeDraining { .. } => "RuntimeDraining",
        WireSignal::AgentSpawned { .. } => "AgentSpawned",
        WireSignal::SpawnFailed { .. } => "SpawnFailed",
        WireSignal::ForkContextCaptured { .. } => "ForkContextCaptured",
        WireSignal::ForkContextFailed { .. } => "ForkContextFailed",
        WireSignal::AgentStateChanged { .. } => "AgentStateChanged",
        WireSignal::InputSent { .. } => "InputSent",
        WireSignal::AgentExited { .. } => "AgentExited",
        WireSignal::AgentInactivityObserved { .. } => "AgentInactivityObserved",
        WireSignal::ContextLength { .. } => "ContextLength",
        WireSignal::AgentMessage { .. } => "AgentMessage",
        WireSignal::SubagentMessage { .. } => "SubagentMessage",
        WireSignal::AgentResponseDelta { .. } => "AgentResponseDelta",
        WireSignal::WorktreeChanged { .. } => "WorktreeChanged",
        WireSignal::CommitDetected { .. } => "CommitDetected",
        WireSignal::BranchStatus { .. } => "BranchStatus",
        WireSignal::AuthRequired { .. } => "AuthRequired",
        WireSignal::AuthComplete { .. } => "AuthComplete",
        WireSignal::AuthFailed { .. } => "AuthFailed",
        WireSignal::SessionStarted { .. } => "SessionStarted",
        WireSignal::SessionResumable { .. } => "SessionResumable",
        WireSignal::PtyOutput { .. } => "PtyOutput",
        WireSignal::FeedbackRequested { .. } => "FeedbackRequested",
        WireSignal::TokenUsage { .. } => "TokenUsage",
        WireSignal::ClaudeUsageReport { .. } => "ClaudeUsageReport",
        WireSignal::CodexUsageReport { .. } => "CodexUsageReport",
        WireSignal::DevServerStarted { .. } => "DevServerStarted",
        WireSignal::DevServerStopped { .. } => "DevServerStopped",
        WireSignal::DevServerFailed { .. } => "DevServerFailed",
        WireSignal::AgentArtifact { .. } => "AgentArtifact",
        WireSignal::AgentArtifactFailed { .. } => "AgentArtifactFailed",
        WireSignal::WireframePresented { .. } => "WireframePresented",
        WireSignal::PlaywrightSessionsChanged { .. } => "PlaywrightSessionsChanged",
        WireSignal::InputDeliveryDropped { .. } => "InputDeliveryDropped",
        WireSignal::GitPushCredentialRenewalRequested { .. } => "GitPushCredentialRenewalRequested",
        WireSignal::GitPushSshPermissionRequested(_) => "GitPushSshPermissionRequested",
        WireSignal::PrePushHookStarted { .. } => "PrePushHookStarted",
        WireSignal::GitPushFinished { .. } => "GitPushFinished",
    }
}

fn active_agents_entry() -> Value {
    corpus()
        .into_iter()
        .find(|entry| entry["signal"]["type"] == "ActiveAgents")
        .unwrap()
}

fn ordered_entry(signal_type: &str) -> Value {
    corpus()
        .into_iter()
        .find(|entry| entry["signal"]["type"] == signal_type)
        .unwrap()
}

#[test]
fn corpus_round_trips_and_covers_every_signal_fixture_once() {
    let entries = corpus();
    let mut counts = BTreeMap::<&str, usize>::new();

    for entry in &entries {
        let envelope: SignalEnvelope = serde_json::from_value(entry.clone()).unwrap();
        validate_signal_envelope(&envelope).unwrap();
        let variant = variant_name(&envelope.signal);
        *counts.entry(variant).or_default() += 1;
        if matches!(
            envelope.signal,
            WireSignal::ToolchainsInstallStarted(_) | WireSignal::ToolchainsInstallFinished(_)
        ) {
            assert!(
                envelope.ordinal.is_none(),
                "{variant} bypasses the disk outbox"
            );
        }
        assert_eq!(serde_json::to_value(envelope).unwrap(), *entry);
    }

    let missing: Vec<_> = EXPECTED_VARIANTS
        .iter()
        .copied()
        .filter(|name| counts.get(name).copied().unwrap_or_default() != 1)
        .collect();
    let extra: Vec<_> = counts
        .iter()
        .filter(|(name, count)| !EXPECTED_VARIANTS.contains(name) || **count > 1)
        .map(|(name, count)| format!("{name} ({count} entries)"))
        .collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "protocol corpus signal mismatch; missing: {missing:?}; extra: {extra:?}"
    );
}

#[test]
fn agent_state_resource_refresh_round_trips_and_requires_its_witness() {
    let mut entry = corpus()
        .into_iter()
        .find(|entry| entry["signal"]["type"] == "AgentStateChanged")
        .unwrap();
    assert_eq!(entry["signal"]["rssBytes"], 432_013_312);
    assert_eq!(entry["signal"]["cpuPercent"], 37.5);

    entry["signal"]["state"] = serde_json::json!({ "newState": "idle" });
    entry["signal"]["rssBytes"] = 0.into();
    entry["signal"]["cpuPercent"] = 0.0.into();
    entry["signal"]["resourceRefresh"] = true.into();
    let envelope: SignalEnvelope = serde_json::from_value(entry.clone()).unwrap();
    validate_signal_envelope(&envelope).unwrap();
    assert_eq!(serde_json::to_value(envelope).unwrap(), entry);

    for field in ["rssBytes", "cpuPercent", "resourceRefresh"] {
        let mut malformed = entry.clone();
        malformed["signal"][field] = Value::Null;
        assert!(
            serde_json::from_value::<SignalEnvelope>(malformed).is_err(),
            "{field} must be omitted rather than null"
        );
    }

    for (field, invalid) in [
        ("cpuPercent", (-1.0).into()),
        ("rssBytes", 9_007_199_254_740_992u64.into()),
        ("resourceRefresh", false.into()),
        (
            "startedDeliveryId",
            "11111111-1111-4111-8111-111111111111".into(),
        ),
    ] {
        let mut malformed = entry.clone();
        malformed["signal"][field] = invalid;
        let envelope = serde_json::from_value(malformed).unwrap();
        assert!(validate_signal_envelope(&envelope).is_err(), "{field}");
    }

    for field in [
        "rssBytes",
        "turnEpoch",
        "executionGeneration",
        "spawnIncarnationId",
        "streamEpoch",
        "stateSequence",
    ] {
        let mut malformed = entry.clone();
        malformed["signal"].as_object_mut().unwrap().remove(field);
        assert!(
            serde_json::from_value::<SignalEnvelope>(malformed)
                .map_or(true, |envelope| validate_signal_envelope(&envelope)
                    .is_err()),
            "{field}"
        );
    }
    let signal = entry["signal"].as_object_mut().unwrap();
    signal.remove("resourceRefresh");
    signal.remove("rssBytes");
    let cpu_only = serde_json::from_value(entry.clone()).unwrap();
    assert!(validate_signal_envelope(&cpu_only).is_err());
    entry["signal"]
        .as_object_mut()
        .unwrap()
        .remove("cpuPercent");
    let previous: SignalEnvelope = serde_json::from_value(entry.clone()).unwrap();
    validate_signal_envelope(&previous).unwrap();
    assert_eq!(serde_json::to_value(previous).unwrap(), entry);
}

#[test]
fn rejects_wrong_protocol_version() {
    let mut entry = corpus().remove(0);
    entry["v"] = 4.into();
    entry.as_object_mut().unwrap().remove("emittedAt");
    entry.as_object_mut().unwrap().remove("ordinal");
    let envelope: SignalEnvelope = serde_json::from_value(entry).unwrap();
    assert!(validate_signal_envelope(&envelope).is_err());
}

#[test]
fn runtime_failure_validates_operation_scope_and_diagnostic_byte_limit() {
    for operation in ["snapshot_upload", "worktree_status"] {
        let entry = corpus()
            .into_iter()
            .find(|entry| {
                entry["signal"]["type"] == "RuntimeOperationFailed"
                    && entry["signal"]["operation"] == operation
            })
            .expect("missing operation fixture");
        let mut wrong_scope = entry.clone();
        wrong_scope["signal"]["scope"] = serde_json::json!({"kind":"command","commandId":"wrong"});
        let envelope = serde_json::from_value(wrong_scope).unwrap();
        assert!(validate_signal_envelope(&envelope).is_err());

        if operation == "worktree_status" {
            let mut wrong_cause = entry.clone();
            wrong_cause["signal"]["cause"] = "unknown".into();
            let envelope = serde_json::from_value(wrong_cause).unwrap();
            assert!(validate_signal_envelope(&envelope).is_err());
        }

        let mut long_error = entry;
        long_error["signal"]["error"] = "é".repeat(1025).into();
        let envelope = serde_json::from_value(long_error).unwrap();
        assert!(validate_signal_envelope(&envelope).is_err());
    }
}

#[test]
fn dev_server_failed_accepts_legacy_payload_without_phase() {
    let mut entry = ordered_entry("DevServerFailed");
    entry["signal"].as_object_mut().unwrap().remove("phase");
    let envelope: SignalEnvelope = serde_json::from_value(entry.clone()).unwrap();
    validate_signal_envelope(&envelope).unwrap();
    assert_eq!(serde_json::to_value(envelope).unwrap(), entry);
}

#[test]
fn session_started_requires_explicit_resumable_state() {
    let mut entry = ordered_entry("SessionStarted");
    entry["signal"].as_object_mut().unwrap().remove("resumable");
    assert!(serde_json::from_value::<SignalEnvelope>(entry).is_err());
}

#[test]
fn rejects_missing_or_malformed_signal_id() {
    let mut missing = corpus().remove(0);
    missing.as_object_mut().unwrap().remove("signalId");
    assert!(serde_json::from_value::<SignalEnvelope>(missing).is_err());

    let mut malformed = corpus().remove(0);
    malformed["signalId"] = "not-a-uuid".into();
    assert!(serde_json::from_value::<SignalEnvelope>(malformed).is_err());
}

#[test]
fn rejects_missing_or_malformed_active_agents_connection_id() {
    let mut missing = active_agents_entry();
    missing["signal"]
        .as_object_mut()
        .unwrap()
        .remove("connectionId");
    assert!(serde_json::from_value::<SignalEnvelope>(missing).is_err());

    let mut malformed = active_agents_entry();
    malformed["signal"]["connectionId"] = "not-a-uuid".into();
    assert!(serde_json::from_value::<SignalEnvelope>(malformed).is_err());
}

#[test]
fn active_agents_entries_support_legacy_generation_zero_and_reject_partial_identity() {
    let mut legacy = active_agents_entry();
    let legacy_agent = legacy["signal"]["agents"][0].as_object_mut().unwrap();
    legacy_agent.remove("executionGeneration");
    legacy_agent.remove("spawnIncarnationId");
    let envelope: SignalEnvelope = serde_json::from_value(legacy).unwrap();
    validate_signal_envelope(&envelope).unwrap();

    for field in ["executionGeneration", "spawnIncarnationId"] {
        let mut entry = active_agents_entry();
        entry["signal"]["agents"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
        let envelope: SignalEnvelope = serde_json::from_value(entry).unwrap();
        assert!(validate_signal_envelope(&envelope).is_err());
    }

    let mut malformed = active_agents_entry();
    malformed["signal"]["agents"][0]["spawnIncarnationId"] = "not-a-uuid".into();
    let envelope: SignalEnvelope = serde_json::from_value(malformed).unwrap();
    assert!(validate_signal_envelope(&envelope).is_err());
}

#[test]
fn rejects_noncanonical_active_agents_snapshot_digests() {
    let valid = active_agents_entry()["signal"]["snapshotDigest"]
        .as_str()
        .unwrap()
        .to_owned();
    for invalid in [valid.to_uppercase(), "a".repeat(63), "g".repeat(64)] {
        let mut entry = active_agents_entry();
        entry["signal"]["snapshotDigest"] = invalid.into();
        assert!(
            serde_json::from_value::<SignalEnvelope>(entry).is_err(),
            "accepted invalid snapshot digest"
        );
    }
}

#[test]
fn worktree_changed_carries_the_assigned_branch_ref() {
    // The control plane invalidates a submitted Result off this ref and off
    // nothing else, so a fixture that lost these two keys would mean the whole
    // rule is dark with every other test still green.
    let entry = ordered_entry("WorktreeChanged");
    let signal = entry["signal"].as_object().unwrap();
    assert_eq!(
        signal.get("assignedBranch").and_then(Value::as_str),
        Some("unc/t-1/coordinator")
    );
    assert_eq!(
        signal.get("assignedBranchHead").and_then(Value::as_str),
        Some("a".repeat(40).as_str())
    );

    // Both are optional on the wire: a detached-HEAD worktree omits them and
    // the envelope still has to parse.
    let mut detached = ordered_entry("WorktreeChanged");
    let object = detached["signal"].as_object_mut().unwrap();
    object.remove("assignedBranch");
    object.remove("assignedBranchHead");
    let envelope: SignalEnvelope = serde_json::from_value(detached).unwrap();
    validate_signal_envelope(&envelope).unwrap();
}

#[test]
fn every_projection_state_variant_requires_valid_stream_order() {
    for signal_type in [
        "AgentSpawned",
        "SpawnFailed",
        "AgentStateChanged",
        "AgentExited",
        "WorktreeChanged",
        "CommitDetected",
    ] {
        let mut missing_epoch = ordered_entry(signal_type);
        missing_epoch["signal"]
            .as_object_mut()
            .unwrap()
            .remove("streamEpoch");
        assert!(serde_json::from_value::<SignalEnvelope>(missing_epoch)
            .map(|envelope| validate_signal_envelope(&envelope).is_err())
            .unwrap_or(true));

        let mut missing_sequence = ordered_entry(signal_type);
        missing_sequence["signal"]
            .as_object_mut()
            .unwrap()
            .remove("stateSequence");
        assert!(serde_json::from_value::<SignalEnvelope>(missing_sequence)
            .map(|envelope| validate_signal_envelope(&envelope).is_err())
            .unwrap_or(true));

        for invalid in [0_u64, 9_007_199_254_740_992] {
            let mut entry = ordered_entry(signal_type);
            entry["signal"]["stateSequence"] = invalid.into();
            let envelope: SignalEnvelope = serde_json::from_value(entry).unwrap();
            assert!(validate_signal_envelope(&envelope).is_err());
        }
    }
}

#[test]
fn every_per_execution_variant_supports_legacy_generation_zero_and_rejects_partial_identity() {
    for signal_type in [
        "AgentSpawned",
        "SpawnFailed",
        "AgentStateChanged",
        "InputSent",
        "AgentExited",
        "AgentInactivityObserved",
        "ContextLength",
        "AgentMessage",
        "SubagentMessage",
        "AgentResponseDelta",
        "WorktreeChanged",
        "CommitDetected",
        "BranchStatus",
        "SessionStarted",
        "SessionResumable",
        "FeedbackRequested",
        "TokenUsage",
        "DevServerStarted",
        "DevServerStopped",
        "DevServerFailed",
        "AgentArtifact",
        "AgentArtifactFailed",
        "WireframePresented",
        "PlaywrightSessionsChanged",
    ] {
        let mut legacy = ordered_entry(signal_type);
        let signal = legacy["signal"].as_object_mut().unwrap();
        signal.remove("executionGeneration");
        signal.remove("spawnIncarnationId");
        if matches!(signal_type, "WorktreeChanged" | "CommitDetected") {
            signal.remove("streamEpoch");
            signal.remove("stateSequence");
        }
        let envelope: SignalEnvelope = serde_json::from_value(legacy).unwrap();
        validate_signal_envelope(&envelope).unwrap();

        for field in ["executionGeneration", "spawnIncarnationId"] {
            let mut entry = ordered_entry(signal_type);
            entry["signal"].as_object_mut().unwrap().remove(field);
            let envelope: SignalEnvelope = serde_json::from_value(entry).unwrap();
            assert!(
                validate_signal_envelope(&envelope).is_err(),
                "{signal_type} accepted a partial identity without {field}"
            );
        }
    }
}

#[test]
fn every_per_turn_variant_requires_turn_epoch() {
    for signal_type in [
        "InputSent",
        "AgentStateChanged",
        "ContextLength",
        "AgentMessage",
        "SubagentMessage",
        "AgentResponseDelta",
        "FeedbackRequested",
    ] {
        let mut entry = ordered_entry(signal_type);
        entry["signal"].as_object_mut().unwrap().remove("turnEpoch");
        let envelope: SignalEnvelope = serde_json::from_value(entry).unwrap();
        assert!(
            validate_signal_envelope(&envelope).is_err(),
            "{signal_type} accepted without turnEpoch"
        );
    }
}

#[test]
fn active_agents_requires_a_safe_stream_barrier() {
    for field in ["streamEpoch", "stateSequenceHighWater"] {
        let mut entry = active_agents_entry();
        entry["signal"].as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<SignalEnvelope>(entry).is_err());
    }

    let mut oversized = active_agents_entry();
    oversized["signal"]["stateSequenceHighWater"] = 9_007_199_254_740_992_u64.into();
    let envelope: SignalEnvelope = serde_json::from_value(oversized).unwrap();
    assert!(validate_signal_envelope(&envelope).is_err());
}

#[test]
fn non_state_durable_signal_remains_signal_id_only() {
    let input = ordered_entry("InputSent");
    assert!(input["signal"].get("streamEpoch").is_none());
    assert!(input["signal"].get("stateSequence").is_none());
    let envelope: SignalEnvelope = serde_json::from_value(input).unwrap();
    validate_signal_envelope(&envelope).unwrap();
}

// ---------------------------------------------------------------------------
// Errored `AgentStateChanged` payload — its own fixture.
//
// `protocol_signals.json` carries exactly one envelope per `WireSignal`
// variant, and its `AgentStateChanged` sample is a `working` state. That
// one-per-variant contract is a real drift gate and is deliberately left
// alone: relaxing it to at-least-once would let an accidental duplicate of
// any signal through, and would let the working sample vanish while an
// errored one still satisfied variant coverage.
//
// So the errored payload gets a separate fixture instead. It covers the whole
// `errorType` vocabulary and every combination of the optional detail fields,
// which is exactly the coverage the shared corpus cannot express.
// ---------------------------------------------------------------------------

fn errored_fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/protocol_agent_state_errored.json")
}

/// Build the errored envelopes through the production converter.
///
/// Nothing here is hand-written JSON: each entry goes through
/// `signal_to_wire`, so the fixture cannot describe a shape the runtime
/// cannot actually emit.
fn generate_errored_envelopes() -> Vec<SignalEnvelope> {
    use unc_runtime::types::StateStreamOrder;
    use unc_runtime::types::{AgentError, AgentErrorKind, AgentId, AgentState, Signal};
    use unc_runtime::wire::{signal_to_wire, PROTOCOL_VERSION};

    fn uuid(n: u128) -> uuid::Uuid {
        // Version 4 / variant 10 bits, so the app's UUID validation accepts it.
        uuid::Uuid::from_u128(
            (n & 0xffff_ffff_ffff_0fff_3fff_ffff_ffff_ffff) | 0x4000_8000_0000_0000_0000,
        )
    }

    let reset = chrono::DateTime::parse_from_rfc3339("2026-08-31T19:00:00Z")
        .unwrap()
        .with_timezone(&chrono::Utc);

    // One case per `errorType` token, and between them every combination of
    // the optional fields: both present, code only, message only, neither, and
    // the quota reset time that no other error kind carries.
    let cases: Vec<(AgentErrorKind, Option<&str>, Option<&str>)> = vec![
        (
            AgentErrorKind::Overloaded,
            Some("serverOverloaded"),
            Some("The model is overloaded. Try again shortly."),
        ),
        (AgentErrorKind::RateLimited, Some("rateLimitExceeded"), None),
        // The only shape that carries `quotaResetTime`.
        (AgentErrorKind::QuotaExceeded(Some(reset)), None, None),
        (
            AgentErrorKind::AuthFailure,
            Some("unauthorized"),
            Some("The supplied API key is invalid."),
        ),
        // Everything optional omitted — a hard-coded transport failure.
        (AgentErrorKind::Network, None, None),
        (
            AgentErrorKind::ContextExhausted,
            Some("contextWindowExceeded"),
            Some("prompt is too long for the model's context window"),
        ),
        (
            AgentErrorKind::InsufficientCredits,
            Some("APIError"),
            Some("This request requires more credits, or fewer max_tokens."),
        ),
        (
            AgentErrorKind::PolicyRefusal,
            Some("cyberPolicy"),
            Some("This request has been flagged for potentially high-risk cyber activity."),
        ),
        // Raised by the turn-stall watchdog, not a provider.
        (
            AgentErrorKind::PermissionPrompt,
            Some("turn_stalled"),
            Some("Bash command: Compound command contains cd with write operation"),
        ),
        // Message without a code: a Claude TUI banner the provider gave no
        // machine-readable discriminant for.
        (
            AgentErrorKind::Unknown,
            None,
            Some("api error: 500 {\"type\":\"error\"}"),
        ),
    ];

    cases
        .into_iter()
        .enumerate()
        .map(|(i, (kind, code, message))| {
            let signal = Signal::AgentStateChanged {
                agent_id: AgentId::new("1"),
                execution_generation: Some(7),
                new_state: AgentState::Errored(AgentError {
                    kind,
                    provider_code: code.map(str::to_string),
                    message: message.map(str::to_string),
                }),
                spawn_incarnation_id: Some(uuid(0x6ba7_b810_9dad_11d1_80b4_00c0_4fd4_30c8)),
                turn_epoch: Some(4),
                started_delivery_id: None,
                rss_bytes: None,
                cpu_percent: None,
                resource_refresh: None,
            };
            SignalEnvelope {
                emitted_at: None,
                ordinal: None,
                v: PROTOCOL_VERSION,
                kind: "signal".to_string(),
                signal_id: uuid(0x1234_5678_0000_0000_0000_0000_0000_0000 + i as u128),
                signal: signal_to_wire(
                    &signal,
                    Some(StateStreamOrder {
                        stream_epoch: uuid(0xaaaa_aaaa_aaaa_aaaa_aaaa_aaaa_aaaa_aaaa),
                        state_sequence: (i + 1) as u64,
                    }),
                ),
            }
        })
        .collect()
}

/// Regenerates the fixture and fails whenever the errored payload changes, so
/// it cannot drift the way a hand-maintained sample would.
#[test]
fn errored_payload_fixture_is_generated_from_rust() {
    let generated = format!(
        "{}\n",
        serde_json::to_string_pretty(&generate_errored_envelopes()).unwrap()
    );
    let path = errored_fixture_path();
    let committed = std::fs::read_to_string(&path).unwrap_or_default();
    if committed != generated {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &generated).unwrap();
        panic!(
            "the errored AgentStateChanged payload changed.\n\
             {} has been regenerated — review the diff, commit it, and make sure\n\
             app/src/server/runtime/protocol.ts still parses every field it carries.",
            path.display()
        );
    }
}

#[test]
fn errored_fixture_round_trips_and_covers_every_error_type() {
    let entries: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(errored_fixture_path()).unwrap()).unwrap();
    assert!(!entries.is_empty(), "errored fixture is empty");

    let mut tokens = BTreeMap::<String, usize>::new();
    let (mut with_both, mut with_neither, mut with_reset) = (0, 0, 0);

    for entry in &entries {
        let envelope: SignalEnvelope = serde_json::from_value(entry.clone()).unwrap();
        validate_signal_envelope(&envelope).unwrap();
        assert!(
            matches!(envelope.signal, WireSignal::AgentStateChanged { .. }),
            "every entry must be an AgentStateChanged"
        );
        assert_eq!(serde_json::to_value(envelope).unwrap(), *entry);

        let state = &entry["signal"]["state"];
        assert_eq!(state["newState"], "errored");
        let token = state["errorType"].as_str().expect("errorType is a string");
        *tokens.entry(token.to_string()).or_default() += 1;

        let code = state.get("providerCode");
        let message = state.get("errorMessage");
        match (code.is_some(), message.is_some()) {
            (true, true) => with_both += 1,
            (false, false) => with_neither += 1,
            _ => {}
        }
        if state.get("quotaResetTime").is_some() {
            with_reset += 1;
            assert_eq!(
                token, "quota_exceeded",
                "only a quota error carries a reset time"
            );
        }
    }

    // The whole vocabulary, exactly once each. A new kind that reaches the
    // wire without a fixture entry fails here.
    let missing: Vec<_> = unc_runtime::wire::ERROR_TYPE_TOKENS
        .iter()
        .copied()
        .filter(|t| tokens.get(*t).copied().unwrap_or_default() != 1)
        .collect();
    let extra: Vec<_> = tokens
        .keys()
        .filter(|t| !unc_runtime::wire::ERROR_TYPE_TOKENS.contains(&t.as_str()))
        .cloned()
        .collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "errored fixture errorType coverage mismatch; missing: {missing:?}; extra: {extra:?}"
    );

    // The shapes that appear only once are the ones a Zod schema is most
    // likely to get wrong, so each must actually be present.
    assert!(with_both > 0, "no entry carries both detail fields");
    assert!(
        with_neither > 0,
        "no entry omits both detail fields — omission is the shape `skip_serializing_if` produces"
    );
    assert_eq!(with_reset, 1, "exactly one entry carries quotaResetTime");
}

/// The optional detail fields must be ABSENT, not `null`, when empty.
///
/// A `null` would be a different shape for the app's `.strict()` schema, and
/// it would force every entry of the shared corpus to be regenerated if the
/// attribute were ever dropped.
#[test]
fn errored_fixture_omits_absent_detail_fields() {
    let entries: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(errored_fixture_path()).unwrap()).unwrap();
    for entry in &entries {
        let state = entry["signal"]["state"].as_object().unwrap();
        for field in ["providerCode", "errorMessage", "quotaResetTime"] {
            if let Some(value) = state.get(field) {
                assert!(
                    !value.is_null(),
                    "{field} is present but null; it must be omitted instead"
                );
            }
        }
    }
}

fn provider_operation_name(op: &unc_runtime::types::ProviderOperation) -> &'static str {
    use unc_runtime::types::ProviderOperation::*;
    match op {
        ResolveUser { .. } => "resolveUser",
        GetPostingIdentity { .. } => "getPostingIdentity",
        ListForgeItems { .. } => "listForgeItems",
        ReadForgeItem { .. } => "readForgeItem",
        ReadConversation { .. } => "readConversation",
        GetCommentTarget { .. } => "getCommentTarget",
        PostComment { .. } => "postComment",
        UpdateComment { .. } => "updateComment",
        DeleteComment { .. } => "deleteComment",
        AddReaction { .. } => "addReaction",
        RemoveReaction { .. } => "removeReaction",
        FindCommentByMarker { .. } => "findCommentByMarker",
        ResolveTagCommit { .. } => "resolveTagCommit",
        ListOpenPullRequestsByHead { .. } => "listOpenPullRequestsByHead",
        GetPullRequestTarget { .. } => "getPullRequestTarget",
        BranchRules { .. } => "branch_rules",
        Probe { .. } => "probe",
        ValidateCredentials { .. } => "validateCredentials",
        VerifyGitPatRepository { .. } => "verifyGitPatRepository",
        CheckBranch { .. } => "checkBranch",
        CheckStartBranch { .. } => "checkStartBranch",
        PushBranch { .. } => "pushBranch",
        RegisterWebhook { .. } => "registerWebhook",
        FindWebhookRegistration { .. } => "findWebhookRegistration",
        UpdateWebhookEvents { .. } => "updateWebhookEvents",
        DeleteWebhook { .. } => "deleteWebhook",
        ListRepoFiles { .. } => "listRepoFiles",
        FindPullRequests { .. } => "findPullRequests",
        CreatePullRequest { .. } => "createPullRequest",
        UpdatePullRequest { .. } => "updatePullRequest",
        GetPullRequest { .. } => "getPullRequest",
        MergePullRequest { .. } => "mergePullRequest",
        ListOpenMergeRequests { .. } => "listOpenMergeRequests",
        GetCollaboratorPermission { .. } => "getCollaboratorPermission",
        GetMemberAccessLevel { .. } => "getMemberAccessLevel",
        ReadCommitChecks { .. } => "readCommitChecks",
        ReadFailedJobDetails { .. } => "readFailedJobDetails",
        ListCiJobArtifacts { .. } => "listCiJobArtifacts",
        UploadCiArtifacts { .. } => "uploadCiArtifacts",
        GitlabBotIdentity => "gitlabBotIdentity",
        GitlabBotCoverage { .. } => "gitlabBotCoverage",
        GitlabBotProjects { .. } => "gitlabBotProjects",
        GitlabProjectLookup { .. } => "gitlabProjectLookup",
        CheckUserPushAccess { .. } => "checkUserPushAccess",
        RequestReviewers { .. } => "request_reviewers",
    }
}

fn assert_provider_authority_fixtures(name: &str, command: &Value, acks: &[Value]) {
    let assert_ack = |result: Value| {
        assert!(
            acks.iter().any(|ack| ack["result"] == result),
            "{name} is missing the ACK result {result}"
        );
    };
    let observation = |repo_id: &str| {
        json!({
            "gitProvider": command["provider"],
            "repoUrl": command["repoUrl"],
            "repoId": repo_id,
        })
    };
    let op = &command["op"];
    match name {
        "registerWebhook" | "findWebhookRegistration" | "updateWebhookEvents" | "deleteWebhook" => {
            assert_eq!(op["expectedRepositoryId"], "8");
            let callback = if name == "deleteWebhook" {
                "url"
            } else {
                "webhookUrl"
            };
            assert_eq!(op[callback], "https://control.example/webhook");
            if name == "registerWebhook" {
                assert_ack(json!({"ok":false,"error":{
                    "class":"deadline","message":"provider operation deadline exceeded","unsent":true
                }}));
            } else if name == "deleteWebhook" {
                assert_ack(json!({"ok":false,"error":{
                    "class":"invalid","message":"HOOK_CALLBACK_MISMATCH","unsent":true
                }}));
            }
        }
        "probe" => {
            assert_eq!(op["expectedRepositoryId"], "17");
            let mut proof = observation("17");
            proof["defaultBranch"] = json!("main");
            assert_ack(json!({"ok":true,"value":proof}));
            assert_ack(json!({"ok":true,"value":{
                "denied":"repository_identity_mismatch","repositoryObservation":observation("18")
            }}));
        }
        "verifyGitPatRepository" => {
            let denied = if command["provider"] == "gitlab" {
                "repository_identity_mismatch"
            } else {
                "write_denied"
            };
            assert_ack(json!({"ok":true,"value":{
                "denied":denied,"repositoryObservation":observation("18")
            }}));
        }
        "gitlabBotCoverage" => {
            assert_eq!(op["includeEvidence"], true);
            let observations = json!([{
                "gitProvider":"gitlab","repoUrl":"https://gitlab.example/Team/Platform","repoId":"91"
            }]);
            assert_eq!(
                acks[0]["result"]["value"]["repositoryObservations"],
                observations
            );
            assert_ack(json!({"ok":true,"value":{
                "denied":"transient","repositoryObservations":observations
            }}));
        }
        _ => {}
    }
}

#[test]
fn secret_operation_corpus_admits_every_command_and_round_trips_acks() {
    use unc_runtime::{
        kbs::{
            envelope::{SealedEnvelope, SecretBinding},
            key_store::AccountKeyStore,
        },
        types::Command,
        wire::{
            validate_protocol_compatibility, wire_command_to_command, CommandAckMessage,
            ControlPlaneMessage, PROTOCOL_VERSION,
        },
    };
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/protocol_secret_operations.json");
    let cases: Vec<Value> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let vectors: Value =
        serde_json::from_str(include_str!("fixtures/sealed_secret_vectors.json")).unwrap();
    let mut keys = AccountKeyStore::default();
    keys.insert_released(
        vectors["account"]["accountId"].as_str().unwrap().into(),
        vectors["account"]["kid"].as_str().unwrap().into(),
        unc_runtime::kbs::client::KeyStatus::Active,
        unc_runtime::kbs::envelope::key_bytes(vectors["account"]["privateKey"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    let mut operations = std::collections::BTreeSet::new();
    let mut verification_providers = std::collections::BTreeSet::new();
    let mut error_classes = std::collections::BTreeSet::new();
    let plaintext = |name| {
        vectors["envelopes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|vector| vector["name"] == name)
            .unwrap()["plaintext"]
            .as_str()
            .unwrap()
    };
    let assert_gitlab_credentials =
        |owner: unc_runtime::types::VerifiedRepoOwner,
         token: unc_runtime::kbs::SecretString,
         probe: Option<unc_runtime::types::RepoProbeCredential>| {
            assert_eq!(owner.provider, unc_runtime::types::GitProviderKind::Gitlab);
            assert_eq!(owner.forge_origin, "https://gitlab.example");
            assert_eq!(owner.repository_id, "91");
            assert_eq!(token.as_str(), plaintext("gitlab-user-write"));
            let probe = probe.expect("separate project read credential");
            assert_eq!(
                probe.auth_scheme,
                unc_runtime::types::GitAuthScheme::GitlabPrivateToken
            );
            assert_eq!(probe.git_token.as_str(), plaintext("gitlab-project-probe"));
        };
    let mut renewal_count = 0;
    let mut refusal_count = 0;
    let mut permission_count = 0;
    let mut refresh_count = 0;
    let mut update_count = 0;
    for case in cases {
        let mut message: ControlPlaneMessage =
            serde_json::from_value(case["message"].clone()).unwrap();
        validate_protocol_compatibility(&message).unwrap();
        message
            .command
            .open_secrets(&keys)
            .unwrap_or_else(|error| panic!("{}: {error}", case["name"]));
        let command = wire_command_to_command(message.command).unwrap();
        let acks = case["acks"].as_array().unwrap();
        assert!(!acks.is_empty());
        for ack in acks {
            let decoded: CommandAckMessage = serde_json::from_value(ack.clone()).unwrap();
            assert_eq!(decoded.v, PROTOCOL_VERSION);
            assert_eq!(decoded.command_id, message.command_id);
            if !decoded.accepted {
                assert_eq!(
                    decoded.error_code.as_deref(),
                    Some("redaction_capacity_exceeded")
                );
                assert_eq!(
                    decoded.error.as_deref(),
                    Some("runtime redaction registry is full")
                );
                assert!(decoded.result.is_none());
            }
            assert_eq!(serde_json::to_value(&decoded).unwrap(), *ack);
        }
        match command {
            Command::PrepareRepo {
                repo_url,
                verified_owner,
                git_token,
                auth_scheme,
            } => {
                assert_eq!(repo_url, "https://github.com/owner/repo");
                assert_eq!(verified_owner.repository_id, "17");
                assert!(!git_token.is_empty());
                assert_eq!(
                    auth_scheme,
                    Some(unc_runtime::types::GitAuthScheme::GithubToken)
                );
                assert!(acks[0].get("result").is_none());
            }
            Command::GitPush {
                pinned,
                agent_id,
                repo_url,
                verified_owner,
                git_token,
                auth_scheme,
                probe_credential,
                branch,
                push_id,
                expected_remote_head_sha,
                already_landed_proof_sha,
                ..
            } => {
                assert_eq!(agent_id.to_string(), "1");
                assert_eq!(branch, "feature/x");
                assert_eq!(push_id, "explicit-lease");
                assert_eq!(expected_remote_head_sha, Some("a".repeat(40)));
                assert_eq!(already_landed_proof_sha, None);
                assert_eq!(acks[0]["result"]["started"], true);
                if case["name"] == "git-push-explicit-lease" {
                    assert_eq!(pinned.unwrap().source_sha, Some("c".repeat(40)));
                }
                if case["name"] == "gitlab-oauth-push" {
                    assert_eq!(repo_url, "https://gitlab.example/team/repo");
                    assert_eq!(
                        auth_scheme,
                        Some(unc_runtime::types::GitAuthScheme::GitlabOauth)
                    );
                    assert_gitlab_credentials(verified_owner, git_token, probe_credential);
                } else {
                    assert_eq!(repo_url, "https://github.com/owner/repo");
                    assert_eq!(verified_owner.repository_id, "17");
                    assert!(probe_credential.is_none());
                }
            }
            Command::GitPushSsh {
                agent_id,
                repo_url,
                verified_owner,
                task_id,
                worktree_path,
                expected_execution_generation,
                expected_spawn_incarnation_id,
                branch,
                push_id,
                expected_remote_head_sha,
                already_landed_proof_sha,
                ..
            } => {
                assert_eq!(agent_id.to_string(), "1");
                assert_eq!(repo_url, "https://github.com/owner/repo");
                assert_eq!(verified_owner.repository_id, "17");
                assert_eq!(task_id, "9");
                assert_eq!(worktree_path, "/runtime/repos/worktrees/opaque-bucket/1");
                assert_eq!(expected_execution_generation, 7);
                assert_eq!(
                    expected_spawn_incarnation_id.to_string(),
                    "00000000-0000-4000-8000-00000000c005"
                );
                assert_eq!(branch, "feature/x");
                assert_eq!(push_id, "explicit-lease");
                assert_eq!(expected_remote_head_sha, Some("a".repeat(40)));
                assert_eq!(already_landed_proof_sha, None);
                assert_eq!(acks[0]["result"]["started"], true);
            }

            Command::GetGitPushStatus { agent_id, push_id } => {
                assert_eq!(agent_id.to_string(), "1");
                assert_eq!(push_id, "push-credential-renewal");
                assert_eq!(acks[0]["result"]["running"], false);
            }
            Command::SetGitPushSshPermission {
                push_id,
                permission_id,
                allowed,
            } => {
                permission_count += 1;
                let request = corpus()
                    .into_iter()
                    .find(|entry| entry["signal"]["type"] == "GitPushSshPermissionRequested")
                    .expect("SSH permission signal fixture");
                assert_eq!(request["signal"]["pushId"], push_id);
                assert_eq!(request["signal"]["permissionId"], permission_id.to_string());
                assert!(allowed);
                assert!(acks[0].get("result").is_none());
            }
            Command::RefuseGitPushCredentialRenewal {
                push_id,
                renewal_id,
                repo_url,
            } => {
                refusal_count += 1;
                assert_eq!(push_id, "push-credential-renewal");
                assert_eq!(
                    renewal_id.to_string(),
                    "00000000-0000-4000-8000-00000000c004"
                );
                assert_eq!(repo_url, "https://github.com/owner/repo");
                assert!(acks[0].get("result").is_none());
            }
            Command::RenewGitPushCredential {
                push_id,
                renewal_id,
                repo_url,
                verified_owner,
                git_token,
                probe_credential,
                auth_scheme,
                credential_expires_at,
            } => {
                renewal_count += 1;
                assert_eq!(push_id, "push-credential-renewal");
                assert_eq!(
                    renewal_id.to_string(),
                    "00000000-0000-4000-8000-00000000c004"
                );
                if case["name"] == "renew-gitlab-oauth-credential" {
                    assert_eq!(repo_url, "https://gitlab.example/team/repo");
                    assert_eq!(auth_scheme, unc_runtime::types::GitAuthScheme::GitlabOauth);
                    assert_gitlab_credentials(verified_owner, git_token, probe_credential);
                } else {
                    assert_eq!(repo_url, "https://github.com/owner/repo");
                    assert_eq!(verified_owner.repository_id, "17");
                    assert!(!git_token.is_empty());
                    assert!(probe_credential.is_none());
                    assert_eq!(auth_scheme, unc_runtime::types::GitAuthScheme::GithubToken);
                }
                assert_eq!(credential_expires_at, None);
                assert!(acks[0].get("result").is_none());
            }
            Command::ProviderOp {
                op,
                token,
                existence_token,
                deadline_ms,
                ..
            } => {
                let name = provider_operation_name(&op);
                assert_provider_authority_fixtures(name, &case["message"]["command"], acks);
                let new_operation = operations.insert(name);
                if name == "verifyGitPatRepository" {
                    let provider = case["message"]["command"]["provider"].as_str().unwrap();
                    assert!(verification_providers.insert(provider.to_owned()));
                    let expected_id = &case["message"]["command"]["op"]["expectedRepositoryId"];
                    let success = &acks[0]["result"]["value"];
                    assert_eq!(success["gitProvider"], provider);
                    assert_eq!(success["repoId"], "17");
                    assert_eq!(success["owner"]["userId"], "42");
                    if provider == "gitlab" {
                        assert_eq!(expected_id, "17");
                        assert_eq!(success["expiresAt"], "2030-01-01T00:00:00Z");
                        assert_eq!(success["membershipExpiresAt"], "2029-12-01T00:00:00Z");
                    } else {
                        assert!(case["message"]["command"]["op"]
                            .get("expectedRepositoryId")
                            .is_none());
                        assert!(success["expiresAt"].is_null());
                        assert_eq!(success.get("membershipExpiresAt"), Some(&Value::Null));
                    }
                    let membership_denials: Vec<_> = acks
                        .iter()
                        .map(|ack| &ack["result"]["value"])
                        .filter(|value| value["denied"] == "membership_expired")
                        .collect();
                    if provider == "gitlab" {
                        assert_eq!(
                            membership_denials,
                            vec![&serde_json::json!({
                                "denied":"membership_expired","repoId":"17",
                                "membershipExpiresAt":"2020-12-01T00:00:00Z",
                                "repositoryObservation": {
                                    "gitProvider":"gitlab",
                                    "repoId":"17",
                                    "repoUrl":"https://gitlab.example/team/repo",
                                },
                            })]
                        );
                    } else {
                        assert!(membership_denials.is_empty());
                    }
                    let denied = acks
                        .iter()
                        .filter_map(|ack| ack["result"]["value"]["denied"].as_str())
                        .filter(|denied| *denied != "membership_expired")
                        .collect::<std::collections::BTreeSet<_>>();
                    assert_eq!(
                        denied,
                        std::collections::BTreeSet::from([
                            "credential_rejected",
                            "repository_identity_mismatch",
                            "write_denied",
                            "public_write_unverified",
                            "unverified",
                            "transient",
                        ])
                    );
                } else {
                    assert!(new_operation, "duplicate {name}");
                }
                if matches!(name, "checkBranch" | "pushBranch" | "listRepoFiles") {
                    assert_eq!(
                        case["message"]["command"]["op"]["expectedRepositoryId"],
                        "17"
                    );
                }
                if name == "checkStartBranch" {
                    let operation = &case["message"]["command"]["op"];
                    assert_eq!(operation["expectedRepositoryId"], "17");
                    assert_eq!(operation["credentialMode"], "split");
                    assert!(!existence_token
                        .expect("sealed existence credential")
                        .is_empty());
                    let mixed = &acks[1]["result"]["value"];
                    assert_eq!(mixed["signing"]["value"]["credentialRejected"], true);
                    assert_eq!(mixed["existence"]["error"]["httpStatus"], 403);
                } else {
                    assert!(existence_token.is_none());
                }
                if name == "pushBranch" {
                    assert_eq!(
                        case["message"]["command"]["op"]["baseShaOrRef"],
                        "refs/heads/main"
                    );
                }
                if matches!(
                    name,
                    "registerWebhook"
                        | "findWebhookRegistration"
                        | "updateWebhookEvents"
                        | "deleteWebhook"
                ) {
                    let wire = &case["message"]["command"]["op"];
                    assert_eq!(wire["expectedRepositoryId"], "8");
                    if name == "registerWebhook" {
                        assert!(acks.iter().any(|ack| {
                            let error = &ack["result"]["error"];
                            error["class"] == "deadline" && error["unsent"] == true
                        }));
                    } else if name == "deleteWebhook" {
                        assert_eq!(wire["url"], "https://control.example/webhook");
                        assert!(acks.iter().any(|ack| {
                            let error = &ack["result"]["error"];
                            error["class"] == "invalid"
                                && error["message"] == "HOOK_CALLBACK_MISMATCH"
                                && error["unsent"] == true
                        }));
                    }
                }
                if matches!(
                    name,
                    "findPullRequests"
                        | "createPullRequest"
                        | "updatePullRequest"
                        | "getPullRequest"
                        | "readFailedJobDetails"
                        | "listCiJobArtifacts"
                        | "uploadCiArtifacts"
                        | "readCommitChecks"
                ) {
                    assert_eq!(
                        case["message"]["command"]["op"]["expectedRepositoryId"],
                        "8"
                    );
                }
                if matches!(
                    name,
                    "getPostingIdentity"
                        | "listForgeItems"
                        | "readForgeItem"
                        | "readConversation"
                        | "getCommentTarget"
                        | "postComment"
                        | "updateComment"
                        | "deleteComment"
                        | "addReaction"
                        | "removeReaction"
                        | "findCommentByMarker"
                        | "getPullRequestTarget"
                        | "listOpenPullRequestsByHead"
                        | "resolveTagCommit"
                        | "getCollaboratorPermission"
                        | "getMemberAccessLevel"
                ) {
                    assert_eq!(
                        case["message"]["command"]["op"]["expectedRepositoryId"],
                        "7"
                    );
                }
                assert_eq!(
                    serde_json::to_value(op).unwrap(),
                    case["message"]["command"]["op"]
                );
                assert!(!token.is_empty());
                assert_eq!(deadline_ms, 120000);
                assert!(acks.iter().any(|ack| ack["result"]["ok"] == true));
                assert!(acks.iter().any(|ack| ack["result"]["ok"] == false));
                for ack in acks.iter().filter(|ack| ack["result"]["ok"] == true) {
                    let value = &ack["result"]["value"];
                    if name == "readConversation" {
                        assert!(value["truncated"].is_boolean());
                        let messages = value["messages"].as_array().unwrap();
                        assert!(messages.len() <= 100);
                        for message in messages {
                            assert!(message["id"].is_string());
                            assert!(
                                message["authorId"].is_null() || message["authorId"].is_string()
                            );
                            assert!(
                                message["authorName"].is_null()
                                    || message["authorName"].is_string()
                            );
                            assert!(message["body"].is_string());
                            assert!(message["createdAt"].is_string());
                            assert!(message["url"].is_null() || message["url"].is_string());
                            assert!(message["isBot"].is_boolean());
                        }
                    }
                    let receipt = match name {
                        "postComment" | "updateComment" | "getPostingIdentity" => Some(value),
                        "findCommentByMarker" if value["status"] == "found" => {
                            Some(&value["comment"])
                        }
                        _ => None,
                    };
                    if let Some(receipt) = receipt {
                        assert_eq!(
                            receipt["authorId"], "42",
                            "missing provider author in {name}"
                        );
                    }
                    if name == "resolveUser" {
                        assert_eq!(
                            value,
                            &serde_json::json!({"userId":"42","login":"dependabot[bot]"})
                        );
                        assert_eq!(case["message"]["command"]["repoUrl"], "https://github.com");
                        assert_eq!(case["message"]["command"]["provider"], "github");
                        assert_eq!(
                            case["message"]["command"]["op"],
                            serde_json::json!({"type":"resolveUser","login":"dependabot[bot]"})
                        );
                    }
                    if name == "getPostingIdentity" {
                        assert_eq!(value["login"], "unc-forge[bot]");
                        assert_eq!(value.as_object().unwrap().len(), 2);
                    }
                }
                for ack in acks.iter().filter(|ack| ack["result"]["ok"] == false) {
                    let error = &ack["result"]["error"];
                    assert!(error["message"].is_string());
                    error_classes.insert(error["class"].as_str().unwrap().to_string());
                }
            }
            Command::McpOAuthRefresh {
                server_url,
                refresh_token,
                sealing_context,
                ..
            } => {
                refresh_count += 1;
                assert!(!refresh_token.is_empty());
                assert_eq!(
                    sealing_context.active_kid,
                    vectors["account"]["kid"].as_str().unwrap()
                );
                assert!(acks
                    .iter()
                    .any(|ack| ack["result"]["value"]["refreshToken"].is_object()));
                assert!(acks.iter().any(|ack| ack["result"]["ok"] == true
                    && ack["result"]["value"]["refreshToken"].is_null()));
                for ack in acks.iter().filter(|ack| ack["result"]["ok"] == true) {
                    for (name, purpose) in [
                        ("accessToken", "mcp-oauth-access"),
                        ("refreshToken", "mcp-oauth-refresh"),
                    ] {
                        let value = &ack["result"]["value"][name];
                        if value.is_null() {
                            continue;
                        }
                        let envelope: SealedEnvelope =
                            serde_json::from_value(value.clone()).unwrap();
                        envelope
                            .validate_binding(&SecretBinding::new(purpose, &server_url, ""))
                            .unwrap();
                        assert!(!keys.open(&envelope).unwrap().is_empty());
                    }
                }
            }
            Command::UpdateMcpServers {
                mcp_config_revision,
                servers,
                ..
            } => {
                update_count += 1;
                if mcp_config_revision == 10 {
                    assert_eq!(servers.len(), 1);
                    assert!(matches!(
                        servers["fetch"],
                        unc_runtime::types::McpUpstreamServer::Stdio(_)
                    ));
                } else {
                    assert_eq!(mcp_config_revision, 9);
                    assert_eq!(servers.len(), 3);
                    assert!(servers["bearer"].http().unwrap().auth.bearer.is_some());
                    assert!(servers["static"]
                        .http()
                        .unwrap()
                        .auth
                        .headers
                        .contains_key("X-Api-Key"));
                    assert!(servers["oauth"].http().unwrap().auth.oauth_access.is_some());
                }
                assert!(acks[0].get("result").is_none());
            }
            _ => panic!("unexpected secret command"),
        }
    }
    assert_eq!(
        operations,
        std::collections::BTreeSet::from([
            "branch_rules",
            "probe",
            "validateCredentials",
            "verifyGitPatRepository",
            "checkBranch",
            "checkStartBranch",
            "pushBranch",
            "registerWebhook",
            "findWebhookRegistration",
            "updateWebhookEvents",
            "deleteWebhook",
            "listRepoFiles",
            "findPullRequests",
            "createPullRequest",
            "updatePullRequest",
            "getPullRequest",
            "mergePullRequest",
            "listOpenMergeRequests",
            "getCollaboratorPermission",
            "getMemberAccessLevel",
            "readCommitChecks",
            "readFailedJobDetails",
            "listCiJobArtifacts",
            "uploadCiArtifacts",
            "gitlabBotIdentity",
            "gitlabBotCoverage",
            "gitlabBotProjects",
            "gitlabProjectLookup",
            "checkUserPushAccess",
            "request_reviewers",
            "getPostingIdentity",
            "resolveUser",
            "readConversation",
            "listForgeItems",
            "readForgeItem",
            "getCommentTarget",
            "postComment",
            "updateComment",
            "deleteComment",
            "addReaction",
            "removeReaction",
            "findCommentByMarker",
            "resolveTagCommit",
            "listOpenPullRequestsByHead",
            "getPullRequestTarget",
        ])
    );
    assert_eq!(
        verification_providers,
        std::collections::BTreeSet::from(["github".to_owned(), "gitlab".to_owned()])
    );
    assert_eq!(
        error_classes,
        std::collections::BTreeSet::from(
            [
                "not_found",
                "unauthorized",
                "forbidden",
                "repository_identity_mismatch",
                "create_refused",
                "merge_refused",
                "merge_raced",
                "merge_target_changed",
                "conflict",
                "rate_limited",
                "transient",
                "ambiguous",
                "invalid",
                "deadline",
                "redaction_capacity_exceeded"
            ]
            .map(str::to_string)
        )
    );
    assert_eq!(renewal_count, 2);
    assert_eq!(refusal_count, 1);
    assert_eq!(permission_count, 1);
    assert_eq!(refresh_count, 1);
    assert_eq!(update_count, 2);
}

#[test]
fn custom_mcp_signals_require_complete_producer_identity() {
    for kind in ["ExternalMcpCall", "McpCredentialsStale", "McpStdioExited"] {
        let entry = ordered_entry(kind);
        for field in ["executionGeneration", "spawnIncarnationId"] {
            let mut bad = entry.clone();
            bad["signal"].as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<SignalEnvelope>(bad).is_err(),
                "{kind} {field}"
            );
        }
        let mut zero = entry.clone();
        zero["signal"]["executionGeneration"] = 0.into();
        let decoded: SignalEnvelope = serde_json::from_value(zero).unwrap();
        validate_signal_envelope(&decoded).unwrap();
        let mut bad = entry;
        bad["signal"]["executionGeneration"] = 9_007_199_254_740_992u64.into();
        let decoded: SignalEnvelope = serde_json::from_value(bad).unwrap();
        assert!(validate_signal_envelope(&decoded).is_err());
    }
}

#[test]
fn stdio_exit_signal_has_fixed_errors_and_byte_bounded_diagnostics() {
    let entry = ordered_entry("McpStdioExited");
    for error in [
        "launcher not found",
        "spawn failed",
        "initialize timed out",
        "stdout message exceeded limit",
        "malformed stdout",
    ] {
        let mut value = entry.clone();
        value["signal"]["error"] = error.into();
        let decoded: SignalEnvelope = serde_json::from_value(value).unwrap();
        validate_signal_envelope(&decoded).unwrap();
    }
    let mut bad = entry.clone();
    bad["signal"]["error"] = "arbitrary child output".into();
    assert!(serde_json::from_value::<SignalEnvelope>(bad).is_err());
    for (count, accepted) in [(2048, true), (2049, false)] {
        let mut value = entry.clone();
        value["signal"]["stderrTail"] = "é".repeat(count).into();
        let decoded: SignalEnvelope = serde_json::from_value(value).unwrap();
        assert_eq!(validate_signal_envelope(&decoded).is_ok(), accepted);
    }
}

// ---------------------------------------------------------------------------
// `GitPushFinished` error classes — their own fixture.
//
// `protocol_signals.json` keeps exactly one `GitPushFinished` (the
// `remote_head_moved` sample). Every class a failed push can carry gets an
// entry here instead, so the control plane parses each one.
// ---------------------------------------------------------------------------

fn git_push_classes_fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/protocol_git_push_finished_classes.json")
}

/// Build one failed-push envelope per push error class through the production
/// converter. `ShutdownCancelled` is spawn-only and never reaches a push.
fn generate_git_push_class_envelopes() -> Vec<SignalEnvelope> {
    use unc_runtime::types::{ErrorClass, Signal};
    use unc_runtime::wire::{signal_to_wire, PROTOCOL_VERSION};

    let cases = [
        (ErrorClass::Transient, "git command failed: push failed: unexpected http status code: 503"),
        (ErrorClass::Permanent, "git command failed: push failed: pre-receive hook declined"),
        (ErrorClass::AuthRejected, "git command failed: push failed: unexpected http status code: 401"),
        (ErrorClass::RemoteHeadMoved, "ExpectedRemoteRefMoved: remote branch changed"),
        (
            ErrorClass::PermissionDenied,
            "git command failed: the personal access token cannot update .github/workflows: grant workflow scope for a classic PAT or Workflows write for a fine-grained PAT, reconnect it, then retry the push.",
        ),
    ];
    cases
        .into_iter()
        .enumerate()
        .map(|(i, (class, error))| SignalEnvelope {
            emitted_at: None,
            ordinal: None,
            v: PROTOCOL_VERSION,
            kind: "signal".to_string(),
            signal_id: uuid::Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_d000 + i as u128),
            signal: signal_to_wire(
                &Signal::GitPushFinished {
                    push_id: format!("push-class-{i}"),
                    branch: "feature/x".into(),
                    head_sha: None,
                    attempted_head_sha: None,
                    error: Some(error.into()),
                    error_class: Some(class),
                    merge_conflict: false,
                },
                None,
            ),
        })
        .collect()
}

/// Regenerates the fixture and fails whenever a push class changes.
#[test]
fn git_push_class_fixture_is_generated_from_rust() {
    let generated = format!(
        "{}\n",
        serde_json::to_string_pretty(&generate_git_push_class_envelopes()).unwrap()
    );
    let path = git_push_classes_fixture_path();
    let committed = std::fs::read_to_string(&path).unwrap_or_default();
    if committed != generated {
        std::fs::write(&path, &generated).unwrap();
        panic!(
            "the GitPushFinished class fixture changed.\n\
             {} has been regenerated — review the diff, commit it, and make sure\n\
             app/src/server/runtime/protocol.ts still parses every class.",
            path.display()
        );
    }
}

#[test]
fn git_push_class_fixture_round_trips_every_push_class() {
    let entries: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(git_push_classes_fixture_path()).unwrap())
            .unwrap();
    let mut classes = Vec::new();
    for entry in &entries {
        let envelope: SignalEnvelope = serde_json::from_value(entry.clone()).unwrap();
        validate_signal_envelope(&envelope).unwrap();
        assert!(matches!(
            envelope.signal,
            WireSignal::GitPushFinished { .. }
        ));
        assert_eq!(serde_json::to_value(envelope).unwrap(), *entry);
        classes.push(entry["signal"]["errorClass"].as_str().unwrap().to_owned());
    }
    assert_eq!(
        classes,
        [
            "transient",
            "permanent",
            "auth_rejected",
            "remote_head_moved",
            "permission_denied"
        ]
    );
}
