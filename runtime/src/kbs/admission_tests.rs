//! Every secret-bearing wire field must reject every binding substitution.
use crate::{
    kbs::{key_store::AccountKeyStore, WireSecret},
    wire::WireCommand,
};
use serde_json::{json, Value};

#[allow(dead_code)]
mod fixtures {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/kbs.rs"));
}

fn spawn() -> Value {
    json!({"type":"SpawnAgent", "taskId": "1", "executionGeneration": 0,"agentId":"42","adapterType":"mock","config":{"model":"mock","extraArgs":[],"env":{},"sealedEnv":{},"guardrailPolicy":{"commandPrefixes":[]},"inactivityIdleSecs":0,"autoCompactTokens":0},"mcpConfig":{"servers":{}},"projectSlug":"p","files":[]})
}

#[test]
fn every_secret_field_checks_all_binding_components_before_opening() {
    let mut cases: Vec<(Value, &str)> = vec![];
    let owner =
        json!({"provider":"gitlab","forgeOrigin":"https://forge.example","repositoryId":"17"});
    for kind in ["GitPush", "PrepareRepo", "FetchRepo", "RefreshWorktree"] {
        cases.push((json!({"type":kind,"credentialExpiresAt":null,"agentId":"42","repoUrl":"https://forge.example/o/r","verifiedOwner":owner,"authScheme":"gitlab_private_token","gitToken":"token","branch":"main","pushId":"push","prePushHookTimeoutSecs":10,"defaultBranch":"main"}), "/gitToken"));
    }
    let mut oauth_push = cases[0].0.clone();
    oauth_push["authScheme"] = json!("gitlab_oauth");
    oauth_push["probeCredential"] = json!({"authScheme":"gitlab_private_token","gitToken":"probe"});
    let mut renewal = oauth_push.clone();
    renewal["type"] = json!("RenewGitPushCredential");
    renewal["renewalId"] = json!("550e8400-e29b-41d4-a716-446655440000");
    for command in [oauth_push, renewal] {
        cases.push((command.clone(), "/gitToken"));
        cases.push((command, "/probeCredential/gitToken"));
    }
    cases.push((json!({"type":"GitPushSsh","agentId":"42","repoUrl":"https://forge.example/o/r","verifiedOwner":owner,"taskId":"1","expectedExecutionGeneration":0,"expectedSpawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000","worktreePath":"/worktrees/owned/42","sshPrivateKey":"key","branch":"main","pushId":"push","prePushHookTimeoutSecs":10}), "/sshPrivateKey"));
    cases.push((json!({"type":"ProviderOp", "authScheme": "github_token","provider":"github","repoUrl":"https://forge.example/o/r","token":"token","deadlineMs":20000,"op":{"type":"probe"}}), "/token"));
    let start = json!({"type":"ProviderOp", "authScheme":"github_token","provider":"github",
        "repoUrl":"https://github.com/o/r","token":"signing","existenceToken":"existence",
        "deadlineMs":20000,"op":{"type":"checkStartBranch","branch":"main",
            "expectedRepositoryId":"17","credentialMode":"split"}});
    cases.push((start.clone(), "/token"));
    cases.push((start, "/existenceToken"));
    cases.push((json!({"type":"McpOAuthRefresh","integrationId":"integration","serverUrl":"https://mcp.example/api","clientId":"client","refreshToken":"refresh"}), "/refreshToken"));
    for name in ["key", "device_code"] {
        cases.push((
            json!({"type":"AuthenticateCLI","adapterType":"codex","credentials":{name:"secret"}}),
            if name == "key" {
                "/credentials/key"
            } else {
                "/credentials/device_code"
            },
        ));
    }
    cases.push((
        json!({"type":"ProvideAuthInput","adapterType":"codex","input":"secret"}),
        "/input",
    ));
    for (op, field, pointer) in [
        ("SetApiKey", "key", "/op/key"),
        ("SetApiKey", "metadata", "/op/metadata/extra"),
        ("BeginOauth", "inputs", "/op/inputs/extra"),
        ("SubmitCode", "code", "/op/code"),
    ] {
        let mut command = json!({"type":"OpencodeAuth","sealedEnv":{"API_KEY":"env-secret"},"op":{"op":op,"provider":"anthropic","method":0,"key":"key","metadata":{"extra":"extra"},"inputs":{"extra":"extra"},"code":"code"}});
        if field == "metadata" {
            command["op"]["metadata"] = json!({"extra":"secret"});
        }
        cases.push((command, pointer));
    }
    cases.push((
        json!({"type":"OpencodeAuth","sealedEnv":{"API_KEY":"env-secret"},"op":{"op":"List"}}),
        "/sealedEnv/API_KEY",
    ));
    let mut command = spawn();
    command["config"]["sealedEnv"] = json!({"API_KEY":"env-secret"});
    command["gitConfig"] = json!({"repoUrl":"https://forge.example/o/r","verifiedOwner":owner,"authScheme":"gitlab_private_token","gitToken":"git-secret","worktree":{"type":"Detached","parentBranch":"main"}});
    command["linkedRepos"] = json!([{"dirName":"linked","repoUrl":"https://linked.example/o/r","verifiedOwner":{"provider":"gitlab","forgeOrigin":"https://linked.example","repositoryId":"18"},"authScheme":"gitlab_private_token","gitToken":"linked-token","defaultBranch":"main"}]);
    command["mcpConfig"]["servers"]["custom"] = json!({"url":"https://mcp.example/api?project=one","integrationId":"integration","auth":{"bearer":"bearer","oauthAccess":"access","headers":{"X-Api-Key":"static"}}});
    for pointer in [
        "/config/sealedEnv/API_KEY",
        "/gitConfig/gitToken",
        "/linkedRepos/0/gitToken",
        "/mcpConfig/servers/custom/auth/bearer",
        "/mcpConfig/servers/custom/auth/oauthAccess",
        "/mcpConfig/servers/custom/auth/headers/X-Api-Key",
    ] {
        cases.push((command.clone(), pointer));
    }
    let update = json!({"type":"UpdateMcpServers","agentId":"42","executionGeneration":1,"spawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000","mcpConfigRevision":2,"servers":command["mcpConfig"]["servers"]});
    for pointer in [
        "/servers/custom/auth/bearer",
        "/servers/custom/auth/oauthAccess",
        "/servers/custom/auth/headers/X-Api-Key",
    ] {
        cases.push((update.clone(), pointer));
    }

    for (command, pointer) in cases {
        let mut wrapped = json!({"command":command});
        fixtures::seal_command(&mut wrapped);
        let command = &wrapped["command"];
        let mut keys = AccountKeyStore::default();
        keys.insert(fixtures::KID.into(), fixtures::account_private())
            .unwrap();
        // Fixture plaintexts are common words; keep them out of the process registry.
        keys.redactor = Some(crate::redaction::Redactor::default());
        let mut valid: WireCommand = serde_json::from_value(command.clone())
            .unwrap_or_else(|error| panic!("{pointer}: {error}"));
        valid
            .open_secrets(&keys)
            .unwrap_or_else(|error| panic!("{pointer}: {error}"));
        for component in ["purpose", "target", "label", "v1"] {
            let mut bad = command.clone();
            let envelope = bad.pointer_mut(pointer).unwrap();
            if component == "v1" {
                envelope["v"] = json!(1);
                envelope.as_object_mut().unwrap().remove("bind");
            } else {
                envelope["bind"][component] = json!("wrong");
            }
            let mut bad: WireCommand = serde_json::from_value(bad).unwrap();
            // Empty keys prove preflight binding errors win over secret_unavailable.
            assert_eq!(
                bad.open_secrets(&AccountKeyStore::default()).unwrap_err(),
                "secret_binding_mismatch",
                "{pointer} {component}"
            );
            bad.visit_secrets(|secret, _| {
                assert!(
                    matches!(secret, WireSecret::Sealed(_)),
                    "{pointer} {component}"
                );
                Ok(())
            })
            .unwrap();
        }
    }
}

#[test]
fn check_start_branch_admits_only_bound_credential_modes() {
    let mut wrapped = json!({"command":{"type":"ProviderOp","authScheme":"github_token","provider":"github",
        "repoUrl":"https://github.com/o/r","token":"start-signing-sentinel",
        "existenceToken":"start-existence-sentinel","deadlineMs":20000,
        "op":{"type":"checkStartBranch","branch":"main","expectedRepositoryId":"17","credentialMode":"split"}}});
    assert!(serde_json::from_value::<WireCommand>(wrapped["command"].clone()).is_err());
    fixtures::seal_command(&mut wrapped);
    let command = wrapped["command"].clone();
    let mut keys = AccountKeyStore::default();
    keys.insert(fixtures::KID.into(), fixtures::account_private())
        .unwrap();
    let redactor = crate::redaction::Redactor::default();
    keys.redactor = Some(redactor.clone());
    let mut admitted: WireCommand = serde_json::from_value(command.clone()).unwrap();
    admitted.open_secrets(&keys).unwrap();
    let crate::types::Command::ProviderOp {
        token,
        existence_token,
        ..
    } = crate::wire::wire_command_to_command(admitted).unwrap()
    else {
        panic!("expected Start ProviderOp");
    };
    assert_eq!(token.as_str(), "start-signing-sentinel");
    assert_eq!(
        existence_token.unwrap().as_str(),
        "start-existence-sentinel"
    );
    for plaintext in [
        b"start-signing-sentinel".as_slice(),
        b"start-existence-sentinel",
    ] {
        assert_eq!(redactor.redact_bytes(plaintext), crate::redaction::REDACTED);
    }

    let mut absent = command.clone();
    absent.as_object_mut().unwrap().remove("existenceToken");
    let mut unexpected = command.clone();
    unexpected["op"]["credentialMode"] = json!("existenceOnly");
    let mut wrong_provider = command.clone();
    wrong_provider["provider"] = json!("gitlab");
    wrong_provider["authScheme"] = json!("gitlab_private_token");
    let mut legacy = command.clone();
    legacy["op"] = json!({"type":"checkBranch","branch":"main","expectedRepositoryId":"17"});
    for form in [absent, unexpected, wrong_provider, legacy] {
        let mut wire: WireCommand = serde_json::from_value(form).unwrap();
        assert_eq!(
            wire.open_secrets(&AccountKeyStore::default()).unwrap_err(),
            "invalid Start branch credential mode"
        );
    }
    let mut missing_id = command.clone();
    missing_id["op"]
        .as_object_mut()
        .unwrap()
        .remove("expectedRepositoryId");
    assert!(serde_json::from_value::<WireCommand>(missing_id).is_err());
    for (field, invalid_values) in [
        (
            "expectedRepositoryId",
            vec![Value::Null, json!(17), json!("017")],
        ),
        ("credentialMode", vec![Value::Null, json!("shared")]),
    ] {
        for invalid in invalid_values {
            let mut wire = command.clone();
            wire["op"][field] = invalid;
            assert!(serde_json::from_value::<WireCommand>(wire).is_err());
        }
    }
    let mut null_token = command;
    null_token["existenceToken"] = Value::Null;
    assert!(serde_json::from_value::<WireCommand>(null_token).is_err());
}

#[test]
fn admission_attaches_only_the_active_public_sealing_context() {
    let mut wrapped = json!({"command":{"type":"McpOAuthRefresh","integrationId":"i","serverUrl":"https://mcp.example/api","clientId":"client","refreshToken":"refresh-sentinel"}});
    fixtures::seal_command(&mut wrapped);
    let mut command: WireCommand = serde_json::from_value(wrapped["command"].clone()).unwrap();
    let mut keys = AccountKeyStore::default();
    keys.insert_released(
        "account".into(),
        fixtures::KID.into(),
        crate::kbs::client::KeyStatus::Retiring,
        fixtures::account_private(),
    )
    .unwrap();
    keys.insert_released(
        "account".into(),
        "new-key".into(),
        crate::kbs::client::KeyStatus::Active,
        zeroize::Zeroizing::new([24; 32]),
    )
    .unwrap();
    command.open_secrets(&keys).unwrap();
    drop(keys);
    let crate::types::Command::McpOAuthRefresh {
        refresh_token,
        sealing_context,
        ..
    } = crate::wire::wire_command_to_command(command).unwrap()
    else {
        panic!()
    };
    assert_eq!(refresh_token.as_str(), "refresh-sentinel");
    assert_eq!(sealing_context.active_kid, "new-key");
    assert_eq!(sealing_context.account_id, "account");
    assert!(sealing_context
        .seal(
            crate::kbs::envelope::SecretBinding::new(
                "mcp-oauth-access",
                "https://mcp.example/api",
                ""
            ),
            b"new-access"
        )
        .is_ok());
}

#[test]
fn provider_deadline_is_clamped_at_admission() {
    let mut wrapped = json!({"command":{"type":"ProviderOp", "authScheme": "gitlab_private_token","provider":"gitlab","repoUrl":"https://forge.example/repo","token":"token","deadlineMs":999999,"op":{"type":"probe"}}});
    fixtures::seal_command(&mut wrapped);
    let mut command: WireCommand = serde_json::from_value(wrapped["command"].clone()).unwrap();
    let mut keys = AccountKeyStore::default();
    keys.insert(fixtures::KID.into(), fixtures::account_private())
        .unwrap();
    keys.redactor = Some(crate::redaction::Redactor::default());
    let before_admission = std::time::Instant::now();
    command.open_secrets(&keys).unwrap();
    let after_admission = std::time::Instant::now();
    let crate::types::Command::ProviderOp {
        deadline_ms,
        result_features,
        admitted_at,
        ..
    } = crate::wire::wire_command_to_command(command).unwrap()
    else {
        panic!()
    };
    assert_eq!(deadline_ms, 120_000);
    assert!(result_features.is_empty());
    assert!((before_admission..=after_admission).contains(&admitted_at));
}

#[test]
fn git_pat_rejects_matching_http_binding_and_oauth_before_secret_open() {
    for (repo_url, auth_scheme) in [
        ("http://forge.example/g/p", "gitlab_private_token"),
        ("https://forge.example/g/p", "gitlab_oauth"),
    ] {
        let mut wrapped = json!({"command":{
            "type":"ProviderOp", "provider":"gitlab", "repoUrl":repo_url,
            "token":"git-pat-admission-sentinel", "authScheme":auth_scheme, "deadlineMs":30000,
            "op":{"type":"verifyGitPatRepository"}
        }});
        fixtures::seal_command(&mut wrapped);
        let mut command: WireCommand = serde_json::from_value(wrapped["command"].clone()).unwrap();
        assert_eq!(
            command
                .open_secrets(&AccountKeyStore::default())
                .unwrap_err(),
            "PAT verification requires an HTTPS repository and PAT auth"
        );
        assert!(matches!(
            command,
            WireCommand::ProviderOp {
                token: WireSecret::Sealed(_),
                ..
            }
        ));

        // The binding and key are themselves valid, and legacy probe admission
        // accepts this command with the same credential and origin.
        wrapped["command"]["op"] = json!({"type":"probe"});
        let mut probe: WireCommand = serde_json::from_value(wrapped["command"].clone()).unwrap();
        let mut keys = AccountKeyStore::default();
        keys.insert(fixtures::KID.into(), fixtures::account_private())
            .unwrap();
        keys.redactor = Some(crate::redaction::Redactor::default());
        probe.open_secrets(&keys).unwrap();
        assert!(matches!(
            probe,
            WireCommand::ProviderOp {
                token: WireSecret::Opened(_),
                ..
            }
        ));
    }
}

#[test]
fn provider_result_features_survive_wire_admission() {
    use crate::types::{Command, ProviderResultFeature};
    let mut wrapped = json!({"command":{
        "type":"ProviderOp", "authScheme":"gitlab_private_token","provider":"gitlab",
        "repoUrl":"https://forge.example/o/r","token":"token","deadlineMs":5000,
        "op":{"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40)},
        "resultFeatures":["missing_commit","component_detail"]
    }});
    fixtures::seal_command(&mut wrapped);
    let mut command: WireCommand = serde_json::from_value(wrapped["command"].clone()).unwrap();
    let mut keys = AccountKeyStore::default();
    keys.insert(fixtures::KID.into(), fixtures::account_private())
        .unwrap();
    keys.redactor = Some(crate::redaction::Redactor::default());
    command.open_secrets(&keys).unwrap();
    let Command::ProviderOp {
        result_features, ..
    } = crate::wire::wire_command_to_command(command).unwrap()
    else {
        panic!("expected ProviderOp")
    };
    assert_eq!(
        result_features,
        [
            ProviderResultFeature::MissingCommit,
            ProviderResultFeature::ComponentDetail
        ]
    );
}

#[test]
fn mcp_signals_keep_producer_identity_and_have_signal_id_durability() {
    use crate::types::{
        AgentId, McpCallStatus, McpCredentialsStaleReason, ProjectionStreamClass, Signal,
    };
    let incarnation = uuid::Uuid::new_v4();
    let signals = [
        Signal::ExternalMcpCall {
            agent_id: AgentId::new("42"),
            execution_generation: 2,
            spawn_incarnation_id: incarnation,
            alias: "custom".into(),
            integration_id: "integration".into(),
            invocation_id: uuid::Uuid::new_v4(),
            method: "tools/call".into(),
            tool: Some("tool".into()),
            status: McpCallStatus::Ok,
            http_status: 200,
            latency_ms: 15,
            error: None,
        },
        Signal::McpStdioExited {
            agent_id: AgentId::new("42"),
            execution_generation: 2,
            spawn_incarnation_id: incarnation,
            alias: "custom".into(),
            integration_id: "integration".into(),
            launch_id: uuid::Uuid::new_v4(),
            command: crate::types::McpStdioCommand::Npx,
            package: "@scope/pkg@1.0.0".into(),
            exit_code: Some(1),
            signal: None,
            error: None,
            stderr_tail: "safe stderr".into(),
        },
        Signal::McpCredentialsStale {
            agent_id: AgentId::new("42"),
            execution_generation: 2,
            spawn_incarnation_id: incarnation,
            alias: "custom".into(),
            integration_id: "integration".into(),
            credential_revision: 3,
            reason: McpCredentialsStaleReason::Expiring,
        },
    ];
    for signal in signals {
        for generation in [0, 2] {
            let mut signal = signal.clone();
            signal.set_execution_generation(Some(generation));
            assert_eq!(
                signal.projection_stream_class(),
                ProjectionStreamClass::SignalIdOnly
            );
            signal.validate_durable_execution_identity().unwrap();
            signal.set_execution_identity(Some(999), Some(uuid::Uuid::new_v4()), None);
            assert_eq!(signal.execution_key().unwrap().1, Some(generation));
            assert_eq!(signal.execution_key().unwrap().2, Some(incarnation));
            let wire =
                crate::wire::signal_to_wire(&signal, None).into_envelope(uuid::Uuid::new_v4());
            crate::wire::validate_signal_envelope(&wire).unwrap();
            let mut json = serde_json::to_value(wire).unwrap();
            json["signal"]["executionGeneration"] = json!(9_007_199_254_740_992u64);
            let bad = serde_json::from_value(json).unwrap();
            assert!(crate::wire::validate_signal_envelope(&bad).is_err());
        }
    }
}

#[test]
fn provider_content_policy_redacts_nested_result_values() {
    let redactor = crate::redaction::Redactor::default();
    redactor.register(b"provider-token-sentinel").unwrap();
    let mut ack = json!({"commandId":"provider-token-sentinel", "result":{"ok":true,"value":{"logText":"echo provider-token-sentinel","files":[{"path":"provider-token-sentinel"}]}}});
    crate::redaction_policy::redact_command_ack(
        &redactor,
        &mut ack,
        crate::redaction_policy::AckContentPolicy::Provider,
    );
    assert_eq!(ack["commandId"], "provider-token-sentinel");
    assert_eq!(ack["result"]["value"]["logText"], "echo [redacted]");
    assert_eq!(ack["result"]["value"]["files"][0]["path"], "[redacted]");
}

#[test]
fn fetch_admission_allows_omitted_https_credentials_and_rejects_local_wire_routes() {
    let base = json!({
        "type":"FetchRepo","agentId":"42","repoUrl":"https://forge.example/o/r","authScheme":null,
        "verifiedOwner":{"provider":"gitlab","forgeOrigin":"https://forge.example","repositoryId":"17"},
    });
    for token in [None, Some(Value::Null)] {
        let mut command = base.clone();
        if let Some(token) = token {
            command["gitToken"] = token;
        }
        let mut valid: WireCommand = serde_json::from_value(command.clone()).unwrap();
        valid.open_secrets(&AccountKeyStore::default()).unwrap();
        command["repoUrl"] = json!("/tmp/local-repo");
        let mut invalid: WireCommand = serde_json::from_value(command).unwrap();
        assert_eq!(
            invalid
                .open_secrets(&AccountKeyStore::default())
                .unwrap_err(),
            "invalid git repository route"
        );
    }
    let mut command = base;
    command["repoUrl"] = json!("/tmp/local-repo");
    command["authScheme"] = json!("gitlab_private_token");
    command["gitToken"] = fixtures::sealed_for(
        "",
        crate::kbs::envelope::SecretBinding::new("git-token", "", ""),
    );
    let mut command: WireCommand = serde_json::from_value(command).unwrap();
    assert_eq!(
        command
            .open_secrets(&AccountKeyStore::default())
            .unwrap_err(),
        "invalid git repository route"
    );
    assert!(matches!(
        command,
        WireCommand::FetchRepo {
            git_token: Some(WireSecret::Sealed(_)),
            ..
        }
    ));
}

#[test]
fn generation_zero_mcp_updates_require_an_incarnation() {
    let value = json!({"v":crate::wire::PROTOCOL_VERSION,"kind":"command",
        "commandId":"01ARZ3NDEKTSV4RRFFQ69G5FAV:mcp-update",
        "command":{"type":"UpdateMcpServers","agentId":"42","executionGeneration":0,
            "spawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000",
            "mcpConfigRevision":1,"servers":{}}});
    let mut message: crate::wire::ControlPlaneMessage =
        serde_json::from_value(value.clone()).unwrap();
    crate::wire::validate_protocol_compatibility(&message).unwrap();
    message
        .command
        .open_secrets(&AccountKeyStore::default())
        .unwrap();
    let crate::types::Command::UpdateMcpServers {
        execution_generation,
        ..
    } = crate::wire::wire_command_to_command(message.command).unwrap()
    else {
        panic!()
    };
    assert_eq!(execution_generation, 0);
    let mut missing = value.clone();
    missing["command"]
        .as_object_mut()
        .unwrap()
        .remove("spawnIncarnationId");
    assert!(serde_json::from_value::<crate::wire::ControlPlaneMessage>(missing).is_err());
    let mut oversized = value;
    oversized["command"]["executionGeneration"] = json!(9_007_199_254_740_992u64);
    let message = serde_json::from_value(oversized).unwrap();
    assert!(crate::wire::validate_protocol_compatibility(&message).is_err());
}

fn stdio_update() -> Value {
    json!({"type":"UpdateMcpServers","agentId":"42","executionGeneration":1,
        "spawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000","mcpConfigRevision":2,
        "servers":{"custom":{"transport":"stdio","integrationId":"integration-stdio",
            "command":"npx","package":"@scope/pkg@1.2.3","args":["--flag"],"env":{}}}})
}
#[test]
fn stdio_mcp_wire_is_strict_and_preserves_http_shapes() {
    let mut update = stdio_update();
    for (key, value) in [
        ("url", json!("https://example.com")),
        ("auth", json!({})),
        ("headers", json!({})),
        ("extra", json!(true)),
    ] {
        let mut bad = update.clone();
        bad["servers"]["custom"][key] = value;
        assert!(serde_json::from_value::<WireCommand>(bad).is_err(), "{key}");
    }
    for key in [
        "transport",
        "integrationId",
        "command",
        "package",
        "args",
        "env",
    ] {
        let mut bad = update.clone();
        bad["servers"]["custom"]
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(serde_json::from_value::<WireCommand>(bad).is_err(), "{key}");
    }
    for (key, value) in [
        ("transport", json!("http")),
        ("command", json!("sh")),
        ("env", json!({"API_KEY":"plaintext"})),
    ] {
        let mut bad = update.clone();
        bad["servers"]["custom"][key] = value;
        assert!(serde_json::from_value::<WireCommand>(bad).is_err());
    }
    update["servers"]["custom"] = json!({"url":"https://example.com","integrationId":"id"});
    let http: WireCommand = serde_json::from_value(update).unwrap();
    assert!(matches!(http, WireCommand::UpdateMcpServers { .. }));
}
#[test]
fn stdio_mcp_shape_is_checked_before_any_key_lookup_even_without_env() {
    let mut invalid = vec![];
    for package in ["", "-pkg", "pkg name", "pkg\nname", &"é".repeat(129)] {
        let mut bad = stdio_update();
        bad["servers"]["custom"]["package"] = json!(package);
        invalid.push(bad);
    }
    for args in [
        json!(vec!["a"; 65]),
        json!(["a\n"]),
        json!(["é".repeat(513)]),
    ] {
        let mut bad = stdio_update();
        bad["servers"]["custom"]["args"] = args;
        invalid.push(bad);
    }
    for name in [
        "PATH",
        "path",
        "HOME",
        "xdg_cache_home",
        "UNC_TOKEN",
        "ld_preload",
        "DYLD_INSERT_LIBRARIES",
        "NODE_OPTIONS",
        "1BAD",
        "A-B",
        "É",
        &"A".repeat(129),
    ] {
        let mut bad = stdio_update();
        bad["servers"]["custom"]["env"] = json!({name:fixtures::sealed("value")});
        invalid.push(bad);
    }
    let mut bad = stdio_update();
    bad["servers"]["custom"]["env"] = Value::Object(
        (0..33)
            .map(|i| (format!("V{i}"), fixtures::sealed("value")))
            .collect(),
    );
    invalid.push(bad);
    for value in invalid {
        let mut command: WireCommand = serde_json::from_value(value).unwrap();
        assert_eq!(
            command
                .open_secrets(&AccountKeyStore::default())
                .unwrap_err(),
            "invalid stdio MCP configuration"
        );
    }
    let mut valid = stdio_update();
    valid["servers"]["custom"]["package"] = json!("é".repeat(128));
    valid["servers"]["custom"]["args"] = json!(["é".repeat(512)]);
    let mut command: WireCommand = serde_json::from_value(valid).unwrap();
    command.open_secrets(&AccountKeyStore::default()).unwrap();
}
#[test]
fn stdio_mcp_env_binding_is_exact_and_opened_values_are_bounded() {
    use crate::kbs::envelope::SecretBinding;
    let target = "mcp-stdio:npx:@scope/pkg@1.2.3";
    let mut keys = AccountKeyStore::default();
    // Opened values register with this test's private redactor.
    keys.redactor = Some(crate::redaction::Redactor::default());
    keys.insert(fixtures::KID.into(), fixtures::account_private())
        .unwrap();
    for (purpose, destination, label) in [
        ("mcp-header", target, "Api_Key"),
        ("mcp-env", "mcp-stdio:uvx:@scope/pkg@1.2.3", "Api_Key"),
        ("mcp-env", "mcp-stdio:npx:@scope/pkg@1.2.4", "Api_Key"),
        ("mcp-env", target, "API_KEY"),
    ] {
        let mut bad = stdio_update();
        bad["servers"]["custom"]["env"] = json!({"Api_Key":fixtures::sealed_for("secret",SecretBinding::new(purpose,destination,label))});
        let mut command: WireCommand = serde_json::from_value(bad).unwrap();
        assert_eq!(
            command
                .open_secrets(&AccountKeyStore::default())
                .unwrap_err(),
            "secret_binding_mismatch"
        );
    }
    for value in ["é".repeat(4096), "é".repeat(4097), "bad\0value".into()] {
        let mut update = stdio_update();
        update["servers"]["custom"]["env"] = json!({"Api_Key":fixtures::sealed_for(&value,SecretBinding::new("mcp-env",target,"Api_Key"))});
        let mut command: WireCommand = serde_json::from_value(update).unwrap();
        if value.len() > 8192 || value.contains('\0') {
            assert_eq!(
                command.open_secrets(&keys).unwrap_err(),
                "invalid stdio MCP environment value"
            );
        } else {
            command.open_secrets(&keys).unwrap();
            let crate::types::Command::UpdateMcpServers { servers, .. } =
                crate::wire::wire_command_to_command(command).unwrap()
            else {
                panic!()
            };
            let crate::types::McpUpstreamServer::Stdio(entry) = &servers["custom"] else {
                panic!()
            };
            assert_eq!(entry.env["Api_Key"].as_str(), value);
            assert_eq!(entry.command, crate::types::McpStdioCommand::Npx);
            assert!(!format!("{:?}", entry.env).contains(&value));
        }
    }
    let mut reserved = stdio_update();
    let entry = reserved["servers"]["custom"].take();
    reserved["servers"] = json!({"unc":entry});
    let mut command: WireCommand = serde_json::from_value(reserved).unwrap();
    assert_eq!(
        command.open_secrets(&keys).unwrap_err(),
        "secret_binding_mismatch"
    );
}
