//! Host environment inherited by agent and authentication subprocesses.

use std::ffi::OsString;
use std::sync::OnceLock;

static PASSTHROUGH: OnceLock<Vec<String>> = OnceLock::new();

/// Parse one explicit host variable name for CLI flags and environment lists.
pub fn parse_passthrough_name(name: &str) -> Result<String, String> {
    let mut bytes = name.bytes();
    let valid = bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    if !valid {
        return Err(format!(
            "invalid agent environment passthrough name {name:?}: expected [A-Za-z_][A-Za-z0-9_]*"
        ));
    }
    Ok(name.to_owned())
}

/// Validate and set passthrough names before starting any agent or auth helper.
pub fn configure_passthrough(names: Vec<String>) -> Result<(), String> {
    for name in &names {
        parse_passthrough_name(name)?;
    }
    PASSTHROUGH
        .set(names)
        .map_err(|_| "agent environment already initialized".to_owned())
}

/// Operator additions configured before starting runtime children.
pub(crate) fn configured_passthrough() -> &'static [String] {
    PASSTHROUGH.get().map(Vec::as_slice).unwrap_or_default()
}

/// Snapshot the allowed host variables and explicitly named operator additions.
/// Callers apply command, adapter and runtime-owned overrides after this base.
pub fn agent_base_env(passthrough: &[String]) -> Vec<(OsString, OsString)> {
    let mut names = configured_passthrough().to_vec();
    names.extend_from_slice(passthrough);
    select_env(std::env::vars_os(), &names)
}

pub(crate) const PREFIXES: &[&str] = &["LC_", "XDG_"];
pub(crate) const NAMES: &[&str] = &[
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "TERM",
    "TZ",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_CUSTOM_OAUTH_URL",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "PNPM_HOME",
    "BUN_INSTALL",
    "JAVA_HOME",
    "GOPATH",
    "GOROOT",
    "LD_LIBRARY_PATH",
    "MISE_CACHE_DIR",
    "MISE_DATA_DIR",
    "MISE_SYSTEM_DATA_DIR",
    "MISE_STATE_DIR",
    "UNC_HARNESS_NODE",
];

fn allowed(name: &str) -> bool {
    PREFIXES.iter().any(|prefix| name.starts_with(prefix)) || NAMES.contains(&name)
}

pub(crate) const MISE_TRUSTED_CONFIG_PATHS: &str = "MISE_TRUSTED_CONFIG_PATHS";
pub(crate) const MISE_IGNORED_CONFIG_PATHS: &str = "MISE_IGNORED_CONFIG_PATHS";

/// A runtime-owned project config scope, never taken from an agent's env.
pub(crate) fn mise_trust(
    repos_dir: Option<&std::path::Path>,
) -> Option<(&'static str, &std::path::Path)> {
    repos_dir.map(|root| (MISE_TRUSTED_CONFIG_PATHS, root))
}

/// MCP launcher environments must not evaluate repository configuration.
pub(crate) fn mise_ignore(
    repos_dir: Option<&std::path::Path>,
) -> Option<(&'static str, &std::path::Path)> {
    repos_dir.map(|root| (MISE_IGNORED_CONFIG_PATHS, root))
}

/// Proxy variables agents inherit unchanged (see [`allowed`]). Their userinfo
/// is a credential, so its raw and decoded spellings are registered for
/// redaction, subject to [`crate::redaction::MIN_SECRET_BYTES`].
const PROXY_ENV: [&str; 4] = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];

/// Register the userinfo of every inherited proxy URL with the process
/// redaction registry. Runs once at startup, before any child exists.
pub fn register_proxy_credentials() -> Result<(), crate::redaction::RedactionCapacityExceeded> {
    register_proxy_credentials_into(crate::redaction::global(), std::env::vars_os())
}

fn register_proxy_credentials_into(
    registry: &crate::redaction::Redactor,
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> Result<(), crate::redaction::RedactionCapacityExceeded> {
    for needle in proxy_credential_needles(vars) {
        registry.register(&needle)?;
    }
    Ok(())
}

/// The `user:pass` userinfo exactly as written in each proxy URL, plus its
/// percent-decoded spelling when that differs.
fn proxy_credential_needles(vars: impl IntoIterator<Item = (OsString, OsString)>) -> Vec<Vec<u8>> {
    let mut needles = Vec::new();
    for (name, value) in vars {
        if !name.to_str().is_some_and(|name| PROXY_ENV.contains(&name)) {
            continue;
        }
        let Some(userinfo) = proxy_userinfo(value.as_encoded_bytes()) else {
            continue;
        };
        needles.push(userinfo.to_vec());
        let decoded: Vec<u8> = percent_encoding::percent_decode(userinfo).collect();
        if decoded != userinfo {
            needles.push(decoded);
        }
    }
    needles
}

fn proxy_userinfo(url: &[u8]) -> Option<&[u8]> {
    let rest = url
        .windows(3)
        .position(|window| window == b"://")
        .map_or(url, |at| &url[at + 3..]);
    let authority_end = rest
        .iter()
        .position(|byte| matches!(byte, b'/' | b'?' | b'#'))
        .unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let at = authority.iter().rposition(|byte| *byte == b'@')?;
    Some(&authority[..at]).filter(|userinfo| !userinfo.is_empty())
}

fn select_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    passthrough: &[String],
) -> Vec<(OsString, OsString)> {
    let mut selected: Vec<_> = vars
        .into_iter()
        .filter(|(key, _)| {
            key.to_str()
                .is_some_and(|name| allowed(name) || passthrough.iter().any(|extra| extra == name))
        })
        .collect();
    selected.sort_by(|a, b| a.0.cmp(&b.0));
    selected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value)))
            .collect()
    }

    #[test]
    fn proxy_credential_needles_cover_raw_and_decoded_userinfo() {
        let needles = proxy_credential_needles(vars(&[
            ("HTTPS_PROXY", "http://user:p%40ss@proxy:3128"),
            ("http_proxy", "tok@proxy:3128/path@x"),
            ("HTTP_PROXY", "http://proxy:3128"),
            ("https_proxy", "http://@proxy:3128"),
            ("ALL_PROXY_EXTRA", "http://other:secret@proxy:3128"),
            ("PATH", "http://other:secret@proxy"),
        ]));
        assert_eq!(
            needles,
            vec![
                b"user:p%40ss".to_vec(),
                b"user:p@ss".to_vec(),
                b"tok".to_vec(),
            ]
        );
    }

    #[test]
    fn registered_proxy_credentials_are_redacted() {
        let registry = crate::redaction::Redactor::default();
        register_proxy_credentials_into(
            &registry,
            vars(&[("HTTPS_PROXY", "http://user:p%40ss@proxy:3128")]),
        )
        .unwrap();
        for line in [
            "HTTPS_PROXY=http://user:p%40ss@proxy:3128",
            "proxy auth user:p@ss",
        ] {
            let redacted = String::from_utf8(registry.redact_bytes(line.as_bytes())).unwrap();
            assert!(!redacted.contains("user:p%40ss"), "{redacted}");
            assert!(!redacted.contains("user:p@ss"), "{redacted}");
            assert!(redacted.contains("[redacted]"), "{redacted}");
        }
    }

    #[test]
    fn agent_env_allowlist_is_exact() {
        let names = [
            "HOME",
            "PATH",
            "USER",
            "LOGNAME",
            "SHELL",
            "LANG",
            "LC_ALL",
            "LC_MESSAGES",
            "TERM",
            "TZ",
            "TMPDIR",
            "TMP",
            "TEMP",
            "XDG_DATA_HOME",
            "XDG_CONFIG_HOME",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "NODE_EXTRA_CA_CERTS",
            "CURL_CA_BUNDLE",
            "REQUESTS_CA_BUNDLE",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "no_proxy",
            "CODEX_HOME",
            "CLAUDE_CONFIG_DIR",
            "CLAUDE_CODE_CUSTOM_OAUTH_URL",
            "CARGO_HOME",
            "RUSTUP_HOME",
            "PNPM_HOME",
            "BUN_INSTALL",
            "JAVA_HOME",
            "GOPATH",
            "GOROOT",
            "LD_LIBRARY_PATH",
            "MISE_CACHE_DIR",
            "MISE_DATA_DIR",
            "MISE_SYSTEM_DATA_DIR",
            "MISE_STATE_DIR",
            "UNC_HARNESS_NODE",
        ];
        for name in names {
            assert!(allowed(name), "{name}");
        }
        for name in [
            "UNC_API_KEY",
            "UNC_AGENT_DIR",
            "UNC_E2E_FAKE_AGENT_DIR",
            "LOCAL_KBS_MASTER_KEY",
            "DATABASE_URL",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "OPENCODE_AUTH_CONTENT",
            "GIT_TOKEN",
            "GIT_SSL_CAINFO",
            "SSH_AUTH_SOCK",
            "DOCKER_HOST",
            "HOME_SECRET",
            "PATH_EXTRA",
            "MY_XDG_DATA_HOME",
            "LC",
            "HTTP_proxy",
            MISE_TRUSTED_CONFIG_PATHS,
            MISE_IGNORED_CONFIG_PATHS,
        ] {
            assert!(!allowed(name), "{name}");
        }
    }

    #[test]
    fn agent_env_passthrough_is_named_and_preserves_empty_values() {
        let vars = [
            ("HOME", "/home/test"),
            ("UNC_API_KEY", "runtime-secret"),
            ("UNC_E2E_FAKE_AGENT_DIR", "/fake"),
            ("GIT_SSL_CAINFO", "/cert"),
            ("LANG", ""),
        ]
        .map(|(k, v)| (k.into(), v.into()));
        assert!(configure_passthrough(vec!["UNC_*".into()])
            .unwrap_err()
            .contains("\"UNC_*\""));
        let actual = select_env(vars, &["GIT_SSL_CAINFO".into()]);
        assert_eq!(
            actual,
            vec![
                ("GIT_SSL_CAINFO".into(), "/cert".into()),
                ("HOME".into(), "/home/test".into()),
                ("LANG".into(), "".into()),
            ]
        );
    }

    #[test]
    fn agent_env_passthrough_names_match_shell_identifiers() {
        for name in ["HOME", "_", "_NAME", "Name_123", "name"] {
            assert_eq!(parse_passthrough_name(name).unwrap(), name);
        }
        for name in [
            "",
            "UNC_*",
            "NAME?",
            "NAME=value",
            "1NAME",
            " NAME",
            "NAME ",
            "NAME-NAME",
            "名前",
        ] {
            let error = configure_passthrough(vec!["VALID".into(), name.into()]).unwrap_err();
            assert!(error.contains(&format!("{name:?}")), "{error}");
        }
    }

    #[test]
    fn agent_env_snapshots_allowlisted_host_variables() {
        let env = agent_base_env(&[]);
        for name in ["HOME", "PATH", "CARGO_HOME", "RUSTUP_HOME"] {
            if let Some(value) = std::env::var_os(name) {
                assert!(env.contains(&(name.into(), value)), "{name}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn agent_env_preserves_non_utf8_values() {
        use std::os::unix::ffi::OsStringExt;
        let bytes = OsString::from_vec(vec![0xff, 0xfe]);
        assert_eq!(
            select_env([("HOME".into(), bytes.clone())], &[]),
            vec![("HOME".into(), bytes)]
        );
    }
}
