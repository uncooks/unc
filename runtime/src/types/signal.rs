use std::path::PathBuf;
use std::time::SystemTime;

use super::agent::{AgentId, AgentState};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateStreamOrder {
    pub stream_epoch: uuid::Uuid,
    pub state_sequence: u64,
}

/// Signal emission time captured before publisher queues and persistence retries.
#[derive(Debug, Clone)]
pub(crate) struct SignalEmission {
    pub signal: Signal,
    pub emitted_at: u64,
}

pub(crate) fn emission_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(9_007_199_254_740_991) as u64
}

impl From<Signal> for SignalEmission {
    fn from(signal: Signal) -> Self {
        Self {
            signal,
            emitted_at: emission_time_ms(),
        }
    }
}

/// An engine signal stamped with its stable wire identity.
#[derive(Debug, Clone)]
pub struct StampedSignal {
    pub signal_id: uuid::Uuid,
    /// Present only for projection-mutating lifecycle signals.
    pub state_order: Option<StateStreamOrder>,
    pub signal: Signal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectionStreamClass {
    OrderedState,
    SignalIdOnly,
}

/// Token usage from a single API response.
#[derive(Debug, Clone, Default)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

/// Why the agent exited.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExitReason {
    /// Agent process exited with code 0 and no stop command was received.
    Clean,
    /// A StopAgent command was received before the agent exited.
    Stopped,
    /// Agent exited with non-zero code or no code available.
    Error,
}

#[derive(Clone, Copy, Debug, serde::Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DevServerFailurePhase {
    Boot,
    PostReady,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolchainsInstallStarted {
    pub install_run_id: String,
    pub instance_id: uuid::Uuid,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolchainsInstallFinished {
    pub install_run_id: String,
    pub instance_id: uuid::Uuid,
    pub outcome: crate::toolchain::ToolchainsInstallOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_tail: Option<String>,
    pub waited_agents: Vec<ToolchainWaiter>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolchainWaiter {
    pub agent_id: String,
    pub execution_generation: u64,
    pub spawn_incarnation_id: uuid::Uuid,
}

/// Outbound signals (toward control plane / harness).
#[derive(Debug, Clone)]
pub enum Signal {
    ToolchainsInstallStarted(ToolchainsInstallStarted),
    ToolchainsInstallFinished(ToolchainsInstallFinished),
    RuntimeOperationFailed(super::RuntimeOperationFailure),
    SpawnProgress {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
        phase: crate::repo::SpawnProgressPhase,
        percent: Option<u8>,
    },
    RepoFetchDue {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
    },
    ExternalMcpCall {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
        alias: String,
        integration_id: String,
        invocation_id: uuid::Uuid,
        method: String,
        tool: Option<String>,
        status: super::McpCallStatus,
        http_status: u16,
        latency_ms: u64,
        error: Option<String>,
    },
    McpStdioExited {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
        alias: String,
        integration_id: String,
        launch_id: uuid::Uuid,
        command: super::McpStdioCommand,
        package: String,
        exit_code: Option<i32>,
        signal: Option<i32>,
        error: Option<crate::types::McpStdioError>,
        stderr_tail: String,
    },
    McpCredentialsStale {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
        alias: String,
        integration_id: String,
        credential_revision: u64,
        reason: super::McpCredentialsStaleReason,
    },

    /// Live full-catalog snapshot. The socket client materializes it from a dirty notification.
    AdapterCatalogUpdated {
        adapters: Vec<crate::wire::AdapterEntry>,
    },
    AgentSpawned {
        checked_out_head_sha: Option<String>,
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        pid: u32,
        worktree_name: Option<String>,
        worktree_path: Option<PathBuf>,
    },
    SpawnFailed {
        failed_repo_url: Option<String>,
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        error: String,
        error_class: Option<super::ErrorClass>,
    },
    ForkContextCaptured {
        agent_id: AgentId,
        attempt_id: String,
    },
    ForkContextFailed {
        agent_id: AgentId,
        attempt_id: String,
        error: String,
    },
    AuthRequired {
        adapter_type: String,
        url: Option<String>,
        needs_code: bool,
        code: Option<String>,
    },
    AuthComplete {
        adapter_type: String,
    },
    AuthFailed {
        adapter_type: String,
        error: String,
    },
    /// Authorize one SSH write or a newly inferred landing for the reserved push.
    GitPushSshPermissionRequested {
        push_id: String,
        permission_id: uuid::Uuid,
    },
    /// Request a fresh credential for one push after its hook succeeds.
    GitPushCredentialRenewalRequested {
        push_id: String,
        renewal_id: uuid::Uuid,
    },
    /// A `GitPush`/`GitPushSsh` found a `pre-push` hook and is running it.
    PrePushHookStarted {
        push_id: String,
        branch: String,
        timeout_secs: u32,
    },
    /// The outcome of an accepted `GitPush`/`GitPushSsh`: `head_sha` on
    /// success, `error` (hook output included) otherwise. `merge_conflict`
    /// marks a push refused because its head conflicts with the requested
    /// merge-check base.
    GitPushFinished {
        push_id: String,
        branch: String,
        head_sha: Option<String>,
        /// Authorized negotiated commit whose post-send outcome remains unconfirmed.
        /// Absent for pre-send refusals and successful pushes.
        attempted_head_sha: Option<String>,
        error: Option<String>,
        error_class: Option<super::ErrorClass>,
        merge_conflict: bool,
    },
    AgentStateChanged {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        new_state: AgentState,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        /// The tagged `deliveryAttemptId` whose prompt this exact `Working`
        /// transition proves began (the tailer's `TurnBoundary::Start` popped
        /// it). `None` for every ordinary transition — set only on the one
        /// transition a tagged pop forces onto the wire. A field on the
        /// existing transition rather than a second signal, so there is no
        /// ordering race between "turn started" and "input this names".
        started_delivery_id: Option<String>,
        rss_bytes: Option<u64>,
        cpu_percent: Option<f64>,
        resource_refresh: Option<bool>,
    },
    InputSent {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        text: String,
        timestamp: SystemTime,
        /// Opaque id from the control plane's UserChat event. Echoed back
        /// unchanged so the control plane can correlate delivery. `None` for
        /// raw / internally-generated inputs that have no originating event.
        triggering_event_id: Option<String>,
    },
    AgentExited {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        exit_code: Option<i32>,
        signal: Option<String>,
        exit_reason: ExitReason,
    },
    AgentInactivityObserved {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        last_activity: SystemTime,
        /// The agent's published state when the silence was observed, the
        /// value an `ActiveAgents` snapshot would report. A silent turn (one
        /// waiting on a background command, say) stays `Working`; `Idle` here
        /// while the control plane still holds `working` is a lost transition.
        agent_state: AgentState,
    },
    ContextLength {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        tokens_used: u64,
        tokens_max: u64,
        /// Compactions counted in the session being tailed. `None` from an
        /// adapter that does not track them.
        compactions: Option<u32>,
    },
    /// Complete finalized response (emitted when response ends).
    AgentMessage {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        response_id: u64,
        text: String,
        usage: Option<TokenUsage>,
    },
    /// Completed Task-tool subagent run. Emitted once per subagent with usage
    /// summed across its turns; tokens accrue to the parent agent.
    SubagentMessage {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        subagent_id: String,
        agent_type: String,
        description: String,
        /// Always `None` — preserved for SUM-fallback semantics in the control plane.
        usage: Option<TokenUsage>,
        /// Initial user prompt from the first user line in the subagent's JSONL.
        prompt: Option<String>,
        /// Final assistant text response (last non-empty text turn).
        response: Option<String>,
        /// Per-subagent token usage (informational; not summed into agent totals here).
        token_usage: Option<TokenUsage>,
    },
    /// Streaming response chunk — new text appended since last delta.
    AgentResponseDelta {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        response_id: u64,
        delta: String,
    },
    /// Full uncommitted-changes snapshot for the agent's worktree.
    ///
    /// `changed_files` contains tracked changes relative to `HEAD` plus
    /// untracked files. Committed changes are emitted separately through
    /// `CommitDetected`, so a clean commit clears this snapshot. `dirty` is
    /// `true` whenever the file list is non-empty.
    ///
    /// `assigned_branch` / `assigned_branch_head` describe where the branch
    /// this agent was GIVEN points, which is not what is checked out. The
    /// control plane invalidates a submitted Result off that ref, so it has to
    /// see a `git branch -f <assigned>` performed from another branch, and has
    /// to NOT see a harmless detour checkout. Both are `None` for a
    /// detached-HEAD worktree or when git could not answer.
    WorktreeChanged {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        observed_at: SystemTime,
        dirty: bool,
        changed_files: Vec<crate::worktree::monitor::ChangedFile>,
        summary_only: bool,
        assigned_branch: Option<String>,
        assigned_branch_head: Option<String>,
    },
    CommitDetected {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        observed_at: SystemTime,
        sha: String,
        branch: String,
        message: String,
        changed_files: Vec<crate::worktree::monitor::CommitChangedFile>,
        /// The commit's patch-id, which a rebase preserves. `None` when the
        /// commit has no patch (a merge, or an empty commit) or when git could
        /// not answer.
        patch_id: Option<String>,
    },
    /// Divergence of a branch worktree from its parent/default branch.
    ///
    /// Emitted periodically (every ~2 s) and whenever `ahead`/`behind` changes,
    /// for branch worktrees only (coordinator/worker). Never emitted for
    /// detached-HEAD (manager) worktrees. `base_branch` is the raw branch name
    /// (e.g. `"main"`), without the `origin/` prefix.
    BranchStatus {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        branch: String,
        base_branch: String,
        ahead: u32,
        behind: u32,
    },
    SessionStarted {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        session_id: String,
        resumable: bool,
        replaces_session_id: Option<String>,
    },
    SessionResumable {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        session_id: String,
    },
    /// Raw PTY output bytes (base64-encoded). Only emitted when streaming is active.
    ///
    /// Carries the emitting process's spawn incarnation so the control plane can
    /// match a browser's stream registration without reading (and locking) the
    /// agent row for every chunk.
    PtyOutput {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        data: String,
    },
    /// Session feedback prompt detected on the agent's terminal.
    FeedbackRequested {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
        request: super::agent::FeedbackRequest,
    },
    /// Cumulative token usage for this agent (main session + all subagents combined).
    /// Emitted periodically (throttled) and always on agent shutdown.
    TokenUsage {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        usage: TokenUsage,
    },
    /// Result of a `QueryClaudeUsage` probe. Each window is `Option` so
    /// missing sections do not block emission of the others. Reset times
    /// are also `Option` so a parser miss on the timestamp still preserves
    /// the percentage.
    ClaudeUsageReport {
        five_hour: Option<UsageWindow>,
        seven_day: Option<UsageWindow>,
        seven_day_sonnet: Option<UsageWindow>,
        captured_at: SystemTime,
    },
    /// Rate-limit snapshot pushed by Codex app-server.
    CodexUsageReport {
        primary: Option<UsageWindow>,
        secondary: Option<UsageWindow>,
        captured_at: SystemTime,
    },
    /// Emitted when the agent's dev server has bound to its port and is
    /// accepting connections.  `url` is `http://127.0.0.1:<port>`.
    DevServerStarted {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        dev_server_id: String,
        url: String,
    },
    /// Emitted when the agent's dev server has stopped (engine-initiated
    /// teardown OR graceful natural death).
    DevServerStopped {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        dev_server_id: String,
    },
    /// Emitted when the dev server fails to start (spawn error, boot timeout,
    /// or process death before readiness).
    DevServerFailed {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        dev_server_id: String,
        phase: DevServerFailurePhase,
        error: String,
    },
    /// A binary artifact produced by a `PresentFile` command.
    /// `contents` is standard base64-encoded bytes; `mime_type` is inferred
    /// from the file extension (e.g. `image/png`, `application/pdf`).
    AgentArtifact {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        filename: String,
        title: String,
        contents: String,
        mime_type: String,
        /// Echoes the `present_id` from the triggering `PresentFile`
        /// command so the caller can correlate the two.
        present_id: String,
    },
    AgentArtifactFailed {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        present_id: String,
        error: String,
    },
    /// Bounded UTF-8 JSON from a fenced agent workspace file.
    WireframePresented {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        present_id: String,
        contents: String,
    },
    /// Emitted when the set of live playwright-cli daemon sessions for this
    /// agent changes (periodic 2 s poll).  `sessions` is empty when all
    /// sessions have been torn down.
    PlaywrightSessionsChanged {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        sessions: Vec<PlaywrightSession>,
    },
    /// Advisory notice that tagged delivery attempts were discarded before
    /// starting, through deliberate cancellation or failed delivery.
    /// The `ActiveAgentSnapshot`'s
    /// `delivery_dispositions` ring carries the same fact durably, so a
    /// control plane that misses this (e.g. disconnected at the time) still
    /// reconciles correctly on reconnect. Never redelivered/acked: dropping
    /// an id twice is a no-op because delivery attempt ids are single-use.
    InputDeliveryDropped {
        agent_id: AgentId,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        delivery_attempt_ids: Vec<String>,
    },
}

impl Signal {
    pub fn validate_durable_execution_identity(&self) -> Result<(), &'static str> {
        if let Self::AgentStateChanged {
            execution_generation,
            spawn_incarnation_id,
            turn_epoch,
            started_delivery_id,
            rss_bytes,
            cpu_percent,
            resource_refresh,
            ..
        } = self
        {
            crate::wire::validate_agent_resource_sample(
                *rss_bytes,
                *cpu_percent,
                *resource_refresh,
                execution_generation.is_some()
                    && spawn_incarnation_id.is_some()
                    && turn_epoch.is_some(),
                started_delivery_id.is_some(),
            )?;
        }
        if let Self::SpawnProgress {
            execution_generation,
            ..
        }
        | Self::RepoFetchDue {
            execution_generation,
            ..
        }
        | Self::ExternalMcpCall {
            execution_generation,
            ..
        }
        | Self::McpStdioExited {
            execution_generation,
            ..
        }
        | Self::McpCredentialsStale {
            execution_generation,
            ..
        } = self
        {
            return if *execution_generation <= 9_007_199_254_740_991 {
                Ok(())
            } else {
                Err("invalid executionGeneration")
            };
        }
        let identity = match self {
            Self::ToolchainsInstallStarted(_) | Self::ToolchainsInstallFinished(_) => None,
            Self::RuntimeOperationFailed(failure) => return failure.validate(),
            Self::SpawnProgress { .. }
            | Self::RepoFetchDue { .. }
            | Self::ExternalMcpCall { .. }
            | Self::McpStdioExited { .. }
            | Self::McpCredentialsStale { .. } => None,
            Self::AgentSpawned {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SpawnFailed {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentExited {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentInactivityObserved {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::WorktreeChanged {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::CommitDetected {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::BranchStatus {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SessionStarted {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SessionResumable {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::TokenUsage {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::DevServerStarted {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::DevServerStopped {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::DevServerFailed {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentArtifact {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentArtifactFailed {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::WireframePresented {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::PlaywrightSessionsChanged {
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::InputDeliveryDropped {
                execution_generation,
                spawn_incarnation_id,
                ..
            } => Some((execution_generation, spawn_incarnation_id, None)),
            Self::InputSent {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            }
            | Self::AgentStateChanged {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            }
            | Self::ContextLength {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            }
            | Self::AgentMessage {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            }
            | Self::SubagentMessage {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            }
            | Self::AgentResponseDelta {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            }
            | Self::FeedbackRequested {
                execution_generation,
                spawn_incarnation_id,
                turn_epoch,
                ..
            } => Some((execution_generation, spawn_incarnation_id, Some(turn_epoch))),
            Self::ForkContextCaptured { .. }
            | Self::ForkContextFailed { .. }
            | Self::AuthRequired { .. }
            | Self::AdapterCatalogUpdated { .. }
            | Self::AuthComplete { .. }
            | Self::AuthFailed { .. }
            | Self::PrePushHookStarted { .. }
            | Self::GitPushSshPermissionRequested { .. }
            | Self::GitPushCredentialRenewalRequested { .. }
            | Self::GitPushFinished { .. }
            | Self::PtyOutput { .. }
            | Self::ClaudeUsageReport { .. }
            | Self::CodexUsageReport { .. } => None,
        };
        let Some((generation, incarnation, required_turn)) = identity else {
            return Ok(());
        };
        if generation.is_none() {
            return Err("per-execution durable signal is missing execution generation");
        }
        if incarnation.is_none() {
            return Err("per-execution durable signal is missing spawn incarnation");
        }
        if required_turn.is_some_and(|turn| turn.is_none()) {
            return Err("per-turn durable signal is missing turn epoch");
        }
        Ok(())
    }

    /// Exhaustive ordering registry. Adding a Signal variant cannot compile
    /// until it is classified here; non-state durable events remain signalId-only.
    pub fn projection_stream_class(&self) -> ProjectionStreamClass {
        match self {
            Self::AgentSpawned { .. }
            | Self::SpawnFailed { .. }
            | Self::AgentStateChanged { .. }
            | Self::AgentExited { .. }
            | Self::WorktreeChanged { .. }
            | Self::CommitDetected { .. } => ProjectionStreamClass::OrderedState,
            Self::ForkContextCaptured { .. }
            | Self::ForkContextFailed { .. }
            | Self::AuthRequired { .. }
            | Self::AdapterCatalogUpdated { .. }
            | Self::AuthComplete { .. }
            | Self::AuthFailed { .. }
            | Self::PrePushHookStarted { .. }
            | Self::GitPushSshPermissionRequested { .. }
            | Self::GitPushCredentialRenewalRequested { .. }
            | Self::GitPushFinished { .. }
            | Self::InputSent { .. }
            | Self::AgentInactivityObserved { .. }
            | Self::ContextLength { .. }
            | Self::AgentMessage { .. }
            | Self::SubagentMessage { .. }
            | Self::AgentResponseDelta { .. }
            | Self::BranchStatus { .. }
            | Self::SessionStarted { .. }
            | Self::SessionResumable { .. }
            | Self::PtyOutput { .. }
            | Self::FeedbackRequested { .. }
            | Self::TokenUsage { .. }
            | Self::ClaudeUsageReport { .. }
            | Self::CodexUsageReport { .. }
            | Self::DevServerStarted { .. }
            | Self::DevServerStopped { .. }
            | Self::DevServerFailed { .. }
            | Self::AgentArtifact { .. }
            | Self::AgentArtifactFailed { .. }
            | Self::WireframePresented { .. }
            | Self::PlaywrightSessionsChanged { .. }
            | Self::InputDeliveryDropped { .. }
            | Self::SpawnProgress { .. }
            | Self::RepoFetchDue { .. }
            | Self::ExternalMcpCall { .. }
            | Self::McpStdioExited { .. }
            | Self::ToolchainsInstallStarted(_)
            | Self::ToolchainsInstallFinished(_)
            | Self::RuntimeOperationFailed(_)
            | Self::McpCredentialsStale { .. } => ProjectionStreamClass::SignalIdOnly,
        }
    }

    /// Stamp an agent-scoped signal with the supervisor incarnation that
    /// produced it. Aggregators build signals before they see protocol context,
    /// so the HTTP protocol applies this immediately before enqueueing.
    pub fn set_execution_generation(&mut self, generation: Option<u64>) {
        match self {
            Self::SpawnProgress {
                execution_generation,
                ..
            }
            | Self::RepoFetchDue {
                execution_generation,
                ..
            }
            | Self::ExternalMcpCall {
                execution_generation,
                ..
            }
            | Self::McpStdioExited {
                execution_generation,
                ..
            }
            | Self::McpCredentialsStale {
                execution_generation,
                ..
            } => {
                if let Some(value) = generation {
                    *execution_generation = value;
                }
            }
            Self::AgentSpawned {
                execution_generation,
                ..
            }
            | Self::SpawnFailed {
                execution_generation,
                ..
            }
            | Self::AgentStateChanged {
                execution_generation,
                ..
            }
            | Self::InputSent {
                execution_generation,
                ..
            }
            | Self::AgentExited {
                execution_generation,
                ..
            }
            | Self::AgentInactivityObserved {
                execution_generation,
                ..
            }
            | Self::ContextLength {
                execution_generation,
                ..
            }
            | Self::AgentMessage {
                execution_generation,
                ..
            }
            | Self::SubagentMessage {
                execution_generation,
                ..
            }
            | Self::AgentResponseDelta {
                execution_generation,
                ..
            }
            | Self::WorktreeChanged {
                execution_generation,
                ..
            }
            | Self::CommitDetected {
                execution_generation,
                ..
            }
            | Self::BranchStatus {
                execution_generation,
                ..
            }
            | Self::SessionStarted {
                execution_generation,
                ..
            }
            | Self::SessionResumable {
                execution_generation,
                ..
            }
            | Self::PtyOutput {
                execution_generation,
                ..
            }
            | Self::FeedbackRequested {
                execution_generation,
                ..
            }
            | Self::TokenUsage {
                execution_generation,
                ..
            }
            | Self::DevServerStarted {
                execution_generation,
                ..
            }
            | Self::DevServerStopped {
                execution_generation,
                ..
            }
            | Self::DevServerFailed {
                execution_generation,
                ..
            }
            | Self::AgentArtifact {
                execution_generation,
                ..
            }
            | Self::AgentArtifactFailed {
                execution_generation,
                ..
            }
            | Self::WireframePresented {
                execution_generation,
                ..
            }
            | Self::PlaywrightSessionsChanged {
                execution_generation,
                ..
            } => {
                *execution_generation = generation;
            }
            _ => {}
        }
    }

    /// The execution `(agent, generation, spawn incarnation)` a per-agent
    /// signal belongs to. `None` for runtime-wide signals.
    pub fn execution_key(&self) -> Option<(&AgentId, Option<u64>, Option<uuid::Uuid>)> {
        match self {
            Self::SpawnProgress {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::RepoFetchDue {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
            }
            | Self::ExternalMcpCall {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::McpStdioExited {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::McpCredentialsStale {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            } => Some((
                agent_id,
                Some(*execution_generation),
                Some(*spawn_incarnation_id),
            )),
            Self::AgentSpawned {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SpawnFailed {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentStateChanged {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::InputSent {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentExited {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentInactivityObserved {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::ContextLength {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentMessage {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SubagentMessage {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentResponseDelta {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::WorktreeChanged {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::CommitDetected {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::BranchStatus {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SessionStarted {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::SessionResumable {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::FeedbackRequested {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::TokenUsage {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::DevServerStarted {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::DevServerStopped {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::DevServerFailed {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentArtifact {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::AgentArtifactFailed {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::WireframePresented {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::PlaywrightSessionsChanged {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            }
            | Self::InputDeliveryDropped {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            } => Some((agent_id, *execution_generation, *spawn_incarnation_id)),
            _ => None,
        }
    }

    /// Stamp the exact process/turn identity at the producer boundary.
    pub fn set_execution_identity(
        &mut self,
        generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        turn_epoch: Option<u64>,
    ) {
        if matches!(
            self,
            Self::SpawnProgress { .. }
                | Self::RepoFetchDue { .. }
                | Self::ExternalMcpCall { .. }
                | Self::McpStdioExited { .. }
                | Self::McpCredentialsStale { .. }
        ) {
            return;
        }
        self.set_execution_generation(generation);
        match self {
            Self::AgentSpawned {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::SpawnFailed {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentStateChanged {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::InputSent {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentExited {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentInactivityObserved {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::ContextLength {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentMessage {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::SubagentMessage {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentResponseDelta {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::WorktreeChanged {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::CommitDetected {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::BranchStatus {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::SessionStarted {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::SessionResumable {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::FeedbackRequested {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::TokenUsage {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::DevServerStarted {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::DevServerStopped {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::DevServerFailed {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentArtifact {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::AgentArtifactFailed {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::WireframePresented {
                spawn_incarnation_id: slot,
                ..
            }
            | Self::PlaywrightSessionsChanged {
                spawn_incarnation_id: slot,
                ..
            } => {
                *slot = spawn_incarnation_id;
            }
            _ => {}
        }
        match self {
            Self::AgentSpawned {
                turn_epoch: slot, ..
            }
            | Self::AgentStateChanged {
                turn_epoch: slot, ..
            }
            | Self::InputSent {
                turn_epoch: slot, ..
            }
            | Self::ContextLength {
                turn_epoch: slot, ..
            }
            | Self::AgentMessage {
                turn_epoch: slot, ..
            }
            | Self::SubagentMessage {
                turn_epoch: slot, ..
            }
            | Self::AgentResponseDelta {
                turn_epoch: slot, ..
            }
            | Self::FeedbackRequested {
                turn_epoch: slot, ..
            } => *slot = turn_epoch,
            _ => {}
        }
    }
}

/// A single live playwright-cli daemon session for an agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlaywrightSession {
    pub name: String,
    /// The `browser.browserName` field from the `.session` JSON.
    pub browser: String,
    /// The `timestamp` field from the `.session` JSON (millis since epoch).
    pub started_at: i64,
}

/// One provider rate-limit window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageWindow {
    pub utilization_pct: u8,
    pub resets_at: Option<chrono::DateTime<chrono::Utc>>,
    /// Provider-reported window length. Codex supplies this so callers can
    /// distinguish session and weekly limits without relying on slot order.
    pub window_duration_mins: Option<u64>,
}

/// Truncate a string to at most `max_bytes`, snapping to a char boundary.
fn truncate_str(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

impl Signal {
    pub fn to_log(&self) -> String {
        match self {
            Self::ToolchainsInstallStarted(_) => "ToolchainsInstallStarted".into(),
            Self::ToolchainsInstallFinished(_) => "ToolchainsInstallFinished".into(),
            Self::RuntimeOperationFailed(failure) => format!("RuntimeOperationFailed(operation={:?}, failure_id={})", failure.operation, failure.failure_id),
            Self::SpawnProgress { agent_id, phase, percent, .. } => format!("SpawnProgress(agent_id={agent_id}, phase={phase:?}, percent={percent:?})"),
            Self::RepoFetchDue {agent_id, ..} => format!("RepoFetchDue(agent_id={agent_id})"),
            Self::ExternalMcpCall {agent_id, ..} => format!("ExternalMcpCall(agent_id={agent_id})"),
            Self::McpStdioExited {agent_id, ..} => format!("McpStdioExited(agent_id={agent_id})"),
            Self::McpCredentialsStale {agent_id, ..} => format!("McpCredentialsStale(agent_id={agent_id})"),
            Signal::AgentSpawned { agent_id, execution_generation, pid, .. } => {
                format!("AgentSpawned(agent_id={}, execution_generation={:?}, pid={})", agent_id, execution_generation, pid)
            }
            Signal::SpawnFailed { agent_id, execution_generation, error, .. } => {
                format!("SpawnFailed(agent_id={}, execution_generation={:?}, error={:?})", agent_id, execution_generation, error)
            }
            Signal::ForkContextCaptured { agent_id, attempt_id } => format!(
                "ForkContextCaptured(agent_id={}, attempt_id={:?})", agent_id, attempt_id
            ),
            Signal::ForkContextFailed { agent_id, attempt_id, error } => format!(
                "ForkContextFailed(agent_id={}, attempt_id={:?}, error={:?})",
                agent_id, attempt_id, error
            ),
            Signal::AuthRequired {
                adapter_type,
                needs_code,
                ..
            } => format!(
                "AuthRequired(adapter_type={}, needs_code={})",
                adapter_type, needs_code
            ),
            Signal::AdapterCatalogUpdated { adapters } => {
                format!("AdapterCatalogUpdated(adapters={})", adapters.len())
            }
            Signal::AuthComplete { adapter_type } => {
                format!("AuthComplete(adapter_type={})", adapter_type)
            }
            Signal::AuthFailed {
                adapter_type,
                error,
            } => format!(
                "AuthFailed(adapter_type={}, error={:?})",
                adapter_type, error
            ),
            Signal::PrePushHookStarted {
                push_id,
                branch,
                timeout_secs,
            } => format!(
                "PrePushHookStarted(push_id={push_id}, branch={branch:?}, timeout_secs={timeout_secs})"
            ),
            Signal::GitPushSshPermissionRequested { push_id, permission_id } => format!(
                "GitPushSshPermissionRequested(push_id={push_id}, permission_id={permission_id})"
            ),
            Signal::GitPushCredentialRenewalRequested { push_id, renewal_id } => format!(
                "GitPushCredentialRenewalRequested(push_id={push_id}, renewal_id={renewal_id})"
            ),
            Signal::GitPushFinished {
                push_id,
                branch,
                head_sha,
                error,
                ..
            } => format!(
                "GitPushFinished(push_id={push_id}, branch={branch:?}, head_sha={head_sha:?}, failed={})",
                error.is_some()
            ),
            Signal::AgentStateChanged {
                agent_id,
                execution_generation,
                new_state,
                ..
            } => format!(
                "AgentStateChanged(agent_id={}, execution_generation={:?}, new_state={:?})",
                agent_id, execution_generation, new_state
            ),
            Signal::InputSent {
                agent_id,
                text,
                timestamp,
                triggering_event_id,
                ..
            } => format!(
                "InputSent(agent_id={}, text={:?}, timestamp={:?}, triggering_event_id={:?})",
                agent_id,
                truncate_str(text, 20),
                timestamp,
                triggering_event_id
            ),
            Signal::AgentExited {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                exit_code,
                signal,
                exit_reason,
            } => format!(
                "AgentExited(agent_id={}, execution_generation={:?}, spawn_incarnation_id={:?}, exit_code={:?}, signal={:?}, exit_reason={:?})",
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                exit_code,
                signal,
                exit_reason
            ),
            Signal::AgentInactivityObserved {
                agent_id,
                last_activity,
                agent_state,
                ..
            } => format!(
                "AgentInactivityObserved(agent_id={}, last_activity={:?}, agent_state={:?})",
                agent_id, last_activity, agent_state
            ),
            Signal::ContextLength {
                agent_id,
                tokens_used,
                tokens_max,
                ..
            } => format!(
                "ContextLength(agent_id={}, tokens_used={}, tokens_max={})",
                agent_id, tokens_used, tokens_max
            ),
            Signal::AgentMessage {
                agent_id,
                response_id,
                text,
                usage,
                ..
            } => format!(
                "AgentMessage(agent_id={}, response_id={}, text={:?}, usage={:?})",
                agent_id,
                response_id,
                truncate_str(text, 20),
                usage
            ),
            Signal::SubagentMessage {
                agent_id,
                subagent_id,
                agent_type,
                description,
                token_usage,
                ..
            } => format!(
                "SubagentMessage(agent_id={}, subagent_id={:?}, agent_type={:?}, description={:?}, token_usage={:?})",
                agent_id,
                subagent_id,
                agent_type,
                truncate_str(description, 40),
                token_usage
            ),
            Signal::AgentResponseDelta {
                agent_id,
                response_id,
                delta,
                ..
            } => format!(
                "AgentResponseDelta(agent_id={}, response_id={}, delta={:?})",
                agent_id,
                response_id,
                truncate_str(delta, 20)
            ),
            Signal::WorktreeChanged {
                agent_id,
                dirty,
                assigned_branch,
                assigned_branch_head,
                ..
            } => format!(
                "WorktreeChanged(agent_id={}, dirty={}, assigned_branch={:?}, assigned_branch_head={:?})",
                agent_id, dirty, assigned_branch, assigned_branch_head
            ),
            Signal::CommitDetected {
                agent_id,
                sha,
                branch,
                ..
            } => format!(
                "CommitDetected(agent_id={}, sha={:?}, branch={:?})",
                agent_id, sha, branch
            ),
            Signal::BranchStatus {
                agent_id,
                branch,
                base_branch,
                ahead,
                behind,
                ..
            } => format!(
                "BranchStatus(agent_id={}, branch={:?}, base_branch={:?}, ahead={}, behind={})",
                agent_id, branch, base_branch, ahead, behind
            ),
            Signal::SessionStarted {
                agent_id,
                execution_generation,
                session_id,
                ..
            } => format!(
                "SessionStarted(agent_id={}, execution_generation={:?}, session_id={:?})",
                agent_id, execution_generation, session_id
            ),
            Signal::SessionResumable {
                agent_id,
                execution_generation,
                session_id,
                ..
            } => format!(
                "SessionResumable(agent_id={}, execution_generation={:?}, session_id={:?})",
                agent_id, execution_generation, session_id
            ),
            Signal::PtyOutput { agent_id, .. } => format!("PtyOutput(agent_id={})", agent_id),
            Signal::FeedbackRequested { agent_id, request, .. } => format!(
                "FeedbackRequested(agent_id={}, question={:?})",
                agent_id,
                truncate_str(&request.question, 40)
            ),
            Signal::TokenUsage { agent_id, usage, .. } => format!(
                "TokenUsage(agent_id={}, input={}, output={}, cache_read={}, cache_creation={})",
                agent_id,
                usage.input_tokens,
                usage.output_tokens,
                usage.cache_read_input_tokens,
                usage.cache_creation_input_tokens
            ),
            Signal::ClaudeUsageReport {
                five_hour,
                seven_day,
                seven_day_sonnet,
                ..
            } => format!(
                "ClaudeUsageReport(5h={:?}, 7d={:?}, 7d_sonnet={:?})",
                five_hour.as_ref().map(|w| w.utilization_pct),
                seven_day.as_ref().map(|w| w.utilization_pct),
                seven_day_sonnet.as_ref().map(|w| w.utilization_pct),
            ),
            Signal::CodexUsageReport {
                primary,
                secondary,
                ..
            } => format!(
                "CodexUsageReport(primary={:?}, secondary={:?})",
                primary.as_ref().map(|w| w.utilization_pct),
                secondary.as_ref().map(|w| w.utilization_pct),
            ),
            Signal::DevServerStarted {
                agent_id,
                dev_server_id,
                url,
                ..
            } => format!(
                "DevServerStarted(agent_id={}, dev_server_id={:?}, url={:?})",
                agent_id, dev_server_id, url
            ),
            Signal::DevServerStopped {
                agent_id,
                dev_server_id,
                ..
            } => format!(
                "DevServerStopped(agent_id={}, dev_server_id={:?})",
                agent_id, dev_server_id
            ),
            Signal::DevServerFailed {
                agent_id,
                dev_server_id,
                error,
                ..
            } => format!(
                "DevServerFailed(agent_id={}, dev_server_id={:?}, error={:?})",
                agent_id, dev_server_id, truncate_str(error, 60)
            ),
            Signal::AgentArtifactFailed { agent_id, present_id, .. } => format!("AgentArtifactFailed(agent_id={}, present_id={})", agent_id, present_id),
            Signal::AgentArtifact {
                agent_id,
                filename,
                title,
                contents,
                mime_type,
                present_id,
                ..
            } => format!(
                "AgentArtifact(agent_id={}, mime_type={:?}, filename={:?}, title={:?}, contents_len={}, present_id={:?})",
                agent_id, mime_type, filename, title, contents.len(), present_id
            ),
            Signal::WireframePresented { agent_id, present_id, contents, .. } => format!(
                "WireframePresented(agent_id={}, present_id={:?}, contents_len={})",
                agent_id, present_id, contents.len()
            ),
            Signal::PlaywrightSessionsChanged { agent_id, sessions, .. } => format!(
                "PlaywrightSessionsChanged(agent_id={}, sessions={})",
                agent_id,
                sessions.len()
            ),
            Signal::InputDeliveryDropped { agent_id, delivery_attempt_ids, .. } => format!(
                "InputDeliveryDropped(agent_id={}, delivery_attempt_ids={:?})",
                agent_id, delivery_attempt_ids
            ),
        }
    }
}
