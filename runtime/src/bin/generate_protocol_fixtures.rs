#[path = "../fixture_json.rs"]
mod fixture_json;
use fixture_json::formatted_json;

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use unc_runtime::wire::{validate_signal_envelope, SignalEnvelope};

fn normalize_signals(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    let mut seeds: Vec<Value> =
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    for seed in &mut seeds {
        seed["v"] = json!(unc_runtime::wire::PROTOCOL_VERSION);
        seed["emittedAt"] = json!(1_798_905_600_000u64);
        if seed["signal"]["type"] == "AgentStateChanged" {
            seed["signal"]["rssBytes"] = json!(432_013_312u64);
            seed["signal"]["cpuPercent"] = json!(37.5);
        }
        // Process-memory status and other outbox-free signals have no disk ordinal.
        if matches!(
            seed["signal"]["type"].as_str(),
            Some(
                "Handshake"
                    | "ActiveAgents"
                    | "RuntimeDraining"
                    | "PtyOutput"
                    | "AdapterCatalogUpdated"
                    | "ContextLength"
                    | "TokenUsage"
                    | "AgentResponseDelta"
                    | "RepoFetchDue"
                    | "SpawnProgress"
                    | "ToolchainsInstallStarted"
                    | "ToolchainsInstallFinished"
            )
        ) {
            seed.as_object_mut().unwrap().remove("ordinal");
        } else {
            seed["ordinal"] = json!(42);
        }
        if seed["signal"]["type"] == "Handshake" {
            seed["signal"]["store"] = json!({"encrypted":false,"tokenKid":null});
            seed["signal"].as_object_mut().unwrap().remove("apiKey");
            seed["signal"]
                .as_object_mut()
                .unwrap()
                .remove("admissionToken");
            seed["signal"]
                .as_object_mut()
                .unwrap()
                .remove("runtimePublicKey");
            seed["signal"]["admission"] = json!({"kind":"local","admissionToken":"fixture-admission-token","runtimePublicKey":"vujAQfEjR5vq2yRM237AVbQODyiqhAcdvRMb6DLZxx0"});
            seed["signal"]["capabilities"] =
                json!(["opencode-auth-v1", "mcp-stdio-v1", "toolchains-v1"]);
        }
        // v24 model tiers: every opus entry in a catalog carries `deep`.
        for key in ["availableAdapters", "adapters"] {
            if let Some(adapters) = seed["signal"].get_mut(key).and_then(Value::as_array_mut) {
                for model in adapters
                    .iter_mut()
                    .filter_map(|a| a["models"].as_array_mut())
                    .flatten()
                    .filter(|m| m["family"] == "opus")
                {
                    model["tier"] = json!("deep");
                }
            }
        }
        if seed["signal"]["type"] == "DevServerFailed" && seed["signal"]["phase"].is_null() {
            seed["signal"]["phase"] = json!("boot");
        }
        if seed["signal"]["type"] == "HeartbeatTimeout" {
            seed["signal"]["type"] = json!("AgentInactivityObserved");
        }
    }
    if !seeds
        .iter()
        .any(|e| e["signal"]["type"] == "AgentArtifactFailed")
    {
        seeds.push(json!({"v":unc_runtime::wire::PROTOCOL_VERSION,"kind":"signal","signalId":"00000000-0000-4000-8000-00000000fa11","emittedAt":1_798_905_600_000u64,"ordinal":42,
            "signal":{"type":"AgentArtifactFailed","agentId":"1","executionGeneration":7,"spawnIncarnationId":"11111111-1111-4111-8111-111111111111","presentId":"present-failed","error":"upload failed"}}));
    }
    if !seeds
        .iter()
        .any(|e| e["signal"]["type"] == "GitPushSshPermissionRequested")
    {
        seeds.push(json!({"v":unc_runtime::wire::PROTOCOL_VERSION,"kind":"signal",
            "signalId":"00000000-0000-4000-8000-00000000fa18","emittedAt":1_798_905_600_000u64,"ordinal":42,
            "signal":{"type":"GitPushSshPermissionRequested","pushId":"push-ssh-permission",
                      "permissionId":"00000000-0000-4000-8000-00000000c006"}}));
    }
    let failure = json!({
        "v":unc_runtime::wire::PROTOCOL_VERSION,
        "kind":"signal",
        "signalId":"00000000-0000-4000-8000-00000000fa12",
        "emittedAt":1_798_905_600_000u64,
        "ordinal":42,
        "signal": {
            "type":"RuntimeOperationFailed",
            "failureId":"snapshot:00000000-0000-4000-8000-00000000fa13:upload",
            "operation":"snapshot_upload",
            "scope":{"kind":"execution","agentId":"1","executionGeneration":7,
                     "spawnIncarnationId":"11111111-1111-4111-8111-111111111111"},
            "cause":unc_runtime::types::RuntimeFailureCause::RuntimeAuthRejected,
            "error":"snapshot task upload permanently rejected: HTTP 401 Unauthorized"
        }
    });
    if let Some(seed) = seeds.iter_mut().find(|e| {
        e["signal"]["type"] == "RuntimeOperationFailed"
            && e["signal"]["operation"] == "snapshot_upload"
    }) {
        *seed = failure;
    } else {
        seeds.push(failure);
    }
    if !seeds.iter().any(|e| {
        e["signal"]["type"] == "RuntimeOperationFailed"
            && e["signal"]["operation"] == "worktree_status"
    }) {
        seeds.push(json!({
            "v":unc_runtime::wire::PROTOCOL_VERSION,
            "kind":"signal",
            "signalId":"00000000-0000-4000-8000-00000000fa14",
            "emittedAt":1_798_905_600_000u64,
            "ordinal":42,
            "signal":{
                "type":"RuntimeOperationFailed",
                "failureId":"00000000-0000-4000-8000-00000000fa15",
                "operation":unc_runtime::types::RuntimeOperation::WorktreeStatus,
                "scope":{"kind":"execution","agentId":"1","executionGeneration":7,
                         "spawnIncarnationId":"11111111-1111-4111-8111-111111111111"},
                "cause":unc_runtime::types::RuntimeFailureCause::Timeout,
                "error":"git diff: process deadline exceeded"
            }
        }));
    }
    let mut envelopes: Vec<SignalEnvelope> =
        serde_json::from_value(json!(seeds)).map_err(|error| error.to_string())?;
    if !envelopes.iter().any(|env| {
        matches!(
            env.signal,
            unc_runtime::wire::WireSignal::AdapterCatalogUpdated { .. }
        )
    }) {
        envelopes.push(
            unc_runtime::wire::WireSignal::AdapterCatalogUpdated {
                adapters: vec![unc_runtime::wire::AdapterEntry {
                    id: "claude".into(),
                    name: "Claude".into(),
                    models: vec![
                        unc_runtime::types::ModelEntry {
                            tier: Some(unc_runtime::types::ModelTier::Deep),
                            id: "opus".into(),
                            family: Some("opus".into()),
                            version: Some("4.8".into()),
                            label: Some("Opus".into()),
                            resolves_to: Some("claude-opus-4-8".into()),
                            context_length: Some(1_000_000),
                            output_limit: Some(128_000),
                            efforts: vec!["high".into()],
                        },
                        unc_runtime::types::ModelEntry {
                            tier: Some(unc_runtime::types::ModelTier::Deep),
                            id: "claude-opus-4-8".into(),
                            family: Some("opus".into()),
                            version: Some("4.8".into()),
                            label: Some("Opus 4.8".into()),
                            resolves_to: None,
                            context_length: Some(1_000_000),
                            output_limit: Some(128_000),
                            efforts: vec!["high".into()],
                        },
                    ],
                }],
            }
            .into_envelope(uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000ca7a").unwrap()),
        );
    }
    if !envelopes.iter().any(|envelope| {
        matches!(
            envelope.signal,
            unc_runtime::wire::WireSignal::RepoFetchDue { .. }
        )
    }) {
        envelopes.push(unc_runtime::wire::SignalEnvelope {
            emitted_at: None,
            ordinal: None,
            v: unc_runtime::wire::PROTOCOL_VERSION,
            kind: "signal".into(),
            signal_id: uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000f37c").unwrap(),
            signal: unc_runtime::wire::WireSignal::RepoFetchDue {
                agent_id: "1".into(),
                execution_generation: 7,
                spawn_incarnation_id: "11111111-1111-4111-8111-111111111111".into(),
            },
        });
    }
    if !envelopes.iter().any(|e| {
        matches!(
            e.signal,
            unc_runtime::wire::WireSignal::SpawnProgress { .. }
        )
    }) {
        envelopes.push(unc_runtime::wire::SignalEnvelope {
            emitted_at: Some(1_798_905_600_000),
            ordinal: None,
            v: unc_runtime::wire::PROTOCOL_VERSION,
            kind: "signal".into(),
            signal_id: uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000f38c").unwrap(),
            signal: unc_runtime::wire::WireSignal::SpawnProgress {
                agent_id: "1".into(),
                execution_generation: 7,
                spawn_incarnation_id: "11111111-1111-4111-8111-111111111111".into(),
                phase: unc_runtime::repo::SpawnProgressPhase::Cloning,
                percent: Some(42),
            },
        });
    }
    if !envelopes.iter().any(|e| {
        matches!(
            e.signal,
            unc_runtime::wire::WireSignal::RuntimeDraining { .. }
        )
    }) {
        envelopes.push(unc_runtime::wire::SignalEnvelope {
            emitted_at: Some(1_798_905_600_000),
            ordinal: None,
            v: unc_runtime::wire::PROTOCOL_VERSION,
            kind: "signal".into(),
            signal_id: uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000d7a1").unwrap(),
            signal: unc_runtime::wire::WireSignal::RuntimeDraining {},
        });
    }
    // Build session additions through the same internal-to-wire
    // converter the runtime uses in production. The surrounding corpus keeps
    // one sample for every older WireSignal variant and is normalized below.
    for envelope in &mut envelopes {
        envelope.v = unc_runtime::wire::PROTOCOL_VERSION;
        let repository_stream_epoch = uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000feed")
            .map_err(|error| error.to_string())?;
        match &mut envelope.signal {
            unc_runtime::wire::WireSignal::SpawnFailed {
                error_class, error, ..
            } => {
                *error_class = Some(unc_runtime::types::ErrorClass::AuthRejected);
                *error =
                    "git command failed: git fetch origin failed: unexpected http status code: 401"
                        .into();
            }
            unc_runtime::wire::WireSignal::AgentSpawned {
                checked_out_head_sha,
                ..
            } => {
                *checked_out_head_sha = Some("a".repeat(40));
            }
            unc_runtime::wire::WireSignal::GitPushFinished {
                error_class,
                error,
                head_sha,
                branch,
                ..
            } => {
                *error_class = Some(unc_runtime::types::ErrorClass::Transient);
                *error = Some(format!("git command failed: git push origin {branch} failed: unexpected http status code: 503"));
                *head_sha = None;
            }
            unc_runtime::wire::WireSignal::WorktreeChanged {
                stream_epoch,
                state_sequence,
                assigned_branch,
                assigned_branch_head,
                ..
            } => {
                *stream_epoch = Some(repository_stream_epoch);
                *state_sequence = Some(5);
                // Set here rather than in the seed file for the same reason
                // the stream fields are: this loop is what the corpus covers,
                // and an optional field left `None` serializes to nothing at
                // all, so the fixture would carry no evidence of it.
                *assigned_branch = Some("unc/t-1/coordinator".to_string());
                *assigned_branch_head = Some("a".repeat(40));
            }
            unc_runtime::wire::WireSignal::CommitDetected {
                stream_epoch,
                state_sequence,
                ..
            } => {
                *stream_epoch = Some(repository_stream_epoch);
                *state_sequence = Some(6);
            }
            unc_runtime::wire::WireSignal::Handshake {
                instance_id,
                capabilities,
                ..
            } => {
                *capabilities = ["opencode-auth-v1", "mcp-stdio-v1", "toolchains-v1"]
                    .into_iter()
                    .map(str::to_owned)
                    .collect();
                *instance_id = Some(
                    uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000beef")
                        .map_err(|error| error.to_string())?,
                );
            }
            _ => {}
        }
        let replacement = match &envelope.signal {
            unc_runtime::wire::WireSignal::SessionStarted {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                session_id,
                resumable,
                replaces_session_id,
            } => Some(unc_runtime::types::Signal::SessionStarted {
                agent_id: unc_runtime::types::AgentId::new(agent_id.clone()),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id
                    .as_deref()
                    .map(uuid::Uuid::parse_str)
                    .transpose()
                    .map_err(|error| error.to_string())?,
                session_id: session_id.clone(),
                resumable: *resumable,
                replaces_session_id: replaces_session_id.clone(),
            }),
            unc_runtime::wire::WireSignal::SessionResumable {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                session_id,
            } => Some(unc_runtime::types::Signal::SessionResumable {
                agent_id: unc_runtime::types::AgentId::new(agent_id.clone()),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id
                    .as_deref()
                    .map(uuid::Uuid::parse_str)
                    .transpose()
                    .map_err(|error| error.to_string())?,
                session_id: session_id.clone(),
            }),
            _ => None,
        };
        if let Some(signal) = replacement {
            envelope.signal = unc_runtime::wire::signal_to_wire(&signal, None);
        }
    }
    use unc_runtime::types::{AgentId, McpCallStatus, McpCredentialsStaleReason, Signal};
    let incarnation = uuid::Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
    for (id, signal) in [
        (
            "00000000-0000-4000-8000-00000000c005",
            Signal::GitPushFinished {
                push_id: "push-remote-head-moved".into(),
                branch: "feature/x".into(),
                head_sha: None,
                attempted_head_sha: None,
                error: Some("ExpectedRemoteRefMoved: remote branch changed".into()),
                error_class: Some(unc_runtime::types::ErrorClass::RemoteHeadMoved),
                merge_conflict: false,
            },
        ),
        (
            "00000000-0000-4000-8000-00000000c003",
            Signal::GitPushCredentialRenewalRequested {
                push_id: "push-credential-renewal".into(),
                renewal_id: uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000c004").unwrap(),
            },
        ),
        (
            "00000000-0000-4000-8000-00000000c001",
            Signal::ExternalMcpCall {
                agent_id: AgentId::new("1"),
                execution_generation: 7,
                spawn_incarnation_id: incarnation,
                alias: "oauth".into(),
                integration_id: "integration-oauth".into(),
                invocation_id: uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000ca11")
                    .unwrap(),
                method: "tools/call".into(),
                tool: Some("search".into()),
                status: McpCallStatus::Error,
                http_status: 401,
                latency_ms: 125,
                error: Some("Upstream refused credentials".into()),
            },
        ),
        (
            "00000000-0000-4000-8000-00000000c002",
            Signal::McpCredentialsStale {
                agent_id: AgentId::new("1"),
                execution_generation: 7,
                spawn_incarnation_id: incarnation,
                alias: "oauth".into(),
                integration_id: "integration-oauth".into(),
                credential_revision: 3,
                reason: McpCredentialsStaleReason::Unauthorized,
            },
        ),
        (
            "00000000-0000-4000-8000-00000000c006",
            Signal::McpStdioExited {
                agent_id: AgentId::new("1"),
                execution_generation: 7,
                spawn_incarnation_id: incarnation,
                alias: "fetch".into(),
                integration_id: "integration-stdio".into(),
                launch_id: uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000c007").unwrap(),
                command: unc_runtime::types::McpStdioCommand::Uvx,
                package: "mcp-server-fetch".into(),
                exit_code: Some(1),
                signal: None,
                error: None,
                stderr_tail: "server startup failed".into(),
            },
        ),
    ] {
        let wire = unc_runtime::wire::signal_to_wire(&signal, None);
        let kind = serde_json::to_value(&wire).unwrap()["type"].clone();
        envelopes
            .retain(|envelope| serde_json::to_value(&envelope.signal).unwrap()["type"] != kind);
        envelopes.push(wire.into_envelope(uuid::Uuid::parse_str(id).unwrap()));
    }
    for envelope in &envelopes {
        validate_signal_envelope(envelope)?;
    }
    formatted_json(&envelopes)
}

fn secret_vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../tests/fixtures/sealed_secret_vectors.json"
    ))
    .unwrap()
}
fn secret_vector(purpose: &str) -> Value {
    secret_vectors()["envelopes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| {
            case["bind"]["purpose"] == purpose
                && case["plaintext"]
                    .as_str()
                    .is_some_and(|text| !text.is_empty())
        })
        .unwrap()
        .clone()
}
fn sealed(purpose: &str) -> Value {
    secret_vector(purpose)["envelope"].clone()
}
fn sealed_named(name: &str) -> Value {
    secret_vectors()["envelopes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("missing sealed vector {name}"))["envelope"]
        .clone()
}

fn github_owner(id: &str) -> Value {
    json!({"provider":"github", "forgeOrigin":"https://github.com", "repositoryId":id})
}

fn gitlab_owner() -> Value {
    json!({"provider":"gitlab", "forgeOrigin":"https://gitlab.example", "repositoryId":"91"})
}

fn gitlab_probe_credential() -> Value {
    json!({"gitToken":sealed_named("gitlab-project-probe"), "authScheme":"gitlab_private_token"})
}

fn sealed_for_target(purpose: &str, target: &str) -> Value {
    secret_vectors()["envelopes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["bind"]["purpose"] == purpose && case["bind"]["target"] == target)
        .unwrap_or_else(|| panic!("missing sealed vector for {purpose} at {target}"))["envelope"]
        .clone()
}

fn direct_mcp_servers() -> Value {
    let bearer = secret_vector("mcp-bearer");
    let header = secret_vector("mcp-header");
    let oauth = secret_vector("mcp-oauth-access");
    json!({
        "bearer": {"url":bearer["bind"]["target"],"integrationId":"integration-bearer","auth":{"bearer":bearer["envelope"]}},
        "static": {"url":header["bind"]["target"],"integrationId":"integration-static","auth":{"headers":{"X-Api-Key":header["envelope"]}}},
        "oauth": {"url":oauth["bind"]["target"],"integrationId":"integration-oauth","auth":{"oauthAccess":oauth["envelope"],"oauthExpiresAt":"2026-10-18T12:00:00Z","credentialRevision":3}}
    })
}
fn stdio_mcp_server() -> Value {
    json!({"transport":"stdio","integrationId":"integration-stdio","command":"uvx",
        "package":"mcp-server-fetch","args":["--ignore-robots-txt"],"env":{}})
}
fn command_message(id: &str, command: Value) -> Value {
    json!({"v":unc_runtime::wire::PROTOCOL_VERSION,"kind":"command","commandId":id,"command":command})
}

fn agent_data_commands() -> Value {
    use unc_runtime::wire::{
        ListAgentIdsAckResult, RemoveAgentDataAckResult, RetainedCheckoutSession,
    };

    let done = RemoveAgentDataAckResult {
        done: true,
        retry_soon: None,
        error: None,
        session: None,
    };
    let kept = RemoveAgentDataAckResult {
        done: true,
        retry_soon: None,
        error: None,
        session: Some(RetainedCheckoutSession {
            id: "kept-session".into(),
            resumable: true,
            replaces: Some("previous-session".into()),
        }),
    };
    let busy = RemoveAgentDataAckResult {
        done: false,
        retry_soon: Some(true),
        error: Some("agent data is busy".into()),
        session: None,
    };
    let pending = RemoveAgentDataAckResult {
        done: false,
        retry_soon: None,
        error: Some("could not move agent data".into()),
        session: None,
    };
    json!([
        {
            "command": command_message("01ARZ3NDEKTSV4RRFFQ69G5FA1", json!({"type": "RemoveCheckout", "agentId": 1})),
            "ackResults": [&done, &kept, &busy]
        },
        {
            "command": command_message("01ARZ3NDEKTSV4RRFFQ69G5FA2", json!({"type": "RemoveAgent", "agentId": i32::MAX})),
            "ackResults": [&done, &busy, &pending]
        },
        {
            "command": command_message("01ARZ3NDEKTSV4RRFFQ69G5FA3", json!({"type": "ListAgentIds", "after": null})),
            "ackResults": [ListAgentIdsAckResult { ids: vec![1, 21], next: Some(21) }]
        },
        {
            "command": command_message("01ARZ3NDEKTSV4RRFFQ69G5FA4", json!({"type": "ListAgentIds", "after": 21})),
            "ackResults": [ListAgentIdsAckResult { ids: vec![42, i32::MAX], next: None }]
        }
    ])
}

fn provider_operations() -> Vec<unc_runtime::types::ProviderOperation> {
    use unc_runtime::types::ProviderOperation::*;
    let target = unc_runtime::types::ForgeCommentTarget {
        kind: unc_runtime::types::ForgeCommentKind::Pr,
        number: 7,
    };
    vec![
        BranchRules {
            expected_repository_id:None,
            branch: "main".into(),
            branch_policy_evidence: Some(unc_runtime::types::BranchPolicyAuthority::Installation),
        },
        Probe {expected_repository_id:Some("17".into())},
        ValidateCredentials {
            default_branch: "main".into(),
        },
        CheckBranch {
            expected_repository_id: Some("17".into()),
            branch: "main".into(),
        },
        PushBranch {
            expected_repository_id: Some("17".into()),
            branch_name: "feature".into(),
            base_sha_or_ref: "refs/heads/main".into(),
        },
        RegisterWebhook {
            expected_repository_id: Some("8".into()),
            webhook_url: "https://control.example/webhook".into(),
            secret: "unc-owned-webhook-secret".into(),
            signing_secret: Some("signing-secret-placeholder".into()),
            defer_activation: Some(true),
            registration_id: Some("00000000-0000-4000-8000-000000000001".into()),
        },
        FindWebhookRegistration {
            expected_repository_id: Some("8".into()),
            registration_id: "00000000-0000-4000-8000-000000000001".into(),
            webhook_url: "https://control.example/webhook".into(),
        },
        DeleteWebhook {
            expected_repository_id: Some("8".into()),
            webhook_id: "17".into(),
            url: Some("https://control.example/webhook".into()),
        },
        ListRepoFiles {
            expected_repository_id: Some("17".into()),
            r#ref: "main".into(),
        },
        FindPullRequests {
            expected_repository_id: "8".into(),
            head_branch: "feature".into(),
            base_branch: "main".into(),
        },
        CreatePullRequest {
            expected_head_sha: Some("a".repeat(40)),
            expected_repository_id: "8".into(),
            head_branch: "feature".into(),
            base_branch: "main".into(),
            title: "Change".into(),
            body: Some("Description".into()),
        },
        UpdatePullRequest {
            expected_repository_id: "8".into(),
            number: 7,
            title: Some("Updated".into()),
            body: None,
            state: Some(unc_runtime::types::PullRequestUpdateState::Closed),
        },
        GetPullRequest {
            expected_repository_id: "8".into(),
            number: 7,
        },
        MergePullRequest {
            expected_repository_id: None,
            number: 7,
            expected_head_sha: "a".repeat(40),
            expected_base_branch: "main".into(),
            trace_id: Some("trace-merge".into()),
        },
        ListOpenMergeRequests {
            target_branch: "main".into(),
        },
        ReadCommitChecks {
            separate_pipelines: None, prove_tag_exclusions: None, retained_pipeline_ids: vec![], verify_empty_commit: None,
            expected_pull_request_id: None,
            expected_repository_id: "8".into(),
            sha: "a".repeat(40),
            pull_request_number: Some(7),
        },
        ReadFailedJobDetails {
            expected_repository_id: "8".into(),
            id: "29".into(),
        },
        ListCiJobArtifacts {
            expected_repository_id: "8".into(),
            id: "29".into(),
        },
        UploadCiArtifacts {
            expected_repository_id: "8".into(),
            id: "29".into(),
            scope: "run:13".into(),
            artifact_ids: vec!["41".into(), "42".into()],
            upload_url: "https://control.example/api/ci-artifact-upload/0b5f5e2e-3c4d-4e8f-9a1b-2c3d4e5f6a7b?token=t".into(),
            filename: "ci-artifacts-run-13.zip".into(),
            max_bytes: 104_857_600,
        },
        UpdateWebhookEvents {
            expected_repository_id: Some("8".into()),
            webhook_id: "17".into(),
            webhook_url: "https://control.example/webhook".into(),
            secret: "hook-secret".into(),
            disabled: Some(true),
        },
        GitlabBotIdentity,
        GitlabBotCoverage {
            include_evidence: Some(true),
            user_id: "4242".into(),
        },
        GitlabBotProjects {
            coverage: vec![unc_runtime::types::GitlabCoverageEntry {
                kind: unc_runtime::types::GitlabNamespaceKind::Group,
                path: "team".into(),
            }],
            cursor: Some(unc_runtime::types::GitlabProjectsCursor {
                gitlab_page: 2,
                skip: 3,
            }),
            page_size: Some(50),
        },
        GitlabProjectLookup {
            path: "team/platform".into(),
        },
        GetCollaboratorPermission {
            expected_repository_id: Some("7".into()),
            login: "octocat".into(),
            user_id: "42".into(),
        },
        GetMemberAccessLevel {
            expected_repository_id: Some("7".into()),
            user_id: "42".into(),
        },
        CheckUserPushAccess {
            expected_repository_id:None,
            user_id: "42".into(),
            login: "actor".into(),
        },
        RequestReviewers {
            expected_repository_id: "7".into(),
            number: 7,
            user_id: "42".into(),
            login: "actor".into(),
        },
        PostComment {
            expected_repository_id: "7".into(),
            target,
            body: "Message\n<!-- unc:outbox:123 -->".into(),
        },
        UpdateComment {
            expected_repository_id: "7".into(),
            target,
            comment_id: "19".into(),
            body: "Updated\n<!-- unc:outbox:123 -->".into(),
        },
        DeleteComment {
            expected_repository_id: "7".into(),
            target,
            comment_id: "19".into(),
        },
        AddReaction {
            expected_repository_id: "7".into(),
            target,
            comment_id: "19".into(),
            reaction: unc_runtime::types::ForgeReaction::PlusOne,
            author_id: "42".into(),
        },
        RemoveReaction {
            expected_repository_id: "7".into(),
            target,
            comment_id: "19".into(),
            reaction_id: "23".into(),
        },
        FindCommentByMarker {
            expected_repository_id: "7".into(),
            target,
            marker: "<!-- unc:outbox:123 -->".into(),
            author_id: "42".into(),
        },
        ResolveTagCommit {
            expected_repository_id: "7".into(),
            tag: Some("v1.0".into()),
            object_sha: None,
        },
        ListOpenPullRequestsByHead {
            expected_repository_id: "7".into(),
            head_branch: "feature".into(),
        },
        GetPullRequestTarget {
            expected_repository_id: "7".into(),
            number: 7,
        },
        GetCommentTarget {
            expected_repository_id: "7".into(),
            target,
        },
        GetPostingIdentity {
            expected_repository_id: "7".into(),
            app_slug: Some("unc-forge".into()),
        },
        ReadConversation {
            expected_repository_id: "7".into(),
            target,
        },
        ResolveUser {
            login: "dependabot[bot]".into(),
        },
        ListForgeItems {
            recovery_branch: None,
            expected_repository_id: "7".into(),
            target_kind: unc_runtime::types::ForgeCommentKind::Issue,
            state: unc_runtime::types::ForgeItemListState::Open,
            query: Some("build".into()),
            page: Some(2),
        },
        ReadForgeItem {
            expected_repository_id: "7".into(),
            target_kind: unc_runtime::types::ForgeCommentKind::Pr,
            number: 7,
            include_conversation: true,
            allow_confidential: false,
        },
    ]
}
fn pull_request_status(merged: bool) -> Value {
    json!({"id":"17","number":7,"state":if merged {"merged"}else{"open"},
        "webUrl":"https://github.com/owner/repo/pull/7","mergeable":if merged {Value::Null}else{json!(true)},
        "targetBranch":"main","headBranch":"feature","headSha":"a".repeat(40),"sourceRepositoryId":"8","targetRepositoryId":"8",
        "mergeCommitSha":if merged {json!("b".repeat(40))}else{Value::Null},
        "mergedAt":if merged {json!("2026-10-18T10:00:00Z")}else{Value::Null}})
}
fn provider_success(op: &unc_runtime::types::ProviderOperation) -> Value {
    use unc_runtime::types::ProviderOperation::*;
    match op {
        ResolveUser { .. } => json!({"userId":"42","login":"dependabot[bot]"}),
        GetPostingIdentity { .. } => json!({"authorId":"42","login":"unc-forge[bot]"}),
        ListForgeItems { .. } => json!({
            "items":[{"targetKind":"issue","number":7,"title":"Build failure","state":"open",
            "author":{"id":"42","login":"octocat","bot":false},"labels":["bug"],
            "updatedAt":"2026-11-05T08:00:00Z","url":"https://github.com/owner/repo/issues/7"}],
            "nextPage":3
        }),
        ReadForgeItem { .. } => json!({
            "item":{"targetKind":"pr","number":7,"title":"Repair build","state":"merged",
            "author":{"id":"42","login":"octocat","name":"Octocat","bot":false},"labels":[],
            "url":"https://github.com/owner/repo/pull/7","body":"Repair the build.","confidential":false,
            "createdAt":"2026-11-04T08:00:00Z","updatedAt":"2026-11-05T08:00:00Z"},
            "conversation":[{"id":"19","kind":"review_comment","author":{"login":"ghost","bot":false},
            "createdAt":"2026-11-04T09:00:00Z","body":"Looks good.","path":"src/lib.rs","line":7}],
            "truncated":false
        }),
        ReadConversation { .. } => {
            json!({"messages":[{"id":"19","authorId":"42","authorName":"unc-forge","body":"Conversation text","createdAt":"2026-11-05T08:00:00Z","url":null,"isBot":true}],"truncated":false})
        }
        GetCommentTarget { .. } => {
            json!({"exists":true,"confidential":false,"state":"open","locked":false})
        }
        PostComment { .. } | UpdateComment { .. } => {
            json!({"commentId":"19","authorId":"42","url":"https://github.com/owner/repo/pull/7#issuecomment-19"})
        }
        DeleteComment { .. } | RemoveReaction { .. } => json!({"status":"deleted"}),
        AddReaction { .. } => json!({"reactionId":"23"}),
        FindCommentByMarker { .. } => {
            json!({"status":"found","comment":{"commentId":"19","authorId":"42","url":"https://github.com/owner/repo/pull/7#issuecomment-19"}})
        }
        ResolveTagCommit { .. } => json!({"sha":"a".repeat(40),"annotated":true}),
        ListOpenPullRequestsByHead { .. } => {
            json!({"pullRequests":[{"number":7,"headSha":"a".repeat(40),"headRepository":{"id":"8","fullPath":"owner/repo"}}],"truncated":false})
        }
        GetPullRequestTarget { .. } => {
            let mut value = pull_request_status(false);
            value["headRepository"] = json!({"id":"8","fullPath":"owner/repo"});
            value
        }
        GetCollaboratorPermission { .. } => json!({"permission":"write","userId":"42"}),
        GetMemberAccessLevel { .. } => json!({"accessLevel":30}),
        CheckUserPushAccess { .. } => json!({"allowed": true}),
        RequestReviewers { .. } => Value::Null,
        GitlabBotIdentity => {
            json!({"userId":"4242","username":"group_17_bot_abc","bot":true,"tokenExpiresAt":"2027-01-01"})
        }
        GitlabBotCoverage { .. } => json!({"memberships":[
            {"kind":"group","path":"team","accessLevel":30,"membershipExpiresAt":null},
            {"kind":"project","path":"team/platform","accessLevel":40,"projectId":"91","membershipExpiresAt":null}
        ],"writeEvidence":{"canPush":true,"tokenExpiresAt":null},"repositoryObservations":[
            {"gitProvider":"gitlab","repoUrl":"https://gitlab.example/Team/Platform","repoId":"91"}
        ]}),
        GitlabBotProjects { .. } => json!({"projects":[
            {"id":"91","pathWithNamespace":"team/platform","httpUrlToRepo":"https://gitlab.example/team/platform.git","defaultBranch":"main"}
        ],"nextCursor":{"gitlabPage":2,"skip":4}}),
        GitlabProjectLookup { .. } => {
            json!({"id":"91","pathWithNamespace":"team/platform","defaultBranch":null})
        }
        BranchRules { .. } => {
            json!({"requiresSignedCommits":null,"branchPolicy":{"requiresSignedCommits":false}})
        }
        Probe { .. } => {
            json!({"gitProvider":"github","defaultBranch":"main","repoUrl":"https://github.com/owner/repo","repoId":"17"})
        }
        ValidateCredentials { .. } => json!({"login":"octocat","email":null}),
        VerifyGitPatRepository { .. } => unreachable!("built by verification_provider_cases"),
        CheckBranch { .. } => json!({"exists":true}),
        CheckStartBranch { .. } => json!({
            "signing":{"ok":true,"value":{"requiresSignedCommits":false}},
            "existence":{"ok":true,"value":{"exists":true}},
        }),
        PushBranch { .. } => json!({"branchName":"feature","tipSha":"a".repeat(40)}),
        FindWebhookRegistration { .. } => json!({"id":"17"}),
        RegisterWebhook { .. } => json!({"id":"17","signed":true,"pendingActivation":true}),
        UpdateWebhookEvents { .. } | DeleteWebhook { .. } | UpdatePullRequest { .. } => Value::Null,
        ListRepoFiles { .. } => {
            json!({"files":[{"path":"src","type":"tree"},{"path":"src/lib.rs","type":"blob"}],"truncated":false})
        }
        FindPullRequests { .. } => json!([pull_request_status(false), pull_request_status(true)]),
        CreatePullRequest { .. } => {
            json!({"id":"17","number":7,"webUrl":"https://github.com/owner/repo/pull/7","headSha":"a".repeat(40),"sourceRepositoryId":"8","targetRepositoryId":"8"})
        }
        GetPullRequest { .. } => pull_request_status(false),
        MergePullRequest { .. } => pull_request_status(true),
        ListOpenMergeRequests { .. } => {
            json!([{"number":7,"targetBranch":"main","mergeStatus":"checking"}])
        }
        ReadCommitChecks { .. } => json!({"status":"ok","items":[
            {"kind":"suite","id":"4","attempt":2,"name":"CI","status":"in_progress","conclusion":null},
            {"kind":"pipeline","id":"17","attempt":null,"name":"feature","status":"completed","conclusion":"failure"},
            {"kind":"job","id":"29","attempt":null,"name":"test","status":"completed","conclusion":"failure"},
            {"kind":"bridge","id":"30","attempt":null,"name":"deploy","status":"completed","conclusion":"skipped"},
            {"kind":"workflow_run","id":"13","attempt":2,"name":"build","status":"in_progress","conclusion":null},
            {"kind":"run","id":"29","attempt":null,"name":"test","status":"completed","conclusion":"failure"},
            {"kind":"status","id":"31","attempt":null,"name":"security","status":"completed","conclusion":"failure"}
        ],"failedJobs":[{"checkName":"test","jobId":"29","name":"test"}],"settlements":[
            {"kind":"running","running":["build"],"progress":{"jobs":[{"key":"13/build","id":21,"name":"build","status":"running","startedAt":"2026-10-18T10:00:00Z"}]}},
            {"kind":"completed","succeeded":["lint"],"failed":["test"],"failedJobs":[{"name":"test","id":"29"}],"cleared":[],"errorByCheck":{"test":"Assertion failed"},"outputSummary":"1 failure","progress":{"pipelineId":17,"jobs":[{"key":"test","id":29,"name":"test","status":"failure","startedAt":"2026-10-18T10:00:00Z","finishedAt":"2026-10-18T10:01:00Z"}]}},
            {"kind":"cleared","cleared":["obsolete"],"progress":{"jobs":[{"key":"suite:4/obsolete","id":3,"name":"obsolete","status":"cleared"}]}},
            {"kind":"completed","statusRevision":31,"succeeded":[],"failed":["status:security"],"failedJobs":[],"cleared":[],"progress":{"jobs":[{"key":"status:security","id":31,"name":"status:security","status":"failure"}]}}
        ]}),
        ListCiJobArtifacts { .. } => json!({"scope":"run:13","artifacts":[
            {"id":"41","name":"playwright-report","sizeBytes":2048,"expired":false},
            {"id":"42","name":"coverage","sizeBytes":4096,"expired":true}
        ],"totalCount":103,"truncated":true}),
        UploadCiArtifacts { .. } => json!({"sizeBytes":1536,"included":["41"],"omitted":[
            {"id":"42","name":"coverage","reason":"expired"}
        ]}),
        ReadFailedJobDetails { .. } => {
            json!({"annotations":[{"path":"src/lib.rs","line":3,"message":"Assertion failed"}],
            "annotationsTruncated":true,"logText":"test failed","logTruncated":true,"failedStep":{"command":null,"logText":"test failed"},
            "failedTests":[{"name":"roundtrip","suite":"unit","file":"src/lib.rs","message":"Assertion failed","suiteJobCount":2}]})
        }
    }
}
fn verification_provider_cases() -> impl Iterator<Item = Value> {
    use unc_runtime::{types::ProviderOperation, wire::CommandAckMessage};
    [
        ("github", "github_token", None, Value::Null, Value::Null),
        (
            "gitlab",
            "gitlab_private_token",
            Some("17".into()),
            json!("2030-01-01T00:00:00Z"),
            json!("2029-12-01T00:00:00Z"),
        ),
    ]
    .into_iter()
    .map(|(provider, scheme, expected_repository_id, expires_at, membership_expires_at)| {
        let name = format!("provider-verifyGitPatRepository-{provider}");
        let id = format!("01ARZ3NDEKTSV4RRFFQ69G5FAV:{name}");
        let (repo_url, token) = if provider == "gitlab" {
            ("https://gitlab.example/team/repo", sealed_named("gitlab-project-probe"))
        } else {
            ("https://github.com/owner/repo", sealed("git-token"))
        };
        let op = ProviderOperation::VerifyGitPatRepository {
            bot:None,
            expected_repository_id,
        };
        let message = command_message(
            &id,
            json!({"type":"ProviderOp","provider":provider,"authScheme":scheme,
                "repoUrl":repo_url,"token":token,"deadlineMs":120000,"op":op}),
        );
        let mut acks = vec![CommandAckMessage::accepted_with_result(
            id.clone(),
            json!({"ok":true,"value":{
                "gitProvider":provider,"repoId":"17","repoUrl":repo_url,
                "owner":{"userId":"42","login":"repo-owner","email":null},"expiresAt":expires_at,
                "membershipExpiresAt":membership_expires_at
            }}),
        )];
        for denied in [
            "credential_rejected",
            "repository_identity_mismatch",
            "write_denied",
            "public_write_unverified",
            "unverified",
            "transient",
        ] {
            let mut value = json!({"denied":denied});
            if (provider == "gitlab" && denied == "repository_identity_mismatch")
                || (provider == "github" && denied == "write_denied")
            {
                value["repositoryObservation"] = json!({"gitProvider":provider,"repoUrl":repo_url,"repoId":"18"});
            }
            acks.push(CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":true,"value":value}),
            ));
        }
        if provider == "gitlab" {
            acks.push(CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":true,"value":{
                    "denied":"membership_expired","repoId":"17",
                    "membershipExpiresAt":"2020-12-01T00:00:00Z",
                    "repositoryObservation":{"gitProvider":provider,"repoUrl":repo_url,"repoId":"17"}
                }}),
            ));
        }
        acks.push(CommandAckMessage::accepted_with_result(
            id,
            json!({"ok":false,"error":{"class":"invalid","message":"Provider operation failed"}}),
        ));
        json!({"name":name,"message":message,"acks":acks})
    })
}

fn start_branch_provider_case() -> Value {
    use unc_runtime::{
        types::{ProviderOperation, StartBranchCredentialMode},
        wire::CommandAckMessage,
    };
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:provider-checkStartBranch";
    let op = ProviderOperation::CheckStartBranch {
        expected_repository_id: "17".into(),
        branch: "release/next".into(),
        credential_mode: Some(StartBranchCredentialMode::Split),
    };
    let message = command_message(
        id,
        json!({
            "type":"ProviderOp","authScheme":"github_token","provider":"github",
            "repoUrl":"https://github.com/owner/repo","token":sealed("git-token"),
            "existenceToken":sealed("git-token"),"deadlineMs":120000,"op":op,
        }),
    );
    let results = [
        json!({"ok":true,"value":provider_success(&op)}),
        json!({"ok":true,"value":{
            "signing":{"ok":true,"value":{"requiresSignedCommits":true,"credentialRejected":true}},
            "existence":{"ok":false,"error":{"class":"forbidden","httpStatus":403,
                "message":"Provider request failed","publicCode":"permission_denied"}},
        }}),
        json!({"ok":false,"error":{"class":"invalid","message":"invalid Start branch name"}}),
    ];
    let acks = results.map(|result| CommandAckMessage::accepted_with_result(id.into(), result));
    json!({"name":"provider-checkStartBranch","message":message,"acks":acks})
}

fn secret_operations() -> Value {
    use unc_runtime::{types::ProviderOperation, wire::CommandAckMessage};
    let errors = [
        ("not_found", Some(404)),
        ("unauthorized", Some(401)),
        ("forbidden", Some(403)),
        ("repository_identity_mismatch", None),
        ("merge_refused", None),
        ("conflict", Some(409)),
        ("rate_limited", Some(429)),
        ("transient", Some(503)),
        ("ambiguous", None),
        ("invalid", None),
        ("deadline", None),
        ("redaction_capacity_exceeded", None),
    ];
    let mut cases = Vec::new();
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:prepare-repo";
    cases.push(json!({"name":"prepare-repo", "message":command_message(id, json!({
        "type":"PrepareRepo", "repoUrl":"https://github.com/owner/repo", "verifiedOwner":github_owner("17"), "gitToken":sealed("git-token"), "authScheme":"github_token"
    })), "acks":[CommandAckMessage::accepted(id.into())]}));
    for (index, op) in provider_operations().into_iter().enumerate() {
        let op_json = serde_json::to_value(&op).unwrap();
        let name = op_json["type"].as_str().unwrap();
        let id = format!("01ARZ3NDEKTSV4RRFFQ69G5FAV:provider-{name}");
        let (provider, scheme, repo_url) = if matches!(
            op,
            ProviderOperation::GetCollaboratorPermission { .. }
                | ProviderOperation::CreatePullRequest { .. }
                | ProviderOperation::Probe { .. }
                | ProviderOperation::ListForgeItems { .. }
                | ProviderOperation::ReadForgeItem { .. }
                | ProviderOperation::RegisterWebhook { .. }
                | ProviderOperation::DeleteWebhook { .. }
        ) {
            ("github", "github_token", "https://github.com/owner/repo")
        } else if matches!(
            op,
            ProviderOperation::GetMemberAccessLevel { .. }
                | ProviderOperation::FindWebhookRegistration { .. }
                | ProviderOperation::UpdateWebhookEvents { .. }
        ) {
            (
                "gitlab",
                "gitlab_private_token",
                "https://github.com/owner/repo",
            )
        } else if matches!(
            op,
            unc_runtime::types::ProviderOperation::ResolveUser { .. }
        ) {
            ("github", "github_token", "https://github.com")
        } else if matches!(op, ProviderOperation::GitlabBotCoverage { .. }) {
            ("gitlab", "gitlab_private_token", "https://gitlab.example")
        } else if op.is_host_op() {
            ("gitlab", "gitlab_private_token", "https://github.com")
        } else {
            match index % 3 {
                0 => ("github", "github_token", "https://github.com/owner/repo"),
                1 => (
                    "gitlab",
                    "gitlab_private_token",
                    "https://github.com/owner/repo",
                ),
                _ => ("gitlab", "gitlab_oauth", "https://github.com/owner/repo"),
            }
        };
        let token = if matches!(op, ProviderOperation::GitlabBotCoverage { .. }) {
            sealed_named("gitlab-project-probe")
        } else {
            sealed("git-token")
        };
        let mut message = command_message(
            &id,
            json!({"type":"ProviderOp", "authScheme": scheme,"provider":provider,
            "repoUrl":repo_url,"token":token,"deadlineMs":120000,"op":op_json}),
        );
        let (class, status) = errors[index % errors.len()];
        let mut error = json!({"class":class,"message":if class == unc_runtime::redaction::CAPACITY_ERROR_CODE {unc_runtime::redaction::CAPACITY_ERROR_MESSAGE} else {"Provider operation failed"}});
        if let Some(status) = status {
            error["httpStatus"] = json!(status);
        }
        let mut acks = vec![
            CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":true,"value":provider_success(&op)}),
            ),
            CommandAckMessage::accepted_with_result(id.clone(), json!({"ok":false,"error":error})),
        ];
        if index == 0 {
            acks.push(CommandAckMessage::rejected(
                id.clone(),
                unc_runtime::redaction::CAPACITY_ERROR_CODE.into(),
            ));
        }
        if matches!(op, ProviderOperation::MergePullRequest { .. }) {
            // The merge-only classes, and a preflight failure certified unsent.
            for error in [
                json!({"class":"merge_raced","message":"base branch moved during merge",
                    "httpStatus":405,"publicCode":"unknown",
                    "diagnostic":"Base branch was modified. Review and try the merge again."}),
                json!({"class":"merge_target_changed",
                    "message":"pull request no longer targets the authorized base branch",
                    "unsent":true}),
                json!({"class":"transient","message":"Provider operation failed",
                    "httpStatus":503,"unsent":true}),
            ] {
                acks.push(CommandAckMessage::accepted_with_result(
                    id.clone(),
                    json!({"ok":false,"error":error}),
                ));
            }
        }
        let hook_error = match op {
            ProviderOperation::RegisterWebhook {
                expected_repository_id: Some(_),
                ..
            } => Some(
                json!({"class":"deadline","message":"provider operation deadline exceeded","unsent":true}),
            ),
            ProviderOperation::DeleteWebhook {
                expected_repository_id: Some(_),
                ..
            } => Some(json!({"class":"invalid","message":"HOOK_CALLBACK_MISMATCH","unsent":true})),
            _ => None,
        };
        if let Some(error) = hook_error {
            acks.push(CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":false,"error":error}),
            ));
        }
        if matches!(
            op,
            unc_runtime::types::ProviderOperation::CreatePullRequest { .. }
        ) {
            message["command"]["pinnedPublication"] = json!(true);
            acks.push(CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":false,"error":{"class":"create_refused","message":"Pull request has no commits",
                    "httpStatus":422,"publicCode":"pr_no_commits"}}),
            ));
            acks.push(CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":false,"error":{"class":"invalid","message":"Validation Failed",
                    "httpStatus":422,"publicCode":"pr_no_commits",
                    "diagnostic":"Validation Failed; PullRequest custom: No commits between main and feature"}}),
            ));
        }
        let alternate_values = match &op {
            ProviderOperation::Probe { .. } => vec![
                json!({"denied":"repository_identity_mismatch","repositoryObservation":{
                    "gitProvider":"github","repoUrl":repo_url,"repoId":"18"
                }}),
                json!({"denied":"unverified"}),
            ],
            ProviderOperation::GitlabBotCoverage { .. } => {
                vec![json!({"denied":"transient","repositoryObservations":[
                    {"gitProvider":"gitlab","repoUrl":"https://gitlab.example/Team/Platform","repoId":"91"}
                ]})]
            }
            unc_runtime::types::ProviderOperation::ReadConversation { .. } => vec![
                json!({"messages":[{"id":"20","authorId":null,"authorName":null,"body":"Deleted author","createdAt":"2026-11-05T08:01:00Z","url":null,"isBot":false}],"truncated":true}),
                json!({"messages":[],"truncated":false}),
            ],
            unc_runtime::types::ProviderOperation::ReadFailedJobDetails { .. } => vec![
                json!({"annotations":[],"componentErrors":[{"component":"logs","publicCode":"permission_denied"}]}),
            ],
            unc_runtime::types::ProviderOperation::ReadCommitChecks { .. } => {
                vec![json!({"status":"unknown"})]
            }
            unc_runtime::types::ProviderOperation::DeleteComment { .. }
            | unc_runtime::types::ProviderOperation::RemoveReaction { .. } => {
                vec![json!({"status":"alreadyAbsent"})]
            }
            unc_runtime::types::ProviderOperation::FindCommentByMarker { .. } => vec![
                json!({"status":"notFound"}),
                json!({"status":"ambiguous"}),
                json!({"status":"incomplete"}),
            ],
            unc_runtime::types::ProviderOperation::ResolveTagCommit { .. } => vec![
                json!({"status":"notFound"}),
                json!({"sha":"b".repeat(40),"annotated":false}),
            ],
            unc_runtime::types::ProviderOperation::ListOpenPullRequestsByHead { .. } => {
                vec![json!({"pullRequests":[],"truncated":true})]
            }
            unc_runtime::types::ProviderOperation::GetPullRequestTarget { .. } => {
                let mut value = pull_request_status(false);
                value["headRepository"] = Value::Null;
                vec![value]
            }
            _ => vec![],
        };
        for value in alternate_values {
            acks.push(CommandAckMessage::accepted_with_result(
                id.clone(),
                json!({"ok":true,"value":value}),
            ));
        }
        cases.push(json!({"name":format!("provider-{name}"),"message":message,"acks":acks}));
        if matches!(op, ProviderOperation::CheckBranch { .. }) {
            cases.push(start_branch_provider_case());
        }
    }
    cases.extend(verification_provider_cases());
    for ssh in [false, true] {
        let name = if ssh {
            "git-push-ssh-explicit-lease"
        } else {
            "git-push-explicit-lease"
        };
        let id = format!("01ARZ3NDEKTSV4RRFFQ69G5FAV:{name}");
        let mut command = json!({"type":if ssh {"GitPushSsh"} else {"GitPush"}, "agentId":"1", "repoUrl":"https://github.com/owner/repo", "verifiedOwner":github_owner("17"), "branch":"feature/x", "pushId":"explicit-lease", "prePushHookTimeoutSecs":60, "expectedRemoteHeadSha":"a".repeat(40)});
        if ssh {
            command["sshPrivateKey"] = sealed("ssh-key");
            command["taskId"] = json!("9");
            command["worktreePath"] = json!("/runtime/repos/worktrees/opaque-bucket/1");
            command["expectedExecutionGeneration"] = json!(7);
            command["expectedSpawnIncarnationId"] = json!("00000000-0000-4000-8000-00000000c005");
        } else {
            command["gitToken"] = sealed("git-token");
            command["authScheme"] = json!("github_token");
            command["credentialExpiresAt"] = Value::Null;
            command["pinned"] = json!({"taskId":"9","worktreePath":"/repos/worktrees/repo/1","expectedExecutionGeneration":2,"expectedSpawnIncarnationId":"12345678-1234-4123-a123-123456789012","sourceSha":"c".repeat(40)});
        }
        cases.push(json!({"name":name, "message":command_message(&id, command), "acks":[CommandAckMessage::accepted_with_result(id.clone(), json!({"pushId":"explicit-lease", "started":true}))]}));
    }
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:gitlab-oauth-push";
    cases.push(json!({"name":"gitlab-oauth-push", "message":command_message(id, json!({
        "type":"GitPush", "agentId":"1", "repoUrl":"https://gitlab.example/team/repo",
        "verifiedOwner":gitlab_owner(), "branch":"feature/x", "pushId":"explicit-lease",
        "prePushHookTimeoutSecs":60, "expectedRemoteHeadSha":"a".repeat(40),
        "authScheme":"gitlab_oauth", "gitToken":sealed_named("gitlab-user-write"),
        "probeCredential":gitlab_probe_credential(), "credentialExpiresAt":null
    })), "acks":[CommandAckMessage::accepted_with_result(id.into(), json!({"pushId":"explicit-lease", "started":true}))]}));
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:get-git-push-status";
    cases.push(json!({"name":"get-git-push-status","message":command_message(id, json!({
        "type":"GetGitPushStatus","agentId":"1","pushId":"push-credential-renewal"
    })),"acks":[CommandAckMessage::accepted_with_result(id.into(), json!({"pushId":"push-credential-renewal","running":false}))]}));
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:set-git-push-ssh-permission";
    cases.push(
        json!({"name":"set-git-push-ssh-permission","message":command_message(id, json!({
        "type":"SetGitPushSshPermission","pushId":"push-ssh-permission",
        "permissionId":"00000000-0000-4000-8000-00000000c006","allowed":true
    })),"acks":[CommandAckMessage::accepted(id.into())]}),
    );
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:refuse-git-push-renewal";
    cases.push(
        json!({"name":"refuse-git-push-renewal","message":command_message(id, json!({
        "type":"RefuseGitPushCredentialRenewal","pushId":"push-credential-renewal",
        "renewalId":"00000000-0000-4000-8000-00000000c004",
        "repoUrl":"https://github.com/owner/repo"
    })),"acks":[CommandAckMessage::accepted(id.into())]}),
    );
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:renew-git-push-credential";
    cases.push(
        json!({"name":"renew-git-push-credential","message":command_message(id, json!({
        "type":"RenewGitPushCredential","pushId":"push-credential-renewal",
        "renewalId":"00000000-0000-4000-8000-00000000c004",
        "repoUrl":"https://github.com/owner/repo","verifiedOwner":github_owner("17"),"gitToken":sealed("git-token"),
        "authScheme":"github_token","credentialExpiresAt":null
    })),"acks":[CommandAckMessage::accepted(id.into())]}),
    );
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:renew-gitlab-oauth-credential";
    cases.push(
        json!({"name":"renew-gitlab-oauth-credential","message":command_message(id, json!({
        "type":"RenewGitPushCredential","pushId":"push-credential-renewal",
        "renewalId":"00000000-0000-4000-8000-00000000c004",
        "repoUrl":"https://gitlab.example/team/repo", "verifiedOwner":gitlab_owner(),
        "authScheme":"gitlab_oauth", "gitToken":sealed_named("gitlab-user-write"),
        "probeCredential":gitlab_probe_credential(), "credentialExpiresAt":null
    })), "acks":[CommandAckMessage::accepted(id.into())]}),
    );
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:mcp-oauth-refresh";
    let refresh = secret_vector("mcp-oauth-refresh");
    let message = command_message(
        id,
        json!({"type":"McpOAuthRefresh","integrationId":"integration-oauth",
        "serverUrl":refresh["bind"]["target"],"clientId":"public-client","refreshToken":refresh["envelope"]}),
    );
    use unc_runtime::mcp_oauth::{RefreshError, RefreshErrorClass, RefreshResult, RefreshedTokens};
    let success = |rotated| {
        RefreshResult::Success {
            value: Box::new(RefreshedTokens {
                access_token: serde_json::from_value(sealed_for_target(
                    "mcp-oauth-access",
                    refresh["bind"]["target"].as_str().unwrap(),
                ))
                .unwrap(),
                refresh_token: if rotated {
                    Some(serde_json::from_value(sealed("mcp-oauth-refresh")).unwrap())
                } else {
                    None
                },
                expires_at: if rotated {
                    Some("2026-10-18T12:00:00Z".into())
                } else {
                    None
                },
            }),
        }
        .to_value()
    };
    let access_result = success(true);
    let mut acks = vec![
        CommandAckMessage::accepted_with_result(id.into(), access_result),
        CommandAckMessage::accepted_with_result(id.into(), success(false)),
    ];
    for class in [
        RefreshErrorClass::RedactionCapacityExceeded,
        RefreshErrorClass::InvalidGrant,
        RefreshErrorClass::Transient,
        RefreshErrorClass::Discovery,
        RefreshErrorClass::Invalid,
    ] {
        acks.push(CommandAckMessage::accepted_with_result(
            id.into(),
            RefreshResult::Failure {
                error: RefreshError {
                    class,
                    message: if class == RefreshErrorClass::RedactionCapacityExceeded {
                        unc_runtime::redaction::CAPACITY_ERROR_MESSAGE
                    } else {
                        "OAuth refresh failed"
                    },
                },
            }
            .to_value(),
        ));
    }
    cases.push(json!({"name":"mcp-oauth-refresh","message":message,"acks":acks}));
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:update-mcp-servers";
    cases.push(json!({"name":"update-mcp-servers","message":command_message(id,json!({
        "type":"UpdateMcpServers","agentId":"1","executionGeneration":7,
        "spawnIncarnationId":"11111111-1111-4111-8111-111111111111","mcpConfigRevision":9,"servers":direct_mcp_servers()
    })),"acks":[CommandAckMessage::accepted(id.into())]}));
    let id = "01ARZ3NDEKTSV4RRFFQ69G5FAV:update-mcp-stdio";
    cases.push(
        json!({"name":"update-mcp-stdio","message":command_message(id,json!({
        "type":"UpdateMcpServers","agentId":"1","executionGeneration":7,
        "spawnIncarnationId":"11111111-1111-4111-8111-111111111111","mcpConfigRevision":10,
        "servers":{"fetch":stdio_mcp_server()}
    })),"acks":[CommandAckMessage::accepted(id.into())]}),
    );
    json!(cases)
}

fn spawn_message(command_id: &str, incarnation: &str) -> Value {
    let env = secret_vector("runtime-env");
    let git = sealed("git-token");
    json!({
        "v": unc_runtime::wire::PROTOCOL_VERSION,
        "kind": "command",
        "commandId": command_id,
        "command": {
            "type": "SpawnAgent",
            "agentId": "1",
            "taskId": "9",
            "executionGeneration": 7,
            "adapterType": "codex",
            "config": {"model":"gpt-5.4","extraArgs":[],"env":{},"sealedEnv":{env["bind"]["label"].as_str().unwrap():env["envelope"]},"guardrailPolicy":{"commandPrefixes":[]},"inactivityIdleSecs":120,"autoCompactTokens":300000},
            "gitConfig": {"repoUrl":"https://github.com/owner/repo", "verifiedOwner":github_owner("17"), "authScheme": "github_token", "gitToken":git, "worktree":{"type":"Detached","parentBranch":"main"}},
            "linkedRepos":[{"dirName":"linked", "repoUrl":"https://github.com/owner/linked", "verifiedOwner":github_owner("18"), "authScheme": "github_token", "gitToken":git,"defaultBranch":"main"}],
            "mcpConfig": {"mcpConfigRevision":8,"servers":direct_mcp_servers()},
            "projectSlug": "unc",
            "files": [{"path": "unc/wireframe/schema.json", "content": "{}"}],
            "spawnIncarnationId": incarnation
        }
    })
}

fn spawn_commands() -> Value {
    let mut required = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:required",
        "22222222-2222-4222-8222-222222222222",
    );
    required["command"]["sessionId"] = json!("session-required");
    required["command"]["sessionResumePolicy"] = json!("required");
    let mut provisional = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:provisional",
        "33333333-3333-4333-8333-333333333333",
    );
    provisional["command"]["sessionId"] = json!("session-provisional");
    provisional["command"]["sessionResumePolicy"] = json!("provisional");
    let mut replacement = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:replacement",
        "44444444-4444-4444-8444-444444444444",
    );
    replacement["command"]["sessionId"] = json!("session-replaced-by-fallback");
    replacement["command"]["sessionResumePolicy"] = json!("provisional");
    let mut malformed = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:malformed",
        "55555555-5555-4555-8555-555555555555",
    );
    malformed["command"]["sessionId"] = json!("session-bad");
    malformed["command"]["sessionResumePolicy"] = json!("best-effort");
    let sleep_policy = |labels: Value| json!({"commandPrefixes":[["sleep"],["git","push"]],"commandLabels":labels});
    let mut labelled = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:labelled",
        "66666666-6666-4666-8666-666666666666",
    );
    labelled["command"]["config"]["guardrailPolicy"] = sleep_policy(json!([
        {"name":"no sleep","reason":"it hangs your turn"},
        {"name":"no push","reason":"the control plane pushes"}
    ]));
    let mut empty_labels = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:empty-labels",
        "77777777-7777-4777-8777-777777777777",
    );
    empty_labels["command"]["config"]["guardrailPolicy"] = sleep_policy(json!([]));
    let mut mismatched = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:mismatched",
        "88888888-8888-4888-8888-888888888888",
    );
    mismatched["command"]["config"]["guardrailPolicy"] =
        sleep_policy(json!([{"name":"no sleep","reason":"it hangs your turn"}]));
    let mut public = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:public",
        "99999999-9999-4999-8999-999999999999",
    );
    public["command"]["gitConfig"]["gitToken"] = Value::Null;
    public["command"]["gitConfig"]["authScheme"] = Value::Null;
    public["command"]["linkedRepos"][0]["gitToken"] = Value::Null;
    public["command"]["linkedRepos"][0]["authScheme"] = Value::Null;
    let mut initial_head = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:initial-remote-head",
        "11111111-1111-4111-8111-111111111111",
    );
    initial_head["command"]["gitConfig"]["worktree"] = json!({"type":"Branch", "branch":"feature/x", "parentBranch":"main", "expectedRemoteHeadSha":"a".repeat(40), "refuseEviction":true});
    let mut adopt_head = initial_head.clone();
    adopt_head["commandId"] = json!("01ARZ3NDEKTSV4RRFFQ69G5FAV:adopt-remote-head");
    adopt_head["command"]["gitConfig"]["worktree"] = json!({"type":"Branch", "branch":"feature/x", "parentBranch":"main", "adoptRemoteHead":true, "adoptLocalExpectedSha":"a".repeat(40), "refuseEviction":true});
    let mut preserve_head = initial_head.clone();
    preserve_head["commandId"] = json!("01ARZ3NDEKTSV4RRFFQ69G5FAV:preserve-remote-head");
    preserve_head["command"]["gitConfig"]["worktree"] = json!({"type":"Branch", "branch":"feature/x", "parentBranch":"main", "preserveExistingBranch":true, "refuseEviction":true});
    let mut stdio = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:stdio",
        "11111111-1111-4111-8111-111111111111",
    );
    stdio["command"]["mcpConfig"]["servers"]["static"] = stdio_mcp_server();
    let mut continue_input = spawn_message(
        "01ARZ3NDEKTSV4RRFFQ69G5FAV:continue-input",
        "11111111-1111-4111-8111-111111111111",
    );
    continue_input["command"]["sessionId"] = json!("session-continued");
    continue_input["command"]["continueInput"] =
        json!({"text":"continue","triggeringEventId":"01ARZ3NDEKTSV4RRFFQ69G5FAW"});
    let mut empty_continue_input = continue_input.clone();
    empty_continue_input["commandId"] = json!("01ARZ3NDEKTSV4RRFFQ69G5FAV:continue-input-empty");
    empty_continue_input["command"]["continueInput"]["text"] = json!("");
    json!([
        {"name":"continue-input","message":continue_input,"expected":{"accepted":true,"sessionId":"session-continued","sessionResumePolicy":"required","continueInput":{"text":"continue","triggeringEventId":"01ARZ3NDEKTSV4RRFFQ69G5FAW"}}},
        {"name":"continue-input-empty-text","message":empty_continue_input,"expected":{"accepted":false}},
        {"name":"stdio","message":stdio,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required"}},
        {"name":"initial-remote-head","message":initial_head,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required"}},
        {"name":"adopt-remote-head","message":adopt_head,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required"}},
        {"name":"preserve-remote-head","message":preserve_head,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required"}},
        {"name":"public-repositories","message":public,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required"}},
        {"name":"no-session","message":spawn_message("01ARZ3NDEKTSV4RRFFQ69G5FAV:no-session", "11111111-1111-4111-8111-111111111111"),"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required"}},
        {"name":"required","message":required,"expected":{"accepted":true,"sessionId":"session-required","sessionResumePolicy":"required"}},
        {"name":"provisional","message":provisional,"expected":{"accepted":true,"sessionId":"session-provisional","sessionResumePolicy":"provisional"}},
        {"name":"replacement-session","message":replacement,"expected":{"accepted":true,"sessionId":"session-replaced-by-fallback","sessionResumePolicy":"provisional"}},
        {"name":"malformed-policy","message":malformed,"expected":{"accepted":false}},
        {"name":"guardrail-labels","message":labelled,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required","guardrailLabelCount":2}},
        {"name":"guardrail-empty-labels","message":empty_labels,"expected":{"accepted":true,"sessionId":null,"sessionResumePolicy":"required","guardrailLabelCount":0}},
        {"name":"guardrail-label-count-mismatch","message":mismatched,"expected":{"accepted":false}}
    ])
}

fn attach_task_ref_command() -> Value {
    json!({
        "v": unc_runtime::wire::PROTOCOL_VERSION,
        "kind": "command",
        "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV:attach-task-ref",
        "command": {
            "type": "AttachTaskRef",
            "agentId": "1",
            "agentWireName": "rust_2",
            "taskId": "unc://unc/task/638",
            "source": {
                "kind": "artifact",
                "ref": "unc://linked-project/artifact/41",
                "filename": "settings-after-save.png"
            },
            "url": "https://control.example/api/artifacts/artifact-row-41/file?token=jwt",
            "sizeBytes": 1234,
            "expectedExecutionGeneration": 7,
            "expectedSpawnIncarnationId": "11111111-1111-4111-8111-111111111111"
        }
    })
}

fn write_or_check(path: &Path, generated: String, check: bool) -> Result<(), String> {
    if check {
        let existing = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
        if existing != generated {
            return Err(format!(
                "{} is not generated by the Rust protocol fixture tool",
                path.display()
            ));
        }
    } else {
        std::fs::write(path, generated).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn main() -> Result<(), String> {
    let check = std::env::args().skip(1).any(|arg| arg == "--check");
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let signals = root.join("tests/fixtures/protocol_signals.json");
    write_or_check(&signals, normalize_signals(&signals)?, check)?;
    let commands = root.join("tests/fixtures/protocol_spawn_commands.json");
    let generated = formatted_json(&spawn_commands())?;
    write_or_check(&commands, generated, check)?;
    let attach_task_ref = root.join("tests/fixtures/protocol_attach_task_ref_command.json");
    let generated = formatted_json(&attach_task_ref_command())?;
    write_or_check(&attach_task_ref, generated, check)?;
    let operations = root.join("tests/fixtures/protocol_secret_operations.json");
    write_or_check(&operations, formatted_json(&secret_operations())?, check)?;
    let agent_data = root.join("tests/fixtures/protocol_agent_data_commands.json");
    write_or_check(&agent_data, formatted_json(&agent_data_commands())?, check)?;
    for name in [
        "protocol_handshake_ack.json",
        "protocol_admission_proof.json",
    ] {
        let path = root.join("tests/fixtures").join(name);
        let mut value: Value =
            serde_json::from_slice(&std::fs::read(&path).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        value["v"] = json!(unc_runtime::wire::PROTOCOL_VERSION);
        if name == "protocol_handshake_ack.json" {
            value.as_object_mut().unwrap().remove("accountKeys");
            value.as_object_mut().unwrap().remove("admissionToken");
            value["maxAgentFileBytes"] = json!(1_073_741_824u64);
        }
        write_or_check(&path, formatted_json(&value)?, check)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use unc_runtime::types::ProviderOperation;

    #[test]
    fn forge_item_operations_use_the_shared_wire_fields() {
        let operations = [
            json!({"type":"listForgeItems","expectedRepositoryId":"7","targetKind":"issue","state":"open"}),
            json!({"type":"listForgeItems","expectedRepositoryId":"7","targetKind":"pr","state":"closed",
                "query":"#7","page":100}),
            json!({"type":"readForgeItem","expectedRepositoryId":"7","targetKind":"pr","number":7,
                "includeConversation":true,"allowConfidential":false}),
        ];
        for wire in operations {
            let op = serde_json::from_value::<ProviderOperation>(wire.clone()).unwrap();
            assert!(!op.is_host_op());
            assert_eq!(serde_json::to_value(op).unwrap(), wire);
            let mut missing_repository = wire;
            missing_repository
                .as_object_mut()
                .unwrap()
                .remove("expectedRepositoryId");
            assert!(serde_json::from_value::<ProviderOperation>(missing_repository).is_err());
        }
    }
}
