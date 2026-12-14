//! Shared parsing for the runtime and its root init.
#[derive(clap::Args, Debug, Clone)]
pub struct ConnectArgs {
    /// WebSocket URL of the control plane (e.g., ws://localhost:3000/ws/runtime).
    #[arg(long)]
    pub url: String,

    /// ULID identifying this runtime instance.
    #[arg(long, env = "UNC_RUNTIME_ID")]
    pub runtime_id: String,

    /// Evidence presented to the key broker.
    #[arg(
        long,
        env = "UNC_ATTESTATION_MODE",
        value_enum,
        default_value = "software"
    )]
    pub attestation_mode: crate::kbs::attester::AttestationMode,
    /// Software key broker endpoint (defaults to the control-plane origin).
    #[arg(long, env = "UNC_KBS_URL")]
    pub kbs_url: Option<url::Url>,
    /// Additional host variables explicitly allowed in agent environments.
    #[arg(
        long,
        env = "UNC_AGENT_ENV_PASSTHROUGH",
        value_delimiter = ',',
        value_parser = crate::agent_env::parse_passthrough_name
    )]
    pub agent_env_passthrough: Vec<String>,

    /// Runtime version string.
    #[arg(long, default_value = "0.1.0")]
    pub version: String,

    /// Control plane MCP endpoint URL (e.g., https://unc.example.com/mcp).
    #[arg(long)]
    pub mcp_url: Option<String>,
    /// Permit private MCP/OAuth upstreams for local integration tests.
    #[arg(long, default_value_t = false)]
    pub allow_private_upstreams: bool,
    /// Allow sandboxed custom MCP packages launched through npx or uvx.
    #[arg(long, env = "UNC_ALLOW_STDIO_MCP", default_value_t = false,
        value_parser = clap::builder::BoolishValueParser::new())]
    pub allow_stdio_mcp: bool,
    /// Additional PEM root certificates for customer upstream HTTPS.
    #[arg(long, env = "UNC_UPSTREAM_CA_BUNDLE")]
    pub upstream_ca_bundle: Option<std::path::PathBuf>,

    /// Default working directory for spawned agents.
    #[arg(long, default_value = ".")]
    pub workdir: String,

    /// Directory for bare-cloned git repositories and worktrees.
    #[arg(long)]
    pub repos_dir: String,

    /// Adapters to probe and advertise, comma-separated. Absent means
    /// every adapter, each discovered at boot. A listed-out adapter runs
    /// no boot probe and is missing from the handshake, so the control
    /// plane never offers it.
    #[arg(long, env = "UNC_RUNTIME_ADAPTERS", value_delimiter = ',', value_enum)]
    pub adapters: Option<Vec<AdapterId>>,
}

#[derive(Debug, clap::ValueEnum, Clone, Copy, PartialEq, Eq)]
pub enum AdapterId {
    Claude,
    Codex,
    Opencode,
}

impl AdapterId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Opencode => "opencode",
        }
    }
}
