//! Wire protocol types matching the control plane's Zod schemas.
//!
//! All structs use `camelCase` JSON field names. Tagged enums use `"type"` as
//! the discriminant, matching the TypeScript discriminated unions.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::adapter::error_classify::{
    truncate_scalars, ERROR_MESSAGE_MAX_CHARS, PROVIDER_CODE_MAX_CHARS,
};
pub use crate::kbs::client::{AdmissionProof, HandshakeAck};
pub use crate::kbs::envelope::SealedEnvelope;
use crate::kbs::{key_store::AccountKeyStore, SecretMap, WireSecret};

use crate::types::{
    AgentErrorKind, AgentFile, AgentId, AgentRecord, AgentState, Command, ExitReason, ForkSource,
    GitConfig, GuardrailPolicy, LinkedRepo, McpConfig, McpServerEntry, OpencodeAuthOp,
    QuestionAnswer, RepoProbeCredential, RepoRetentionPolicies, Signal, SpawnConfig,
    StateStreamOrder, TaskRefSource, UploadEntry, VerifiedRepoOwner, WorkingActivity, WorktreeKind,
};

/// Protocol version — must match `RUNTIME_PROTOCOL_VERSION` in protocol.ts.
pub const PROTOCOL_VERSION: u8 = 37;

pub const REWRAP_BATCH_CT_BUDGET: usize = 512 * 1024;
pub const REWRAP_ENVELOPE_CT_MAX: usize = 262_156;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RewrapSecret {
    pub id: String,
    pub envelope: SealedEnvelope,
}

fn prepare_rewrap(
    keys: &AccountKeyStore,
    account: &str,
    target: &str,
    secrets: &[RewrapSecret],
) -> Result<serde_json::Value, String> {
    use crate::kbs::{client::KeyStatus, envelope};
    let bounded_id = |s: &str| !s.is_empty() && s.len() <= 1024;
    let mut ids = std::collections::HashSet::new();
    let mut bytes = 0usize;
    if !bounded_id(account) || !bounded_id(target) || secrets.is_empty() || secrets.len() > 64 {
        return Err("invalid_rewrap_batch".into());
    }
    for item in secrets {
        if !bounded_id(&item.id) || !bounded_id(&item.envelope.kid) || !ids.insert(&item.id) {
            return Err("invalid_rewrap_batch".into());
        }
        // Decode and validate every ciphertext before any HPKE operation.
        if item.envelope.ct.len() > REWRAP_ENVELOPE_CT_MAX.div_ceil(3) * 4 {
            return Err("invalid_rewrap_batch".into());
        }
        let len = envelope::decode(&item.envelope.ct)
            .map_err(|_| "invalid_rewrap_batch")?
            .len();
        if !(16..=REWRAP_ENVELOPE_CT_MAX).contains(&len) {
            return Err("invalid_rewrap_batch".into());
        }
        bytes += len;
        if bytes > REWRAP_BATCH_CT_BUDGET {
            return Err("invalid_rewrap_batch".into());
        }
        if let Some(bind) = &item.envelope.bind {
            // Match the app's UTF-16 string length bounds, not UTF-8 bytes.
            if bind.target.encode_utf16().count() > 8192
                || bind.label.encode_utf16().count() > 1024
                || !matches!(
                    bind.purpose.as_str(),
                    "git-token"
                        | "ssh-key"
                        | "runtime-env"
                        | "cli-auth"
                        | "opencode-auth"
                        | "mcp-bearer"
                        | "mcp-header"
                        | "mcp-env"
                        | "mcp-oauth-access"
                        | "mcp-oauth-refresh"
                )
            {
                return Err("invalid_rewrap_batch".into());
            }
        }
    }
    let key = keys
        .get(target)
        .filter(|key| key.account_id == account && key.status == KeyStatus::Active)
        .ok_or("target_unavailable")?;
    let context = keys
        .sealing_context(target)
        .map_err(|_| "target_unavailable")?;
    if context.active_kid != target || key.account_id != context.account_id {
        return Err("target_unavailable".into());
    }
    let mut sealed = Vec::new();
    let mut failures = Vec::new();
    for item in secrets {
        let env = &item.envelope;
        let result = (|| {
            if env.v != 2 {
                return Err("binding_invalid");
            }
            let bind = env.bind.clone().ok_or("binding_invalid")?;
            if env.kid == target
                || !keys
                    .get(&env.kid)
                    .is_some_and(|key| key.account_id == account)
            {
                return Err("secret_unavailable");
            }
            let plaintext = keys.open(env).map_err(|_| "secret_unavailable")?;
            context
                .seal(bind, plaintext.as_bytes())
                .map_err(|_| "secret_unavailable")
        })();
        match result {
            Ok(env) => sealed.push(serde_json::json!({"id":item.id,"envelope":env})),
            Err(code) => failures.push(serde_json::json!({"id":item.id,"code":code})),
        }
    }
    Ok(serde_json::json!({"secrets":sealed,"failures":failures}))
}

/// WebSocket close code the control plane sends when another runtime process
/// already holds this runtime id. Must match
/// `RUNTIME_ALREADY_CONNECTED_CLOSE_CODE` in protocol.ts.
pub const RUNTIME_ALREADY_CONNECTED_CLOSE_CODE: u16 = 4409;
pub(crate) const MAX_JAVASCRIPT_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub(crate) fn canonical_uuid<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<uuid::Uuid, D::Error> {
    let raw = String::deserialize(deserializer)?;
    let id = uuid::Uuid::parse_str(&raw).map_err(|_| serde::de::Error::custom("invalid UUID"))?;
    if id.to_string() != raw {
        return Err(serde::de::Error::custom("UUID must be canonical"));
    }
    Ok(id)
}

fn require_true<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    if bool::deserialize(deserializer)? {
        Ok(true)
    } else {
        Err(serde::de::Error::custom("uncommittedOnly must be true"))
    }
}

/// A single changed file with its unified diff and structured kind.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireChangedFile {
    pub path: String,
    /// Absent on signals that carry a manifest rather than a patch — today
    /// `WorktreeChanged`, whose consumer renders path/kind/binary and reads the
    /// real diff live off the worktree. Absent is NOT the empty string: an
    /// empty body means "git had nothing to print", which is a different claim.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub diff: Option<String>,
    /// One of: `"added"`, `"modified"`, `"deleted"`, `"renamed"`, `"copied"`, `"type_changed"`.
    pub kind: String,
    /// Set when `kind == "renamed"` or `"copied"`.
    #[serde(rename = "oldPath", skip_serializing_if = "Option::is_none", default)]
    pub old_path: Option<String>,
    /// Reserved dirty-manifest patch metadata; counts-only producers leave false.
    #[serde(skip_serializing_if = "is_false", default)]
    pub truncated: bool,
    /// Reserved dirty-manifest patch metadata; counts-only producers leave zero.
    #[serde(
        rename = "truncatedBytes",
        skip_serializing_if = "is_zero_u64",
        default
    )]
    pub truncated_bytes: u64,
    /// True when git reported the file as binary; `diff` is empty in that case.
    #[serde(skip_serializing_if = "is_false", default)]
    pub binary: bool,
    /// `--numstat` counts. Survive summary mode and binary files, where the
    /// diff body does not — they are what a manifest row is sized from.
    pub additions: u32,
    pub deletions: u32,
}

fn is_false(b: &bool) -> bool {
    !*b
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

pub fn changed_file_to_wire(f: &crate::worktree::monitor::ChangedFile) -> WireChangedFile {
    WireChangedFile {
        path: f.path.display().to_string(),
        diff: Some(f.diff.clone()),
        kind: f.kind.as_wire_str().to_string(),
        old_path: f.old_path.as_ref().map(|p| p.display().to_string()),
        truncated: f.truncated,
        truncated_bytes: f.truncated_bytes,
        binary: f.binary,
        additions: f.additions,
        deletions: f.deletions,
    }
}

/// [`changed_file_to_wire`] without the patch body, for a signal that carries a
/// manifest only.
///
/// Whether a body belongs on the wire is a property of the SIGNAL, not of the
/// file, so it is decided here at the call site rather than by leaving
/// `ChangedFile::diff` empty and hoping a reader can tell that apart from a
/// binary file — which also has an empty body, and means something else.
/// `truncated`/`truncated_bytes` go with it: both describe a body.
pub fn changed_file_to_wire_slim(f: &crate::worktree::monitor::ChangedFile) -> WireChangedFile {
    WireChangedFile {
        diff: None,
        truncated: false,
        truncated_bytes: 0,
        ..changed_file_to_wire(f)
    }
}

// ---------------------------------------------------------------------------
// Envelope types (top-level messages on the wire)
// ---------------------------------------------------------------------------

/// Control plane → Runtime: command envelope. Deserialize only.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControlPlaneMessage {
    pub v: u8,
    /// Always `"command"`.
    pub kind: String,
    pub command_id: String,
    pub command: WireCommand,
}

/// Runtime → Control plane: signal envelope.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalEnvelope {
    pub v: u8,
    #[serde(default)]
    pub kind: String,
    pub signal_id: uuid::Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emitted_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ordinal: Option<u64>,
    pub signal: WireSignal,
}

impl SignalEnvelope {
    pub fn with_delivery_metadata(mut self, emitted_at: u64, ordinal: Option<u64>) -> Self {
        self.emitted_at = Some(emitted_at);
        self.ordinal = ordinal;
        self
    }
}

fn validate_toolchain_run_id(id: &str) -> Result<(), String> {
    if id.len() == 26
        && id.as_bytes()[0] <= b'7'
        && id
            .bytes()
            .all(|byte| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&byte.to_ascii_uppercase()))
    {
        Ok(())
    } else {
        Err("invalid installRunId".into())
    }
}

pub(crate) fn validate_agent_resource_sample(
    rss_bytes: Option<u64>,
    cpu_percent: Option<f64>,
    resource_refresh: Option<bool>,
    has_execution_and_turn: bool,
    has_delivery_proof: bool,
) -> Result<(), &'static str> {
    if rss_bytes.is_some_and(|rss| rss > MAX_JAVASCRIPT_SAFE_INTEGER) {
        return Err("rssBytes exceeds JavaScript safe integer");
    }
    if cpu_percent.is_some_and(|cpu| rss_bytes.is_none() || !cpu.is_finite() || cpu < 0.0) {
        return Err("cpuPercent requires rssBytes and a finite nonnegative value");
    }
    match resource_refresh {
        Some(false) => Err("resourceRefresh must be true or absent"),
        Some(true) if rss_bytes.is_none() || !has_execution_and_turn || has_delivery_proof => {
            Err("resourceRefresh requires RSS and execution identity, without a delivery proof")
        }
        _ => Ok(()),
    }
}

fn optional_resource_field<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// Validate the fixed fields of an inbound signal envelope.
pub fn validate_signal_envelope(env: &SignalEnvelope) -> Result<(), String> {
    if env.v != PROTOCOL_VERSION {
        return Err(format!(
            "unsupported runtime protocol v{} (expected v{PROTOCOL_VERSION})",
            env.v
        ));
    }
    if env
        .emitted_at
        .is_some_and(|value| value > MAX_JAVASCRIPT_SAFE_INTEGER)
        || env
            .ordinal
            .is_some_and(|value| value > MAX_JAVASCRIPT_SAFE_INTEGER)
    {
        return Err("signal delivery metadata exceeds JavaScript safe-integer range".into());
    }
    if env.kind != "signal" {
        return Err(format!(
            "invalid runtime message kind {:?} (expected \"signal\")",
            env.kind
        ));
    }
    if let WireSignal::AgentStateChanged {
        execution_generation,
        spawn_incarnation_id,
        turn_epoch,
        started_delivery_id,
        rss_bytes,
        cpu_percent,
        resource_refresh,
        ..
    } = &env.signal
    {
        validate_agent_resource_sample(
            *rss_bytes,
            *cpu_percent,
            *resource_refresh,
            execution_generation.is_some()
                && spawn_incarnation_id.is_some()
                && turn_epoch.is_some(),
            started_delivery_id.is_some(),
        )?;
    }
    match &env.signal {
        WireSignal::ToolchainsInstallStarted(started) => {
            validate_toolchain_run_id(&started.install_run_id)?;
        }
        WireSignal::ToolchainsInstallFinished(finished) => {
            validate_toolchain_run_id(&finished.install_run_id)?;
            if finished
                .error
                .as_ref()
                .is_some_and(|value| value.is_empty() || value.len() > 256)
                || finished.error_tail.as_ref().is_some_and(|value| {
                    value.is_empty() || value.len() > 2048 || value.split('\n').count() > 20
                })
                || finished.waited_agents.len() > 4096
                || finished.waited_agents.iter().any(|waiter| {
                    waiter.agent_id.is_empty()
                        || waiter.agent_id.bytes().any(|byte| !byte.is_ascii_digit())
                        || !waiter
                            .agent_id
                            .parse::<u64>()
                            .is_ok_and(|value| (1..=MAX_JAVASCRIPT_SAFE_INTEGER).contains(&value))
                        || waiter.execution_generation > MAX_JAVASCRIPT_SAFE_INTEGER
                })
            {
                return Err("invalid toolchain install status".into());
            }
        }
        _ => {}
    }
    if let WireSignal::Handshake {
        admission:
            crate::kbs::client::HandshakeAdmission::Local {
                runtime_public_key, ..
            },
        ..
    } = &env.signal
    {
        crate::kbs::envelope::key_bytes(runtime_public_key)
            .map_err(|_| "invalid runtime public key".to_string())?;
    }
    match &env.signal {
        WireSignal::WorktreeChanged {
            stream_epoch,
            state_sequence,
            execution_generation,
            ..
        }
        | WireSignal::CommitDetected {
            stream_epoch,
            state_sequence,
            execution_generation,
            ..
        } if execution_generation.unwrap_or(0) > 0
            && (stream_epoch.is_none() || state_sequence.is_none()) =>
        {
            return Err("positive-generation repository signal requires stream order".into());
        }
        _ => {}
    }
    let sequence = match &env.signal {
        WireSignal::ActiveAgents {
            state_sequence_high_water,
            ..
        } => {
            if *state_sequence_high_water > MAX_JAVASCRIPT_SAFE_INTEGER {
                return Err("stateSequenceHighWater exceeds JavaScript safe integer".into());
            }
            None
        }
        WireSignal::AgentSpawned { state_sequence, .. }
        | WireSignal::SpawnFailed { state_sequence, .. }
        | WireSignal::AgentStateChanged { state_sequence, .. }
        | WireSignal::AgentExited { state_sequence, .. } => Some(*state_sequence),
        WireSignal::WorktreeChanged { state_sequence, .. }
        | WireSignal::CommitDetected { state_sequence, .. } => *state_sequence,
        _ => None,
    };
    if let Some(sequence) = sequence {
        if sequence == 0 || sequence > MAX_JAVASCRIPT_SAFE_INTEGER {
            return Err("stateSequence must be a positive JavaScript safe integer".into());
        }
    }
    if let WireSignal::SpawnProgress {
        execution_generation,
        spawn_incarnation_id,
        ..
    }
    | WireSignal::RepoFetchDue {
        execution_generation,
        spawn_incarnation_id,
        ..
    }
    | WireSignal::ExternalMcpCall {
        execution_generation,
        spawn_incarnation_id,
        ..
    }
    | WireSignal::McpStdioExited {
        execution_generation,
        spawn_incarnation_id,
        ..
    }
    | WireSignal::McpCredentialsStale {
        execution_generation,
        spawn_incarnation_id,
        ..
    } = &env.signal
    {
        if *execution_generation > MAX_JAVASCRIPT_SAFE_INTEGER {
            return Err("invalid executionGeneration".into());
        }
        let id = uuid::Uuid::parse_str(spawn_incarnation_id)
            .map_err(|_| "invalid spawnIncarnationId")?;
        if id.to_string() != *spawn_incarnation_id {
            return Err("invalid spawnIncarnationId".into());
        }
    }
    if let WireSignal::McpStdioExited {
        alias,
        integration_id,
        package,
        stderr_tail,
        ..
    } = &env.signal
    {
        if alias.is_empty()
            || alias.len() > 128
            || integration_id.is_empty()
            || integration_id.len() > 256
            || package.is_empty()
            || package.len() > 256
            || stderr_tail.len() > 4096
        {
            return Err("invalid stdio MCP exit signal".into());
        }
    }
    if let WireSignal::SpawnProgress { phase, percent, .. } = &env.signal {
        if percent.is_some_and(|p| p > 100)
            || (matches!(phase, crate::repo::SpawnProgressPhase::Launching) && percent.is_some())
        {
            return Err("invalid spawn progress percent".into());
        }
    }
    if matches!(
        &env.signal,
        WireSignal::SpawnFailed {
            error_class: Some(crate::types::ErrorClass::WorktreeGitFailed),
            ..
        } | WireSignal::GitPushFinished {
            error_class: Some(crate::types::ErrorClass::WorktreeGitFailed),
            ..
        }
    ) {
        return Err("worktree_git_failed is a command ACK class".into());
    }
    if let WireSignal::RuntimeOperationFailed(failure) = &env.signal {
        failure.validate()?;
    }
    let execution_identity = match &env.signal {
        WireSignal::SpawnProgress { .. }
        | WireSignal::RepoFetchDue { .. }
        | WireSignal::ExternalMcpCall { .. }
        | WireSignal::McpStdioExited { .. }
        | WireSignal::McpCredentialsStale { .. } => None,
        WireSignal::AgentSpawned {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::SpawnFailed {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::AgentExited {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::AgentInactivityObserved {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::WorktreeChanged {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::CommitDetected {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::BranchStatus {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::SessionStarted {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::SessionResumable {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::TokenUsage {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::DevServerStarted {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::DevServerStopped {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::DevServerFailed {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::AgentArtifact {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::AgentArtifactFailed {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::WireframePresented {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::PlaywrightSessionsChanged {
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | WireSignal::InputDeliveryDropped {
            execution_generation,
            spawn_incarnation_id,
            ..
        } => Some((execution_generation, spawn_incarnation_id, None)),
        WireSignal::InputSent {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        }
        | WireSignal::AgentStateChanged {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        }
        | WireSignal::ContextLength {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        }
        | WireSignal::AgentMessage {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        }
        | WireSignal::SubagentMessage {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        }
        | WireSignal::AgentResponseDelta {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        }
        | WireSignal::FeedbackRequested {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            ..
        } => Some((execution_generation, spawn_incarnation_id, Some(turn_epoch))),
        WireSignal::Handshake { .. }
        | WireSignal::ActiveAgents { .. }
        | WireSignal::RuntimeDraining { .. }
        | WireSignal::ForkContextCaptured { .. }
        | WireSignal::ForkContextFailed { .. }
        | WireSignal::AuthRequired { .. }
        | WireSignal::AdapterCatalogUpdated { .. }
        | WireSignal::AuthComplete { .. }
        | WireSignal::AuthFailed { .. }
        | WireSignal::PrePushHookStarted { .. }
        | WireSignal::GitPushSshPermissionRequested(_)
        | WireSignal::GitPushCredentialRenewalRequested { .. }
        | WireSignal::ToolchainsInstallStarted(_)
        | WireSignal::ToolchainsInstallFinished(_)
        | WireSignal::RuntimeOperationFailed(_)
        | WireSignal::GitPushFinished { .. }
        | WireSignal::PtyOutput { .. }
        | WireSignal::ClaudeUsageReport { .. }
        | WireSignal::CodexUsageReport { .. } => None,
    };
    if let Some((execution_generation, spawn_incarnation_id, required_turn_epoch)) =
        execution_identity
    {
        let generation = execution_generation.unwrap_or(0);
        if execution_generation.is_none() && spawn_incarnation_id.is_some() {
            return Err("spawnIncarnationId requires executionGeneration".into());
        }
        if generation > 0 && spawn_incarnation_id.is_none() {
            return Err("positive executionGeneration requires spawnIncarnationId".into());
        }
        if let Some(incarnation) = spawn_incarnation_id.as_deref() {
            let parsed = uuid::Uuid::parse_str(incarnation)
                .map_err(|_| "spawnIncarnationId must be a canonical UUID".to_string())?;
            if parsed.to_string() != incarnation {
                return Err("spawnIncarnationId must be a canonical UUID".into());
            }
        }
        if generation > 0 && required_turn_epoch.is_some_and(|epoch| epoch.is_none()) {
            return Err("per-turn durable signal requires turnEpoch".into());
        }
    }
    if let WireSignal::ActiveAgents { agents, .. } = &env.signal {
        for agent in agents {
            let generation = agent.execution_generation.unwrap_or(0);
            if agent.execution_generation.is_none() && agent.spawn_incarnation_id.is_some() {
                return Err("ActiveAgents spawnIncarnationId requires executionGeneration".into());
            }
            if generation > 0 && agent.spawn_incarnation_id.is_none() {
                return Err(
                    "positive ActiveAgents executionGeneration requires spawnIncarnationId".into(),
                );
            }
            if let Some(incarnation) = agent.spawn_incarnation_id.as_deref() {
                let parsed = uuid::Uuid::parse_str(incarnation)
                    .map_err(|_| "spawnIncarnationId must be a canonical UUID".to_string())?;
                if parsed.to_string() != incarnation {
                    return Err("spawnIncarnationId must be a canonical UUID".into());
                }
            }
        }
    }
    Ok(())
}

/// Runtime → Control plane: command ack.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandAckMessage {
    pub v: u8,
    pub kind: String,
    pub command_id: String,
    pub accepted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_class: Option<crate::types::ErrorClass>,
    /// Optional structured result payload, for commands that return data.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    /// Retained with cached ACKs for send-time redaction. Never sent on wire.
    #[serde(skip)]
    pub(crate) content_policy: crate::redaction_policy::AckContentPolicy,
}

impl CommandAckMessage {
    pub fn accepted(command_id: String) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            kind: "commandAck".to_string(),
            command_id,
            accepted: true,
            error: None,
            error_code: None,
            error_class: None,
            result: None,
            content_policy: Default::default(),
        }
    }

    pub fn accepted_with_result(command_id: String, result: serde_json::Value) -> Self {
        Self {
            v: PROTOCOL_VERSION,
            kind: "commandAck".to_string(),
            command_id,
            accepted: true,
            error: None,
            error_code: None,
            error_class: None,
            result: Some(result),
            content_policy: Default::default(),
        }
    }

    pub fn rejected(command_id: String, error: String) -> Self {
        let capacity = error == crate::redaction::CAPACITY_ERROR_CODE;
        Self {
            v: PROTOCOL_VERSION,
            kind: "commandAck".to_string(),
            command_id,
            accepted: false,
            error: Some(if capacity {
                crate::redaction::CAPACITY_ERROR_MESSAGE.into()
            } else {
                error
            }),
            error_code: capacity.then(|| crate::redaction::CAPACITY_ERROR_CODE.into()),
            error_class: None,
            result: None,
            content_policy: Default::default(),
        }
    }
}

/// Control plane acknowledgement for a durably processed runtime signal.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignalAckMessage {
    pub v: u8,
    pub kind: String,
    pub signal_id: uuid::Uuid,
}

impl SignalAckMessage {
    pub fn validate(&self) -> Result<(), String> {
        if self.v != PROTOCOL_VERSION {
            return Err(format!(
                "unsupported runtime protocol v{} (expected v{PROTOCOL_VERSION})",
                self.v
            ));
        }
        if self.kind != "signalAck" {
            return Err(format!(
                "invalid control-plane message kind {:?} (expected \"signalAck\")",
                self.kind
            ));
        }
        Ok(())
    }
}

/// Longest `code` a `signalReject` may carry.
pub const SIGNAL_REJECT_MAX_CODE_CHARS: usize = 64;
/// Longest `reason` a `signalReject` may carry.
pub const SIGNAL_REJECT_MAX_REASON_CHARS: usize = 1024;

/// Control plane terminal refusal of a durable runtime signal. The control
/// plane sends it only after it durably recorded the refused envelope, and only
/// for a refusal that a resend of the same bytes can never change (receipt
/// identity conflict, already-recorded lifecycle fact). The runtime releases
/// the entry from its FIFO into quarantine instead of resending it forever.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignalRejectMessage {
    pub v: u8,
    pub kind: String,
    pub signal_id: uuid::Uuid,
    pub code: String,
    pub reason: String,
}

impl SignalRejectMessage {
    pub fn validate(&self) -> Result<(), String> {
        if self.v != PROTOCOL_VERSION {
            return Err(format!(
                "unsupported runtime protocol v{} (expected v{PROTOCOL_VERSION})",
                self.v
            ));
        }
        if self.kind != "signalReject" {
            return Err(format!(
                "invalid control-plane message kind {:?} (expected \"signalReject\")",
                self.kind
            ));
        }
        if self.code.is_empty() || self.code.chars().count() > SIGNAL_REJECT_MAX_CODE_CHARS {
            return Err("signalReject code must be 1..=64 characters".into());
        }
        if self.reason.chars().count() > SIGNAL_REJECT_MAX_REASON_CHARS {
            return Err("signalReject reason must be at most 1024 characters".into());
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Wire commands (control plane → runtime)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WireSessionResumePolicy {
    #[default]
    Required,
    Provisional,
}

/// One opencode credential operation, tagged by `op` on the wire.
#[derive(Debug, Deserialize)]
#[serde(tag = "op")]
pub enum WireOpencodeAuthOp {
    List,
    SetApiKey {
        provider: String,
        key: WireSecret,
        #[serde(default)]
        metadata: HashMap<String, WireSecret>,
    },
    Logout {
        provider: String,
    },
    BeginOauth {
        provider: String,
        /// Index into the provider's declared login methods, which is what
        /// opencode's `authorize` route takes.
        method: usize,
        #[serde(default)]
        inputs: HashMap<String, WireSecret>,
    },
    PollOauth {
        provider: String,
    },
    SubmitCode {
        provider: String,
        code: WireSecret,
    },
    CancelOauth {
        provider: String,
    },
    ClearWriter {
        #[serde(rename = "entryId")]
        entry_id: String,
    },
    RefreshModels {
        #[serde(rename = "changedProvider", default)]
        changed_provider: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireConfigureToolchains {
    toolchains: Vec<crate::toolchain::ToolchainPin>,
    repo_retention_days: Vec<WireRepoRetention>,
    retention_complete: bool,
}

#[derive(Deserialize)]
#[serde(try_from = "i32")]
struct PositiveAgentId(i32);

impl TryFrom<i32> for PositiveAgentId {
    type Error = &'static str;

    fn try_from(id: i32) -> Result<Self, Self::Error> {
        if id > 0 {
            Ok(Self(id))
        } else {
            Err("agent id must be positive")
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireRemoveAgentData {
    agent_id: PositiveAgentId,
}

impl WireRemoveAgentData {
    pub(crate) fn agent_id(&self) -> String {
        self.agent_id.0.to_string()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireListAgentIds {
    #[serde(deserialize_with = "Deserialize::deserialize")]
    after: Option<PositiveAgentId>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveAgentDataAckResult {
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_soon: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<RetainedCheckoutSession>,
}

/// The retained conversation, returned only by RemoveCheckout.
#[derive(Serialize)]
pub struct RetainedCheckoutSession {
    pub id: String,
    pub resumable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
}

#[derive(Serialize)]
pub struct ListAgentIdsAckResult {
    pub ids: Vec<i32>,
    pub next: Option<i32>,
}

/// One repository's entry in a `PruneBranches` keep set.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireBranchKeepSet {
    repo_url: String,
    keep_branches: Vec<String>,
}

/// At most this many repo entries in one `PruneBranches` keep set.
pub const PRUNE_BRANCHES_MAX_REPOS: usize = 1_000;
/// At most this many branch names across all entries of one `PruneBranches`.
pub const PRUNE_BRANCHES_MAX_KEEP_BRANCHES: usize = 50_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireRepoRetention {
    repo_url: String,
    verified_owner: VerifiedRepoOwner,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    days: Option<u32>,
}

/// Separately authorized GitLab credential consumed only by the repository probe.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireRepoProbeCredential {
    git_token: WireSecret,
    auth_scheme: crate::types::GitAuthScheme,
}

impl WireRepoProbeCredential {
    fn into_opened(self) -> Result<RepoProbeCredential, String> {
        Ok(RepoProbeCredential {
            git_token: self.git_token.into_opened()?,
            auth_scheme: self.auth_scheme,
        })
    }
}

/// A short-lived decision for an already admitted SSH push job.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireGitPushSshPermission {
    push_id: String,
    #[serde(deserialize_with = "canonical_uuid")]
    permission_id: uuid::Uuid,
    allowed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireRequestHead {
    number: u64,
    sha: String,
}

fn present_wire_secret<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<WireSecret>, D::Error> {
    WireSecret::deserialize(deserializer).map(Some)
}

// SpawnAgent carries substantially more data than other variants by design.
#[allow(clippy::large_enum_variant)]
#[derive(Deserialize)]
#[serde(tag = "type")]
pub enum WireCommand {
    ConfigureToolchains(WireConfigureToolchains),
    RewrapAccountSecrets {
        #[serde(rename = "accountId")]
        account_id: String,
        #[serde(rename = "targetKid")]
        target_kid: String,
        secrets: Vec<RewrapSecret>,
        #[serde(skip)]
        prepared: Option<serde_json::Value>,
    },
    ProviderOp {
        provider: crate::types::GitProviderKind,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        token: WireSecret,
        #[serde(
            default,
            rename = "existenceToken",
            deserialize_with = "present_wire_secret"
        )]
        existence_token: Option<WireSecret>,
        #[serde(rename = "authScheme")]
        auth_scheme: crate::types::GitAuthScheme,
        #[serde(rename = "deadlineMs")]
        deadline_ms: u64,
        #[serde(
            default,
            rename = "pinnedPublication",
            skip_serializing_if = "Option::is_none"
        )]
        pinned_publication: Option<bool>,
        op: crate::types::ProviderOperation,
        #[serde(rename = "resultFeatures", default)]
        result_features: Vec<crate::types::ProviderResultFeature>,
        #[serde(skip)]
        admitted_at: Option<std::time::Instant>,
    },
    McpOAuthRefresh {
        #[serde(rename = "integrationId")]
        integration_id: String,
        #[serde(rename = "serverUrl")]
        server_url: String,
        #[serde(rename = "clientId")]
        client_id: String,
        #[serde(rename = "refreshToken")]
        refresh_token: WireSecret,
        #[serde(skip)]
        sealing_context: Option<crate::kbs::key_store::SealingContext>,
        #[serde(skip)]
        admitted_at: Option<std::time::Instant>,
    },
    UpdateMcpServers {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "spawnIncarnationId", deserialize_with = "canonical_uuid")]
        spawn_incarnation_id: uuid::Uuid,
        #[serde(rename = "mcpConfigRevision")]
        mcp_config_revision: u64,
        servers: HashMap<String, WireMcpServerEntry>,
    },
    SpawnAgent {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "adapterType")]
        adapter_type: String,
        config: Box<WireSpawnConfig>,
        #[serde(rename = "mcpConfig")]
        mcp_config: WireMcpConfig,
        #[serde(rename = "gitConfig", default)]
        git_config: Option<WireGitConfig>,
        /// Read-only checkouts for a repo-less agent's scratch workspace.
        /// Absent and empty mean the same thing: reconcile against an empty
        /// set, which is how revoking the last project link clears the
        /// workspace instead of freezing it.
        #[serde(rename = "linkedRepos", default)]
        linked_repos: Vec<WireLinkedRepo>,
        #[serde(rename = "initialPrompt", default)]
        initial_prompt: Option<String>,
        #[serde(rename = "sessionId", default)]
        session_id: Option<String>,
        #[serde(rename = "sessionResumePolicy", default)]
        session_resume_policy: WireSessionResumePolicy,
        /// When present the new agent is a fork: JSONL is copied from the source
        /// agent's session and the worktree branch is cut from its current HEAD.
        #[serde(rename = "forkFrom", default)]
        fork_from: Option<WireForkSource>,
        #[serde(rename = "projectSlug")]
        project_slug: String,
        files: Vec<WireSpawnFile>,
        /// UUID minted by the control plane for this concrete spawn. Required
        /// by protocol v8; represented as Option so validation can reject a
        /// missing field with a protocol error.
        #[serde(rename = "spawnIncarnationId", default)]
        spawn_incarnation_id: Option<String>,
        /// First prompt for this process, written once its CLI accepts input.
        /// Sent only to a runtime advertising `SPAWN_CONTINUE_INPUT_CAPABILITY`.
        #[serde(rename = "continueInput", default)]
        continue_input: Option<WireContinueInput>,
    },
    GetGitPushStatus {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "pushId")]
        push_id: String,
    },
    SetGitPushSshPermission(WireGitPushSshPermission),
    RefuseGitPushCredentialRenewal {
        #[serde(rename = "pushId")]
        push_id: String,
        #[serde(rename = "renewalId", deserialize_with = "canonical_uuid")]
        renewal_id: uuid::Uuid,
        #[serde(rename = "repoUrl")]
        repo_url: String,
    },
    RenewGitPushCredential {
        #[serde(rename = "pushId")]
        push_id: String,
        #[serde(rename = "renewalId", deserialize_with = "canonical_uuid")]
        renewal_id: uuid::Uuid,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "probeCredential")]
        probe_credential: Option<WireRepoProbeCredential>,
        #[serde(rename = "gitToken")]
        git_token: WireSecret,
        #[serde(rename = "authScheme")]
        auth_scheme: crate::types::GitAuthScheme,
        #[serde(
            rename = "credentialExpiresAt",
            deserialize_with = "required_optional_expiry"
        )]
        credential_expires_at: Option<String>,
    },
    GitPush {
        pinned: Option<PinnedPush>,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "probeCredential")]
        probe_credential: Option<WireRepoProbeCredential>,
        #[serde(rename = "gitToken")]
        git_token: Option<WireSecret>,
        #[serde(
            rename = "authScheme",
            deserialize_with = "required_optional_auth_scheme"
        )]
        auth_scheme: Option<crate::types::GitAuthScheme>,
        #[serde(
            rename = "credentialExpiresAt",
            deserialize_with = "required_optional_expiry"
        )]
        credential_expires_at: Option<String>,
        branch: String,
        #[serde(rename = "pushId")]
        push_id: String,
        #[serde(rename = "expectedRemoteHeadSha", default)]
        expected_remote_head_sha: Option<String>,
        #[serde(rename = "alreadyLandedProofSha", default)]
        already_landed_proof_sha: Option<String>,
        #[serde(rename = "prePushHookTimeoutSecs")]
        pre_push_hook_timeout_secs: u32,
        #[serde(rename = "mergeCheckBase", default)]
        merge_check_base: Option<String>,
    },
    /// SECURITY: `ssh_private_key` must NEVER appear in logs or be persisted.
    GitPushSsh {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(
            rename = "expectedSpawnIncarnationId",
            deserialize_with = "canonical_uuid"
        )]
        expected_spawn_incarnation_id: uuid::Uuid,
        #[serde(rename = "worktreePath")]
        worktree_path: String,
        #[serde(rename = "sshPrivateKey")]
        ssh_private_key: WireSecret,
        branch: String,
        #[serde(rename = "pushId")]
        push_id: String,
        #[serde(rename = "expectedRemoteHeadSha", default)]
        expected_remote_head_sha: Option<String>,
        #[serde(rename = "alreadyLandedProofSha", default)]
        already_landed_proof_sha: Option<String>,
        #[serde(rename = "prePushHookTimeoutSecs")]
        pre_push_hook_timeout_secs: u32,
    },
    StopAgent {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(default)]
        reason: Option<String>,
        #[serde(rename = "keepWorktree", default)]
        keep_worktree: bool,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    RemoveWorktree {
        /// Optional: absent when reclaiming an orphan whose project row is
        /// gone, so there is no repo URL to send.
        #[serde(rename = "repoUrl", default)]
        repo_url: Option<String>,
        #[serde(rename = "verifiedOwner", default)]
        verified_owner: Option<VerifiedRepoOwner>,
        #[serde(rename = "worktreePath")]
        worktree_path: String,
        #[serde(rename = "expectedAgentId", default)]
        expected_agent_id: Option<String>,
        #[serde(rename = "expectedExecutionGeneration", default)]
        expected_execution_generation: Option<u64>,
        #[serde(rename = "expectedSpawnIncarnationId", default)]
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
    },
    /// Run the project's cleanup command inside a worktree the control plane is
    /// KEEPING — a retired agent's tree, or one a closed task left on disk. It
    /// deletes build artifacts, not the worktree.
    ///
    /// SECURITY: `command` is arbitrary shell supplied over the wire and
    /// `worktreePath` says where it runs, so the pair is only as safe as the
    /// path check. Confinement is the same as `RemoveWorktree` — canonicalise,
    /// require `<repos_dir>/worktrees/<bucket>/<agent>` — plus one more the
    /// delete does not need: the directory leaf MUST equal `expectedAgentId`.
    /// Worktree dirs are named by agent id (`repo::worktree_dir_for`), so
    /// without that check a stale command for stopped agent 7 would run a
    /// project's command inside stopped agent 8's tree.
    CleanWorktree {
        #[serde(rename = "worktreePath")]
        worktree_path: String,
        command: String,
        #[serde(rename = "expectedAgentId")]
        expected_agent_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        /// Wall-clock budget for the command. Clamped by the runtime.
        #[serde(rename = "timeoutSecs")]
        timeout_secs: u64,
    },
    RemoveCheckout(WireRemoveAgentData),
    RemoveAgent(WireRemoveAgentData),
    ListAgentIds(WireListAgentIds),
    ListRetainedMetadata {
        #[serde(rename = "pageSize")]
        page_size: usize,
        cursor: Option<String>,
    },
    ReconcileRetainedMetadata {
        entry: crate::types::RetainedEntry,
        scope: crate::types::RetainedScope,
    },
    /// Delete stale local branches of every bare clone. `repos` is the KEEP
    /// set by repo URL: the branch names that must survive.
    PruneBranches {
        repos: Vec<WireBranchKeepSet>,
    },
    /// Read-only worktree enumeration. `repoUrl` is optional: it is absent
    /// when the control plane is hunting orphans left by a deleted project,
    /// which no longer has a repo URL to name.
    ListWorktrees {
        #[serde(rename = "repoUrl", default)]
        repo_url: Option<String>,
        #[serde(rename = "verifiedOwner", default)]
        verified_owner: Option<VerifiedRepoOwner>,
        /// Opt in to the full per-worktree size walk. Defaults to false for
        /// the fast path.
        #[serde(rename = "includeSizes", default)]
        include_sizes: bool,
        #[serde(rename = "pageSize")]
        page_size: usize,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(rename = "checkPaths", default)]
        check_paths: Option<Vec<String>>,
    },
    WorktreeStatus {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration", default)]
        expected_execution_generation: Option<u64>,
        #[serde(rename = "expectedSpawnIncarnationId", default)]
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
        #[serde(rename = "includeStreamBarrier", default)]
        include_stream_barrier: bool,
        #[serde(rename = "baseBranch", default)]
        base_branch: Option<String>,
    },
    InspectGitMergeability {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        branch: String,
        #[serde(rename = "baseBranch")]
        base_branch: String,
        #[serde(rename = "expectedHeadSha")]
        expected_head_sha: String,
    },
    InspectGitMerge {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "submittedSha")]
        submitted_sha: String,
        #[serde(rename = "acceptedHeadSha", default)]
        accepted_head_sha: Option<String>,
        #[serde(rename = "mergeSha")]
        merge_sha: String,
        #[serde(rename = "canonicalBranchRef", default)]
        canonical_branch_ref: Option<String>,
    },
    ListBranchCommits {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        branch: String,
        #[serde(rename = "baseBranch", default)]
        base_branch: Option<String>,
        #[serde(rename = "knownShas", default)]
        known_shas: Vec<String>,
    },
    RefreshWorktree {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "gitToken")]
        git_token: Option<WireSecret>,
        #[serde(
            rename = "authScheme",
            deserialize_with = "required_optional_auth_scheme"
        )]
        auth_scheme: Option<crate::types::GitAuthScheme>,
        #[serde(rename = "defaultBranch")]
        default_branch: String,
    },
    PrepareRepo {
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "gitToken")]
        git_token: Option<WireSecret>,
        #[serde(
            rename = "authScheme",
            deserialize_with = "required_optional_auth_scheme"
        )]
        auth_scheme: Option<crate::types::GitAuthScheme>,
    },
    FetchRepo {
        #[serde(default, rename = "requestHead")]
        request_head: Option<WireRequestHead>,
        #[serde(default, rename = "deadlineMs")]
        deadline_ms: Option<u64>,
        #[serde(default)]
        branch: Option<String>,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "repoUrl")]
        repo_url: String,
        #[serde(rename = "verifiedOwner")]
        verified_owner: VerifiedRepoOwner,
        #[serde(rename = "gitToken")]
        git_token: Option<WireSecret>,
        #[serde(
            rename = "authScheme",
            deserialize_with = "required_optional_auth_scheme"
        )]
        auth_scheme: Option<crate::types::GitAuthScheme>,
    },
    SendInput {
        #[serde(rename = "agentId")]
        agent_id: String,
        text: String,
        #[serde(
            rename = "triggeringEventId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        triggering_event_id: Option<String>,
        /// Control-plane-generated correlation id for this delivery attempt.
        /// Also identifies a held input for cancellation. `triggering_event_id`
        /// may repeat and is absent for system-originated inputs. Echoed back on
        /// the `AgentStateChanged.startedDeliveryId` whose turn this input
        /// started — see `Command::SendInput` for the full contract.
        #[serde(
            rename = "deliveryAttemptId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        delivery_attempt_id: Option<String>,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
        /// Forward only while the worktree is detached at this commit.
        #[serde(
            rename = "reviewHeadSha",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        review_head_sha: Option<String>,
    },
    /// Detach a validator's own worktree at the reviewed commit.
    CheckoutReviewHead {
        #[serde(rename = "agentId")]
        agent_id: String,
        sha: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    CancelQueuedInput {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "deliveryAttemptId")]
        delivery_attempt_id: String,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: uuid::Uuid,
    },
    InterruptAgent {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration", default)]
        expected_execution_generation: Option<u64>,
        #[serde(rename = "expectedSpawnIncarnationId", default)]
        expected_spawn_incarnation_id: Option<String>,
        #[serde(rename = "expectedTurnEpoch", default)]
        expected_turn_epoch: Option<u64>,
    },
    CompactAgent {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration", default)]
        expected_execution_generation: Option<u64>,
    },
    AuthenticateCLI {
        #[serde(rename = "adapterType")]
        adapter_type: String,
        #[serde(default)]
        credentials: Option<HashMap<String, WireSecret>>,
    },
    ProvideAuthInput {
        #[serde(rename = "adapterType")]
        adapter_type: String,
        input: WireSecret,
    },
    /// Read or write opencode's credential store. Gated on the
    /// `opencode-auth-v1` host capability.
    OpencodeAuth {
        op: WireOpencodeAuthOp,
        /// The runtime's stored environment map. Laid over the process env to
        /// resolve the store opencode agents actually read.
        #[serde(default)]
        #[serde(rename = "sealedEnv")]
        env: HashMap<String, WireSecret>,
    },
    PtyInput {
        #[serde(rename = "agentId")]
        agent_id: String,
        data: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    PtyResize {
        #[serde(rename = "agentId")]
        agent_id: String,
        rows: u16,
        cols: u16,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    PtyStreamStart {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "streamId")]
        stream_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    PtyStreamStop {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "streamId")]
        stream_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    PtyStreamStopAll {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    ProvideAnswers {
        #[serde(rename = "agentId")]
        agent_id: String,
        answers: Vec<WireQuestionAnswer>,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    ProvideFeedback {
        #[serde(rename = "agentId")]
        agent_id: String,
        option: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    WriteAgentFiles {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "projectSlug")]
        project_slug: String,
        files: Vec<WireAgentFile>,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(
            rename = "expectedSpawnIncarnationId",
            deserialize_with = "canonical_uuid"
        )]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    AttachUploads {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "projectSlug")]
        project_slug: String,
        #[serde(rename = "taskNumber")]
        task_number: u64,
        files: Vec<WireUploadEntry>,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    AttachTaskRef {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "agentWireName")]
        agent_wire_name: String,
        #[serde(rename = "taskId")]
        task_id: String,
        source: WireTaskRefSource,
        url: String,
        #[serde(rename = "sizeBytes")]
        size_bytes: u64,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    AttachWireframeBundle {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "taskId")]
        task_id: String,
        r#ref: String,
        #[serde(rename = "jsonUrl")]
        json_url: String,
        #[serde(rename = "pngUrl")]
        png_url: String,
        #[serde(rename = "jsonSha256")]
        json_sha256: String,
        #[serde(rename = "jsonSizeBytes")]
        json_size_bytes: u64,
        #[serde(rename = "pngMaxBytes")]
        png_max_bytes: u64,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    QueryClaudeUsage {
        cwd: String,
    },
    RunDevServer {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
        #[serde(rename = "devServerId")]
        dev_server_id: String,
        command: String,
        cwd: String,
    },
    StopDevServer {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
        #[serde(rename = "expectedDevServerId")]
        expected_dev_server_id: String,
    },
    PresentFile {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
        path: String,
        title: String,
        #[serde(rename = "presentId")]
        present_id: String,
        #[serde(rename = "uploadUrl")]
        upload_url: String,
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
    PresentWireframe {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(rename = "expectedSpawnIncarnationId")]
        expected_spawn_incarnation_id: uuid::Uuid,
        path: String,
        #[serde(rename = "presentId")]
        present_id: String,
    },
    ExportAgentSession {
        #[serde(rename = "agentId")]
        agent_id: String,
        adapter: String,
        #[serde(rename = "sessionId")]
        session_id: Option<String>,
        #[serde(rename = "repoUrl")]
        repo_url: Option<String>,
        #[serde(rename = "verifiedOwner", default)]
        verified_owner: Option<VerifiedRepoOwner>,
        #[serde(rename = "worktreePath")]
        worktree_path: Option<String>,
        #[serde(rename = "exportId")]
        export_id: String,
        #[serde(rename = "eventsUrl")]
        events_url: String,
        #[serde(rename = "uploadUrl")]
        upload_url: String,
        manifest: String,
    },
    StartPreviewTunnel {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "tunnelId")]
        tunnel_id: String,
        token: String,
        /// Which local service to proxy to.
        service: crate::types::PreviewService,
    },
    StopPreviewTunnel {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "tunnelId")]
        tunnel_id: String,
        /// Which service this tunnel was serving.
        service: crate::types::PreviewService,
        #[serde(rename = "expectedExecutionGeneration", default)]
        expected_execution_generation: Option<u64>,
    },
    PurgeAgentSession {
        /// Historical Git URL or absent for scratch. Neither the URL nor a
        /// path hint authorizes purging without exact execution evidence.
        #[serde(rename = "repoUrl", default)]
        repo_url: Option<String>,
        #[serde(rename = "verifiedOwner", default)]
        verified_owner: Option<VerifiedRepoOwner>,
        #[serde(rename = "taskId")]
        task_id: String,
        #[serde(rename = "expectedExecutionGeneration")]
        expected_execution_generation: u64,
        #[serde(
            rename = "expectedSpawnIncarnationId",
            deserialize_with = "canonical_uuid"
        )]
        expected_spawn_incarnation_id: uuid::Uuid,
        #[serde(rename = "worktreePath")]
        worktree_path: Option<String>,
        #[serde(rename = "agentId")]
        agent_id: String,
    },
}

/// Wire representation of a fork-source specification on `SpawnAgent`.
/// `SpawnAgent.continueInput`: the spawn's first prompt and the transcript
/// event its `InputSent` confirms.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireContinueInput {
    text: String,
    triggering_event_id: String,
}

impl WireContinueInput {
    fn into_continue_input(self) -> Result<crate::types::ContinueInput, String> {
        if self.text.is_empty() || self.triggering_event_id.is_empty() {
            return Err("continueInput requires text and triggeringEventId".into());
        }
        Ok(crate::types::ContinueInput {
            text: self.text,
            triggering_event_id: self.triggering_event_id,
        })
    }
}

/// Both fields are required when the `forkFrom` object is present; serde
/// will reject the message if either is missing.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireForkSource {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "agentId")]
    pub agent_id: String,
    #[serde(rename = "attemptId")]
    pub attempt_id: String,
    #[serde(default)]
    pub capture_id: Option<uuid::Uuid>,
    #[serde(default)]
    pub reuse_capture: Option<bool>,
}

/// One UTF-8 file delivered with a spawn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireSpawnFile {
    pub path: String,
    pub content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireAgentFile {
    pub relative_path: String,
    pub content: String,
}

impl std::fmt::Debug for WireAgentFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WireAgentFile")
            .field("relative_path", &self.relative_path)
            .field("bytes", &self.content.len())
            .finish()
    }
}

/// A single file entry in an `AttachUploads` command.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireUploadEntry {
    pub upload_id: String,
    pub filename: String,
    /// Short-lived HTTP(S) URL minted by the control plane.
    pub url: String,
    pub size_bytes: u64,
}

/// Exact source materialized by `AttachTaskRef`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WireTaskRefSource {
    Artifact { r#ref: String, filename: String },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireSpawnConfig {
    pub model: String,
    /// Reasoning-effort level requested for this spawn, if any. Absent (or
    /// `null`) means no effort was selected — the adapter passes no effort
    /// flag/config and the underlying CLI's own default applies.
    #[serde(default)]
    pub effort: Option<String>,
    pub extra_args: Vec<String>,
    pub env: SecretMap,
    pub sealed_env: HashMap<String, WireSecret>,
    #[serde(default)]
    pub harness_settings: crate::types::HarnessSettings,
    pub inactivity_idle_secs: u64,
    pub auto_compact_tokens: u32,
    /// Native-command policy. An empty prefix array means no restrictions;
    /// non-empty values are strictly validated during serde.
    pub guardrail_policy: GuardrailPolicy,
}

/// Reject a peer using a different protocol version independently of its
/// command payload shape.
pub(crate) fn validate_protocol_version(version: u8) -> Result<(), String> {
    if version != PROTOCOL_VERSION {
        return Err(format!(
            "unsupported control plane protocol v{version} (runtime requires v{PROTOCOL_VERSION})"
        ));
    }
    Ok(())
}

/// Reject messages from any peer using a different protocol version, then
/// validate cross-field and canonical-identity invariants.
pub fn validate_protocol_compatibility(msg: &ControlPlaneMessage) -> Result<(), String> {
    validate_protocol_version(msg.v)?;
    match &msg.command {
        WireCommand::WriteAgentFiles {
            expected_execution_generation,
            ..
        } if *expected_execution_generation > MAX_JAVASCRIPT_SAFE_INTEGER => {
            return Err("expectedExecutionGeneration must be a safe integer".into());
        }
        WireCommand::SpawnAgent {
            mcp_config,
            execution_generation,
            ..
        } => {
            if *execution_generation > MAX_JAVASCRIPT_SAFE_INTEGER {
                return Err("SpawnAgent executionGeneration must be a safe integer".into());
            }
            if mcp_config.mcp_config_revision == 0
                || mcp_config.mcp_config_revision > MAX_JAVASCRIPT_SAFE_INTEGER
            {
                return Err("mcpConfigRevision must be a positive safe integer".into());
            }
        }
        WireCommand::UpdateMcpServers {
            execution_generation,
            mcp_config_revision,
            ..
        } if *execution_generation > MAX_JAVASCRIPT_SAFE_INTEGER
            || *mcp_config_revision == 0
            || *mcp_config_revision > MAX_JAVASCRIPT_SAFE_INTEGER =>
        {
            return Err("invalid MCP update identity or revision".into());
        }
        _ => {}
    }
    let (incarnation, incarnation_field) = match &msg.command {
        WireCommand::SpawnAgent {
            spawn_incarnation_id,
            config,
            ..
        } => {
            if spawn_incarnation_id.is_none() {
                return Err("SpawnAgent requires spawnIncarnationId".into());
            }
            if !(100_000..=1_000_000).contains(&config.auto_compact_tokens) {
                return Err("autoCompactTokens must be between 100000 and 1000000".into());
            }
            (spawn_incarnation_id.as_ref(), "spawnIncarnationId")
        }
        WireCommand::InterruptAgent {
            expected_spawn_incarnation_id,
            expected_turn_epoch,
            ..
        } => {
            if expected_spawn_incarnation_id.is_some() != expected_turn_epoch.is_some() {
                return Err("conditional InterruptAgent requires both expectedSpawnIncarnationId and expectedTurnEpoch".into());
            }
            (
                expected_spawn_incarnation_id.as_ref(),
                "expectedSpawnIncarnationId",
            )
        }
        _ => (None, "spawnIncarnationId"),
    };
    if let Some(id) = incarnation {
        let parsed = uuid::Uuid::parse_str(id)
            .map_err(|_| format!("{incarnation_field} must be a canonical UUID"))?;
        if parsed.to_string() != *id {
            return Err(format!("{incarnation_field} must be a canonical UUID"));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireMcpConfig {
    pub mcp_config_revision: u64,
    pub servers: HashMap<String, WireMcpServerEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum WireMcpServerEntry {
    Http(Box<WireMcpHttpServerEntry>),
    Stdio(WireMcpStdioServerEntry),
}
impl Default for WireMcpServerEntry {
    fn default() -> Self {
        Self::Http(Box::default())
    }
}
impl WireMcpServerEntry {
    pub fn http(&self) -> Option<&WireMcpHttpServerEntry> {
        match self {
            Self::Http(entry) => Some(entry),
            Self::Stdio(_) => None,
        }
    }
    pub fn is_stdio(&self) -> bool {
        matches!(self, Self::Stdio(_))
    }
}
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WireMcpStdioTransport {
    Stdio,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireMcpStdioServerEntry {
    pub transport: WireMcpStdioTransport,
    pub integration_id: String,
    pub command: crate::types::McpStdioCommand,
    pub package: String,
    pub args: Vec<String>,
    pub env: HashMap<String, WireSecret>,
}
impl WireMcpStdioServerEntry {
    fn validate(&self) -> Result<(), String> {
        crate::types::validate_stdio_config(
            &self.integration_id,
            &self.package,
            &self.args,
            self.env.keys().map(String::as_str),
        )
    }
}
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireMcpHttpServerEntry {
    #[serde(default)]
    pub integration_id: Option<String>,
    #[serde(default)]
    pub auth: Option<WireMcpAuth>,
    pub url: String,
    #[serde(default)]
    pub headers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireMcpAuth {
    pub bearer: Option<WireSecret>,
    #[serde(default)]
    pub headers: HashMap<String, WireSecret>,
    pub oauth_access: Option<WireSecret>,
    pub oauth_expires_at: Option<String>,
    pub credential_revision: Option<u64>,
}
impl WireMcpServerEntry {
    pub fn into_upstream(self) -> Result<crate::types::McpUpstreamServer, String> {
        match self {
            Self::Http(entry) => {
                let auth = entry.auth.unwrap_or_default();
                Ok(crate::types::McpUpstreamServer::Http(
                    crate::types::McpHttpUpstreamServer {
                        url: entry.url,
                        integration_id: entry
                            .integration_id
                            .ok_or("custom MCP server requires integrationId")?,
                        auth: crate::types::McpUpstreamAuth {
                            bearer: auth.bearer.map(WireSecret::into_opened).transpose()?,
                            headers: opened_map(auth.headers)?,
                            oauth_access: auth
                                .oauth_access
                                .map(WireSecret::into_opened)
                                .transpose()?,
                            oauth_expires_at: auth.oauth_expires_at,
                            credential_revision: auth.credential_revision,
                        },
                    },
                ))
            }
            Self::Stdio(entry) => {
                entry.validate()?;
                let env = opened_map(entry.env)?;
                for value in env.values() {
                    crate::types::validate_stdio_env_value(value.as_str())?;
                }
                Ok(crate::types::McpUpstreamServer::Stdio(
                    crate::types::McpStdioUpstreamServer {
                        integration_id: entry.integration_id,
                        command: entry.command,
                        package: entry.package,
                        args: entry.args,
                        env,
                    },
                ))
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireGitConfig {
    #[serde(default)]
    pub assigned_branch_only: bool,
    pub legacy_park: Option<crate::types::LegacyPark>,
    pub repo_url: String,
    pub verified_owner: VerifiedRepoOwner,
    pub git_token: Option<WireSecret>,
    #[serde(deserialize_with = "required_optional_auth_scheme")]
    pub auth_scheme: Option<crate::types::GitAuthScheme>,
    pub worktree: WireWorktreeKind,
    #[serde(default)]
    pub user_name: Option<String>,
    #[serde(default)]
    pub user_email: Option<String>,
}

/// One read-only checkout for a repo-less agent's scratch workspace.
/// `dirName` is the linked project's slug; it is validated as a single safe
/// path component on the ack path before it becomes a directory.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireLinkedRepo {
    pub dir_name: String,
    pub repo_url: String,
    pub verified_owner: VerifiedRepoOwner,
    pub git_token: Option<WireSecret>,
    #[serde(deserialize_with = "required_optional_auth_scheme")]
    pub auth_scheme: Option<crate::types::GitAuthScheme>,
    pub default_branch: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum WireWorktreeKind {
    Detached {
        #[serde(rename = "parentBranch")]
        parent_branch: String,
    },
    Branch {
        #[serde(rename = "parentBranch")]
        parent_branch: String,
        branch: String,
        #[serde(rename = "localStartPoint", default)]
        local_start_point: bool,
        #[serde(rename = "preserveExistingBranch", default)]
        preserve_existing_branch: bool,
        #[serde(rename = "expectedParentSha", default)]
        expected_parent_sha: Option<String>,
        #[serde(rename = "startPointSha", default)]
        start_point_sha: Option<String>,
        #[serde(rename = "expectedRemoteHeadSha", default)]
        expected_remote_head_sha: Option<String>,
        #[serde(rename = "adoptRemoteHead", default)]
        adopt_remote_head: bool,
        #[serde(rename = "adoptLocalExpectedSha", default)]
        adopt_local_expected_sha: Option<String>,
        #[serde(rename = "refuseEviction", default)]
        refuse_eviction: bool,
        #[serde(rename = "reviewHeadSha", default)]
        review_head_sha: Option<String>,
    },
}

// ---------------------------------------------------------------------------
// Wire signals (runtime → control plane)
// ---------------------------------------------------------------------------

/// What the agent is doing while working (wire representation).
/// Discriminated on `"type"` — mirrors internal `WorkingActivity`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "detail")]
pub enum WireWorkingActivity {
    #[serde(rename = "tool_call")]
    ToolCall(String),
    #[serde(rename = "subagent")]
    Subagent(String),
    #[serde(rename = "mcp_tool_call")]
    McpToolCall(String),
    #[serde(rename = "asking_user")]
    AskingUser(Vec<WireUserQuestion>),
    /// Agent is compacting its conversation history (unit variant — no detail).
    #[serde(rename = "compacting")]
    Compacting,
    /// Provider-side transient back-off; agent is NOT in a terminal error.
    #[serde(rename = "retrying")]
    Retrying {
        reason: String,
        attempt: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<u32>,
    },
    /// First line of the message the agent is writing — a status label, not
    /// chat content.
    #[serde(rename = "responding")]
    Responding(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireUserQuestion {
    pub title: String,
    pub options: Vec<WireQuestionOption>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireQuestionOption {
    pub number: u32,
    pub label: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_free_text: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub checked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WireQuestionAnswer {
    #[serde(rename = "selectOption")]
    SelectOption { option: u32 },
    #[serde(rename = "selectOptions")]
    SelectOptions { options: Vec<u32> },
    #[serde(rename = "freeText")]
    FreeText { text: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireFeedbackOption {
    pub key: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireFeedbackRequest {
    pub question: String,
    pub options: Vec<WireFeedbackOption>,
}

/// Discriminated state payload for `AgentStateChanged`.
/// Tagged on `"newState"` — each variant carries only its relevant fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "newState")]
pub enum WireAgentState {
    #[serde(rename = "starting")]
    Starting,
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "working")]
    Working {
        #[serde(skip_serializing_if = "Option::is_none")]
        activity: Option<WireWorkingActivity>,
    },
    #[serde(rename = "errored")]
    Errored {
        #[serde(rename = "errorType")]
        error_type: String,
        /// The provider's own discriminant, verbatim. Absent when the
        /// provider gave none (a Claude TUI banner keyword, a hard-coded
        /// transport failure).
        #[serde(rename = "providerCode", skip_serializing_if = "Option::is_none")]
        provider_code: Option<String>,
        /// Human-readable provider detail for the transcript.
        #[serde(rename = "errorMessage", skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
        /// ISO-8601 UTC timestamp when quota resets (only for `quota_exceeded`).
        #[serde(rename = "quotaResetTime", skip_serializing_if = "Option::is_none")]
        quota_reset_time: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireTokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireGitPushSshPermissionRequest {
    push_id: String,
    #[serde(deserialize_with = "canonical_uuid")]
    permission_id: uuid::Uuid,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WireSignal {
    ToolchainsInstallStarted(crate::types::ToolchainsInstallStarted),
    ToolchainsInstallFinished(crate::types::ToolchainsInstallFinished),
    RuntimeOperationFailed(crate::types::RuntimeOperationFailure),
    SpawnProgress {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: String,
        phase: crate::repo::SpawnProgressPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        percent: Option<u8>,
    },
    RepoFetchDue {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: String,
    },
    ExternalMcpCall {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: String,
        alias: String,
        #[serde(rename = "integrationId")]
        integration_id: String,
        #[serde(rename = "invocationId")]
        invocation_id: uuid::Uuid,
        method: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
        status: crate::types::McpCallStatus,
        #[serde(rename = "httpStatus")]
        http_status: u16,
        #[serde(rename = "latencyMs")]
        latency_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    McpStdioExited {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: String,
        alias: String,
        #[serde(rename = "integrationId")]
        integration_id: String,
        #[serde(rename = "launchId")]
        launch_id: uuid::Uuid,
        command: crate::types::McpStdioCommand,
        package: String,
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        signal: Option<i32>,
        error: Option<crate::types::McpStdioError>,
        #[serde(rename = "stderrTail")]
        stderr_tail: String,
    },
    McpCredentialsStale {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: u64,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: String,
        alias: String,
        #[serde(rename = "integrationId")]
        integration_id: String,
        #[serde(rename = "credentialRevision")]
        credential_revision: u64,
        reason: crate::types::McpCredentialsStaleReason,
    },

    AdapterCatalogUpdated {
        adapters: Vec<AdapterEntry>,
    },
    Handshake {
        store: crate::kbs::bootstrap::StoreReport,
        #[serde(rename = "connectionId")]
        connection_id: uuid::Uuid,
        #[serde(rename = "runtimeId")]
        runtime_id: String,
        admission: crate::kbs::client::HandshakeAdmission,
        version: String,
        #[serde(rename = "availableAdapters")]
        available_adapters: Vec<AdapterEntry>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        capabilities: Vec<String>,
        /// CPU cores and total RAM advertised as display-only host telemetry.
        /// Omitted when detection fails.
        #[serde(rename = "capacity", skip_serializing_if = "Option::is_none")]
        capacity: Option<Capacity>,
        /// One id per runtime process, identical on every reconnect of that
        /// process. The control plane lets a handshake carrying the active
        /// connection's `instanceId` take over immediately and refuses a
        /// different process while the active connection's lease is fresh.
        #[serde(
            rename = "instanceId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        instance_id: Option<uuid::Uuid>,
        /// Set when this process already began terminal shutdown before the
        /// session connected. The control plane then treats the session as
        /// draining from the handshake on, before its `ActiveAgents` snapshot
        /// could make it ready for new commands. Omitted when false.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        draining: bool,
    },
    /// Terminal shutdown began on a live session. Non-durable, like
    /// `ActiveAgents`: the control plane stops sending new commands to this
    /// session, which drops every command arriving after `begin_shutdown`.
    RuntimeDraining {},
    ActiveAgents {
        #[serde(rename = "connectionId")]
        connection_id: uuid::Uuid,
        #[serde(rename = "streamEpoch")]
        stream_epoch: uuid::Uuid,
        #[serde(rename = "stateSequenceHighWater")]
        state_sequence_high_water: u64,
        #[serde(rename = "snapshotDigest")]
        snapshot_digest: SnapshotDigest,
        agents: Vec<ActiveAgentSnapshot>,
    },
    AgentSpawned {
        #[serde(rename = "streamEpoch")]
        stream_epoch: uuid::Uuid,
        #[serde(rename = "stateSequence")]
        state_sequence: u64,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        pid: u32,
        #[serde(rename = "checkedOutHeadSha", skip_serializing_if = "Option::is_none")]
        checked_out_head_sha: Option<String>,
        #[serde(rename = "worktreePath", skip_serializing_if = "Option::is_none")]
        worktree_path: Option<String>,
    },
    SpawnFailed {
        #[serde(
            rename = "failedRepoUrl",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        failed_repo_url: Option<String>,
        #[serde(rename = "streamEpoch")]
        stream_epoch: uuid::Uuid,
        #[serde(rename = "stateSequence")]
        state_sequence: u64,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        error: String,
        #[serde(
            rename = "errorClass",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        error_class: Option<crate::types::ErrorClass>,
    },
    ForkContextCaptured {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "attemptId")]
        attempt_id: String,
    },
    ForkContextFailed {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "attemptId")]
        attempt_id: String,
        error: String,
    },
    AgentStateChanged {
        #[serde(rename = "streamEpoch")]
        stream_epoch: uuid::Uuid,
        #[serde(rename = "stateSequence")]
        state_sequence: u64,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        state: WireAgentState,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        /// The tagged delivery attempt whose prompt this transition proves
        /// began. Present only on the one `Working` transition a tailer/
        /// protocol `Start` proof forced onto the wire for a tagged
        /// `SendInput` — absent on every ordinary transition.
        #[serde(rename = "startedDeliveryId", skip_serializing_if = "Option::is_none")]
        started_delivery_id: Option<String>,
        /// Deploy the accepting control plane and migration everywhere first.
        /// Before downgrading either side, quiesce producers and drain enriched
        /// entries with both sides still able to interpret these fields.
        #[serde(
            default,
            rename = "rssBytes",
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional_resource_field"
        )]
        rss_bytes: Option<u64>,
        #[serde(
            default,
            rename = "cpuPercent",
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional_resource_field"
        )]
        cpu_percent: Option<f64>,
        /// Apply only the resource sample, not the accompanying state.
        #[serde(
            default,
            rename = "resourceRefresh",
            skip_serializing_if = "Option::is_none",
            deserialize_with = "optional_resource_field"
        )]
        resource_refresh: Option<bool>,
    },
    InputSent {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        text: String,
        timestamp: String,
        #[serde(rename = "triggeringEventId", skip_serializing_if = "Option::is_none")]
        triggering_event_id: Option<String>,
    },
    /// Advisory: tagged deliveries reaped as dropped (queued but never
    /// claimed by a `Start` before debounced `Idle`). Low-latency nudge
    /// only — `ActiveAgentSnapshot.deliveryDispositions` carries the same
    /// fact durably, so a control plane that misses this still reconciles
    /// correctly on reconnect. Never redelivered or acked.
    InputDeliveryDropped {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "deliveryAttemptIds")]
        delivery_attempt_ids: Vec<String>,
    },
    AgentExited {
        #[serde(rename = "streamEpoch")]
        stream_epoch: uuid::Uuid,
        #[serde(rename = "stateSequence")]
        state_sequence: u64,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "exitCode")]
        exit_code: Option<i32>,
        signal: Option<String>,
        #[serde(rename = "exitReason")]
        exit_reason: String,
    },
    AgentInactivityObserved {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "lastActivity")]
        last_activity: String,
        /// Published state as a snapshot reports it (`starting`, `idle`,
        /// `working`, `errored`). Optional: control planes deploy first.
        #[serde(rename = "agentState", skip_serializing_if = "Option::is_none")]
        agent_state: Option<String>,
    },
    ContextLength {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        #[serde(rename = "tokensUsed")]
        tokens_used: u64,
        #[serde(rename = "tokensMax")]
        tokens_max: u64,
        /// Compactions the adapter has counted in the session it is tailing.
        /// Absolute gauge, not a delta, so a redelivered or replayed frame
        /// lands on the same number.
        #[serde(skip_serializing_if = "Option::is_none")]
        compactions: Option<u32>,
    },
    AgentMessage {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        #[serde(rename = "responseId")]
        response_id: u64,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<WireTokenUsage>,
    },
    SubagentMessage {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        #[serde(rename = "subagentId")]
        subagent_id: String,
        #[serde(rename = "agentType")]
        agent_type: String,
        description: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<WireTokenUsage>,
        #[serde(skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        response: Option<String>,
        #[serde(rename = "tokenUsage", skip_serializing_if = "Option::is_none")]
        token_usage: Option<WireTokenUsage>,
    },
    AgentResponseDelta {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        #[serde(rename = "responseId")]
        response_id: u64,
        delta: String,
    },
    /// Full uncommitted-changes snapshot. `changed_files` contains tracked
    /// changes relative to `HEAD` plus untracked files. Committed changes are
    /// carried separately by `CommitDetected`, so a clean commit clears this
    /// snapshot.
    WorktreeChanged {
        #[serde(rename = "streamEpoch", skip_serializing_if = "Option::is_none")]
        stream_epoch: Option<uuid::Uuid>,
        #[serde(rename = "stateSequence", skip_serializing_if = "Option::is_none")]
        state_sequence: Option<u64>,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "observedAt", skip_serializing_if = "Option::is_none")]
        observed_at: Option<String>,
        dirty: bool,
        #[serde(rename = "changedFiles")]
        changed_files: Vec<WireChangedFile>,
        /// This is a full uncommitted-only snapshot, never a combined diff.
        #[serde(rename = "uncommittedOnly", deserialize_with = "require_true")]
        uncommitted_only: bool,
        #[serde(rename = "summaryOnly", skip_serializing_if = "is_false", default)]
        summary_only: bool,
        /// Where the branch this agent was ASSIGNED points, independent of what
        /// is checked out. The control plane invalidates a submitted Result off
        /// this ref. Omitted (not null) for a detached-HEAD worktree or when
        /// git could not answer.
        #[serde(rename = "assignedBranch", skip_serializing_if = "Option::is_none")]
        assigned_branch: Option<String>,
        #[serde(rename = "assignedBranchHead", skip_serializing_if = "Option::is_none")]
        assigned_branch_head: Option<String>,
    },
    CommitDetected {
        #[serde(rename = "streamEpoch", skip_serializing_if = "Option::is_none")]
        stream_epoch: Option<uuid::Uuid>,
        #[serde(rename = "stateSequence", skip_serializing_if = "Option::is_none")]
        state_sequence: Option<u64>,
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "observedAt", skip_serializing_if = "Option::is_none")]
        observed_at: Option<String>,
        sha: String,
        branch: String,
        message: String,
        #[serde(rename = "changedFiles")]
        changed_files: Vec<crate::worktree::monitor::CommitChangedFile>,
        /// The commit's patch-id. A rebase preserves it, so the control plane
        /// uses it to recognise a replayed commit as one it already holds.
        /// Omitted for a commit with no patch.
        #[serde(rename = "patchId", skip_serializing_if = "Option::is_none", default)]
        patch_id: Option<String>,
    },
    /// Divergence of a branch worktree from its parent/default branch.
    /// Only emitted for coordinator/worker (branch) worktrees.
    BranchStatus {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        branch: String,
        #[serde(rename = "baseBranch")]
        base_branch: String,
        ahead: u32,
        behind: u32,
    },
    AuthRequired {
        #[serde(rename = "adapterType")]
        adapter_type: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        url: Option<String>,
        #[serde(rename = "needsCode")]
        needs_code: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
    AuthComplete {
        #[serde(rename = "adapterType")]
        adapter_type: String,
    },
    AuthFailed {
        #[serde(rename = "adapterType")]
        adapter_type: String,
        error: String,
    },
    GitPushSshPermissionRequested(WireGitPushSshPermissionRequest),
    GitPushCredentialRenewalRequested {
        #[serde(rename = "pushId")]
        push_id: String,
        #[serde(rename = "renewalId")]
        renewal_id: uuid::Uuid,
    },
    PrePushHookStarted {
        #[serde(rename = "pushId")]
        push_id: String,
        branch: String,
        #[serde(rename = "timeoutSecs")]
        timeout_secs: u32,
    },
    GitPushFinished {
        #[serde(rename = "pushId")]
        push_id: String,
        branch: String,
        #[serde(rename = "headSha", skip_serializing_if = "Option::is_none")]
        head_sha: Option<String>,
        #[serde(
            rename = "attemptedHeadSha",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        attempted_head_sha: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(
            rename = "errorClass",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        error_class: Option<crate::types::ErrorClass>,
        #[serde(rename = "mergeConflict", default, skip_serializing_if = "is_false")]
        merge_conflict: bool,
    },
    SessionStarted {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "sessionId")]
        session_id: String,
        resumable: bool,
        #[serde(rename = "replacesSessionId", skip_serializing_if = "Option::is_none")]
        replaces_session_id: Option<String>,
    },
    SessionResumable {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    PtyOutput {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        data: String,
    },
    FeedbackRequested {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "turnEpoch", skip_serializing_if = "Option::is_none")]
        turn_epoch: Option<u64>,
        request: WireFeedbackRequest,
    },
    TokenUsage {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        usage: WireTokenUsage,
    },
    ClaudeUsageReport {
        #[serde(rename = "fiveHour", skip_serializing_if = "Option::is_none")]
        five_hour: Option<WireUsageWindow>,
        #[serde(rename = "sevenDay", skip_serializing_if = "Option::is_none")]
        seven_day: Option<WireUsageWindow>,
        #[serde(rename = "sevenDaySonnet", skip_serializing_if = "Option::is_none")]
        seven_day_sonnet: Option<WireUsageWindow>,
        #[serde(rename = "capturedAt")]
        captured_at: String,
    },
    CodexUsageReport {
        #[serde(skip_serializing_if = "Option::is_none")]
        primary: Option<WireUsageWindow>,
        #[serde(skip_serializing_if = "Option::is_none")]
        secondary: Option<WireUsageWindow>,
        #[serde(rename = "capturedAt")]
        captured_at: String,
    },
    DevServerStarted {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "devServerId")]
        dev_server_id: String,
        url: String,
    },
    DevServerStopped {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "devServerId")]
        dev_server_id: String,
    },
    DevServerFailed {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "devServerId")]
        dev_server_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phase: Option<crate::types::DevServerFailurePhase>,
        error: String,
    },
    AgentArtifact {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        filename: String,
        title: String,
        /// Standard base64-encoded binary contents.
        contents: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
        #[serde(rename = "presentId")]
        present_id: String,
    },
    AgentArtifactFailed {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(rename = "executionGeneration")]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "presentId")]
        present_id: String,
        error: String,
    },
    WireframePresented {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        #[serde(rename = "presentId")]
        present_id: String,
        contents: String,
    },
    PlaywrightSessionsChanged {
        #[serde(rename = "agentId")]
        agent_id: String,
        #[serde(
            rename = "executionGeneration",
            skip_serializing_if = "Option::is_none"
        )]
        execution_generation: Option<u64>,
        #[serde(rename = "spawnIncarnationId", skip_serializing_if = "Option::is_none")]
        spawn_incarnation_id: Option<String>,
        sessions: Vec<WirePlaywrightSession>,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WirePlaywrightSession {
    pub name: String,
    pub browser: String,
    #[serde(rename = "startedAt")]
    pub started_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WireUsageWindow {
    pub utilization_pct: u8,
    /// ISO 8601 UTC, or `null` if the reset string couldn't be parsed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_duration_mins: Option<u64>,
}

impl WireSignal {
    /// Wrap this signal in a protocol envelope ready for serialization.
    pub fn into_envelope(self, signal_id: uuid::Uuid) -> SignalEnvelope {
        SignalEnvelope {
            emitted_at: None,
            ordinal: None,
            v: PROTOCOL_VERSION,
            kind: "signal".to_string(),
            signal_id,
            signal: self,
        }
    }

    pub(crate) fn state_sequence(&self) -> Option<u64> {
        match self {
            Self::AgentSpawned { state_sequence, .. }
            | Self::SpawnFailed { state_sequence, .. }
            | Self::AgentStateChanged { state_sequence, .. }
            | Self::AgentExited { state_sequence, .. } => Some(*state_sequence),
            Self::WorktreeChanged { state_sequence, .. }
            | Self::CommitDetected { state_sequence, .. } => *state_sequence,
            _ => None,
        }
    }

    pub(crate) fn stream_epoch(&self) -> Option<uuid::Uuid> {
        match self {
            Self::AgentSpawned { stream_epoch, .. }
            | Self::SpawnFailed { stream_epoch, .. }
            | Self::AgentStateChanged { stream_epoch, .. }
            | Self::AgentExited { stream_epoch, .. } => Some(*stream_epoch),
            Self::WorktreeChanged { stream_epoch, .. }
            | Self::CommitDetected { stream_epoch, .. } => *stream_epoch,
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Supporting types
// ---------------------------------------------------------------------------

/// CPU cores and total RAM advertised on `Handshake` as display-only host telemetry.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capacity {
    pub cpu_cores: u32,
    pub total_ram_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterEntry {
    pub id: String,
    pub name: String,
    /// Models exposed by this adapter with optional capability metadata
    /// (context window, output limit). Strict shape — see
    /// `types::ModelEntry`.
    pub models: Vec<crate::types::ModelEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAgentSnapshot {
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spawn_incarnation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_epoch: Option<u64>,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    /// Tagged delivery attempt ids still queued, waiting for their prompt's
    /// `Start` proof. Empty and omitted for an agent with nothing in flight.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_delivery_ids: Vec<String>,
    /// Bounded recent history of resolved tagged deliveries, for reconnect
    /// reconciliation — see `AgentRecord::delivery_dispositions`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delivery_dispositions: Vec<DeliveryDispositionWire>,
    /// The error an `errored` agent last published, so reconnect
    /// reconciliation sees a kind that changed while the socket was down.
    /// Same tokens and caps as `WireAgentState::Errored`; all four are
    /// omitted for any other state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_reset_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

/// Wire shape of `crate::types::DeliveryDispositionEntry`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryDispositionWire {
    pub id: String,
    pub disposition: DeliveryDispositionWireKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryDispositionWireKind {
    Started,
    Dropped,
}

impl DeliveryDispositionWireKind {
    /// The literal wire value (lowercase, matching `#[serde(rename_all =
    /// "camelCase")]`'s single-word mapping) — used both for JSON and for
    /// the snapshot digest, which hashes this exact string, not the Rust
    /// enum discriminant name.
    pub fn as_wire_str(&self) -> &'static str {
        match self {
            DeliveryDispositionWireKind::Started => "started",
            DeliveryDispositionWireKind::Dropped => "dropped",
        }
    }
}

impl From<&crate::types::DeliveryDispositionEntry> for DeliveryDispositionWire {
    fn from(entry: &crate::types::DeliveryDispositionEntry) -> Self {
        DeliveryDispositionWire {
            id: entry.id.clone(),
            disposition: match entry.disposition {
                crate::types::DeliveryDisposition::Started => DeliveryDispositionWireKind::Started,
                crate::types::DeliveryDisposition::Dropped => DeliveryDispositionWireKind::Dropped,
            },
        }
    }
}

/// A lowercase SHA-256 digest encoded as exactly 64 hexadecimal characters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct SnapshotDigest(String);

impl SnapshotDigest {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for SnapshotDigest {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        if value.len() != 64
            || !value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(serde::de::Error::custom(
                "snapshot digest must be exactly 64 lowercase hexadecimal characters",
            ));
        }
        Ok(Self(value))
    }
}

fn push_snapshot_field(encoded: &mut String, value: Option<&str>) {
    match value {
        None => encoded.push('-'),
        Some(value) => {
            encoded.push('+');
            encoded.push_str(&value.len().to_string());
            encoded.push(':');
            encoded.push_str(value);
        }
    }
}

/// Lowercase, zero-padded hex of `bytes`. Digest outputs (sha2 0.11 `Array`)
/// have no `LowerHex`, so every SHA-256 hex string in the runtime goes through here.
pub fn lowercase_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        encoded.push(HEX[(byte >> 4) as usize] as char);
        encoded.push(HEX[(byte & 0x0f) as usize] as char);
    }
    encoded
}

fn active_agents_snapshot_encoding(
    agents: &[ActiveAgentSnapshot],
    stream_epoch: uuid::Uuid,
    state_sequence_high_water: u64,
) -> String {
    let mut sorted: Vec<_> = agents.iter().collect();
    sorted.sort_by(|a, b| a.agent_id.as_bytes().cmp(b.agent_id.as_bytes()));

    let mut encoded = String::new();
    push_snapshot_field(&mut encoded, Some(&stream_epoch.to_string()));
    push_snapshot_field(&mut encoded, Some(&state_sequence_high_water.to_string()));
    for agent in sorted {
        push_snapshot_field(&mut encoded, Some(&agent.agent_id));
        let execution_generation = agent.execution_generation.unwrap_or(0).to_string();
        push_snapshot_field(&mut encoded, Some(&execution_generation));
        push_snapshot_field(&mut encoded, agent.spawn_incarnation_id.as_deref());
        let turn_epoch = agent.turn_epoch.map(|value| value.to_string());
        push_snapshot_field(&mut encoded, turn_epoch.as_deref());
        push_snapshot_field(&mut encoded, Some(&agent.state));
        let pid = agent.pid.map(|value| value.to_string());
        push_snapshot_field(&mut encoded, pid.as_deref());
        push_snapshot_field(&mut encoded, agent.worktree_path.as_deref());
        // Both arrays are encoded as received/stored — FIFO and ring order
        // are meaningful, unlike the `agents` sort above (which exists only
        // to make HashMap iteration order deterministic). A count field
        // precedes each: every other field here is a single fixed value, so
        // without a count there is no way to know where a variable-length
        // array ends and the next field/agent begins.
        push_snapshot_field(
            &mut encoded,
            Some(&agent.pending_delivery_ids.len().to_string()),
        );
        for id in &agent.pending_delivery_ids {
            push_snapshot_field(&mut encoded, Some(id));
        }
        push_snapshot_field(
            &mut encoded,
            Some(&agent.delivery_dispositions.len().to_string()),
        );
        for entry in &agent.delivery_dispositions {
            push_snapshot_field(&mut encoded, Some(&entry.id));
            push_snapshot_field(&mut encoded, Some(entry.disposition.as_wire_str()));
        }
        // Only an errored entry carries error fields, and its `state` above
        // already says so; any other state encodes exactly as before them.
        if agent.state == "errored" {
            push_snapshot_field(&mut encoded, agent.error_type.as_deref());
            push_snapshot_field(&mut encoded, agent.quota_reset_time.as_deref());
            push_snapshot_field(&mut encoded, agent.provider_code.as_deref());
            push_snapshot_field(&mut encoded, agent.error_message.as_deref());
        }
    }

    encoded
}

/// Compute the canonical digest for an `ActiveAgents` snapshot.
///
/// Stream epoch/high-water are encoded first, followed by every field in
/// `ActiveAgentSnapshot` declaration order: `agentId`, `executionGeneration`,
/// `spawnIncarnationId`, `turnEpoch`, `state`, `pid`, `worktreePath`,
/// `pendingDeliveryIds`, `deliveryDispositions`, then for an `errored` entry
/// only `errorType`, `quotaResetTime`, `providerCode`, `errorMessage`. The two
/// arrays are each a
/// count field followed by their elements in stored order (FIFO / ring —
/// never re-sorted); `deliveryDispositions` entries encode as `id` then the
/// literal lowercase wire disposition string (`"started"` / `"dropped"`).
pub fn active_agents_snapshot_digest(
    agents: &[ActiveAgentSnapshot],
    stream_epoch: uuid::Uuid,
    state_sequence_high_water: u64,
) -> SnapshotDigest {
    let encoded = active_agents_snapshot_encoding(agents, stream_epoch, state_sequence_high_water);
    SnapshotDigest(lowercase_hex(&Sha256::digest(encoded.as_bytes())))
}

// ---------------------------------------------------------------------------
// Conversion: internal Signal → WireSignal
// ---------------------------------------------------------------------------

/// Convert a `SystemTime` to an ISO-8601 string.
pub fn system_time_to_iso8601(t: SystemTime) -> String {
    let dt: chrono::DateTime<chrono::Utc> = t.into();
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Convert internal `AgentState` to the wire discriminated union.
pub fn agent_state_to_wire(state: &AgentState) -> WireAgentState {
    match state {
        AgentState::Starting => WireAgentState::Starting,
        AgentState::Working(activity) => {
            let wa = activity.as_ref().map(|a| match a {
                WorkingActivity::ToolCall(name) => WireWorkingActivity::ToolCall(name.clone()),
                WorkingActivity::Subagent(desc) => WireWorkingActivity::Subagent(desc.clone()),
                WorkingActivity::McpToolCall(m) => WireWorkingActivity::McpToolCall(m.clone()),
                WorkingActivity::AskingUser(qs) => WireWorkingActivity::AskingUser(
                    qs.iter()
                        .map(|q| WireUserQuestion {
                            title: q.title.clone(),
                            multi_select: q.multi_select,
                            options: q
                                .options
                                .iter()
                                .map(|o| WireQuestionOption {
                                    number: o.number,
                                    label: o.label.clone(),
                                    is_free_text: o.is_free_text,
                                    checked: o.checked,
                                })
                                .collect(),
                        })
                        .collect(),
                ),
                WorkingActivity::Compacting => WireWorkingActivity::Compacting,
                WorkingActivity::Retrying {
                    reason,
                    attempt,
                    max,
                } => WireWorkingActivity::Retrying {
                    reason: reason.clone(),
                    attempt: *attempt,
                    max: *max,
                },
                WorkingActivity::Responding(line) => WireWorkingActivity::Responding(line.clone()),
            });
            WireAgentState::Working { activity: wa }
        }
        AgentState::Idle => WireAgentState::Idle,
        AgentState::Errored(error) => {
            // `errorType` is a closed token set — an exhaustive match over the
            // kind, so no provider string can ever reach it. Provider detail
            // rides in `providerCode` and `errorMessage` instead, each capped
            // here as well as at the classifier so nothing can bypass the cap
            // by constructing an `AgentError` directly.
            let (error_type, quota_reset_time) = match &error.kind {
                AgentErrorKind::Overloaded => ("overloaded", None),
                AgentErrorKind::RateLimited => ("rate_limited", None),
                AgentErrorKind::QuotaExceeded(reset) => (
                    "quota_exceeded",
                    reset.map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
                ),
                AgentErrorKind::AuthFailure => ("auth_failure", None),
                AgentErrorKind::Network => ("network", None),
                AgentErrorKind::ContextExhausted => ("context_exhausted", None),
                AgentErrorKind::InsufficientCredits => ("insufficient_credits", None),
                AgentErrorKind::PolicyRefusal => ("policy_refusal", None),
                AgentErrorKind::PermissionPrompt => ("permission_prompt", None),
                AgentErrorKind::Unknown => ("unknown", None),
            };
            WireAgentState::Errored {
                error_type: error_type.to_string(),
                quota_reset_time,
                provider_code: error
                    .provider_code
                    .as_deref()
                    .map(|c| truncate_scalars(c, PROVIDER_CODE_MAX_CHARS)),
                error_message: error
                    .message
                    .as_deref()
                    .map(|m| truncate_scalars(m, ERROR_MESSAGE_MAX_CHARS)),
            }
        }
    }
}

/// The complete set of `errorType` tokens the runtime can emit. The control
/// plane's vocabulary must match this exactly.
pub const ERROR_TYPE_TOKENS: &[&str] = &[
    "overloaded",
    "rate_limited",
    "quota_exceeded",
    "auth_failure",
    "network",
    "context_exhausted",
    "insufficient_credits",
    "policy_refusal",
    "permission_prompt",
    "unknown",
];

/// Extract a plain state string from `WireAgentState` (for snapshots).
pub fn wire_agent_state_str(state: &WireAgentState) -> &'static str {
    match state {
        WireAgentState::Starting => "starting",
        WireAgentState::Idle => "idle",
        WireAgentState::Working { .. } => "working",
        WireAgentState::Errored { .. } => "errored",
    }
}

/// Convert an `AgentRecord` to an `ActiveAgentSnapshot`.
///
/// `worktree_path` must be the agent's actual working-tree **path**: the
/// control plane writes it straight into `agents.worktreePath` on reconnect
/// reconciliation, and that column is what a later `RemoveWorktree` teardown is
/// issued against. It used to be filled from `worktree_name`, which meant a
/// reconnect replaced the path with a branch name (teardown then silently
/// no-ops on a path that doesn't exist) or blanked it for detached/repo-less
/// agents (teardown never fires at all).
pub fn agent_record_to_snapshot(rec: &AgentRecord) -> ActiveAgentSnapshot {
    let ws = agent_state_to_wire(&rec.state);
    let state = wire_agent_state_str(&ws).to_string();
    let (error_type, quota_reset_time, provider_code, error_message) = match ws {
        WireAgentState::Errored {
            error_type,
            quota_reset_time,
            provider_code,
            error_message,
        } => (
            Some(error_type),
            quota_reset_time,
            provider_code,
            error_message,
        ),
        _ => (None, None, None, None),
    };
    ActiveAgentSnapshot {
        agent_id: rec.id.0.clone(),
        execution_generation: Some(rec.execution_generation.unwrap_or(0)),
        spawn_incarnation_id: rec.spawn_incarnation_id.map(|id| id.to_string()),
        turn_epoch: rec.turn_epoch,
        state,
        pid: rec.pid,
        worktree_path: rec.worktree_path.as_ref().map(|p| p.display().to_string()),
        pending_delivery_ids: rec.pending_delivery_ids.clone(),
        delivery_dispositions: rec.delivery_dispositions.iter().map(Into::into).collect(),
        error_type,
        quota_reset_time,
        provider_code,
        error_message,
    }
}

/// Convert an internal `Signal` to a `WireSignal`.
pub fn signal_to_wire(signal: &Signal, state_order: Option<StateStreamOrder>) -> WireSignal {
    match signal {
        Signal::ToolchainsInstallStarted(started) => {
            WireSignal::ToolchainsInstallStarted(started.clone())
        }
        Signal::ToolchainsInstallFinished(finished) => {
            WireSignal::ToolchainsInstallFinished(finished.clone())
        }
        Signal::RuntimeOperationFailed(failure) => {
            WireSignal::RuntimeOperationFailed(failure.clone())
        }
        Signal::SpawnProgress {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            phase,
            percent,
        } => WireSignal::SpawnProgress {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.to_string(),
            phase: *phase,
            percent: *percent,
        },
        Signal::RepoFetchDue {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
        } => WireSignal::RepoFetchDue {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.to_string(),
        },
        Signal::ExternalMcpCall {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            alias,
            integration_id,
            invocation_id,
            method,
            tool,
            status,
            http_status,
            latency_ms,
            error,
        } => WireSignal::ExternalMcpCall {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.to_string(),
            alias: alias.clone(),
            integration_id: integration_id.clone(),
            invocation_id: *invocation_id,
            method: method.clone(),
            tool: tool.clone(),
            status: *status,
            http_status: *http_status,
            latency_ms: *latency_ms,
            error: error.clone(),
        },
        Signal::McpStdioExited {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            alias,
            integration_id,
            launch_id,
            command,
            package,
            exit_code,
            signal,
            error,
            stderr_tail,
        } => WireSignal::McpStdioExited {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.to_string(),
            alias: alias.clone(),
            integration_id: integration_id.clone(),
            launch_id: *launch_id,
            command: *command,
            package: package.clone(),
            exit_code: *exit_code,
            signal: *signal,
            error: *error,
            stderr_tail: stderr_tail.clone(),
        },
        Signal::McpCredentialsStale {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            alias,
            integration_id,
            credential_revision,
            reason,
        } => WireSignal::McpCredentialsStale {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.to_string(),
            alias: alias.clone(),
            integration_id: integration_id.clone(),
            credential_revision: *credential_revision,
            reason: *reason,
        },
        Signal::AgentSpawned {
            checked_out_head_sha,
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            pid,
            worktree_path,
            ..
        } => {
            let order = state_order.expect("AgentSpawned requires state stream order");
            WireSignal::AgentSpawned {
                checked_out_head_sha: checked_out_head_sha.clone(),
                stream_epoch: order.stream_epoch,
                state_sequence: order.state_sequence,
                agent_id: agent_id.0.clone(),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
                turn_epoch: *turn_epoch,
                pid: *pid,
                worktree_path: worktree_path.as_ref().map(|p| p.display().to_string()),
            }
        }
        Signal::SpawnFailed {
            failed_repo_url,
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            error,
            error_class,
        } => {
            let order = state_order.expect("SpawnFailed requires state stream order");
            WireSignal::SpawnFailed {
                failed_repo_url: failed_repo_url.clone(),
                stream_epoch: order.stream_epoch,
                state_sequence: order.state_sequence,
                agent_id: agent_id.0.clone(),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
                error: error.clone(),
                error_class: *error_class,
            }
        }
        Signal::ForkContextCaptured {
            agent_id,
            attempt_id,
        } => WireSignal::ForkContextCaptured {
            agent_id: agent_id.0.clone(),
            attempt_id: attempt_id.clone(),
        },
        Signal::ForkContextFailed {
            agent_id,
            attempt_id,
            error,
        } => WireSignal::ForkContextFailed {
            agent_id: agent_id.0.clone(),
            attempt_id: attempt_id.clone(),
            error: error.clone(),
        },
        Signal::AgentStateChanged {
            agent_id,
            execution_generation,
            new_state,
            spawn_incarnation_id,
            turn_epoch,
            started_delivery_id,
            rss_bytes,
            cpu_percent,
            resource_refresh,
        } => {
            let order = state_order.expect("AgentStateChanged requires state stream order");
            WireSignal::AgentStateChanged {
                stream_epoch: order.stream_epoch,
                state_sequence: order.state_sequence,
                agent_id: agent_id.0.clone(),
                execution_generation: *execution_generation,
                state: agent_state_to_wire(new_state),
                spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
                turn_epoch: *turn_epoch,
                started_delivery_id: started_delivery_id.clone(),
                rss_bytes: *rss_bytes,
                cpu_percent: *cpu_percent,
                resource_refresh: *resource_refresh,
            }
        }
        Signal::InputDeliveryDropped {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            delivery_attempt_ids,
        } => WireSignal::InputDeliveryDropped {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            delivery_attempt_ids: delivery_attempt_ids.clone(),
        },
        Signal::InputSent {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            text,
            timestamp,
            triggering_event_id,
        } => WireSignal::InputSent {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            turn_epoch: *turn_epoch,
            text: text.clone(),
            timestamp: system_time_to_iso8601(*timestamp),
            triggering_event_id: triggering_event_id.clone(),
        },
        Signal::AgentExited {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            exit_code,
            signal,
            exit_reason,
        } => {
            let order = state_order.expect("AgentExited requires state stream order");
            WireSignal::AgentExited {
                stream_epoch: order.stream_epoch,
                state_sequence: order.state_sequence,
                agent_id: agent_id.0.clone(),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
                exit_code: *exit_code,
                signal: signal.clone(),
                exit_reason: match exit_reason {
                    ExitReason::Clean => "clean".to_string(),
                    ExitReason::Stopped => "stopped".to_string(),
                    ExitReason::Error => "error".to_string(),
                },
            }
        }
        Signal::AgentInactivityObserved {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            last_activity,
            agent_state,
        } => WireSignal::AgentInactivityObserved {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            last_activity: system_time_to_iso8601(*last_activity),
            agent_state: Some(wire_agent_state_str(&agent_state_to_wire(agent_state)).to_string()),
        },
        Signal::ContextLength {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            tokens_used,
            tokens_max,
            compactions,
        } => WireSignal::ContextLength {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            turn_epoch: *turn_epoch,
            tokens_used: *tokens_used,
            tokens_max: *tokens_max,
            compactions: *compactions,
        },
        Signal::AgentMessage {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            response_id,
            text,
            usage,
        } => WireSignal::AgentMessage {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            turn_epoch: *turn_epoch,
            response_id: *response_id,
            text: text.clone(),
            usage: usage.as_ref().map(|u| WireTokenUsage {
                input_tokens: u.input_tokens,
                output_tokens: u.output_tokens,
                cache_read_input_tokens: u.cache_read_input_tokens,
                cache_creation_input_tokens: u.cache_creation_input_tokens,
            }),
        },
        Signal::SubagentMessage {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            subagent_id,
            agent_type,
            description,
            usage,
            prompt,
            response,
            token_usage,
        } => WireSignal::SubagentMessage {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            turn_epoch: *turn_epoch,
            subagent_id: subagent_id.clone(),
            agent_type: agent_type.clone(),
            description: description.clone(),
            usage: usage.as_ref().map(|u| WireTokenUsage {
                input_tokens: u.input_tokens,
                output_tokens: u.output_tokens,
                cache_read_input_tokens: u.cache_read_input_tokens,
                cache_creation_input_tokens: u.cache_creation_input_tokens,
            }),
            prompt: prompt.clone(),
            response: response.clone(),
            token_usage: token_usage.as_ref().map(|u| WireTokenUsage {
                input_tokens: u.input_tokens,
                output_tokens: u.output_tokens,
                cache_read_input_tokens: u.cache_read_input_tokens,
                cache_creation_input_tokens: u.cache_creation_input_tokens,
            }),
        },
        Signal::AgentResponseDelta {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            response_id,
            delta,
        } => WireSignal::AgentResponseDelta {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            turn_epoch: *turn_epoch,
            response_id: *response_id,
            delta: delta.clone(),
        },
        Signal::WorktreeChanged {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            observed_at,
            dirty,
            changed_files,
            summary_only,
            assigned_branch,
            assigned_branch_head,
        } => {
            let order = state_order.expect("WorktreeChanged requires state stream order");
            WireSignal::WorktreeChanged {
                assigned_branch: assigned_branch.clone(),
                assigned_branch_head: assigned_branch_head.clone(),
                stream_epoch: Some(order.stream_epoch),
                state_sequence: Some(order.state_sequence),
                agent_id: agent_id.0.clone(),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
                observed_at: Some(system_time_to_iso8601(*observed_at)),
                dirty: *dirty,
                changed_files: changed_files
                    .iter()
                    .map(changed_file_to_wire_slim)
                    .collect(),
                uncommitted_only: true,
                summary_only: *summary_only,
            }
        }
        Signal::CommitDetected {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            observed_at,
            sha,
            branch,
            message,
            changed_files,
            patch_id,
        } => {
            let order = state_order.expect("CommitDetected requires state stream order");
            WireSignal::CommitDetected {
                stream_epoch: Some(order.stream_epoch),
                state_sequence: Some(order.state_sequence),
                agent_id: agent_id.0.clone(),
                execution_generation: *execution_generation,
                spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
                observed_at: Some(system_time_to_iso8601(*observed_at)),
                sha: sha.clone(),
                branch: branch.clone(),
                message: message.clone(),
                changed_files: changed_files.clone(),
                patch_id: patch_id.clone(),
            }
        }
        Signal::BranchStatus {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            branch,
            base_branch,
            ahead,
            behind,
        } => WireSignal::BranchStatus {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            branch: branch.clone(),
            base_branch: base_branch.clone(),
            ahead: *ahead,
            behind: *behind,
        },
        Signal::AuthRequired {
            adapter_type,
            url,
            needs_code,
            code,
        } => WireSignal::AuthRequired {
            adapter_type: adapter_type.clone(),
            url: url.clone(),
            needs_code: *needs_code,
            code: code.clone(),
        },
        Signal::AdapterCatalogUpdated { adapters } => WireSignal::AdapterCatalogUpdated {
            adapters: adapters.clone(),
        },
        Signal::AuthComplete { adapter_type } => WireSignal::AuthComplete {
            adapter_type: adapter_type.clone(),
        },
        Signal::AuthFailed {
            adapter_type,
            error,
        } => WireSignal::AuthFailed {
            adapter_type: adapter_type.clone(),
            error: error.clone(),
        },
        Signal::GitPushSshPermissionRequested {
            push_id,
            permission_id,
        } => WireSignal::GitPushSshPermissionRequested(WireGitPushSshPermissionRequest {
            push_id: push_id.clone(),
            permission_id: *permission_id,
        }),
        Signal::GitPushCredentialRenewalRequested {
            push_id,
            renewal_id,
        } => WireSignal::GitPushCredentialRenewalRequested {
            push_id: push_id.clone(),
            renewal_id: *renewal_id,
        },
        Signal::PrePushHookStarted {
            push_id,
            branch,
            timeout_secs,
        } => WireSignal::PrePushHookStarted {
            push_id: push_id.clone(),
            branch: branch.clone(),
            timeout_secs: *timeout_secs,
        },
        Signal::GitPushFinished {
            push_id,
            branch,
            head_sha,
            attempted_head_sha,
            error,
            error_class,
            merge_conflict,
        } => WireSignal::GitPushFinished {
            push_id: push_id.clone(),
            branch: branch.clone(),
            head_sha: head_sha.clone(),
            attempted_head_sha: attempted_head_sha.clone(),
            error: error.clone(),
            error_class: *error_class,
            merge_conflict: *merge_conflict,
        },
        Signal::SessionStarted {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            session_id,
            resumable,
            replaces_session_id,
        } => WireSignal::SessionStarted {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            session_id: session_id.clone(),
            resumable: *resumable,
            replaces_session_id: replaces_session_id.clone(),
        },
        Signal::SessionResumable {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            session_id,
        } => WireSignal::SessionResumable {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            session_id: session_id.clone(),
        },
        Signal::PtyOutput {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            data,
        } => WireSignal::PtyOutput {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            data: data.clone(),
        },
        Signal::FeedbackRequested {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            request,
        } => WireSignal::FeedbackRequested {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            turn_epoch: *turn_epoch,
            request: WireFeedbackRequest {
                question: request.question.clone(),
                options: request
                    .options
                    .iter()
                    .map(|o| WireFeedbackOption {
                        key: o.key.clone(),
                        label: o.label.clone(),
                    })
                    .collect(),
            },
        },
        Signal::TokenUsage {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            usage,
        } => WireSignal::TokenUsage {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            usage: WireTokenUsage {
                input_tokens: usage.input_tokens,
                output_tokens: usage.output_tokens,
                cache_read_input_tokens: usage.cache_read_input_tokens,
                cache_creation_input_tokens: usage.cache_creation_input_tokens,
            },
        },
        Signal::ClaudeUsageReport {
            five_hour,
            seven_day,
            seven_day_sonnet,
            captured_at,
        } => WireSignal::ClaudeUsageReport {
            five_hour: five_hour.as_ref().map(usage_window_to_wire),
            seven_day: seven_day.as_ref().map(usage_window_to_wire),
            seven_day_sonnet: seven_day_sonnet.as_ref().map(usage_window_to_wire),
            captured_at: system_time_to_iso8601(*captured_at),
        },
        Signal::CodexUsageReport {
            primary,
            secondary,
            captured_at,
        } => WireSignal::CodexUsageReport {
            primary: primary.as_ref().map(usage_window_to_wire),
            secondary: secondary.as_ref().map(usage_window_to_wire),
            captured_at: system_time_to_iso8601(*captured_at),
        },
        Signal::DevServerStarted {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            dev_server_id,
            url,
        } => WireSignal::DevServerStarted {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            dev_server_id: dev_server_id.clone(),
            url: url.clone(),
        },
        Signal::DevServerStopped {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            dev_server_id,
        } => WireSignal::DevServerStopped {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            dev_server_id: dev_server_id.clone(),
        },
        Signal::DevServerFailed {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            dev_server_id,
            phase,
            error,
        } => WireSignal::DevServerFailed {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            dev_server_id: dev_server_id.clone(),
            phase: Some(*phase),
            error: error.clone(),
        },
        Signal::AgentArtifactFailed {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            present_id,
            error,
        } => WireSignal::AgentArtifactFailed {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            present_id: present_id.clone(),
            error: error.clone(),
        },
        Signal::AgentArtifact {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            filename,
            title,
            contents,
            mime_type,
            present_id,
        } => WireSignal::AgentArtifact {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            filename: filename.clone(),
            title: title.clone(),
            contents: contents.clone(),
            mime_type: mime_type.clone(),
            present_id: present_id.clone(),
        },
        Signal::WireframePresented {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            present_id,
            contents,
        } => WireSignal::WireframePresented {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            present_id: present_id.clone(),
            contents: contents.clone(),
        },
        Signal::PlaywrightSessionsChanged {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            sessions,
        } => WireSignal::PlaywrightSessionsChanged {
            agent_id: agent_id.0.clone(),
            execution_generation: *execution_generation,
            spawn_incarnation_id: spawn_incarnation_id.map(|id| id.to_string()),
            sessions: sessions
                .iter()
                .map(|s| WirePlaywrightSession {
                    name: s.name.clone(),
                    browser: s.browser.clone(),
                    started_at: s.started_at,
                })
                .collect(),
        },
    }
}

fn usage_window_to_wire(w: &crate::types::UsageWindow) -> WireUsageWindow {
    WireUsageWindow {
        utilization_pct: w.utilization_pct,
        // `Z` suffix, not `+00:00` — the control plane's zod schema
        // (`z.iso.datetime()`) rejects offset form.
        resets_at: w
            .resets_at
            .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        window_duration_mins: w.window_duration_mins,
    }
}

// ---------------------------------------------------------------------------
// Conversion: WireCommand → internal Command
// ---------------------------------------------------------------------------

/// Whether `refs/heads/<name>` is a ref `git check-ref-format` would accept.
///
/// An ad-hoc alphabet is the wrong shape here. A project can legitimately be
/// based on `release+2026`, `-release` or `@`, and a runtime that refuses the
/// name refuses every command carrying it, so the work keyed on that branch
/// retries until it is buried.
///
/// The subject is the CONSTRUCTED ref, never the shorthand. That is what the
/// callers build before anything reaches an argv: `refs/heads/{branch}` and
/// `refs/remotes/origin/{parent}`. So the rules that only apply to a shorthand
/// are absent — a leading `-` cannot be read as a flag when the argument
/// starts with `refs/`, and the ref is never the bare `@` git rejects.
pub fn valid_branch_name(value: &str) -> bool {
    if value.is_empty() || value.len() > 512 {
        return false;
    }
    let git_ref = format!("refs/heads/{value}");
    if git_ref.ends_with('/') || git_ref.ends_with('.') {
        return false;
    }
    if git_ref.contains("..") || git_ref.contains("//") || git_ref.contains("@{") {
        return false;
    }
    // Control characters, DEL, and the characters git reserves for revision
    // syntax and pathspec globbing.
    if git_ref.bytes().any(|byte| {
        byte < 0x20
            || byte == 0x7f
            || matches!(byte, b' ' | b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\')
    }) {
        return false;
    }
    // Every slash-separated component has the same two rules.
    git_ref
        .split('/')
        .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

/// Convert a wire command to an internal `Command`.
/// Longest accepted `pushId`; the control plane sends a ULID or a derived
/// command id.
const MAX_PUSH_ID_LEN: usize = 128;

/// Longest accepted pre-push hook timeout: two hours.
pub const MAX_PRE_PUSH_HOOK_TIMEOUT_SECS: u32 = 7200;

fn validate_push_id(push_id: String) -> Result<String, String> {
    let valid = !push_id.is_empty()
        && push_id.len() <= MAX_PUSH_ID_LEN
        && push_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':' | b'.'));
    if valid {
        Ok(push_id)
    } else {
        Err(format!("invalid pushId {push_id:?}"))
    }
}

/// A merge-check base must be a branch name a ref can carry: no leading `-`,
/// and `refs/remotes/origin/<base>` must be a valid ref name.
fn validate_merge_check_base(base: String) -> Result<String, String> {
    let refname = format!("refs/remotes/origin/{base}");
    if base.is_empty() || base.starts_with('-') || !git2::Reference::is_valid_name(&refname) {
        Err(format!("invalid mergeCheckBase {base:?}"))
    } else {
        Ok(base)
    }
}

fn validate_hook_timeout(secs: u32) -> Result<u32, String> {
    if (1..=MAX_PRE_PUSH_HOOK_TIMEOUT_SECS).contains(&secs) {
        Ok(secs)
    } else {
        Err(format!(
            "prePushHookTimeoutSecs must be 1..={MAX_PRE_PUSH_HOOK_TIMEOUT_SECS}, got {secs}"
        ))
    }
}

fn opened_map(values: HashMap<String, WireSecret>) -> Result<SecretMap, String> {
    values
        .into_iter()
        .map(|(key, value)| Ok((key, value.into_opened()?)))
        .collect()
}
impl WireMcpServerEntry {
    fn visit_secrets(
        &self,
        alias: &str,
        visit: &mut impl FnMut(&WireSecret, crate::kbs::envelope::SecretBinding) -> Result<(), String>,
    ) -> Result<(), String> {
        match self {
            Self::Http(entry) => entry.visit_secrets(alias, visit),
            Self::Stdio(entry) => {
                entry.validate()?;
                if alias == "unc" {
                    return Err("secret_binding_mismatch".into());
                }
                let target = crate::kbs::envelope::mcp_stdio_target(entry.command, &entry.package);
                for (name, value) in &entry.env {
                    visit(
                        value,
                        crate::kbs::envelope::SecretBinding::new("mcp-env", &target, name),
                    )?;
                }
                Ok(())
            }
        }
    }
    fn open_secrets(&mut self, keys: &AccountKeyStore) -> Result<(), String> {
        match self {
            Self::Http(entry) => entry.open_secrets(keys),
            Self::Stdio(entry) => {
                for secret in entry.env.values_mut() {
                    secret.open(keys)?;
                    if let WireSecret::Opened(value) = secret {
                        crate::types::validate_stdio_env_value(value.as_str())?;
                    }
                }
                Ok(())
            }
        }
    }
}
impl WireMcpHttpServerEntry {
    fn visit_secrets(
        &self,
        alias: &str,
        visit: &mut impl FnMut(&WireSecret, crate::kbs::envelope::SecretBinding) -> Result<(), String>,
    ) -> Result<(), String> {
        use crate::kbs::envelope::{canonical_server_url, SecretBinding};
        if alias == "unc" {
            if self.auth.is_some() || self.integration_id.is_some() {
                return Err("secret_binding_mismatch".into());
            }
            return Ok(());
        }
        if self.integration_id.as_deref().is_none_or(str::is_empty) || self.headers.is_some() {
            return Err("secret_binding_mismatch".into());
        }
        let target = canonical_server_url(&self.url)?;
        if let Some(auth) = &self.auth {
            if let Some(secret) = &auth.bearer {
                visit(secret, SecretBinding::new("mcp-bearer", &target, ""))?;
            }
            if let Some(secret) = &auth.oauth_access {
                visit(secret, SecretBinding::new("mcp-oauth-access", &target, ""))?;
            }
            for (name, secret) in &auth.headers {
                visit(
                    secret,
                    SecretBinding::new("mcp-header", &target, &name.to_ascii_lowercase()),
                )?;
            }
        }
        Ok(())
    }
    fn open_secrets(&mut self, keys: &AccountKeyStore) -> Result<(), String> {
        if let Some(auth) = &mut self.auth {
            if let Some(secret) = &mut auth.bearer {
                secret.open(keys)?;
            }
            if let Some(secret) = &mut auth.oauth_access {
                secret.open(keys)?;
            }
            for secret in auth.headers.values_mut() {
                secret.open(keys)?;
            }
        }
        Ok(())
    }
}
fn required_optional_auth_scheme<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<crate::types::GitAuthScheme>, D::Error> {
    Option::deserialize(deserializer)
}

fn required_optional_expiry<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = Option::<String>::deserialize(deserializer)?;
    if value
        .as_ref()
        .is_some_and(|expiry| chrono::DateTime::parse_from_rfc3339(expiry).is_err())
    {
        return Err(serde::de::Error::custom("invalid credentialExpiresAt"));
    }
    Ok(value)
}

fn validate_git_auth(
    token: &Option<WireSecret>,
    scheme: Option<crate::types::GitAuthScheme>,
) -> Result<(), String> {
    if token.is_some() != scheme.is_some() {
        return Err("authScheme must be null exactly when gitToken is null".into());
    }
    Ok(())
}

const MAX_REPO_URL: usize = 4096;

fn validate_repo_url(route: &str, allow_historical_http: bool) -> Result<(), String> {
    let authority = route
        .split_once("://")
        .filter(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("https")
                || allow_historical_http && scheme.eq_ignore_ascii_case("http")
        })
        .map(|(_, tail)| tail)
        .and_then(|route| route.split_once('/'))
        .filter(|(authority, path)| !authority.is_empty() && !path.trim_matches('/').is_empty());
    if route.encode_utf16().count() > MAX_REPO_URL
        || route
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '?' | '#'))
        || !authority
            .is_some_and(|(authority, _)| !authority.contains('@') && !authority.ends_with(':'))
        || crate::kbs::envelope::canonical_origin(route).is_err()
    {
        return Err("invalid git repository route".into());
    }
    Ok(())
}

fn validate_repo_owner(route: &str, owner: &VerifiedRepoOwner) -> Result<(), String> {
    validate_repo_url(route, false)?;
    if owner.forge_origin.len() > 1024 {
        return Err("invalid verified git repository owner".into());
    }
    let binding = crate::repo::RepoBinding::new(
        route,
        owner.provider,
        &owner.forge_origin,
        &owner.repository_id,
    )
    .map_err(|_| "invalid verified git repository owner")?;
    if binding.owner().forge_origin != owner.forge_origin {
        return Err("noncanonical verified git repository origin".into());
    }
    Ok(())
}

fn validate_paired_repo_owner(
    route: Option<&str>,
    owner: Option<&VerifiedRepoOwner>,
    allow_historical_url: bool,
) -> Result<(), String> {
    match (route, owner) {
        (Some(route), Some(owner)) => validate_repo_owner(route, owner),
        (Some(route), None) if allow_historical_url => validate_repo_url(route, true),
        (None, None) => Ok(()),
        _ => Err("repoUrl and verifiedOwner must be paired".into()),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PinnedPush {
    pub task_id: String,
    pub expected_execution_generation: u64,
    #[serde(deserialize_with = "canonical_uuid")]
    pub expected_spawn_incarnation_id: uuid::Uuid,
    pub worktree_path: String,
    pub source_sha: Option<String>,
}

fn validate_exact_execution(
    task_id: &str,
    generation: u64,
    worktree_path: Option<&str>,
) -> Result<(), String> {
    if task_id.is_empty() || task_id.len() > 256 || generation > MAX_JAVASCRIPT_SAFE_INTEGER {
        return Err("invalid git execution identity".into());
    }
    validate_path_hint(worktree_path)
}

fn validate_path_hint(worktree_path: Option<&str>) -> Result<(), String> {
    if worktree_path.is_some_and(|path| {
        path.is_empty() || path.contains('\0') || path.encode_utf16().count() > 4096
    }) {
        return Err("invalid worktreePath".into());
    }
    Ok(())
}

fn validate_probe_credential(
    owner: &VerifiedRepoOwner,
    push_scheme: Option<crate::types::GitAuthScheme>,
    probe: Option<&WireRepoProbeCredential>,
) -> Result<(), String> {
    let requires_probe = push_scheme == Some(crate::types::GitAuthScheme::GitlabOauth);
    if requires_probe != probe.is_some() {
        return Err("GitLab OAuth push requires a separate probe credential".into());
    }
    if push_scheme.is_some_and(|scheme| !scheme.matches_provider(owner.provider))
        || probe.is_some_and(|probe| !probe.auth_scheme.matches_provider(owner.provider))
    {
        return Err("authScheme does not match verifiedOwner provider".into());
    }
    Ok(())
}

impl WireCommand {
    /// Check the route and owner before opening any Git credential.
    fn validate_git_contract(&self) -> Result<(), String> {
        fn validate_access(
            route: &str,
            owner: &VerifiedRepoOwner,
            token: &Option<WireSecret>,
            scheme: Option<crate::types::GitAuthScheme>,
        ) -> Result<(), String> {
            validate_repo_owner(route, owner)?;
            validate_git_auth(token, scheme)?;
            if scheme.is_some_and(|scheme| !scheme.matches_provider(owner.provider)) {
                return Err("authScheme does not match verifiedOwner provider".into());
            }
            Ok(())
        }

        match self {
            Self::GitPush {
                repo_url,
                verified_owner,
                git_token,
                auth_scheme,
                probe_credential,
                ..
            } => {
                validate_access(repo_url, verified_owner, git_token, *auth_scheme)?;
                validate_probe_credential(verified_owner, *auth_scheme, probe_credential.as_ref())
            }
            Self::RenewGitPushCredential {
                repo_url,
                verified_owner,
                auth_scheme,
                probe_credential,
                ..
            } => {
                validate_repo_owner(repo_url, verified_owner)?;
                validate_probe_credential(
                    verified_owner,
                    Some(*auth_scheme),
                    probe_credential.as_ref(),
                )
            }
            Self::RefuseGitPushCredentialRenewal { repo_url, .. } => {
                validate_repo_url(repo_url, false)
            }
            Self::GitPushSsh {
                repo_url,
                verified_owner,
                task_id,
                expected_execution_generation,
                worktree_path,
                ..
            } => {
                validate_repo_owner(repo_url, verified_owner)?;
                validate_exact_execution(
                    task_id,
                    *expected_execution_generation,
                    Some(worktree_path),
                )
            }
            Self::PrepareRepo {
                repo_url,
                verified_owner,
                git_token,
                auth_scheme,
            }
            | Self::FetchRepo {
                repo_url,
                verified_owner,
                git_token,
                auth_scheme,
                ..
            }
            | Self::RefreshWorktree {
                repo_url,
                verified_owner,
                git_token,
                auth_scheme,
                ..
            } => validate_access(repo_url, verified_owner, git_token, *auth_scheme),
            Self::InspectGitMergeability {
                repo_url,
                verified_owner,
                ..
            }
            | Self::InspectGitMerge {
                repo_url,
                verified_owner,
                ..
            }
            | Self::ListBranchCommits {
                repo_url,
                verified_owner,
                ..
            } => validate_repo_owner(repo_url, verified_owner),
            Self::SpawnAgent {
                git_config,
                linked_repos,
                ..
            } => {
                if let Some(git) = git_config {
                    validate_access(
                        &git.repo_url,
                        &git.verified_owner,
                        &git.git_token,
                        git.auth_scheme,
                    )?;
                }
                for repo in linked_repos {
                    validate_access(
                        &repo.repo_url,
                        &repo.verified_owner,
                        &repo.git_token,
                        repo.auth_scheme,
                    )?;
                }
                Ok(())
            }
            Self::RemoveWorktree {
                repo_url,
                verified_owner,
                ..
            }
            | Self::ListWorktrees {
                repo_url,
                verified_owner,
                ..
            } => validate_paired_repo_owner(repo_url.as_deref(), verified_owner.as_ref(), false),
            Self::ExportAgentSession {
                repo_url,
                verified_owner,
                worktree_path,
                ..
            } => {
                validate_paired_repo_owner(repo_url.as_deref(), verified_owner.as_ref(), true)?;
                validate_path_hint(worktree_path.as_deref())
            }
            Self::PurgeAgentSession {
                repo_url,
                verified_owner,
                task_id,
                expected_execution_generation,
                worktree_path,
                ..
            } => {
                validate_paired_repo_owner(repo_url.as_deref(), verified_owner.as_ref(), true)?;
                validate_exact_execution(
                    task_id,
                    *expected_execution_generation,
                    worktree_path.as_deref(),
                )
            }
            _ => Ok(()),
        }
    }

    /// Visit every credential with its expected authenticated purpose and destination.
    pub fn visit_secrets(
        &self,
        mut visit: impl FnMut(&WireSecret, crate::kbs::envelope::SecretBinding) -> Result<(), String>,
    ) -> Result<(), String> {
        use crate::kbs::envelope::{
            canonical_origin, canonical_server_url, ssh_origin, SecretBinding,
        };
        self.validate_git_contract()?;
        let env =
            |values: &HashMap<String, WireSecret>,
             visit: &mut dyn FnMut(&WireSecret, SecretBinding) -> Result<(), String>| {
                for (name, value) in values {
                    visit(value, SecretBinding::new("runtime-env", "", name))?;
                }
                Ok::<_, String>(())
            };
        match self {
            Self::RenewGitPushCredential {
                repo_url,
                git_token,
                probe_credential,
                ..
            } => {
                let binding = SecretBinding::new("git-token", &canonical_origin(repo_url)?, "");
                visit(git_token, binding.clone())?;
                if let Some(probe) = probe_credential {
                    visit(&probe.git_token, binding)?;
                }
            }
            Self::GitPush {
                repo_url,
                git_token,
                probe_credential,
                ..
            } => {
                let binding = SecretBinding::new("git-token", &canonical_origin(repo_url)?, "");
                if let Some(token) = git_token {
                    visit(token, binding.clone())?;
                }
                if let Some(probe) = probe_credential {
                    visit(&probe.git_token, binding)?;
                }
            }
            Self::PrepareRepo {
                repo_url,
                git_token,
                ..
            }
            | Self::FetchRepo {
                repo_url,
                git_token,
                ..
            }
            | Self::RefreshWorktree {
                repo_url,
                git_token,
                ..
            } => {
                if let Some(token) = git_token {
                    visit(
                        token,
                        SecretBinding::new("git-token", &canonical_origin(repo_url)?, ""),
                    )?;
                }
            }
            Self::ProviderOp {
                pinned_publication,
                provider,
                repo_url,
                token,
                existence_token,
                auth_scheme,
                op,
                ..
            } => {
                if matches!(
                    op,
                    crate::types::ProviderOperation::CreatePullRequest {
                        expected_head_sha: Some(_),
                        ..
                    } | crate::types::ProviderOperation::ListForgeItems {
                        recovery_branch: Some(_),
                        ..
                    }
                ) && *pinned_publication != Some(true)
                {
                    return Err("pinned publication required".into());
                }
                if !auth_scheme.matches_provider(*provider) {
                    return Err("authScheme does not match provider".into());
                }
                if !op.valid_existence_token(*provider, existence_token.is_some()) {
                    return Err("invalid Start branch credential mode".into());
                }
                let origin = canonical_origin(repo_url)?;
                if matches!(
                    op,
                    crate::types::ProviderOperation::VerifyGitPatRepository { .. }
                ) && (!origin.starts_with("https://")
                    || *auth_scheme == crate::types::GitAuthScheme::GitlabOauth)
                {
                    return Err("PAT verification requires an HTTPS repository and PAT auth".into());
                }
                visit(token, SecretBinding::new("git-token", &origin, ""))?;
                if let Some(existence_token) = existence_token {
                    visit(
                        existence_token,
                        SecretBinding::new("git-token", &origin, ""),
                    )?;
                }
            }
            Self::GitPushSsh {
                repo_url,
                ssh_private_key,
                ..
            } => visit(
                ssh_private_key,
                SecretBinding::new("ssh-key", &ssh_origin(repo_url)?, ""),
            )?,
            Self::SpawnAgent {
                config,
                git_config,
                linked_repos,
                mcp_config,
                ..
            } => {
                env(&config.sealed_env, &mut visit)?;
                if let Some(git) = git_config {
                    if let Some(token) = &git.git_token {
                        visit(
                            token,
                            SecretBinding::new("git-token", &canonical_origin(&git.repo_url)?, ""),
                        )?;
                    }
                }
                for repo in linked_repos {
                    if let Some(token) = &repo.git_token {
                        visit(
                            token,
                            SecretBinding::new("git-token", &canonical_origin(&repo.repo_url)?, ""),
                        )?;
                    }
                }
                for (alias, entry) in &mcp_config.servers {
                    entry.visit_secrets(alias, &mut visit)?;
                }
            }
            Self::UpdateMcpServers { servers, .. } => {
                for (alias, entry) in servers {
                    if alias == "unc" {
                        return Err("secret_binding_mismatch".into());
                    }
                    entry.visit_secrets(alias, &mut visit)?;
                }
            }
            Self::McpOAuthRefresh {
                server_url,
                refresh_token,
                ..
            } => visit(
                refresh_token,
                SecretBinding::new("mcp-oauth-refresh", &canonical_server_url(server_url)?, ""),
            )?,
            Self::AuthenticateCLI {
                adapter_type,
                credentials,
                ..
            } => {
                if let Some(values) = credentials {
                    for (name, value) in values {
                        visit(
                            value,
                            SecretBinding::new(
                                "cli-auth",
                                adapter_type,
                                &format!("credentials.{name}"),
                            ),
                        )?;
                    }
                }
            }
            Self::ProvideAuthInput {
                adapter_type,
                input,
            } => visit(input, SecretBinding::new("cli-auth", adapter_type, "input"))?,
            Self::OpencodeAuth { op, env: values } => {
                env(values, &mut visit)?;
                match op {
                    WireOpencodeAuthOp::SetApiKey {
                        provider,
                        key,
                        metadata,
                    } => {
                        visit(key, SecretBinding::new("opencode-auth", provider, "key"))?;
                        for (name, value) in metadata {
                            visit(
                                value,
                                SecretBinding::new(
                                    "opencode-auth",
                                    provider,
                                    &format!("metadata.{name}"),
                                ),
                            )?;
                        }
                    }
                    WireOpencodeAuthOp::BeginOauth {
                        provider, inputs, ..
                    } => {
                        for (name, value) in inputs {
                            visit(
                                value,
                                SecretBinding::new(
                                    "opencode-auth",
                                    provider,
                                    &format!("inputs.{name}"),
                                ),
                            )?;
                        }
                    }
                    WireOpencodeAuthOp::SubmitCode { provider, code } => {
                        visit(code, SecretBinding::new("opencode-auth", provider, "code"))?
                    }
                    WireOpencodeAuthOp::List
                    | WireOpencodeAuthOp::Logout { .. }
                    | WireOpencodeAuthOp::PollOauth { .. }
                    | WireOpencodeAuthOp::CancelOauth { .. }
                    | WireOpencodeAuthOp::ClearWriter { .. }
                    | WireOpencodeAuthOp::RefreshModels { .. } => {}
                }
            }
            Self::ConfigureToolchains(_)
            | Self::StopAgent { .. }
            | Self::RemoveWorktree { .. }
            | Self::CleanWorktree { .. }
            | Self::RemoveCheckout(_)
            | Self::RemoveAgent(_)
            | Self::ListAgentIds(_)
            | Self::ListRetainedMetadata { .. }
            | Self::ReconcileRetainedMetadata { .. }
            | Self::PruneBranches { .. }
            | Self::ListWorktrees { .. }
            | Self::WorktreeStatus { .. }
            | Self::InspectGitMerge { .. }
            | Self::InspectGitMergeability { .. }
            | Self::ListBranchCommits { .. }
            | Self::SendInput { .. }
            | Self::CheckoutReviewHead { .. }
            | Self::CancelQueuedInput { .. }
            | Self::InterruptAgent { .. }
            | Self::CompactAgent { .. }
            | Self::PtyInput { .. }
            | Self::PtyResize { .. }
            | Self::PtyStreamStart { .. }
            | Self::PtyStreamStop { .. }
            | Self::PtyStreamStopAll { .. }
            | Self::ProvideAnswers { .. }
            | Self::ProvideFeedback { .. }
            | Self::WriteAgentFiles { .. }
            | Self::AttachUploads { .. }
            | Self::AttachTaskRef { .. }
            | Self::AttachWireframeBundle { .. }
            | Self::QueryClaudeUsage { .. }
            | Self::RunDevServer { .. }
            | Self::StopDevServer { .. }
            | Self::PresentFile { .. }
            | Self::PresentWireframe { .. }
            | Self::ExportAgentSession { .. }
            | Self::StartPreviewTunnel { .. }
            | Self::StopPreviewTunnel { .. }
            | Self::PurgeAgentSession { .. }
            | Self::GetGitPushStatus { .. }
            | Self::SetGitPushSshPermission(_)
            | Self::RefuseGitPushCredentialRenewal { .. }
            | Self::RewrapAccountSecrets { .. } => {}
        }
        Ok(())
    }
    /// Open in the admitting session. Queued commands own plaintext and no keys.
    pub fn open_secrets(&mut self, keys: &AccountKeyStore) -> Result<(), String> {
        if let Self::RewrapAccountSecrets {
            account_id,
            target_kid,
            secrets,
            prepared,
        } = self
        {
            *prepared = Some(prepare_rewrap(keys, account_id, target_kid, secrets)?);
            return Ok(());
        }
        self.visit_secrets(|secret, expected| secret.validate_binding(&expected))?;
        if let Self::McpOAuthRefresh {
            refresh_token,
            sealing_context,
            admitted_at,
            ..
        } = self
        {
            *admitted_at = Some(std::time::Instant::now());
            *sealing_context = Some(keys.sealing_context(refresh_token.kid()?)?);
        }
        if let Self::ProviderOp {
            admitted_at,
            deadline_ms,
            ..
        } = self
        {
            *admitted_at = Some(std::time::Instant::now());
            *deadline_ms = (*deadline_ms).min(120_000);
        }
        fn open_map(
            values: &mut HashMap<String, WireSecret>,
            keys: &AccountKeyStore,
        ) -> Result<(), String> {
            for value in values.values_mut() {
                value.open(keys)?;
            }
            Ok(())
        }
        match self {
            Self::ProviderOp {
                token,
                existence_token,
                ..
            } => {
                token.open(keys)?;
                if let Some(existence_token) = existence_token {
                    existence_token.open(keys)?;
                }
            }
            Self::McpOAuthRefresh { refresh_token, .. } => refresh_token.open(keys)?,
            Self::UpdateMcpServers { servers, .. } => {
                for entry in servers.values_mut() {
                    entry.open_secrets(keys)?;
                }
            }
            Self::RenewGitPushCredential {
                git_token,
                probe_credential,
                ..
            } => {
                git_token.open(keys)?;
                if let Some(probe) = probe_credential {
                    probe.git_token.open(keys)?;
                }
            }
            Self::GitPush {
                git_token,
                probe_credential,
                ..
            } => {
                if let Some(token) = git_token {
                    token.open(keys)?;
                }
                if let Some(probe) = probe_credential {
                    probe.git_token.open(keys)?;
                }
            }
            Self::RefreshWorktree { git_token, .. }
            | Self::PrepareRepo { git_token, .. }
            | Self::FetchRepo { git_token, .. } => {
                if let Some(token) = git_token {
                    token.open(keys)?;
                }
            }
            Self::GitPushSsh {
                ssh_private_key, ..
            } => ssh_private_key.open(keys)?,
            Self::SpawnAgent {
                config,
                git_config,
                linked_repos,
                mcp_config,
                ..
            } => {
                for entry in mcp_config.servers.values_mut() {
                    entry.open_secrets(keys)?;
                }
                config
                    .env
                    .retain(|key, _| !crate::agent_env::is_provider_store_var(key));
                config
                    .sealed_env
                    .retain(|key, _| !crate::agent_env::is_provider_store_var(key));
                open_map(&mut config.sealed_env, keys)?;
                let opened = opened_map(std::mem::take(&mut config.sealed_env))?;
                for (key, value) in opened {
                    config.env.entry(key).or_insert(value);
                }
                if let Some(git) = git_config {
                    if let Some(token) = &mut git.git_token {
                        token.open(keys)?;
                    }
                }
                for repo in linked_repos {
                    if let Some(token) = &mut repo.git_token {
                        token.open(keys)?;
                    }
                }
            }
            Self::OpencodeAuth { op, env } => {
                env.retain(|key, _| !crate::agent_env::is_provider_store_var(key));
                open_map(env, keys)?;
                match op {
                    WireOpencodeAuthOp::SetApiKey { key, metadata, .. } => {
                        key.open(keys)?;
                        open_map(metadata, keys)?;
                    }
                    WireOpencodeAuthOp::BeginOauth { inputs, .. } => open_map(inputs, keys)?,
                    WireOpencodeAuthOp::SubmitCode { code, .. } => code.open(keys)?,
                    _ => {}
                }
            }
            Self::AuthenticateCLI {
                credentials: Some(values),
                ..
            } => open_map(values, keys)?,
            Self::ProvideAuthInput { input, .. } => input.open(keys)?,
            _ => {}
        }
        Ok(())
    }
}

pub fn wire_command_to_command(cmd: WireCommand) -> Result<Command, String> {
    cmd.validate_git_contract()?;
    match cmd {
        WireCommand::ConfigureToolchains(payload) => {
            if payload.toolchains.len() > crate::toolchain::MAX_TOOLCHAINS
                || payload.repo_retention_days.len() > 16_384
                || payload.toolchains.iter().any(|pin| !pin.is_valid())
            {
                return Err("invalid toolchain selection".into());
            }
            let mut repo_retention_days = RepoRetentionPolicies::new();
            for WireRepoRetention {
                repo_url,
                verified_owner,
                days,
            } in payload.repo_retention_days
            {
                validate_repo_owner(&repo_url, &verified_owner)?;
                if days.is_some_and(|days| !(1..=3650).contains(&days)) {
                    return Err("invalid toolchain repo retention".into());
                }
                repo_retention_days
                    .entry((repo_url, verified_owner))
                    .and_modify(|prior| {
                        *prior = prior.zip(days).map(|(a, b)| a.max(b));
                    })
                    .or_insert(days);
            }
            Ok(Command::ConfigureToolchains {
                toolchains: payload.toolchains,
                repo_retention_days,
                retention_complete: payload.retention_complete,
            })
        }
        WireCommand::ProviderOp {
            provider,
            repo_url,
            token,
            existence_token,
            auth_scheme,
            deadline_ms,
            op,
            result_features,
            pinned_publication: _,
            admitted_at,
        } => Ok(Command::ProviderOp {
            provider,
            repo_url,
            token: token.into_opened()?,
            existence_token: existence_token.map(WireSecret::into_opened).transpose()?,
            auth_scheme,
            deadline_ms: deadline_ms.min(120_000),
            op,
            result_features,
            admitted_at: admitted_at.ok_or("command was not admitted")?,
        }),
        WireCommand::RewrapAccountSecrets { prepared, .. } => Ok(Command::RewrapAccountSecrets {
            result: prepared.ok_or("command was not admitted")?,
        }),
        WireCommand::McpOAuthRefresh {
            integration_id,
            server_url,
            client_id,
            refresh_token,
            sealing_context,
            admitted_at,
        } => Ok(Command::McpOAuthRefresh {
            integration_id,
            server_url,
            client_id,
            refresh_token: refresh_token.into_opened()?,
            sealing_context: sealing_context.ok_or("secret_unavailable")?,
            admitted_at: admitted_at.ok_or("command was not admitted")?,
        }),
        WireCommand::UpdateMcpServers {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            mcp_config_revision,
            servers,
        } => Ok(Command::UpdateMcpServers {
            agent_id: AgentId::new(agent_id),
            execution_generation,
            spawn_incarnation_id,
            mcp_config_revision,
            servers: servers
                .into_iter()
                .map(|(alias, entry)| Ok((alias, entry.into_upstream()?)))
                .collect::<Result<_, String>>()?,
        }),
        WireCommand::SpawnAgent {
            agent_id,
            task_id,
            execution_generation,
            adapter_type,
            config,
            mcp_config,
            git_config,
            linked_repos,
            initial_prompt,
            session_id,
            session_resume_policy,
            fork_from,
            project_slug,
            files,
            spawn_incarnation_id,
            continue_input,
        } => {
            config.guardrail_policy.validate()?;
            let legacy_park = git_config.as_ref().and_then(|gc| gc.legacy_park.clone());
            let assigned_branch_only = git_config
                .as_ref()
                .is_some_and(|gc| gc.assigned_branch_only);
            if legacy_park.as_ref().is_some_and(|park| {
                !park.valid(execution_generation)
                    || assigned_branch_only != park.local_branch.is_some()
            }) {
                return Err("invalid legacy checkout witness".into());
            }
            let spawn = SpawnConfig {
                legacy_park,
                assigned_branch_only,
                model: config.model,
                execution_generation: Some(execution_generation),
                effort: config.effort,
                working_dir: PathBuf::from("."),
                extra_args: config.extra_args,
                env: config.env,
                harness_settings: config.harness_settings,
                inactivity_idle_secs: config.inactivity_idle_secs,
                auto_compact_tokens: config.auto_compact_tokens,
                guardrail_policy: config.guardrail_policy,
                spawn_incarnation_id: spawn_incarnation_id
                    .map(|id| {
                        let parsed = uuid::Uuid::parse_str(&id).map_err(|_| {
                            "spawnIncarnationId must be a canonical UUID".to_string()
                        })?;
                        if parsed.to_string() == id {
                            Ok(parsed)
                        } else {
                            Err("spawnIncarnationId must be a canonical UUID".to_string())
                        }
                    })
                    .transpose()?,
                continue_input: continue_input
                    .map(WireContinueInput::into_continue_input)
                    .transpose()?,
            };
            let mcp = McpConfig {
                servers: mcp_config
                    .servers
                    .into_iter()
                    .map(|(alias, entry)| {
                        let WireMcpServerEntry::Http(entry) = entry else {
                            return Err("stdio MCP entry requires runtime proxy".to_string());
                        };
                        Ok((
                            alias,
                            McpServerEntry {
                                url: entry.url,
                                headers: entry.headers.unwrap_or_default(),
                            },
                        ))
                    })
                    .collect::<Result<_, String>>()?,
            };
            let git = git_config
                .map(|gc| {
                    let worktree = match gc.worktree {
                        WireWorktreeKind::Detached { parent_branch } => {
                            WorktreeKind::Detached { parent_branch }
                        }
                        WireWorktreeKind::Branch {
                            parent_branch,
                            branch,
                            local_start_point,
                            preserve_existing_branch,
                            expected_parent_sha,
                            start_point_sha,
                            expected_remote_head_sha,
                            adopt_remote_head,
                            adopt_local_expected_sha,
                            refuse_eviction,
                            review_head_sha,
                        } => {
                            if expected_parent_sha.as_ref().is_some_and(|sha| {
                                !matches!(sha.len(), 40 | 64)
                                    || !sha.as_bytes().iter().all(u8::is_ascii_hexdigit)
                            }) {
                                return Err(
                                    "expectedParentSha must be exactly 40 or 64 ASCII hex characters"
                                        .to_string(),
                                );
                            }
                            validate_optional_remote_sha(start_point_sha.as_deref(), "startPointSha")?;
                            validate_optional_remote_sha(expected_remote_head_sha.as_deref(), "expectedRemoteHeadSha")?;
                            validate_optional_remote_sha(adopt_local_expected_sha.as_deref(), "adoptLocalExpectedSha")?;
                            validate_optional_remote_sha(review_head_sha.as_deref(), "reviewHeadSha")?;
                            WorktreeKind::Branch {
                                parent_branch,
                                branch,
                                local_start_point,
                                preserve_existing_branch,
                                expected_parent_sha,
                                start_point_sha,
                                expected_remote_head_sha,
                                adopt_remote_head,
                                adopt_local_expected_sha,
                                refuse_eviction,
                                review_head_sha,
                            }
                        }
                    };
                    Ok(GitConfig {
                        repo_url: gc.repo_url,
                        verified_owner: gc.verified_owner,
                        auth_scheme: gc.auth_scheme,
                        git_token: gc.git_token.map(WireSecret::into_opened).transpose()?.unwrap_or_default(),
                        worktree,
                        user_name: gc.user_name,
                        user_email: gc.user_email,
                    })
                })
                .transpose()?;
            let fork = fork_from.map(|f| ForkSource {
                session_id: f.session_id,
                agent_id: AgentId::new(f.agent_id),
                attempt_id: f.attempt_id,
                capture_id: f.capture_id,
                reuse_capture: f.reuse_capture.unwrap_or(false),
            });
            if task_id.is_empty() || task_id.len() > 256 {
                return Err("SpawnAgent taskId must be 1..=256 characters".into());
            }
            Ok(Command::SpawnAgent {
                agent_id: AgentId::new(agent_id),
                task_id,
                adapter: adapter_type,
                spawn: Box::new(spawn),
                mcp,
                git,
                linked_repos: linked_repos
                    .into_iter()
                    .map(|r| {
                        Ok(LinkedRepo {
                            dir_name: r.dir_name,
                            repo_url: r.repo_url,
                            verified_owner: r.verified_owner,
                            auth_scheme: r.auth_scheme,
                            git_token: r
                                .git_token
                                .map(WireSecret::into_opened)
                                .transpose()?
                                .unwrap_or_default(),
                            default_branch: r.default_branch,
                        })
                    })
                    .collect::<Result<_, String>>()?,
                initial_prompt,
                session_id,
                session_resume_policy: match session_resume_policy {
                    WireSessionResumePolicy::Required => {
                        crate::types::SessionResumePolicy::Required
                    }
                    WireSessionResumePolicy::Provisional => {
                        crate::types::SessionResumePolicy::Provisional
                    }
                },
                fork_from: fork,
                project_slug,
                files: files
                    .into_iter()
                    .map(|file| crate::types::SpawnFile {
                        path: file.path,
                        content: file.content,
                    })
                    .collect(),
            })
        }
        WireCommand::GetGitPushStatus { agent_id, push_id } => Ok(Command::GetGitPushStatus {
            agent_id: AgentId::new(agent_id),
            push_id: validate_push_id(push_id)?,
        }),
        WireCommand::SetGitPushSshPermission(reply) => Ok(Command::SetGitPushSshPermission {
            push_id: validate_push_id(reply.push_id)?,
            permission_id: reply.permission_id,
            allowed: reply.allowed,
        }),
        WireCommand::RefuseGitPushCredentialRenewal {
            push_id,
            renewal_id,
            repo_url,
        } => Ok(Command::RefuseGitPushCredentialRenewal {
            push_id: validate_push_id(push_id)?,
            renewal_id,
            repo_url,
        }),
        WireCommand::RenewGitPushCredential {
            push_id,
            renewal_id,
            repo_url,
            verified_owner,
            probe_credential,
            git_token,
            auth_scheme,
            credential_expires_at,
        } => Ok(Command::RenewGitPushCredential {
            push_id: validate_push_id(push_id)?,
            renewal_id,
            repo_url,
            verified_owner,
            probe_credential: probe_credential
                .map(WireRepoProbeCredential::into_opened)
                .transpose()?,
            git_token: git_token.into_opened()?,
            auth_scheme,
            credential_expires_at,
        }),
        WireCommand::GitPush {
            pinned,
            agent_id,
            repo_url,
            verified_owner,
            probe_credential,
            git_token,
            auth_scheme,
            credential_expires_at,
            branch,
            push_id,
            expected_remote_head_sha,
            already_landed_proof_sha,
            pre_push_hook_timeout_secs,
            merge_check_base,
        } => Ok(Command::GitPush {
            pinned: {
                if let Some(p) = &pinned {
                    validate_exact_execution(
                        &p.task_id,
                        p.expected_execution_generation,
                        Some(&p.worktree_path),
                    )?;
                    validate_optional_remote_sha(p.source_sha.as_deref(), "sourceSha")?;
                }
                pinned
            },
            agent_id: AgentId::new(agent_id),
            repo_url,
            verified_owner,
            probe_credential: probe_credential
                .map(WireRepoProbeCredential::into_opened)
                .transpose()?,
            git_token: git_token
                .map(WireSecret::into_opened)
                .transpose()?
                .unwrap_or_default(),
            auth_scheme,
            credential_expires_at,
            branch,
            push_id: validate_push_id(push_id)?,
            already_landed_proof_sha: {
                validate_push_proof(
                    expected_remote_head_sha.as_deref(),
                    already_landed_proof_sha.as_deref(),
                )?;
                already_landed_proof_sha
            },
            expected_remote_head_sha: {
                validate_optional_remote_sha(
                    expected_remote_head_sha.as_deref(),
                    "expectedRemoteHeadSha",
                )?;
                expected_remote_head_sha
            },
            pre_push_hook_timeout_secs: validate_hook_timeout(pre_push_hook_timeout_secs)?,
            merge_check_base: merge_check_base
                .map(validate_merge_check_base)
                .transpose()?,
        }),
        WireCommand::GitPushSsh {
            agent_id,
            repo_url,
            verified_owner,
            task_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            worktree_path,
            ssh_private_key,
            branch,
            push_id,
            expected_remote_head_sha,
            already_landed_proof_sha,
            pre_push_hook_timeout_secs,
        } => Ok(Command::GitPushSsh {
            agent_id: AgentId::new(agent_id),
            repo_url,
            verified_owner,
            task_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            worktree_path,
            ssh_private_key: ssh_private_key.into_opened()?,
            branch,
            push_id: validate_push_id(push_id)?,
            already_landed_proof_sha: {
                validate_push_proof(
                    expected_remote_head_sha.as_deref(),
                    already_landed_proof_sha.as_deref(),
                )?;
                already_landed_proof_sha
            },
            expected_remote_head_sha: {
                validate_optional_remote_sha(
                    expected_remote_head_sha.as_deref(),
                    "expectedRemoteHeadSha",
                )?;
                expected_remote_head_sha
            },
            pre_push_hook_timeout_secs: validate_hook_timeout(pre_push_hook_timeout_secs)?,
        }),
        WireCommand::StopAgent {
            agent_id,
            reason,
            keep_worktree,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::StopAgent {
            agent_id: AgentId::new(agent_id),
            reason,
            keep_worktree,
            expected_execution_generation: Some(expected_execution_generation),
            expected_spawn_incarnation_id: Some(expected_spawn_incarnation_id),
        }),
        WireCommand::RemoveWorktree {
            repo_url,
            verified_owner,
            worktree_path,
            expected_agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::RemoveWorktree {
            repo_url,
            verified_owner,
            worktree_path,
            expected_agent_id: expected_agent_id.map(AgentId::new),
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::CleanWorktree {
            worktree_path,
            command,
            expected_agent_id,
            expected_execution_generation,
            timeout_secs,
        } => {
            if command.trim().is_empty() {
                return Err("CleanWorktree command must not be blank".into());
            }
            if timeout_secs == 0 {
                return Err("CleanWorktree timeoutSecs must be positive".into());
            }
            Ok(Command::CleanWorktree {
                worktree_path,
                command,
                expected_agent_id: AgentId::new(expected_agent_id),
                expected_execution_generation,
                timeout_secs,
            })
        }
        WireCommand::RemoveCheckout(payload) => Ok(Command::RemoveCheckout {
            agent_id: AgentId::new(payload.agent_id()),
        }),
        WireCommand::RemoveAgent(payload) => Ok(Command::RemoveAgent {
            agent_id: AgentId::new(payload.agent_id()),
        }),
        WireCommand::ListAgentIds(payload) => Ok(Command::ListAgentIds {
            after: payload.after.map(|id| id.0),
        }),
        WireCommand::ListRetainedMetadata { page_size, cursor } => {
            if !(1..=128).contains(&page_size) || cursor.as_ref().is_some_and(|s| s.len() > 512) {
                return Err("invalid retained metadata page request".into());
            }
            Ok(Command::ListRetainedMetadata { page_size, cursor })
        }
        WireCommand::ReconcileRetainedMetadata { entry, scope } => {
            if entry
                .agent_id()
                .parse::<i32>()
                .ok()
                .filter(|n| *n > 0 && n.to_string() == entry.agent_id())
                .is_none()
            {
                return Err("invalid retained agent id".into());
            }
            Ok(Command::ReconcileRetainedMetadata { entry, scope })
        }
        WireCommand::PruneBranches { repos } => {
            if repos.len() > PRUNE_BRANCHES_MAX_REPOS {
                return Err(format!(
                    "PruneBranches names more than {PRUNE_BRANCHES_MAX_REPOS} repos"
                ));
            }
            let names: usize = repos.iter().map(|repo| repo.keep_branches.len()).sum();
            if names > PRUNE_BRANCHES_MAX_KEEP_BRANCHES {
                return Err(format!(
                    "PruneBranches keeps more than {PRUNE_BRANCHES_MAX_KEEP_BRANCHES} branches"
                ));
            }
            for repo in &repos {
                if crate::repo::prune_endpoint_key(&repo.repo_url).is_err() {
                    return Err("PruneBranches has an invalid KEEP endpoint".into());
                }
                if let Some(name) = repo
                    .keep_branches
                    .iter()
                    .find(|name| !valid_branch_name(name))
                {
                    return Err(format!("PruneBranches keeps invalid branch name {name:?}"));
                }
            }
            Ok(Command::PruneBranches {
                repos: repos
                    .into_iter()
                    .map(|repo| crate::types::BranchKeepSet {
                        repo_url: repo.repo_url,
                        keep_branches: repo.keep_branches,
                    })
                    .collect(),
            })
        }
        WireCommand::ListWorktrees {
            repo_url,
            verified_owner,
            include_sizes,
            page_size,
            cursor,
            check_paths,
        } => {
            if !(1..=512).contains(&page_size) {
                return Err("ListWorktrees pageSize must be between 1 and 512".into());
            }
            if cursor.as_ref().is_some_and(|value| value.len() > 2 * 1024) {
                return Err("ListWorktrees cursor exceeds 2048 bytes".into());
            }
            if check_paths.as_ref().is_some_and(|paths| {
                !(1..=128).contains(&paths.len())
                    || paths
                        .iter()
                        .any(|path| path.is_empty() || path.encode_utf16().count() > 4096)
            }) {
                return Err("ListWorktrees checkPaths must contain 1 to 128 bounded paths".into());
            }
            Ok(Command::ListWorktrees {
                repo_url,
                verified_owner,
                include_sizes,
                page_size,
                cursor,
                check_paths,
            })
        }
        WireCommand::WorktreeStatus {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            include_stream_barrier,
            base_branch,
        } => {
            if expected_execution_generation.is_some() != expected_spawn_incarnation_id.is_some() {
                return Err("WorktreeStatus requires both execution owner fields".into());
            }
            if include_stream_barrier && expected_execution_generation.is_none() {
                return Err("WorktreeStatus stream barrier requires exact execution owner".into());
            }
            Ok(Command::WorktreeStatus {
                agent_id: AgentId::new(agent_id),
                expected_execution_generation,
                expected_spawn_incarnation_id,
                include_stream_barrier,
                base_branch,
            })
        }
        WireCommand::InspectGitMergeability {
            agent_id,
            repo_url,
            verified_owner,
            branch,
            base_branch,
            expected_head_sha,
        } => {
            if !valid_branch_name(&branch)
                || !valid_branch_name(&base_branch)
                || expected_head_sha.len() != 40
                || !expected_head_sha.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err("InspectGitMergeability requires valid branches and a full SHA".into());
            }
            Ok(Command::InspectGitMergeability {
                agent_id: AgentId::new(agent_id),
                repo_url,
                verified_owner,
                branch,
                base_branch,
                expected_head_sha,
            })
        }
        WireCommand::InspectGitMerge {
            agent_id,
            repo_url,
            verified_owner,
            submitted_sha,
            accepted_head_sha,
            merge_sha,
            canonical_branch_ref,
        } => {
            let valid_sha = |value: &str| {
                (7..=64).contains(&value.len())
                    && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            };
            if !valid_sha(&submitted_sha)
                || !valid_sha(&merge_sha)
                || accepted_head_sha
                    .as_deref()
                    .is_some_and(|value| !valid_sha(value))
            {
                return Err("InspectGitMerge commits must be hexadecimal object ids".into());
            }
            if canonical_branch_ref.as_deref().is_some_and(|branch_ref| {
                branch_ref
                    .strip_prefix("refs/heads/")
                    .is_none_or(|name| !valid_branch_name(name))
            }) {
                return Err("InspectGitMerge canonicalBranchRef must be a local branch ref".into());
            }
            Ok(Command::InspectGitMerge {
                agent_id: AgentId::new(agent_id),
                repo_url,
                verified_owner,
                submitted_sha,
                accepted_head_sha,
                merge_sha,
                canonical_branch_ref,
            })
        }
        WireCommand::ListBranchCommits {
            agent_id,
            repo_url,
            verified_owner,
            branch,
            base_branch,
            known_shas,
        } => {
            if !valid_branch_name(&branch)
                || base_branch
                    .as_deref()
                    .is_some_and(|name| !valid_branch_name(name))
            {
                return Err("ListBranchCommits branch names are invalid".into());
            }
            if known_shas.len() > crate::worktree::monitor::MAX_BRANCH_COMMITS
                || known_shas.iter().any(|sha| {
                    !(7..=64).contains(&sha.len())
                        || !sha.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
            {
                return Err("ListBranchCommits knownShas must be hexadecimal object ids".into());
            }
            Ok(Command::ListBranchCommits {
                agent_id: AgentId::new(agent_id),
                repo_url,
                verified_owner,
                branch,
                base_branch,
                known_shas,
            })
        }
        WireCommand::RefreshWorktree {
            agent_id,
            repo_url,
            verified_owner,
            git_token,
            auth_scheme,
            default_branch,
        } => Ok(Command::RefreshWorktree {
            agent_id: AgentId::new(agent_id),
            repo_url,
            verified_owner,
            git_token: git_token
                .map(WireSecret::into_opened)
                .transpose()?
                .unwrap_or_default(),
            auth_scheme,
            default_branch,
        }),
        WireCommand::PrepareRepo {
            repo_url,
            verified_owner,
            git_token,
            auth_scheme,
        } => Ok(Command::PrepareRepo {
            repo_url,
            verified_owner,
            git_token: git_token
                .map(WireSecret::into_opened)
                .transpose()?
                .unwrap_or_default(),
            auth_scheme,
        }),
        WireCommand::FetchRepo {
            request_head,
            agent_id,
            repo_url,
            verified_owner,
            git_token,
            auth_scheme,
            branch,
            deadline_ms,
        } => {
            if branch
                .as_deref()
                .is_some_and(|name| !valid_branch_name(name))
            {
                return Err("FetchRepo branch name is invalid".into());
            }
            if deadline_ms.is_some_and(|value| value == 0 || value > 9_007_199_254_740_991) {
                return Err("FetchRepo deadline is invalid".into());
            }
            if let Some(head) = &request_head {
                if branch.is_some()
                    || deadline_ms.is_none()
                    || head.number == 0
                    || head.number > 9_007_199_254_740_991
                {
                    return Err("Invalid request head selector".into());
                }
                validate_optional_remote_sha(Some(&head.sha), "requestHead.sha")?;
            }
            Ok(Command::FetchRepo {
                request_head: request_head.map(|h| (h.number, h.sha)),
                agent_id: AgentId::new(agent_id),
                repo_url,
                verified_owner,
                git_token: git_token
                    .map(WireSecret::into_opened)
                    .transpose()?
                    .unwrap_or_default(),
                auth_scheme,
                branch,
                deadline_ms,
            })
        }
        WireCommand::SendInput {
            agent_id,
            text,
            triggering_event_id,
            delivery_attempt_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            review_head_sha,
        } => {
            validate_optional_remote_sha(review_head_sha.as_deref(), "reviewHeadSha")?;
            Ok(Command::SendInput {
                agent_id: AgentId::new(agent_id),
                text,
                triggering_event_id,
                delivery_attempt_id,
                expected_execution_generation,
                expected_spawn_incarnation_id,
                review_head_sha,
            })
        }
        WireCommand::CheckoutReviewHead {
            agent_id,
            sha,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => {
            validate_optional_remote_sha(Some(&sha), "sha")?;
            Ok(Command::CheckoutReviewHead {
                agent_id: AgentId::new(agent_id),
                sha,
                expected_execution_generation,
                expected_spawn_incarnation_id,
            })
        }
        WireCommand::CancelQueuedInput {
            agent_id,
            delivery_attempt_id,
            spawn_incarnation_id,
        } => Ok(Command::CancelQueuedInput {
            agent_id: AgentId::new(agent_id),
            delivery_attempt_id,
            spawn_incarnation_id,
        }),
        WireCommand::InterruptAgent {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            expected_turn_epoch,
        } => {
            if expected_spawn_incarnation_id.is_some() != expected_turn_epoch.is_some() {
                return Err("conditional InterruptAgent requires both expectedSpawnIncarnationId and expectedTurnEpoch".into());
            }
            Ok(Command::InterruptAgent {
                agent_id: AgentId::new(agent_id),
                expected_execution_generation,
                expected_spawn_incarnation_id: expected_spawn_incarnation_id
                    .map(|id| uuid::Uuid::parse_str(&id))
                    .transpose()
                    .map_err(|_| {
                        "expectedSpawnIncarnationId must be a canonical UUID".to_string()
                    })?,
                expected_turn_epoch,
            })
        }
        WireCommand::CompactAgent {
            agent_id,
            expected_execution_generation,
        } => Ok(Command::CompactAgent {
            agent_id: AgentId::new(agent_id),
            expected_execution_generation,
        }),
        WireCommand::AuthenticateCLI {
            adapter_type,
            credentials,
        } => Ok(Command::AuthenticateCLI {
            adapter_type,
            credentials: credentials.map(opened_map).transpose()?,
        }),
        WireCommand::ProvideAuthInput {
            adapter_type,
            input,
        } => Ok(Command::ProvideAuthInput {
            adapter_type,
            input: input.into_opened()?,
        }),
        WireCommand::OpencodeAuth { op, env } => Ok(Command::OpencodeAuth {
            op: match op {
                WireOpencodeAuthOp::List => OpencodeAuthOp::List,
                WireOpencodeAuthOp::SetApiKey {
                    provider,
                    key,
                    metadata,
                } => OpencodeAuthOp::SetApiKey {
                    provider,
                    key: key.into_opened()?,
                    metadata: opened_map(metadata)?,
                },
                WireOpencodeAuthOp::Logout { provider } => OpencodeAuthOp::Logout { provider },
                WireOpencodeAuthOp::BeginOauth {
                    provider,
                    method,
                    inputs,
                } => OpencodeAuthOp::BeginOauth {
                    provider,
                    method,
                    inputs: opened_map(inputs)?,
                },
                WireOpencodeAuthOp::PollOauth { provider } => {
                    OpencodeAuthOp::PollOauth { provider }
                }
                WireOpencodeAuthOp::SubmitCode { provider, code } => OpencodeAuthOp::SubmitCode {
                    provider,
                    code: code.into_opened()?,
                },
                WireOpencodeAuthOp::CancelOauth { provider } => {
                    OpencodeAuthOp::CancelOauth { provider }
                }
                WireOpencodeAuthOp::ClearWriter { entry_id } => {
                    OpencodeAuthOp::ClearWriter { entry_id }
                }
                WireOpencodeAuthOp::RefreshModels { changed_provider } => {
                    OpencodeAuthOp::RefreshModels { changed_provider }
                }
            },
            env: opened_map(env)?,
        }),
        WireCommand::PtyInput {
            agent_id,
            data,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => {
            use base64::Engine as _;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&data)
                .map_err(|e| format!("invalid base64: {e}"))?;
            Ok(Command::PtyInput {
                agent_id: AgentId::new(agent_id),
                data: bytes,
                expected_execution_generation,
                expected_spawn_incarnation_id,
            })
        }
        WireCommand::PtyResize {
            agent_id,
            rows,
            cols,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::PtyResize {
            agent_id: AgentId::new(agent_id),
            rows,
            cols,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::PtyStreamStart {
            agent_id,
            stream_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::PtyStreamStart {
            agent_id: AgentId::new(agent_id),
            stream_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::PtyStreamStop {
            agent_id,
            stream_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::PtyStreamStop {
            agent_id: AgentId::new(agent_id),
            stream_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::PtyStreamStopAll {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::PtyStreamStopAll {
            agent_id: AgentId::new(agent_id),
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::ProvideAnswers {
            agent_id,
            answers,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => {
            let answers = answers
                .into_iter()
                .map(|a| match a {
                    WireQuestionAnswer::SelectOption { option } => {
                        QuestionAnswer::SelectOption { option }
                    }
                    WireQuestionAnswer::SelectOptions { options } => {
                        QuestionAnswer::SelectOptions { options }
                    }
                    WireQuestionAnswer::FreeText { text } => QuestionAnswer::FreeText { text },
                })
                .collect();
            Ok(Command::ProvideAnswers {
                agent_id: AgentId::new(agent_id),
                answers,
                expected_execution_generation,
                expected_spawn_incarnation_id,
            })
        }
        WireCommand::ProvideFeedback {
            agent_id,
            option,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::ProvideFeedback {
            agent_id: AgentId::new(agent_id),
            option,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::WriteAgentFiles {
            agent_id,
            project_slug,
            files,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::WriteAgentFiles {
            agent_id: AgentId::new(agent_id),
            project_slug,
            files: files
                .into_iter()
                .map(|file| AgentFile {
                    relative_path: file.relative_path,
                    content: file.content,
                })
                .collect(),
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::AttachUploads {
            agent_id,
            project_slug,
            task_number,
            files,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::AttachUploads {
            agent_id: AgentId::new(agent_id),
            project_slug,
            task_number,
            files: files
                .into_iter()
                .map(|f| UploadEntry {
                    upload_id: f.upload_id,
                    filename: f.filename,
                    url: f.url,
                    size_bytes: f.size_bytes,
                })
                .collect(),
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::AttachTaskRef {
            agent_id,
            agent_wire_name,
            task_id,
            source,
            url,
            size_bytes,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::AttachTaskRef {
            agent_id: AgentId::new(agent_id),
            agent_wire_name,
            task_id,
            source: match source {
                WireTaskRefSource::Artifact { r#ref, filename } => {
                    TaskRefSource::Artifact { r#ref, filename }
                }
            },
            url,
            size_bytes,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::AttachWireframeBundle {
            agent_id,
            task_id,
            r#ref,
            json_url,
            png_url,
            json_sha256,
            json_size_bytes,
            png_max_bytes,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        } => Ok(Command::AttachWireframeBundle {
            agent_id: AgentId::new(agent_id),
            task_id,
            r#ref,
            json_url,
            png_url,
            json_sha256,
            json_size_bytes,
            png_max_bytes,
            expected_execution_generation,
            expected_spawn_incarnation_id,
        }),
        WireCommand::QueryClaudeUsage { cwd } => Ok(Command::QueryClaudeUsage {
            cwd: PathBuf::from(cwd),
        }),
        WireCommand::RunDevServer {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            dev_server_id,
            command,
            cwd,
        } => Ok(Command::RunDevServer {
            agent_id: AgentId::new(agent_id),
            expected_execution_generation,
            expected_spawn_incarnation_id,
            dev_server_id,
            command,
            cwd,
        }),
        WireCommand::StopDevServer {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            expected_dev_server_id,
        } => Ok(Command::StopDevServer {
            agent_id: AgentId::new(agent_id),
            expected_execution_generation,
            expected_spawn_incarnation_id,
            expected_dev_server_id,
        }),
        WireCommand::PresentFile {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            path,
            title,
            present_id,
            upload_url,
            max_bytes,
        } => Ok(Command::PresentFile {
            agent_id: AgentId::new(agent_id),
            expected_execution_generation,
            expected_spawn_incarnation_id,
            path,
            title,
            present_id,
            upload_url,
            max_bytes,
        }),
        WireCommand::PresentWireframe {
            agent_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            path,
            present_id,
        } => Ok(Command::PresentWireframe {
            agent_id: AgentId::new(agent_id),
            expected_execution_generation,
            expected_spawn_incarnation_id,
            path,
            present_id,
        }),
        WireCommand::ExportAgentSession {
            agent_id,
            adapter,
            session_id,
            repo_url,
            verified_owner,
            worktree_path,
            export_id,
            events_url,
            upload_url,
            manifest,
        } => Ok(Command::ExportAgentSession {
            agent_id: AgentId::new(agent_id),
            adapter,
            session_id,
            repo_url,
            verified_owner,
            worktree_path,
            export_id,
            events_url,
            upload_url,
            manifest,
        }),
        WireCommand::StartPreviewTunnel {
            agent_id,
            tunnel_id,
            token,
            service,
        } => Ok(Command::StartPreviewTunnel {
            agent_id: AgentId::new(agent_id),
            tunnel_id,
            token,
            service,
        }),
        WireCommand::StopPreviewTunnel {
            agent_id,
            tunnel_id,
            service,
            expected_execution_generation,
        } => Ok(Command::StopPreviewTunnel {
            agent_id: AgentId::new(agent_id),
            tunnel_id,
            service,
            expected_execution_generation,
        }),
        WireCommand::PurgeAgentSession {
            repo_url,
            verified_owner,
            task_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            worktree_path,
            agent_id,
        } => Ok(Command::PurgeAgentSession {
            repo_url,
            verified_owner,
            task_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            worktree_path,
            agent_id: AgentId::new(agent_id),
        }),
    }
}

/// Validate durable push-attempt proof together with its immutable lease.
pub(crate) fn validate_push_proof(
    expected: Option<&str>,
    proof: Option<&str>,
) -> Result<(), String> {
    if let Some(proof) = proof {
        if expected.is_none() {
            return Err("alreadyLandedProofSha requires expectedRemoteHeadSha".into());
        }
        if proof.len() != 40
            || !proof.bytes().all(|byte| byte.is_ascii_hexdigit())
            || proof.bytes().all(|byte| byte == b'0')
        {
            return Err("alreadyLandedProofSha must be a full nonzero 40-hex SHA".into());
        }
    }
    Ok(())
}

/// Validate an existing remote branch's exact, non-zero commit identifier.
pub(crate) fn validate_optional_remote_sha(sha: Option<&str>, field: &str) -> Result<(), String> {
    if sha.is_some_and(|sha| {
        !matches!(sha.len(), 40 | 64)
            || !sha.as_bytes().iter().all(u8::is_ascii_hexdigit)
            || sha.as_bytes().iter().all(|byte| *byte == b'0')
    }) {
        return Err(format!(
            "{field} must be exactly 40 or 64 non-zero ASCII hex characters"
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

impl std::fmt::Debug for WireCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WireCommand(<redacted>)")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[allow(dead_code)]
    mod test_kbs {
        include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/kbs.rs"));
    }
    fn test_keys() -> AccountKeyStore {
        let mut keys = AccountKeyStore::default();
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        // Fixture plaintexts are common words; keep them out of the process registry.
        keys.redactor = Some(crate::redaction::Redactor::default());
        keys
    }
    fn decode_command(command: serde_json::Value) -> Result<WireCommand, serde_json::Error> {
        let mut value = serde_json::json!({"command":command});
        test_kbs::seal_command(&mut value);
        let mut command: WireCommand = serde_json::from_value(value["command"].clone())?;
        command
            .open_secrets(&test_keys())
            .map_err(serde::de::Error::custom)?;
        Ok(command)
    }
    fn decode_message(raw: &str) -> Result<ControlPlaneMessage, serde_json::Error> {
        let mut value: serde_json::Value = serde_json::from_str(raw)?;
        test_kbs::seal_command(&mut value);
        let mut message: ControlPlaneMessage = serde_json::from_value(value)?;
        message
            .command
            .open_secrets(&test_keys())
            .map_err(serde::de::Error::custom)?;
        Ok(message)
    }
    fn rewrap_fixture() -> (AccountKeyStore, RewrapSecret) {
        use crate::kbs::{client::KeyStatus, envelope::SecretBinding};
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "account".into(),
            "old".into(),
            KeyStatus::Retiring,
            zeroize::Zeroizing::new([31; 32]),
        )
        .unwrap();
        keys.insert_released(
            "account".into(),
            "new".into(),
            KeyStatus::Active,
            zeroize::Zeroizing::new([32; 32]),
        )
        .unwrap();
        keys.redactor = Some(crate::redaction::Redactor::default());
        let envelope = SealedEnvelope::seal(
            &keys.get("old").unwrap().public,
            "old",
            b"test secret",
            SecretBinding::new("runtime-env", "", "API_KEY"),
        )
        .unwrap();
        (
            keys,
            RewrapSecret {
                id: "row".into(),
                envelope,
            },
        )
    }
    #[test]
    fn rewrap_admission_preserves_bind_and_returns_only_ciphertext() {
        let (keys, item) = rewrap_fixture();
        let result = prepare_rewrap(&keys, "account", "new", std::slice::from_ref(&item)).unwrap();
        let envelope: SealedEnvelope =
            serde_json::from_value(result["secrets"][0]["envelope"].clone()).unwrap();
        assert_eq!(envelope.kid, "new");
        assert_eq!(envelope.bind, item.envelope.bind);
        assert_eq!(keys.open(&envelope).unwrap().as_str(), "test secret");
        assert!(!result.to_string().contains("test secret"));
        assert_eq!(
            prepare_rewrap(&keys, "other", "new", std::slice::from_ref(&item)).unwrap_err(),
            "target_unavailable"
        );
        let mut bad = item.clone();
        bad.id = "bad".into();
        bad.envelope.bind = None;
        let mut unknown = item.clone();
        unknown.id = "missing".into();
        unknown.envelope.kid = "foreign".into();
        let result = prepare_rewrap(&keys, "account", "new", &[item, bad, unknown]).unwrap();
        assert_eq!(result["failures"][0]["code"], "binding_invalid");
        assert_eq!(result["failures"][1]["code"], "secret_unavailable");
    }
    #[test]
    fn rewrap_bounds_and_maximum_envelope() {
        let (keys, item) = rewrap_fixture();
        assert!(prepare_rewrap(&keys, "account", "new", &[]).is_err());
        assert!(prepare_rewrap(&keys, "account", "new", &[item.clone(), item.clone()]).is_err());
        let mut items = vec![];
        for i in 0..3 {
            let mut item = item.clone();
            item.id = i.to_string();
            item.envelope.ct = crate::kbs::envelope::encode(&vec![0; REWRAP_ENVELOPE_CT_MAX]);
            items.push(item);
        }
        // A batch rejected on bounds must not try HPKE even with unavailable target.
        assert_eq!(
            prepare_rewrap(&keys, "account", "absent", &items).unwrap_err(),
            "invalid_rewrap_batch"
        );
        let plaintext: Vec<_> = b"rewrap-max-fixture-71e984b3-payload:"
            .iter()
            .copied()
            .cycle()
            .take(REWRAP_ENVELOPE_CT_MAX - 16)
            .collect();
        let mut maximal = item.clone();
        maximal.envelope = SealedEnvelope::seal(
            &keys.get("old").unwrap().public,
            "old",
            &plaintext,
            item.envelope.bind.unwrap(),
        )
        .unwrap();
        let result = prepare_rewrap(&keys, "account", "new", &[maximal]).unwrap();
        assert_eq!(result["secrets"].as_array().unwrap().len(), 1);
        assert!(keys.redactor.as_ref().unwrap().size().bytes >= plaintext.len());
    }
    #[test]
    fn maximal_rewrap_frame_fits_tungstenite_limits() {
        use crate::kbs::envelope::{encode, SecretBinding};
        let (_, item) = rewrap_fixture();
        let mut budget = REWRAP_BATCH_CT_BUDGET;
        let mut items = vec![];
        for i in 0..64 {
            let mut item = item.clone();
            item.id = format!("{i}{}", "\0".repeat(1020));
            let bytes = if i == 0 {
                REWRAP_ENVELOPE_CT_MAX
            } else if i == 1 {
                REWRAP_BATCH_CT_BUDGET - REWRAP_ENVELOPE_CT_MAX - 62 * 16
            } else {
                16
            };
            budget -= bytes;
            item.envelope.ct = encode(&vec![0; bytes]);
            item.envelope.kid = "\0".repeat(1024);
            item.envelope.bind = Some(SecretBinding::new(
                "runtime-env",
                &"\0".repeat(8192),
                &"\0".repeat(1024),
            ));
            items.push(item);
        }
        assert_eq!(budget, 0);
        let frame=serde_json::to_vec(&serde_json::json!({"v":PROTOCOL_VERSION,"kind":"command","commandId":"x","command":{"type":"RewrapAccountSecrets","accountId":"\0".repeat(1024),"targetKid":"\0".repeat(1024),"secrets":items}})).unwrap();
        eprintln!("maximal escaped rewrap frame bytes={}", frame.len());
        let limits = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        assert!(frame.len() < limits.max_frame_size.unwrap());
        assert!(frame.len() < limits.max_message_size.unwrap());
    }
    #[test]
    fn ssh_permission_wire_accepts_only_the_job_identity_and_decision() {
        let reply = serde_json::json!({
            "type": "SetGitPushSshPermission", "pushId": "push",
            "permissionId": "00000000-0000-4000-8000-00000000c006", "allowed": false,
        });
        assert!(matches!(
            wire_command_to_command(decode_command(reply.clone()).unwrap()).unwrap(),
            Command::SetGitPushSshPermission { allowed: false, .. }
        ));
        for (field, value) in [
            (
                "permissionId",
                serde_json::json!("00000000-0000-4000-8000-00000000C006"),
            ),
            ("allowed", serde_json::json!("false")),
            ("token", serde_json::json!("extra")),
        ] {
            let mut mutated = reply.clone();
            mutated[field] = value;
            assert!(decode_command(mutated).is_err(), "{field}");
        }
    }

    #[test]
    fn push_renewal_refusal_wire_contains_only_the_job_identity() {
        let renewal_id = uuid::Uuid::new_v4();
        let command = decode_command(serde_json::json!({
            "type":"RefuseGitPushCredentialRenewal", "pushId":"push", "renewalId":renewal_id,
            "repoUrl":"https://github.com/org/repo.git",
        }))
        .unwrap();
        let Command::RefuseGitPushCredentialRenewal {
            push_id,
            renewal_id: id,
            ..
        } = wire_command_to_command(command).unwrap()
        else {
            panic!("refusal command")
        };
        assert_eq!(push_id, "push");
        assert_eq!(id, renewal_id);
    }

    #[test]
    fn push_renewal_wire_opens_only_the_bound_sealed_token_and_validates_metadata() {
        let renewal_id = uuid::Uuid::new_v4();
        let value = serde_json::json!({
            "type":"RenewGitPushCredential", "pushId":"push", "renewalId":renewal_id,
            "repoUrl":"https://github.com/org/repo.git", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "authScheme":"github_token",
            "gitToken":test_kbs::sealed_for("renewed-token", crate::kbs::envelope::SecretBinding::new("git-token", "https://github.com", "")),
            "credentialExpiresAt":null,
        });
        let mut wire: WireCommand = serde_json::from_value(value.clone()).unwrap();
        wire.open_secrets(&test_keys()).unwrap();
        let Command::RenewGitPushCredential {
            push_id,
            renewal_id: id,
            git_token,
            auth_scheme,
            credential_expires_at,
            ..
        } = wire_command_to_command(wire).unwrap()
        else {
            panic!("renewal command")
        };
        assert_eq!(push_id, "push");
        assert_eq!(id, renewal_id);
        assert_eq!(git_token.as_str(), "renewed-token");
        assert_eq!(auth_scheme, crate::types::GitAuthScheme::GithubToken);
        assert_eq!(credential_expires_at, None);
        for (field, bad) in [
            (
                "repoUrl",
                serde_json::json!("https://other.example/org/repo.git"),
            ),
            ("authScheme", serde_json::Value::Null),
            ("credentialExpiresAt", serde_json::json!("invalid")),
        ] {
            let mut bad_value = value.clone();
            bad_value[field] = bad;
            let result = serde_json::from_value::<WireCommand>(bad_value)
                .map_err(|error| error.to_string())
                .and_then(|mut wire| wire.open_secrets(&test_keys()));
            assert!(result.is_err(), "{field}");
        }
        for field in ["gitToken", "authScheme", "credentialExpiresAt"] {
            let mut absent = value.clone();
            absent.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<WireCommand>(absent).is_err(),
                "{field}"
            );
        }
        let mut plaintext = value;
        plaintext["gitToken"] = serde_json::json!("plaintext");
        assert!(serde_json::from_value::<WireCommand>(plaintext).is_err());
    }

    #[test]
    fn git_bindings_preserve_literal_path_and_seal_only_for_effective_https() {
        use crate::kbs::envelope::SecretBinding;
        use serde_json::json;
        let route = "https://gitlab.example:80/team/repo@nested";
        let value = json!({
            "type": "PrepareRepo", "repoUrl": route,
            "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://gitlab.example:80","repositoryId":"17"},
            "authScheme": "gitlab_private_token",
            "gitToken": test_kbs::sealed_for("https-token", SecretBinding::new("git-token", "https://gitlab.example:80", "")),
        });
        let convert = |value| {
            let mut wire =
                serde_json::from_value::<WireCommand>(value).map_err(|error| error.to_string())?;
            wire.open_secrets(&test_keys())?;
            wire_command_to_command(wire)
        };
        let Command::PrepareRepo {
            repo_url,
            verified_owner,
            ..
        } = convert(value.clone()).unwrap()
        else {
            panic!("expected PrepareRepo")
        };
        assert_eq!(repo_url, route);
        assert_eq!(verified_owner.forge_origin, "https://gitlab.example:80");
        for bad_route in [
            "http://gitlab.example:80/team/repo@nested",
            "https://gitlab.example/team/repo@nested",
            "https://user:token@gitlab.example:80/team/repo@nested",
            "https://gitlab.example:80/team/repo?secret=token",
        ] {
            let mut bad = value.clone();
            bad["repoUrl"] = json!(bad_route);
            assert!(convert(bad).is_err());
        }
        let mut wrong_binding = value;
        wrong_binding["gitToken"] = test_kbs::sealed_for(
            "http-token",
            SecretBinding::new("git-token", "http://gitlab.example", ""),
        );
        assert_eq!(
            convert(wrong_binding).unwrap_err(),
            "secret_binding_mismatch"
        );
    }

    #[test]
    fn repository_inventory_and_removal_require_both_url_and_owner_or_neither() {
        use serde_json::json;
        for mut body in [
            json!({"type":"ListWorktrees", "pageSize":1}),
            json!({"type":"RemoveWorktree", "worktreePath":"/opaque/workspace/42"}),
        ] {
            let parse = |value| wire_command_to_command(serde_json::from_value(value).unwrap());
            assert!(parse(body.clone()).is_ok());
            body["repoUrl"] = json!("https://www.github.com:443/OWNER/REPO.git");
            assert!(parse(body.clone()).is_err());
            body["verifiedOwner"] =
                json!({"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"});
            assert!(parse(body.clone()).is_ok());
            body.as_object_mut().unwrap().remove("repoUrl");
            assert!(parse(body).is_err());
        }
    }

    #[test]
    fn gitlab_push_credential_and_probe_are_opened_and_bound_separately() {
        use crate::kbs::envelope::SecretBinding;
        use serde_json::json;
        let token = |plaintext, origin| {
            test_kbs::sealed_for(plaintext, SecretBinding::new("git-token", origin, ""))
        };
        let origin = "https://gitlab.example";
        let command = json!({
            "type":"GitPush", "agentId":"42", "repoUrl":"https://gitlab.example/team/repo",
            "verifiedOwner":{"provider":"gitlab","forgeOrigin":origin,"repositoryId":"17"},
            "authScheme":"gitlab_oauth", "gitToken":token("linked-user", origin),
            "probeCredential":{"gitToken":token("project-read", origin),"authScheme":"gitlab_private_token"},
            "credentialExpiresAt":null, "branch":"feature", "pushId":"push", "prePushHookTimeoutSecs":60,
        });
        let parse = |value| {
            let mut wire =
                serde_json::from_value::<WireCommand>(value).map_err(|error| error.to_string())?;
            wire.open_secrets(&test_keys())?;
            wire_command_to_command(wire)
        };
        let opened = parse(command.clone()).unwrap();
        assert!(!opened.to_log().contains("project-read"));
        let Command::GitPush {
            git_token,
            probe_credential,
            ..
        } = opened
        else {
            panic!("expected GitPush")
        };
        assert_eq!(git_token.as_str(), "linked-user");
        assert_eq!(probe_credential.unwrap().git_token.as_str(), "project-read");

        let mut missing = command.clone();
        missing.as_object_mut().unwrap().remove("probeCredential");
        assert!(parse(missing).is_err());
        let mut mismatched = command.clone();
        mismatched["probeCredential"]["gitToken"] = token("project-read", "https://other.example");
        assert_eq!(parse(mismatched).unwrap_err(), "secret_binding_mismatch");
        let mut wrong_scheme = command;
        wrong_scheme["probeCredential"]["authScheme"] = json!("github_token");
        assert!(parse(wrong_scheme).is_err());
    }

    #[test]
    fn push_renewal_signal_round_trips_without_credential_content() {
        let renewal_id = uuid::Uuid::new_v4();
        let value =
            serde_json::to_value(signal_to_wire(&Signal::GitPushCredentialRenewalRequested {
                push_id: "push".into(),
                renewal_id,
            }))
            .unwrap();
        assert_eq!(
            value,
            serde_json::json!({"type":"GitPushCredentialRenewalRequested","pushId":"push","renewalId":renewal_id})
        );
        let round_trip: WireSignal = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(round_trip).unwrap(), value);
    }

    #[test]
    fn plaintext_secrets_are_rejected() {
        for (kind, field) in [
            ("FetchRepo", "gitToken"),
            ("GitPushSsh", "sshPrivateKey"),
            ("ProvideAuthInput", "input"),
        ] {
            let mut command = serde_json::json!({"type":kind,"agentId":"42","repoUrl":"https://example.com/repo", "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://example.com","repositoryId":"17"},"branch":"main","pushId":"push","adapterType":"codex"});
            command[field] = serde_json::json!("plaintext-secret");
            assert!(serde_json::from_value::<WireCommand>(command).is_err());
        }
    }

    use crate::types::AgentError;
    use crate::types::ProjectionStreamClass;

    fn branch_spawn_command(worktree: serde_json::Value) -> Result<Command, String> {
        let wire: WireCommand = decode_command(serde_json::json!({
            "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
            "agentId": "42",
            "adapterType": "claude",
            "config": {
                "model": "sonnet",
                "extraArgs": [],
                "env": {},
                "sealedEnv": {},
                "guardrailPolicy": {"commandPrefixes": []},
                "inactivityIdleSecs": 120,
                "autoCompactTokens": 300000
            },
            "mcpConfig": {"mcpConfigRevision":1, "servers": {} },
                "projectSlug": "unc",
                "files": [],
            "gitConfig": {
                "repoUrl": "https://example.com/owner/repo", "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://example.com","repositoryId":"17"},
                "authScheme": "gitlab_private_token", "gitToken": "",
                "worktree": worktree
            }
        }))
        .unwrap();
        wire_command_to_command(wire)
    }

    fn test_uuid(value: u128) -> uuid::Uuid {
        uuid::Uuid::from_u128(value)
    }

    /// Unit-test convenience: production callers must provide the order stamped
    /// by the websocket client's process-lifetime sequencer. Tests exercising
    /// conversion in isolation use a stable synthetic order for state signals.
    fn signal_to_wire(signal: &Signal) -> WireSignal {
        let state_order = (signal.projection_stream_class() == ProjectionStreamClass::OrderedState)
            .then_some(StateStreamOrder {
                stream_epoch: test_uuid(0xfeed),
                state_sequence: 1,
            });
        super::signal_to_wire(signal, state_order)
    }

    fn active_agents_snapshot_digest(agents: &[ActiveAgentSnapshot]) -> SnapshotDigest {
        super::active_agents_snapshot_digest(agents, test_uuid(0xfeed), 0)
    }

    #[test]
    fn signal_envelope_serializes_correctly() {
        let sig = WireSignal::Handshake {
            store: Default::default(),
            connection_id: test_uuid(1),
            runtime_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV".into(),
            admission: crate::kbs::client::HandshakeAdmission::Local {
                admission_token: "admission-test-token".into(),
                runtime_public_key: crate::kbs::envelope::encode(&[1; 32]),
            },
            version: "0.1.0".into(),
            available_adapters: vec![AdapterEntry {
                id: "claude".into(),
                name: "Claude".into(),
                models: vec![
                    crate::types::ModelEntry {
                        tier: None,
                        family: None,
                        version: None,
                        label: None,
                        resolves_to: None,
                        id: "opus".into(),
                        context_length: Some(1_000_000),
                        output_limit: Some(128_000),
                        efforts: vec!["low".into(), "medium".into(), "high".into()],
                    },
                    crate::types::ModelEntry {
                        tier: None,
                        family: None,
                        version: None,
                        label: None,
                        resolves_to: None,
                        id: "sonnet".into(),
                        context_length: Some(1_000_000),
                        output_limit: Some(128_000),
                        efforts: vec!["low".into(), "medium".into(), "high".into()],
                    },
                    crate::types::ModelEntry {
                        tier: None,
                        family: None,
                        version: None,
                        label: None,
                        resolves_to: None,
                        id: "haiku".into(),
                        context_length: Some(200_000),
                        output_limit: Some(64_000),
                        efforts: vec![],
                    },
                ],
            }],
            capabilities: vec![],
            capacity: None,
            instance_id: Some(test_uuid(9)),
            draining: false,
        };
        let signal_id = test_uuid(2);
        let env = sig.into_envelope(signal_id);
        let json = serde_json::to_value(&env).unwrap();
        assert_eq!(json["v"], PROTOCOL_VERSION);
        assert_eq!(json["kind"], "signal");
        assert_eq!(json["signalId"], signal_id.to_string());
        assert_eq!(json["signal"]["type"], "Handshake");
        assert_eq!(json["signal"]["connectionId"], test_uuid(1).to_string());
        assert_eq!(json["signal"]["runtimeId"], "01ARZ3NDEKTSV4RRFFQ69G5FAV");
        assert_eq!(
            json["signal"]["admission"]["admissionToken"],
            "admission-test-token"
        );
        assert_eq!(json["signal"]["version"], "0.1.0");
        assert_eq!(json["signal"]["availableAdapters"][0]["id"], "claude");
        // Efforts are always emitted, even for the empty case — an explicit
        // signal that the model has no effort setting rather than relying
        // on field absence.
        assert_eq!(
            json["signal"]["availableAdapters"][0]["models"][0]["efforts"],
            serde_json::json!(["low", "medium", "high"])
        );
        assert_eq!(
            json["signal"]["availableAdapters"][0]["models"][2]["efforts"],
            serde_json::json!([])
        );
        assert!(json["signal"].get("capacity").is_none());
        assert_eq!(json["signal"]["instanceId"], test_uuid(9).to_string());
    }

    #[test]
    fn handshake_capacity_serializes_camel_case_when_present() {
        let sig = WireSignal::Handshake {
            store: Default::default(),
            connection_id: test_uuid(1),
            runtime_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV".into(),
            admission: crate::kbs::client::HandshakeAdmission::Local {
                admission_token: "admission-test-token".into(),
                runtime_public_key: crate::kbs::envelope::encode(&[1; 32]),
            },
            version: "0.1.0".into(),
            available_adapters: vec![],
            capabilities: vec![],
            capacity: Some(Capacity {
                cpu_cores: 8,
                total_ram_bytes: 17_179_869_184,
            }),
            instance_id: None,
            draining: false,
        };
        let env = sig.into_envelope(test_uuid(2));
        let json = serde_json::to_value(&env).unwrap();
        assert_eq!(json["signal"]["capacity"]["cpuCores"], 8);
        assert_eq!(
            json["signal"]["capacity"]["totalRamBytes"],
            17_179_869_184u64
        );
    }

    #[test]
    fn spawn_failed_round_trips_inside_current_envelope() {
        let signal_id = test_uuid(3);
        let env = WireSignal::SpawnFailed {
            failed_repo_url: None,
            error_class: Some(crate::types::ErrorClass::Permanent),
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 1,
            agent_id: "agent-1".into(),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(30).to_string()),
            error: "boom".into(),
        }
        .into_envelope(signal_id);
        let json = serde_json::to_string(&env).unwrap();
        let parsed: SignalEnvelope = serde_json::from_str(&json).unwrap();

        validate_signal_envelope(&parsed).unwrap();
        assert_eq!(parsed.signal_id, signal_id);
        assert!(matches!(
            parsed.signal,
            WireSignal::SpawnFailed {
                stream_epoch: _,
                state_sequence: _,
                agent_id,
                execution_generation: Some(7),
                error,
                ..
            } if agent_id == "agent-1" && error == "boom"
        ));
    }

    #[test]
    fn configure_toolchains_wire_fixture_checks_strict_shapes_and_values() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../tests/fixtures/commands/configure-toolchains.json"
        ))
        .unwrap();
        let body = &fixture["command"]["command"];
        let message: ControlPlaneMessage =
            serde_json::from_value(fixture["command"].clone()).unwrap();
        validate_protocol_compatibility(&message).unwrap();
        let Command::ConfigureToolchains {
            toolchains,
            repo_retention_days,
            retention_complete,
        } = wire_command_to_command(message.command).unwrap()
        else {
            panic!("expected ConfigureToolchains");
        };
        assert_eq!(toolchains[1].tool, "npm:@unc/example");
        assert!(retention_complete);
        let mut incomplete = body.clone();
        incomplete["retentionComplete"] = false.into();
        let incomplete = serde_json::from_value(incomplete).unwrap();
        assert!(matches!(
            wire_command_to_command(incomplete).unwrap(),
            Command::ConfigureToolchains {
                retention_complete: false,
                ..
            }
        ));
        let mut missing = body.clone();
        missing.as_object_mut().unwrap().remove("retentionComplete");
        assert!(serde_json::from_value::<WireCommand>(missing).is_err());
        assert_eq!(repo_retention_days.len(), 3);
        for id in ["17", "18", "19"] {
            let ((route, _), days) = repo_retention_days
                .iter()
                .find(|((_, owner), _)| owner.repository_id == id)
                .unwrap();
            assert_eq!(
                route,
                if id == "19" {
                    "https://github.com/owner/a/b-c"
                } else {
                    "https://github.com/owner/a-b/c"
                }
            );
            assert_eq!(
                *days,
                match id {
                    "17" => None,
                    "18" => Some(7),
                    _ => Some(60),
                }
            );
        }

        for pointer in [
            "",
            "/toolchains/0",
            "/repoRetentionDays/0",
            "/repoRetentionDays/0/verifiedOwner",
        ] {
            let mut bad = body.clone();
            bad.pointer_mut(pointer)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .insert("extra".into(), true.into());
            assert!(serde_json::from_value::<WireCommand>(bad).is_err());
        }
        let mut bad = body.clone();
        bad["repoRetentionDays"][1]
            .as_object_mut()
            .unwrap()
            .remove("days");
        assert!(serde_json::from_value::<WireCommand>(bad).is_err());

        let mut invalid = vec![
            ("/repoRetentionDays/0/days", serde_json::json!(0)),
            ("/repoRetentionDays/0/days", serde_json::json!(3651)),
            (
                "/repoRetentionDays/0/repoUrl",
                serde_json::json!("https://bad-user:marker-secret@github.com/acme/a"),
            ),
            ("/repoRetentionDays/0/repoUrl", serde_json::json!("")),
            ("/toolchains/0/tool", serde_json::json!("unknown:example")),
            ("/toolchains/0/tool", serde_json::json!("github:foo/../bar")),
            (
                "/toolchains/0/tool",
                serde_json::json!(format!("npm:{}", "x".repeat(129))),
            ),
            ("/toolchains/0/version", serde_json::json!("latest")),
            ("/toolchains/0/version", serde_json::json!("1")),
            ("/toolchains/0/version", serde_json::json!("ref:1.7.1")),
            (
                "/toolchains/0/version",
                serde_json::json!(format!("{}.1", "0".repeat(64))),
            ),
        ];
        invalid.push((
            "/toolchains",
            serde_json::json!(vec![body["toolchains"][0].clone(); 51]),
        ));
        invalid.push((
            "/repoRetentionDays",
            serde_json::json!(vec![body["repoRetentionDays"][0].clone(); 16_385]),
        ));
        for (pointer, replacement) in invalid {
            let mut bad = body.clone();
            *bad.pointer_mut(pointer).unwrap() = replacement;
            assert!(
                wire_command_to_command(serde_json::from_value(bad).unwrap()).is_err(),
                "{pointer}"
            );
        }
    }

    #[test]
    fn validate_signal_envelope_requires_current_version_and_signal_kind() {
        let make = |v, kind: &str| SignalEnvelope {
            emitted_at: None,
            ordinal: None,
            v,
            kind: kind.into(),
            signal_id: test_uuid(4),
            signal: WireSignal::SpawnFailed {
                failed_repo_url: None,
                error_class: Some(crate::types::ErrorClass::Permanent),
                stream_epoch: test_uuid(0xfeed),
                state_sequence: 1,
                agent_id: "a".into(),
                execution_generation: Some(0),
                spawn_incarnation_id: Some(test_uuid(31).to_string()),
                error: "e".into(),
            },
        };

        validate_signal_envelope(&make(PROTOCOL_VERSION, "signal")).unwrap();
        assert!(validate_signal_envelope(&make(PROTOCOL_VERSION - 1, "signal")).is_err());
        assert!(validate_signal_envelope(&make(PROTOCOL_VERSION + 1, "signal")).is_err());
        assert!(validate_signal_envelope(&make(PROTOCOL_VERSION, "command")).is_err());
    }

    #[test]
    fn command_ack_accepted() {
        let ack = CommandAckMessage::accepted("cmd-123".into());
        let json = serde_json::to_value(&ack).unwrap();
        assert_eq!(json["v"], PROTOCOL_VERSION);
        assert_eq!(json["kind"], "commandAck");
        assert_eq!(json["commandId"], "cmd-123");
        assert_eq!(json["accepted"], true);
        assert!(json.get("error").is_none());
    }

    #[test]
    fn fork_capture_fields_decode_legacy_and_reuse_shapes() {
        let legacy = serde_json::json!({"agentId":"1","sessionId":"source-session","attemptId":test_uuid(1)});
        let decoded: WireForkSource = serde_json::from_value(legacy.clone()).unwrap();
        assert!(decoded.capture_id.is_none());
        assert!(decoded.reuse_capture.is_none());
        let mut current = legacy;
        current["captureId"] = serde_json::json!(test_uuid(2));
        current["reuseCapture"] = true.into();
        let decoded: WireForkSource = serde_json::from_value(current.clone()).unwrap();
        assert_eq!(decoded.capture_id, Some(test_uuid(2)));
        assert_eq!(decoded.reuse_capture, Some(true));
        current["captureId"] = "bad".into();
        assert!(serde_json::from_value::<WireForkSource>(current).is_err());
    }

    #[test]
    fn command_ack_error_class_is_optional_and_survives_cached_clone() {
        for class in [
            None,
            Some(crate::types::ErrorClass::AuthRejected),
            Some(crate::types::ErrorClass::Transient),
            Some(crate::types::ErrorClass::Permanent),
        ] {
            let mut ack = CommandAckMessage::rejected("fetch".into(), "failure".into());
            ack.error_class = class;
            let value = serde_json::to_value(ack.clone()).unwrap();
            match class {
                Some(class) => {
                    assert_eq!(value["errorClass"], serde_json::to_value(class).unwrap())
                }
                None => assert!(value.get("errorClass").is_none()),
            }
        }
        assert!(
            serde_json::to_value(CommandAckMessage::accepted("fetch".into()))
                .unwrap()
                .get("errorClass")
                .is_none()
        );
    }

    #[test]
    fn spawn_failed_repository_attribution_is_optional_and_replayed() {
        let signal = Signal::SpawnFailed {
            failed_repo_url: Some("https://github.com/o/r".into()),
            agent_id: AgentId::new("42"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(30)),
            error: "rejected".into(),
            error_class: Some(crate::types::ErrorClass::AuthRejected),
        };
        let value = serde_json::to_value(signal_to_wire(&signal)).unwrap();
        assert_eq!(value["failedRepoUrl"], "https://github.com/o/r");
        let decoded: WireSignal = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), value);
        let mut legacy = value;
        legacy.as_object_mut().unwrap().remove("failedRepoUrl");
        let decoded: WireSignal = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), legacy);
    }

    #[test]
    fn command_ack_rejected() {
        let ack = CommandAckMessage::rejected("cmd-456".into(), "agent not found".into());
        let json = serde_json::to_value(&ack).unwrap();
        assert_eq!(json["accepted"], false);
        assert_eq!(json["error"], "agent not found");
    }

    #[test]
    fn deserialize_spawn_agent_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "SpawnAgent", "taskId": "1",
                "agentId": "42",
                "executionGeneration": 7,
                "spawnIncarnationId": "00000000-0000-4000-8000-000000000007",
                "adapterType": "claude",
                "config": {
                    "model": "sonnet",
                    "effort": "high",
                    "extraArgs": ["--no-color"],
                    "env": {"FOO": "bar"},
                    "harnessSettings": {
                        "env": {"EXAMPLE": "on"},
                        "args": ["--verbose"],
                        "native": {"theme": "dark"},
                        "options": {"workflows": false, "commitAttribution": false}
                    },
                    "sealedEnv": {},
                    "guardrailPolicy": {"commandPrefixes": []},
                    "inactivityIdleSecs": 300,
                    "autoCompactTokens": 300000
                },
                "mcpConfig": {"mcpConfigRevision":1,
                    "servers": {
                        "unc": {
                            "url": "http://localhost:3000/mcp",
                            "headers": {"Authorization": "Bearer tok"}
                        },
                        "linear": {
                            "url": "http://localhost:3000/api/mcp-proxy/srv_linear1"
                        }
                    }
                },
                "gitConfig": {
                    "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
                    "legacyPark": {
                        "frozenRepoUrl":"https://github.com/owner/repo",
                        "runtimeId":"01ARZ3NDEKTSV4RRFFQ69G5FAV",
                        "executionGeneration":7,
                        "spawnIncarnationId":"00000000-0000-4000-8000-000000000006",
                        "worktreePath":"/repos/worktrees/github.com-owner-repo/42",
                        "publishedHeads":[]
                    },
                    "authScheme": "github_token", "gitToken": "ghp_test123",
                    "worktree": {
                        "type": "Branch",
                        "parentBranch": "main",
                        "branch": "unc/fix-login"
                    }
                },
                "projectSlug": "unc",
                "files": [],
                "initialPrompt": "Hello agent",
                "sessionId": "25da3d7b-356e-4b2e-9599-415c772ad093"
            }
        }"#;
        let mut wake: serde_json::Value = serde_json::from_str(raw).unwrap();
        wake["command"]["executionGeneration"] = 8.into();
        let git = &mut wake["command"]["gitConfig"];
        git["assignedBranchOnly"] = true.into();
        git["legacyPark"]["localBranch"] = serde_json::json!({"branch":"unc/fix-login"});
        git["legacyPark"]["wakeGeneration"] = 8.into();
        let parse = |value: &serde_json::Value| {
            wire_command_to_command(decode_message(&value.to_string()).unwrap().command)
        };
        assert!(
            matches!(parse(&wake),Ok(Command::SpawnAgent{spawn,..}) if spawn.assigned_branch_only)
        );
        wake["command"]["executionGeneration"] = 9.into();
        assert!(parse(&wake).is_err());
        wake["command"]["gitConfig"]["legacyPark"]["wakeGeneration"] = 9.into();
        assert!(parse(&wake).is_err());
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        validate_protocol_compatibility(&msg).unwrap();
        assert_eq!(msg.v, PROTOCOL_VERSION);
        assert_eq!(msg.kind, "command");
        assert_eq!(msg.command_id, "01ARZ3NDEKTSV4RRFFQ69G5FAV");

        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::SpawnAgent {
                agent_id,
                adapter,
                spawn,
                mcp,
                git,
                initial_prompt,
                session_id,
                fork_from,
                project_slug,
                files,
                ..
            } => {
                assert_eq!(project_slug, "unc");
                assert!(files.is_empty());
                assert_eq!(agent_id.0, "42");
                assert_eq!(adapter, "claude");
                assert_eq!(spawn.model, "sonnet");
                assert_eq!(spawn.legacy_park.as_ref().unwrap().execution_generation, 7);
                assert_eq!(spawn.execution_generation, Some(7));
                assert_eq!(
                    spawn.spawn_incarnation_id,
                    Some(uuid::Uuid::parse_str("00000000-0000-4000-8000-000000000007").unwrap())
                );
                assert_eq!(spawn.effort.as_deref(), Some("high"));
                assert_eq!(spawn.working_dir, PathBuf::from("."));
                assert_eq!(spawn.extra_args, vec!["--no-color"]);
                assert_eq!(spawn.env.get("FOO").unwrap(), "bar");
                assert_eq!(spawn.harness_settings.env.get("EXAMPLE").unwrap(), "on");
                assert_eq!(spawn.harness_settings.args, vec!["--verbose"]);
                assert!(!spawn.harness_settings.option("commitAttribution", true));
                assert_eq!(spawn.inactivity_idle_secs, 300);
                assert_eq!(mcp.servers.len(), 2);
                let unc_entry = mcp.servers.get("unc").unwrap();
                assert_eq!(unc_entry.url, "http://localhost:3000/mcp");
                assert_eq!(
                    unc_entry.headers.get("Authorization").unwrap(),
                    "Bearer tok"
                );
                // Custom servers arrive keyed by alias with a `/api/mcp-proxy/<id>`
                // path and NO headers (the runtime routes them through the local
                // proxy, which injects the bearer).
                let custom_entry = mcp.servers.get("linear").unwrap();
                assert_eq!(
                    custom_entry.url,
                    "http://localhost:3000/api/mcp-proxy/srv_linear1"
                );
                assert!(custom_entry.headers.is_empty());
                let gc = git.unwrap();
                assert_eq!(gc.repo_url, "https://github.com/owner/repo");
                assert_eq!(gc.git_token, "ghp_test123");
                match gc.worktree {
                    WorktreeKind::Branch {
                        parent_branch,
                        branch,
                        local_start_point,
                        preserve_existing_branch,
                        expected_parent_sha,
                        ..
                    } => {
                        assert_eq!(parent_branch, "main");
                        assert_eq!(branch, "unc/fix-login");
                        assert!(!local_start_point, "should default to false when absent");
                        assert!(!preserve_existing_branch, "preservation defaults to false");
                        assert!(
                            expected_parent_sha.is_none(),
                            "expectedParentSha should default to None when absent"
                        );
                    }
                    _ => panic!("expected Branch worktree kind"),
                }
                assert_eq!(initial_prompt.unwrap(), "Hello agent");
                assert_eq!(session_id.unwrap(), "25da3d7b-356e-4b2e-9599-415c772ad093");
                assert!(fork_from.is_none(), "expected no fork_from");
            }
            _ => panic!("expected SpawnAgent"),
        }
    }

    #[test]
    fn preserve_existing_branch_roundtrips_without_local_parent_selection() {
        for preserve in [false, true] {
            let command = branch_spawn_command(serde_json::json!({
                "type": "Branch", "parentBranch": "release", "branch": "goal/coordinator",
                "preserveExistingBranch": preserve
            }))
            .unwrap();
            let Command::SpawnAgent { git: Some(git), .. } = command else {
                panic!("expected git-backed spawn");
            };
            let WorktreeKind::Branch {
                parent_branch,
                preserve_existing_branch,
                local_start_point,
                ..
            } = git.worktree
            else {
                panic!("expected branch");
            };
            assert_eq!(parent_branch, "release");
            assert_eq!(preserve_existing_branch, preserve);
            assert!(!local_start_point);
        }
    }

    #[test]
    fn remote_head_branch_fields_and_sha_validation() {
        for sha in ["Ab".repeat(20), "aB".repeat(32)] {
            for adopt in [false, true] {
                let mut branch = serde_json::json!({"type":"Branch", "parentBranch":"main", "branch":"feature/x", "refuseEviction":true});
                if adopt {
                    branch["adoptRemoteHead"] = true.into();
                    branch["adoptLocalExpectedSha"] = sha.clone().into();
                } else {
                    branch["expectedRemoteHeadSha"] = sha.clone().into();
                }
                let Command::SpawnAgent { git: Some(git), .. } =
                    branch_spawn_command(branch).unwrap()
                else {
                    panic!("spawn")
                };
                let WorktreeKind::Branch {
                    expected_remote_head_sha,
                    adopt_remote_head,
                    adopt_local_expected_sha,
                    refuse_eviction,
                    ..
                } = git.worktree
                else {
                    panic!("branch")
                };
                assert!(refuse_eviction);
                assert_eq!(adopt_remote_head, adopt);
                assert_eq!(expected_remote_head_sha, (!adopt).then(|| sha.clone()));
                assert_eq!(adopt_local_expected_sha, adopt.then(|| sha.clone()));
            }
        }
        for field in ["expectedRemoteHeadSha", "adoptLocalExpectedSha"] {
            for bad in [
                "".into(),
                "0".repeat(40),
                "0".repeat(64),
                "g".repeat(40),
                "a".repeat(39),
                "a".repeat(65),
            ] {
                let mut branch = serde_json::json!({"type":"Branch", "parentBranch":"main", "branch":"feature/x"});
                branch[field] = bad.into();
                assert!(branch_spawn_command(branch).unwrap_err().contains(field));
            }
        }
    }

    #[test]
    fn remote_head_push_fields_validate_for_both_transports() {
        for ssh in [false, true] {
            for sha in [
                "A".repeat(40),
                "b".repeat(64),
                "0".repeat(40),
                "no-sha".into(),
            ] {
                let mut value = serde_json::json!({"type":if ssh {"GitPushSsh"} else {"GitPush"}, "agentId":"42", "repoUrl":"https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "branch":"feature/x", "pushId":"remote-head", "prePushHookTimeoutSecs":60, "expectedRemoteHeadSha":sha, "credentialExpiresAt":null});
                if ssh {
                    value["sshPrivateKey"] = "key".into();
                    value["taskId"] = "1".into();
                    value["expectedExecutionGeneration"] = 7.into();
                    value["expectedSpawnIncarnationId"] = test_uuid(7).to_string().into();
                    value["worktreePath"] = "/workspace/42".into();
                } else {
                    value["gitToken"] = "token".into();
                    value["authScheme"] = "github_token".into();
                }
                let result = wire_command_to_command(decode_command(value).unwrap());
                if sha.starts_with('A') || sha.starts_with('b') {
                    match result.unwrap() {
                        Command::GitPush {
                            expected_remote_head_sha,
                            ..
                        }
                        | Command::GitPushSsh {
                            expected_remote_head_sha,
                            ..
                        } => assert_eq!(expected_remote_head_sha.as_deref(), Some(sha.as_str())),
                        _ => panic!("push"),
                    }
                } else {
                    assert!(result.unwrap_err().contains("expectedRemoteHeadSha"));
                }
            }
        }
    }

    #[test]
    fn remote_head_push_proof_fields_validate_for_both_transports() {
        for ssh in [false, true] {
            for (proof, lease, valid) in [
                ("A".repeat(40), true, true),
                ("b".repeat(64), true, false),
                ("0".repeat(40), true, false),
                ("f".repeat(39), true, false),
                ("z".repeat(40), true, false),
                ("c".repeat(40), false, false),
            ] {
                let mut value = serde_json::json!({"type":if ssh {"GitPushSsh"} else {"GitPush"}, "agentId":"42", "repoUrl":"https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "branch":"feature", "pushId":"proof", "prePushHookTimeoutSecs":60, "credentialExpiresAt":null, "alreadyLandedProofSha":proof});
                if lease {
                    value["expectedRemoteHeadSha"] = "d".repeat(40).into();
                }
                if ssh {
                    value["sshPrivateKey"] = "key".into();
                    value["taskId"] = "1".into();
                    value["expectedExecutionGeneration"] = 7.into();
                    value["expectedSpawnIncarnationId"] = test_uuid(7).to_string().into();
                    value["worktreePath"] = "/workspace/42".into();
                } else {
                    value["gitToken"] = "token".into();
                    value["authScheme"] = "github_token".into();
                }
                let result = wire_command_to_command(decode_command(value).unwrap());
                if valid {
                    match result.unwrap() {
                        Command::GitPush {
                            already_landed_proof_sha,
                            ..
                        }
                        | Command::GitPushSsh {
                            already_landed_proof_sha,
                            ..
                        } => assert_eq!(already_landed_proof_sha.as_deref(), Some(proof.as_str())),
                        _ => panic!("push"),
                    }
                } else {
                    assert!(result.unwrap_err().contains("alreadyLandedProofSha"));
                }
            }
        }
    }

    #[test]
    fn start_point_sha_wire_validation() {
        for sha in ["AB".repeat(20), "AB".repeat(32)] {
            let command = branch_spawn_command(serde_json::json!({
                "type": "Branch", "parentBranch": "main", "branch": "replacement",
                "startPointSha": sha
            }))
            .unwrap();
            let Command::SpawnAgent { git: Some(git), .. } = command else {
                panic!()
            };
            let WorktreeKind::Branch {
                start_point_sha,
                local_start_point,
                ..
            } = git.worktree
            else {
                panic!()
            };
            assert_eq!(start_point_sha.as_deref(), Some(sha.as_str()));
            assert!(!local_start_point);
        }
        for sha in [
            "0".repeat(40),
            "0".repeat(64),
            "a".repeat(39),
            "a".repeat(41),
            "a".repeat(63),
            "a".repeat(65),
            "g".repeat(40),
            "HEAD".into(),
        ] {
            assert!(branch_spawn_command(serde_json::json!({
                "type": "Branch", "parentBranch": "main", "branch": "replacement",
                "startPointSha": sha
            }))
            .unwrap_err()
            .contains("startPointSha"));
        }
        let command = branch_spawn_command(serde_json::json!({
            "type": "Branch", "parentBranch": "main", "branch": "ordinary"
        }))
        .unwrap();
        let Command::SpawnAgent { git: Some(git), .. } = command else {
            panic!()
        };
        assert!(matches!(
            git.worktree,
            WorktreeKind::Branch {
                start_point_sha: None,
                ..
            }
        ));
    }

    #[test]
    fn expected_parent_sha_accepts_sha1_and_sha256_without_rewriting() {
        for expected in [
            "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
            "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
        ] {
            let command = branch_spawn_command(serde_json::json!({
                "type": "Branch",
                "parentBranch": "goal/source",
                "branch": "goal/replacement",
                "localStartPoint": true,
                "expectedParentSha": expected
            }))
            .unwrap();
            let Command::SpawnAgent { git: Some(git), .. } = command else {
                panic!("expected git-backed SpawnAgent");
            };
            let WorktreeKind::Branch {
                local_start_point,
                preserve_existing_branch,
                expected_parent_sha,
                ..
            } = git.worktree
            else {
                panic!("expected Branch worktree");
            };
            assert!(local_start_point);
            assert!(!preserve_existing_branch);
            assert_eq!(expected_parent_sha.as_deref(), Some(expected));
        }
    }

    #[test]
    fn expected_parent_sha_rejects_non_hex_and_wrong_lengths() {
        for invalid in [
            "abcdef0123456789abcdef0123456789abcdef0",
            "abcdef0123456789abcdef0123456789abcdef012",
            "gbcdef0123456789abcdef0123456789abcdef01",
            "abcdef0123456789abcdef0123456789abcdef0123456789abcdef012345678",
            "abcdef0123456789abcdef0123456789abcdef0123456789abcdef01234567890",
        ] {
            let error = branch_spawn_command(serde_json::json!({
                "type": "Branch",
                "parentBranch": "goal/source",
                "branch": "goal/replacement",
                "localStartPoint": true,
                "expectedParentSha": invalid
            }))
            .unwrap_err();
            assert_eq!(
                error,
                "expectedParentSha must be exactly 40 or 64 ASCII hex characters"
            );
        }
    }

    #[test]
    fn review_head_sha_parses_on_branch_send_input_and_checkout() {
        let sha = "abcdef0123456789abcdef0123456789abcdef01";
        let spawn = branch_spawn_command(serde_json::json!({
            "type": "Branch",
            "parentBranch": "main",
            "branch": "unc/task-1/validator",
            "reviewHeadSha": sha
        }))
        .unwrap();
        let Command::SpawnAgent { git: Some(git), .. } = spawn else {
            panic!("expected SpawnAgent with git");
        };
        let WorktreeKind::Branch {
            review_head_sha, ..
        } = git.worktree
        else {
            panic!("expected Branch");
        };
        assert_eq!(review_head_sha.as_deref(), Some(sha));

        let incarnation = "00000000-0000-4000-8000-000000000007";
        let send = wire_command_to_command(
            decode_command(serde_json::json!({
                "type": "SendInput", "agentId": "7", "text": "review",
                "expectedExecutionGeneration": 3,
                "expectedSpawnIncarnationId": incarnation,
                "reviewHeadSha": sha
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(
            matches!(send, Command::SendInput { review_head_sha: Some(ref s), .. } if s == sha)
        );

        let checkout = wire_command_to_command(
            decode_command(serde_json::json!({
                "type": "CheckoutReviewHead", "agentId": "7", "sha": sha,
                "expectedExecutionGeneration": 3,
                "expectedSpawnIncarnationId": incarnation
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(matches!(
            checkout,
            Command::CheckoutReviewHead { ref sha, expected_execution_generation: 3, .. }
                if sha == "abcdef0123456789abcdef0123456789abcdef01"
        ));

        for invalid in ["abc", "0000000000000000000000000000000000000000"] {
            assert!(branch_spawn_command(serde_json::json!({
                "type": "Branch", "parentBranch": "main", "branch": "b",
                "reviewHeadSha": invalid
            }))
            .is_err());
            assert!(wire_command_to_command(
                decode_command(serde_json::json!({
                    "type": "CheckoutReviewHead", "agentId": "7", "sha": invalid,
                    "expectedExecutionGeneration": 3,
                    "expectedSpawnIncarnationId": incarnation
                }))
                .unwrap(),
            )
            .is_err());
        }
    }

    #[test]
    fn deserialize_spawn_agent_files() {
        let raw = serde_json::json!({
            "v": PROTOCOL_VERSION,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
                "agentId": "42",
                "adapterType": "claude",
                "config": {"model": "sonnet", "extraArgs": [], "env": {}, "sealedEnv":{},"guardrailPolicy":{"commandPrefixes":[]},"inactivityIdleSecs": 120, "autoCompactTokens": 300000},
                "mcpConfig": {"mcpConfigRevision":1,"servers": {}},
                "projectSlug": "unc",
                "files": [{"path": "unc/wireframe/schema.json", "content": "{}"}]
            }
        });
        let message: ControlPlaneMessage = serde_json::from_value(raw).unwrap();
        let command = wire_command_to_command(message.command).unwrap();
        let Command::SpawnAgent {
            project_slug,
            files,
            ..
        } = command
        else {
            panic!("expected spawn")
        };
        assert_eq!(project_slug, "unc");
        assert_eq!(files[0].path, "unc/wireframe/schema.json");
    }

    /// The control plane can only name a stream it still holds, so an
    /// undelivered `PtyStreamStop` leaves this runtime emitting `PtyOutput`
    /// nobody reads. `PtyStreamStopAll` is the whole recovery, and it is fenced
    /// on the execution it names — decode both here rather than leaning on the
    /// neighbouring variants' coverage.
    #[test]
    fn pty_stream_stop_all_decodes_with_its_execution_fence() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "PtyStreamStopAll",
                "agentId": "42",
                "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440000"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        validate_protocol_compatibility(&msg).unwrap();
        match wire_command_to_command(msg.command).unwrap() {
            Command::PtyStreamStopAll {
                agent_id,
                expected_execution_generation,
                expected_spawn_incarnation_id,
            } => {
                assert_eq!(agent_id.to_string(), "42");
                assert_eq!(expected_execution_generation, 7);
                assert_eq!(
                    expected_spawn_incarnation_id,
                    uuid::Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap()
                );
            }
            other => panic!("expected PtyStreamStopAll, got {other:?}"),
        }
    }

    /// No selected effort leaves the CLI's own default in effect.
    #[test]
    fn spawn_config_without_effort_field_decodes_to_none() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
                "agentId": "42",
                "adapterType": "claude",
                "config": {
                    "model": "sonnet",
                    "extraArgs": [],
                    "env": {},
                    "sealedEnv": {},
                    "guardrailPolicy": {"commandPrefixes": []},
                    "inactivityIdleSecs": 120,
                    "autoCompactTokens": 300000
                },
                "mcpConfig": {"mcpConfigRevision":1, "servers": {} },
                "projectSlug": "unc",
                "files": []
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::SpawnAgent { spawn, .. } => {
                assert_eq!(spawn.model, "sonnet");
                assert!(spawn.effort.is_none());
            }
            _ => panic!("expected SpawnAgent"),
        }
    }

    #[test]
    fn spawn_guardrail_policy_and_incarnation_round_trip_contract() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-policy",
            "command": {
                "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
                "agentId": "42",
                "adapterType": "claude",
                "spawnIncarnationId": "550e8400-e29b-41d4-a716-446655440000",
                "config": {
                    "model": "haiku",
                    "extraArgs": [],
                    "env": {},
                    "sealedEnv": {},
                    "inactivityIdleSecs": 120,
                    "autoCompactTokens": 300000,
                    "guardrailPolicy": {
                        "commandPrefixes": [["git", "status"], ["cargo", "test"]]
                    }
                },
                "mcpConfig": {"mcpConfigRevision":1, "servers": {} },
                "projectSlug": "unc",
                "files": []
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        validate_protocol_compatibility(&msg).unwrap();
        match wire_command_to_command(msg.command).unwrap() {
            Command::SpawnAgent { spawn, .. } => {
                assert_eq!(spawn.guardrail_policy.command_prefixes().len(), 2);
                assert_eq!(
                    spawn.guardrail_policy.command_prefixes()[0].canonical_command(),
                    "git status"
                );
                assert_eq!(
                    spawn.spawn_incarnation_id.unwrap().to_string(),
                    "550e8400-e29b-41d4-a716-446655440000"
                );
            }
            _ => panic!("expected SpawnAgent"),
        }
    }

    #[test]
    fn spawn_config_requires_an_explicit_sealed_env_and_guardrails() {
        let config = serde_json::json!({
            "model": "haiku", "extraArgs": [], "env": {}, "sealedEnv": {},
            "inactivityIdleSecs": 120, "autoCompactTokens": 300000,
            "guardrailPolicy": {"commandPrefixes": []}
        });
        let decoded: WireSpawnConfig = serde_json::from_value(config.clone()).unwrap();
        assert!(decoded.guardrail_policy.is_empty());
        assert!(decoded.sealed_env.is_empty());
        for field in ["sealedEnv", "guardrailPolicy"] {
            let mut missing = config.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<WireSpawnConfig>(missing).is_err());
            let mut null = config.clone();
            null[field] = serde_json::Value::Null;
            assert!(serde_json::from_value::<WireSpawnConfig>(null).is_err());
        }
        let mut missing_prefixes = config;
        missing_prefixes["guardrailPolicy"] = serde_json::json!({});
        assert!(serde_json::from_value::<WireSpawnConfig>(missing_prefixes).is_err());
    }

    #[test]
    fn changed_file_manifests_require_explicit_counts_including_zero() {
        let file = serde_json::json!({
            "path": "file.txt", "kind": "modified", "additions": 0, "deletions": 0
        });
        assert!(serde_json::from_value::<WireChangedFile>(file.clone()).is_ok());
        assert!(
            serde_json::from_value::<crate::worktree::monitor::CommitChangedFile>(file.clone())
                .is_ok()
        );
        for field in ["additions", "deletions"] {
            let mut missing = file.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<WireChangedFile>(missing.clone()).is_err());
            assert!(
                serde_json::from_value::<crate::worktree::monitor::CommitChangedFile>(missing)
                    .is_err()
            );
        }
    }

    #[test]
    fn malformed_and_overbound_guardrails_are_rejected_by_wire_serde() {
        let prefixes = (0..65)
            .map(|i| format!(r#"["cmd{i}"]"#))
            .collect::<Vec<_>>()
            .join(",");
        for policy in [
            r#"{"commandPrefixes":[["git status"]]}"#.to_string(),
            format!(r#"{{"commandPrefixes":[{prefixes}]}}"#),
            r#"{"commandPrefixes":[["git"],["git"]]}"#.to_string(),
        ] {
            let raw = format!(
                r#"{{"v":{PROTOCOL_VERSION},"kind":"command","commandId":"bad","command":{{
                    "type":"SpawnAgent", "taskId": "1", "executionGeneration": 0,"agentId":"42","adapterType":"claude",
                    "config":{{"model":"haiku","extraArgs":[],"env":{{}},"sealedEnv":{{}},"inactivityIdleSecs":1,"autoCompactTokens":300000,"guardrailPolicy":{policy}}},
                    "mcpConfig":{{"mcpConfigRevision":1,"servers":{{}}}}
                }}}}"#
            );
            assert!(serde_json::from_str::<ControlPlaneMessage>(&raw).is_err());
        }
    }

    #[test]
    fn old_protocol_cannot_silently_lose_populated_policy() {
        let make = |version| {
            format!(
                r#"{{"v":{version},"kind":"command","commandId":"policy","command":{{
                    "type":"SpawnAgent", "taskId": "1", "executionGeneration": 0,"agentId":"42","adapterType":"claude",
                    "spawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000",
                    "config":{{"model":"haiku","extraArgs":[],"env":{{}},"sealedEnv":{{}},"inactivityIdleSecs":1,"autoCompactTokens":300000,
                        "guardrailPolicy":{{"commandPrefixes":[["git","status"]]}}}},
                    "mcpConfig":{{"mcpConfigRevision":1,"servers":{{}}}},
                    "projectSlug":"unc","files":[]
                }}}}"#
            )
        };
        for version in 5..PROTOCOL_VERSION {
            let msg: ControlPlaneMessage = decode_message(&make(version)).unwrap();
            let error = validate_protocol_compatibility(&msg).unwrap_err();
            assert!(error.contains(&format!("v{version}")));
            assert!(error.contains(&format!("v{PROTOCOL_VERSION}")));
        }
        let current: ControlPlaneMessage = serde_json::from_str(&make(PROTOCOL_VERSION)).unwrap();
        validate_protocol_compatibility(&current).unwrap();
    }

    #[test]
    fn deserialize_cancel_queued_input_by_delivery_id() {
        let incarnation = test_uuid(31);
        let json = serde_json::json!({
            "type": "CancelQueuedInput",
            "agentId": "agent-1",
            "deliveryAttemptId": "attempt-1",
            "spawnIncarnationId": incarnation.to_string(),
        });
        let wire: WireCommand = decode_command(json.clone()).unwrap();
        assert!(
            matches!(wire_command_to_command(wire).unwrap(), Command::CancelQueuedInput {
            agent_id, delivery_attempt_id, spawn_incarnation_id,
        } if agent_id == AgentId::new("agent-1")
            && delivery_attempt_id == "attempt-1" && spawn_incarnation_id == incarnation)
        );
        let legacy = serde_json::json!({
            "type": "CancelQueuedInput", "agentId": "agent-1", "triggeringEventId": "event-1"
        });
        assert!(serde_json::from_value::<WireCommand>(legacy).is_err());
        let mut malformed = json;
        malformed["spawnIncarnationId"] = serde_json::json!("invalid");
        assert!(serde_json::from_value::<WireCommand>(malformed).is_err());
    }

    #[test]
    fn deserialize_send_input_command() {
        // Without triggeringEventId — field should default to None.
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-1",
            "command": {
                "type": "SendInput",
                "agentId": "7",
                "text": "do the thing",
                "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": "00000000-0000-4000-8000-000000000007"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::SendInput {
                agent_id,
                text,
                triggering_event_id,
                delivery_attempt_id,
                expected_execution_generation,
                expected_spawn_incarnation_id,
                review_head_sha,
            } => {
                assert!(review_head_sha.is_none());
                assert_eq!(agent_id.0, "7");
                assert_eq!(text, "do the thing");
                assert!(triggering_event_id.is_none());
                assert!(delivery_attempt_id.is_none());
                assert_eq!(expected_execution_generation, 7);
                assert_eq!(
                    expected_spawn_incarnation_id,
                    uuid::Uuid::parse_str("00000000-0000-4000-8000-000000000007").unwrap()
                );
            }
            _ => panic!("expected SendInput"),
        }

        // With triggeringEventId — field should round-trip correctly.
        let raw_with_id = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-1b",
            "command": {
                "type": "SendInput",
                "agentId": "7",
                "text": "do the thing",
                "triggeringEventId": "evt_01ABC",
                "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": "00000000-0000-4000-8000-000000000007"
            }
        }"#;
        let msg2: ControlPlaneMessage = decode_message(raw_with_id).unwrap();
        let cmd2 = wire_command_to_command(msg2.command).unwrap();
        match cmd2 {
            Command::SendInput {
                agent_id,
                text,
                triggering_event_id,
                delivery_attempt_id,
                expected_execution_generation,
                expected_spawn_incarnation_id,
                ..
            } => {
                assert_eq!(agent_id.0, "7");
                assert_eq!(text, "do the thing");
                assert_eq!(triggering_event_id.as_deref(), Some("evt_01ABC"));
                assert!(delivery_attempt_id.is_none());
                assert_eq!(expected_execution_generation, 7);
                assert_eq!(
                    expected_spawn_incarnation_id,
                    uuid::Uuid::parse_str("00000000-0000-4000-8000-000000000007").unwrap()
                );
            }
            _ => panic!("expected SendInput"),
        }
    }

    #[test]
    fn deserialize_compact_agent_command() {
        // The generation fence is optional on the wire — an omitted field must
        // deserialize as "unfenced", not fail.
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-c1",
            "command": {
                "type": "CompactAgent",
                "agentId": "9"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        match wire_command_to_command(msg.command).unwrap() {
            Command::CompactAgent {
                agent_id,
                expected_execution_generation,
            } => {
                assert_eq!(agent_id.0, "9");
                assert!(expected_execution_generation.is_none());
            }
            _ => panic!("expected CompactAgent"),
        }

        let raw_fenced = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-c2",
            "command": {
                "type": "CompactAgent",
                "agentId": "9",
                "expectedExecutionGeneration": 3
            }
        }"#;
        let msg2: ControlPlaneMessage = decode_message(raw_fenced).unwrap();
        match wire_command_to_command(msg2.command).unwrap() {
            Command::CompactAgent {
                agent_id,
                expected_execution_generation,
            } => {
                assert_eq!(agent_id.0, "9");
                assert_eq!(expected_execution_generation, Some(3));
            }
            _ => panic!("expected CompactAgent"),
        }
    }

    #[test]
    fn deserialize_stop_agent_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-2",
            "command": {
                "type": "StopAgent",
                "agentId": "7",
                "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440000"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::StopAgent {
                agent_id,
                reason,
                keep_worktree,
                expected_spawn_incarnation_id,
                ..
            } => {
                assert_eq!(agent_id.0, "7");
                assert!(reason.is_none());
                assert!(!keep_worktree);
                assert_eq!(
                    expected_spawn_incarnation_id,
                    Some(uuid::Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap())
                );
            }
            _ => panic!("expected StopAgent"),
        }
    }

    #[test]
    fn stop_agent_requires_exact_identity_on_the_wire() {
        let valid = serde_json::json!({
            "v": PROTOCOL_VERSION,
            "kind": "command",
            "commandId": "cmd-stop-identity",
            "command": {
                "type": "StopAgent",
                "agentId": "7",
                "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440000"
            }
        });
        for field in ["expectedExecutionGeneration", "expectedSpawnIncarnationId"] {
            let mut missing = valid.clone();
            missing["command"].as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<ControlPlaneMessage>(missing).is_err());
        }
        let mut malformed = valid;
        malformed["command"]["expectedSpawnIncarnationId"] = "not-a-uuid".into();
        assert!(serde_json::from_value::<ControlPlaneMessage>(malformed).is_err());
    }

    #[test]
    fn deserialize_authenticate_cli_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-3",
            "command": {
                "type": "AuthenticateCLI",
                "adapterType": "claude"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::AuthenticateCLI {
                adapter_type,
                credentials,
            } => {
                assert_eq!(adapter_type, "claude");
                assert!(credentials.is_none());
            }
            _ => panic!("expected AuthenticateCLI"),
        }
    }

    #[test]
    fn serialize_device_code_auth_required_signal() {
        let wire = signal_to_wire(&Signal::AuthRequired {
            adapter_type: "codex".into(),
            url: Some("https://auth.openai.com/codex/device".into()),
            needs_code: true,
            code: Some("1H7X-KFLBX".into()),
        });
        let json = serde_json::to_value(wire).unwrap();
        assert_eq!(json["type"], "AuthRequired");
        assert_eq!(json["needsCode"], true);
        assert_eq!(json["code"], "1H7X-KFLBX");
    }

    #[test]
    fn signal_agent_exited_null_fields() {
        let sig = WireSignal::AgentExited {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 1,
            agent_id: "42".into(),
            execution_generation: None,
            spawn_incarnation_id: Some("550e8400-e29b-41d4-a716-446655440000".into()),
            exit_code: None,
            signal: None,
            exit_reason: "error".into(),
        };
        let json = serde_json::to_value(&sig).unwrap();
        // exitCode and signal must be present as null (not skipped)
        assert_eq!(json["exitCode"], serde_json::Value::Null);
        assert_eq!(json["signal"], serde_json::Value::Null);
        assert_eq!(json["type"], "AgentExited");
        assert_eq!(json["agentId"], "42");
        assert_eq!(
            json["spawnIncarnationId"],
            "550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(json["exitReason"], "error");
    }

    #[test]
    fn signal_agent_exited_carries_execution_generation() {
        let sig = WireSignal::AgentExited {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 1,
            agent_id: "42".into(),
            execution_generation: Some(7),
            spawn_incarnation_id: None,
            exit_code: None,
            signal: None,
            exit_reason: "stopped".into(),
        };
        let json = serde_json::to_value(&sig).unwrap();
        assert_eq!(json["executionGeneration"], 7);
    }

    #[test]
    fn spawn_lifecycle_signals_carry_execution_generation() {
        let spawned = signal_to_wire(&Signal::AgentSpawned {
            checked_out_head_sha: None,
            agent_id: AgentId::new("42"),
            execution_generation: Some(7),
            spawn_incarnation_id: None,
            turn_epoch: None,
            pid: 123,
            worktree_name: None,
            worktree_path: None,
        });
        let failed = signal_to_wire(&Signal::SpawnFailed {
            failed_repo_url: None,
            error_class: Some(crate::types::ErrorClass::Permanent),
            agent_id: AgentId::new("42"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(32)),
            error: "boom".into(),
        });
        assert_eq!(
            serde_json::to_value(spawned).unwrap()["executionGeneration"],
            7
        );
        assert_eq!(
            serde_json::to_value(failed).unwrap()["executionGeneration"],
            7
        );
    }

    #[test]
    fn working_retrying_activity_wire_shape() {
        // `WireWorkingActivity` is adjacently tagged (`tag = "type", content =
        // "detail"`), so the struct variant's fields land under `detail`. The
        // control-plane `wireWorkingActivitySchema` must match this shape.
        let ws = agent_state_to_wire(&AgentState::Working(Some(WorkingActivity::Retrying {
            reason: "API error".into(),
            attempt: 7,
            max: Some(10),
        })));
        let json = serde_json::to_value(&ws).unwrap();
        assert_eq!(json["newState"], "working");
        assert_eq!(json["activity"]["type"], "retrying");
        assert_eq!(json["activity"]["detail"]["reason"], "API error");
        assert_eq!(json["activity"]["detail"]["attempt"], 7);
        assert_eq!(json["activity"]["detail"]["max"], 10);

        // `max` is omitted (not null) when the source reports no total budget.
        let ws2 = agent_state_to_wire(&AgentState::Working(Some(WorkingActivity::Retrying {
            reason: "rate_limit".into(),
            attempt: 2,
            max: None,
        })));
        let json2 = serde_json::to_value(&ws2).unwrap();
        assert_eq!(json2["activity"]["detail"]["attempt"], 2);
        assert!(json2["activity"]["detail"].get("max").is_none());
    }

    #[test]
    fn working_responding_activity_wire_shape() {
        let ws = agent_state_to_wire(&AgentState::Working(Some(WorkingActivity::Responding(
            "Still exploring: the inbound path".into(),
        ))));
        assert_eq!(
            serde_json::to_value(&ws).unwrap(),
            serde_json::json!({
                "newState": "working",
                "activity": { "type": "responding", "detail": "Still exploring: the inbound path" },
            })
        );
    }

    #[test]
    fn signal_agent_spawned_optional_worktree_path() {
        // With worktree_path
        let sig = WireSignal::AgentSpawned {
            checked_out_head_sha: None,
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 1,
            agent_id: "1".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            pid: 1234,
            worktree_path: Some("/repo/.wt/1".into()),
        };
        let json = serde_json::to_value(&sig).unwrap();
        assert_eq!(json["worktreePath"], "/repo/.wt/1");

        // Without worktree_path — field should be absent
        let sig2 = WireSignal::AgentSpawned {
            checked_out_head_sha: None,
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 2,
            agent_id: "2".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            pid: 5678,
            worktree_path: None,
        };
        let json2 = serde_json::to_value(&sig2).unwrap();
        assert!(json2.get("worktreePath").is_none());
    }

    #[test]
    fn error_type_is_a_closed_token_set() {
        // Every kind, exhaustively. Nothing a provider says can reach
        // `errorType`; the most a provider controls is `providerCode` and
        // `errorMessage`.
        let kinds = [
            AgentErrorKind::Overloaded,
            AgentErrorKind::RateLimited,
            AgentErrorKind::QuotaExceeded(None),
            AgentErrorKind::AuthFailure,
            AgentErrorKind::Network,
            AgentErrorKind::ContextExhausted,
            AgentErrorKind::InsufficientCredits,
            AgentErrorKind::PolicyRefusal,
            AgentErrorKind::PermissionPrompt,
            AgentErrorKind::Unknown,
        ];
        let mut seen = std::collections::BTreeSet::new();
        for kind in kinds {
            let state = agent_state_to_wire(&AgentState::Errored(AgentError {
                kind,
                // Hostile input on both detail fields.
                provider_code: Some("<script>".repeat(200)),
                message: Some("a whole response body ".repeat(500)),
            }));
            match &state {
                WireAgentState::Errored { error_type, .. } => {
                    assert!(
                        ERROR_TYPE_TOKENS.contains(&error_type.as_str()),
                        "errorType {error_type:?} is not in the closed set"
                    );
                    seen.insert(error_type.clone());
                }
                other => panic!("unexpected: {other:?}"),
            }
        }
        assert_eq!(seen.len(), ERROR_TYPE_TOKENS.len(), "every token covered");
    }

    #[test]
    fn provider_detail_is_capped_at_serialization() {
        // A provider handing back a whole 10 KB response body, and a code far
        // past anything a discriminant should be.
        let msg = "é".repeat(10_000);
        let code = "x".repeat(500);
        let state = agent_state_to_wire(&AgentState::Errored(AgentError {
            kind: AgentErrorKind::Unknown,
            provider_code: Some(code),
            message: Some(msg),
        }));
        match &state {
            WireAgentState::Errored {
                error_type,
                provider_code,
                error_message,
                ..
            } => {
                assert_eq!(error_type, "unknown", "errorType is never provider text");
                let m = error_message.as_deref().unwrap();
                assert_eq!(
                    m.chars().count(),
                    ERROR_MESSAGE_MAX_CHARS + 1,
                    "400 scalars plus the ellipsis"
                );
                assert!(m.ends_with('…'));
                let c = provider_code.as_deref().unwrap();
                assert!(
                    c.chars().count() <= PROVIDER_CODE_MAX_CHARS + 1,
                    "providerCode is {} scalars",
                    c.chars().count()
                );
                assert!(c.ends_with('…'));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// Detail that already fits is passed through untouched — the cap must not
    /// mangle an ordinary provider message.
    #[test]
    fn provider_detail_under_the_cap_is_untouched() {
        let state = agent_state_to_wire(&AgentState::Errored(AgentError {
            kind: AgentErrorKind::Overloaded,
            provider_code: Some("serverOverloaded".into()),
            message: Some("The model is overloaded.".into()),
        }));
        match &state {
            WireAgentState::Errored {
                provider_code,
                error_message,
                ..
            } => {
                assert_eq!(provider_code.as_deref(), Some("serverOverloaded"));
                assert_eq!(error_message.as_deref(), Some("The model is overloaded."));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// Rust caps by Unicode scalar, the control plane's Zod bounds count
    /// UTF-16 code units. An all-astral payload is the worst case: 2 units per
    /// scalar. Both fields must still fit the app's bounds, or a legal runtime
    /// frame would fail the app's parser and the transition would vanish.
    #[test]
    fn capped_detail_fits_the_app_utf16_bounds() {
        const APP_MESSAGE_MAX_UTF16: usize = 4096;
        const APP_CODE_MAX_UTF16: usize = 512;
        let state = agent_state_to_wire(&AgentState::Errored(AgentError {
            kind: AgentErrorKind::Unknown,
            provider_code: Some("🙂".repeat(1000)),
            message: Some("🙂".repeat(10_000)),
        }));
        match &state {
            WireAgentState::Errored {
                provider_code,
                error_message,
                ..
            } => {
                let msg_units: usize = error_message
                    .as_deref()
                    .unwrap()
                    .chars()
                    .map(char::len_utf16)
                    .sum();
                let code_units: usize = provider_code
                    .as_deref()
                    .unwrap()
                    .chars()
                    .map(char::len_utf16)
                    .sum();
                assert!(
                    msg_units <= APP_MESSAGE_MAX_UTF16,
                    "errorMessage is {msg_units} UTF-16 units, over the app bound"
                );
                assert!(
                    code_units <= APP_CODE_MAX_UTF16,
                    "providerCode is {code_units} UTF-16 units, over the app bound"
                );
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn signal_agent_state_changed_discriminated_union() {
        // Errored variant
        let sig = WireSignal::AgentStateChanged {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 1,
            agent_id: "42".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            state: WireAgentState::Errored {
                error_type: "rate_limited".into(),
                quota_reset_time: None,
                provider_code: None,
                error_message: None,
            },
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        let json = serde_json::to_value(&sig).unwrap();
        assert_eq!(json["state"]["newState"], "errored");
        assert_eq!(json["state"]["errorType"], "rate_limited");
        assert!(
            json["state"].get("quotaResetTime").is_none(),
            "quotaResetTime should be omitted for non-quota errors"
        );
        // The new detail fields must be OMITTED, not null, when absent: the
        // golden corpus asserts byte-for-byte equality with its fixture, so a
        // `null` here would force every existing entry to be regenerated.
        assert!(
            json["state"].get("providerCode").is_none(),
            "providerCode must be omitted when absent"
        );
        assert!(
            json["state"].get("errorMessage").is_none(),
            "errorMessage must be omitted when absent"
        );

        // Present when the provider gave detail.
        let with_detail = serde_json::to_value(WireAgentState::Errored {
            error_type: "overloaded".into(),
            quota_reset_time: None,
            provider_code: Some("serverOverloaded".into()),
            error_message: Some("the model is overloaded".into()),
        })
        .unwrap();
        assert_eq!(with_detail["providerCode"], "serverOverloaded");
        assert_eq!(with_detail["errorMessage"], "the model is overloaded");

        // Idle variant — no extra fields
        let sig2 = WireSignal::AgentStateChanged {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 2,
            agent_id: "42".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            state: WireAgentState::Idle,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        let json2 = serde_json::to_value(&sig2).unwrap();
        assert_eq!(json2["state"]["newState"], "idle");
        assert!(json2["state"].get("errorType").is_none());
        assert!(json2["state"].get("activity").is_none());

        // Working variant with activity
        let sig3 = WireSignal::AgentStateChanged {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 3,
            agent_id: "42".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            state: WireAgentState::Working {
                activity: Some(WireWorkingActivity::Subagent("Exploring codebase".into())),
            },
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        let json3 = serde_json::to_value(&sig3).unwrap();
        assert_eq!(json3["state"]["newState"], "working");
        assert_eq!(json3["state"]["activity"]["type"], "subagent");
        assert_eq!(json3["state"]["activity"]["detail"], "Exploring codebase");

        // Working variant without activity — field absent
        let sig4 = WireSignal::AgentStateChanged {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 4,
            agent_id: "42".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            state: WireAgentState::Working { activity: None },
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        let json4 = serde_json::to_value(&sig4).unwrap();
        assert_eq!(json4["state"]["newState"], "working");
        assert!(json4["state"].get("activity").is_none());

        // Working variant with Compacting activity — unit variant, no detail
        let sig5 = WireSignal::AgentStateChanged {
            stream_epoch: test_uuid(0xfeed),
            state_sequence: 5,
            agent_id: "42".into(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            state: WireAgentState::Working {
                activity: Some(WireWorkingActivity::Compacting),
            },
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        let json5 = serde_json::to_value(&sig5).unwrap();
        assert_eq!(json5["state"]["newState"], "working");
        assert_eq!(json5["state"]["activity"]["type"], "compacting");
        assert!(
            json5["state"]["activity"].get("detail").is_none(),
            "compacting should have no detail field"
        );
    }

    /// An errored agent's snapshot carries the error it published, with the
    /// same tokens as `WireAgentState::Errored`, so a kind that changed while
    /// the socket was down reaches reconnect reconciliation. Any other state
    /// omits all four keys.
    #[test]
    fn active_agent_snapshot_carries_the_error_of_an_errored_agent() {
        let rec = AgentRecord {
            id: AgentId::new("42"),
            execution_generation: Some(9),
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "claude".into(),
            state: crate::types::AgentState::Errored(crate::types::AgentError {
                kind: AgentErrorKind::QuotaExceeded(Some(
                    chrono::DateTime::parse_from_rfc3339("2026-11-26T12:00:00Z")
                        .unwrap()
                        .with_timezone(&chrono::Utc),
                )),
                provider_code: Some("quota_live".into()),
                message: Some("limit reached".into()),
            }),
            pid: Some(1234),
            worktree_name: None,
            worktree_path: None,
            last_activity: std::time::SystemTime::now(),
        };
        let json = serde_json::to_value(agent_record_to_snapshot(&rec)).unwrap();
        assert_eq!(json["state"], "errored");
        assert_eq!(json["errorType"], "quota_exceeded");
        assert_eq!(json["quotaResetTime"], "2026-11-26T12:00:00Z");
        assert_eq!(json["providerCode"], "quota_live");
        assert_eq!(json["errorMessage"], "limit reached");

        let idle = AgentRecord {
            state: crate::types::AgentState::Idle,
            ..rec
        };
        let json = serde_json::to_value(agent_record_to_snapshot(&idle)).unwrap();
        for key in [
            "errorType",
            "quotaResetTime",
            "providerCode",
            "errorMessage",
        ] {
            assert!(json.get(key).is_none(), "{key} must be omitted for idle");
        }
    }

    /// `ActiveAgents` snapshots must carry the working-tree **path**. The
    /// control plane writes this field straight into `agents.worktreePath` on
    /// every reconnect reconciliation, and later issues `RemoveWorktree`
    /// against that column — so reporting the branch name here (as this used
    /// to) silently replaced a live path with a string that names no directory,
    /// and teardown became a permanent no-op.
    #[test]
    fn active_agent_snapshot_reports_the_worktree_path_not_the_branch() {
        let incarnation = uuid::Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap();
        let rec = AgentRecord {
            id: AgentId::new("42"),
            execution_generation: Some(9),
            spawn_incarnation_id: Some(incarnation),
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "claude".into(),
            state: crate::types::AgentState::Idle,
            pid: Some(1234),
            worktree_name: Some("unc/fix-login-5/coordinator".into()),
            worktree_path: Some(PathBuf::from("/repos/worktrees/github.com-o-r/42")),
            last_activity: std::time::SystemTime::now(),
        };
        let snap = agent_record_to_snapshot(&rec);
        assert_eq!(snap.execution_generation, Some(9));
        assert_eq!(
            snap.spawn_incarnation_id.as_deref(),
            Some("550e8400-e29b-41d4-a716-446655440000")
        );
        assert_eq!(
            snap.worktree_path.as_deref(),
            Some("/repos/worktrees/github.com-o-r/42")
        );

        // Repo-less/detached agents have no branch and must still report their
        // directory; an agent with no runtime-managed dir reports nothing.
        let scratch = AgentRecord {
            worktree_name: None,
            worktree_path: Some(PathBuf::from("/repos/agents/42/scratch")),
            ..rec.clone()
        };
        assert_eq!(
            agent_record_to_snapshot(&scratch).worktree_path.as_deref(),
            Some("/repos/agents/42/scratch")
        );
        let placeless = AgentRecord {
            worktree_path: None,
            ..rec
        };
        assert_eq!(agent_record_to_snapshot(&placeless).worktree_path, None);

        let agents = vec![agent_record_to_snapshot(&scratch)];
        let digest = active_agents_snapshot_digest(&agents);
        let json = serde_json::to_value(WireSignal::ActiveAgents {
            connection_id: test_uuid(6),
            stream_epoch: test_uuid(0xfeed),
            state_sequence_high_water: 0,
            snapshot_digest: digest.clone(),
            agents,
        })
        .unwrap();
        assert_eq!(json["connectionId"], test_uuid(6).to_string());
        assert_eq!(json["snapshotDigest"], digest.as_str());
        assert_eq!(
            json["agents"][0]["worktreePath"],
            "/repos/agents/42/scratch"
        );
    }

    #[test]
    fn signal_to_wire_conversion() {
        let signal = Signal::AgentSpawned {
            checked_out_head_sha: None,
            agent_id: AgentId::new("42"),
            execution_generation: Some(9),
            spawn_incarnation_id: Some(
                uuid::Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap(),
            ),
            turn_epoch: Some(7),
            pid: 1234,
            worktree_name: Some("task/42".into()),
            worktree_path: Some(PathBuf::from("/repo/.wt/42")),
        };
        let wire = signal_to_wire(&signal);
        match wire {
            WireSignal::AgentSpawned {
                stream_epoch: _,
                state_sequence: _,
                agent_id,
                execution_generation,
                pid,
                worktree_path,
                spawn_incarnation_id,
                turn_epoch,
                ..
            } => {
                assert_eq!(agent_id, "42");
                assert_eq!(execution_generation, Some(9));
                assert_eq!(pid, 1234);
                assert_eq!(worktree_path.unwrap(), "/repo/.wt/42");
                assert_eq!(
                    spawn_incarnation_id.as_deref(),
                    Some("550e8400-e29b-41d4-a716-446655440000")
                );
                assert_eq!(turn_epoch, Some(7));
            }
            _ => panic!("expected AgentSpawned"),
        }
    }

    #[test]
    fn worktree_changed_wire_marks_uncommitted_snapshot_semantics() {
        let wire = signal_to_wire(&Signal::WorktreeChanged {
            agent_id: AgentId::new("42"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(33)),
            observed_at: std::time::SystemTime::UNIX_EPOCH,
            dirty: true,
            changed_files: Vec::new(),
            summary_only: false,
            assigned_branch: Some("unc/t-1/coordinator".to_string()),
            assigned_branch_head: Some("a".repeat(40)),
        });
        let json = serde_json::to_value(&wire).unwrap();
        assert_eq!(json["uncommittedOnly"], true);
        assert_eq!(json["executionGeneration"], 7);
        assert_eq!(json["observedAt"], "1970-01-01T00:00:00.000Z");
        assert_eq!(json["stateSequence"], 1);
        assert!(json["streamEpoch"].is_string());
        // Asserted from a real `Signal`, not from the fixture: the fixture
        // generator rewrites an already-deserialized `WireSignal`, so it would
        // stay green with `signal_to_wire` dropping these two — and every
        // production observation would reach the control plane with no ref,
        // silently disabling repository Result invalidation.
        assert_eq!(json["assignedBranch"], "unc/t-1/coordinator");
        assert_eq!(json["assignedBranchHead"], "a".repeat(40));

        // A detached-HEAD worktree has no assigned branch: the keys are
        // OMITTED, never null, so the app's optional fields stay absent.
        let detached = signal_to_wire(&Signal::WorktreeChanged {
            agent_id: AgentId::new("42"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(33)),
            observed_at: std::time::SystemTime::UNIX_EPOCH,
            dirty: false,
            changed_files: Vec::new(),
            summary_only: false,
            assigned_branch: None,
            assigned_branch_head: None,
        });
        let detached_json = serde_json::to_value(&detached).unwrap();
        assert!(detached_json.get("assignedBranch").is_none());
        assert!(detached_json.get("assignedBranchHead").is_none());

        let mut unsupported = json;
        unsupported["uncommittedOnly"] = false.into();
        assert!(serde_json::from_value::<WireSignal>(unsupported.clone()).is_err());
        unsupported
            .as_object_mut()
            .unwrap()
            .remove("uncommittedOnly");
        assert!(serde_json::from_value::<WireSignal>(unsupported).is_err());
    }

    #[test]
    fn present_file_wire_command_round_trips_present_id() {
        let json = serde_json::json!({
            "type": "PresentFile", "uploadUrl":"http://localhost/upload", "maxBytes":1_073_741_824u64,
            "agentId": "42",
            "expectedExecutionGeneration": 7,
            "expectedSpawnIncarnationId": "550e8400-e29b-41d4-a716-446655440000",
            "path": "snippet.html",
            "title": "My Snippet",
            "presentId": "X",
        });
        let wire: WireCommand = decode_command(json).unwrap();
        let cmd = wire_command_to_command(wire).unwrap();
        match cmd {
            Command::PresentFile {
                agent_id,
                path,
                title,
                present_id,
                expected_execution_generation,
                expected_spawn_incarnation_id,
                upload_url,
                max_bytes,
            } => {
                assert_eq!(upload_url, "http://localhost/upload");
                assert_eq!(max_bytes, 1_073_741_824);
                assert_eq!(agent_id, AgentId::new("42"));
                assert_eq!(path, "snippet.html");
                assert_eq!(title, "My Snippet");
                assert_eq!(present_id, "X");
                assert_eq!(expected_execution_generation, 7);
                assert_eq!(
                    expected_spawn_incarnation_id,
                    uuid::Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap()
                );
            }
            _ => panic!("expected PresentFile"),
        }
    }

    #[test]
    fn runtime_io_commands_require_exact_execution_owner_fields() {
        let incarnation = "550e8400-e29b-41d4-a716-446655440000";
        for mut json in [
            serde_json::json!({
                "type": "RunDevServer", "agentId": "42", "devServerId": "d",
                "command": "true", "cwd": ".", "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": incarnation
            }),
            serde_json::json!({
                "type": "StopDevServer", "agentId": "42",
                "expectedExecutionGeneration": 7, "expectedSpawnIncarnationId": incarnation,
                "expectedDevServerId": "d"
            }),
            serde_json::json!({
                "type": "PresentFile", "uploadUrl":"http://localhost/upload", "maxBytes":1_073_741_824u64, "agentId": "42", "path": "a", "title": "a",
                "presentId": "p", "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": incarnation
            }),
        ] {
            serde_json::from_value::<WireCommand>(json.clone()).expect("exact fence decodes");
            json.as_object_mut()
                .unwrap()
                .remove("expectedExecutionGeneration");
            assert!(serde_json::from_value::<WireCommand>(json).is_err());
        }

        let stop_without_server_id = serde_json::json!({
            "type": "StopDevServer", "agentId": "42",
            "expectedExecutionGeneration": 7,
            "expectedSpawnIncarnationId": incarnation
        });
        assert!(serde_json::from_value::<WireCommand>(stop_without_server_id).is_err());
    }

    #[test]
    fn export_agent_session_wire_command_round_trips() {
        let json = serde_json::json!({
            "type": "ExportAgentSession",
            "agentId": "42",
            "adapter": "codex",
            "sessionId": "0198f4b2-test",
            "repoUrl": "https://example.com/o/repo",
            "exportId": "01JEXPORTULID",
            "eventsUrl": "https://cp.example/api/export/events?token=t",
            "uploadUrl": "https://cp.example/api/export/upload?token=t",
            "manifest": "{\"taskId\":7}",
        });
        let cmd = wire_command_to_command(serde_json::from_value(json).unwrap()).unwrap();
        match cmd {
            Command::ExportAgentSession {
                agent_id,
                adapter,
                session_id,
                repo_url,
                export_id,
                events_url,
                upload_url,
                manifest,
                ..
            } => {
                assert_eq!(agent_id, AgentId::new("42"));
                assert_eq!(adapter, "codex");
                assert_eq!(session_id.as_deref(), Some("0198f4b2-test"));
                assert_eq!(repo_url.as_deref(), Some("https://example.com/o/repo"));
                assert_eq!(export_id, "01JEXPORTULID");
                assert!(events_url.contains("token=t"));
                assert!(upload_url.contains("upload"));
                assert_eq!(manifest, "{\"taskId\":7}");
            }
            _ => panic!("expected ExportAgentSession"),
        }
    }

    /// A repo-less agent and an adapter with no session id: both nullable
    /// fields must decode as absent rather than being rejected.
    #[test]
    fn export_agent_session_accepts_null_session_and_repo() {
        let json = serde_json::json!({
            "type": "ExportAgentSession",
            "agentId": "43",
            "adapter": "opencode",
            "sessionId": null,
            "repoUrl": null,
            "exportId": "01JEXPORTULID2",
            "eventsUrl": "https://cp.example/e",
            "uploadUrl": "https://cp.example/u",
            "manifest": "{}",
        });
        let cmd = wire_command_to_command(serde_json::from_value(json).unwrap()).unwrap();
        match cmd {
            Command::ExportAgentSession {
                session_id,
                repo_url,
                ..
            } => {
                assert!(session_id.is_none());
                assert!(repo_url.is_none());
            }
            _ => panic!("expected ExportAgentSession"),
        }
    }

    #[test]
    fn purge_agent_session_wire_requires_exact_execution() {
        let json = serde_json::json!({
            "type": "PurgeAgentSession",
            "repoUrl": "http://example.com:80/o/repo",
            "agentId": "42",
            "taskId": "1",
            "expectedExecutionGeneration": 7,
            "expectedSpawnIncarnationId": "00000000-0000-4000-8000-000000000007",
            "worktreePath": "/legacy/worktree/42",
        });
        let convert =
            |value| decode_command(value).map(|cmd| wire_command_to_command(cmd).unwrap());
        for key in [
            "taskId",
            "expectedExecutionGeneration",
            "expectedSpawnIncarnationId",
        ] {
            let mut missing = json.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(convert(missing).is_err(), "{key}");
        }
        let Command::PurgeAgentSession {
            repo_url,
            verified_owner,
            agent_id,
            task_id,
            expected_execution_generation,
            expected_spawn_incarnation_id,
            worktree_path,
        } = convert(json.clone()).unwrap()
        else {
            panic!("expected PurgeAgentSession")
        };
        assert_eq!(repo_url.as_deref(), Some("http://example.com:80/o/repo"));
        assert!(verified_owner.is_none());
        assert_eq!(agent_id, AgentId::new("42"));
        assert_eq!(task_id, "1");
        assert_eq!(expected_execution_generation, 7);
        assert_eq!(
            expected_spawn_incarnation_id.to_string(),
            "00000000-0000-4000-8000-000000000007"
        );
        assert_eq!(worktree_path.as_deref(), Some("/legacy/worktree/42"));

        let mut scratch = json;
        scratch["repoUrl"] = serde_json::Value::Null;
        assert!(matches!(
            convert(scratch.clone()).unwrap(),
            Command::PurgeAgentSession { repo_url: None, .. }
        ));
        scratch.as_object_mut().unwrap().remove("repoUrl");
        assert!(matches!(
            convert(scratch).unwrap(),
            Command::PurgeAgentSession { repo_url: None, .. }
        ));
    }

    #[test]
    fn agent_artifact_signal_echoes_present_id_on_wire() {
        let signal = Signal::AgentArtifact {
            agent_id: AgentId::new("42"),
            execution_generation: Some(0),
            spawn_incarnation_id: Some(test_uuid(34)),
            filename: "snippet.html".into(),
            title: "My Snippet".into(),
            contents: "PGgxPmhpPC9oMT4=".into(),
            mime_type: "text/html".into(),
            present_id: "X".into(),
        };
        let wire = signal_to_wire(&signal);
        let json = serde_json::to_value(&wire).unwrap();
        assert_eq!(json["type"], "AgentArtifact");
        assert_eq!(json["presentId"], "X");

        match wire {
            WireSignal::AgentArtifact { present_id, .. } => {
                assert_eq!(present_id, "X");
            }
            _ => panic!("expected AgentArtifact"),
        }
    }

    #[test]
    fn agent_state_resource_sample_rejects_nonfinite_cpu_before_serializing() {
        for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.5] {
            let signal = Signal::AgentStateChanged {
                agent_id: AgentId::new("41"),
                execution_generation: Some(7),
                new_state: AgentState::Idle,
                spawn_incarnation_id: Some(test_uuid(5)),
                turn_epoch: Some(4),
                started_delivery_id: None,
                rss_bytes: Some(4096),
                cpu_percent: Some(value),
                resource_refresh: Some(true),
            };
            assert!(signal.validate_durable_execution_identity().is_err());
            let envelope = signal_to_wire(&signal).into_envelope(test_uuid(6));
            assert!(validate_signal_envelope(&envelope).is_err());
        }
    }

    #[test]
    fn agent_artifact_signal_requires_present_id() {
        let mut raw = serde_json::json!({
            "type": "AgentArtifact",
            "agentId": "42",
            "filename": "snippet.html",
            "title": "My Snippet",
            "contents": "PGgxPmhpPC9oMT4=",
            "mimeType": "text/html",
        });
        assert!(serde_json::from_value::<WireSignal>(raw.clone()).is_err());
        raw["presentId"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<WireSignal>(raw).is_err());
    }

    #[test]
    fn signal_to_wire_errored_state() {
        let signal = Signal::AgentStateChanged {
            agent_id: AgentId::new("7"),
            execution_generation: Some(7),
            new_state: AgentState::Errored(AgentError::kind_only(AgentErrorKind::RateLimited)),
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        let wire = signal_to_wire(&signal);
        match wire {
            WireSignal::AgentStateChanged {
                agent_id,
                execution_generation,
                state,
                ..
            } => {
                assert_eq!(agent_id, "7");
                assert_eq!(execution_generation, Some(7));
                match state {
                    WireAgentState::Errored { error_type, .. } => {
                        assert_eq!(error_type, "rate_limited");
                    }
                    _ => panic!("expected Errored state"),
                }
            }
            _ => panic!("expected AgentStateChanged"),
        }
    }

    #[test]
    fn active_agents_signal_serialization() {
        let agents = vec![ActiveAgentSnapshot {
            agent_id: "42".into(),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(38).to_string()),
            turn_epoch: Some(1),
            state: "working".into(),
            pid: Some(1234),
            worktree_path: Some("/repo/.wt/42".into()),
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            ..Default::default()
        }];
        let snapshot_digest = active_agents_snapshot_digest(&agents);
        let sig = WireSignal::ActiveAgents {
            connection_id: test_uuid(5),
            stream_epoch: test_uuid(0xfeed),
            state_sequence_high_water: 0,
            snapshot_digest: snapshot_digest.clone(),
            agents,
        };
        let json = serde_json::to_value(&sig).unwrap();
        assert_eq!(json["type"], "ActiveAgents");
        assert_eq!(json["connectionId"], test_uuid(5).to_string());
        assert_eq!(json["snapshotDigest"], snapshot_digest.as_str());
        assert_eq!(json["agents"][0]["agentId"], "42");
        assert_eq!(json["agents"][0]["executionGeneration"], 7);
        assert_eq!(json["agents"][0]["turnEpoch"], 1);
        assert_eq!(json["agents"][0]["state"], "working");
        assert_eq!(json["agents"][0]["pid"], 1234);
        assert_eq!(json["agents"][0]["worktreePath"], "/repo/.wt/42");

        let env = SignalEnvelope {
            emitted_at: None,
            ordinal: None,
            v: PROTOCOL_VERSION,
            kind: "signal".into(),
            signal_id: test_uuid(39),
            signal: serde_json::from_value(serde_json::json!({
                "type": "ActiveAgents",
                "connectionId": test_uuid(5),
                "streamEpoch": test_uuid(0xfeed),
                "stateSequenceHighWater": 0,
                "snapshotDigest": snapshot_digest,
                "agents": [{ "agentId": "42", "state": "idle" }]
            }))
            .unwrap(),
        };
        validate_signal_envelope(&env).unwrap();

        let malformed = SignalEnvelope {
            emitted_at: None,
            ordinal: None,
            v: PROTOCOL_VERSION,
            kind: "signal".into(),
            signal_id: test_uuid(40),
            signal: serde_json::from_value(serde_json::json!({
                "type": "ActiveAgents",
                "connectionId": test_uuid(5),
                "streamEpoch": test_uuid(0xfeed),
                "stateSequenceHighWater": 0,
                "snapshotDigest": "0".repeat(64),
                "agents": [{
                    "agentId": "42",
                    "executionGeneration": 7,
                    "state": "idle"
                }]
            }))
            .unwrap(),
        };
        assert_eq!(
            validate_signal_envelope(&malformed),
            Err("positive ActiveAgents executionGeneration requires spawnIncarnationId".into())
        );
    }

    fn digest_snapshot(agent_id: &str) -> ActiveAgentSnapshot {
        ActiveAgentSnapshot {
            agent_id: agent_id.into(),
            execution_generation: Some(7),
            spawn_incarnation_id: Some("550e8400-e29b-41d4-a716-446655440000".into()),
            turn_epoch: Some(9),
            state: "working".into(),
            pid: Some(1234),
            worktree_path: Some(format!("/repo/.wt/{agent_id}")),
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            ..Default::default()
        }
    }

    #[test]
    fn snapshot_digest_deserialization_validates_lowercase_sha256() {
        let valid = "0123456789abcdef".repeat(4);
        let parsed: SnapshotDigest = serde_json::from_value(serde_json::json!(valid)).unwrap();
        assert_eq!(parsed.as_str(), "0123456789abcdef".repeat(4));

        for invalid in [
            "A".repeat(64),
            "a".repeat(63),
            "a".repeat(65),
            format!("{}g", "a".repeat(63)),
        ] {
            assert!(serde_json::from_value::<SnapshotDigest>(serde_json::json!(invalid)).is_err());
        }
    }

    #[test]
    fn snapshot_digest_is_order_independent_and_field_sensitive() {
        let first = digest_snapshot("agent-b");
        let second = digest_snapshot("agent-a");
        let expected = active_agents_snapshot_digest(&[first.clone(), second.clone()]);
        assert_eq!(
            expected,
            active_agents_snapshot_digest(&[second.clone(), first.clone()])
        );

        let mut changed = first.clone();
        changed.agent_id = "agent-c".into();
        assert_ne!(
            expected,
            active_agents_snapshot_digest(&[changed, second.clone()])
        );
        let mut changed = first.clone();
        changed.state = "idle".into();
        assert_ne!(
            expected,
            active_agents_snapshot_digest(&[changed, second.clone()])
        );
        let mut changed = first.clone();
        changed.execution_generation = changed.execution_generation.map(|value| value + 1);
        assert_ne!(
            expected,
            active_agents_snapshot_digest(&[changed, second.clone()])
        );
        let mut changed = first;
        changed.spawn_incarnation_id = Some("550e8400-e29b-41d4-a716-446655440001".into());
        assert_ne!(expected, active_agents_snapshot_digest(&[changed, second]));
    }

    /// The two delivery-correlation arrays must actually be included in the
    /// digest — a snapshot carrying pending ids / dispositions must hash
    /// differently from an otherwise-identical one that doesn't. Also pins
    /// order-sensitivity (FIFO/ring order is meaningful, unlike the
    /// `agents`-level sort) and disposition-value-sensitivity.
    #[test]
    fn snapshot_digest_covers_pending_delivery_ids_and_dispositions() {
        let base = digest_snapshot("agent-a");
        let baseline = active_agents_snapshot_digest(std::slice::from_ref(&base));

        let mut with_pending = base.clone();
        with_pending.pending_delivery_ids = vec!["d1".to_string()];
        let with_pending_digest = active_agents_snapshot_digest(&[with_pending.clone()]);
        assert_ne!(
            baseline, with_pending_digest,
            "a non-empty pendingDeliveryIds must change the digest"
        );

        let mut reordered = base.clone();
        reordered.pending_delivery_ids = vec!["d2".to_string(), "d1".to_string()];
        let mut with_pending_two = with_pending.clone();
        with_pending_two.pending_delivery_ids = vec!["d1".to_string(), "d2".to_string()];
        assert_ne!(
            active_agents_snapshot_digest(&[with_pending_two]),
            active_agents_snapshot_digest(&[reordered]),
            "pendingDeliveryIds order must not be normalized away"
        );

        let mut with_disposition = base.clone();
        with_disposition.delivery_dispositions = vec![DeliveryDispositionWire {
            id: "d0".to_string(),
            disposition: DeliveryDispositionWireKind::Started,
        }];
        let with_disposition_digest = active_agents_snapshot_digest(&[with_disposition.clone()]);
        assert_ne!(
            baseline, with_disposition_digest,
            "a non-empty deliveryDispositions must change the digest"
        );
        assert_ne!(
            with_pending_digest, with_disposition_digest,
            "the two new arrays must not collide with each other"
        );

        let mut dropped = with_disposition;
        dropped.delivery_dispositions[0].disposition = DeliveryDispositionWireKind::Dropped;
        assert_ne!(
            with_disposition_digest,
            active_agents_snapshot_digest(&[dropped]),
            "Started vs Dropped must hash differently"
        );
    }

    #[test]
    fn empty_snapshot_digest_includes_stream_barrier() {
        let digest = active_agents_snapshot_digest(&[]);
        assert_eq!(
            digest.as_str(),
            "4a3e5e4422a33a6ace8b979ad1cc963e9111185508153ee8012adb320e15cc02"
        );
        assert_eq!(digest.as_str().len(), 64);
        assert!(digest
            .as_str()
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
    }

    #[test]
    fn snapshot_digest_vector_encodings_match_private_builder() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Vector {
            name: String,
            agents: Vec<ActiveAgentSnapshot>,
            stream_epoch: uuid::Uuid,
            state_sequence_high_water: u64,
            canonical_encoding: String,
        }

        let vectors: Vec<Vector> = serde_json::from_str(include_str!(
            "../tests/fixtures/snapshot_digest_vectors.json"
        ))
        .unwrap();
        for vector in vectors {
            assert_eq!(
                super::active_agents_snapshot_encoding(
                    &vector.agents,
                    vector.stream_epoch,
                    vector.state_sequence_high_water,
                ),
                vector.canonical_encoding,
                "canonical encoding drifted for vector {}",
                vector.name
            );
        }
    }

    #[test]
    fn deserialize_interrupt_agent_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-5",
            "command": {
                "type": "InterruptAgent",
                "agentId": "99"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::InterruptAgent { agent_id, .. } => {
                assert_eq!(agent_id.0, "99");
            }
            _ => panic!("expected InterruptAgent"),
        }
    }

    #[test]
    fn conditional_interrupt_carries_incarnation() {
        let make = |version| {
            format!(
                r#"{{"v":{version},"kind":"command","commandId":"interrupt","command":{{
                    "type":"InterruptAgent","agentId":"42",
                    "expectedSpawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000",
                    "expectedTurnEpoch":9
                }}}}"#
            )
        };
        let old: ControlPlaneMessage = serde_json::from_str(&make(9)).unwrap();
        assert!(validate_protocol_compatibility(&old).is_err());

        let future: ControlPlaneMessage =
            serde_json::from_str(&make(PROTOCOL_VERSION + 1)).unwrap();
        assert!(validate_protocol_compatibility(&future).is_err());

        let current: ControlPlaneMessage = serde_json::from_str(&make(PROTOCOL_VERSION)).unwrap();
        validate_protocol_compatibility(&current).unwrap();
        match wire_command_to_command(current.command).unwrap() {
            Command::InterruptAgent {
                expected_spawn_incarnation_id,
                expected_turn_epoch,
                ..
            } => {
                assert_eq!(
                    expected_spawn_incarnation_id.unwrap().to_string(),
                    "550e8400-e29b-41d4-a716-446655440000"
                );
                assert_eq!(expected_turn_epoch, Some(9));
            }
            _ => panic!("expected InterruptAgent"),
        }

        let missing_epoch: ControlPlaneMessage = serde_json::from_str(
            r#"{"v":37,"kind":"command","commandId":"interrupt","command":{"type":"InterruptAgent","agentId":"42","expectedSpawnIncarnationId":"550e8400-e29b-41d4-a716-446655440000"}}"#,
        )
        .unwrap();
        assert!(validate_protocol_compatibility(&missing_epoch).is_err());
        assert!(wire_command_to_command(missing_epoch.command).is_err());

        let noncanonical: ControlPlaneMessage = serde_json::from_str(
            r#"{"v":37,"kind":"command","commandId":"interrupt","command":{"type":"InterruptAgent","agentId":"42","expectedSpawnIncarnationId":"550E8400-E29B-41D4-A716-446655440000","expectedTurnEpoch":9}}"#,
        )
        .unwrap();
        assert!(validate_protocol_compatibility(&noncanonical)
            .unwrap_err()
            .contains("canonical UUID"));
    }

    #[test]
    fn state_signal_carries_live_interrupt_tuple() {
        let incarnation = uuid::Uuid::parse_str("550e8400-e29b-41d4-a716-446655440000").unwrap();
        let wire = signal_to_wire(&Signal::AgentStateChanged {
            agent_id: AgentId::new("42"),
            execution_generation: None,
            new_state: AgentState::Working(None),
            spawn_incarnation_id: Some(incarnation),
            turn_epoch: Some(11),
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        });
        let json = serde_json::to_value(wire).unwrap();
        assert_eq!(
            json["spawnIncarnationId"],
            "550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(json["turnEpoch"], 11);
    }

    #[test]
    fn signal_session_started_serialization() {
        let sig = WireSignal::SessionStarted {
            agent_id: "42".into(),
            execution_generation: Some(0),
            spawn_incarnation_id: Some(test_uuid(36).to_string()),
            session_id: "25da3d7b-356e-4b2e-9599-415c772ad093".into(),
            resumable: false,
            replaces_session_id: Some("old-session".into()),
        };
        let json = serde_json::to_value(&sig).unwrap();
        assert_eq!(json["type"], "SessionStarted");
        assert_eq!(json["agentId"], "42");
        assert_eq!(json["sessionId"], "25da3d7b-356e-4b2e-9599-415c772ad093");
        assert_eq!(json["resumable"], false);
        assert_eq!(json["replacesSessionId"], "old-session");
    }

    #[test]
    fn signal_session_started_roundtrip() {
        let sig = Signal::SessionStarted {
            agent_id: AgentId::new("7"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(test_uuid(37)),
            session_id: "ses_abc123".into(),
            resumable: true,
            replaces_session_id: None,
        };
        let wire = signal_to_wire(&sig);
        match wire {
            WireSignal::SessionStarted {
                agent_id,
                execution_generation,
                session_id,
                ..
            } => {
                assert_eq!(agent_id, "7");
                assert_eq!(execution_generation, Some(7));
                assert_eq!(session_id, "ses_abc123");
            }
            _ => panic!("expected SessionStarted"),
        }
    }

    #[test]
    fn spawn_agent_requires_explicit_generation_including_zero() {
        let mut command = serde_json::json!({
            "type": "SpawnAgent", "agentId": "1", "taskId": "1",
            "spawnIncarnationId": test_uuid(1),
            "executionGeneration": 0,
            "adapterType": "claude",
            "config": {"model":"sonnet","extraArgs":[],"env":{},"sealedEnv":{},"guardrailPolicy":{"commandPrefixes":[]},"inactivityIdleSecs":120,"autoCompactTokens":300000},
            "mcpConfig": {"mcpConfigRevision":1,"servers":{}},
            "projectSlug": "unc", "files": []
        });
        for generation in [0, 7] {
            command["executionGeneration"] = generation.into();
            let message: ControlPlaneMessage = serde_json::from_value(serde_json::json!({
                "v": PROTOCOL_VERSION, "kind":"command","commandId":"spawn","command":command,
            }))
            .unwrap();
            validate_protocol_compatibility(&message).unwrap();
            let Command::SpawnAgent { spawn, .. } =
                wire_command_to_command(message.command).unwrap()
            else {
                panic!("expected SpawnAgent");
            };
            assert_eq!(spawn.execution_generation, Some(generation));
        }
        command
            .as_object_mut()
            .unwrap()
            .remove("executionGeneration");
        assert!(serde_json::from_value::<WireCommand>(command.clone()).is_err());
        command["executionGeneration"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<WireCommand>(command).is_err());
    }

    #[test]
    fn deserialize_spawn_agent_without_session_id() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "SpawnAgent", "taskId": "1", "executionGeneration": 0,
                "agentId": "42",
                "adapterType": "claude",
                "config": {
                    "model": "sonnet",
                    "extraArgs": [],
                    "env": {},
                    "sealedEnv": {},
                    "guardrailPolicy": {"commandPrefixes": []},
                    "inactivityIdleSecs": 120,
                    "autoCompactTokens": 300000
                },
                "mcpConfig": {"mcpConfigRevision":1, "servers": {} },
                "projectSlug": "unc",
                "files": []
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::SpawnAgent { session_id, .. } => {
                assert!(session_id.is_none());
            }
            _ => panic!("expected SpawnAgent"),
        }
    }

    #[test]
    fn single_ref_fetch_validates_branch() {
        for branch in [
            "release/validation",
            "../bad",
            "main:*",
            " main",
            "main.lock",
        ] {
            let raw = serde_json::json!({
                "v": PROTOCOL_VERSION, "kind": "command", "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
                "command": {"type": "FetchRepo", "agentId": "42", "repoUrl": "https://example.com/repo", "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://example.com","repositoryId":"17"},
                    "gitToken": null, "authScheme": null, "branch": branch}
            });
            let msg: ControlPlaneMessage = decode_message(&raw.to_string()).unwrap();
            let command = wire_command_to_command(msg.command);
            if branch == "release/validation" {
                assert!(
                    matches!(command.unwrap(), Command::FetchRepo { branch: Some(value), .. } if value == branch)
                );
            } else {
                assert!(command.is_err());
            }
        }
    }

    #[test]
    fn bounded_fetch_validates_request_head() {
        for (number, sha, branch, valid) in [
            (3, "a".repeat(40), None, true),
            (0, "a".repeat(40), None, false),
            (3, "0".repeat(40), None, false),
            (3, "c".repeat(39), None, false),
            (3, "b".repeat(40), Some("main"), false),
        ] {
            let raw = serde_json::json!({"v":PROTOCOL_VERSION,"kind":"command","commandId":"fetch",
                "command":{"type":"FetchRepo","agentId":"1","repoUrl":"https://forge/repo", "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://forge","repositoryId":"17"},
                    "gitToken":null,"authScheme":null,"deadlineMs":1000,"branch":branch,"requestHead":{"number":number,"sha":sha}}});
            let msg: ControlPlaneMessage = decode_message(&raw.to_string()).unwrap();
            assert_eq!(wire_command_to_command(msg.command).is_ok(), valid);
        }
    }

    #[test]
    fn bounded_fetch_validates_deadline() {
        for deadline in [0_u64, 1_800_000_000_000, 9_007_199_254_740_992] {
            let raw = serde_json::json!({"v":PROTOCOL_VERSION,"kind":"command","commandId":"fetch",
                "command":{"type":"FetchRepo","agentId":"1","repoUrl":"https://forge/repo", "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://forge","repositoryId":"17"},
                    "gitToken":null,"authScheme":null,"deadlineMs":deadline}});
            let msg: ControlPlaneMessage = decode_message(&raw.to_string()).unwrap();
            let result = wire_command_to_command(msg.command);
            assert_eq!(result.is_ok(), deadline == 1_800_000_000_000);
        }
    }

    #[test]
    fn deserialize_fetch_repo_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "FetchRepo",
                "agentId": "42",
                "repoUrl": "https://example.com/owner/repo", "verifiedOwner": {"provider":"gitlab","forgeOrigin":"https://example.com","repositoryId":"17"},
                "authScheme": "gitlab_private_token", "gitToken": "token-xyz"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::FetchRepo {
                agent_id,
                repo_url,
                git_token,
                auth_scheme,
                branch,
                deadline_ms,
                ..
            } => {
                assert_eq!(branch, None);
                assert_eq!(deadline_ms, None);
                assert_eq!(
                    auth_scheme,
                    Some(crate::types::GitAuthScheme::GitlabPrivateToken)
                );
                assert_eq!(agent_id.to_string(), "42");
                assert_eq!(repo_url, "https://example.com/owner/repo");
                assert_eq!(git_token, "token-xyz");
            }
            _ => panic!("expected FetchRepo"),
        }
    }

    #[test]
    fn deserialize_git_push_ssh_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "GitPushSsh",
                "agentId": "42",
                "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "taskId":"1", "expectedExecutionGeneration":7, "expectedSpawnIncarnationId":"00000000-0000-4000-8000-000000000007", "worktreePath":"/workspace/42",
                "sshPrivateKey": "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n",
                "branch": "unc/feature/coordinator",
                "pushId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
                "prePushHookTimeoutSecs": 600
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::GitPushSsh {
                agent_id,
                repo_url,
                ssh_private_key,
                branch,
                push_id,
                pre_push_hook_timeout_secs,
                ..
            } => {
                assert_eq!(push_id, "01ARZ3NDEKTSV4RRFFQ69G5FAV");
                assert_eq!(pre_push_hook_timeout_secs, 600);
                assert_eq!(agent_id.to_string(), "42");
                assert_eq!(repo_url, "https://github.com/owner/repo");
                assert!(ssh_private_key.starts_with("-----BEGIN OPENSSH PRIVATE KEY-----"));
                assert_eq!(branch, "unc/feature/coordinator");
            }
            _ => panic!("expected GitPushSsh"),
        }
    }

    #[test]
    fn deserialize_git_push_command() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "command": {
                "type": "GitPush", "credentialExpiresAt": null,
                "agentId": "42",
                "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
                "authScheme": "github_token", "gitToken": "token-xyz",
                "branch": "unc/feature/coordinator",
                "pushId": "goal-push:01ARZ3NDEKTSV4RRFFQ69G5FAV:1",
                "prePushHookTimeoutSecs": 7200
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::GitPush {
                agent_id,
                repo_url,
                git_token,
                auth_scheme,
                branch,
                push_id,
                pre_push_hook_timeout_secs,
                merge_check_base,
                credential_expires_at,
                ..
            } => {
                assert_eq!(auth_scheme, Some(crate::types::GitAuthScheme::GithubToken));
                assert_eq!(credential_expires_at, None);
                assert_eq!(agent_id.to_string(), "42");
                assert_eq!(repo_url, "https://github.com/owner/repo");
                assert_eq!(git_token, "token-xyz");
                assert_eq!(branch, "unc/feature/coordinator");
                assert_eq!(push_id, "goal-push:01ARZ3NDEKTSV4RRFFQ69G5FAV:1");
                assert_eq!(pre_push_hook_timeout_secs, 7200);
                assert_eq!(merge_check_base, None);
            }
            _ => panic!("expected GitPush"),
        }
    }

    #[test]
    fn git_push_pinned_source_is_checked_separately() {
        let command = |source: &str| {
            let wire:WireCommand=decode_command(serde_json::json!({
          "type":"GitPush","agentId":"42","credentialExpiresAt":null,
          "repoUrl":"https://github.com/owner/repo","verifiedOwner":{"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
          "authScheme":"github_token","gitToken":"token","branch":"feature",
          "pushId":"result-push","prePushHookTimeoutSecs":600,
          "pinned":{"taskId":"task","worktreePath":"/test","expectedExecutionGeneration":2,
          "expectedSpawnIncarnationId":"12345678-1234-4123-a123-123456789012","sourceSha":source}
        })).unwrap();
            wire_command_to_command(wire)
        };
        assert!(matches!(
            command(&"a".repeat(40)).unwrap(),
            Command::GitPush {
                pinned: Some(_),
                expected_remote_head_sha: None,
                ..
            }
        ));
        assert!(command("abc").is_err());
    }

    #[test]
    fn git_push_merge_check_base_parses_and_rejects_invalid_names() {
        let command = |base: serde_json::Value| {
            let wire: WireCommand = decode_command(serde_json::json!({
                "type": "GitPush", "credentialExpiresAt": null,
                "agentId": "42",
                "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
                "authScheme": "github_token", "gitToken": "token",
                "branch": "unc/feature/coordinator",
                "pushId": "result-push",
                "prePushHookTimeoutSecs": 600,
                "mergeCheckBase": base
            }))
            .unwrap();
            wire_command_to_command(wire)
        };
        match command(serde_json::json!("release/2.0")).unwrap() {
            Command::GitPush {
                merge_check_base, ..
            } => assert_eq!(merge_check_base.as_deref(), Some("release/2.0")),
            _ => panic!("expected GitPush"),
        }
        match command(serde_json::Value::Null).unwrap() {
            Command::GitPush {
                merge_check_base, ..
            } => assert_eq!(merge_check_base, None),
            _ => panic!("expected GitPush"),
        }
        for bad in ["", "-main", "a..b", "main.lock", "with space"] {
            assert!(
                command(serde_json::json!(bad)).is_err(),
                "accepted mergeCheckBase {bad:?}"
            );
        }
    }

    #[test]
    fn git_push_finished_serializes_merge_conflict_only_when_set() {
        for merge_conflict in [false, true] {
            let wire = super::signal_to_wire(
                &Signal::GitPushFinished {
                    push_id: "result-push".into(),
                    branch: "feature".into(),
                    head_sha: None,
                    attempted_head_sha: None,
                    error: Some("conflict".into()),
                    error_class: Some(crate::types::ErrorClass::Permanent),
                    merge_conflict,
                },
                None,
            );
            let json = serde_json::to_value(&wire).unwrap();
            if merge_conflict {
                assert_eq!(json["mergeConflict"], true);
            } else {
                assert!(json.get("mergeConflict").is_none(), "{json}");
            }
            let back: WireSignal = serde_json::from_value(json).unwrap();
            match back {
                WireSignal::GitPushFinished {
                    merge_conflict: parsed,
                    ..
                } => assert_eq!(parsed, merge_conflict),
                _ => panic!("expected GitPushFinished"),
            }
        }
    }

    #[test]
    fn git_push_rejects_bad_push_id_and_hook_timeout() {
        for (push_id, timeout) in [
            ("", 600),
            ("has space", 600),
            ("../x/y", 600),
            ("ok", 0),
            ("ok", 7201),
        ] {
            let wire: WireCommand = decode_command(serde_json::json!({
                "type": "GitPush", "credentialExpiresAt": null,
                "agentId": "42",
                "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
                "authScheme": "github_token", "gitToken": "token",
                "branch": "main",
                "pushId": push_id,
                "prePushHookTimeoutSecs": timeout
            }))
            .unwrap();
            assert!(
                wire_command_to_command(wire).is_err(),
                "accepted pushId {push_id:?} timeout {timeout}"
            );
        }
        let long_id = "a".repeat(129);
        let wire: WireCommand = decode_command(serde_json::json!({
            "type": "GitPushSsh",
            "agentId": "42",
            "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "taskId":"1", "expectedExecutionGeneration":7, "expectedSpawnIncarnationId":"00000000-0000-4000-8000-000000000007", "worktreePath":"/workspace/42",
            "sshPrivateKey": "key",
            "branch": "main",
            "pushId": long_id,
            "prePushHookTimeoutSecs": 600
        }))
        .unwrap();
        assert!(wire_command_to_command(wire).is_err());
    }

    #[test]
    fn repository_commands_accept_legacy_and_exact_owner_shapes() {
        let incarnation = uuid::Uuid::new_v4();
        for command in [
            serde_json::json!({
                "type": "WorktreeStatus",
                "agentId": "42"
            }),
            serde_json::json!({
                "type": "GitPush", "credentialExpiresAt": null,
                "agentId": "42",
                "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
                "authScheme": "github_token", "gitToken": "token",
                "branch": "main",
                "pushId": "push-1",
                "prePushHookTimeoutSecs": 600
            }),
            serde_json::json!({
                "type": "WorktreeStatus",
                "agentId": "42",
                "expectedExecutionGeneration": 7,
                "expectedSpawnIncarnationId": incarnation,
                "includeStreamBarrier": true,
                "baseBranch": "main"
            }),
        ] {
            let wire: WireCommand = decode_command(command).unwrap();
            assert!(wire_command_to_command(wire).is_ok());
        }
        let wire: WireCommand = decode_command(serde_json::json!({
            "type": "WorktreeStatus",
            "agentId": "42",
            "baseBranch": "main"
        }))
        .unwrap();
        assert!(matches!(
            wire_command_to_command(wire),
            Ok(Command::WorktreeStatus { base_branch: Some(ref b), .. }) if b == "main"
        ));
    }

    #[test]
    fn worktree_status_rejects_partial_or_unowned_barrier_shapes() {
        for command in [
            serde_json::json!({
                "type": "WorktreeStatus",
                "agentId": "42",
                "expectedExecutionGeneration": 7
            }),
            serde_json::json!({
                "type": "WorktreeStatus",
                "agentId": "42",
                "includeStreamBarrier": true
            }),
        ] {
            let wire: WireCommand = decode_command(command).unwrap();
            assert!(wire_command_to_command(wire).is_err());
        }
    }

    #[test]
    fn git_push_ssh_log_redacts_key() {
        let cmd = Command::GitPushSsh {
            expected_remote_head_sha: None,
            already_landed_proof_sha: None,
            agent_id: AgentId::new("7".to_string()),
            repo_url: "https://github.com/owner/repo".to_string(),
            verified_owner: VerifiedRepoOwner {
                provider: crate::types::GitProviderKind::Github,
                forge_origin: "https://github.com".into(),
                repository_id: "17".into(),
            },
            task_id: "1".into(),
            expected_execution_generation: 7,
            expected_spawn_incarnation_id: test_uuid(7),
            worktree_path: "/workspace/7".into(),
            ssh_private_key: "SUPER-SECRET-KEY-BYTES".into(),
            branch: "unc/feature/coordinator".to_string(),
            push_id: "push-1".to_string(),
            pre_push_hook_timeout_secs: 600,
        };
        let log = cmd.to_log();
        assert!(!log.contains("SUPER-SECRET"), "log leaked key: {log}");
        assert!(
            log.contains("<redacted>"),
            "log missing redaction marker: {log}"
        );
        assert!(log.contains("github.com/owner/repo"));
        assert!(log.contains("unc/feature/coordinator"));
    }

    // ── PreviewService / StartPreviewTunnel wire round-trip ───────────────────

    #[test]
    fn preview_tunnel_commands_require_service() {
        for command in [
            serde_json::json!({"type":"StartPreviewTunnel","agentId":"1","tunnelId":"tun-1","token":"jwt"}),
            serde_json::json!({"type":"StopPreviewTunnel","agentId":"1","tunnelId":"tun-1"}),
        ] {
            assert!(serde_json::from_value::<WireCommand>(command).is_err());
        }
    }

    /// `"service": "playwright"` must parse as `PreviewService::Playwright`.
    #[test]
    fn start_preview_tunnel_service_playwright_parses() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-pt-2",
            "command": {
                "type": "StartPreviewTunnel",
                "agentId": "agent-xyz",
                "tunnelId": "tun-002",
                "token": "jwt.def",
                "service": "playwright"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::StartPreviewTunnel { service, .. } => {
                assert_eq!(
                    service,
                    crate::types::PreviewService::Playwright,
                    "service=playwright must parse as Playwright"
                );
            }
            _ => panic!("expected StartPreviewTunnel"),
        }
    }

    /// `"service": "dev-server"` must parse as `PreviewService::DevServer`.
    #[test]
    fn start_preview_tunnel_service_dev_server_explicit_parses() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-pt-3",
            "command": {
                "type": "StartPreviewTunnel",
                "agentId": "agent-xyz",
                "tunnelId": "tun-003",
                "token": "jwt.ghi",
                "service": "dev-server"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::StartPreviewTunnel { service, .. } => {
                assert_eq!(service, crate::types::PreviewService::DevServer);
            }
            _ => panic!("expected StartPreviewTunnel"),
        }
    }

    /// Stopping a dev-server tunnel must preserve its service.
    #[test]
    fn stop_preview_tunnel_service_dev_server_parses() {
        let raw = r#"{
            "v": 37,
            "kind": "command",
            "commandId": "cmd-pt-4",
            "command": {
                "type": "StopPreviewTunnel",
                "agentId": "agent-abc",
                "tunnelId": "tun-001",
                "service": "dev-server"
            }
        }"#;
        let msg: ControlPlaneMessage = decode_message(raw).unwrap();
        let cmd = wire_command_to_command(msg.command).unwrap();
        match cmd {
            Command::StopPreviewTunnel { service, .. } => {
                assert_eq!(service, crate::types::PreviewService::DevServer);
            }
            _ => panic!("expected StopPreviewTunnel"),
        }
    }

    /// `PreviewService` serialises to kebab-case values.
    #[test]
    fn preview_service_serializes_to_kebab_case() {
        let ds = serde_json::to_string(&crate::types::PreviewService::DevServer).unwrap();
        let pw = serde_json::to_string(&crate::types::PreviewService::Playwright).unwrap();
        assert_eq!(ds, r#""dev-server""#);
        assert_eq!(pw, r#""playwright""#);
    }

    #[test]
    fn list_worktrees_requires_bounded_page_size_and_cursor() {
        let parse = |page_size: usize, cursor: Option<String>| {
            let mut command = serde_json::json!({
                "type": "ListWorktrees",
                "includeSizes": false,
                "pageSize": page_size,
            });
            if let Some(cursor) = cursor {
                command["cursor"] = serde_json::Value::String(cursor);
            }
            let message: ControlPlaneMessage = serde_json::from_value(serde_json::json!({
                "v": PROTOCOL_VERSION,
                "kind": "command",
                "commandId": "list",
                "command": command,
            }))
            .unwrap();
            wire_command_to_command(message.command)
        };
        for invalid in [0, 513] {
            assert!(parse(invalid, None).unwrap_err().contains("pageSize"));
        }
        assert!(parse(1, None).is_ok());
        assert!(parse(512, None).is_ok());
        assert!(parse(1, Some("x".repeat(2049)))
            .unwrap_err()
            .contains("2048"));
    }

    #[test]
    fn list_worktrees_check_paths_are_bounded() {
        let parse = |paths: Vec<String>| {
            let command: WireCommand = serde_json::from_value(serde_json::json!({
                "type": "ListWorktrees", "pageSize": 1, "checkPaths": paths,
            }))
            .unwrap();
            wire_command_to_command(command)
        };
        assert!(parse(vec![]).is_err());
        assert!(parse(vec!["/path".to_owned(); 129]).is_err());
        assert!(parse(vec![String::new()]).is_err());
        assert!(parse(vec!["x".repeat(4097)]).is_err());
        assert!(matches!(parse(vec!["/path".to_owned()]).unwrap(),
            Command::ListWorktrees {check_paths: Some(paths), ..} if paths == vec!["/path"]));
    }

    #[test]
    fn browser_agent_commands_require_exact_execution_identity() {
        let base = serde_json::json!({
            "v": PROTOCOL_VERSION,
            "kind": "command",
            "commandId": "browser",
            "command": { "type": "PtyInput", "agentId": "1", "data": "eA==" },
        });
        assert!(serde_json::from_value::<ControlPlaneMessage>(base.clone()).is_err());
        let mut exact = base;
        exact["command"]["expectedExecutionGeneration"] = serde_json::json!(7);
        exact["command"]["expectedSpawnIncarnationId"] =
            serde_json::json!("00000000-0000-4000-8000-000000000007");
        let message = serde_json::from_value::<ControlPlaneMessage>(exact).unwrap();
        match wire_command_to_command(message.command).unwrap() {
            Command::PtyInput {
                expected_execution_generation,
                expected_spawn_incarnation_id,
                ..
            } => {
                assert_eq!(expected_execution_generation, 7);
                assert_eq!(
                    expected_spawn_incarnation_id,
                    uuid::Uuid::parse_str("00000000-0000-4000-8000-000000000007").unwrap()
                );
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn repo_read_commands_require_repo_url() {
        let sha = "0123456789abcdef0123456789abcdef01234567";
        for command in [
            serde_json::json!({
                "type": "ListBranchCommits",
                "agentId": "7",
                "branch": "main",
                "knownShas": [],
            }),
            serde_json::json!({
                "type": "InspectGitMerge",
                "agentId": "7",
                "submittedSha": sha,
                "mergeSha": sha,
            }),
        ] {
            assert!(serde_json::from_value::<WireCommand>(command).is_err());
        }
        let inspect = serde_json::json!({
            "type": "InspectGitMerge",
            "agentId": "7",
            "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
            "submittedSha": sha,
            "mergeSha": sha,
        });
        match wire_command_to_command(serde_json::from_value(inspect).unwrap()).unwrap() {
            Command::InspectGitMerge { repo_url, .. } => {
                assert_eq!(repo_url, "https://github.com/owner/repo");
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn mergeability_inspection_requires_full_head_and_safe_remote_branches() {
        let body = serde_json::json!({
            "type": "InspectGitMergeability", "agentId": "7",
            "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "branch": "feature",
            "baseBranch": "main", "expectedHeadSha": "a".repeat(40)
        });
        assert!(wire_command_to_command(serde_json::from_value(body.clone()).unwrap()).is_ok());
        for (key, value) in [
            ("expectedHeadSha", "abcdef0"),
            ("branch", "../bad"),
            ("baseBranch", "main..feature"),
        ] {
            let mut invalid = body.clone();
            invalid[key] = serde_json::json!(value);
            assert!(wire_command_to_command(serde_json::from_value(invalid).unwrap()).is_err());
        }
    }

    fn list_branch_commits(branch: &str, base: Option<&str>) -> Result<Command, String> {
        let mut body = serde_json::json!({
            "type": "ListBranchCommits",
            "agentId": "7",
            "repoUrl": "https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},
            "branch": branch,
            "knownShas": [],
        });
        if let Some(base) = base {
            body["baseBranch"] = serde_json::Value::String(base.to_string());
        }
        wire_command_to_command(serde_json::from_value(body).unwrap())
    }

    #[test]
    fn a_branch_name_git_accepts_is_not_refused_for_its_punctuation() {
        // The alphabet a ref may use is git's, not one we invent. A project
        // based on `release+2026` would otherwise have every reconcile for it
        // refused before execution and retried until dead.
        for name in [
            "release+2026",
            "feat/UPPER_case-1.2",
            "fix/issue#42",
            "release/2026,q1",
            "feature/ünïcode",
            "wip!",
            // `refs/heads/-release` and `refs/heads/@` are both refs git
            // accepts. The leading dash cannot be read as a flag, because the
            // name only ever reaches an argv with `refs/heads/` in front of it.
            "-release",
            "@",
            "feat/a@b",
        ] {
            assert!(
                list_branch_commits(name, Some(name)).is_ok(),
                "expected {name} to be accepted"
            );
        }
    }

    #[test]
    fn a_branch_name_git_refuses_is_rejected_before_it_reaches_an_argv() {
        for name in [
            "",
            "has space",
            "caret^1",
            "tilde~1",
            "colon:name",
            "star*",
            "question?",
            "bracket[1]",
            "back\\slash",
            "double..dot",
            "trailing/",
            "trailing.",
            "feat//empty",
            "feat/.hidden",
            "feat/x.lock",
            "ref@{0}",
        ] {
            assert!(
                list_branch_commits(name, None).is_err(),
                "expected {name:?} to be refused"
            );
            assert!(
                list_branch_commits("feat", Some(name)).is_err(),
                "expected base {name:?} to be refused"
            );
        }
    }
    #[test]
    fn failure_class_wire_round_trips_and_omits_unknown() {
        use crate::types::ErrorClass;
        for error_class in [
            None,
            Some(ErrorClass::Transient),
            Some(ErrorClass::Permanent),
            Some(ErrorClass::AuthRejected),
            Some(ErrorClass::RemoteHeadMoved),
            Some(ErrorClass::ShutdownCancelled),
            Some(ErrorClass::PermissionDenied),
        ] {
            let signals = [
                Signal::SpawnFailed {
                    failed_repo_url: None,
                    agent_id: AgentId::new("42"),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(test_uuid(30)),
                    error: "unavailable".into(),
                    error_class,
                },
                Signal::GitPushFinished {
                    push_id: "push-failed".into(),
                    branch: "main".into(),
                    head_sha: None,
                    attempted_head_sha: None,
                    error: Some("unavailable".into()),
                    error_class,
                    merge_conflict: false,
                },
            ];
            for signal in signals {
                let wire = super::signal_to_wire(
                    &signal,
                    Some(crate::types::StateStreamOrder {
                        stream_epoch: test_uuid(1),
                        state_sequence: 1,
                    }),
                );
                let json = serde_json::to_value(&wire).unwrap();
                match error_class {
                    None => assert!(json.get("errorClass").is_none()),
                    Some(ErrorClass::RemoteHeadMoved) => {
                        assert_eq!(json["errorClass"], "remote_head_moved")
                    }
                    Some(ErrorClass::ShutdownCancelled) => {
                        assert_eq!(json["errorClass"], "shutdown_cancelled")
                    }
                    Some(ErrorClass::Transient) => assert_eq!(json["errorClass"], "transient"),
                    Some(ErrorClass::Permanent) => assert_eq!(json["errorClass"], "permanent"),
                    Some(ErrorClass::AuthRejected) => {
                        assert_eq!(json["errorClass"], "auth_rejected")
                    }
                    Some(ErrorClass::PermissionDenied) => {
                        assert_eq!(json["errorClass"], "permission_denied")
                    }
                    Some(ErrorClass::WorktreeGitFailed) => unreachable!("ACK-only error class"),
                }
                let round_trip: WireSignal = serde_json::from_value(json.clone()).unwrap();
                assert_eq!(serde_json::to_value(round_trip).unwrap(), json);
                let mut invalid = json;
                invalid["errorClass"] = "network".into();
                assert!(serde_json::from_value::<WireSignal>(invalid).is_err());
            }
        }
    }
    #[test]
    fn optional_git_credentials_require_present_paired_auth_scheme() {
        use serde_json::json;
        for kind in ["FetchRepo", "RefreshWorktree", "GitPush"] {
            let mut command = json!({"type":kind,"agentId":"42","repoUrl":"https://github.com/o/r", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},"gitToken":null,"authScheme":null});
            if kind == "RefreshWorktree" {
                command["defaultBranch"] = json!("main");
            }
            if kind == "GitPush" {
                command["branch"] = json!("feature");
                command["pushId"] = json!("push");
                command["prePushHookTimeoutSecs"] = json!(600);
                command["credentialExpiresAt"] = serde_json::Value::Null;
            }
            assert!(decode_command(command.clone()).is_ok(), "{kind}");
            let mut missing = command.clone();
            missing.as_object_mut().unwrap().remove("authScheme");
            assert!(decode_command(missing).is_err(), "{kind} missing scheme");
            command["authScheme"] = json!("github_token");
            assert!(
                decode_command(command.clone()).is_err(),
                "{kind} scheme without token"
            );
            command["gitToken"] = json!("secret");
            assert!(
                decode_command(command.clone()).is_ok(),
                "{kind} paired token"
            );
            command["authScheme"] = serde_json::Value::Null;
            assert!(
                decode_command(command).is_err(),
                "{kind} token without scheme"
            );
        }
    }

    #[test]
    fn provider_auth_scheme_is_required_and_matches_provider() {
        use serde_json::json;
        for (provider, scheme) in [
            ("github", "github_token"),
            ("gitlab", "gitlab_private_token"),
            ("gitlab", "gitlab_oauth"),
        ] {
            let command = json!({"type":"ProviderOp","provider":provider,"repoUrl":"https://github.com/o/r","token":"secret","authScheme":scheme,"deadlineMs":1000,"op":{"type":"probe"}});
            assert!(decode_command(command.clone()).is_ok());
            let mut missing = command.clone();
            missing.as_object_mut().unwrap().remove("authScheme");
            assert!(decode_command(missing).is_err());
            let mut mismatch = command;
            mismatch["provider"] = json!(if provider == "github" {
                "gitlab"
            } else {
                "github"
            });
            assert!(decode_command(mismatch).is_err());
        }
    }

    #[test]
    fn git_push_expiry_is_required_nullable_rfc3339() {
        use serde_json::json;
        let mut command = json!({"type":"GitPush","agentId":"42","repoUrl":"https://github.com/o/r", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"},"gitToken":null,"authScheme":null,"branch":"feature","pushId":"push","prePushHookTimeoutSecs":600});
        assert!(decode_command(command.clone()).is_err());
        for expiry in [
            serde_json::Value::Null,
            json!("2026-10-18T12:00:00Z"),
            json!("2026-10-18T12:00:00+02:00"),
        ] {
            command["credentialExpiresAt"] = expiry;
            assert!(decode_command(command.clone()).is_ok());
        }
        for expiry in [json!("tomorrow"), json!(0), json!("2026-10-18")] {
            command["credentialExpiresAt"] = expiry;
            assert!(decode_command(command.clone()).is_err());
        }
    }

    #[test]
    fn repo_fetch_due_requires_safe_execution_identity() {
        use serde_json::json;
        let value = json!({"v":PROTOCOL_VERSION,"kind":"signal","signalId":test_uuid(1).to_string(),"signal":{"type":"RepoFetchDue","agentId":"a","executionGeneration":7,"spawnIncarnationId":test_uuid(2).to_string()}});
        let envelope: SignalEnvelope = serde_json::from_value(value.clone()).unwrap();
        validate_signal_envelope(&envelope).unwrap();
        for field in ["executionGeneration", "spawnIncarnationId"] {
            let mut invalid = value.clone();
            invalid["signal"].as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<SignalEnvelope>(invalid).is_err());
        }
        for (field, bad) in [
            (
                "executionGeneration",
                json!(MAX_JAVASCRIPT_SAFE_INTEGER + 1),
            ),
            ("spawnIncarnationId", json!("bad")),
        ] {
            let mut invalid = value.clone();
            invalid["signal"][field] = bad;
            let envelope: SignalEnvelope = serde_json::from_value(invalid).unwrap();
            assert!(validate_signal_envelope(&envelope).is_err());
        }
    }

    #[test]
    fn write_agent_files_wire_contract_requires_exact_fences_and_hides_bodies() {
        use serde_json::json;
        let value = json!({"type":"WriteAgentFiles","agentId":"7","projectSlug":"unc",
            "expectedExecutionGeneration":3,"expectedSpawnIncarnationId":"12345678-1234-4234-8234-123456789abc",
            "files":[{"relativePath":"unc/mem/42.md","content":"private memory body"},
                {"relativePath":"unc/mem/.42.md.version","content":"sAb.7"}]});
        let wire: WireCommand = serde_json::from_value(value.clone()).unwrap();
        assert!(!format!("{wire:?}").contains("private memory body"));
        assert_eq!(
            crate::redaction_policy::command_ack_policy(&wire),
            crate::redaction_policy::AckContentPolicy::Structural
        );
        let command = wire_command_to_command(wire).unwrap();
        assert_eq!(command.agent_id(), Some("7"));
        assert_eq!(command.kind(), "WriteAgentFiles");
        assert!(!format!("{command:?}").contains("private memory body"));
        assert!(!command.to_log().contains("private memory body"));
        for field in ["expectedExecutionGeneration", "expectedSpawnIncarnationId"] {
            let mut invalid = value.clone();
            invalid.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<WireCommand>(invalid).is_err());
        }
        let mut invalid = value.clone();
        invalid["expectedSpawnIncarnationId"] = json!("12345678-1234-4234-8234-123456789ABC");
        assert!(serde_json::from_value::<WireCommand>(invalid).is_err());
        let mut invalid = value.clone();
        invalid["files"][0]["unexpected"] = json!(true);
        assert!(serde_json::from_value::<WireCommand>(invalid).is_err());
        let mut invalid = value;
        invalid["expectedExecutionGeneration"] = json!(MAX_JAVASCRIPT_SAFE_INTEGER + 1);
        let command = serde_json::from_value(invalid).unwrap();
        assert!(validate_protocol_compatibility(&ControlPlaneMessage {
            v: PROTOCOL_VERSION,
            kind: "command".into(),
            command_id: "test".into(),
            command
        })
        .is_err());
    }
    #[test]
    fn spawn_progress_has_required_identity_and_bounded_network_only_percent() {
        let frame = |phase: &str, percent: serde_json::Value| {
            serde_json::json!({
                "v": PROTOCOL_VERSION, "kind": "signal", "signalId":"00000000-0000-4000-8000-000000000001",
                "signal": {"type":"SpawnProgress", "agentId":"a", "executionGeneration":7,
                    "spawnIncarnationId":"11111111-1111-4111-8111-111111111111", "phase":phase, "percent":percent}
            })
        };
        for (phase, percent, valid) in [
            ("cloning", serde_json::json!(42), true),
            ("fetching", serde_json::json!(100), true),
            ("launching", serde_json::Value::Null, true),
            ("cloning", serde_json::json!(101), false),
            ("launching", serde_json::json!(1), false),
        ] {
            let env = serde_json::from_value::<SignalEnvelope>(frame(phase, percent)).unwrap();
            assert_eq!(validate_signal_envelope(&env).is_ok(), valid);
        }
        let mut missing = frame("cloning", serde_json::json!(42));
        missing["signal"]
            .as_object_mut()
            .unwrap()
            .remove("spawnIncarnationId");
        assert!(serde_json::from_value::<SignalEnvelope>(missing).is_err());
    }

    #[test]
    fn prepare_repo_decodes_without_an_agent() {
        let value = serde_json::json!({"v":PROTOCOL_VERSION, "kind":"command", "commandId":"prepare", "command": {
            "type":"PrepareRepo", "repoUrl":"https://github.com/owner/repo", "verifiedOwner": {"provider":"github","forgeOrigin":"https://github.com","repositoryId":"17"}, "gitToken":null, "authScheme":null
        }});
        let message: ControlPlaneMessage = serde_json::from_value(value).unwrap();
        let command = wire_command_to_command(message.command).unwrap();
        assert_eq!(command.agent_id(), None);
        assert_eq!(command.kind(), "PrepareRepo");
    }

    #[test]
    fn prune_branches_decodes_to_its_keep_sets() {
        let command = wire_command_to_command(
            decode_command(serde_json::json!({
                "type": "PruneBranches",
                "repos": [
                    { "repoUrl": "https://example.com/org/a.git", "keepBranches": ["main", "task/1"] },
                    { "repoUrl": "https://example.com/org/b.git", "keepBranches": [] },
                ],
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(command.agent_id(), None);
        assert_eq!(command.kind(), "PruneBranches");
        assert_eq!(command.to_log(), "PruneBranches(repos=2, keep_branches=2)");
        let Command::PruneBranches { repos } = command else {
            unreachable!()
        };
        assert_eq!(
            repos,
            vec![
                crate::types::BranchKeepSet {
                    repo_url: "https://example.com/org/a.git".into(),
                    keep_branches: vec!["main".into(), "task/1".into()],
                },
                crate::types::BranchKeepSet {
                    repo_url: "https://example.com/org/b.git".into(),
                    keep_branches: vec![],
                },
            ]
        );
    }

    #[test]
    fn prune_branches_rejects_malformed_keep_set_entries() {
        for bad in [
            serde_json::json!({ "type": "PruneBranches" }),
            serde_json::json!({
                "type": "PruneBranches",
                "repos": [{ "repoUrl": "https://example.com/org/a.git", "keepBranches": [1] }],
            }),
            serde_json::json!({
                "type": "PruneBranches",
                "repos": [{ "repoUrl": "https://example.com/org/a.git", "keepBranches": [], "extra": 1 }],
            }),
            serde_json::json!({
                "type": "PruneBranches",
                "repos": [{ "repoUrl": "https://example.com/org/a.git" }],
            }),
        ] {
            assert!(decode_command(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn prune_branches_validates_its_keep_sets() {
        let prune = |repos: Vec<serde_json::Value>| {
            wire_command_to_command(
                decode_command(serde_json::json!({ "type": "PruneBranches", "repos": repos }))
                    .unwrap(),
            )
        };
        let entry = |url: &str, keep: Vec<String>| serde_json::json!({ "repoUrl": url, "keepBranches": keep });
        let url = |index: usize| format!("https://example.com/org/repo-{index}.git");

        let at_repo_cap = (0..PRUNE_BRANCHES_MAX_REPOS)
            .map(|index| entry(&url(index), vec![]))
            .collect::<Vec<_>>();
        assert!(prune(at_repo_cap.clone()).is_ok());
        let mut over_repo_cap = at_repo_cap;
        over_repo_cap.push(entry(&url(PRUNE_BRANCHES_MAX_REPOS), vec![]));
        assert!(prune(over_repo_cap)
            .unwrap_err()
            .contains("more than 1000 repos"));

        let names = |count: usize, offset: usize| {
            (offset..offset + count)
                .map(|index| format!("task/{index}"))
                .collect::<Vec<_>>()
        };
        let half = PRUNE_BRANCHES_MAX_KEEP_BRANCHES / 2;
        assert!(prune(vec![
            entry(&url(0), names(half, 0)),
            entry(&url(1), names(half, half)),
        ])
        .is_ok());
        assert!(prune(vec![
            entry(&url(0), names(half, 0)),
            entry(&url(1), names(half + 1, half)),
        ])
        .unwrap_err()
        .contains("more than 50000 branches"));

        for bad_url in ["", "..", "."] {
            assert!(
                prune(vec![entry(bad_url, vec![])])
                    .unwrap_err()
                    .contains("invalid KEEP endpoint"),
                "{bad_url:?}"
            );
        }
        for bad_name in [
            "",
            "a..b",
            "a b",
            "-x/../y",
            "x.lock",
            "refs/heads/../x",
            "a~1",
            "x/",
        ] {
            assert!(
                prune(vec![entry(&url(0), vec!["main".into(), bad_name.into()])])
                    .unwrap_err()
                    .contains("invalid branch name"),
                "{bad_name:?}"
            );
        }
    }
}
