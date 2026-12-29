use std::time::Duration;

use tokio::process::Command;

fn connect() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_runtime"));
    command
        .kill_on_drop(true)
        .args([
            "connect",
            "--url",
            "ws://127.0.0.1:1/ws/runtime",
            "--runtime-id",
            "passthrough-validation-test",
            "--repos-dir",
            "/unused-passthrough-validation-test",
        ])
        .env("UNC_RUNTIME_API_KEY", "synthetic-passthrough-api-key")
        .env_remove("UNC_AGENT_ENV_PASSTHROUGH")
        .env_remove("UNC_KBS_URL")
        .env_remove("UNC_ATTESTATION_MODE");
    command
}

#[tokio::test]
async fn agent_env_cli_rejects_invalid_flag_names_at_startup() {
    for name in ["UNC_*", "NAME?", "NAME=value", "", "1NAME"] {
        let output = tokio::time::timeout(
            Duration::from_secs(5),
            connect().args(["--agent-env-passthrough", name]).output(),
        )
        .await
        .expect("invalid passthrough flag did not stop startup")
        .unwrap();
        assert!(!output.status.success(), "{name:?}");
        let error = String::from_utf8(output.stderr).unwrap();
        assert!(
            error.contains(&format!(
                "invalid agent environment passthrough name {name:?}"
            )),
            "{error}"
        );
    }
}

#[tokio::test]
async fn agent_env_cli_rejects_invalid_environment_list_entries_at_startup() {
    for (list, invalid) in [
        ("VALID,UNC_*", "UNC_*"),
        ("VALID,NAME?", "NAME?"),
        ("VALID,NAME=value", "NAME=value"),
        ("VALID,,OTHER", ""),
        (",VALID", ""),
        ("VALID,", ""),
        ("", ""),
        ("VALID,1NAME", "1NAME"),
    ] {
        let output = tokio::time::timeout(
            Duration::from_secs(5),
            connect().env("UNC_AGENT_ENV_PASSTHROUGH", list).output(),
        )
        .await
        .expect("invalid passthrough environment list did not stop startup")
        .unwrap();
        assert!(!output.status.success(), "{list:?}");
        let error = String::from_utf8(output.stderr).unwrap();
        assert!(
            error.contains(&format!(
                "invalid agent environment passthrough name {invalid:?}"
            )),
            "{error}"
        );
    }
}
