use std::ffi::{OsStr, OsString};

const PREFIXES: &[&str] = &["LC_", "XDG_", "OTEL_", "NPM_CONFIG_", "npm_config_"];

fn allowed(name: &str) -> bool {
    PREFIXES.iter().any(|prefix| name.starts_with(prefix))
        || matches!(
            name,
            "LANG"
                | "TERM"
                | "TZ"
                | "SHELL"
                | "TMPDIR"
                | "TMP"
                | "TEMP"
                | "LD_LIBRARY_PATH"
                | "INIT_CWD"
                | "SSL_CERT_FILE"
                | "SSL_CERT_DIR"
                | "NODE_EXTRA_CA_CERTS"
                | "CURL_CA_BUNDLE"
                | "REQUESTS_CA_BUNDLE"
                | "GIT_SSL_CAINFO"
                | "GIT_SSL_CAPATH"
                | "HTTP_PROXY"
                | "HTTPS_PROXY"
                | "ALL_PROXY"
                | "NO_PROXY"
                | "http_proxy"
                | "https_proxy"
                | "all_proxy"
                | "no_proxy"
                | "RUST_LOG"
                | "HYPERDX_API_KEY"
                | "UNC_RUNTIME_ID"
                | "UNC_ATTESTATION_MODE"
                | "UNC_KBS_URL"
                | "UNC_AGENT_ENV_PASSTHROUGH"
                | "UNC_UPSTREAM_CA_BUNDLE"
                | "UNC_RUNTIME_ADAPTERS"
                | "UNC_ALLOW_STDIO_MCP"
                | "UNC_TOOLCHAIN_HOOK"
                | "UNC_TOOLCHAINS_DIR"
                | "UNC_BLOCKING_CONCURRENCY"
                | "UNC_SHORT_BLOCKING_CONCURRENCY"
                | "UNC_PTY_RECORDING_MAX_BYTES"
                | "UNC_PREVIEW_BODY_IDLE_MS"
                | "UNC_OPENCODE_HEARTBEAT_GAP_MS"
                | "UNC_RUNTIME_HOME_DIRS"
                | "UNC_DOCKER_OWNED"
                | "CODEX_HOME"
                | "CODEX_SQLITE_HOME"
                | "CLAUDE_CONFIG_DIR"
                | "OPENCODE_DB"
                | "CLAUDE_CODE_CUSTOM_OAUTH_URL"
                | "PLAYWRIGHT_BROWSERS_PATH"
                | "CARGO_HOME"
                | "RUSTUP_HOME"
                | "PNPM_HOME"
                | "BUN_INSTALL"
                | "JAVA_HOME"
                | "GOPATH"
                | "GOROOT"
                | "MISE_CACHE_DIR"
                | "MISE_DATA_DIR"
                | "MISE_SYSTEM_DATA_DIR"
                | "MISE_STATE_DIR"
                | "UNC_HARNESS_NODE"
        )
}
fn select(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    passthrough: &str,
) -> Vec<(OsString, OsString)> {
    vars.into_iter()
        .filter(|(key, _)| {
            let Some(name) = key.to_str() else {
                return false;
            };
            // Bootstrap and identity variables are constructed by init, never inherited.
            !matches!(
                name,
                "UNC_RUNTIME_API_KEY"
                    | "UNC_BOOTSTRAP_FD"
                    | "HOME"
                    | "USER"
                    | "LOGNAME"
                    | "PATH"
                    | "UNC_DOCKER_SOCKET"
            ) && (allowed(name) || passthrough.split(',').any(|extra| extra == name))
        })
        .collect()
}
pub(super) fn capture() -> Vec<(OsString, OsString)> {
    let extra = std::env::var("UNC_AGENT_ENV_PASSTHROUGH").unwrap_or_default();
    let mut vars = select(std::env::vars_os(), &extra);
    vars.push((
        "PATH".into(),
        std::env::var_os("PATH")
            .unwrap_or_else(|| OsStr::new("/usr/local/bin:/usr/bin:/bin").into()),
    ));
    vars
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn agent_env_is_a_subset_of_init() {
        for name in crate::agent_env::NAMES {
            assert!(
                matches!(*name, "HOME" | "PATH" | "USER" | "LOGNAME") || allowed(name),
                "unc-init drops {name}",
            );
        }
        for prefix in crate::agent_env::PREFIXES {
            assert!(PREFIXES.iter().any(|allowed| prefix.starts_with(allowed)));
        }
        assert!(allowed("CODEX_SQLITE_HOME"));
        assert!(allowed("OPENCODE_DB"));
    }

    #[test]
    fn every_env_backed_connect_arg_is_allowed() {
        let command = <crate::connect_args::ConnectArgs as clap::Args>::augment_args(
            clap::Command::new("connect"),
        );
        let envs: Vec<_> = command
            .get_arguments()
            .filter_map(|arg| arg.get_env())
            .map(|env| env.to_str().unwrap())
            .collect();
        assert!(envs.contains(&"UNC_ALLOW_STDIO_MCP"));
        let dropped: Vec<_> = envs.into_iter().filter(|env| !allowed(env)).collect();
        assert!(dropped.is_empty(), "unc-init drops {dropped:?}");
    }
    #[test]
    fn explicit_allowlist_and_credential_deny() {
        let vars = [
            "PATH",
            "HOME",
            "UNC_RUNTIME_API_KEY",
            "UNC_BOOTSTRAP_FD",
            "LD_PRELOAD",
            "UNC_DOCKER_OWNED",
            "RUSTUP_HOME",
            "MISE_CACHE_DIR",
            "MISE_DATA_DIR",
            "MISE_SYSTEM_DATA_DIR",
            "MISE_STATE_DIR",
            "UNC_HARNESS_NODE",
            "OTEL_EXPORTER_OTLP_HEADERS",
            "HYPERDX_API_KEY",
            "XDG_DATA_HOME",
            "NPM_CONFIG_REGISTRY",
            "EXTRA",
        ]
        .map(|s| (s.into(), "value".into()));
        let result = select(vars, "UNC_RUNTIME_API_KEY,UNC_BOOTSTRAP_FD,EXTRA");
        let names: Vec<_> = result.iter().map(|(k, _)| k.to_str().unwrap()).collect();
        assert_eq!(
            names,
            vec![
                "UNC_DOCKER_OWNED",
                "RUSTUP_HOME",
                "MISE_CACHE_DIR",
                "MISE_DATA_DIR",
                "MISE_SYSTEM_DATA_DIR",
                "MISE_STATE_DIR",
                "UNC_HARNESS_NODE",
                "OTEL_EXPORTER_OTLP_HEADERS",
                "HYPERDX_API_KEY",
                "XDG_DATA_HOME",
                "NPM_CONFIG_REGISTRY",
                "EXTRA"
            ]
        );
    }
}
