//! Stateful event aggregator for the opencode adapter (M4).
//!
//! Maintains per-supervisor mutable state — running activity LRU,
//! response_id allocation, per-message text accumulation, subagent
//! aggregation, and `TokenUsage` throttling — and produces a flat stream of
//! `Action`s that the protocol layer dispatches as `Signal` sends or HTTP
//! I/O. Pure event → Action mapping; the only time dependency is `Instant`
//! supplied by the caller.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use super::opencode_mapper::{classify_tool, map_error_with_context, map_tokens};
use super::opencode_sse::{
    OpencodeEvent, OpencodeNamedError, PartUpdate, QuestionInfo, RetryContext, SessionStatusKind,
    SubtaskState, ToolState, ABORTED_ERROR,
};
use crate::types::{
    AgentError, AgentErrorKind, AgentId, AgentState, QuestionOption, Signal, TokenUsage,
    UserQuestion, WorkingActivity,
};

/// A retry beyond this window is a parked provider wait, not live work.
const TRANSIENT_RETRY_WINDOW: chrono::Duration = chrono::Duration::minutes(5);

fn retry_quota_error(reason: Option<&str>, context: &RetryContext) -> Option<AgentError> {
    let quota_reason = matches!(
        reason,
        Some("free_tier_limit" | "quota_exceeded" | "usage_limit")
    );
    let action_required = context.action_label.as_deref().is_some_and(|label| {
        let label = label.trim().to_ascii_lowercase();
        !label.is_empty() && !matches!(label.as_str(), "wait" | "retry" | "try again")
    });
    let long_wait = context.next.is_some_and(|next| {
        next.signed_duration_since(context.received_at) > TRANSIENT_RETRY_WINDOW
    });
    // Quota prose alone on a short backoff stays Working: opencode publishes
    // `busy` before every attempt, so an Errored here would flap once per
    // attempt. Its final `session.error` carries the same message and is
    // classified once by `map_error_with_context`.
    if !quota_reason && !action_required && !long_wait {
        return None;
    }
    // `reason` falls back to the free-form message when opencode sends no
    // structured reason; that prose is not a provider code.
    let reason = reason.filter(|reason| Some(*reason) != context.message.as_deref());
    // Put the action/link first so the existing bounded wire message keeps the
    // recovery instruction even when the provider sends a verbose body.
    let message = [
        context.action_label.as_deref(),
        context.action_link.as_deref(),
        reason,
        context.message.as_deref(),
        context.action_message.as_deref(),
    ]
    .into_iter()
    .flatten()
    .filter(|s| !s.trim().is_empty())
    .collect::<Vec<_>>()
    .join(" · ");
    Some(AgentError {
        kind: AgentErrorKind::QuotaExceeded(context.next),
        provider_code: Some(reason.unwrap_or("opencode_retry_wait").to_string()),
        message: (!message.is_empty()).then_some(message),
    })
}

/// Spec §5: emit `TokenUsage` at most every 10s while busy; flush on shutdown.
const TOKEN_THROTTLE: Duration = Duration::from_secs(10);

/// The `type: "text"` parts of one assistant message as `(part_id, text)`, in
/// the order opencode announced them.
type TextParts = Vec<(String, String)>;

fn joined_text(parts: &TextParts) -> String {
    parts
        .iter()
        .map(|(_, text)| text.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Side-effect descriptor. The protocol layer turns `Signal(s)` into
/// `signal_tx.send(s)` plus a `status_tx` mirror for state changes;
/// `PermissionReply` into a fire-and-forget `permission_reply` POST; and
/// `PendingQuestion`/`PendingQuestionClear` to maintain per-protocol
/// state so `Command::ProvideAnswers` can be routed to opencode's
/// `/question/<id>/reply` endpoint (the aggregator emits the metadata
/// inline with the wire signal because both originate from the same
/// `question.asked` SSE event).
// `Signal` dominates the size, but an `Action` is built, matched and dropped
// once per SSE event and never collected, so boxing would add an allocation per
// event to save stack the variant already owns.
#[allow(clippy::large_enum_variant)]
#[derive(Debug)]
pub enum Action {
    Signal(Signal),
    PermissionReply {
        request_id: String,
    },
    PendingQuestion {
        request_id: String,
        questions: Vec<QuestionInfo>,
    },
    PendingQuestionClear {
        request_id: String,
    },
}

pub struct EventAggregator {
    agent_id: AgentId,
    primary_session_id: String,
    /// Set when this spawn's provider is in opencode's catalog with no
    /// credential (see `opencode_http::unauthenticated_provider`). It turns
    /// that provider's model-not-found into the `auth_failure` the recovery
    /// panel keys on, and nothing else.
    unauthenticated_provider: Option<String>,

    // response_id allocation
    response_counter: u64,
    response_ids: HashMap<String, u64>,
    /// Reply text of in-flight primary assistant messages, keyed by message id.
    text_parts: HashMap<String, TextParts>,
    /// In-flight, non-compaction assistant messages of the primary session and
    /// of known subagent sessions. Only their `text` parts are reply text:
    /// user messages carry `text` parts too (the prompt), and reasoning deltas
    /// share `field: "text"` with reply deltas. opencode publishes a message's
    /// `message.updated` before any of its parts, live and on replay.
    assistant_messages: HashSet<String>,
    /// Message IDs we've already emitted an `AgentMessage` for (real or
    /// synthetic-resume). Guards against double-emission when a late real
    /// `message.updated finish=set` arrives after a synthetic resume.
    emitted_messages: HashSet<String>,
    /// Message IDs of in-flight history compactions. Doubles as the activity
    /// key in `running_activities` so the `Compacting` entry is removed by the
    /// same `remove_activity` path tools use.
    compaction_messages: HashSet<String>,
    /// Whether the session was reported idle when compaction started (a manual
    /// `/compact` rather than an auto-compaction inside a turn). Such a
    /// compaction gets no closing `session.status idle`, so the aggregator owes
    /// the wire the return to `Idle` itself.
    compaction_forced_busy: bool,
    /// Message IDs of COMPLETED compactions on the primary session, seeded from
    /// `list_messages` on resume and added to as events arrive. A set, not a
    /// counter: a redelivered `message.updated`, a sync-wrapped replay, and a
    /// compaction present in both the seed and the live stream all collapse to
    /// one entry, so the reported count is an absolute gauge.
    completed_compactions: HashSet<String>,
    /// Messages of the primary session and of known subagent sessions this
    /// aggregator has seen, plus the primary's history on resume.
    seen_message_ids: HashSet<String>,

    // Activity LRU (insertion-order)
    running_activities: Vec<(String, WorkingActivity)>,
    last_emitted_activity: Option<WorkingActivity>,
    session_busy: bool,
    provider_idle: bool,
    last_state: Option<AgentState>,
    latched_error: Option<AgentError>,

    // Subagent aggregation, keyed by child session id
    subagents: HashMap<String, SubagentAccumulator>,

    // Token throttling
    last_token_emit: Option<Instant>,
    last_emitted_tokens: Option<TokenUsage>,
    latest_tokens: Option<TokenUsage>,
    /// Per-assistant-message tokens for the primary session, keyed by message
    /// id so a streaming message's repeated updates replace rather than
    /// accumulate. Their sum is this agent's cumulative spend — the floor for
    /// `TokenUsage` when `session.updated` (which is not guaranteed to arrive)
    /// hasn't reported totals yet.
    message_usage: HashMap<String, TokenUsage>,
    /// Last `session.updated` running totals, when opencode sends them.
    session_totals: Option<TokenUsage>,

    // Context-window pressure
    /// Max context-window tokens for this agent's model. `None` if the
    /// spawn-time model wasn't in the engine's catalog (unknown model or
    /// discovery returned empty); ContextLength emission is suppressed
    /// when None — without `tokens_max` the signal isn't useful.
    context_length: Option<u32>,
    /// Last `Signal::ContextLength` payload we emitted, as
    /// `(tokens_used, tokens_max, compactions)`. Used to dedupe no-op
    /// emissions when nothing in it has advanced.
    last_emitted_context: Option<(u64, u64, u32)>,
    /// Occupancy actually OBSERVED from a message's tokens, `None` until one
    /// arrives. A resumed aggregator has none, and a frame it emits before then
    /// must not claim `0 / <window>` — that reads as a real context sample and
    /// displaces the one the previous run left behind.
    observed_resident: Option<u64>,
    /// Latest ordinary primary-session occupancy eligible to arm automatic
    /// compaction, paired with the count current when it was observed. A
    /// completed compaction clears this until another ordinary message reports
    /// tokens, which prevents the summary turn from re-arming itself.
    automatic_compaction_context: Option<(u64, u32)>,

    // Interactive question state
    /// Currently pending `question.asked` request_id, if any. Used to
    /// dedupe a stray QuestionReplied/QuestionRejected against a request
    /// we never saw (e.g. one issued before our SSE subscription
    /// connected) so we don't accidentally clear an unrelated state.
    pending_question_id: Option<String>,
}

struct SubagentAccumulator {
    agent_type: String,
    description: String,
    prompt: Option<String>,
    /// Child-message-id → that assistant message's reply text parts.
    response_text: HashMap<String, TextParts>,
    /// Child-message-id → that message's tokens; summed into `token_acc` so a
    /// multi-turn subagent reports its whole spend, not just its last turn.
    message_usage: HashMap<String, TokenUsage>,
    /// Set when child's terminal assistant `message.updated` arrives (or on
    /// shutdown best-effort flush).
    final_text: Option<String>,
    token_acc: Option<TokenUsage>,
    emitted: bool,
    /// When the task call that registered this child started (epoch ms, the
    /// part's `state.time.start`). A reused child session's earlier
    /// invocations were created before it.
    invoked_at: Option<i64>,
}

impl EventAggregator {
    pub fn new(
        agent_id: AgentId,
        primary_session_id: String,
        context_length: Option<u32>,
        unauthenticated_provider: Option<String>,
    ) -> Self {
        Self {
            agent_id,
            primary_session_id,
            unauthenticated_provider,
            response_counter: 1,
            response_ids: HashMap::new(),
            text_parts: HashMap::new(),
            assistant_messages: HashSet::new(),
            emitted_messages: HashSet::new(),
            compaction_messages: HashSet::new(),
            completed_compactions: HashSet::new(),
            seen_message_ids: HashSet::new(),
            compaction_forced_busy: false,
            running_activities: Vec::new(),
            last_emitted_activity: None,
            session_busy: false,
            provider_idle: false,
            last_state: None,
            latched_error: None,
            subagents: HashMap::new(),
            last_token_emit: None,
            last_emitted_tokens: None,
            latest_tokens: None,
            message_usage: HashMap::new(),
            session_totals: None,
            context_length,
            last_emitted_context: None,
            observed_resident: None,
            automatic_compaction_context: None,
            pending_question_id: None,
        }
    }

    /// Drive one parsed event through the aggregator. Returns the set of
    /// actions the protocol layer should perform.
    pub fn handle_event(&mut self, ev: OpencodeEvent, now: Instant) -> Vec<Action> {
        let mut out: Vec<Action> = Vec::new();
        match ev {
            OpencodeEvent::SessionStatus { session_id, status } => {
                if session_id == self.primary_session_id {
                    match status {
                        SessionStatusKind::Idle => {
                            self.provider_idle = true;
                            self.session_busy = false;
                            self.emit_state(&mut out, AgentState::Idle);
                        }
                        SessionStatusKind::Busy => {
                            self.provider_idle = false;
                            self.latched_error = None;
                            self.session_busy = true;
                            let act = self.current_activity();
                            self.emit_state(&mut out, AgentState::Working(act.clone()));
                            self.last_emitted_activity = act;
                        }
                        SessionStatusKind::Retry {
                            reason,
                            http_status: _,
                            attempt,
                            context,
                        } => {
                            self.provider_idle = false;
                            if let Some(error) = retry_quota_error(reason.as_deref(), &context) {
                                self.session_busy = false;
                                self.latched_error = Some(error.clone());
                                self.last_emitted_activity = None;
                                self.emit_state(&mut out, AgentState::Errored(error));
                                return out;
                            }
                            self.latched_error = None;
                            // Short backoffs remain owned by OpenCode.
                            self.session_busy = true;
                            let activity = WorkingActivity::Retrying {
                                reason: reason.unwrap_or_else(|| "retry".to_string()),
                                attempt,
                                // opencode's session.status retry event carries
                                // no total-attempt budget.
                                max: None,
                            };
                            self.emit_state(&mut out, AgentState::Working(Some(activity.clone())));
                            self.last_emitted_activity = Some(activity);
                        }
                        SessionStatusKind::Other(_) => {}
                    }
                }
                // Child-session status updates are ignored — subagent state is
                // implicit in the parent's running_activities Subagent entry.
            }
            OpencodeEvent::SessionError {
                session_id,
                message,
                http_status,
                name,
                context,
            } => {
                // An abort is the runtime's own `POST /abort` landing — the
                // user interrupted, or we are stopping the agent. Reporting it
                // as `Errored` misrepresents a normal interrupt AND, for a
                // coordinator, makes the control plane read the following
                // `AgentExited` as a crash and fail the whole task. opencode
                // sends `session.status idle` right after, which is the state
                // the agent should settle into.
                if name.as_deref() == Some(ABORTED_ERROR) || message.contains(ABORTED_ERROR) {
                    tracing::info!(
                        agent = %self.agent_id,
                        session = %session_id,
                        "opencode turn aborted (interrupt/stop), not an error"
                    );
                    return out;
                }
                if session_id == self.primary_session_id {
                    let mut error =
                        map_error_with_context(&message, http_status, name.as_deref(), &context);
                    // An unauthenticated provider reports its models as
                    // missing, which the classifier can only read as
                    // `Unknown`: nothing in the message mentions
                    // authentication. Substituting here rides the same path
                    // the working 401 takes, so the agent stays alive and
                    // errored and the recovery panel has something to attach
                    // to. A wrong model id on a connected provider still
                    // reaches this point as `Unknown`, which is correct.
                    if error.kind == AgentErrorKind::Unknown {
                        if let Some(provider) = self
                            .unauthenticated_provider
                            .as_deref()
                            .filter(|provider| is_model_not_found_for(&message, provider))
                        {
                            error.kind = AgentErrorKind::AuthFailure;
                            error.message = Some(format!(
                                "opencode has no credential for provider \"{provider}\", so none of its models exist"
                            ));
                        }
                    }
                    tracing::warn!(
                        agent = %self.agent_id,
                        kind = ?error.kind,
                        provider_code = ?error.provider_code,
                        http_status,
                        "opencode session error: {message}"
                    );
                    if let Some(previous) = &self.latched_error {
                        if previous.provider_code == error.provider_code
                            && previous.message == error.message
                        {
                            if let (
                                AgentErrorKind::QuotaExceeded(Some(at)),
                                AgentErrorKind::QuotaExceeded(_),
                            ) = (&previous.kind, &error.kind)
                            {
                                error.kind = AgentErrorKind::QuotaExceeded(Some(*at));
                            }
                        }
                    }
                    self.latched_error = Some(error.clone());
                    for id in std::mem::take(&mut self.compaction_messages) {
                        self.text_parts.remove(&id);
                        self.response_ids.remove(&id);
                        self.remove_activity(&id);
                    }
                    self.compaction_forced_busy = false;
                    self.last_emitted_activity = None;
                    self.emit_state(&mut out, AgentState::Errored(error));
                } else if self.subagents.contains_key(&session_id) {
                    tracing::warn!(
                        agent = %self.agent_id,
                        child_session = %session_id,
                        "opencode subagent errored: {message}"
                    );
                    self.try_force_emit_subagent(&mut out, &session_id);
                }
            }
            OpencodeEvent::SessionUpdated {
                session_id,
                tokens: Some(tokens),
            } => {
                // Session-level totals: cumulative spend → TokenUsage.
                self.observe_session_tokens(&session_id, &tokens, now, &mut out);
            }
            OpencodeEvent::SessionUpdated { tokens: None, .. } => {}
            OpencodeEvent::MessageUpdated {
                session_id,
                message_id,
                role,
                finish,
                tokens,
                compaction,
                compaction_completed,
                compaction_failed,
                compaction_error,
            } => {
                if session_id == self.primary_session_id || self.subagents.contains_key(&session_id)
                {
                    self.seen_message_ids.insert(message_id.clone());
                }
                if role == "assistant"
                    && !compaction
                    && finish.is_none()
                    && (session_id == self.primary_session_id
                        || self.subagents.contains_key(&session_id))
                    && !self.emitted_messages.contains(&message_id)
                {
                    self.assistant_messages.insert(message_id.clone());
                }
                // Recorded before the token observation below so a single
                // emission can carry both the new occupancy and the new count.
                if compaction_completed && session_id == self.primary_session_id {
                    self.completed_compactions.insert(message_id.clone());
                    self.automatic_compaction_context = None;
                }
                // Per-message tokens: this turn's context occupancy →
                // ContextLength. NOT cumulative spend (see the two
                // `observe_*_tokens` docs).
                let fresh_resident = match tokens.as_ref() {
                    Some(t) => {
                        self.observe_message_tokens(&session_id, t, &message_id, now, &mut out)
                    }
                    None => None,
                };
                if !compaction {
                    if let Some(resident) = fresh_resident {
                        self.automatic_compaction_context =
                            Some((resident, self.compaction_count()));
                    }
                }
                // A compaction carrying no token update, or on a model with no
                // known window, would otherwise never ship its count.
                self.emit_context_if_changed(&mut out);
                if compaction {
                    if session_id == self.primary_session_id {
                        self.handle_compaction_message(
                            &mut out,
                            &message_id,
                            finish.is_some() || compaction_failed,
                        );
                        // An aborted compaction is our own `POST /abort`
                        // landing, exactly as on `session.error`: it ends the
                        // compaction above and is not a failure.
                        let aborted = compaction_error
                            .as_ref()
                            .is_some_and(OpencodeNamedError::is_abort);
                        if compaction_failed && !aborted && self.latched_error.is_none() {
                            let error = compaction_failure_error(compaction_error.as_ref());
                            self.latched_error = Some(error.clone());
                            self.emit_state(&mut out, AgentState::Errored(error));
                        }
                    } else if finish.is_some() {
                        // A subagent compacting its own history: track the id
                        // only so its summary deltas stay out of the child's
                        // result text. The parent's activity is unaffected.
                        self.compaction_messages.remove(&message_id);
                    } else {
                        self.compaction_messages.insert(message_id.clone());
                    }
                    return out;
                }
                if session_id == self.primary_session_id {
                    if role == "assistant"
                        && finish.is_some()
                        && !self.emitted_messages.contains(&message_id)
                    {
                        self.assistant_messages.remove(&message_id);
                        let text = self
                            .text_parts
                            .remove(&message_id)
                            .map(|parts| joined_text(&parts))
                            .unwrap_or_default();
                        // A tool-only turn finishes with no text. An empty
                        // AgentMessage renders as a blank chat bubble and
                        // indexes an empty document into chat search, so the
                        // message is closed without one — the rule the claude
                        // tailer and the synthetic-resume path already apply.
                        // Every forwarded delta accumulates into `text_parts`,
                        // so empty here also means no delta is left orphaned.
                        if !text.is_empty() {
                            let rid = self.alloc_response_id(&message_id);
                            out.push(Action::Signal(Signal::AgentMessage {
                                agent_id: self.agent_id.clone(),
                                execution_generation: None,
                                spawn_incarnation_id: None,
                                turn_epoch: None,
                                response_id: rid,
                                text,
                                usage: tokens.as_ref().map(map_tokens),
                            }));
                        }
                        // Closed either way: the `MessagePartDelta` branch
                        // gates on `emitted_messages` to drop late deltas, and
                        // a skipped emit must still close that door.
                        self.response_ids.remove(&message_id);
                        self.emitted_messages.insert(message_id.clone());
                    }
                } else if self.subagents.contains_key(&session_id) {
                    let mut became_final = false;
                    if role == "assistant" && finish.is_some() {
                        self.assistant_messages.remove(&message_id);
                    }
                    if let Some(child) = self.subagents.get_mut(&session_id) {
                        if role == "assistant" && finish.is_some() {
                            let txt = child
                                .response_text
                                .remove(&message_id)
                                .map(|parts| joined_text(&parts))
                                .unwrap_or_default();
                            child.final_text = Some(txt);
                            if let Some(t) = tokens.as_ref() {
                                child.token_acc = Some(map_tokens(t));
                            }
                            became_final = true;
                        }
                    }
                    if became_final {
                        self.emit_subagent(&mut out, &session_id);
                    }
                }
            }
            OpencodeEvent::MessagePartDelta {
                session_id,
                message_id,
                part_id,
                field,
                delta,
            } => {
                // Reasoning deltas also say `field: "text"`; only a part
                // announced as `type: "text"` on an assistant message (see
                // `record_text_part`) is reply text. Anything else — reasoning,
                // or a part whose announcement this stream never saw — is
                // dropped; a missed announcement still reaches the final
                // message through the part's closing `message.part.updated`.
                if field != "text" {
                } else if session_id == self.primary_session_id {
                    // Drop late deltas for a message we've already closed
                    // (real-finish OR synthetic-resume emit). Without this
                    // guard, a stray post-resume delta would allocate a
                    // fresh response_id and surface as an orphan
                    // `AgentResponseDelta` with no matching `AgentMessage`.
                    // Compaction summaries are dropped for the same reason
                    // their `AgentMessage` is: they are context bookkeeping,
                    // not a reply to the user.
                    if self.emitted_messages.contains(&message_id)
                        || self.compaction_messages.contains(&message_id)
                    {
                        return out;
                    }
                    let Some(slot) = self
                        .text_parts
                        .get_mut(&message_id)
                        .and_then(|parts| parts.iter_mut().find(|(id, _)| *id == part_id))
                    else {
                        return out;
                    };
                    slot.1.push_str(&delta);
                    let rid = self.alloc_response_id(&message_id);
                    out.push(Action::Signal(Signal::AgentResponseDelta {
                        agent_id: self.agent_id.clone(),
                        execution_generation: None,
                        spawn_incarnation_id: None,
                        turn_epoch: None,
                        response_id: rid,
                        delta,
                    }));
                } else if !self.compaction_messages.contains(&message_id) {
                    if let Some(slot) = self
                        .subagents
                        .get_mut(&session_id)
                        .and_then(|child| child.response_text.get_mut(&message_id))
                        .and_then(|parts| parts.iter_mut().find(|(id, _)| *id == part_id))
                    {
                        slot.1.push_str(&delta);
                    }
                }
            }
            OpencodeEvent::MessagePartUpdated {
                session_id,
                message_id,
                part_id,
                part,
            } => {
                if let PartUpdate::Text { text } = &part {
                    self.record_text_part(&session_id, &message_id, &part_id, text);
                    return out;
                }
                if session_id != self.primary_session_id {
                    // Child-session part updates are not used by the spec; the
                    // subagent flow keys off the child's message.updated /
                    // session.error.
                    return out;
                }
                match part {
                    PartUpdate::Tool { tool, state } => match state {
                        ToolState::Pending => {}
                        ToolState::Running => {
                            self.insert_activity(&part_id, classify_tool(&tool));
                            self.maybe_emit_activity(&mut out);
                        }
                        ToolState::Completed | ToolState::Error(_) => {
                            self.remove_activity(&part_id);
                            self.maybe_emit_activity(&mut out);
                        }
                    },
                    PartUpdate::Subtask {
                        agent_type,
                        child_session_id,
                        prompt,
                        description,
                        output,
                        state,
                        started_at,
                    } => {
                        let first_seen = !child_session_id.is_empty()
                            && !self.subagents.contains_key(&child_session_id);
                        if first_seen {
                            self.subagents.insert(
                                child_session_id.clone(),
                                SubagentAccumulator {
                                    agent_type: agent_type.clone(),
                                    description: description.clone().unwrap_or_default(),
                                    prompt: prompt.clone(),
                                    response_text: HashMap::new(),
                                    message_usage: HashMap::new(),
                                    final_text: None,
                                    token_acc: None,
                                    emitted: false,
                                    invoked_at: started_at,
                                },
                            );
                            self.insert_activity(&part_id, WorkingActivity::Subagent(agent_type));
                            self.maybe_emit_activity(&mut out);
                        }
                        if matches!(state, SubtaskState::Completed | SubtaskState::Error(_)) {
                            self.remove_activity(&part_id);
                            if !child_session_id.is_empty() {
                                // opencode 1.14.46 carries the subagent's
                                // final response in the parent task tool's
                                // `state.output` rather than a child
                                // `message.updated` event. Seed final_text
                                // here so emit_subagent can fire on this
                                // single event.
                                if let Some(child) = self.subagents.get_mut(&child_session_id) {
                                    if let Some(out_text) = output.clone() {
                                        if child.final_text.is_none() {
                                            child.final_text = Some(out_text);
                                        }
                                    }
                                }
                                self.emit_subagent(&mut out, &child_session_id);
                            }
                            self.maybe_emit_activity(&mut out);
                        }
                    }
                    PartUpdate::Text { .. } | PartUpdate::Reasoning | PartUpdate::Ignored => {}
                }
            }
            OpencodeEvent::PermissionAsked {
                request_id,
                permission,
                ..
            } => {
                // Auto-approval exists only for OpenCode's secondary
                // doom-loop safeguard. Never approve a bash permission ask:
                // an explicit command-policy deny must not be converted into
                // an approve-once escape hatch, even if provider behavior
                // changes from immediate rejection to permission.asked.
                if permission == "doom_loop" && !request_id.is_empty() {
                    out.push(Action::PermissionReply { request_id });
                }
            }
            OpencodeEvent::QuestionAsked {
                session_id,
                request_id,
                questions,
            } => {
                if session_id == self.primary_session_id && !request_id.is_empty() {
                    // Question.ask is always invoked inside an active turn; if
                    // we observe one without a prior `session.status busy`
                    // (resume / reconnect gap), treat it as
                    // implicit busy so the reply handler's `maybe_emit_activity`
                    // — which short-circuits on `!session_busy` — actually
                    // emits a follow-up state change instead of leaving the
                    // wire stuck on Working(AskingUser).
                    self.session_busy = true;
                    self.pending_question_id = Some(request_id.clone());
                    let wire_questions: Vec<UserQuestion> =
                        questions.iter().map(question_info_to_wire).collect();
                    self.emit_state(
                        &mut out,
                        AgentState::Working(Some(WorkingActivity::AskingUser(wire_questions))),
                    );
                    out.push(Action::PendingQuestion {
                        request_id,
                        questions,
                    });
                }
            }
            OpencodeEvent::QuestionReplied {
                session_id,
                request_id,
            }
            | OpencodeEvent::QuestionRejected {
                session_id,
                request_id,
            } => {
                if session_id == self.primary_session_id
                    && self.pending_question_id.as_deref() == Some(&request_id)
                {
                    self.pending_question_id = None;
                    // Revert to whatever the underlying activity is.
                    // `emit_state` dedupes by `last_state` (which IS
                    // `Working(AskingUser)` here), so we can use it
                    // directly — `maybe_emit_activity` would short-circuit
                    // when `current_activity` is also None (empty
                    // running_activities under resume / reconnect gap),
                    // leaving the wire stuck on Working(AskingUser).
                    let act = self.current_activity();
                    self.last_emitted_activity = act.clone();
                    self.emit_state(&mut out, AgentState::Working(act));
                    out.push(Action::PendingQuestionClear { request_id });
                }
            }
            OpencodeEvent::SessionCompacted { session_id } => {
                if session_id == self.primary_session_id {
                    self.finish_all_compactions(&mut out);
                }
            }
            // The protocol answers a resumed stream with `catch_up_events`.
            OpencodeEvent::ServerHeartbeat | OpencodeEvent::StreamResumed => {}
            OpencodeEvent::Other(name) => {
                tracing::trace!(
                    agent = %self.agent_id,
                    event_type = %name,
                    "opencode: unmapped event type"
                );
            }
        }
        out
    }

    /// Record a state the protocol layer sent on the wire itself, outside
    /// `emit_state`, so the same-state dedupe compares against what
    /// subscribers last saw. The prompt-accept `Working` is such a state: if
    /// `last_state` stayed at the seeded `Idle`, a turn whose SSE stream
    /// carries no `session.status busy` would have its closing `Idle` dropped
    /// and the agent would read `working` forever.
    pub fn note_wire_state(&mut self, state: AgentState) {
        if matches!(state, AgentState::Working(_)) {
            self.latched_error = None;
            self.session_busy = true;
            self.provider_idle = false;
        } else if state == AgentState::Idle {
            self.session_busy = false;
            self.provider_idle = true;
        }
        self.last_state = Some(state);
    }

    pub fn known_message_ids(&self) -> HashSet<String> {
        self.seen_message_ids.clone()
    }

    pub fn note_history_message_ids(&mut self, ids: impl Iterator<Item = String>) {
        self.seen_message_ids.extend(ids);
    }

    /// The sessions whose reply text a reconnect can hide: the primary and
    /// every subagent still owed its result.
    pub fn catch_up_sessions(&self) -> Vec<String> {
        std::iter::once(self.primary_session_id.clone())
            .chain(
                self.subagents
                    .iter()
                    .filter(|(_, child)| !child.emitted)
                    .map(|(id, _)| id.clone()),
            )
            .collect()
    }

    /// Events that restore what a reconnect hid in `session_id`, built from
    /// its latest `{info, parts}` messages (oldest first). Reply text needs
    /// its message's announcement, which may have fallen in the gap, so every
    /// assistant message not yet emitted is announced again with its `text`
    /// parts: an unfinished one then collects the live deltas that follow,
    /// and one that finished in the gap gets its finish replayed too. A
    /// finished message seen before and no longer in flight was already
    /// handled (or predates this run) and is skipped.
    ///
    /// A subagent session reused by a later task call carries its earlier
    /// invocations, which a resumed runtime never saw; the primary's history
    /// is seeded on resume instead. In a subagent session a message not in
    /// flight counts only if it was created once the registering task call
    /// started; without that start time, only messages in flight count and
    /// the result comes from the task's own output.
    pub fn catch_up_events(
        &self,
        session_id: &str,
        messages: &[serde_json::Value],
    ) -> Vec<OpencodeEvent> {
        // `Some` for a subagent session: the start of its current invocation.
        let invocation = self.subagents.get(session_id).map(|child| child.invoked_at);
        let mut events = Vec::new();
        for message in messages {
            let Some(info) = message.get("info") else {
                continue;
            };
            let updated = |info: &serde_json::Value| {
                super::opencode_sse::map_event(
                    "message.updated",
                    &serde_json::json!({ "sessionID": session_id, "info": info }),
                )
            };
            let event = updated(info);
            let OpencodeEvent::MessageUpdated {
                message_id,
                role,
                finish,
                compaction,
                ..
            } = &event
            else {
                continue;
            };
            if role != "assistant" || *compaction || self.emitted_messages.contains(message_id) {
                continue;
            }
            let in_flight = self.assistant_messages.contains(message_id);
            let handled = finish.is_some() && self.seen_message_ids.contains(message_id);
            let created = info
                .pointer("/time/created")
                .and_then(serde_json::Value::as_i64);
            let earlier = match invocation {
                None => false,
                Some(None) => true,
                Some(Some(start)) => created.is_none_or(|created| created < start),
            };
            if !in_flight && (handled || earlier) {
                continue;
            }
            let mut announced = info.clone();
            announced["finish"] = serde_json::Value::Null;
            events.push(updated(&announced));
            let text_parts = message
                .get("parts")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
                .filter(|part| {
                    part.get("type").and_then(serde_json::Value::as_str) == Some("text")
                });
            for part in text_parts {
                events.push(super::opencode_sse::map_event(
                    "message.part.updated",
                    &serde_json::json!({ "sessionID": session_id, "part": part }),
                ));
            }
            if finish.is_some() {
                events.push(event);
            }
        }
        events
    }

    pub fn provider_is_idle(&self) -> bool {
        self.provider_idle
    }

    /// Whether a provider error is latched: the wire shows it until provider
    /// activity releases it, and no `Idle` may replace it.
    pub fn holds_error(&self) -> bool {
        self.latched_error.is_some()
    }

    /// The latched provider error, if any.
    pub fn latched_error(&self) -> Option<AgentError> {
        self.latched_error.clone()
    }

    /// Whether the latched provider error is an authentication failure.
    pub fn holds_auth_failure(&self) -> bool {
        self.latched_error
            .as_ref()
            .is_some_and(|error| error.kind == AgentErrorKind::AuthFailure)
    }

    /// True once the primary session has reached `AgentState::Idle` at least
    /// once. Used by the graceful-stop path to skip the wait-for-idle drain
    /// when nothing is in flight.
    pub fn is_idle(&self) -> bool {
        matches!(self.last_state, Some(AgentState::Idle))
    }

    /// Emit a synthetic `AgentMessage` for the resume-reconciliation flow
    /// (spec §4 Resume). Allocates a fresh `response_id` from the same
    /// monotonic counter as real assistant turns (the counter is
    /// per-process; pre-crash ids are gone with the old aggregator), then
    /// marks the message id in `emitted_messages` so any late real
    /// `message.updated finish=set` or stray `message.part.delta` for the
    /// same message is suppressed (see the gates in `handle_event`).
    pub fn emit_synthetic_resume_message(&mut self, message_id: &str, text: String) -> Vec<Action> {
        if self.emitted_messages.contains(message_id) {
            return Vec::new();
        }
        // Take a fresh response_id from the monotonic counter directly —
        // no need to register/then-remove in the message_id map. The
        // `emitted_messages` gate at the `MessagePartDelta` branch
        // prevents any post-respawn delta from accidentally allocating
        // its own id for the same message.
        let rid = self.response_counter;
        self.response_counter += 1;
        self.text_parts.remove(message_id);
        self.assistant_messages.remove(message_id);
        self.emitted_messages.insert(message_id.to_string());
        vec![Action::Signal(Signal::AgentMessage {
            agent_id: self.agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            response_id: rid,
            text,
            usage: None,
        })]
    }

    /// Flush any pending state at supervisor shutdown.
    pub fn finalize(&mut self) -> Vec<Action> {
        let mut out: Vec<Action> = Vec::new();
        if let Some(latest) = self.latest_tokens.as_ref() {
            let differs = match &self.last_emitted_tokens {
                None => true,
                Some(prev) => !token_eq(prev, latest),
            };
            if differs {
                out.push(Action::Signal(Signal::TokenUsage {
                    agent_id: self.agent_id.clone(),
                    execution_generation: None,
                    spawn_incarnation_id: None,
                    usage: latest.clone(),
                }));
                self.last_emitted_tokens = Some(latest.clone());
            }
        }
        // Drain dangling subagents — force `final_text` from accumulated
        // response_text if the child never sent a finish=Some.
        let ids: Vec<String> = self.subagents.keys().cloned().collect();
        for sid in ids {
            self.try_force_emit_subagent(&mut out, &sid);
        }
        out
    }

    // ----- internal helpers -----

    /// Record one `type: "text"` part of an in-flight assistant message. The
    /// part's text replaces what deltas built so far: opencode sends it empty at
    /// `text-start` and complete at `text-end`, so a delta lost to an SSE
    /// reconnect (deltas are never replayed) is restored before `finish`.
    fn record_text_part(&mut self, session_id: &str, message_id: &str, part_id: &str, text: &str) {
        if !self.assistant_messages.contains(message_id)
            || self.compaction_messages.contains(message_id)
        {
            return;
        }
        let parts = if session_id == self.primary_session_id {
            self.text_parts.entry(message_id.to_string()).or_default()
        } else if let Some(child) = self.subagents.get_mut(session_id) {
            child
                .response_text
                .entry(message_id.to_string())
                .or_default()
        } else {
            return;
        };
        match parts.iter_mut().find(|(id, _)| id == part_id) {
            Some(slot) => slot.1 = text.to_string(),
            None => parts.push((part_id.to_string(), text.to_string())),
        }
    }

    fn current_activity(&self) -> Option<WorkingActivity> {
        self.running_activities.last().map(|(_, a)| a.clone())
    }

    fn insert_activity(&mut self, part_id: &str, act: WorkingActivity) {
        if let Some(slot) = self
            .running_activities
            .iter_mut()
            .find(|(pid, _)| pid == part_id)
        {
            slot.1 = act;
        } else {
            self.running_activities.push((part_id.to_string(), act));
        }
    }

    fn remove_activity(&mut self, part_id: &str) {
        self.running_activities.retain(|(pid, _)| pid != part_id);
    }

    /// Track one `message.updated` that belongs to a history compaction.
    ///
    /// While it runs the agent reports `Working(Compacting)` — compaction can
    /// take a full model turn, and without it the UI shows the agent stalled on
    /// whatever tool ran last. `session_busy` is forced on because compaction
    /// can also be triggered outside a turn (a manual `/compact`), where no
    /// `session.status busy` precedes it and `maybe_emit_activity` would
    /// otherwise short-circuit.
    ///
    /// The summary text itself is suppressed everywhere else (deltas and the
    /// terminal `AgentMessage`): it is written for the model, not the user.
    fn handle_compaction_message(&mut self, out: &mut Vec<Action>, message_id: &str, done: bool) {
        if done {
            if !self.compaction_messages.remove(message_id) {
                return;
            }
            self.text_parts.remove(message_id);
            self.response_ids.remove(message_id);
            self.remove_activity(message_id);
            if self.compaction_messages.is_empty() && self.compaction_forced_busy {
                self.compaction_forced_busy = false;
                self.session_busy = false;
                self.provider_idle = true;
                self.last_emitted_activity = None;
                self.emit_state(out, AgentState::Idle);
            } else {
                self.maybe_emit_activity(out);
            }
            return;
        }
        if !self.compaction_messages.insert(message_id.to_string()) {
            return;
        }
        tracing::info!(
            agent = %self.agent_id,
            message_id,
            "opencode compacting conversation history"
        );
        if !self.session_busy {
            self.session_busy = true;
            self.compaction_forced_busy = true;
        }
        self.provider_idle = false;
        self.insert_activity(message_id, WorkingActivity::Compacting);
        self.maybe_emit_activity(out);
    }

    /// Clear every in-flight compaction (terminal `session.compacted`). Belt
    /// and braces for builds that end compaction without a terminal
    /// `message.updated` on the summary message.
    fn finish_all_compactions(&mut self, out: &mut Vec<Action>) {
        let ids: Vec<String> = self.compaction_messages.iter().cloned().collect();
        for id in ids {
            self.handle_compaction_message(out, &id, true);
        }
    }

    fn maybe_emit_activity(&mut self, out: &mut Vec<Action>) {
        if !self.session_busy {
            return;
        }
        let act = self.current_activity();
        if act != self.last_emitted_activity {
            self.emit_state(out, AgentState::Working(act.clone()));
            self.last_emitted_activity = act;
        }
    }

    fn emit_state(&mut self, out: &mut Vec<Action>, new_state: AgentState) {
        if self.latched_error.is_some() && !matches!(new_state, AgentState::Errored(_)) {
            return;
        }

        if self
            .last_state
            .as_ref()
            .is_some_and(|last| last.same_reportable_state(&new_state))
        {
            return;
        }
        self.last_state = Some(new_state.clone());
        out.push(Action::Signal(Signal::AgentStateChanged {
            agent_id: self.agent_id.clone(),
            execution_generation: None,
            new_state,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        }));
    }

    fn alloc_response_id(&mut self, message_id: &str) -> u64 {
        if let Some(rid) = self.response_ids.get(message_id) {
            return *rid;
        }
        let id = self.response_counter;
        self.response_counter += 1;
        self.response_ids.insert(message_id.to_string(), id);
        id
    }

    fn should_emit_token(&self, now: Instant) -> bool {
        match self.last_token_emit {
            None => true,
            Some(t) => now.saturating_duration_since(t) >= TOKEN_THROTTLE,
        }
    }

    /// `session.updated` tokens — the session's RUNNING TOTALS (verified
    /// against opencode 1.18.15: session `input` equals the sum of every
    /// assistant message's `input`). This is cumulative spend, which is
    /// exactly `Signal::TokenUsage`'s contract, and it is NOT the context
    /// window: feeding it to `ContextLength` is what made the UI climb past
    /// the window size forever (2.1M used of a 1.0M window).
    fn observe_session_tokens(
        &mut self,
        session_id: &str,
        tokens: &super::opencode_sse::OpenCodeTokens,
        now: Instant,
        out: &mut Vec<Action>,
    ) {
        let usage = map_tokens(tokens);
        // Skip a near-zero "warmup" block — opencode emits `{input:0,
        // output:0}` before the assistant has produced anything.
        if usage.input_tokens == 0
            && usage.output_tokens == 0
            && usage.cache_read_input_tokens == 0
            && usage.cache_creation_input_tokens == 0
        {
            return;
        }
        if session_id != self.primary_session_id {
            if let Some(child) = self.subagents.get_mut(session_id) {
                child.token_acc = Some(usage);
            }
            return;
        }
        self.session_totals = Some(usage);
        self.emit_usage(now, out);
    }

    /// Publish cumulative spend, throttled. `session.updated` is authoritative
    /// when it arrives, but it is NOT guaranteed to arrive at all — a single
    /// short turn can finish without one — so the per-message sum is the
    /// floor. The two agree: summing every assistant message's tokens
    /// reproduces the session totals exactly (verified on 1.18.15).
    fn emit_usage(&mut self, now: Instant, out: &mut Vec<Action>) {
        let summed = sum_usage(self.message_usage.values());
        let usage = match self.session_totals.as_ref() {
            Some(totals) if total_of(totals) >= total_of(&summed) => totals.clone(),
            _ => summed,
        };
        if total_of(&usage) == 0 {
            return;
        }
        self.latest_tokens = Some(usage.clone());
        if self.should_emit_token(now) {
            out.push(Action::Signal(Signal::TokenUsage {
                agent_id: self.agent_id.clone(),
                execution_generation: None,
                spawn_incarnation_id: None,
                usage: usage.clone(),
            }));
            self.last_token_emit = Some(now);
            self.last_emitted_tokens = Some(usage);
        }
    }

    /// `message.updated` tokens — what THIS turn cost, i.e. what is currently
    /// resident in the context window (`input + cache`, plus what the model
    /// just generated). opencode reports it directly as `tokens.total`; the
    /// sum is the fallback for builds that omit it.
    ///
    /// The occupancy drives `ContextLength` directly. The same numbers also
    /// feed cumulative spend, but only as a per-message SUM (keyed by message
    /// id, so the repeated updates of a streaming message replace rather than
    /// add) — never as the cumulative figure themselves, which is what
    /// undercounted an agent's whole spend to its last turn.
    fn observe_message_tokens(
        &mut self,
        session_id: &str,
        tokens: &super::opencode_sse::OpenCodeTokens,
        message_id: &str,
        now: Instant,
        out: &mut Vec<Action>,
    ) -> Option<u64> {
        let usage = map_tokens(tokens);
        let resident = tokens.total.unwrap_or_else(|| {
            usage.input_tokens
                + usage.cache_read_input_tokens
                + usage.cache_creation_input_tokens
                + usage.output_tokens
        });
        if resident == 0 {
            return None;
        }
        if session_id != self.primary_session_id {
            if let Some(child) = self.subagents.get_mut(session_id) {
                child.message_usage.insert(message_id.to_string(), usage);
                child.token_acc = Some(sum_usage(child.message_usage.values()));
            }
            return None;
        }
        self.message_usage.insert(message_id.to_string(), usage);
        self.emit_usage(now, out);
        self.observed_resident = Some(resident);
        self.emit_context(out);
        Some(resident)
    }

    /// Compactions completed on the primary session so far.
    fn compaction_count(&self) -> u32 {
        u32::try_from(self.completed_compactions.len()).unwrap_or(u32::MAX)
    }

    /// Latest ordinary-message occupancy eligible to arm automatic
    /// compaction. Protocol policy reads this independently from signal
    /// emission because a model can report occupancy without a known window.
    pub(crate) fn automatic_compaction_context(&self) -> Option<(u64, u32)> {
        self.automatic_compaction_context
    }

    /// Emit when only the compaction count moved. Silent otherwise, so this
    /// never invents an occupancy frame for a session that has not reported
    /// one.
    fn emit_context_if_changed(&mut self, out: &mut Vec<Action>) {
        let compactions = self.compaction_count();
        if compactions == self.last_emitted_context.map(|(_, _, c)| c).unwrap_or(0) {
            return;
        }
        self.emit_context(out);
    }

    /// Emit `ContextLength` when the observed occupancy or the compaction count
    /// has moved.
    ///
    /// `tokens_max: 0` means the window is unknown, which the control plane
    /// renders as no context reading at all and every other reader guards on.
    /// Two things report it: a model the engine could not size, and an
    /// aggregator that has not yet seen a message's tokens. The second is what
    /// a resume looks like, and claiming the model's window there would post a
    /// zero occupancy as though it were measured.
    fn emit_context(&mut self, out: &mut Vec<Action>) {
        let compactions = self.compaction_count();
        let (used, max) = match self.observed_resident {
            Some(resident) => (resident, self.context_length.map(u64::from).unwrap_or(0)),
            None => (0, 0),
        };
        if max == 0 && compactions == 0 {
            return;
        }
        if self.last_emitted_context == Some((used, max, compactions)) {
            return;
        }
        out.push(Action::Signal(Signal::ContextLength {
            agent_id: self.agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            tokens_used: used,
            tokens_max: max,
            compactions: Some(compactions),
        }));
        self.last_emitted_context = Some((used, max, compactions));
    }

    /// Seed the completed-compaction set from a resume's `list_messages` walk.
    /// Applies the same predicate the live path does, so a compaction counted
    /// here and then replayed as an event stays one.
    ///
    /// Returns the `ContextLength` the recovered count owes the wire. The live
    /// stream never replays those messages, so a compaction persisted just
    /// before a runtime crash would otherwise sit in memory unreported until
    /// some later message happened to move the count. It carries a zero window
    /// deliberately: the occupancy here is unknown, and zeros in that field
    /// displace no context reading downstream.
    pub fn seed_completed_compactions(
        &mut self,
        message_ids: impl IntoIterator<Item = String>,
    ) -> Vec<Action> {
        self.completed_compactions.extend(message_ids);
        let mut out = Vec::new();
        self.emit_context_if_changed(&mut out);
        out
    }

    fn emit_subagent(&mut self, out: &mut Vec<Action>, child_id: &str) {
        let Some(child) = self.subagents.get_mut(child_id) else {
            return;
        };
        if child.emitted {
            return;
        }
        if child.final_text.is_none() {
            return;
        }
        child.emitted = true;
        // The control plane's validation gates treat this signal as proof a
        // review ran, so its arrival (and its emptiness) is worth a log line.
        let response_len = child.final_text.as_ref().map(String::len).unwrap_or(0);
        if response_len == 0 {
            tracing::warn!(
                agent = %self.agent_id,
                child_session = %child_id,
                agent_type = %child.agent_type,
                "opencode subagent finished without a final message"
            );
        } else {
            tracing::info!(
                agent = %self.agent_id,
                child_session = %child_id,
                agent_type = %child.agent_type,
                response_len,
                "opencode subagent completed"
            );
        }
        out.push(Action::Signal(Signal::SubagentMessage {
            agent_id: self.agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            subagent_id: child_id.to_string(),
            agent_type: child.agent_type.clone(),
            description: child.description.clone(),
            usage: None,
            prompt: child.prompt.clone(),
            response: child.final_text.clone(),
            token_usage: child.token_acc.clone(),
        }));
    }

    /// Emit even without a terminal message (best-effort flush). Used on
    /// child `session.error` and on supervisor shutdown.
    fn try_force_emit_subagent(&mut self, out: &mut Vec<Action>, child_id: &str) {
        if let Some(child) = self.subagents.get_mut(child_id) {
            if child.emitted {
                return;
            }
            if child.final_text.is_none() {
                let mut joined = String::new();
                for parts in child.response_text.values() {
                    joined.push_str(&joined_text(parts));
                }
                child.final_text = Some(joined);
            }
        }
        self.emit_subagent(out, child_id);
    }
}

/// Translate one opencode `QuestionInfo` into the wire `UserQuestion`
/// shape (numbered options + optional free-text slot). Title uses the
/// `header` since wire `UserQuestion` only carries a single label; the
/// full `question` text is lost on this hop. If `custom: true`, a
/// trailing free-text option is appended.
/// Whether a `session.error` message is opencode's model-not-found for this
/// provider.
///
/// opencode phrases it `Model not found: <provider>/<model>. Did you mean: …`,
/// so the provider id has to appear with its separator. Matching the id alone
/// would let an unrelated error that happens to quote the provider name flip
/// to `auth_failure`.
fn is_model_not_found_for(message: &str, provider: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    lowered.contains("model not found")
        && lowered.contains(&format!("{}/", provider.to_ascii_lowercase()))
}

fn question_info_to_wire(q: &QuestionInfo) -> UserQuestion {
    let mut options: Vec<QuestionOption> = q
        .options
        .iter()
        .enumerate()
        .map(|(i, label)| QuestionOption {
            number: (i + 1) as u32,
            label: label.clone(),
            is_free_text: false,
            checked: false,
        })
        .collect();
    if q.custom {
        options.push(QuestionOption {
            number: (options.len() + 1) as u32,
            label: "Other (free text)".to_string(),
            is_free_text: true,
            checked: false,
        });
    }
    UserQuestion {
        title: if q.header.is_empty() {
            q.question.clone()
        } else {
            q.header.clone()
        },
        options,
        // opencode answers go through a single-select HTTP path; `multiple`
        // stays advisory here so the UI does not offer multi-select.
        multi_select: false,
    }
}

/// Field-wise sum of per-message usage — the session's cumulative spend.
fn sum_usage<'a>(items: impl Iterator<Item = &'a TokenUsage>) -> TokenUsage {
    let mut out = TokenUsage::default();
    for u in items {
        out.input_tokens += u.input_tokens;
        out.output_tokens += u.output_tokens;
        out.cache_read_input_tokens += u.cache_read_input_tokens;
        out.cache_creation_input_tokens += u.cache_creation_input_tokens;
    }
    out
}

fn total_of(u: &TokenUsage) -> u64 {
    u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
}

fn token_eq(a: &TokenUsage, b: &TokenUsage) -> bool {
    a.input_tokens == b.input_tokens
        && a.output_tokens == b.output_tokens
        && a.cache_read_input_tokens == b.cache_read_input_tokens
        && a.cache_creation_input_tokens == b.cache_creation_input_tokens
}

/// The error a failed compaction reports: its own `info.error` classified by
/// the shared mapper, or `Unknown` when it named nothing.
fn compaction_failure_error(error: Option<&OpencodeNamedError>) -> AgentError {
    let fallback = || AgentError {
        kind: AgentErrorKind::Unknown,
        provider_code: None,
        message: Some("opencode compaction failed".into()),
    };
    let Some(error) = error else {
        return fallback();
    };
    let mapped = map_error_with_context(
        &error.message,
        error.http_status,
        error.name.as_deref(),
        &error.context,
    );
    if mapped.kind == AgentErrorKind::Unknown && mapped.message.as_deref().unwrap_or("").is_empty()
    {
        return fallback();
    }
    mapped
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::opencode_sse::{
        OpenCodeTokens, QuestionInfo, RetryContext, SessionStatusKind,
    };
    use crate::types::{AgentError, AgentErrorKind};

    fn session_error(message: &str, name: &str) -> OpencodeEvent {
        OpencodeEvent::SessionError {
            context: Default::default(),
            session_id: "s1".into(),
            message: message.into(),
            http_status: None,
            name: Some(name.into()),
        }
    }

    fn errored(out: &[Action]) -> Option<AgentError> {
        out.iter().find_map(|action| match action {
            Action::Signal(Signal::AgentStateChanged {
                new_state: AgentState::Errored(error),
                ..
            }) => Some(error.clone()),
            _ => None,
        })
    }

    fn agg() -> EventAggregator {
        EventAggregator::new(AgentId::new("a1"), "s1".into(), None, None)
    }

    /// After a reconnect, only what the gap can have hidden is replayed:
    /// replies not yet emitted that are in flight or were never seen. A
    /// reply that finished in the gap gets its finish after its text.
    #[test]
    fn catch_up_replays_unemitted_replies_the_gap_can_have_hidden() {
        let mut a = agg();
        a.note_history_message_ids(["old".to_string()].into_iter());
        let _ = a.emit_synthetic_resume_message("resumed", "partial".into());
        let _ = a.handle_event(assistant_started("s1", "live"), t0());
        let message = |id: &str, role: &str, finish: Option<&str>| {
            serde_json::json!({"info":{"id":id,"sessionID":"s1","role":role,"finish":finish},"parts":[
                {"id":format!("{id}-r"),"messageID":id,"type":"reasoning","text":"thinking"},
                {"id":format!("{id}-t"),"messageID":id,"type":"text","text":format!("{id} text")},
            ]})
        };
        let mut summary = message("summary", "assistant", None);
        summary["info"]["mode"] = "compaction".into();
        let messages = [
            message("old", "assistant", Some("stop")),
            message("resumed", "assistant", None),
            message("user", "user", None),
            summary,
            message("live", "assistant", Some("stop")),
            message("gap-finished", "assistant", Some("tool-calls")),
            message("gap-open", "assistant", None),
        ];
        let replayed: Vec<String> = a
            .catch_up_events("s1", &messages)
            .into_iter()
            .map(|event| match event {
                OpencodeEvent::MessageUpdated {
                    session_id,
                    message_id,
                    finish,
                    ..
                } => format!("{session_id} {message_id} finish={finish:?}"),
                OpencodeEvent::MessagePartUpdated {
                    message_id,
                    part: PartUpdate::Text { text },
                    ..
                } => format!("{message_id} {text:?}"),
                other => format!("{other:?}"),
            })
            .collect();
        assert_eq!(
            replayed,
            [
                "s1 live finish=None",
                r#"live "live text""#,
                r#"s1 live finish=Some("stop")"#,
                "s1 gap-finished finish=None",
                r#"gap-finished "gap-finished text""#,
                r#"s1 gap-finished finish=Some("tool-calls")"#,
                "s1 gap-open finish=None",
                r#"gap-open "gap-open text""#,
            ]
        );
    }

    /// A reused subagent session lists its earlier invocations too: only
    /// messages created once the registering task call started are replayed,
    /// besides messages already in flight. That holds before the new prompt
    /// is stored (the task part is published first). Without a start time
    /// only messages in flight are replayed. The primary's unseen history
    /// counts in full.
    #[test]
    fn catch_up_skips_a_reused_subagents_earlier_invocations() {
        let message = |session: &str, id: &str, role: &str, finish: Option<&str>, created: i64| serde_json::json!({"info":{"id":id,"sessionID":session,"role":role,"finish":finish,"time":{"created":created}},"parts":[]});
        let earlier = |session: &str| {
            vec![
                message(session, "earlier-prompt", "user", None, 10),
                message(session, "earlier", "assistant", Some("stop"), 20),
            ]
        };
        let current = |session: &str| {
            let mut page = earlier(session);
            page.extend([
                message(session, "in-flight", "assistant", None, 5),
                message(session, "current-prompt", "user", None, 100),
                message(session, "current", "assistant", None, 110),
            ]);
            page
        };
        let replayed = |a: &EventAggregator, session: &str, page: Vec<serde_json::Value>| {
            a.catch_up_events(session, &page)
                .into_iter()
                .filter_map(|event| match event {
                    OpencodeEvent::MessageUpdated { message_id, .. } => Some(message_id),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let mut a = agg();
        for (child, started_at) in [("c1", Some(100)), ("c2", None)] {
            let _ = a.handle_event(
                OpencodeEvent::MessagePartUpdated {
                    session_id: "s1".into(),
                    message_id: "m1".into(),
                    part_id: format!("task-{child}"),
                    part: PartUpdate::Subtask {
                        agent_type: "general".into(),
                        child_session_id: child.into(),
                        prompt: None,
                        description: None,
                        output: None,
                        state: SubtaskState::Running,
                        started_at,
                    },
                },
                t0(),
            );
            let _ = a.handle_event(assistant_started(child, "in-flight"), t0());
        }
        assert_eq!(replayed(&a, "c1", earlier("c1")), Vec::<String>::new());
        assert_eq!(replayed(&a, "c1", current("c1")), ["in-flight", "current"]);
        assert_eq!(replayed(&a, "c2", current("c2")), ["in-flight"]);
        assert_eq!(
            replayed(&a, "s1", current("s1")),
            ["earlier", "earlier", "in-flight", "current"]
        );
    }

    /// The primary is always read back; a subagent only until its result
    /// is emitted.
    #[test]
    fn catch_up_covers_subagents_still_owed_their_result() {
        let mut a = agg();
        for child in ["c1", "c2"] {
            a.subagents.insert(
                child.into(),
                SubagentAccumulator {
                    agent_type: "general".into(),
                    description: String::new(),
                    prompt: None,
                    response_text: HashMap::new(),
                    message_usage: HashMap::new(),
                    final_text: None,
                    token_acc: None,
                    emitted: child == "c2",
                    invoked_at: None,
                },
            );
        }
        assert_eq!(a.catch_up_sessions(), ["s1", "c1"]);
    }

    fn agg_with_ctx_len(max: u32) -> EventAggregator {
        EventAggregator::new(AgentId::new("a1"), "s1".into(), Some(max), None)
    }

    /// An agent whose provider opencode has in its catalog with no
    /// credential.
    fn agg_unauthenticated(provider: &str) -> EventAggregator {
        EventAggregator::new(
            AgentId::new("a1"),
            "s1".into(),
            None,
            Some(provider.to_string()),
        )
    }

    fn t0() -> Instant {
        Instant::now()
    }

    /// The in-flight `message.updated` opencode publishes for an assistant
    /// message before any of its parts.
    fn assistant_started(session: &str, message: &str) -> OpencodeEvent {
        message_role(session, message, "assistant")
    }

    fn message_role(session: &str, message: &str, role: &str) -> OpencodeEvent {
        OpencodeEvent::MessageUpdated {
            compaction_failed: false,
            compaction_error: None,
            session_id: session.into(),
            message_id: message.into(),
            role: role.into(),
            finish: None,
            tokens: None,
            compaction: false,
            compaction_completed: false,
        }
    }

    fn text_part(session: &str, message: &str, part: &str, text: &str) -> OpencodeEvent {
        OpencodeEvent::MessagePartUpdated {
            session_id: session.into(),
            message_id: message.into(),
            part_id: part.into(),
            part: PartUpdate::Text { text: text.into() },
        }
    }

    fn reasoning_part(session: &str, message: &str, part: &str) -> OpencodeEvent {
        OpencodeEvent::MessagePartUpdated {
            session_id: session.into(),
            message_id: message.into(),
            part_id: part.into(),
            part: PartUpdate::Reasoning,
        }
    }

    fn part_delta(session: &str, message: &str, part: &str, delta: &str) -> OpencodeEvent {
        OpencodeEvent::MessagePartDelta {
            session_id: session.into(),
            message_id: message.into(),
            part_id: part.into(),
            field: "text".into(),
            delta: delta.into(),
        }
    }

    fn finished(session: &str, message: &str) -> OpencodeEvent {
        OpencodeEvent::MessageUpdated {
            compaction_failed: false,
            compaction_error: None,
            session_id: session.into(),
            message_id: message.into(),
            role: "assistant".into(),
            finish: Some("stop".into()),
            tokens: None,
            compaction: false,
            compaction_completed: false,
        }
    }

    /// Announce assistant message `message` and its text part `p1`, which is
    /// what opencode publishes at `text-start`.
    fn open_text(a: &mut EventAggregator, session: &str, message: &str) {
        a.handle_event(assistant_started(session, message), t0());
        a.handle_event(text_part(session, message, "p1", ""), t0());
    }

    fn deltas_of(actions: &[Action]) -> Vec<String> {
        actions
            .iter()
            .filter_map(|action| match action {
                Action::Signal(Signal::AgentResponseDelta { delta, .. }) => Some(delta.clone()),
                _ => None,
            })
            .collect()
    }

    fn message_text(actions: &[Action]) -> Option<String> {
        actions.iter().find_map(|action| match action {
            Action::Signal(Signal::AgentMessage { text, .. }) => Some(text.clone()),
            _ => None,
        })
    }

    fn subagent_response(actions: &[Action]) -> Option<Option<String>> {
        actions.iter().find_map(|action| match action {
            Action::Signal(Signal::SubagentMessage { response, .. }) => Some(response.clone()),
            _ => None,
        })
    }

    fn signal_states(actions: &[Action]) -> Vec<AgentState> {
        actions
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::AgentStateChanged { new_state, .. }) => {
                    Some(new_state.clone())
                }
                _ => None,
            })
            .collect()
    }

    #[test]
    fn idle_then_busy_emits_state_changes() {
        let mut a = agg();
        let mut all = vec![];
        all.extend(a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        ));
        all.extend(a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Idle,
            },
            t0(),
        ));
        let states = signal_states(&all);
        assert_eq!(states.len(), 2);
        assert!(matches!(states[0], AgentState::Working(None)));
        assert!(matches!(states[1], AgentState::Idle));
    }

    #[test]
    fn parallel_tool_lru() {
        let mut a = agg();
        // become busy first so activity changes emit.
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        let mut all = vec![];
        all.extend(a.handle_event(tool_part("p-a", "bash", ToolState::Running), t0()));
        all.extend(a.handle_event(tool_part("p-b", "read", ToolState::Running), t0()));
        all.extend(a.handle_event(tool_part("p-a", "bash", ToolState::Completed), t0()));
        all.extend(a.handle_event(tool_part("p-b", "read", ToolState::Completed), t0()));
        let states = signal_states(&all);
        // A.Running → Working(ToolCall("bash"))
        // B.Running → Working(ToolCall("read"))
        // A.Completed → current still B → no change
        // B.Completed → Working(None)
        assert_eq!(states.len(), 3, "{states:?}");
        match &states[0] {
            AgentState::Working(Some(WorkingActivity::ToolCall(n))) => assert_eq!(n, "bash"),
            other => panic!("{other:?}"),
        }
        match &states[1] {
            AgentState::Working(Some(WorkingActivity::ToolCall(n))) => assert_eq!(n, "read"),
            other => panic!("{other:?}"),
        }
        assert!(matches!(states[2], AgentState::Working(None)));
    }

    #[test]
    fn classify_unc_tool_becomes_mcp() {
        let mut a = agg();
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        let r = a.handle_event(
            tool_part("p-1", "unc_save_memory", ToolState::Running),
            t0(),
        );
        let states = signal_states(&r);
        match &states[0] {
            AgentState::Working(Some(WorkingActivity::McpToolCall(n))) => {
                assert_eq!(n, "save_memory")
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn message_delta_and_finish_emit_response_id_and_text() {
        let mut a = agg();
        open_text(&mut a, "s1", "m1");
        let r1 = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "m1".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "hel".into(),
            },
            t0(),
        );
        let r2 = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "m1".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "lo".into(),
            },
            t0(),
        );
        let r3 = a.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "s1".into(),
                message_id: "m1".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: None,
                compaction: false,
                compaction_completed: false,
            },
            t0(),
        );
        // Both deltas share response_id = 1; AgentMessage with rid=1, text="hello"
        match &r1[0] {
            Action::Signal(Signal::AgentResponseDelta {
                response_id, delta, ..
            }) => {
                assert_eq!(*response_id, 1);
                assert_eq!(delta, "hel");
            }
            o => panic!("{o:?}"),
        }
        match &r2[0] {
            Action::Signal(Signal::AgentResponseDelta { response_id, .. }) => {
                assert_eq!(*response_id, 1);
            }
            o => panic!("{o:?}"),
        }
        match &r3[0] {
            Action::Signal(Signal::AgentMessage {
                response_id, text, ..
            }) => {
                assert_eq!(*response_id, 1);
                assert_eq!(text, "hello");
            }
            o => panic!("{o:?}"),
        }
    }

    /// opencode streams the model's thinking as `message.part.delta` with
    /// `field: "text"`, exactly like the reply. Only the part type announced
    /// before it tells them apart, and the thinking must stay out of chat.
    #[test]
    fn reasoning_deltas_never_reach_chat() {
        let mut a = agg();
        let mut out = a.handle_event(assistant_started("s1", "m1"), t0());
        out.extend(a.handle_event(reasoning_part("s1", "m1", "p-think"), t0()));
        out.extend(a.handle_event(part_delta("s1", "m1", "p-think", "Let me think."), t0()));
        out.extend(a.handle_event(text_part("s1", "m1", "p-text", ""), t0()));
        out.extend(a.handle_event(part_delta("s1", "m1", "p-text", "Hi"), t0()));
        out.extend(a.handle_event(part_delta("s1", "m1", "p-think", " More thinking."), t0()));
        out.extend(a.handle_event(text_part("s1", "m1", "p-text", "Hi"), t0()));
        out.extend(a.handle_event(finished("s1", "m1"), t0()));
        assert_eq!(deltas_of(&out), vec!["Hi".to_string()]);
        assert_eq!(message_text(&out).as_deref(), Some("Hi"));
    }

    /// A part whose announcement this stream never saw (an SSE reconnect drops
    /// bus-only events) is not reply text yet. Its closing
    /// `message.part.updated` carries the full text, which is what the final
    /// message reports; deltas after that stream normally.
    #[test]
    fn unannounced_part_deltas_are_dropped_until_the_part_is_announced() {
        let mut a = agg();
        a.handle_event(assistant_started("s1", "m1"), t0());
        let stray = a.handle_event(part_delta("s1", "m1", "p-x", "lost"), t0());
        assert!(stray.is_empty(), "unannounced delta leaked: {stray:?}");
        a.handle_event(text_part("s1", "m1", "p-x", "full reply"), t0());
        let streamed = a.handle_event(part_delta("s1", "m1", "p-x", " and more"), t0());
        assert_eq!(deltas_of(&streamed), vec![" and more".to_string()]);
        let done = a.handle_event(finished("s1", "m1"), t0());
        assert_eq!(message_text(&done).as_deref(), Some("full reply and more"));
    }

    /// The prompt is a `text` part on a user message. Neither it nor a part of
    /// a message whose role was never announced is reply text.
    #[test]
    fn user_and_unannounced_messages_are_never_reply_text() {
        let mut a = agg();
        let mut out = a.handle_event(message_role("s1", "u1", "user"), t0());
        out.extend(a.handle_event(text_part("s1", "u1", "p-u", "the prompt"), t0()));
        out.extend(a.handle_event(part_delta("s1", "u1", "p-u", "the prompt"), t0()));
        out.extend(a.handle_event(text_part("s1", "m-unknown", "p-x", "orphan"), t0()));
        out.extend(a.handle_event(part_delta("s1", "m-unknown", "p-x", "orphan"), t0()));
        assert!(out.is_empty(), "non-reply text leaked: {out:?}");
        assert!(a.text_parts.is_empty(), "{:?}", a.text_parts);
    }

    /// A subagent that errors before its final message is force-flushed from
    /// what it streamed. That must be its reply only: not its own prompt (a
    /// user message in the child session) and not its thinking.
    #[test]
    fn subagent_force_flush_reports_only_assistant_reply_text() {
        let mut a = agg();
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        a.handle_event(
            OpencodeEvent::MessagePartUpdated {
                session_id: "s1".into(),
                message_id: "m1".into(),
                part_id: "sub-1".into(),
                part: PartUpdate::Subtask {
                    agent_type: "general".into(),
                    child_session_id: "c1".into(),
                    prompt: Some("do thing".into()),
                    description: Some("a task".into()),
                    output: None,
                    state: SubtaskState::Running,
                    started_at: None,
                },
            },
            t0(),
        );
        a.handle_event(message_role("c1", "cu", "user"), t0());
        a.handle_event(text_part("c1", "cu", "p-u", "do thing"), t0());
        a.handle_event(assistant_started("c1", "ca"), t0());
        a.handle_event(reasoning_part("c1", "ca", "p-think"), t0());
        a.handle_event(part_delta("c1", "ca", "p-think", "thinking"), t0());
        a.handle_event(text_part("c1", "ca", "p-text", ""), t0());
        a.handle_event(part_delta("c1", "ca", "p-text", "partial answer"), t0());
        a.handle_event(part_delta("c1", "ca", "p-unknown", "stray"), t0());
        let out = a.handle_event(
            OpencodeEvent::SessionError {
                context: Default::default(),
                session_id: "c1".into(),
                message: "child failed".into(),
                http_status: None,
                name: None,
            },
            t0(),
        );
        assert_eq!(
            subagent_response(&out),
            Some(Some("partial answer".to_string()))
        );
    }

    #[test]
    fn token_throttle_emits_then_skips_until_10s() {
        let mut a = agg();
        let now0 = Instant::now();
        let r1 = a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "s1".into(),
                tokens: Some(tokens(10, 0)),
            },
            now0,
        );
        assert!(matches!(r1[0], Action::Signal(Signal::TokenUsage { .. })));

        let r2 = a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "s1".into(),
                tokens: Some(tokens(20, 5)),
            },
            now0 + Duration::from_secs(1),
        );
        assert!(r2
            .iter()
            .all(|a| !matches!(a, Action::Signal(Signal::TokenUsage { .. }))));

        let r3 = a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "s1".into(),
                tokens: Some(tokens(30, 5)),
            },
            now0 + Duration::from_secs(10),
        );
        assert!(r3
            .iter()
            .any(|a| matches!(a, Action::Signal(Signal::TokenUsage { .. }))));
    }

    #[test]
    fn finalize_flushes_pending_tokens() {
        let mut a = agg();
        let now0 = Instant::now();
        a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "s1".into(),
                tokens: Some(tokens(10, 0)),
            },
            now0,
        );
        a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "s1".into(),
                tokens: Some(tokens(50, 0)),
            },
            now0 + Duration::from_secs(2), // throttled
        );
        let final_out = a.finalize();
        let emitted: Vec<_> = final_out
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::TokenUsage { usage, .. }) => Some(usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(emitted.len(), 1);
        assert_eq!(emitted[0].input_tokens, 50);
    }

    #[test]
    fn doom_loop_permission_asked_emits_reply_action() {
        let mut a = agg();
        let r = a.handle_event(
            OpencodeEvent::PermissionAsked {
                session_id: "s1".into(),
                request_id: "req-9".into(),
                permission: "doom_loop".into(),
            },
            t0(),
        );
        assert!(
            matches!(r[0], Action::PermissionReply { ref request_id } if request_id == "req-9")
        );
    }

    #[test]
    fn bash_permission_asked_is_never_auto_approved() {
        let mut a = agg();
        let r = a.handle_event(
            OpencodeEvent::PermissionAsked {
                session_id: "s1".into(),
                request_id: "req-denied".into(),
                permission: "bash".into(),
            },
            t0(),
        );
        assert!(r.is_empty(), "explicit bash deny entered approve-once path");
    }

    fn retry_frame(status: serde_json::Value, session: &str) -> OpencodeEvent {
        let frame = format!(
            "data: {}",
            serde_json::json!({"payload": {
                "type": "session.status", "properties": {"sessionID": session, "status": status}
            }})
        );
        crate::adapter::opencode_sse::parse_frame(&frame).unwrap()
    }

    #[test]
    fn free_tier_retry_frame_is_quota_error_with_action_and_deadline() {
        let mut a = agg();
        let event = retry_frame(
            serde_json::json!({
                "type":"retry", "attempt":1, "message":"Free usage exceeded, subscribe to Go",
                "action":{"reason":"free_tier_limit","provider":"opencode","title":"Free limit reached",
                    "message":"Subscribe to OpenCode Go ...","label":"subscribe","link":"https://opencode.ai/go"},
                "next":1793667200082_i64
            }),
            "s1",
        );
        let out = a.handle_event(event.clone(), t0());
        let error = errored(&out).expect("quota error, not Working");
        assert_eq!(
            signal_states(&out),
            vec![AgentState::Errored(error.clone())]
        );
        assert_eq!(
            error.kind,
            AgentErrorKind::QuotaExceeded(chrono::DateTime::from_timestamp_millis(1793667200082))
        );
        assert_eq!(error.provider_code.as_deref(), Some("free_tier_limit"));
        let message = error.message.unwrap();
        for value in [
            "subscribe",
            "https://opencode.ai/go",
            "Free usage exceeded, subscribe to Go",
            "Subscribe to OpenCode Go",
        ] {
            assert!(message.contains(value), "missing {value}");
        }
        assert!(
            signal_states(&a.handle_event(event, t0())).is_empty(),
            "same occurrence is deduplicated"
        );
        assert!(
            signal_states(&a.handle_event(provider_status(SessionStatusKind::Idle), t0()))
                .is_empty()
        );
        assert!(!a.is_idle());
        assert!(matches!(
            signal_states(&a.handle_event(provider_status(SessionStatusKind::Busy), t0()))
                .as_slice(),
            [AgentState::Working(_)]
        ));
        assert_eq!(
            signal_states(&a.handle_event(provider_status(SessionStatusKind::Idle), t0())),
            vec![AgentState::Idle]
        );
    }

    #[test]
    fn retry_deadline_boundary_and_action_evidence() {
        let received_at = chrono::DateTime::from_timestamp_millis(1793620000000).unwrap();
        for (wait_ms, action, reason, blocked) in [
            (3000, None, "rate_limit", false),
            (300000, Some("Wait"), "rate_limit", false),
            (300001, None, "rate_limit", true),
            (0, Some("subscribe"), "other", true),
            (0, None, "free_tier_limit", true),
        ] {
            let mut event = retry_frame(
                serde_json::json!({"type":"retry", "attempt":2,
                    "status":429, "reason":reason, "action":{"label":action},
                    "next": if wait_ms == 0 { serde_json::Value::Null } else { serde_json::json!(received_at.timestamp_millis() + wait_ms) }
                }),
                "s1",
            );
            if let OpencodeEvent::SessionStatus {
                status: SessionStatusKind::Retry { context, .. },
                ..
            } = &mut event
            {
                context.received_at = received_at;
            }
            let out = agg().handle_event(event, t0());
            if blocked {
                assert!(errored(&out).is_some());
            } else {
                assert!(matches!(
                    signal_states(&out).as_slice(),
                    [AgentState::Working(Some(WorkingActivity::Retrying {
                        attempt: 2,
                        ..
                    }))]
                ));
            }
        }
    }

    #[test]
    fn malformed_retry_deadlines_are_not_quota_evidence() {
        for next in [
            serde_json::Value::Null,
            serde_json::json!("tomorrow"),
            serde_json::json!(-1),
            serde_json::json!(1e30),
            serde_json::json!(9223372036854775807_i64),
        ] {
            let event = retry_frame(
                serde_json::json!({"type":"retry", "attempt":1, "reason":"rate_limit", "next":next}),
                "s1",
            );
            let out = agg().handle_event(event, t0());
            assert!(matches!(
                signal_states(&out).as_slice(),
                [AgentState::Working(_)]
            ));
        }
    }

    #[test]
    fn child_quota_retry_does_not_change_parent_state() {
        let event = retry_frame(
            serde_json::json!({"type":"retry", "attempt":1, "action":{"reason":"free_tier_limit", "label":"subscribe"}}),
            "child",
        );
        assert!(signal_states(&agg().handle_event(event, t0())).is_empty());
    }

    #[test]
    fn transient_retry_and_accepted_input_recover_from_quota_wait() {
        for accepted_input in [false, true] {
            let mut a = agg();
            a.handle_event(
                retry_frame(
                    serde_json::json!({"type":"retry", "action":{"reason":"free_tier_limit"}}),
                    "s1",
                ),
                t0(),
            );
            if accepted_input {
                a.note_wire_state(AgentState::Working(None));
            } else {
                let out = a.handle_event(
                    retry_frame(
                        serde_json::json!({"type":"retry", "reason":"rate_limit", "attempt":2}),
                        "s1",
                    ),
                    t0(),
                );
                assert!(matches!(
                    signal_states(&out).as_slice(),
                    [AgentState::Working(_)]
                ));
            }
            assert_eq!(
                signal_states(&a.handle_event(provider_status(SessionStatusKind::Idle), t0())),
                vec![AgentState::Idle]
            );
        }
    }

    /// Z.AI's 5-hour cap as opencode 1.19.6 delivered it on `zai-coding-plan`:
    /// short retries carrying the provider message, then the final APIError
    /// with the body and headers (no Retry-After) the provider returned.
    #[test]
    fn zai_usage_cap_retries_stay_working_and_the_final_error_is_one_quota() {
        const MESSAGE: &str =
            "Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 19:57:20";
        let mut a = agg();
        for attempt in 1..=5 {
            assert!(matches!(
                signal_states(&a.handle_event(provider_status(SessionStatusKind::Busy), t0()))
                    .as_slice(),
                [] | [AgentState::Working(_)]
            ));
            let next = chrono::Utc::now().timestamp_millis() + 2000 * attempt;
            let out = a.handle_event(
                retry_frame(
                    serde_json::json!({"type":"retry", "attempt":attempt, "message":MESSAGE, "next":next}),
                    "s1",
                ),
                t0(),
            );
            assert!(
                errored(&out).is_none(),
                "attempt {attempt} must not flap to Errored"
            );
            assert!(matches!(
                signal_states(&out).as_slice(),
                [AgentState::Working(Some(WorkingActivity::Retrying { .. }))]
            ));
        }
        let body = serde_json::json!({"error":{"code":"1308","message":MESSAGE}}).to_string();
        let frame = format!(
            "data: {}",
            serde_json::json!({"payload": {"type": "session.error", "properties": {
                "sessionID": "s1",
                "error": {"name": "APIError", "data": {
                    "message": MESSAGE, "statusCode": 429, "isRetryable": true,
                    "responseHeaders": {
                        "date": "Sun, 06 Dec 2026 07:13:20 GMT",
                        "x-log-id": "20261206151320c6af841b5e85468a"
                    },
                    "responseBody": body,
                    "metadata": {"url": "https://api.z.ai/api/coding/paas/v4/chat/completions"}
                }}
            }}})
        );
        let event = crate::adapter::opencode_sse::parse_frame(&frame).unwrap();
        let OpencodeEvent::SessionError { context, .. } = &event else {
            panic!("expected session.error, got {event:?}");
        };
        let reset = context.received_at + chrono::Duration::hours(5);
        let error = errored(&a.handle_event(event, t0())).expect("quota error");
        assert_eq!(error.kind, AgentErrorKind::QuotaExceeded(Some(reset)));
        assert_eq!(error.provider_code.as_deref(), Some("APIError"));
    }

    #[test]
    fn long_message_only_retry_keeps_prose_out_of_the_provider_code() {
        let out = agg().handle_event(
            retry_frame(
                serde_json::json!({"type":"retry", "attempt":1, "message":"Provider asks to wait",
                    "next": chrono::Utc::now().timestamp_millis() + 3_600_000}),
                "s1",
            ),
            t0(),
        );
        let error = errored(&out).expect("long wait is parked");
        assert_eq!(error.provider_code.as_deref(), Some("opencode_retry_wait"));
        assert_eq!(error.message.as_deref(), Some("Provider asks to wait"));
    }

    #[test]
    fn session_status_retry_emits_working_retrying_not_errored() {
        let mut a = agg();
        let r = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Retry {
                    reason: Some("rate_limit".into()),
                    http_status: Some(429),
                    attempt: 2,
                    context: RetryContext::default(),
                },
            },
            t0(),
        );
        let states = signal_states(&r);
        match states.first() {
            Some(AgentState::Working(Some(WorkingActivity::Retrying {
                reason,
                attempt,
                max,
            }))) => {
                assert_eq!(reason, "rate_limit");
                assert_eq!(*attempt, 2);
                assert_eq!(*max, None);
            }
            other => panic!("expected Working(Retrying), got: {other:?} (must NOT be Errored)"),
        }
    }

    #[test]
    fn session_error_emits_errored() {
        let mut a = agg();
        let r = a.handle_event(
            OpencodeEvent::SessionError {
                context: Default::default(),
                session_id: "s1".into(),
                message: "rate limit hit".into(),
                http_status: None,
                name: None,
            },
            t0(),
        );
        match signal_states(&r).first() {
            Some(AgentState::Errored(AgentError {
                kind: AgentErrorKind::RateLimited,
                ..
            })) => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn subagent_flow_emits_single_subagent_message() {
        let mut a = agg();
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        // 1) Subtask part appears for parent session.
        a.handle_event(
            OpencodeEvent::MessagePartUpdated {
                session_id: "s1".into(),
                message_id: "m1".into(),
                part_id: "sub-1".into(),
                part: PartUpdate::Subtask {
                    agent_type: "general".into(),
                    child_session_id: "c1".into(),
                    prompt: Some("do thing".into()),
                    description: Some("a task".into()),
                    output: None,
                    state: SubtaskState::Running,
                    started_at: None,
                },
            },
            t0(),
        );
        // 2) Child accumulates deltas.
        open_text(&mut a, "c1", "cm1");
        a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "c1".into(),
                message_id: "cm1".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "result ".into(),
            },
            t0(),
        );
        a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "c1".into(),
                message_id: "cm1".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "ok".into(),
            },
            t0(),
        );
        a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "c1".into(),
                tokens: Some(tokens(7, 11)),
            },
            t0(),
        );
        // 3) Child terminal assistant message.
        let r = a.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "c1".into(),
                message_id: "cm1".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: Some(tokens(7, 11)),
                compaction: false,
                compaction_completed: false,
            },
            t0(),
        );
        let subagent_msgs: Vec<_> = r
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::SubagentMessage {
                    subagent_id,
                    agent_type,
                    description,
                    prompt,
                    response,
                    token_usage,
                    ..
                }) => Some((
                    subagent_id.clone(),
                    agent_type.clone(),
                    description.clone(),
                    prompt.clone(),
                    response.clone(),
                    token_usage.clone(),
                )),
                _ => None,
            })
            .collect();
        assert_eq!(subagent_msgs.len(), 1, "exactly one SubagentMessage");
        let (sid, ty, desc, prompt, resp, tu) = subagent_msgs.into_iter().next().unwrap();
        assert_eq!(sid, "c1");
        assert_eq!(ty, "general");
        assert_eq!(desc, "a task");
        assert_eq!(prompt.as_deref(), Some("do thing"));
        assert_eq!(resp.as_deref(), Some("result ok"));
        let tu = tu.expect("token_usage");
        assert_eq!(tu.input_tokens, 7);
        assert_eq!(tu.output_tokens, 11);

        // 4) Subtask part completes — no second SubagentMessage.
        let r2 = a.handle_event(
            OpencodeEvent::MessagePartUpdated {
                session_id: "s1".into(),
                message_id: "m1".into(),
                part_id: "sub-1".into(),
                part: PartUpdate::Subtask {
                    agent_type: "general".into(),
                    child_session_id: "c1".into(),
                    prompt: None,
                    description: None,
                    output: None,
                    state: SubtaskState::Completed,
                    started_at: None,
                },
            },
            t0(),
        );
        let second = r2
            .iter()
            .filter(|a| matches!(a, Action::Signal(Signal::SubagentMessage { .. })))
            .count();
        assert_eq!(second, 0);
    }

    #[test]
    fn synthetic_resume_emits_agent_message_with_composite_id() {
        let mut a = agg();
        let actions = a.emit_synthetic_resume_message("m-pre-crash", "partial".into());
        match actions.as_slice() {
            [Action::Signal(Signal::AgentMessage {
                response_id,
                text,
                usage,
                ..
            })] => {
                assert_eq!(*response_id, 1, "first synthetic gets monotonic id 1");
                assert_eq!(text, "partial");
                assert!(usage.is_none());
            }
            other => panic!("unexpected actions: {other:?}"),
        }
        // The id slot is freed (mirrors the real-finish branch), but the
        // message is recorded as emitted.
        assert!(a.emitted_messages.contains("m-pre-crash"));
    }

    #[test]
    fn subsequent_real_finish_for_same_message_does_not_double_emit() {
        let mut a = agg();
        let _ = a.emit_synthetic_resume_message("m-pre-crash", "partial".into());
        let r = a.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "s1".into(),
                message_id: "m-pre-crash".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: None,
                compaction: false,
                compaction_completed: false,
            },
            t0(),
        );
        let agent_messages = r
            .iter()
            .filter(|a| matches!(a, Action::Signal(Signal::AgentMessage { .. })))
            .count();
        assert_eq!(
            agent_messages, 0,
            "second AgentMessage for the same message_id must be suppressed"
        );
    }

    /// A tool-only turn streams no text, so its terminal `message.updated`
    /// must close the message silently rather than push an empty
    /// `AgentMessage` — which the UI draws as a blank chat bubble. The close
    /// still has to register, or a late delta reopens the message under a
    /// fresh response id.
    #[test]
    fn tool_only_turn_emits_no_empty_agent_message() {
        let mut a = agg();
        let finish = a.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "s1".into(),
                message_id: "m-tools".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: None,
                compaction: false,
                compaction_completed: false,
            },
            t0(),
        );
        assert!(
            !finish
                .iter()
                .any(|x| matches!(x, Action::Signal(Signal::AgentMessage { .. }))),
            "a textless turn must not emit an AgentMessage: {finish:#?}"
        );
        assert!(a.emitted_messages.contains("m-tools"));
        // The skipped emit must not burn a response id either.
        open_text(&mut a, "s1", "m-next");
        let next = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "m-next".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "hi".into(),
            },
            t0(),
        );
        match next.as_slice() {
            [Action::Signal(Signal::AgentResponseDelta { response_id, .. })] => {
                assert_eq!(
                    *response_id, 1,
                    "response ids start at the first real reply"
                );
            }
            other => panic!("expected a delta: {other:?}"),
        }
        // And a late delta for the closed message stays dropped.
        let late = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "m-tools".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "late".into(),
            },
            t0(),
        );
        assert!(late.is_empty(), "late delta for a closed message: {late:?}");
    }

    #[test]
    fn synthetic_then_fresh_message_get_distinct_response_ids() {
        let mut a = agg();
        let r1 = a.emit_synthetic_resume_message("m-pre-crash", "partial".into());
        // A brand-new assistant message arrives after the resume reconciles.
        open_text(&mut a, "s1", "m-new");
        let r2 = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "m-new".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "hi".into(),
            },
            t0(),
        );
        let r3 = a.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "s1".into(),
                message_id: "m-new".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: None,
                compaction: false,
                compaction_completed: false,
            },
            t0(),
        );

        let synthetic_rid = match r1.as_slice() {
            [Action::Signal(Signal::AgentMessage { response_id, .. })] => *response_id,
            _ => panic!("expected synthetic AgentMessage"),
        };
        let delta_rid = match r2.as_slice() {
            [Action::Signal(Signal::AgentResponseDelta { response_id, .. })] => *response_id,
            _ => panic!("expected delta"),
        };
        let final_rid = r3
            .iter()
            .find_map(|a| match a {
                Action::Signal(Signal::AgentMessage { response_id, .. }) => Some(*response_id),
                _ => None,
            })
            .expect("AgentMessage on finish");

        assert_eq!(synthetic_rid, 1);
        assert_eq!(delta_rid, 2);
        assert_eq!(final_rid, 2, "delta and finish share the same response_id");
        assert_ne!(synthetic_rid, delta_rid);
    }

    #[test]
    fn late_delta_after_synthetic_resume_is_dropped() {
        let mut a = agg();
        let _ = a.emit_synthetic_resume_message("m-pre-crash", "partial".into());

        // A straggling delta arrives for the message we already closed —
        // could happen when a reconnect replays the message's parts.
        let r = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "m-pre-crash".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "stray".into(),
            },
            t0(),
        );
        assert!(
            r.iter()
                .all(|a| !matches!(a, Action::Signal(Signal::AgentResponseDelta { .. }))),
            "late delta for emitted message must be dropped, got: {r:?}"
        );
    }

    #[test]
    fn context_length_emitted_with_tokens_used_only_in_context_window() {
        let mut a = agg_with_ctx_len(200_000);
        let r = a.handle_event(
            msg_with_tokens(
                "s1",
                "m1",
                OpenCodeTokens {
                    input: 1_500,
                    output: 250,
                    reasoning: 0,
                    cache_read: 8_000,
                    cache_write: 500,
                    total: None,
                },
            ),
            t0(),
        );
        let ctx_signals: Vec<_> = r
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::ContextLength {
                    tokens_used,
                    tokens_max,
                    ..
                }) => Some((*tokens_used, *tokens_max)),
                _ => None,
            })
            .collect();
        assert_eq!(ctx_signals.len(), 1);
        // No `total` on the wire → input + cache + output.
        assert_eq!(ctx_signals[0].0, 1_500 + 8_000 + 500 + 250);
        assert_eq!(ctx_signals[0].1, 200_000);
    }

    #[test]
    fn context_length_prefers_the_wire_total() {
        // opencode 1.18 reports the turn's occupancy directly.
        let mut a = agg_with_ctx_len(200_000);
        let r = a.handle_event(
            msg_with_tokens(
                "s1",
                "m1",
                OpenCodeTokens {
                    input: 920,
                    output: 28,
                    reasoning: 10,
                    cache_read: 14_336,
                    cache_write: 0,
                    total: Some(15_294),
                },
            ),
            t0(),
        );
        let used: Vec<_> = r
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::ContextLength { tokens_used, .. }) => Some(*tokens_used),
                _ => None,
            })
            .collect();
        assert_eq!(used, vec![15_294]);
    }

    #[test]
    fn session_totals_are_usage_and_message_tokens_are_context() {
        // The bug this pins: both sources fed both signals, so the session's
        // ever-growing cumulative spend was published as context occupancy
        // (the UI showed 2.1M used of a 1.0M window) and the per-message
        // figure was published as cumulative usage (which the control plane
        // REPLACES, so a 30-minute agent reported a few hundred output
        // tokens).
        let mut a = agg_with_ctx_len(1_000_000);

        // session.updated → TokenUsage only.
        let r = a.handle_event(
            OpencodeEvent::SessionUpdated {
                session_id: "s1".into(),
                tokens: Some(OpenCodeTokens {
                    input: 16_883,
                    output: 66,
                    reasoning: 77,
                    cache_read: 28_672,
                    cache_write: 0,
                    total: None,
                }),
            },
            t0(),
        );
        let usage: Vec<_> = r
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::TokenUsage { usage, .. }) => Some(usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(usage.len(), 1, "session totals are the usage source");
        assert_eq!(usage[0].input_tokens, 16_883);
        assert_eq!(usage[0].output_tokens, 66 + 77);
        assert!(
            !r.iter()
                .any(|a| matches!(a, Action::Signal(Signal::ContextLength { .. }))),
            "cumulative spend is NOT context occupancy: {r:#?}"
        );

        // message.updated → ContextLength, plus cumulative usage that is the
        // SUM of the per-message tokens — never the per-message figure itself.
        let later = t0() + TOKEN_THROTTLE + Duration::from_secs(1);
        let r = a.handle_event(
            msg_with_tokens(
                "s1",
                "m1",
                OpenCodeTokens {
                    input: 920,
                    output: 28,
                    reasoning: 10,
                    cache_read: 14_336,
                    cache_write: 0,
                    total: Some(15_294),
                },
            ),
            later,
        );
        let ctx: Vec<_> = r
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::ContextLength { tokens_used, .. }) => Some(*tokens_used),
                _ => None,
            })
            .collect();
        assert_eq!(ctx, vec![15_294], "occupancy is this turn's total: {r:#?}");
        let usage: Vec<_> = r
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::TokenUsage { usage, .. }) => Some(usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(usage.len(), 1);
        assert_eq!(
            usage[0].input_tokens, 16_883,
            "usage must stay the cumulative figure, not this message's 920: {:?}",
            usage[0]
        );
    }

    #[test]
    fn usage_falls_back_to_the_per_message_sum() {
        // `session.updated` is not guaranteed to arrive — a single short turn
        // can finish without one. Summing the per-message tokens reproduces
        // the session totals exactly, so it is a safe floor; without it an
        // agent could report no spend at all.
        let mut a = agg();
        let r = a.handle_event(
            msg_with_tokens(
                "s1",
                "m1",
                OpenCodeTokens {
                    input: 15_108,
                    output: 16,
                    reasoning: 46,
                    cache_read: 0,
                    cache_write: 0,
                    total: Some(15_170),
                },
            ),
            t0(),
        );
        let first = usage_of(&r).expect("usage from the message sum");
        assert_eq!(first.input_tokens, 15_108);

        let later = t0() + TOKEN_THROTTLE + Duration::from_secs(1);
        let r = a.handle_event(
            msg_with_tokens(
                "s1",
                "m2",
                OpenCodeTokens {
                    input: 855,
                    output: 22,
                    reasoning: 21,
                    cache_read: 14_336,
                    cache_write: 0,
                    total: Some(15_234),
                },
            ),
            later,
        );
        let second = usage_of(&r).expect("usage after the second message");
        assert_eq!(second.input_tokens, 15_108 + 855, "spend accumulates");
        assert_eq!(second.cache_read_input_tokens, 14_336);
    }

    #[test]
    fn context_length_suppressed_when_max_unknown() {
        let mut a = agg();
        let r = a.handle_event(
            msg_with_tokens(
                "s1",
                "m1",
                OpenCodeTokens {
                    input: 100,
                    output: 50,
                    reasoning: 0,
                    cache_read: 0,
                    cache_write: 0,
                    total: None,
                },
            ),
            t0(),
        );
        assert!(
            r.iter()
                .all(|a| !matches!(a, Action::Signal(Signal::ContextLength { .. }))),
            "no ContextLength when context_length is None"
        );
    }

    #[test]
    fn context_length_dedupes_consecutive_identical_values() {
        let mut a = agg_with_ctx_len(200_000);
        let toks = OpenCodeTokens {
            input: 100,
            output: 1,
            reasoning: 0,
            cache_read: 0,
            cache_write: 0,
            total: None,
        };
        let now0 = Instant::now();
        a.handle_event(msg_with_tokens("s1", "m1", toks.clone()), now0);
        // Identical second emission — no new ContextLength signal.
        let r2 = a.handle_event(
            msg_with_tokens("s1", "m2", toks),
            now0 + Duration::from_secs(20),
        );
        let n = r2
            .iter()
            .filter(|a| matches!(a, Action::Signal(Signal::ContextLength { .. })))
            .count();
        assert_eq!(n, 0, "ContextLength must not re-emit on identical values");
    }

    #[test]
    fn question_asked_emits_asking_user_and_pending_action() {
        let mut a = agg();
        let r = a.handle_event(
            OpencodeEvent::QuestionAsked {
                session_id: "s1".into(),
                request_id: "q-1".into(),
                questions: vec![QuestionInfo {
                    question: "Which framework?".into(),
                    header: "Frontend".into(),
                    options: vec!["React".into(), "Vue".into()],
                    multiple: false,
                    custom: true,
                }],
            },
            t0(),
        );
        let states = signal_states(&r);
        match states.first() {
            Some(AgentState::Working(Some(WorkingActivity::AskingUser(qs)))) => {
                assert_eq!(qs.len(), 1);
                assert_eq!(qs[0].title, "Frontend");
                // 2 listed options + 1 free-text slot because custom=true.
                assert_eq!(qs[0].options.len(), 3);
                assert!(qs[0].options[2].is_free_text);
            }
            other => panic!("expected Working(AskingUser), got: {other:?}"),
        }
        let pending = r.iter().find_map(|a| match a {
            Action::PendingQuestion {
                request_id,
                questions,
            } => Some((request_id.clone(), questions.clone())),
            _ => None,
        });
        let (req_id, qs) = pending.expect("PendingQuestion action");
        assert_eq!(req_id, "q-1");
        assert_eq!(qs.len(), 1);
    }

    #[test]
    fn question_replied_clears_pending_state() {
        let mut a = agg();
        // First, mark Working so the post-clear state revert has
        // something to fall back to.
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        a.handle_event(
            OpencodeEvent::QuestionAsked {
                session_id: "s1".into(),
                request_id: "q-1".into(),
                questions: vec![QuestionInfo {
                    question: "q".into(),
                    header: "h".into(),
                    options: vec!["a".into()],
                    multiple: false,
                    custom: false,
                }],
            },
            t0(),
        );
        let r = a.handle_event(
            OpencodeEvent::QuestionReplied {
                session_id: "s1".into(),
                request_id: "q-1".into(),
            },
            t0(),
        );
        let cleared = r.iter().any(
            |a| matches!(a, Action::PendingQuestionClear { request_id } if request_id == "q-1"),
        );
        assert!(cleared, "expected PendingQuestionClear action, got: {r:?}");
    }

    /// Reproduces the H1 case: `QuestionAsked` arrives without a prior
    /// `session.status busy` (resume / reconnect gap). After the
    /// reply, the wire must transition off `Working(AskingUser)` instead of
    /// sticking on it until the next idle event.
    #[test]
    fn question_without_prior_busy_unsticks_on_reply() {
        let mut a = agg();
        // No SessionStatus::Busy seed.
        let asked = a.handle_event(
            OpencodeEvent::QuestionAsked {
                session_id: "s1".into(),
                request_id: "q-1".into(),
                questions: vec![QuestionInfo {
                    question: "q".into(),
                    header: "h".into(),
                    options: vec!["a".into()],
                    multiple: false,
                    custom: false,
                }],
            },
            t0(),
        );
        // Sanity: AskingUser is emitted regardless of prior busy.
        let asked_states = signal_states(&asked);
        assert!(
            matches!(
                asked_states.last(),
                Some(AgentState::Working(Some(WorkingActivity::AskingUser(_))))
            ),
            "expected Working(AskingUser) on QuestionAsked, got: {asked_states:?}",
        );

        let replied = a.handle_event(
            OpencodeEvent::QuestionReplied {
                session_id: "s1".into(),
                request_id: "q-1".into(),
            },
            t0(),
        );
        let replied_states = signal_states(&replied);
        // Post-reply state must not still be AskingUser. With no
        // running_activities the aggregator surfaces `Working(None)`; either
        // way it is *off* AskingUser.
        let last = replied_states
            .last()
            .expect("expected a state change after QuestionReplied");
        assert!(
            !matches!(
                last,
                AgentState::Working(Some(WorkingActivity::AskingUser(_)))
            ),
            "AskingUser stuck after reply: {last:?}"
        );
    }

    #[test]
    fn idle_after_a_wire_working_reaches_the_wire_without_busy() {
        let mut a = agg();
        let idle = || OpencodeEvent::SessionStatus {
            session_id: "s1".into(),
            status: SessionStatusKind::Idle,
        };
        assert_eq!(
            signal_states(&a.handle_event(idle(), t0())),
            vec![AgentState::Idle]
        );
        // Without the note, a bare idle repeats the seeded state and is dropped.
        assert!(signal_states(&a.handle_event(idle(), t0())).is_empty());

        a.note_wire_state(AgentState::Working(None));
        assert!(!a.is_idle());
        assert_eq!(
            signal_states(&a.handle_event(idle(), t0())),
            vec![AgentState::Idle]
        );
        assert!(a.is_idle());
    }

    #[test]
    fn is_idle_tracks_last_state() {
        let mut a = agg();
        assert!(!a.is_idle());
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Idle,
            },
            t0(),
        );
        assert!(a.is_idle());
        a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        assert!(!a.is_idle());
    }

    #[test]
    fn permission_asked_with_empty_request_id_is_dropped() {
        let mut a = agg();
        let r = a.handle_event(
            OpencodeEvent::PermissionAsked {
                session_id: "s1".into(),
                request_id: "".into(),
                permission: "doom_loop".into(),
            },
            t0(),
        );
        assert!(r.is_empty());
    }

    // ----- helpers -----

    fn tool_part(part_id: &str, tool: &str, state: ToolState) -> OpencodeEvent {
        OpencodeEvent::MessagePartUpdated {
            session_id: "s1".into(),
            message_id: "m1".into(),
            part_id: part_id.into(),
            part: PartUpdate::Tool {
                tool: tool.into(),
                state,
            },
        }
    }

    fn usage_of(actions: &[Action]) -> Option<TokenUsage> {
        actions.iter().find_map(|a| match a {
            Action::Signal(Signal::TokenUsage { usage, .. }) => Some(usage.clone()),
            _ => None,
        })
    }

    /// An in-flight assistant `message.updated` carrying this turn's tokens.
    fn msg_with_tokens(session: &str, message: &str, tokens: OpenCodeTokens) -> OpencodeEvent {
        OpencodeEvent::MessageUpdated {
            compaction_failed: false,
            compaction_error: None,
            session_id: session.into(),
            message_id: message.into(),
            role: "assistant".into(),
            finish: None,
            tokens: Some(tokens),
            compaction: false,
            compaction_completed: false,
        }
    }

    fn tokens(input: u64, output: u64) -> OpenCodeTokens {
        OpenCodeTokens {
            input,
            output,
            reasoning: 0,
            cache_read: 0,
            cache_write: 0,
            total: None,
        }
    }

    #[test]
    fn aborted_turn_is_not_an_error() {
        // `POST /abort` (user interrupt, or graceful stop) comes back as a
        // `session.error` named MessageAbortedError. Reporting it as Errored
        // left a stopped coordinator in `errored`, which the control plane
        // reads as a crash on the following AgentExited and cascades the whole
        // task to `failed`.
        let mut a = agg();
        let _ = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        let r = a.handle_event(
            OpencodeEvent::SessionError {
                context: Default::default(),
                session_id: "s1".into(),
                message: String::new(),
                http_status: None,
                name: Some(ABORTED_ERROR.into()),
            },
            t0(),
        );
        assert!(r.is_empty(), "abort must emit nothing, got {r:#?}");

        // The name is the reliable discriminator, but older/plain-string
        // payloads only carry it in the message.
        let r = a.handle_event(
            OpencodeEvent::SessionError {
                context: Default::default(),
                session_id: "s1".into(),
                message: "MessageAbortedError".into(),
                http_status: None,
                name: None,
            },
            t0(),
        );
        assert!(r.is_empty(), "abort-by-message must emit nothing: {r:#?}");

        // A real failure still errors.
        let r = a.handle_event(
            OpencodeEvent::SessionError {
                context: Default::default(),
                session_id: "s1".into(),
                message: "overloaded".into(),
                http_status: Some(529),
                name: Some("ProviderError".into()),
            },
            t0(),
        );
        assert!(matches!(
            signal_states(&r).first(),
            Some(AgentState::Errored(AgentError {
                kind: AgentErrorKind::Overloaded,
                ..
            }))
        ));
    }

    // ----- history compaction -----

    fn compaction_msg(message_id: &str, finish: Option<&str>) -> OpencodeEvent {
        OpencodeEvent::MessageUpdated {
            compaction_failed: false,
            compaction_error: None,
            session_id: "s1".into(),
            message_id: message_id.into(),
            role: "assistant".into(),
            finish: finish.map(String::from),
            tokens: None,
            compaction: true,
            compaction_completed: finish.is_some(),
        }
    }

    #[test]
    fn compaction_message_reports_compacting_and_hides_its_text() {
        let mut a = agg();
        let mut all = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        all.extend(a.handle_event(compaction_msg("cmp-1", None), t0()));
        assert_eq!(
            signal_states(&all).last(),
            Some(&AgentState::Working(Some(WorkingActivity::Compacting))),
            "compaction start must surface as Working(Compacting): {all:#?}"
        );

        // The summary text is written for the model, not the transcript.
        let deltas = a.handle_event(
            OpencodeEvent::MessagePartDelta {
                session_id: "s1".into(),
                message_id: "cmp-1".into(),
                part_id: "p1".into(),
                field: "text".into(),
                delta: "conversation so far: …".into(),
            },
            t0(),
        );
        assert!(deltas.is_empty(), "compaction deltas leaked: {deltas:#?}");

        let done = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert!(
            !done
                .iter()
                .any(|x| matches!(x, Action::Signal(Signal::AgentMessage { .. }))),
            "compaction summary must not become an AgentMessage: {done:#?}"
        );
        assert_eq!(
            signal_states(&done).last(),
            Some(&AgentState::Working(None)),
            "compaction end returns to the underlying activity: {done:#?}"
        );
    }

    fn failed_compaction_msg(message_id: &str, error: OpencodeNamedError) -> OpencodeEvent {
        OpencodeEvent::MessageUpdated {
            compaction_failed: true,
            compaction_error: Some(error),
            session_id: "s1".into(),
            message_id: message_id.into(),
            role: "assistant".into(),
            finish: Some("error".into()),
            tokens: None,
            compaction: true,
            compaction_completed: false,
        }
    }

    fn named_error(name: &str, message: &str, http_status: Option<u16>) -> OpencodeNamedError {
        OpencodeNamedError {
            message: message.into(),
            http_status,
            name: Some(name.into()),
            context: Default::default(),
        }
    }

    fn compacting_agg() -> EventAggregator {
        let mut a = agg();
        let _ = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        let _ = a.handle_event(compaction_msg("cmp-1", None), t0());
        a
    }

    /// A failed compaction reports its own `info.error`, classified like any
    /// session error, instead of a bare `Unknown`.
    #[test]
    fn a_failed_compaction_reports_its_own_error_kind() {
        let mut a = compacting_agg();
        let r = a.handle_event(
            failed_compaction_msg("cmp-1", named_error("APIError", "Overloaded", Some(529))),
            t0(),
        );
        assert!(
            signal_states(&r).iter().any(|state| matches!(
                state,
                AgentState::Errored(AgentError {
                    kind: AgentErrorKind::Overloaded,
                    ..
                })
            )),
            "{r:#?}"
        );

        // An error naming nothing still reports the compaction failure.
        let mut a = compacting_agg();
        let r = a.handle_event(
            failed_compaction_msg(
                "cmp-1",
                OpencodeNamedError {
                    message: String::new(),
                    http_status: None,
                    name: None,
                    context: Default::default(),
                },
            ),
            t0(),
        );
        assert!(
            signal_states(&r).iter().any(|state| matches!(
                state,
                AgentState::Errored(AgentError {
                    kind: AgentErrorKind::Unknown,
                    message: Some(message),
                    ..
                }) if message == "opencode compaction failed"
            )),
            "{r:#?}"
        );
    }

    /// Interrupting a compaction is our own `POST /abort`. The compaction's
    /// message records the abort and opencode also sends `session.error`;
    /// neither order publishes an error.
    #[test]
    fn an_aborted_compaction_is_not_an_error_in_either_order() {
        let abort_session_error = || OpencodeEvent::SessionError {
            context: Default::default(),
            session_id: "s1".into(),
            message: "The operation was aborted.".into(),
            http_status: None,
            name: Some(ABORTED_ERROR.into()),
        };
        let aborted = || failed_compaction_msg("cmp-1", named_error(ABORTED_ERROR, "", None));

        let mut a = compacting_agg();
        let mut r = a.handle_event(aborted(), t0());
        r.extend(a.handle_event(abort_session_error(), t0()));
        assert!(
            !signal_states(&r)
                .iter()
                .any(|state| matches!(state, AgentState::Errored(_))),
            "message then session.error: {r:#?}"
        );
        assert_eq!(
            signal_states(&r).last(),
            Some(&AgentState::Working(None)),
            "the abort ends the compaction: {r:#?}"
        );

        let mut a = compacting_agg();
        let mut r = a.handle_event(abort_session_error(), t0());
        r.extend(a.handle_event(aborted(), t0()));
        assert!(
            !signal_states(&r)
                .iter()
                .any(|state| matches!(state, AgentState::Errored(_))),
            "session.error then message: {r:#?}"
        );
        assert_eq!(
            signal_states(&r).last(),
            Some(&AgentState::Working(None)),
            "the abort ends the compaction: {r:#?}"
        );
    }

    fn context_signals(actions: &[Action]) -> Vec<(u64, u64, Option<u32>)> {
        actions
            .iter()
            .filter_map(|a| match a {
                Action::Signal(Signal::ContextLength {
                    tokens_used,
                    tokens_max,
                    compactions,
                    ..
                }) => Some((*tokens_used, *tokens_max, *compactions)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn completed_compactions_are_counted_once_per_message() {
        let mut a = agg_with_ctx_len(200_000);
        let _ = a.handle_event(msg_with_tokens("s1", "m0", tokens(40_000, 0)), t0());
        let first = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert_eq!(context_signals(&first), vec![(40_000, 200_000, Some(1))]);

        // Redelivery of the same terminal update: the set already holds it.
        let again = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert!(
            context_signals(&again).is_empty(),
            "a redelivered compaction must not move the count: {again:#?}"
        );

        let second = a.handle_event(compaction_msg("cmp-2", Some("stop")), t0());
        assert_eq!(context_signals(&second), vec![(40_000, 200_000, Some(2))]);
    }

    /// Until a message's tokens arrive the aggregator has no occupancy of its
    /// own. Reporting the model's window alongside a zero would post
    /// `0 / <window>` as a measured reading and blank whatever the previous run
    /// left in the sidebar.
    #[test]
    fn a_count_before_any_observed_occupancy_reports_no_window() {
        let mut a = agg_with_ctx_len(200_000);
        let first = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert_eq!(context_signals(&first), vec![(0, 0, Some(1))]);

        let tokens = a.handle_event(msg_with_tokens("s1", "m1", tokens(40_000, 0)), t0());
        assert_eq!(context_signals(&tokens), vec![(40_000, 200_000, Some(1))]);
    }

    #[test]
    fn an_in_flight_compaction_does_not_count_yet() {
        let mut a = agg_with_ctx_len(200_000);
        let started = a.handle_event(compaction_msg("cmp-1", None), t0());
        assert!(
            context_signals(&started).is_empty(),
            "a compaction still streaming its summary has not completed: {started:#?}"
        );
        assert_eq!(
            signal_states(&started).last(),
            Some(&AgentState::Working(Some(WorkingActivity::Compacting))),
            "the activity still lights up for it: {started:#?}"
        );
    }

    /// The live stream never replays the messages the seed recovered, so a
    /// compaction persisted just before a crash reaches the wire here or not at
    /// all. The zero window says "occupancy unknown": a fresh aggregator knows
    /// none, and reporting the model's window with a zero occupancy would blank
    /// the last real context reading.
    #[test]
    fn seeding_emits_the_recovered_count_with_no_later_message() {
        let mut a = agg_with_ctx_len(200_000);
        let seeded = a.seed_completed_compactions(["cmp-1".to_string(), "cmp-2".to_string()]);
        assert_eq!(context_signals(&seeded), vec![(0, 0, Some(2))]);

        // Nothing to report is silence, not a zero frame.
        let mut empty = agg_with_ctx_len(200_000);
        assert!(empty.seed_completed_compactions([]).is_empty());
    }

    /// A compaction seeded from `list_messages` on resume and then replayed as
    /// a live event is one compaction, not two.
    #[test]
    fn a_seeded_compaction_replayed_live_stays_one() {
        let mut a = agg_with_ctx_len(200_000);
        let seeded = a.seed_completed_compactions(["cmp-1".to_string()]);
        assert_eq!(context_signals(&seeded), vec![(0, 0, Some(1))]);

        let replay = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert!(
            context_signals(&replay).is_empty(),
            "the replay is the compaction already reported, not a second one: {replay:#?}"
        );

        // A genuinely new one still moves the count, and still reports no
        // window: this aggregator has yet to observe a single message's tokens.
        let second = a.handle_event(compaction_msg("cmp-2", Some("stop")), t0());
        assert_eq!(context_signals(&second), vec![(0, 0, Some(2))]);

        // The first observed occupancy is where the window shows up.
        let tokens = a.handle_event(msg_with_tokens("s1", "m1", tokens(90_000, 5)), t0());
        assert_eq!(context_signals(&tokens), vec![(90_005, 200_000, Some(2))]);
    }

    /// A model the engine could not size emits no context reading at all
    /// today. The count still has to get out.
    #[test]
    fn an_unknown_window_still_ships_the_count() {
        let mut a = agg();
        let quiet = a.handle_event(msg_with_tokens("s1", "m1", tokens(10, 5)), t0());
        assert!(
            context_signals(&quiet).is_empty(),
            "no window and no compaction is nothing to report: {quiet:#?}"
        );
        let compacted = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert_eq!(
            context_signals(&compacted),
            vec![(15, 0, Some(1))],
            "a zero max is the control plane's \"window unknown\", and it keeps the count"
        );
    }

    /// A subagent compacting its own history is not the main session's
    /// compaction.
    #[test]
    fn a_child_sessions_compaction_is_not_counted() {
        let mut a = agg_with_ctx_len(200_000);
        let child = a.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "c1".into(),
                message_id: "cmp-1".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: None,
                compaction: true,
                compaction_completed: true,
            },
            t0(),
        );
        assert!(
            context_signals(&child).is_empty(),
            "a child's compaction must not move the parent's count: {child:#?}"
        );
    }

    #[test]
    fn compaction_restores_previous_tool_activity() {
        let mut a = agg();
        let _ = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        let _ = a.handle_event(tool_part("p1", "bash", ToolState::Running), t0());
        let _ = a.handle_event(compaction_msg("cmp-1", None), t0());
        let done = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert_eq!(
            signal_states(&done).last(),
            Some(&AgentState::Working(Some(WorkingActivity::ToolCall(
                "bash".into()
            )))),
            "the still-running tool must resurface after compaction: {done:#?}"
        );
    }

    #[test]
    fn manual_compaction_from_idle_returns_to_idle() {
        // A `/compact` outside a turn gets no closing `session.status idle`,
        // so the aggregator owes the wire the transition itself.
        let mut a = agg();
        let _ = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Idle,
            },
            t0(),
        );
        let start = a.handle_event(compaction_msg("cmp-1", None), t0());
        assert_eq!(
            signal_states(&start).last(),
            Some(&AgentState::Working(Some(WorkingActivity::Compacting)))
        );
        let done = a.handle_event(compaction_msg("cmp-1", Some("stop")), t0());
        assert_eq!(signal_states(&done).last(), Some(&AgentState::Idle));
        assert!(a.is_idle());
    }

    #[test]
    fn session_compacted_event_clears_a_dangling_compaction() {
        let mut a = agg();
        let _ = a.handle_event(
            OpencodeEvent::SessionStatus {
                session_id: "s1".into(),
                status: SessionStatusKind::Busy,
            },
            t0(),
        );
        let _ = a.handle_event(compaction_msg("cmp-1", None), t0());
        let done = a.handle_event(
            OpencodeEvent::SessionCompacted {
                session_id: "s1".into(),
            },
            t0(),
        );
        assert_eq!(
            signal_states(&done).last(),
            Some(&AgentState::Working(None)),
            "session.compacted must clear the Compacting activity: {done:#?}"
        );
    }

    #[test]
    fn an_uncredentialed_provider_reports_auth_failure_not_unknown() {
        // The exact event a live opencode 1.18.30 emits for a provider with
        // no credential, captured from a real server.
        let mut a = agg_unauthenticated("zai-coding-plan");
        let out = a.handle_event(
            session_error(
                "Model not found: zai-coding-plan/glm-4.7. Did you mean: glm-4.7?",
                "UnknownError",
            ),
            t0(),
        );
        let error = errored(&out).expect("an Errored state");
        assert_eq!(error.kind, AgentErrorKind::AuthFailure);
        assert!(
            error.message.unwrap().contains("zai-coding-plan"),
            "the message has to name the provider the user must authenticate"
        );
        // The provider's own discriminant survives, so an operator can still
        // grep for what opencode actually said.
        assert_eq!(error.provider_code.as_deref(), Some("UnknownError"));
    }

    /// The uncredentialed provider fails the turn, then reports idle: the
    /// auth failure stays latched (the protocol holds queued input on it), and
    /// only provider activity releases it.
    #[test]
    fn an_auth_failure_stays_latched_across_idle_until_busy() {
        let mut a = agg_unauthenticated("zai-coding-plan");
        a.note_wire_state(AgentState::Working(None));
        assert!(!a.holds_auth_failure());
        a.handle_event(
            session_error(
                "Model not found: zai-coding-plan/glm-4.7. Did you mean: glm-4.7?",
                "UnknownError",
            ),
            t0(),
        );
        assert!(a.holds_auth_failure());
        let idle = a.handle_event(provider_status(SessionStatusKind::Idle), t0());
        assert!(signal_states(&idle).is_empty(), "{idle:#?}");
        assert!(a.holds_auth_failure());
        assert!(a.provider_is_idle());
        a.handle_event(provider_status(SessionStatusKind::Busy), t0());
        assert!(!a.holds_auth_failure());
    }

    #[test]
    fn a_bad_model_id_stays_unknown_even_on_an_uncredentialed_provider() {
        // The precheck only sets the provider when the model id is in its
        // catalog, so this event cannot be a missing credential.
        let mut a = agg();
        let out = a.handle_event(
            session_error(
                "Model not found: anthropic/not-a-real-model. Did you mean: claude?",
                "UnknownError",
            ),
            t0(),
        );
        assert_eq!(errored(&out).unwrap().kind, AgentErrorKind::Unknown);
    }

    #[test]
    fn an_unrelated_error_on_an_uncredentialed_provider_keeps_its_own_kind() {
        let mut a = agg_unauthenticated("zai-coding-plan");
        let out = a.handle_event(
            session_error("zai-coding-plan is having a bad day", "UnknownError"),
            t0(),
        );
        assert_eq!(
            errored(&out).unwrap().kind,
            AgentErrorKind::Unknown,
            "only a model-not-found naming the provider may be reclassified"
        );

        let mut a = agg_unauthenticated("zai-coding-plan");
        let out = a.handle_event(
            OpencodeEvent::SessionError {
                context: Default::default(),
                session_id: "s1".into(),
                message: "Authentication Failed".into(),
                http_status: Some(401),
                name: Some("APIError".into()),
            },
            t0(),
        );
        assert_eq!(
            errored(&out).unwrap().kind,
            AgentErrorKind::AuthFailure,
            "a wrong key already classified correctly and must be untouched"
        );
    }

    #[test]
    fn a_model_not_found_for_another_provider_is_not_reclassified() {
        let mut a = agg_unauthenticated("zai-coding-plan");
        let out = a.handle_event(
            session_error("Model not found: openrouter/whatever", "UnknownError"),
            t0(),
        );
        assert_eq!(errored(&out).unwrap().kind, AgentErrorKind::Unknown);
    }

    #[test]
    fn the_message_matcher_needs_the_provider_and_its_separator() {
        assert!(is_model_not_found_for(
            "Model not found: zai-coding-plan/glm-4.7.",
            "zai-coding-plan"
        ));
        // The provider quoted without a model is not a model-not-found for it.
        assert!(!is_model_not_found_for(
            "Model not found: something else (zai-coding-plan was fine)",
            "zai-coding-plan"
        ));
        assert!(!is_model_not_found_for(
            "429 rate limited",
            "zai-coding-plan"
        ));
    }
    fn provider_status(status: SessionStatusKind) -> OpencodeEvent {
        OpencodeEvent::SessionStatus {
            session_id: "s1".into(),
            status,
        }
    }

    #[test]
    fn all_provider_errors_remain_latched_across_idle() {
        for (name, message, status, kind) in [
            (
                "APIError",
                "overloaded",
                Some(529),
                AgentErrorKind::Overloaded,
            ),
            (
                "APIError",
                "rate limit",
                Some(429),
                AgentErrorKind::RateLimited,
            ),
            (
                "APIError",
                "usage limit exceeded",
                Some(429),
                AgentErrorKind::QuotaExceeded(None),
            ),
            (
                "ProviderAuthError",
                "bad key",
                Some(401),
                AgentErrorKind::AuthFailure,
            ),
            ("APIError", "network", Some(500), AgentErrorKind::Network),
            (
                "ContextOverflowError",
                "too large",
                Some(413),
                AgentErrorKind::ContextExhausted,
            ),
            (
                "APIError",
                "credits",
                Some(402),
                AgentErrorKind::InsufficientCredits,
            ),
            (
                "APIError",
                "biological risk",
                None,
                AgentErrorKind::PolicyRefusal,
            ),
            ("UnknownError", "weird", None, AgentErrorKind::Unknown),
        ] {
            let mut a = agg();
            a.handle_event(provider_status(SessionStatusKind::Busy), t0());
            let out = a.handle_event(
                OpencodeEvent::SessionError {
                    session_id: "s1".into(),
                    message: message.into(),
                    http_status: status,
                    name: Some(name.into()),
                    context: Default::default(),
                },
                t0(),
            );
            assert_eq!(errored(&out).unwrap().kind, kind);
            for _ in 0..2 {
                assert!(signal_states(
                    &a.handle_event(provider_status(SessionStatusKind::Idle), t0())
                )
                .is_empty());
            }
            assert!(
                a.provider_is_idle(),
                "errored provider can accept a new user input"
            );
            assert!(!a.is_idle());
            let mut late = Vec::new();
            a.emit_state(
                &mut late,
                AgentState::Working(Some(WorkingActivity::Compacting)),
            );
            assert!(late.is_empty());
            assert_eq!(
                a.last_state,
                Some(AgentState::Errored(a.latched_error.clone().unwrap()))
            );
        }
    }

    #[test]
    fn busy_retry_and_accepted_input_clear_the_error_latch() {
        for recovery in 0..3 {
            let mut a = agg();
            a.handle_event(session_error("bad key", "ProviderAuthError"), t0());
            a.handle_event(provider_status(SessionStatusKind::Idle), t0());
            match recovery {
                0 => {
                    a.handle_event(provider_status(SessionStatusKind::Busy), t0());
                }
                1 => {
                    a.handle_event(
                        provider_status(SessionStatusKind::Retry {
                            reason: None,
                            http_status: None,
                            attempt: 1,
                            context: RetryContext::default(),
                        }),
                        t0(),
                    );
                }
                _ => a.note_wire_state(AgentState::Working(None)),
            }
            let out = a.handle_event(provider_status(SessionStatusKind::Idle), t0());
            assert_eq!(signal_states(&out), vec![AgentState::Idle]);
            assert!(a.is_idle());
        }
    }

    #[test]
    fn repeated_relative_quota_error_keeps_the_first_deadline() {
        let mut a = agg();
        let mut context = super::super::opencode_reset::OpenCodeErrorContext::default();
        context
            .response_headers
            .insert("retry-after".into(), "120".into());
        let event = |context| OpencodeEvent::SessionError {
            session_id: "s1".into(),
            message: "usage limit exceeded".into(),
            http_status: Some(429),
            name: Some("APIError".into()),
            context,
        };
        let first = errored(&a.handle_event(event(context.clone()), t0())).unwrap();
        context.received_at += chrono::Duration::minutes(1);
        assert!(a.handle_event(event(context), t0()).is_empty());
        assert_eq!(a.latched_error, Some(first));
    }
}
