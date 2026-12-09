use std::sync::Arc;

use crate::adapter::AdapterCatalog;

pub use crate::adapter::AdapterInfo;

/// Configuration for the WebSocket client that connects to the control plane.
#[derive(Debug, Clone)]
pub struct WsClientConfig {
    /// WebSocket URL of the control plane (e.g., `ws://localhost:3000/ws/runtime`).
    pub url: url::Url,
    /// ULID identifying this runtime instance.
    pub runtime_id: String,
    /// Pre-shared API key for authentication.
    pub api_key: crate::kbs::SecretString,
    pub attestation_mode: crate::kbs::attester::AttestationMode,
    pub kbs_url: Option<url::Url>,
    /// Runtime version string.
    pub version: String,
    /// Adapters this runtime supports, shared with the engine. Read on every
    /// handshake rather than snapshotted at boot: a credential change
    /// re-discovers opencode's models through this same handle, and a
    /// reconnect must report the updated list.
    pub adapter_catalog: Arc<AdapterCatalog>,
    /// Whether this host can serve `OpencodeAuth`. Decided at boot in
    /// `main.rs` from the three facts the feature needs (the `opencode`
    /// binary, a repos dir for the helper's private store, Linux) and
    /// advertised as `opencode-auth-v1`. The control plane hides the whole UI
    /// when it is absent, so a host that cannot run the flow shows nothing
    /// rather than a button whose first command fails.
    pub supports_opencode_auth: bool,
    /// Control plane MCP endpoint URL for the MCP proxy (if any).
    pub mcp_url: Option<url::Url>,
    /// Operator opt-in; capability also requires an enforced sandbox and a launcher.
    pub allow_stdio_mcp: bool,
    /// Absolute launcher paths snapshotted from the agent base environment at startup.
    pub stdio_mcp_launchers: StdioMcpLaunchers,
    pub upstream_transport: crate::mcp_proxy::public_transport::PublicTransportOptions,
    /// Default working directory for spawned agents.
    pub workdir: std::path::PathBuf,
    /// Directory for bare-cloned git repositories and worktrees.
    pub repos_dir: Option<std::path::PathBuf>,
    /// Codex home backing the durable session-readiness records. Required
    /// rather than resolved from the environment: the live home belongs to a
    /// running runtime, so anything but the real binary — a test above all —
    /// must name a directory of its own. See `adapter::codex::codex_home`.
    pub codex_home: std::path::PathBuf,
    /// Interval between application-level WebSocket liveness pings. A ping left
    /// unanswered for one further interval marks the connection dead and
    /// triggers a reconnect. Also keeps the connection alive against NAT / load
    /// balancer idle timeouts. See `DEFAULT_PING_INTERVAL`.
    pub ping_interval: std::time::Duration,
    /// Upper bound on one control-plane connect attempt: TCP connect plus the
    /// HTTP upgrade. An attempt that runs longer fails and goes to the
    /// reconnect backoff. See `DEFAULT_CONNECT_TIMEOUT`.
    pub connect_timeout: std::time::Duration,
}

/// Available stdio package launchers; never resolved from per-integration env.
#[derive(Debug, Clone, Default)]
pub struct StdioMcpLaunchers {
    pub npx: Option<std::path::PathBuf>,
    pub uvx: Option<std::path::PathBuf>,
}
impl StdioMcpLaunchers {
    pub fn discover() -> Self {
        let env = crate::agent_env::agent_base_env(&[]);
        let path = env
            .iter()
            .find(|(key, _)| key == "PATH")
            .map(|(_, value)| value);
        path.map(|path| Self::from_path(path)).unwrap_or_default()
    }
    fn from_path(path: &std::ffi::OsStr) -> Self {
        use std::os::unix::fs::PermissionsExt;
        let resolve = |name| {
            std::env::split_paths(path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(name))
                .find(|candidate| {
                    candidate
                        .metadata()
                        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
                })
        };
        Self {
            npx: resolve("npx"),
            uvx: resolve("uvx"),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stdio_launchers_require_absolute_executable_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let npx = dir.path().join("npx");
        std::fs::write(&npx, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&npx, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(dir.path().join("uvx"), "not executable").unwrap();
        let path = std::env::join_paths([std::path::Path::new("relative"), dir.path()]).unwrap();
        let launchers = StdioMcpLaunchers::from_path(&path);
        assert_eq!(launchers.npx, Some(npx));
        assert_eq!(launchers.uvx, None);
        assert!(StdioMcpLaunchers::from_path(std::ffi::OsStr::new(""))
            .npx
            .is_none());
    }
}
