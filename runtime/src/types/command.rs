use crate::kbs::{SecretMap, SecretString};
#[cfg(test)]
use std::collections::HashMap;

use super::agent::{AgentId, QuestionAnswer};
use super::config::{McpConfig, SpawnConfig};

/// One credential operation for the opencode adapter, carried by
/// [`Command::OpencodeAuth`].
///
/// Every variant that can carry a secret carries it in a named field rather
/// than a free-form map, so `Command::to_log` can be exhaustive about what it
/// prints. `key`, `code`, `inputs` and `metadata` all hold user-entered
/// credentials; none of them may reach a log line or a command ack.
#[derive(Debug, Clone)]
pub enum OpencodeAuthOp {
    /// Every provider in opencode's catalog with its connection state, login
    /// methods, stored credential type, and where that credential comes from.
    List,
    /// Merge an `{"type":"api", key, …metadata}` entry into `auth.json`.
    /// `metadata` holds the extra prompt fields a login method declares
    /// (a base URL, an account id), which the CLI stores alongside the key.
    SetApiKey {
        provider: String,
        key: SecretString,
        metadata: SecretMap,
    },
    /// Remove a provider's `auth.json` entry.
    Logout { provider: String },
    /// `POST /provider/:provider/oauth/authorize` for the method at this
    /// index in the provider's declared list, with any prompt answers it
    /// asked for.
    BeginOauth {
        provider: String,
        method: usize,
        inputs: SecretMap,
    },
    /// Status of an OAuth session whose callback runs in the background.
    PollOauth { provider: String },
    /// The user code for a `mode:"code"` session.
    SubmitCode {
        provider: String,
        code: SecretString,
    },
    /// Drop a pending session. Safe because a late server-side `auth.set`
    /// lands in the helper's private store, which nothing reads.
    CancelOauth { provider: String },
    /// Remove one writer-registry entry whose process cannot be verified, so
    /// a mutation it blocks can proceed.
    ClearWriter { entry_id: String },
    /// Re-read `GET /provider` and replace the opencode adapter's models.
    /// `changed_provider` names the provider whose credential just changed,
    /// so its models survive the per-adapter wire cap.
    RefreshModels { changed_provider: Option<String> },
}

impl OpencodeAuthOp {
    /// Stable op name for logs and acks. Safe to print.
    pub fn name(&self) -> &'static str {
        match self {
            OpencodeAuthOp::List => "list",
            OpencodeAuthOp::SetApiKey { .. } => "setApiKey",
            OpencodeAuthOp::Logout { .. } => "logout",
            OpencodeAuthOp::BeginOauth { .. } => "beginOauth",
            OpencodeAuthOp::PollOauth { .. } => "pollOauth",
            OpencodeAuthOp::SubmitCode { .. } => "submitCode",
            OpencodeAuthOp::CancelOauth { .. } => "cancelOauth",
            OpencodeAuthOp::ClearWriter { .. } => "clearWriter",
            OpencodeAuthOp::RefreshModels { .. } => "refreshModels",
        }
    }

    /// The provider this op names, when it names one. A catalog id, never a
    /// secret.
    pub fn provider(&self) -> Option<&str> {
        match self {
            OpencodeAuthOp::SetApiKey { provider, .. }
            | OpencodeAuthOp::Logout { provider }
            | OpencodeAuthOp::BeginOauth { provider, .. }
            | OpencodeAuthOp::PollOauth { provider }
            | OpencodeAuthOp::SubmitCode { provider, .. }
            | OpencodeAuthOp::CancelOauth { provider } => Some(provider.as_str()),
            OpencodeAuthOp::RefreshModels { changed_provider } => changed_provider.as_deref(),
            OpencodeAuthOp::List | OpencodeAuthOp::ClearWriter { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SessionResumePolicy {
    #[default]
    Required,
    /// Runtime-only required resume of a corroborated parked session.
    RequiredPark,
    Provisional,
}

/// One exact, already-authorized source for [`Command::AttachTaskRef`].
///
/// The URL on the command carries the private capability. These public refs
/// identify content and determine its runtime-local path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskRefSource {
    Artifact { r#ref: String, filename: String },
}

/// Text provisioned into an agent's memory scratch directory.
#[derive(Clone)]
pub struct AgentFile {
    pub relative_path: String,
    pub content: String,
}

impl std::fmt::Debug for AgentFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentFile")
            .field("relative_path", &self.relative_path)
            .field("bytes", &self.content.len())
            .finish()
    }
}

/// Source agent + session to fork from. When present, `perform_spawn` copies
/// the source's JSONL into the fork's session file before launching
/// `claude --resume <new_session_id>`.
#[derive(Debug, Clone)]
pub struct ForkSource {
    /// The source agent's existing session UUID (the JSONL filename).
    pub session_id: String,
    /// The source agent's wire agent id — used to look up the live
    /// `SupervisorHandle` so the runtime can resolve source cwd + branch.
    pub agent_id: AgentId,
    /// Unique control-plane spawn-attempt correlation id.
    pub attempt_id: String,
    /// Immutable Claude capture shared by credential reissues.
    pub capture_id: Option<uuid::Uuid>,
    pub reuse_capture: bool,
}

/// A file provisioned before an agent process starts.
#[derive(Debug, Clone)]
pub struct SpawnFile {
    pub path: String,
    pub content: String,
}

/// Opaque filesystem witnesses are decimal device/inode pairs rather than JSON
/// numbers: a control plane must echo even a 64-bit inode without rounding.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetainedDirectory {
    pub root: Box<str>,
    pub target: Option<Box<str>>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RetainedEntry {
    Workspace {
        agent_id: String,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<uuid::Uuid>,
        revision: uuid::Uuid,
        ordinal: u64,
        owner_ordinal: u64,
        path: String,
        workspace: RetainedDirectory,
        agent_dir: RetainedDirectory,
        runtime_dir: RetainedDirectory,
    },
    SessionLocator {
        agent_id: String,
        revision: uuid::Uuid,
    },
}

impl RetainedEntry {
    pub fn agent_id(&self) -> &str {
        match self {
            Self::Workspace { agent_id, .. } | Self::SessionLocator { agent_id, .. } => agent_id,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RetainedScope {
    Workspace,
    Agent,
    Locator,
}

/// The branches of one repository that a `PruneBranches` must keep.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchKeepSet {
    pub repo_url: String,
    /// Bare branch names, without `refs/heads/`.
    pub keep_branches: Vec<String>,
}

/// Inbound commands (from control plane / harness).
// SpawnAgent carries substantially more data than other variants by design;
// the enum itself is short-lived and typically moved, not cloned en-masse.
#[allow(clippy::large_enum_variant)]
#[derive(Clone)]
pub enum Command {
    ConfigureToolchains {
        toolchains: Vec<crate::toolchain::ToolchainPin>,
        repo_retention_days: super::RepoRetentionPolicies,
        retention_complete: bool,
    },
    RewrapAccountSecrets {
        result: serde_json::Value,
    },
    ProviderOp {
        provider: super::GitProviderKind,
        repo_url: String,
        token: SecretString,
        existence_token: Option<SecretString>,
        auth_scheme: super::GitAuthScheme,
        deadline_ms: u64,
        op: super::ProviderOperation,
        result_features: Vec<super::ProviderResultFeature>,
        admitted_at: std::time::Instant,
    },
    McpOAuthRefresh {
        integration_id: String,
        server_url: String,
        client_id: String,
        refresh_token: SecretString,
        sealing_context: crate::kbs::key_store::SealingContext,
        admitted_at: std::time::Instant,
    },
    UpdateMcpServers {
        agent_id: AgentId,
        execution_generation: u64,
        spawn_incarnation_id: uuid::Uuid,
        mcp_config_revision: u64,
        servers: std::collections::HashMap<String, super::McpUpstreamServer>,
    },
    SpawnAgent {
        agent_id: AgentId,
        /// Task the agent belongs to. Immutable for an agent id; the durable
        /// outbox keys delivery fairness by it.
        task_id: String,
        adapter: String,
        spawn: Box<SpawnConfig>,
        mcp: McpConfig,
        /// Git credentials + worktree config. If set, the runtime clones/fetches
        /// the repo and creates a worktree for the agent.
        git: Option<GitConfig>,
        /// Read-only checkouts to place INSIDE a repo-less agent's scratch
        /// workspace, one per directly linked project (see `LinkedRepo`).
        /// Empty for every other spawn; never combined with `git`.
        linked_repos: Vec<LinkedRepo>,
        initial_prompt: Option<String>,
        /// CLI session ID for resuming a previous session. Passed by the control
        /// plane when respawning a crashed agent. `None` for fresh sessions.
        session_id: Option<String>,
        /// A provisional Codex session may start a replacement thread only
        /// after the runtime proves the recorded rollout never materialized.
        session_resume_policy: SessionResumePolicy,
        /// When set, the new agent is a fork: its session file is populated by
        /// copying the source agent's JSONL (with rewritten sessionId/cwd),
        /// and its worktree branch is cut from the source agent's current HEAD.
        fork_from: Option<ForkSource>,
        project_slug: String,
        files: Vec<SpawnFile>,
    },
    StopAgent {
        agent_id: AgentId,
        reason: Option<String>,
        keep_worktree: bool,
        expected_execution_generation: Option<u64>,
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
    },
    SendInput {
        agent_id: AgentId,
        text: String,
        /// Opaque id from the control plane's UserChat event. Echoed back in
        /// `Signal::InputSent` so the control plane can correlate delivery.
        triggering_event_id: Option<String>,
        /// Control-plane-generated id for THIS delivery attempt (distinct
        /// from `triggering_event_id`, which may repeat and is absent for most
        /// system-originated inputs). Also identifies a held input for
        /// cancellation. Echoed back on the `AgentStateChanged` whose turn
        /// this exact input started — the runtime's proof of delivery,
        /// replacing the dropped `consumeAtTurnEpoch` design. `None` for
        /// every writer except a tagged outbox `SendInput`.
        delivery_attempt_id: Option<String>,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        /// A validator's Result-review assignment: forward only while the
        /// agent's worktree is detached at this commit (`CheckoutReviewHead`
        /// put it there). Never checks anything out itself.
        review_head_sha: Option<String>,
    },
    /// Detach a live validator's own worktree at the reviewed commit. The
    /// control plane sends it before claiming the assignment it gates.
    CheckoutReviewHead {
        agent_id: AgentId,
        sha: String,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    CancelQueuedInput {
        agent_id: AgentId,
        delivery_attempt_id: String,
        spawn_incarnation_id: uuid::Uuid,
    },
    InterruptAgent {
        agent_id: AgentId,
        expected_execution_generation: Option<u64>,
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
        expected_turn_epoch: Option<u64>,
    },
    /// Ask the agent to compact its own conversation history. Each adapter has
    /// its own way in — a slash command for PTY adapters, a protocol call for
    /// the HTTP ones — so the supervisor/protocol decides what "compact" means;
    /// this command only carries the intent and the generation fence.
    CompactAgent {
        agent_id: AgentId,
        expected_execution_generation: Option<u64>,
    },
    GetGitPushStatus {
        agent_id: AgentId,
        push_id: String,
    },
    SetGitPushSshPermission {
        push_id: String,
        permission_id: uuid::Uuid,
        allowed: bool,
    },
    RefuseGitPushCredentialRenewal {
        push_id: String,
        renewal_id: uuid::Uuid,
        repo_url: String,
    },
    RenewGitPushCredential {
        push_id: String,
        renewal_id: uuid::Uuid,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        probe_credential: Option<super::RepoProbeCredential>,
        git_token: SecretString,
        auth_scheme: super::GitAuthScheme,
        credential_expires_at: Option<String>,
    },
    /// Push a branch to origin with fresh credentials, after the coordinator
    /// worktree's `pre-push` hook passes.
    ///
    /// Requires the agent's proven existing checkout for the verified store,
    /// but not a live process. The checkout supplies the pre-push hook; only
    /// the push credential may write Git. The optional read credential is
    /// limited to checking the repository ID.
    ///
    /// The ACK confirms the start. The hook and push run in the background and
    /// report through `PrePushHookStarted` and `GitPushFinished`.
    GitPush {
        pinned: Option<crate::wire::PinnedPush>,
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        probe_credential: Option<super::RepoProbeCredential>,
        git_token: SecretString,
        auth_scheme: Option<super::GitAuthScheme>,
        credential_expires_at: Option<String>,
        branch: String,
        /// Control-plane id of this logical push; echoed on
        /// `PrePushHookStarted` and `GitPushFinished`.
        push_id: String,
        /// Exact remote destination value, independent of fetched tracking refs.
        expected_remote_head_sha: Option<String>,
        /// Durable prior authorized attempt under this same immutable lease.
        already_landed_proof_sha: Option<String>,
        pre_push_hook_timeout_secs: u32,
        /// Base branch the pushed commit must merge into cleanly. When set,
        /// the push fetches origin and refuses a head whose merge with
        /// `origin/<base>` conflicts, before the hook and again at the push.
        merge_check_base: Option<String>,
    },
    /// Push the agent's branch via SSH using a user-supplied private key.
    ///
    /// SECURITY:
    /// - `ssh_private_key` must NEVER appear in logs and must NEVER be
    ///   persisted. libgit2 authenticates with it from runtime memory (no
    ///   on-disk keyfile, no ssh-agent socket, no child process); see
    ///   `repo::PushTarget::ssh_verified`.
    /// - Use the frozen task execution and its existing verified store. Do
    ///   not allocate a store, perform a REST probe, or fall back to token push.
    /// - Require a provisioned host-key pin for the exact SSH destination.
    GitPushSsh {
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        task_id: String,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        worktree_path: String,
        ssh_private_key: SecretString,
        branch: String,
        push_id: String,
        /// Exact remote destination value, independent of fetched tracking refs.
        expected_remote_head_sha: Option<String>,
        /// Durable prior authorized attempt under this same immutable lease.
        already_landed_proof_sha: Option<String>,
        pre_push_hook_timeout_secs: u32,
    },
    /// Request current snapshot (harness debugging).
    QueryStatus {
        agent_id: AgentId,
    },
    /// Start or continue authentication for a CLI adapter.
    AuthenticateCLI {
        adapter_type: String,
        credentials: Option<SecretMap>,
    },
    /// Provide auth code or other user input to an in-progress auth flow.
    ProvideAuthInput {
        adapter_type: String,
        input: SecretString,
    },
    /// Read or write opencode's credential store on this runtime host.
    ///
    /// `env` is the runtime's stored environment map, sent with every op. It
    /// is laid over the runtime process environment to resolve the store
    /// opencode agents actually read, so a host whose `XDG_DATA_HOME` comes
    /// from `runtimes.env` is managed correctly. It also carries provider
    /// api-key variables, which is why it never reaches a log line.
    OpencodeAuth {
        op: OpencodeAuthOp,
        env: SecretMap,
    },
    /// Provide answers to an AskUserQuestion dialog. Each answer corresponds
    /// to one question in order. The runtime navigates the dialog automatically.
    ProvideAnswers {
        agent_id: AgentId,
        answers: Vec<QuestionAnswer>,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Provide feedback to a session feedback prompt.
    /// Writes the option key to PTY (single digit, no Enter).
    ProvideFeedback {
        agent_id: AgentId,
        option: String,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Remove a worktree without requiring a live agent. Used for cleanup
    /// when a task reaches terminal state and the agent is already gone.
    ///
    /// A supplied `repo_url` must be paired with the verified forge owner.
    /// Without the pair, removal requires independent local ownership proof
    /// for the exact workspace. Prune only the positively identified store.
    ///
    /// SECURITY: `worktree_path` is an absolute path supplied over the wire,
    /// which makes this an arbitrary-recursive-delete primitive. It is bounded
    /// by canonicalising the path and rejecting anything that does not resolve
    /// strictly under `<repos_dir>/worktrees/` — enforced whether or not
    /// `repo_url` is present. Do not remove that check.
    RemoveWorktree {
        repo_url: Option<String>,
        verified_owner: Option<super::VerifiedRepoOwner>,
        worktree_path: String,
        expected_agent_id: Option<AgentId>,
        expected_execution_generation: Option<u64>,
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
    },
    /// Run the project's cleanup command inside a worktree that is being KEPT,
    /// to drop the build artifacts a finished agent left in it.
    ///
    /// SECURITY: arbitrary shell plus a caller-supplied path. Confined exactly
    /// like [`Command::RemoveWorktree`] — canonicalise, refuse anything not
    /// strictly under `<repos_dir>/worktrees/<bucket>/<agent>` — and, because
    /// worktree dirs are named by agent id, the leaf must equal
    /// `expected_agent_id`. Refused outright for an agent that is live or
    /// spawning: the engine only ever cleans a directory nobody is using.
    CleanWorktree {
        worktree_path: String,
        command: String,
        expected_agent_id: AgentId,
        expected_execution_generation: u64,
        timeout_secs: u64,
    },
    RemoveCheckout {
        agent_id: AgentId,
    },
    RemoveAgent {
        agent_id: AgentId,
    },
    ListAgentIds {
        after: Option<i32>,
    },
    ListRetainedMetadata {
        page_size: usize,
        cursor: Option<String>,
    },
    ReconcileRetainedMetadata {
        entry: crate::types::RetainedEntry,
        scope: crate::types::RetainedScope,
    },
    /// Delete stale local branches (`refs/heads/*`) of every bare clone under
    /// `--repos-dir`. `repos` is the KEEP set by repo URL; a clone without an
    /// entry keeps no names. The runtime deletes only merged branches that no
    /// checkout, symbolic ref or recent spawn holds, within
    /// [`crate::repo::PRUNE_BRANCHES_BUDGET`], and answers
    /// `{ deleted, failed, reposSkipped }` in the ack `result`.
    PruneBranches {
        repos: Vec<BranchKeepSet>,
    },
    /// Enumerate worktree directories on disk. Read-only: it never deletes,
    /// prunes, or repairs anything — the control plane inspects the listing and
    /// follows up with per-path `RemoveWorktree` for whatever it decides to
    /// reclaim.
    ///
    /// `repo_url` is optional because the motivating case cannot supply it:
    /// deleting a project cascades its `agents` rows away without telling the
    /// runtime, so the control plane is left hunting orphans for a repo it can
    /// no longer name. `None` scans every repo under `<repos_dir>/worktrees/`.
    ///
    /// `include_sizes` defaults to false: the sweeper only needs `path` +
    /// `has_gitdir` to act, and those are nearly free, while sizing walks every
    /// file on the host (~155s, past the 30s ack budget). Callers wanting sizes
    /// opt in and raise their own timeout.
    ListWorktrees {
        repo_url: Option<String>,
        verified_owner: Option<super::VerifiedRepoOwner>,
        include_sizes: bool,
        page_size: usize,
        cursor: Option<String>,
        check_paths: Option<Vec<String>>,
    },
    /// Read-only snapshot of one agent's worktree: HEAD sha, branch, and
    /// whether anything is uncommitted. Answered synchronously in the command
    /// ack `result` so the control plane's commit-claim gate can check a
    /// `finish_task` / `finish_assignment` claim against the live tree.
    WorktreeStatus {
        agent_id: AgentId,
        expected_execution_generation: Option<u64>,
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
        include_stream_barrier: bool,
        /// The task's base branch. When present the ack also reports whether
        /// the assigned ref's tree differs from its fork point with this base.
        base_branch: Option<String>,
    },
    /// Check fetched source/base commits in memory without changing refs or worktrees.
    InspectGitMergeability {
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        branch: String,
        base_branch: String,
        expected_head_sha: String,
    },
    /// Resolve merge parents and prove Result acceptance ancestry.
    ///
    /// Reads the shared bare clone resolved from `--repos-dir` + `repo_url`,
    /// so it answers after the agent process has stopped. `agent_id` is for logging only.
    InspectGitMerge {
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        submitted_sha: String,
        accepted_head_sha: Option<String>,
        merge_sha: String,
        canonical_branch_ref: Option<String>,
    },
    /// The commits `refs/heads/<branch>` carries that its base does not, oldest
    /// first, each with the align key the control plane reconciles on.
    ///
    /// Answers the branch the agent was assigned, never HEAD: HEAD can be a
    /// detour checkout while the assigned branch sits where it was. Reads the
    /// shared bare clone resolved from `--repos-dir` + `repo_url`, so a stopped
    /// agent's branch still answers. `agent_id` is for logging only.
    ListBranchCommits {
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        branch: String,
        base_branch: Option<String>,
        /// Shas the control plane already holds artifacts for. Their keys come
        /// back in `known`, which is how a row whose object is unreachable but
        /// not yet pruned can still be recognised.
        known_shas: Vec<String>,
    },
    /// Reset a manager agent's detached-HEAD worktree to the latest remote ref.
    RefreshWorktree {
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        git_token: SecretString,
        auth_scheme: Option<super::GitAuthScheme>,
        default_branch: String,
    },
    /// Admit best-effort bare repository preparation without an agent execution.
    PrepareRepo {
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        git_token: SecretString,
        auth_scheme: Option<super::GitAuthScheme>,
    },
    /// Fetch the bare clone with fresh credentials, leaving the worktree intact.
    /// Used to give a coordinator/worker a current view of `origin/*` without
    /// rewinding its branch (unlike `RefreshWorktree`, which resets HEAD).
    ///
    /// Credentialed fetch of origin into the agent's bare clone (agents can't
    /// fetch themselves). Used before a rebase so the worktree sees a fresh
    /// `origin/<default_branch>`.
    FetchRepo {
        request_head: Option<(u64, String)>,
        deadline_ms: Option<u64>,
        agent_id: AgentId,
        repo_url: String,
        verified_owner: super::VerifiedRepoOwner,
        branch: Option<String>,
        git_token: SecretString,
        auth_scheme: Option<super::GitAuthScheme>,
    },
    /// Raw bytes to write directly to PTY stdin (bypasses adapter formatting).
    PtyInput {
        agent_id: AgentId,
        data: Vec<u8>,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Resize the agent's PTY and vt100 parser.
    PtyResize {
        agent_id: AgentId,
        rows: u16,
        cols: u16,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Start streaming raw PTY output for this agent.
    PtyStreamStart {
        agent_id: AgentId,
        stream_id: String,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Stop streaming raw PTY output for this agent.
    PtyStreamStop {
        agent_id: AgentId,
        stream_id: String,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Nobody is watching this agent's PTY: drop every stream id and put the
    /// terminal back on the geometry it was spawned with.
    ///
    /// A `PtyStreamStop` names one stream, and the control plane can only name
    /// a stream it still holds. When a detach's stop is never delivered the id
    /// dies on the control-plane side and the runtime keeps emitting
    /// `PtyOutput` nobody reads. Only the control plane can tell that no viewer
    /// is left, so this is how it says so.
    PtyStreamStopAll {
        agent_id: AgentId,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Publish paired memory bodies and version tokens before delivering a notice.
    /// The accepted result is `{ "files": [{ "relativePath": ..., "path": ... }] }`.
    WriteAgentFiles {
        agent_id: AgentId,
        project_slug: String,
        files: Vec<AgentFile>,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Download uploads into the agent directory, grouped by source task and upload id.
    AttachUploads {
        agent_id: AgentId,
        project_slug: String,
        task_number: u64,
        files: Vec<UploadEntry>,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Materialize one artifact in the agent directory.
    /// The accepted command result is `{ "path": <absolute path> }`.
    AttachTaskRef {
        agent_id: AgentId,
        /// Canonical calling-task ref, not the task which owns the source.
        task_id: String,
        /// Durable wire name of the receiving agent.
        agent_wire_name: String,
        source: TaskRefSource,
        /// Signed exact-source capability URL minted by the control plane.
        url: String,
        size_bytes: u64,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// Materialize an exact wireframe revision and its matching screenshot in
    /// the agent directory. The accepted result contains `ref`, `path`,
    /// and `preview_path`.
    AttachWireframeBundle {
        agent_id: AgentId,
        task_id: String,
        r#ref: String,
        json_url: String,
        png_url: String,
        json_sha256: String,
        json_size_bytes: u64,
        png_max_bytes: u64,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
    },
    /// One-shot probe: spawn a fresh `claude` REPL in the given cwd, send
    /// `/usage`, capture and parse the rendered TUI, emit `ClaudeUsageReport`.
    /// Has no `agent_id` — it doesn't touch any live agent. `cwd` is supplied
    /// by the control plane (typically a manager worktree path).
    QueryClaudeUsage {
        cwd: std::path::PathBuf,
    },
    /// Spawn a dev server for the agent.  `command` is a shell string executed
    /// with `sh -c`; `cwd` is a path relative to the agent's worktree root
    /// (e.g. `"."` or `"app"`); `dev_server_id` is a control-plane ULID echoed
    /// back in `DevServerStarted` / `DevServerStopped` / `DevServerFailed`.
    ///
    /// Replaces any existing dev server for this agent: the old server is killed
    /// and `DevServerStopped(old)` is emitted before `DevServerStarted(new)`.
    RunDevServer {
        agent_id: AgentId,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        dev_server_id: String,
        command: String,
        cwd: String,
    },
    /// Stop the agent's running dev server.  Emits `DevServerStopped`.
    StopDevServer {
        agent_id: AgentId,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        expected_dev_server_id: String,
    },
    /// Read a file from `path` (relative to the agent's worktree root OR the
    /// agent's artifacts dir) and emit `AgentArtifact` with base64 contents
    /// and a mime type inferred from the extension.
    PresentFile {
        agent_id: AgentId,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        /// Path within the agent directory.
        path: String,
        title: String,
        /// Caller-minted id echoed back on the resulting `AgentArtifact`
        /// signal so the control plane can correlate the two.
        present_id: String,
        upload_url: String,
        max_bytes: u64,
    },
    /// Read one bounded wireframe JSON file from the agent's fenced workspace.
    PresentWireframe {
        agent_id: AgentId,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        path: String,
        present_id: String,
    },
    /// Assemble a **single zip** with everything recoverable about one agent
    /// session and stream it to the control plane over HTTP.
    ///
    /// Deliberately liveness-INDEPENDENT: every path is reconstructed from
    /// `--repos-dir` + `agent_id` + `repo_url` (the same derivation
    /// [`Command::PurgeAgentSession`] uses), so an export works long after the
    /// agent process exited. Looking the agent up in the live map — what the
    /// old codex-only export command did — is exactly what made downloads need a
    /// running pid.
    ///
    /// Bytes never travel over the WS wire: `AgentArtifact.contents` is capped
    /// well below a real transcript (p90 ≈ 2 MB, max ≈ 17 MB measured). The
    /// runtime GETs the control plane's event stream, builds the zip on its own
    /// disk, and POSTs it back — the ack here only means "accepted".
    ExportAgentSession {
        agent_id: AgentId,
        /// Which adapter's transcript layout to collect. Not read from the live
        /// handle: there may not be one.
        adapter: String,
        /// Provider session id, when the control plane knows one.
        session_id: Option<String>,
        /// `None`/empty means the agent ran in a scratch workspace.
        repo_url: Option<String>,
        verified_owner: Option<super::VerifiedRepoOwner>,
        worktree_path: Option<String>,
        /// Correlation id, also used to name the staging directory.
        export_id: String,
        /// Absolute URL (token in query) streaming the session's events as
        /// NDJSON. A non-2xx here is fatal — an export with no events is
        /// worthless.
        events_url: String,
        /// Absolute URL (token in query) the finished zip is POSTed to.
        /// A failed export POSTs an empty body plus `X-Unc-Export-Error`.
        upload_url: String,
        /// Verbatim JSON object the runtime uses as the base of `manifest.json`,
        /// merging its own `files`/`warnings`/`truncatedPtyRecording`/
        /// `runtimeVersion` on top.
        manifest: String,
    },
    /// Open a reverse-proxy WebSocket tunnel back to the control plane and
    /// bridge HTTP/WS traffic between the control plane and the agent's running
    /// dev server or playwright dashboard.  The runtime resolves the tunnel WS
    /// URL from its own control-plane connection base plus `tunnel_id` and
    /// `token` (see [`crate::preview_tunnel::build_tunnel_url`]) — it does NOT
    /// trust an absolute URL from the control plane, which may be CDN-fronted
    /// and not proxy the upgrade.  `token` is the HS256 JWT passed as `?token=`
    /// for the control plane to verify.  Handled entirely at the WsClient layer
    /// — never reaches the engine.
    StartPreviewTunnel {
        agent_id: AgentId,
        tunnel_id: String,
        token: String,
        /// Which local service the tunnel should proxy to.
        service: PreviewService,
    },
    /// Tear down the tunnel identified by `tunnel_id`.  No-op if it is already
    /// gone.  Handled at the WsClient layer.
    StopPreviewTunnel {
        agent_id: AgentId,
        tunnel_id: String,
        /// Which service this tunnel was serving. Used on teardown to decide
        /// whether to also kill the agent's playwright dashboard process.
        service: PreviewService,
        expected_execution_generation: Option<u64>,
    },
    /// Permanently delete an agent's Claude CLI session transcript directory
    /// (`<claude-config>/projects/<hash(cwd)>`), keyed on the agent's worktree
    /// cwd. Sent only from permanent-delete paths (task-data retention, project
    /// delete) — NOT normal terminal teardown, since a resumed task replays that
    /// transcript at the same cwd hash.
    ///
    /// The runtime uses execution-bound evidence of the original absolute cwd,
    /// even if the workspace is gone. Repository and path hints cannot replace
    /// that evidence.
    ///
    /// SECURITY: like `RemoveWorktree` this is a recursive-delete primitive; the
    /// handler asserts the resolved directory sits under `<claude-config>/projects/`
    /// before removing it. Only Claude's cwd-keyed transcript store is per-agent;
    /// codex/opencode use shared session stores and are intentionally out of scope.
    PurgeAgentSession {
        repo_url: Option<String>,
        verified_owner: Option<super::VerifiedRepoOwner>,
        task_id: String,
        expected_execution_generation: u64,
        expected_spawn_incarnation_id: uuid::Uuid,
        worktree_path: Option<String>,
        agent_id: AgentId,
    },
}

/// Which local service a preview tunnel proxies to.
///
/// Wire representation uses `kebab-case` to match the TypeScript discriminated
/// union: `"dev-server"` | `"playwright"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PreviewService {
    /// Proxy to the agent's running dev server (`RunDevServer`).
    DevServer,
    /// Proxy to the agent's lazily-spawned `playwright-cli show` dashboard.
    Playwright,
}

/// Truncate a string to at most `max_bytes`, snapping to a char boundary.
impl Command {
    /// The agent this command targets, if any. Used to attribute
    /// command-handling logs/traces. `None` for agent-less commands
    /// (auth, worktree enumeration/removal, task-upload cleanup, usage probe).
    pub fn agent_id(&self) -> Option<&str> {
        match self {
            Command::UpdateMcpServers { agent_id, .. }
            | Command::SpawnAgent { agent_id, .. }
            | Command::StopAgent { agent_id, .. }
            | Command::SendInput { agent_id, .. }
            | Command::CheckoutReviewHead { agent_id, .. }
            | Command::CancelQueuedInput { agent_id, .. }
            | Command::InterruptAgent { agent_id, .. }
            | Command::CompactAgent { agent_id, .. }
            | Command::GetGitPushStatus { agent_id, .. }
            | Command::GitPush { agent_id, .. }
            | Command::GitPushSsh { agent_id, .. }
            | Command::QueryStatus { agent_id }
            | Command::ProvideAnswers { agent_id, .. }
            | Command::ProvideFeedback { agent_id, .. }
            | Command::WorktreeStatus { agent_id, .. }
            | Command::InspectGitMerge { agent_id, .. }
            | Command::InspectGitMergeability { agent_id, .. }
            | Command::ListBranchCommits { agent_id, .. }
            | Command::RefreshWorktree { agent_id, .. }
            | Command::FetchRepo { agent_id, .. }
            | Command::PtyInput { agent_id, .. }
            | Command::PtyResize { agent_id, .. }
            | Command::PtyStreamStart { agent_id, .. }
            | Command::PtyStreamStop { agent_id, .. }
            | Command::PtyStreamStopAll { agent_id, .. }
            | Command::WriteAgentFiles { agent_id, .. }
            | Command::AttachUploads { agent_id, .. }
            | Command::AttachTaskRef { agent_id, .. }
            | Command::AttachWireframeBundle { agent_id, .. }
            | Command::RunDevServer { agent_id, .. }
            | Command::StopDevServer { agent_id, .. }
            | Command::PresentFile { agent_id, .. }
            | Command::PresentWireframe { agent_id, .. }
            | Command::ExportAgentSession { agent_id, .. }
            | Command::StartPreviewTunnel { agent_id, .. }
            | Command::StopPreviewTunnel { agent_id, .. }
            | Command::RemoveCheckout { agent_id }
            | Command::RemoveAgent { agent_id }
            | Command::PurgeAgentSession { agent_id, .. } => Some(agent_id.0.as_str()),
            Command::CleanWorktree {
                expected_agent_id, ..
            } => Some(expected_agent_id.0.as_str()),
            Command::PrepareRepo { .. }
            | Command::SetGitPushSshPermission { .. }
            | Command::RefuseGitPushCredentialRenewal { .. }
            | Command::RenewGitPushCredential { .. }
            | Command::ProviderOp { .. }
            | Command::RewrapAccountSecrets { .. }
            | Command::McpOAuthRefresh { .. }
            | Command::AuthenticateCLI { .. }
            | Command::ProvideAuthInput { .. }
            | Command::ConfigureToolchains { .. }
            | Command::OpencodeAuth { .. }
            | Command::RemoveWorktree { .. }
            | Command::ListAgentIds { .. }
            | Command::ListRetainedMetadata { .. }
            | Command::ReconcileRetainedMetadata { .. }
            | Command::PruneBranches { .. }
            | Command::ListWorktrees { .. }
            | Command::QueryClaudeUsage { .. } => None,
        }
    }

    /// The task this command targets, if the command carries one. Only the
    /// upload commands are task-scoped in the runtime.
    pub fn task_id(&self) -> Option<&str> {
        match self {
            Command::AttachTaskRef { task_id, .. }
            | Command::AttachWireframeBundle { task_id, .. } => Some(task_id.as_str()),
            _ => None,
        }
    }

    /// Stable variant name for span/log fields.
    pub fn kind(&self) -> &'static str {
        match self {
            Command::ProviderOp { .. } => "ProviderOp",
            Command::RewrapAccountSecrets { .. } => "RewrapAccountSecrets",
            Command::McpOAuthRefresh { .. } => "McpOAuthRefresh",
            Command::UpdateMcpServers { .. } => "UpdateMcpServers",
            Command::SpawnAgent { .. } => "SpawnAgent",
            Command::StopAgent { .. } => "StopAgent",
            Command::SendInput { .. } => "SendInput",
            Command::CheckoutReviewHead { .. } => "CheckoutReviewHead",
            Command::CancelQueuedInput { .. } => "CancelQueuedInput",
            Command::InterruptAgent { .. } => "InterruptAgent",
            Command::CompactAgent { .. } => "CompactAgent",
            Command::GetGitPushStatus { .. } => "GetGitPushStatus",
            Command::SetGitPushSshPermission { .. } => "SetGitPushSshPermission",
            Command::RefuseGitPushCredentialRenewal { .. } => "RefuseGitPushCredentialRenewal",
            Command::RenewGitPushCredential { .. } => "RenewGitPushCredential",
            Command::GitPush { .. } => "GitPush",
            Command::GitPushSsh { .. } => "GitPushSsh",
            Command::QueryStatus { .. } => "QueryStatus",
            Command::AuthenticateCLI { .. } => "AuthenticateCLI",
            Command::ProvideAuthInput { .. } => "ProvideAuthInput",
            Command::ConfigureToolchains { .. } => "ConfigureToolchains",
            Command::OpencodeAuth { .. } => "OpencodeAuth",
            Command::ProvideAnswers { .. } => "ProvideAnswers",
            Command::ProvideFeedback { .. } => "ProvideFeedback",
            Command::RemoveWorktree { .. } => "RemoveWorktree",
            Command::CleanWorktree { .. } => "CleanWorktree",
            Command::RemoveCheckout { .. } => "RemoveCheckout",
            Command::RemoveAgent { .. } => "RemoveAgent",
            Command::ListAgentIds { .. } => "ListAgentIds",
            Command::ListRetainedMetadata { .. } => "ListRetainedMetadata",
            Command::ReconcileRetainedMetadata { .. } => "ReconcileRetainedMetadata",
            Command::PruneBranches { .. } => "PruneBranches",
            Command::ListWorktrees { .. } => "ListWorktrees",
            Command::WorktreeStatus { .. } => "WorktreeStatus",
            Command::InspectGitMerge { .. } => "InspectGitMerge",
            Command::InspectGitMergeability { .. } => "InspectGitMergeability",
            Command::ListBranchCommits { .. } => "ListBranchCommits",
            Command::RefreshWorktree { .. } => "RefreshWorktree",
            Command::FetchRepo { .. } => "FetchRepo",
            Command::PrepareRepo { .. } => "PrepareRepo",
            Command::PtyInput { .. } => "PtyInput",
            Command::PtyResize { .. } => "PtyResize",
            Command::PtyStreamStart { .. } => "PtyStreamStart",
            Command::PtyStreamStop { .. } => "PtyStreamStop",
            Command::PtyStreamStopAll { .. } => "PtyStreamStopAll",
            Command::WriteAgentFiles { .. } => "WriteAgentFiles",
            Command::AttachUploads { .. } => "AttachUploads",
            Command::AttachTaskRef { .. } => "AttachTaskRef",
            Command::AttachWireframeBundle { .. } => "AttachWireframeBundle",
            Command::QueryClaudeUsage { .. } => "QueryClaudeUsage",
            Command::RunDevServer { .. } => "RunDevServer",
            Command::StopDevServer { .. } => "StopDevServer",
            Command::PresentFile { .. } => "PresentFile",
            Command::PresentWireframe { .. } => "PresentWireframe",
            Command::ExportAgentSession { .. } => "ExportAgentSession",
            Command::StartPreviewTunnel { .. } => "StartPreviewTunnel",
            Command::StopPreviewTunnel { .. } => "StopPreviewTunnel",
            Command::PurgeAgentSession { .. } => "PurgeAgentSession",
        }
    }

    pub fn to_log(&self) -> String {
        match self {
            Command::ProviderOp { .. } => "ProviderOp(credentials=<redacted>)".into(),
            Command::RewrapAccountSecrets { result } => format!("RewrapAccountSecrets(secrets={}, failures={})", result["secrets"].as_array().map_or(0, Vec::len), result["failures"].as_array().map_or(0, Vec::len)),
            Command::McpOAuthRefresh { .. } => "McpOAuthRefresh(credentials=<redacted>)".into(),
            Command::UpdateMcpServers { agent_id, .. } => format!("UpdateMcpServers(agent_id={agent_id}, credentials=<redacted>)"),
            Command::SpawnAgent {
                agent_id,
                adapter,
                session_id,
                initial_prompt,
                fork_from,
                ..
            } => format!(
                "SpawnAgent(agent_id={}, adapter={}, session_id={:?}, fork_from={:?}, initial_prompt_len={:?})",
                agent_id,
                adapter,
                session_id,
                fork_from
                    .as_ref()
                    .map(|f| format!("{}@{}", f.agent_id, f.session_id)),
                initial_prompt.as_ref().map(|s| s.len())
            ),
            Command::StopAgent {
                agent_id,
                reason,
                keep_worktree,
                expected_execution_generation,
                expected_spawn_incarnation_id,
            } => format!(
                "StopAgent(agent_id={}, reason={:?}, keep_worktree={}, expected_execution_generation={:?}, expected_spawn_incarnation_id={:?})",
                agent_id,
                reason,
                keep_worktree,
                expected_execution_generation,
                expected_spawn_incarnation_id,
            ),
            Command::RemoveWorktree {
                repo_url,
                worktree_path,
                ..
            } => format!(
                "RemoveWorktree(repo_url={:?}, worktree_path={:?})",
                repo_url, worktree_path
            ),
            Command::CleanWorktree {
                worktree_path,
                expected_agent_id,
                expected_execution_generation,
                timeout_secs,
                ..
            } => format!(
                "CleanWorktree(worktree_path={:?}, expected_agent_id={}, expected_execution_generation={}, timeout_secs={})",
                worktree_path, expected_agent_id, expected_execution_generation, timeout_secs
            ),
            Command::RemoveCheckout { agent_id } | Command::RemoveAgent { agent_id } => {
                format!("{}(agent_id={agent_id})", self.kind())
            }
            Command::ListAgentIds { after } => format!("ListAgentIds(after={after:?})"),
            Command::ListRetainedMetadata { .. } => "ListRetainedMetadata".to_owned(),
            Command::ReconcileRetainedMetadata { entry,.. } => format!("ReconcileRetainedMetadata(agent_id={})",entry.agent_id()),
            Command::PruneBranches { repos } => format!(
                "PruneBranches(repos={}, keep_branches={})",
                repos.len(),
                repos.iter().map(|repo| repo.keep_branches.len()).sum::<usize>()
            ),
            Command::ListWorktrees {
                repo_url,
                include_sizes,
                page_size,
                cursor,
                check_paths,
                ..
            } => {
                format!(
                    "ListWorktrees(repo_url={:?}, include_sizes={}, page_size={}, cursor={}, check_paths={:?})",
                    repo_url, include_sizes, page_size, cursor.is_some(), check_paths.as_ref().map(Vec::len)
                )
            }
            Command::WorktreeStatus { agent_id, .. } => {
                format!("WorktreeStatus(agent_id={})", agent_id)
            }
            Command::InspectGitMergeability {
                repo_url,
                branch,
                base_branch,
                ..
            } => format!(
                "InspectGitMergeability(repo_url={repo_url:?}, branch={branch:?}, base={base_branch:?})"
            ),
            Command::InspectGitMerge {
                agent_id,
                repo_url,
                submitted_sha,
                accepted_head_sha,
                merge_sha,
                canonical_branch_ref,
                ..
            } => format!(
                "InspectGitMerge(agent_id={}, repo_url={:?}, submitted_sha={}, accepted_head_sha={:?}, merge_sha={}, canonical_branch_ref={:?})",
                agent_id, repo_url, submitted_sha, accepted_head_sha, merge_sha, canonical_branch_ref
            ),
            Command::ListBranchCommits {
                agent_id,
                repo_url,
                branch,
                base_branch,
                known_shas,
                ..
            } => format!(
                "ListBranchCommits(agent_id={}, repo_url={:?}, branch={:?}, base_branch={:?}, known_shas={})",
                agent_id,
                repo_url,
                branch,
                base_branch,
                known_shas.len()
            ),
            Command::RefreshWorktree {
                agent_id, repo_url, ..
            } => {
                format!(
                    "RefreshWorktree(agent_id={}, repo_url={:?})",
                    agent_id, repo_url
                )
            }
            Command::PrepareRepo { repo_url, .. } => format!("PrepareRepo(repo_url={repo_url:?})"),
            Command::FetchRepo {
                agent_id, repo_url, ..
            } => {
                format!("FetchRepo(agent_id={}, repo_url={:?})", agent_id, repo_url)
            }
            Command::SendInput {
                agent_id,
                text,
                triggering_event_id,
                ..
            } => format!(
                "SendInput(agent_id={}, text_len={}, triggering_event_id={:?})",
                agent_id,
                text.len(),
                triggering_event_id
            ),
            Command::CheckoutReviewHead { agent_id, sha, .. } => {
                format!("CheckoutReviewHead(agent_id={}, sha={})", agent_id, sha)
            }
            Command::CancelQueuedInput {
                agent_id,
                delivery_attempt_id,
                spawn_incarnation_id,
            } => format!(
                "CancelQueuedInput(agent_id={}, delivery_attempt_id={}, spawn_incarnation_id={})",
                agent_id, delivery_attempt_id, spawn_incarnation_id
            ),
            Command::InterruptAgent {
                agent_id,
                expected_execution_generation,
                expected_spawn_incarnation_id,
                expected_turn_epoch,
            } => {
                format!(
                    "InterruptAgent(agent_id={}, expected_execution_generation={:?}, expected_spawn_incarnation_id={:?}, expected_turn_epoch={:?})",
                    agent_id,
                    expected_execution_generation,
                    expected_spawn_incarnation_id,
                    expected_turn_epoch
                )
            }
            Command::CompactAgent {
                agent_id,
                expected_execution_generation,
            } => {
                format!(
                    "CompactAgent(agent_id={}, expected_execution_generation={:?})",
                    agent_id, expected_execution_generation
                )
            }
            Command::GetGitPushStatus { push_id, .. } => format!("GetGitPushStatus(push_id={push_id})"),
            Command::SetGitPushSshPermission { push_id, permission_id, allowed } => format!(
                "SetGitPushSshPermission(push_id={push_id}, permission_id={permission_id}, allowed={allowed})"
            ),
            Command::RefuseGitPushCredentialRenewal { push_id, renewal_id, .. } => format!(
                "RefuseGitPushCredentialRenewal(push_id={push_id}, renewal_id={renewal_id})"
            ),
            Command::RenewGitPushCredential { push_id, renewal_id, .. } => format!(
                "RenewGitPushCredential(push_id={push_id}, renewal_id={renewal_id}, git_token=<redacted>)"
            ),
            Command::GitPush {
                agent_id,
                repo_url,
                branch,
                ..
            } => format!(
                "GitPush(agent_id={}, repo_url={:?}, branch={:?}, git_token=<redacted>)",
                agent_id, repo_url, branch
            ),
            Command::GitPushSsh {
                agent_id,
                repo_url,
                branch,
                ..
            } => format!(
                "GitPushSsh(agent_id={}, repo_url={:?}, branch={:?}, ssh_private_key=<redacted>)",
                agent_id, repo_url, branch
            ),
            Command::QueryStatus { agent_id } => format!("QueryStatus(agent_id={})", agent_id),
            Command::AuthenticateCLI { adapter_type, .. } => {
                format!("AuthenticateCLI(adapter_type={})", adapter_type)
            }
            Command::ProvideAuthInput {
                adapter_type,
                input,
            } => format!(
                "ProvideAuthInput(adapter_type={}, input_len={})",
                adapter_type,
                input.len()
            ),
            Command::ProvideAnswers { agent_id, answers, .. } => format!(
                "ProvideAnswers(agent_id={}, count={})",
                agent_id,
                answers.len()
            ),
            Command::ProvideFeedback { agent_id, option, .. } => format!(
                "ProvideFeedback(agent_id={}, option={:?})",
                agent_id, option
            ),
            Command::PtyInput { agent_id, data, .. } => {
                format!("PtyInput(agent_id={}, len={})", agent_id, data.len())
            }
            Command::PtyResize {
                agent_id,
                rows,
                cols,
                ..
            } => format!(
                "PtyResize(agent_id={}, rows={}, cols={})",
                agent_id, rows, cols
            ),
            Command::PtyStreamStart {
                agent_id,
                stream_id,
                ..
            } => format!(
                "PtyStreamStart(agent_id={}, stream_id={:?})",
                agent_id, stream_id
            ),
            Command::PtyStreamStop {
                agent_id,
                stream_id,
                ..
            } => format!(
                "PtyStreamStop(agent_id={}, stream_id={:?})",
                agent_id, stream_id
            ),
            Command::PtyStreamStopAll { agent_id, .. } => {
                format!("PtyStreamStopAll(agent_id={})", agent_id)
            }
            Command::WriteAgentFiles {
                agent_id,
                project_slug,
                files,
                ..
            } => format!(
                "WriteAgentFiles(agent_id={}, project_slug={:?}, files={})",
                agent_id, project_slug, files.len()
            ),
            Command::AttachUploads {
                agent_id,
                project_slug,
                task_number,
                files,
                ..
            } => format!(
                "AttachUploads(agent_id={}, project_slug={:?}, task_number={}, files={})",
                agent_id,
                project_slug,
                task_number,
                files.len()
            ),
            Command::AttachTaskRef {
                agent_id,
                task_id,
                agent_wire_name,
                source,
                ..
            } => format!(
                "AttachTaskRef(agent_id={}, agent_wire_name={:?}, task_id={:?}, source={:?})",
                agent_id, agent_wire_name, task_id, source
            ),
            Command::AttachWireframeBundle { agent_id, task_id, r#ref, .. } => format!(
                "AttachWireframeBundle(agent_id={}, task_id={:?}, ref={:?})",
                agent_id, task_id, r#ref
            ),
            Command::QueryClaudeUsage { cwd } => {
                format!("QueryClaudeUsage(cwd={:?})", cwd)
            }
            Command::RunDevServer {
                agent_id,
                dev_server_id,
                command,
                cwd,
                ..
            } => format!(
                "RunDevServer(agent_id={}, dev_server_id={:?}, command_len={}, cwd_len={})",
                agent_id, dev_server_id, command.len(), cwd.len()
            ),
            Command::StopDevServer { agent_id, .. } => {
                format!("StopDevServer(agent_id={})", agent_id)
            }
            Command::PresentFile {
                agent_id,
                path,
                title,
                present_id,
                ..
            } => format!(
                "PresentFile(agent_id={}, path={:?}, title={:?}, present_id={:?})",
                agent_id, path, title, present_id
            ),
            Command::PresentWireframe { agent_id, path, present_id, .. } => format!(
                "PresentWireframe(agent_id={}, path={:?}, present_id={:?})",
                agent_id, path, present_id
            ),
            Command::ExportAgentSession {
                agent_id,
                adapter,
                session_id,
                export_id,
                ..
            } => format!(
                "ExportAgentSession(agent_id={}, adapter={}, session_id={:?}, export_id={:?})",
                agent_id, adapter, session_id, export_id
            ),
            Command::StartPreviewTunnel {
                agent_id,
                tunnel_id,
                service,
                ..
            } => format!(
                "StartPreviewTunnel(agent_id={}, tunnel_id={:?}, service={:?})",
                agent_id, tunnel_id, service
            ),
            Command::StopPreviewTunnel {
                agent_id,
                tunnel_id,
                service,
                ..
            } => format!(
                "StopPreviewTunnel(agent_id={}, tunnel_id={:?}, service={:?})",
                agent_id, tunnel_id, service
            ),
            Command::PurgeAgentSession { repo_url, agent_id, .. } => format!(
                "PurgeAgentSession(agent_id={}, repo_url={:?})",
                agent_id, repo_url
            ),
            Command::ConfigureToolchains { .. } => "ConfigureToolchains".into(),
            // Five fields here hold secrets: `key`, `code`, the oauth prompt
            // `inputs`, the api `metadata`, and the whole runtime `env` map,
            // which carries every provider variable the runtime was given. So
            // this arm names the op and the provider and formats nothing else
            // — no `{:?}` on the op, and none on the command.
            Command::OpencodeAuth { op, .. } => format!(
                "OpencodeAuth(op={}, provider={:?})",
                op.name(),
                op.provider()
            ),
        }
    }
}

/// A single upload to be written under an agent's project directory.
#[derive(Debug, Clone)]
pub struct UploadEntry {
    pub upload_id: String,
    pub filename: String,
    /// Short-lived HTTP(S) URL minted by the control plane.
    pub url: String,
    /// Expected byte length, used to reject truncated or oversized responses.
    pub size_bytes: u64,
}

/// One read-only repository to check out inside a repo-less agent's scratch
/// workspace.
///
/// This is how a collab superproject's manager reads the code of the projects
/// it links to: the control plane sends one entry per directly linked
/// repo-backed project, and the runtime creates a detached-HEAD worktree at
/// `<scratch>/<dir_name>` pointing at `origin/<default_branch>`.
///
/// `dir_name` is the linked PROJECT's slug, not a repo-URL slug — the control
/// plane names the directory because its prompt tells the agent that name. It
/// is still re-validated as a single safe path component on the ack path;
/// nothing off the wire becomes a path component unchecked.
#[derive(Debug, Clone)]
pub struct LinkedRepo {
    pub dir_name: String,
    pub repo_url: String,
    pub verified_owner: super::VerifiedRepoOwner,
    /// Used for clone/fetch only. `ensure_bare_clone` keeps the persisted
    /// remote URL credential-free, so the agent's shell cannot push with it.
    pub git_token: SecretString,
    pub auth_scheme: Option<super::GitAuthScheme>,
    pub default_branch: String,
}

/// Git credentials and worktree configuration for agent spawning.
#[derive(Debug, Clone)]
pub struct GitConfig {
    pub repo_url: String,
    pub verified_owner: super::VerifiedRepoOwner,
    pub git_token: SecretString,
    pub auth_scheme: Option<super::GitAuthScheme>,
    pub worktree: WorktreeKind,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
}

/// How to set up the agent's worktree.
#[derive(Debug, Clone)]
pub enum WorktreeKind {
    /// Detached HEAD at `origin/<parent_branch>`. Used for manager agents.
    Detached { parent_branch: String },
    /// Named branch off `origin/<parent_branch>`. Used for coordinator/worker agents.
    Branch {
        parent_branch: String,
        branch: String,
        /// When true, start the branch from the parent's *local* ref
        /// (`refs/heads/<parent_branch>` in the bare clone) instead of
        /// `origin/<parent_branch>`. Used when the parent branch only
        /// exists locally (e.g. an in-progress goal branch not yet
        /// pushed). Defaults to `false` (today's behavior) when absent
        /// from the wire payload.
        local_start_point: bool,
        /// Require and preserve the destination branch independently of the
        /// provider session and configured parent. Reuse a healthy worktree.
        preserve_existing_branch: bool,
        /// Exact commit the local parent ref must resolve to before worktree
        /// creation. Meaningful only when `local_start_point` is true. `None`
        /// preserves the ordinary local-start behavior.
        expected_parent_sha: Option<String>,
        /// Fetch this exact creation commit from the target remote; never use a cached object as proof.
        start_point_sha: Option<String>,
        /// Fence the first checkout of the destination remote branch.
        expected_remote_head_sha: Option<String>,
        /// Adopt the fetched remote head without discarding unpushed work.
        adopt_remote_head: bool,
        adopt_local_expected_sha: Option<String>,
        /// Refuse a branch attached to a different worktree.
        refuse_eviction: bool,
        /// Validator respawn during a Result review: reuse a worktree detached
        /// at a reviewed commit and detach it at this commit before launch.
        review_head_sha: Option<String>,
    },
}

impl std::fmt::Debug for Command {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Command(<redacted>)")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Five distinct sentinels, one per field of an `OpencodeAuth` command
    /// that can hold a secret. `to_log` runs on every dispatched command, so
    /// a field added to the op without a thought about logging would put a
    /// user's API key in the runtime's log file.
    #[test]
    fn the_log_line_of_a_credential_command_carries_no_secret() {
        let cases = vec![
            Command::OpencodeAuth {
                op: OpencodeAuthOp::SetApiKey {
                    provider: "zai-coding-plan".into(),
                    key: "SENTINEL-KEY".into(),
                    metadata: HashMap::from([("baseUrl".to_string(), "SENTINEL-METADATA".into())]),
                },
                env: HashMap::from([("ANTHROPIC_API_KEY".to_string(), "SENTINEL-ENV".into())]),
            },
            Command::OpencodeAuth {
                op: OpencodeAuthOp::SubmitCode {
                    provider: "github-copilot".into(),
                    code: "SENTINEL-CODE".into(),
                },
                env: HashMap::new(),
            },
            Command::OpencodeAuth {
                op: OpencodeAuthOp::BeginOauth {
                    provider: "openai".into(),
                    method: 0,
                    inputs: HashMap::from([("account".to_string(), "SENTINEL-INPUT".into())]),
                },
                env: HashMap::new(),
            },
        ];

        for command in cases {
            let line = command.to_log();
            for sentinel in [
                "SENTINEL-KEY",
                "SENTINEL-METADATA",
                "SENTINEL-ENV",
                "SENTINEL-CODE",
                "SENTINEL-INPUT",
            ] {
                assert!(
                    !line.contains(sentinel),
                    "{sentinel} leaked into the log line: {line}"
                );
            }
            // What it does carry is the op name and the provider, both
            // catalog identifiers.
            assert!(line.starts_with("OpencodeAuth(op="), "{line}");
        }
    }

    #[test]
    fn the_log_line_names_the_op_and_the_provider() {
        let line = Command::OpencodeAuth {
            op: OpencodeAuthOp::Logout {
                provider: "anthropic".into(),
            },
            env: HashMap::new(),
        }
        .to_log();
        assert!(line.contains("op=logout"), "{line}");
        assert!(line.contains("anthropic"), "{line}");
    }
}
