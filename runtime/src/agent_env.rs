//! Host environment inherited by agent and authentication subprocesses.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static PASSTHROUGH: OnceLock<Vec<String>> = OnceLock::new();
static PROVIDER_HOMES: OnceLock<ProviderHomes> = OnceLock::new();

/// Directory and database choices shared by provider processes on this runtime.
#[derive(Clone, Debug)]
pub struct ProviderHomes {
    pub home: PathBuf,
    pub claude_config: PathBuf,
    pub codex_home: PathBuf,
    pub codex_sqlite: PathBuf,
    pub opencode_data: PathBuf,
    pub opencode_db: PathBuf,
    explicit_claude_config: bool,
}

/// Store selectors belong to the runtime container, not the environment editor.
pub(crate) fn is_provider_store_var(key: &str) -> bool {
    matches!(
        key,
        "HOME"
            | "CODEX_HOME"
            | "CLAUDE_CONFIG_DIR"
            | "CODEX_SQLITE_HOME"
            | "XDG_DATA_HOME"
            | "OPENCODE_DB"
            | "OPENCODE_DISABLE_CHANNEL_DB"
    )
}

impl ProviderHomes {
    pub(crate) fn from_env(
        lookup: impl Fn(&str) -> Option<String>,
        cwd: &Path,
        fallback_home: PathBuf,
    ) -> Self {
        let value = |key| lookup(key).filter(|text| !text.is_empty());
        let absolute = |path: PathBuf| cwd.join(path);
        let home = absolute(value("HOME").map(PathBuf::from).unwrap_or(fallback_home));
        let claude_config = value("CLAUDE_CONFIG_DIR").map(PathBuf::from);
        let explicit_claude_config = claude_config.is_some();
        let claude_config = claude_config
            .map(absolute)
            .unwrap_or_else(|| home.join(".claude"));
        let codex_home = value("CODEX_HOME")
            .map(PathBuf::from)
            .map(absolute)
            .unwrap_or_else(|| home.join(".codex"));
        let codex_sqlite = value("CODEX_SQLITE_HOME")
            .map(PathBuf::from)
            .map(absolute)
            .unwrap_or_else(|| codex_home.clone());
        let opencode_data = value("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| home.join(".local/share"));
        let opencode_db = opencode_data.join("opencode").join(
            value("OPENCODE_DB")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("opencode.db")),
        );
        Self {
            home,
            claude_config,
            codex_home,
            codex_sqlite,
            opencode_data,
            opencode_db,
            explicit_claude_config,
        }
    }

    fn capture() -> std::io::Result<Self> {
        let cwd = std::env::current_dir()?;
        let fallback_home = nix::unistd::User::from_uid(nix::unistd::Uid::current())
            .ok()
            .flatten()
            .map(|user| user.dir)
            .unwrap_or_else(|| PathBuf::from("/tmp"));
        for key in [
            "HOME",
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
            "CODEX_SQLITE_HOME",
            "XDG_DATA_HOME",
            "OPENCODE_DB",
        ] {
            if matches!(std::env::var(key), Err(std::env::VarError::NotUnicode(_))) {
                return Err(std::io::Error::other(format!(
                    "{key} must name a UTF-8 path"
                )));
            }
        }
        if std::env::var("OPENCODE_DB").as_deref() == Ok(":memory:") {
            return Err(std::io::Error::other(
                "OPENCODE_DB must name a persistent database",
            ));
        }
        Ok(Self::from_env(
            |key| std::env::var(key).ok(),
            &cwd,
            fallback_home,
        ))
    }

    pub(crate) fn claude_config_env(&self) -> Option<String> {
        (self.explicit_claude_config || !cfg!(target_os = "macos"))
            .then(|| self.claude_config.display().to_string())
    }

    pub(crate) fn opencode_env(&self) -> [(String, String); 2] {
        [
            (
                "XDG_DATA_HOME".into(),
                self.opencode_data.display().to_string(),
            ),
            ("OPENCODE_DB".into(), self.opencode_db.display().to_string()),
        ]
    }

    pub(crate) fn codex_sqlite_arg(&self) -> String {
        let value = serde_json::to_string(&self.codex_sqlite).expect("Codex SQLite path is UTF-8");
        format!("sqlite_home={value}")
    }
}

/// Capture the container's provider paths before the runtime starts children.
pub fn configure_provider_homes() -> std::io::Result<()> {
    PROVIDER_HOMES
        .set(ProviderHomes::capture()?)
        .map_err(|_| std::io::Error::other("provider stores already initialized"))
}

pub(crate) fn configured_provider_homes() -> Option<&'static ProviderHomes> {
    PROVIDER_HOMES.get()
}

pub(crate) fn provider_homes() -> std::borrow::Cow<'static, ProviderHomes> {
    configured_provider_homes()
        .map(std::borrow::Cow::Borrowed)
        .unwrap_or_else(|| {
            std::borrow::Cow::Owned(
                ProviderHomes::capture().expect("provider paths must be configured"),
            )
        })
}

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

/// The values an operator passes through to runtime children, for masking in
/// what those children print. They can be credentials of any length. `None`
/// when one cannot be registered: the output must then not be shown.
pub(crate) fn passthrough_redactor() -> Option<crate::redaction::Redactor> {
    passthrough_redactor_from(std::env::vars_os(), configured_passthrough())
}

fn passthrough_redactor_from(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    names: &[String],
) -> Option<crate::redaction::Redactor> {
    let redactor = crate::redaction::Redactor::default().with_min_secret_bytes(1);
    vars.into_iter()
        .filter(|(name, _)| names.iter().any(|allowed| name == allowed.as_str()))
        .all(|(_, value)| redactor.register(value.as_encoded_bytes()).is_ok())
        .then_some(redactor)
}

/// Snapshot the allowed host variables and explicitly named operator additions.
/// Callers apply command, adapter and runtime-owned overrides after this base.
pub fn agent_base_env(passthrough: &[String]) -> Vec<(OsString, OsString)> {
    let mut names = configured_passthrough().to_vec();
    names.extend_from_slice(passthrough);
    let mut env = select_env(std::env::vars_os(), &names);
    if let Some(homes) = configured_provider_homes() {
        env.retain(|(name, _)| {
            name != "OPENCODE_DISABLE_CHANNEL_DB"
                && name != "HOME"
                && name != "CODEX_HOME"
                && name != "CLAUDE_CONFIG_DIR"
        });
        env.push(("HOME".into(), homes.home.as_os_str().into()));
        env.push(("CODEX_HOME".into(), homes.codex_home.as_os_str().into()));
        if let Some(claude) = homes.claude_config_env() {
            env.push(("CLAUDE_CONFIG_DIR".into(), claude.into()));
        }
    }
    env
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
    fn only_passthrough_values_are_masked_whatever_their_length() {
        let vars = [("PIN", "4711"), ("EMPTY", ""), ("HOME", "/home/unc")]
            .map(|(name, value)| (OsString::from(name), OsString::from(value)));
        let names = ["PIN".to_owned(), "EMPTY".to_owned()];
        let redactor = passthrough_redactor_from(vars, &names).unwrap();
        assert_eq!(
            redactor.redact_bytes(b"4711 in /home/unc"),
            b"[redacted] in /home/unc"
        );
    }

    #[test]
    fn provider_homes_share_container_paths_and_anchor_relative_overrides() {
        let paths = ProviderHomes::from_env(
            |key| match key {
                "HOME" => Some("/fixture/home".into()),
                "CODEX_HOME" => Some("/fixture/codex".into()),
                "CLAUDE_CONFIG_DIR" => Some("/fixture/claude".into()),
                "CODEX_SQLITE_HOME" => Some("codex db".into()),
                "XDG_DATA_HOME" => Some("/fixture/data".into()),
                "OPENCODE_DB" => Some("choice.db".into()),
                _ => None,
            },
            Path::new("/fixture/workdir"),
            "/unused".into(),
        );
        assert_eq!(paths.codex_home, Path::new("/fixture/codex"));
        assert_eq!(
            paths.codex_sqlite_arg(),
            r#"sqlite_home="/fixture/workdir/codex db""#
        );
        assert_eq!(
            paths.claude_config_env().as_deref(),
            Some("/fixture/claude")
        );
        assert_eq!(
            paths.opencode_db,
            Path::new("/fixture/data/opencode/choice.db")
        );

        let defaults = ProviderHomes::from_env(|_| None, Path::new("/"), "/fixture/home".into());
        assert_eq!(defaults.codex_sqlite, defaults.codex_home);
        assert_eq!(
            defaults.opencode_db,
            Path::new("/fixture/home/.local/share/opencode/opencode.db")
        );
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
