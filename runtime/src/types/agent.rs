use std::time::SystemTime;

use serde::{Deserialize, Serialize};

/// Stable agent identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct AgentId(pub String);

impl AgentId {
    pub fn new(s: impl Into<String>) -> Self {
        Self(s.into())
    }
}

impl std::fmt::Display for AgentId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

/// A single option in an AskUserQuestion dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    /// Option number (1-indexed as displayed).
    pub number: u32,
    /// Display label.
    pub label: String,
    /// True for the "Type something" free-text option.
    #[serde(default)]
    pub is_free_text: bool,
    /// Current checkbox state for multi-select questions (`[✔]` vs `[ ]`).
    /// Always `false` for single-select questions (which have no checkbox).
    #[serde(default)]
    pub checked: bool,
}

/// A question parsed from an AskUserQuestion dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestion {
    /// Question title from the tab bar.
    pub title: String,
    /// Numbered options (only populated for the currently active question).
    pub options: Vec<QuestionOption>,
    /// True when the question allows multiple selections (checkbox options).
    /// Detected from the `[ ]`/`[✔]` prefixes Claude renders for each option.
    #[serde(default)]
    pub multi_select: bool,
}

/// A single option in an inline survey prompt (e.g., "1: Bad", "y: Yes").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackOption {
    /// The single key to type (e.g., "1", "0", "y", "d"). Sent to the PTY
    /// verbatim by `Command::ProvideFeedback`.
    pub key: String,
    /// Display label (e.g., "Bad", "Dismiss", "Yes", "Don't ask again").
    pub label: String,
}

/// An inline single-keystroke survey prompt detected on the agent's terminal.
///
/// Covers both steps of Claude's session survey — the quality question ("How is
/// Claude doing this session?") and the transcript-sharing question that follows
/// it once answered — which the supervisor emits as distinct requests. Equality
/// is what dedups them, so a repaint of the same prompt is not re-emitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackRequest {
    /// The question text (e.g., "How is Claude doing this session? (optional)").
    pub question: String,
    /// Available options.
    pub options: Vec<FeedbackOption>,
}

/// Answer to provide for a single question in an AskUserQuestion dialog.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum QuestionAnswer {
    /// Select a numbered option (1-indexed).
    #[serde(rename = "selectOption")]
    SelectOption { option: u32 },
    /// Toggle a set of numbered options for a multi-select question. The
    /// runtime reconciles this against the live checkbox state, then submits.
    #[serde(rename = "selectOptions")]
    SelectOptions { options: Vec<u32> },
    /// Type free text (selects "Type something" first).
    #[serde(rename = "freeText")]
    FreeText { text: String },
}

/// What the agent is doing while in `Working` state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum WorkingActivity {
    /// Running a native tool (Bash, Read, Write, Edit, Glob, Grep, …)
    ToolCall(String),
    /// Running a subagent (Explore, Plan, Agent)
    Subagent(String),
    /// Calling an MCP tool — holds the tool method name (e.g. "save_memory")
    McpToolCall(String),
    /// Agent is asking user questions via AskUserQuestion tool.
    AskingUser(Vec<UserQuestion>),
    /// Agent is compacting its conversation history. The CLI's input
    /// prompt appears empty during this phase, which would otherwise be
    /// mis-detected as Idle — this variant keeps the agent in `Working`.
    Compacting,
    /// Provider-side transient back-off (e.g. opencode's `session.status
    /// type=retry`). The agent has NOT errored — opencode/Claude/etc. is
    /// retrying internally and will resume the turn once the provider
    /// clears. The `attempt` and `reason` give the UI enough context to
    /// show a "retrying (attempt N: rate limit)" indicator without flipping
    /// the agent into a terminal-looking `Errored` state. `max` is the total
    /// attempt budget when the source reports one (e.g. Claude Code's
    /// "attempt 7/10" → `attempt: 7, max: Some(10)`); adapters without a total
    /// (opencode) leave it `None`.
    Retrying {
        reason: String,
        attempt: u32,
        max: Option<u32>,
    },
    /// The first line of the message Claude is writing, scraped from its
    /// screen once it settled. Claude paints each text block whole, so this
    /// is a status label for the turn, never chat content: the message itself
    /// arrives through the session log.
    Responding(String),
}

/// Classified high-level agent state for signals.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentState {
    Starting,
    Working(Option<WorkingActivity>),
    Idle,
    Errored(AgentError),
}

impl AgentState {
    /// Whether two states report the same thing to the control plane.
    ///
    /// Everything outside `Errored` compares exactly, including
    /// `Working(Some(WorkingActivity::Retrying { .. }))` — codex bumps
    /// `attempt` on every provider retry and the UI counts those, so a looser
    /// comparison here would collapse `attempt 7` and `attempt 8` into one
    /// transition.
    ///
    /// `Errored` compares on `kind` and `provider_code` and deliberately
    /// ignores `message`. The message is provider prose that a TUI redraw or a
    /// re-sent SSE frame can vary character by character; emitting a
    /// transition for each variation floods the transcript. `provider_code` is
    /// in because it is stable per error and because a frame first classified
    /// from prose, followed by one carrying the verbatim provider
    /// discriminant, must still reach the control plane.
    pub fn same_reportable_state(&self, other: &Self) -> bool {
        match (self, other) {
            (AgentState::Errored(a), AgentState::Errored(b)) => {
                a.kind == b.kind && a.provider_code == b.provider_code
            }
            _ => self == other,
        }
    }

    /// Whether this is a provider quota cap.
    pub fn is_quota_exceeded(&self) -> bool {
        matches!(
            self,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        )
    }

    /// Whether both are quota errors whose reset times agree or one of which
    /// has none: two sightings of one cap.
    pub fn same_quota_cap(&self, other: &AgentState) -> bool {
        match (self, other) {
            (
                AgentState::Errored(AgentError {
                    kind: AgentErrorKind::QuotaExceeded(reset),
                    ..
                }),
                AgentState::Errored(AgentError {
                    kind: AgentErrorKind::QuotaExceeded(other_reset),
                    ..
                }),
            ) => reset.is_none() || other_reset.is_none() || reset == other_reset,
            _ => false,
        }
    }

    /// This state, completed with what `prev` already knew about the same
    /// quota cap.
    ///
    /// Several producers see one cap: the screen classifier (reset time, no
    /// provider code), the session log and the rate-limit modal (live code,
    /// sometimes no reset). Each holds part of the evidence, and a compatible
    /// report contributes what the other lacks. Two quota errors describe the same cap when their reset times agree or
    /// one of them has none; then the missing reset and provider code are
    /// filled from `prev`. Different reset times are different caps and are
    /// never merged, so anything other than two compatible quota errors comes
    /// back unchanged.
    pub fn with_quota_evidence_from(self, prev: &AgentState) -> AgentState {
        if !self.same_quota_cap(prev) {
            return self;
        }
        let (
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(reset),
                provider_code,
                message,
            }),
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(prev_reset),
                provider_code: prev_code,
                message: prev_message,
            }),
        ) = (&self, prev)
        else {
            return self;
        };
        AgentState::Errored(AgentError {
            kind: AgentErrorKind::QuotaExceeded(reset.or(*prev_reset)),
            provider_code: provider_code.clone().or_else(|| prev_code.clone()),
            message: message.clone().or_else(|| prev_message.clone()),
        })
    }
}

/// Retryable / operational error classification.
///
/// Closed on purpose: this maps 1:1 onto the `errorType` token on the wire and
/// onto the control plane's recovery policy, so a provider string can never
/// become a kind. Provider detail rides alongside in [`AgentError`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AgentErrorKind {
    Overloaded,
    RateLimited,
    /// Account quota exhausted — "out of extra usage", resets at the given UTC time.
    /// The inner value is the parsed reset time (if the screen text was parseable).
    QuotaExceeded(Option<chrono::DateTime<chrono::Utc>>),
    AuthFailure,
    Network,
    /// The model's context window is full. No amount of retrying fixes it.
    ContextExhausted,
    /// The provider account has no credit left to pay for the request (HTTP
    /// 402). A balance has no reset time, so a human adds credits and starts
    /// the agent again.
    InsufficientCredits,
    /// The provider refused the request under its usage policy (codex
    /// `cyberPolicy`, `misalignmentPolicyViolation`, the bio-risk refusal).
    /// A retry sends the same content and gets the same answer, so a human
    /// reviews the task and starts the agent again.
    PolicyRefusal,
    /// The CLI is holding a permission prompt the runtime does not answer, so
    /// the turn cannot progress until a human answers it in the terminal.
    /// Raised by the turn-stall watchdog, never by a provider.
    PermissionPrompt,
    /// Classified as an error, but none of the kinds above fit. The policy for
    /// `Unknown` is "a human looks at it", so put a kind here only when a
    /// retry genuinely would not help.
    Unknown,
}

impl AgentErrorKind {
    /// A provider failure that repeating the request cannot fix: the CLI holds
    /// the same answer until a human acts (signs in, adds credits, frees
    /// context, reviews the refused content). An empty prompt under such a
    /// banner is not recovery, and `continue` would only repeat it.
    pub fn awaits_human(&self) -> bool {
        matches!(
            self,
            AgentErrorKind::AuthFailure
                | AgentErrorKind::ContextExhausted
                | AgentErrorKind::InsufficientCredits
                | AgentErrorKind::PolicyRefusal
        )
    }
}

/// A classified error plus whatever the provider told us about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentError {
    pub kind: AgentErrorKind,
    /// The provider's own discriminant, verbatim: codex `codexErrorInfo`,
    /// opencode `error.name`, an HTTP status rendered as a string. Never
    /// prose, never parsed for meaning downstream — it exists so an operator
    /// can grep for the exact thing the provider said.
    pub provider_code: Option<String>,
    /// Human-readable detail for the transcript.
    pub message: Option<String>,
}

impl AgentError {
    /// An error with no provider detail — for the sites that know the kind
    /// outright (a reconnect budget running out, a protocol loop failing).
    pub fn kind_only(kind: AgentErrorKind) -> Self {
        Self {
            kind,
            provider_code: None,
            message: None,
        }
    }
}

/// Snapshot of a running agent for status queries.
#[derive(Debug, Clone)]
pub struct AgentRecord {
    pub id: AgentId,
    /// Monotonic control-plane execution incarnation. Legacy spawns use 0.
    pub execution_generation: Option<u64>,
    /// Identity of this concrete spawn attempt. Stable while this runtime
    /// record survives reconnects; a replacement SpawnAgent receives a new id.
    pub spawn_incarnation_id: Option<uuid::Uuid>,
    /// Supervisor-owned identity of the currently active top-level turn.
    /// `None` while no parent turn is active. Child/subagent work never
    /// allocates a new epoch.
    pub turn_epoch: Option<u64>,
    /// Last allocated top-level turn, retained after the active turn finishes
    /// so its terminal durable state signal remains exactly fenced.
    pub last_turn_epoch: u64,
    /// Tagged `deliveryAttemptId`s from `SendInput`, oldest first, still
    /// waiting for the tailer to observe the `TurnBoundary::Start` that
    /// proves their prompt actually began. Every top-level prompt writer
    /// occupies a FIFO slot in the supervisor's local ordering queue so pop
    /// order stays correct, but only tagged (outbox-originated) entries are
    /// mirrored here — untagged (runtime-originated) writers have no id and
    /// nothing for a reconnecting control plane to reconcile against.
    pub pending_delivery_ids: Vec<String>,
    /// Bounded record of what happened to the most recently resolved tagged
    /// deliveries. The `InputDeliveryDropped` signal is advisory — a
    /// reconnecting control plane can miss it entirely (the `ActiveAgents`
    /// snapshot barrier supersedes anything buffered before it), so this is
    /// the durable fallback: an id absent from `pending_delivery_ids` reads
    /// its explicit disposition here instead of the control plane inferring
    /// "started" from bare absence.
    pub delivery_dispositions: Vec<DeliveryDispositionEntry>,
    pub adapter: String,
    pub state: AgentState,
    pub pid: Option<u32>,
    /// Branch name, when the agent is on one. `None` for detached-HEAD
    /// (manager) and repo-less agents.
    pub worktree_name: Option<String>,
    /// Absolute path of the agent's working tree — a git worktree, or a
    /// repo-less agent's scratch workspace. `None` only when the runtime has
    /// no `--repos-dir` (nothing is placed on disk at all). During an
    /// in-flight spawn it carries the *reserved* path, which the spawn is
    /// about to create and which may not exist on disk yet.
    ///
    /// This is what `ActiveAgents` reports on reconnect, and the control plane
    /// stores it as `agents.worktreePath` — the path a later `RemoveWorktree`
    /// teardown is issued against. It is deliberately NOT `worktree_name`:
    /// a branch name there makes teardown a silent no-op.
    pub worktree_path: Option<std::path::PathBuf>,
    pub last_activity: SystemTime,
}

impl AgentRecord {
    pub fn signal_turn_epoch(&self) -> u64 {
        self.turn_epoch.unwrap_or(self.last_turn_epoch)
    }
}

/// What happened to a tagged delivery attempt. An id carries at most one entry:
/// the control plane re-sends a reverted row under its original attempt id, and
/// accepting that id as outstanding again retires the previous verdict (see
/// `record_delivery_pending`). So a reconciler reads the outcome of the LATEST
/// attempt under an id, never a resolved one that has since been retried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryDisposition {
    /// The tailer observed this delivery's prompt begin a turn.
    Started,
    /// The input was discarded before starting, through deliberate
    /// cancellation or failed delivery.
    Dropped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryDispositionEntry {
    pub id: String,
    pub disposition: DeliveryDisposition,
}

/// Outstanding unacknowledged deliveries per agent are normally 0-2: the
/// control-plane dispatcher holds at most one row in flight to a `working`
/// agent plus, occasionally, a blocker answer sent right behind it before the
/// first one's `Start` lands. 8 gives a burst of interrupts/retries headroom
/// without letting the ring (and the `ActiveAgents` snapshot it rides on)
/// grow unbounded.
pub const MAX_DELIVERY_DISPOSITIONS: usize = 8;

#[cfg(test)]
mod tests {
    use super::*;

    fn errored(kind: AgentErrorKind, code: Option<&str>, msg: Option<&str>) -> AgentState {
        AgentState::Errored(AgentError {
            kind,
            provider_code: code.map(str::to_string),
            message: msg.map(str::to_string),
        })
    }

    fn quota(reset: Option<i64>, code: Option<&str>) -> AgentState {
        errored(
            AgentErrorKind::QuotaExceeded(
                reset.map(|s| chrono::DateTime::from_timestamp(s, 0).expect("valid timestamp")),
            ),
            code,
            Some("quota"),
        )
    }

    #[test]
    fn quota_evidence_downgrade_reports_the_same_cap() {
        // The screen re-scan after the session log: weaker evidence of the cap
        // already known.
        let live = quota(Some(100), Some("quota_live"));
        let merged = quota(Some(100), None).with_quota_evidence_from(&live);
        assert!(merged.same_reportable_state(&live));
        assert_eq!(merged, live);
    }

    #[test]
    fn quota_evidence_fills_the_missing_reset_and_code() {
        let modal = quota(None, Some("quota_live"));
        let merged = quota(Some(100), None).with_quota_evidence_from(&modal);
        assert_eq!(merged, quota(Some(100), Some("quota_live")));
    }

    #[test]
    fn quota_evidence_never_merges_different_resets() {
        let first = quota(Some(100), Some("quota_live"));
        let next = quota(Some(200), None);
        assert_eq!(next.clone().with_quota_evidence_from(&first), next);
    }

    #[test]
    fn quota_evidence_leaves_other_states_alone() {
        let live = quota(Some(100), Some("quota_live"));
        let overloaded = errored(AgentErrorKind::Overloaded, None, None);
        assert_eq!(
            overloaded.clone().with_quota_evidence_from(&live),
            overloaded
        );
        assert_eq!(
            AgentState::Idle.with_quota_evidence_from(&live),
            AgentState::Idle
        );
        let q = quota(Some(100), None);
        assert_eq!(q.clone().with_quota_evidence_from(&AgentState::Idle), q);
    }

    #[test]
    fn reportable_state_ignores_a_varying_message() {
        // A TUI redraw or a re-sent SSE frame can reword the detail. Emitting a
        // transition for each variation floods the transcript.
        let a = errored(
            AgentErrorKind::Overloaded,
            Some("serverOverloaded"),
            Some("overloaded, retrying in 3s"),
        );
        let b = errored(
            AgentErrorKind::Overloaded,
            Some("serverOverloaded"),
            Some("overloaded, retrying in 1s"),
        );
        assert!(a.same_reportable_state(&b));
    }

    #[test]
    fn reportable_state_compares_kind_and_provider_code() {
        let prose = errored(AgentErrorKind::Overloaded, None, Some("overloaded"));
        let coded = errored(
            AgentErrorKind::Overloaded,
            Some("serverOverloaded"),
            Some("overloaded"),
        );
        // A frame first classified from prose, then one carrying the verbatim
        // discriminant, must still reach the control plane.
        assert!(!prose.same_reportable_state(&coded));

        let other_kind = errored(
            AgentErrorKind::RateLimited,
            Some("serverOverloaded"),
            Some("overloaded"),
        );
        assert!(!coded.same_reportable_state(&other_kind));

        // Two different discriminants for the same kind are two different
        // errors as far as the control plane is concerned.
        let other_code = errored(
            AgentErrorKind::Overloaded,
            Some("responseTooManyFailedAttempts"),
            Some("overloaded"),
        );
        assert!(!coded.same_reportable_state(&other_code));
    }

    #[test]
    fn reportable_state_is_exact_equality_outside_errored() {
        assert!(AgentState::Idle.same_reportable_state(&AgentState::Idle));
        assert!(!AgentState::Idle.same_reportable_state(&AgentState::Starting));
        assert!(!AgentState::Idle.same_reportable_state(&errored(
            AgentErrorKind::Unknown,
            None,
            None
        )));
    }

    /// Codex bumps `attempt` on every provider retry and the UI counts those,
    /// so `Retrying` must stay fully compared. Letting the ignore-the-prose
    /// rule reach `Retrying.reason` would collapse attempt 7 into attempt 8.
    #[test]
    fn reportable_state_keeps_every_retrying_field() {
        let retry = |reason: &str, attempt: u32, max: Option<u32>| {
            AgentState::Working(Some(WorkingActivity::Retrying {
                reason: reason.to_string(),
                attempt,
                max,
            }))
        };
        let seven = retry("529 Overl", 7, Some(10));
        assert!(seven.same_reportable_state(&retry("529 Overl", 7, Some(10))));
        assert!(!seven.same_reportable_state(&retry("529 Overl", 8, Some(10))));
        assert!(!seven.same_reportable_state(&retry("API error", 7, Some(10))));
        assert!(!seven.same_reportable_state(&retry("529 Overl", 7, None)));
    }

    #[test]
    fn kind_only_carries_no_provider_detail() {
        let e = AgentError::kind_only(AgentErrorKind::Network);
        assert_eq!(e.kind, AgentErrorKind::Network);
        assert_eq!(e.provider_code, None);
        assert_eq!(e.message, None);
    }
}
