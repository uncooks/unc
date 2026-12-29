use std::path::PathBuf;

use serde::Deserialize;
use serde_json::Value;
use unc_runtime::types::{Command, SessionResumePolicy};
use unc_runtime::wire::{wire_command_to_command, ControlPlaneMessage, PROTOCOL_VERSION};

#[derive(Deserialize)]
struct Case {
    name: String,
    message: Value,
    expected: Expected,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expected {
    accepted: bool,
    session_id: Option<String>,
    session_resume_policy: Option<String>,
    guardrail_label_count: Option<usize>,
    /// Absent on every case that does not carry one.
    continue_input: Option<ExpectedContinueInput>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedContinueInput {
    text: String,
    triggering_event_id: String,
}

fn fixture() -> Vec<Case> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/protocol_spawn_commands.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn shared_spawn_command_fixture_matches_rust_decoder() {
    for case in fixture() {
        assert_eq!(case.message["command"]["mcpConfig"]["mcpConfigRevision"], 8);
        assert_eq!(
            case.message["command"]["mcpConfig"]["servers"]
                .as_object()
                .unwrap()
                .len(),
            3
        );
        let decoded =
            serde_json::from_value::<ControlPlaneMessage>(case.message).and_then(|mut message| {
                assert_eq!(message.v, PROTOCOL_VERSION, "{}", case.name);
                unc_runtime::wire::validate_protocol_compatibility(&message)
                    .map_err(serde::de::Error::custom)?;
                let v: Value =
                    serde_json::from_str(include_str!("fixtures/sealed_secret_vectors.json"))
                        .unwrap();
                let mut keys = unc_runtime::kbs::key_store::AccountKeyStore::default();
                let kid = v["account"]["kid"].as_str().unwrap();
                keys.insert_released(
                    kid.into(),
                    kid.into(),
                    unc_runtime::kbs::client::KeyStatus::Active,
                    unc_runtime::kbs::envelope::key_bytes(
                        v["account"]["privateKey"].as_str().unwrap(),
                    )
                    .unwrap(),
                )
                .unwrap();
                message
                    .command
                    .open_secrets(&keys)
                    .map_err(serde::de::Error::custom)?;
                // Spawn conversion consumes only the loopback HTTP projection.
                if let unc_runtime::wire::WireCommand::SpawnAgent { mcp_config, .. } =
                    &mut message.command
                {
                    for entry in mcp_config.servers.values_mut() {
                        if entry.is_stdio() {
                            *entry = unc_runtime::wire::WireMcpServerEntry::Http(Box::new(
                                unc_runtime::wire::WireMcpHttpServerEntry {
                                    url: "http://127.0.0.1:1234/upstream/integration-stdio".into(),
                                    ..Default::default()
                                },
                            ));
                        }
                    }
                }
                wire_command_to_command(message.command).map_err(serde::de::Error::custom)
            });
        assert_eq!(decoded.is_ok(), case.expected.accepted, "{}", case.name);
        let Ok(Command::SpawnAgent {
            task_id,
            spawn,
            git,
            linked_repos,
            session_id,
            session_resume_policy,
            ..
        }) = decoded
        else {
            continue;
        };
        assert_eq!(task_id, "9", "{}", case.name);
        let vectors: Value =
            serde_json::from_str(include_str!("fixtures/sealed_secret_vectors.json")).unwrap();
        let vector = |purpose| {
            vectors["envelopes"]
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
        };
        let env = vector("runtime-env");
        let git_secret = vector("git-token")["plaintext"].as_str().unwrap();
        assert_eq!(
            spawn.env[env["bind"]["label"].as_str().unwrap()].as_str(),
            env["plaintext"].as_str().unwrap()
        );
        let public = case.name == "public-repositories";
        let git = git.unwrap();
        assert_eq!(git.verified_owner.repository_id, "17");
        assert_eq!(linked_repos[0].verified_owner.repository_id, "18");
        assert_eq!(git.verified_owner.forge_origin, "https://github.com");
        assert_eq!(git.git_token.as_str(), if public { "" } else { git_secret });
        assert_eq!(
            linked_repos[0].git_token.as_str(),
            if public { "" } else { git_secret }
        );
        assert_eq!(linked_repos[0].auth_scheme.is_none(), public);
        assert_eq!(session_id, case.expected.session_id, "{}", case.name);
        let expected = match case.expected.session_resume_policy.as_deref() {
            Some("required") => SessionResumePolicy::Required,
            Some("provisional") => SessionResumePolicy::Provisional,
            other => panic!("{} has invalid expected policy {other:?}", case.name),
        };
        assert_eq!(session_resume_policy, expected, "{}", case.name);
        assert_eq!(
            spawn.continue_input,
            case.expected
                .continue_input
                .map(|input| unc_runtime::types::ContinueInput {
                    text: input.text,
                    triggering_event_id: input.triggering_event_id,
                }),
            "{}",
            case.name
        );
        if let Some(count) = case.expected.guardrail_label_count {
            assert_eq!(
                spawn.guardrail_policy.command_labels().len(),
                count,
                "{}",
                case.name
            );
        }
    }
}
