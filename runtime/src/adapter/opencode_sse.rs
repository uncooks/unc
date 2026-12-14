//! SSE consumer for opencode's `/global/event` stream.
//!
//! M4 surface:
//! - Full §5 event vocabulary (tool/subtask part updates, session.updated
//!   running tokens, permission.asked, server.heartbeat).
//! - Durable events arrive wrapped in `sync` frames as well; they parse to
//!   the same events as the plain frames.
//! - `consume_one_stream` — single-connection consumer with a heartbeat
//!   watchdog. Returns `Err(SseError::SseInactivityTimeout)` when no frame arrives
//!   inside the configured gap; reconnect logic lives in
//!   `opencode_protocol.rs`.

pub const SSE_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
pub const SSE_HEADER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use reqwest::Client;
use serde_json::Value;
use tokio::time::Instant;

#[derive(Debug, Clone, PartialEq)]
pub enum SessionStatusKind {
    Idle,
    Busy,
    /// Provider-managed retry; evidence distinguishes transient backoff from
    /// quota exhaustion and user-action waits. `next` is absolute Unix ms.
    Retry {
        reason: Option<String>,
        http_status: Option<u16>,
        attempt: u32,
        context: RetryContext,
    },
    Other(String),
}

/// Evidence captured at ingestion so retry classification does not depend on
/// how long an event waits before the aggregator consumes it.
#[derive(Debug, Clone, PartialEq)]
pub struct RetryContext {
    pub received_at: DateTime<Utc>,
    pub next: Option<DateTime<Utc>>,
    pub message: Option<String>,
    pub action_message: Option<String>,
    pub action_label: Option<String>,
    pub action_link: Option<String>,
}

impl Default for RetryContext {
    fn default() -> Self {
        Self {
            received_at: Utc::now(),
            next: None,
            message: None,
            action_message: None,
            action_label: None,
            action_link: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ToolState {
    Pending,
    Running,
    Completed,
    Error(Option<String>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum SubtaskState {
    Pending,
    Running,
    Completed,
    Error(Option<String>),
}

#[derive(Debug, Clone)]
pub enum PartUpdate {
    Tool {
        tool: String,
        state: ToolState,
    },
    /// Subagent invocation. opencode 1.14.46 surfaces these as
    /// `type=tool, tool=task` parts with subagent metadata embedded in
    /// `state.input` (agent_type, prompt, description), `state.metadata`
    /// (child session id), and the final response in `state.output` once
    /// the part transitions to `completed`. The parser collapses these
    /// into this variant so the aggregator doesn't need to know about the
    /// task-tool naming.
    Subtask {
        agent_type: String,
        child_session_id: String,
        prompt: Option<String>,
        description: Option<String>,
        /// Subagent's final response text. Set when state == Completed;
        /// `None` for Pending/Running.
        output: Option<String>,
        state: SubtaskState,
        /// `state.time.start` (epoch ms): set when the task call starts
        /// running, before the child session receives its prompt.
        started_at: Option<i64>,
    },
    /// A `type: "text"` part with its full text so far. opencode publishes one
    /// at `text-start` (empty) and one at `text-end` (the final text), and only
    /// these identify a `message.part.delta` as reply text: reasoning deltas
    /// carry the same `field: "text"`.
    Text {
        text: String,
    },
    /// A `type: "reasoning"` part — the model's thinking, never shown.
    Reasoning,
    /// step-* / patch / etc. — aggregator drops these.
    Ignored,
}

/// Parsed `question.asked` question entry (one item in
/// `QuestionRequest.questions`). Field order matters for `/question/<id>/reply`:
/// the reply body is `{ answers: Answer[] }` where the i-th `Answer` (a
/// `string[]` of selected labels) is the user's answer to the i-th question.
#[derive(Debug, Clone, PartialEq)]
pub struct QuestionInfo {
    /// The complete question text.
    pub question: String,
    /// Short label / category (≤30 chars per opencode docs).
    pub header: String,
    /// Pre-defined choice labels — display text only; `description` is
    /// dropped from the wire surface (we don't have a slot for it).
    pub options: Vec<String>,
    /// Multi-select allowed. Currently surfaced for fidelity; the wire
    /// `QuestionAnswer` shape is single-select so the runtime treats this
    /// as advisory.
    pub multiple: bool,
    /// User may type a custom (non-listed) answer. Maps to a synthetic
    /// `is_free_text: true` option in the wire `UserQuestion`.
    pub custom: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct OpenCodeTokens {
    pub input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// `tokens.total` — present on `message.updated` in opencode 1.18, where
    /// it is the turn's full context occupancy (input + cache + output +
    /// reasoning). Absent on `session.updated` and on older builds.
    pub total: Option<u64>,
}

/// `error.name` opencode reports when a turn was aborted — i.e. `POST
/// /session/<id>/abort`, which is exactly what the runtime issues on
/// `Interrupt` and on graceful stop. It is the expected outcome of a user
/// interrupt, NOT a failure, and must never reach the control plane as
/// `Errored`: a coordinator left in `errored` makes a deliberate stop look
/// like a crash and cascades the whole task to `failed`.
/// (`packages/schema/src/v1/session.ts:43` at opencode `v1.19.0`:
/// `namedError("MessageAbortedError", …)`.)
pub const ABORTED_ERROR: &str = "MessageAbortedError";

/// One opencode `NamedError`, read the same way wherever it appears: on a
/// `session.error` and on a failed assistant message's `info.error`.
#[derive(Debug, Clone)]
pub struct OpencodeNamedError {
    pub message: String,
    pub http_status: Option<u16>,
    /// The error object's `name`; see [`ABORTED_ERROR`].
    pub name: Option<String>,
    pub context: super::opencode_reset::OpenCodeErrorContext,
}

impl OpencodeNamedError {
    /// An interrupt we asked for, not a failure.
    pub fn is_abort(&self) -> bool {
        self.name.as_deref() == Some(ABORTED_ERROR) || self.message.contains(ABORTED_ERROR)
    }
}

#[derive(Debug, Clone)]
#[allow(dead_code)] // some payload fields are wire-shape only and not yet
                    // consumed by the aggregator (e.g. MessagePartUpdated.message_id,
                    // Other(name) for logging).
pub enum OpencodeEvent {
    SessionStatus {
        session_id: String,
        status: SessionStatusKind,
    },
    SessionError {
        session_id: String,
        message: String,
        http_status: Option<u16>,
        /// The error object's `name` (`error.name` in opencode's
        /// `NamedError` shape). Carried separately from `message` because it
        /// is the only reliable discriminator for
        /// [`ABORTED_ERROR`] — an interrupt we asked for, not a failure.
        name: Option<String>,
        context: super::opencode_reset::OpenCodeErrorContext,
    },
    /// Running token totals (and possibly other in-flight session metadata).
    SessionUpdated {
        session_id: String,
        tokens: Option<OpenCodeTokens>,
    },
    /// `message.updated` (in-flight or finalised). `info` carries no `parts`.
    /// An in-flight assistant announcement marks the message whose `text`
    /// parts (`PartUpdate::Text`, extended by `MessagePartDelta`) form the
    /// reply; the update that sets `finish` emits that text.
    MessageUpdated {
        session_id: String,
        message_id: String,
        role: String,
        finish: Option<String>,
        tokens: Option<OpenCodeTokens>,
        /// This assistant message IS the history compaction opencode runs when
        /// the context window fills up (`mode: "compaction"` / `summary: true`
        /// on the v1 assistant message — `packages/schema/src/v1/session.ts`).
        /// Its text is a summary of the conversation written for the model, not
        /// a reply to the user, so the aggregator reports it as
        /// `Working(Compacting)` instead of streaming it into the transcript.
        compaction: bool,
        /// This message is a COMPLETED compaction, by the same rule upstream's
        /// `completedCompactions` uses. Narrower than `compaction` above on
        /// purpose: that one is loose so the activity lights up while the
        /// summary is still streaming, and counting on it would admit messages
        /// the resume seed rejects. See [`is_completed_compaction`].
        compaction_completed: bool,
        compaction_failed: bool,
        /// The failed compaction's own `info.error`, when it carried one.
        compaction_error: Option<OpencodeNamedError>,
    },
    /// `message.part.delta` — streamed text/reasoning chunks for an in-flight
    /// assistant message. `field` is `"text"` for both kinds; only the part
    /// type announced by `message.part.updated` for `part_id` tells them apart.
    MessagePartDelta {
        session_id: String,
        message_id: String,
        part_id: String,
        field: String,
        delta: String,
    },
    /// Lifecycle updates for parts (`tool`, `subtask`, `text`, `reasoning`).
    MessagePartUpdated {
        session_id: String,
        message_id: String,
        part_id: String,
        part: PartUpdate,
    },
    /// Per-request auth gate — supervisor auto-replies via `permission_reply`.
    PermissionAsked {
        session_id: String,
        request_id: String,
        permission: String,
    },
    /// Interactive question from opencode's `Question.ask` tool (a model
    /// equivalent of Claude's AskUserQuestion dialog). The runtime
    /// surfaces this to the control plane as `Working(AskingUser(..))`;
    /// the control plane sends back `Command::ProvideAnswers` which the
    /// protocol routes to `POST /question/<id>/reply`.
    /// Source: `packages/opencode/src/question/index.ts:51-58`.
    QuestionAsked {
        session_id: String,
        request_id: String,
        questions: Vec<QuestionInfo>,
    },
    /// Question fulfilled — opencode received an answer (e.g. our own
    /// `/question/.../reply` POST). The pending AskingUser state should
    /// clear.
    QuestionReplied {
        session_id: String,
        request_id: String,
    },
    /// Question rejected — opencode received a dismissal. Same effect as
    /// Replied for our purposes (clear pending state).
    QuestionRejected {
        session_id: String,
        request_id: String,
    },
    /// `session.compacted` — history compaction finished for this session.
    /// Terminal counterpart to the `compaction` flag on `MessageUpdated`; the
    /// aggregator uses it to clear the `Compacting` activity even if the
    /// compaction message's own terminal update never lands.
    SessionCompacted { session_id: String },
    /// Server-side keepalive (~every 10s in opencode 1.14.46).
    ServerHeartbeat,
    /// Never on the wire: the reconnect loop sends it right before the first
    /// frame that proves a reconnected stream's listener. What opencode
    /// published while no listener was installed is missing from the stream.
    StreamResumed,
    /// Anything else — surfaced as a name-only event so the supervisor can
    /// log/ignore without re-parsing the raw frame.
    Other(String),
}

#[derive(Debug)]
pub enum SseExit {
    /// Upstream closed the stream cleanly.
    Closed,
    /// The callback returned `false`.
    Cancelled,
}

#[derive(Debug)]
pub enum SseError {
    SseInactivityTimeout,
    Http(String),
    Network(String),
}

impl std::fmt::Display for SseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SseError::SseInactivityTimeout => f.write_str("SSE inactivity timeout"),
            SseError::Http(s) => write!(f, "http: {s}"),
            SseError::Network(s) => write!(f, "network: {s}"),
        }
    }
}

/// Open `<base_url>/global/event` once and pump frames through `on_event`
/// until the stream ends, the callback returns `false`, or no frame arrives
/// within `heartbeat_gap`. The caller (the reconnect loop in
/// `opencode_protocol.rs`) is responsible for re-issuing this call on its
/// `Err(SseInactivityTimeout)` / `Err(Network)` / `Ok(SseExit::Closed)`
/// returns.
pub async fn consume_one_stream<F>(
    client: &Client,
    base_url: &str,
    heartbeat_gap: Duration,
    mut on_event: F,
) -> Result<SseExit, SseError>
where
    F: FnMut(OpencodeEvent) -> bool,
{
    let url = format!("{}/global/event", base_url.trim_end_matches('/'));
    let resp = tokio::time::timeout(SSE_HEADER_TIMEOUT, client.get(&url).send())
        .await
        .map_err(|_| SseError::Network("/global/event response headers timed out".into()))?
        .map_err(|e| SseError::Network(format!("sse connect: {e}")))?;
    if !resp.status().is_success() {
        return Err(SseError::Http(format!("sse HTTP {}", resp.status())));
    }
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut last_frame_at = Instant::now();
    loop {
        let deadline = last_frame_at + heartbeat_gap;
        tokio::select! {
            chunk = stream.next() => {
                match chunk {
                    None => return Ok(SseExit::Closed),
                    Some(Err(e)) => return Err(SseError::Network(format!("sse stream: {e}"))),
                    Some(Ok(bytes)) => {
                        last_frame_at = Instant::now();
                        buf.extend_from_slice(&bytes);
                        while let Some(boundary) = find_double_newline(&buf) {
                            let frame = buf.drain(..boundary + 2).collect::<Vec<u8>>();
                            let frame_str = String::from_utf8_lossy(&frame[..frame.len() - 2]).to_string();
                            if let Some(ev) = parse_frame(&frame_str) {
                                if !on_event(ev) {
                                    return Ok(SseExit::Cancelled);
                                }
                            }
                        }
                    }
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                return Err(SseError::SseInactivityTimeout);
            }
        }
    }
}

fn find_double_newline(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\n\n")
}

/// Parse a single SSE frame (one or more `data: ...` lines joined by `\n`).
/// Returns `None` for comment / unknown frames.
pub fn parse_frame(frame: &str) -> Option<OpencodeEvent> {
    let mut data = String::new();
    for line in frame.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim_start());
        }
    }
    if data.is_empty() {
        return None;
    }
    let v: Value = serde_json::from_str(&data).ok()?;
    // opencode wraps the payload in `{ directory?, project?, workspace?, payload: {...} }`
    // but some frames put the event at the top level. Handle both.
    let payload = v.get("payload").unwrap_or(&v);

    let ty_raw = payload.get("type")?.as_str()?;
    if ty_raw == "sync" {
        // A durable event: `{ type: "message.updated.1", seq, data }`.
        let event = payload.get("syncEvent")?;
        let ty = event.get("type")?.as_str()?;
        // Strip any trailing `.<digits>` so "message.updated.1" → "message.updated".
        let normalized = ty
            .rsplit_once('.')
            .filter(|(_, v)| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
            .map_or(ty, |(base, _)| base);
        let data = event.get("data").cloned().unwrap_or(Value::Null);
        return Some(map_event(normalized, &data));
    }
    let props = payload.get("properties").cloned().unwrap_or(Value::Null);
    Some(map_event(ty_raw, &props))
}

fn s_field(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string()
}

fn or_empty(primary: String, fallback: String) -> String {
    if primary.is_empty() {
        fallback
    } else {
        primary
    }
}

fn parse_tokens(t: &Value) -> OpenCodeTokens {
    OpenCodeTokens {
        input: t.get("input").and_then(|v| v.as_u64()).unwrap_or(0),
        output: t.get("output").and_then(|v| v.as_u64()).unwrap_or(0),
        reasoning: t.get("reasoning").and_then(|v| v.as_u64()).unwrap_or(0),
        cache_read: t
            .get("cache")
            .and_then(|c| c.get("read"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        cache_write: t
            .get("cache")
            .and_then(|c| c.get("write"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        total: t.get("total").and_then(|v| v.as_u64()),
    }
}

/// Whether an opencode message `info` object is a COMPLETED history
/// compaction, applied identically to a live `message.updated` and to a
/// `list_messages` row on resume so the live and seeded counts cannot drift.
///
/// Upstream counts an assistant message with `summary && finish && !error`
/// whose PARENT user message carries a `type: "compaction"` part
/// (`packages/opencode/src/session/compaction.ts`, `completedCompactions`).
/// The parent half is redundant on this data: `summary: true` and
/// `mode: "compaction"` are each written in exactly one place in the whole
/// opencode source, together, in `processCompaction` (`compaction.ts:398-401`),
/// and the `create()` call immediately before it is what writes the parent's
/// compaction part. So no other message can carry both markers, and requiring
/// both selects the same set without a second fetch.
pub fn is_completed_compaction(info: &Value) -> bool {
    info.get("role").and_then(Value::as_str) == Some("assistant")
        && info.get("mode").and_then(Value::as_str) == Some("compaction")
        && info.get("summary").and_then(Value::as_bool) == Some(true)
        && info.get("finish").and_then(Value::as_str).is_some()
        && info.get("error").is_none_or(Value::is_null)
}

pub(crate) fn map_event(ty: &str, props: &Value) -> OpencodeEvent {
    match ty {
        "session.status" => {
            let session_id = s_field(props, "sessionID");
            let status_v = props.get("status");
            let status_obj = status_v.and_then(|s| s.as_object());
            let status_str = status_v
                .and_then(|s| {
                    s.get("type")
                        .and_then(|v| v.as_str())
                        .or_else(|| s.as_str())
                })
                .unwrap_or("");
            let status = match status_str {
                "idle" => SessionStatusKind::Idle,
                "busy" => SessionStatusKind::Busy,
                "retry" => {
                    // opencode 1.14.46 payload: { type:"retry", attempt:int,
                    // message:string, action?:{reason,...}, next:int }.
                    // Priority: structured `action.reason` (most specific) →
                    // top-level `reason` (older builds) → `message` (free-form
                    // fallback so the UI always has something to display).
                    let reason = status_obj
                        .and_then(|o| {
                            o.get("action")
                                .and_then(|a| a.get("reason").and_then(|v| v.as_str()))
                                .or_else(|| o.get("reason").and_then(|v| v.as_str()))
                                .or_else(|| o.get("message").and_then(|v| v.as_str()))
                        })
                        .map(String::from);
                    let http_status = status_obj
                        .and_then(|o| o.get("status").or_else(|| o.get("httpStatus")))
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u16);
                    let attempt = status_obj
                        .and_then(|o| o.get("attempt").and_then(|v| v.as_u64()))
                        .unwrap_or(0) as u32;
                    SessionStatusKind::Retry {
                        reason,
                        http_status,
                        attempt,
                        context: RetryContext {
                            next: status_obj
                                .and_then(|o| o.get("next"))
                                .and_then(Value::as_i64)
                                .filter(|ms| *ms > 0)
                                .and_then(DateTime::from_timestamp_millis),
                            message: status_obj
                                .and_then(|o| o.get("message"))
                                .and_then(Value::as_str)
                                .map(String::from),
                            action_message: status_obj
                                .and_then(|o| o.get("action").and_then(|a| a.get("message")))
                                .and_then(Value::as_str)
                                .map(String::from),
                            action_label: status_obj
                                .and_then(|o| o.get("action").and_then(|a| a.get("label")))
                                .and_then(Value::as_str)
                                .map(String::from),
                            action_link: status_obj
                                .and_then(|o| o.get("action").and_then(|a| a.get("link")))
                                .and_then(Value::as_str)
                                .map(String::from),
                            ..RetryContext::default()
                        },
                    }
                }
                other => SessionStatusKind::Other(other.to_string()),
            };
            OpencodeEvent::SessionStatus { session_id, status }
        }
        "session.error" => {
            let session_id = s_field(props, "sessionID");
            let OpencodeNamedError {
                message,
                http_status,
                name,
                context,
            } = parse_named_error(props.get("error"), props);
            OpencodeEvent::SessionError {
                session_id,
                message,
                http_status,
                name,
                context,
            }
        }
        "session.updated" => {
            let info = props.get("info").unwrap_or(props);
            let session_id = info
                .get("id")
                .or_else(|| info.get("sessionID"))
                .or_else(|| props.get("sessionID"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tokens = info.get("tokens").map(parse_tokens);
            OpencodeEvent::SessionUpdated { session_id, tokens }
        }
        "message.updated" => {
            let info = props.get("info").unwrap_or(props);
            let session_id = info
                .get("sessionID")
                .or_else(|| props.get("sessionID"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let message_id = s_field(info, "id");
            let role = s_field(info, "role");
            let finish = info
                .get("finish")
                .and_then(|v| v.as_str())
                .map(String::from);
            let tokens = info.get("tokens").map(parse_tokens);
            let compaction = info
                .get("summary")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || info.get("mode").and_then(|v| v.as_str()) == Some("compaction");
            let compaction_completed = is_completed_compaction(info);
            OpencodeEvent::MessageUpdated {
                session_id,
                message_id,
                role,
                finish,
                tokens,
                compaction,
                compaction_completed,
                compaction_failed: compaction
                    && info.get("error").is_some_and(|error| !error.is_null()),
                compaction_error: if compaction {
                    info.get("error")
                        .filter(|error| !error.is_null())
                        .map(|error| parse_named_error(Some(error), &Value::Null))
                } else {
                    None
                },
            }
        }
        "message.part.delta" => OpencodeEvent::MessagePartDelta {
            session_id: s_field(props, "sessionID"),
            message_id: s_field(props, "messageID"),
            part_id: s_field(props, "partID"),
            field: s_field(props, "field"),
            delta: s_field(props, "delta"),
        },
        "message.part.updated" => {
            let part = props.get("part").unwrap_or(props);
            let session_id = or_empty(s_field(part, "sessionID"), s_field(props, "sessionID"));
            let message_id = or_empty(s_field(part, "messageID"), s_field(props, "messageID"));
            let part_id = s_field(part, "id");
            let part_type = part.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let update = match part_type {
                "tool" => {
                    let tool = s_field(part, "tool");
                    let state = part.get("state");

                    // Special case: opencode 1.14.46 surfaces subagent
                    // invocations as a regular tool part with `tool=task`.
                    // The spec described a dedicated `subtask` part type
                    // that does not exist in current opencode. Translate.
                    if tool == "task" {
                        let input = state.and_then(|s| s.get("input"));
                        let metadata = state.and_then(|s| s.get("metadata"));
                        let state_status = state
                            .and_then(|s| s.get("status").and_then(|v| v.as_str()))
                            .unwrap_or("");
                        let s = match state_status {
                            "pending" => SubtaskState::Pending,
                            "running" => SubtaskState::Running,
                            "completed" => SubtaskState::Completed,
                            "error" => SubtaskState::Error(
                                state
                                    .and_then(|s| s.get("error").and_then(|v| v.as_str()))
                                    .map(String::from),
                            ),
                            _ => SubtaskState::Running,
                        };
                        let agent_type = input
                            .and_then(|i| i.get("subagent_type"))
                            .or_else(|| input.and_then(|i| i.get("agent")))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let child_session_id = metadata
                            .and_then(|m| m.get("sessionId").or_else(|| m.get("sessionID")))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let prompt = input
                            .and_then(|i| i.get("prompt").and_then(|v| v.as_str()))
                            .map(String::from);
                        let description = input
                            .and_then(|i| i.get("description").and_then(|v| v.as_str()))
                            .map(String::from);
                        let output = state
                            .and_then(|s| s.get("output").and_then(|v| v.as_str()))
                            .map(String::from);
                        let started_at = state
                            .and_then(|s| s.pointer("/time/start"))
                            .and_then(|v| v.as_i64());
                        return OpencodeEvent::MessagePartUpdated {
                            session_id,
                            message_id,
                            part_id,
                            part: PartUpdate::Subtask {
                                agent_type,
                                child_session_id,
                                prompt,
                                description,
                                output,
                                state: s,
                                started_at,
                            },
                        };
                    }

                    // opencode 1.14.46 uses `state.status` (verified against
                    // /global/event), not `state.type` like session.status.
                    // Accept both for forward compatibility.
                    let state_type = state
                        .and_then(|s| {
                            s.get("status")
                                .or_else(|| s.get("type"))
                                .and_then(|v| v.as_str())
                        })
                        .unwrap_or("");
                    let s = match state_type {
                        "pending" => ToolState::Pending,
                        "running" => ToolState::Running,
                        "completed" => ToolState::Completed,
                        "error" => {
                            let err = state
                                .and_then(|s| s.get("error").and_then(|v| v.as_str()))
                                .map(String::from);
                            ToolState::Error(err)
                        }
                        _ => {
                            return OpencodeEvent::Other(format!(
                                "message.part.updated.tool.{state_type}"
                            ))
                        }
                    };
                    PartUpdate::Tool { tool, state: s }
                }
                "subtask" => {
                    let agent_type = s_field(part, "agent");
                    let child_session_id = part
                        .get("metadata")
                        .and_then(|m| m.get("sessionId").or_else(|| m.get("sessionID")))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let prompt = part
                        .get("prompt")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    let description = part
                        .get("description")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    let state = part.get("state");
                    let state_type = state
                        .and_then(|s| {
                            s.get("status")
                                .or_else(|| s.get("type"))
                                .and_then(|v| v.as_str())
                        })
                        .unwrap_or("");
                    let s = match state_type {
                        "pending" => SubtaskState::Pending,
                        "completed" => SubtaskState::Completed,
                        "error" => {
                            let err = state
                                .and_then(|s| s.get("error").and_then(|v| v.as_str()))
                                .map(String::from);
                            SubtaskState::Error(err)
                        }
                        // Default: Running. Subtask parts sometimes arrive
                        // without an explicit state field while in progress.
                        _ => SubtaskState::Running,
                    };
                    PartUpdate::Subtask {
                        agent_type,
                        child_session_id,
                        prompt,
                        description,
                        output: None,
                        state: s,
                        started_at: None,
                    }
                }
                "text" => PartUpdate::Text {
                    text: s_field(part, "text"),
                },
                "reasoning" => PartUpdate::Reasoning,
                _ => PartUpdate::Ignored,
            };
            OpencodeEvent::MessagePartUpdated {
                session_id,
                message_id,
                part_id,
                part: update,
            }
        }
        "permission.asked" => {
            let session_id = s_field(props, "sessionID");
            let permission = s_field(props, "permission");
            let request_id = props
                .get("requestID")
                .or_else(|| props.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            OpencodeEvent::PermissionAsked {
                session_id,
                request_id,
                permission,
            }
        }
        "question.asked" => {
            // Payload shape per opencode/src/question/index.ts:51-58:
            // { id, sessionID, questions: [{ question, header, options: [{label, description}], multiple?, custom? }], tool? }
            let session_id = s_field(props, "sessionID");
            let request_id = s_field(props, "id");
            let questions = props
                .get("questions")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|q| QuestionInfo {
                            question: s_field(q, "question"),
                            header: s_field(q, "header"),
                            options: q
                                .get("options")
                                .and_then(|v| v.as_array())
                                .map(|o| o.iter().map(|opt| s_field(opt, "label")).collect())
                                .unwrap_or_default(),
                            multiple: q.get("multiple").and_then(|v| v.as_bool()).unwrap_or(false),
                            // Default `true` per opencode schema annotation.
                            custom: q.get("custom").and_then(|v| v.as_bool()).unwrap_or(true),
                        })
                        .collect()
                })
                .unwrap_or_default();
            OpencodeEvent::QuestionAsked {
                session_id,
                request_id,
                questions,
            }
        }
        "question.replied" => OpencodeEvent::QuestionReplied {
            session_id: s_field(props, "sessionID"),
            request_id: s_field(props, "requestID"),
        },
        "question.rejected" => OpencodeEvent::QuestionRejected {
            session_id: s_field(props, "sessionID"),
            request_id: s_field(props, "requestID"),
        },
        "session.compacted" => OpencodeEvent::SessionCompacted {
            session_id: s_field(props, "sessionID"),
        },
        "server.heartbeat" => OpencodeEvent::ServerHeartbeat,
        other => OpencodeEvent::Other(other.to_string()),
    }
}

/// Read an opencode `NamedError`. `fallback` supplies `message` when the
/// error is absent or not an object (some `session.error` frames carry it
/// beside the error).
fn parse_named_error(err: Option<&Value>, fallback: &Value) -> OpencodeNamedError {
    let name = err
        .and_then(|e| e.get("name"))
        .and_then(Value::as_str)
        .map(String::from);
    let (message, http_status) = match err {
        Some(Value::String(s)) => (s.clone(), None),
        Some(Value::Object(o)) => {
            // opencode serialises errors as a `NamedError`: the human
            // detail and the HTTP status live under `data`, and only the
            // class name (`APIError`, `ProviderAuthError`, …) sits at the
            // top level, so both levels are read.
            let data = o.get("data");
            let msg = o
                .get("message")
                .and_then(|v| v.as_str())
                .or_else(|| data.and_then(|d| d.get("message")).and_then(|v| v.as_str()))
                .or_else(|| {
                    data.and_then(|d| d.get("responseBody"))
                        .and_then(|v| v.as_str())
                })
                .or_else(|| o.get("name").and_then(|v| v.as_str()))
                .unwrap_or("")
                .to_string();
            let status = o
                .get("status")
                .or_else(|| o.get("statusCode"))
                .or_else(|| data.and_then(|d| d.get("status")))
                .or_else(|| data.and_then(|d| d.get("statusCode")))
                .and_then(|v| v.as_u64())
                .map(|n| n as u16);
            (msg, status)
        }
        _ => (
            fallback
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            None,
        ),
    };
    let response_headers = err
        .and_then(|e| e.get("data"))
        .and_then(|d| d.get("responseHeaders"))
        .and_then(Value::as_object)
        .map(|headers| {
            headers
                .iter()
                .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
                .collect()
        })
        .unwrap_or_default();
    OpencodeNamedError {
        message,
        http_status,
        name,
        context: super::opencode_reset::OpenCodeErrorContext {
            response_headers,
            ..Default::default()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_session_status_idle() {
        let frame = r#"data: {"payload":{"id":"evt_abc","type":"session.status","properties":{"sessionID":"s1","status":{"type":"idle"}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionStatus { session_id, status } => {
                assert_eq!(session_id, "s1");
                assert_eq!(status, SessionStatusKind::Idle);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_session_status_legacy_string() {
        let frame = r#"data: {"payload":{"type":"session.status","properties":{"sessionID":"s1","status":"busy"}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionStatus { status, .. } => {
                assert_eq!(status, SessionStatusKind::Busy);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_session_status_retry_with_reason_and_status() {
        // Legacy/older opencode build: reason + status at top level.
        let frame = r#"data: {"payload":{"type":"session.status","properties":{"sessionID":"s1","status":{"type":"retry","attempt":1,"reason":"rate limit","status":429,"message":"…","next":2000}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionStatus {
                status:
                    SessionStatusKind::Retry {
                        reason,
                        http_status,
                        attempt,
                        ..
                    },
                ..
            } => {
                assert_eq!(reason.as_deref(), Some("rate limit"));
                assert_eq!(http_status, Some(429));
                assert_eq!(attempt, 1);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_session_status_retry_with_action_nested_reason() {
        // opencode 1.14.46 shape: reason inside `action`.
        let frame = r#"data: {"payload":{"type":"session.status","properties":{"sessionID":"s1","status":{"type":"retry","attempt":3,"message":"hit","action":{"reason":"rate_limit","provider":"anthropic","title":"Rate limit","message":"…","label":"Wait","link":"https://anthropic.com"},"next":1000}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionStatus {
                status:
                    SessionStatusKind::Retry {
                        reason, attempt, ..
                    },
                ..
            } => {
                assert_eq!(reason.as_deref(), Some("rate_limit"));
                assert_eq!(attempt, 3);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_session_error_object_with_status() {
        let frame = r#"data: {"payload":{"type":"session.error","properties":{"sessionID":"s1","error":{"message":"overloaded","status":529}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionError {
                session_id,
                message,
                http_status,
                ..
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(message, "overloaded");
                assert_eq!(http_status, Some(529));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// opencode's `NamedError` shape: class name at the top level, detail and
    /// status nested under `data`. This is what a real provider failure looks
    /// like — reading only the top level yielded the useless message "APIError".
    #[test]
    fn parses_session_error_named_error_data() {
        let frame = r#"data: {"payload":{"type":"session.error","properties":{"sessionID":"s1","error":{"name":"APIError","data":{"message":"This request requires more credits, or fewer max_tokens.","statusCode":402,"isRetryable":false}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionError {
                message,
                http_status,
                name,
                ..
            } => {
                assert_eq!(
                    message,
                    "This request requires more credits, or fewer max_tokens."
                );
                assert_eq!(http_status, Some(402));
                assert_eq!(name.as_deref(), Some("APIError"));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// No `message` anywhere: fall back to the raw response body before giving
    /// up and reporting the bare class name.
    #[test]
    fn parses_session_error_falls_back_to_response_body() {
        let frame = r#"data: {"payload":{"type":"session.error","properties":{"sessionID":"s1","error":{"name":"APIError","data":{"responseBody":"{\"error\":\"upstream exploded\"}"}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionError { message, .. } => {
                assert_eq!(message, "{\"error\":\"upstream exploded\"}");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_session_error_plain_string() {
        let frame = r#"data: {"payload":{"type":"session.error","properties":{"sessionID":"s1","error":"boom"}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionError {
                message,
                http_status,
                ..
            } => {
                assert_eq!(message, "boom");
                assert_eq!(http_status, None);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_session_updated_tokens() {
        let frame = r#"data: {"payload":{"type":"session.updated","properties":{"info":{"id":"s1","tokens":{"input":10,"output":20,"reasoning":3,"cache":{"read":4,"write":5}}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::SessionUpdated { session_id, tokens } => {
                assert_eq!(session_id, "s1");
                let t = tokens.expect("tokens");
                assert_eq!(t.input, 10);
                assert_eq!(t.output, 20);
                assert_eq!(t.reasoning, 3);
                assert_eq!(t.cache_read, 4);
                assert_eq!(t.cache_write, 5);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// The live event and the resume seed run the SAME predicate over the same
    /// `info` shape. Anything one accepts the other accepts, which is what
    /// keeps a resumed count equal to the count that was live before it.
    #[test]
    fn completed_compaction_predicate_agrees_with_upstreams_rule() {
        let completed = serde_json::json!({
            "id": "cmp-1",
            "role": "assistant",
            "mode": "compaction",
            "agent": "compaction",
            "summary": true,
            "finish": "stop",
        });
        assert!(is_completed_compaction(&completed));

        // Terminal, tagged as a compaction, but not the summary message
        // upstream counts.
        let mut not_summary = completed.clone();
        not_summary["summary"] = serde_json::json!(false);
        assert!(!is_completed_compaction(&not_summary));

        // Still streaming its summary: the activity is on, the count is not.
        let mut unfinished = completed.clone();
        unfinished.as_object_mut().unwrap().remove("finish");
        assert!(!is_completed_compaction(&unfinished));

        // Failed compaction: upstream's `!error` half.
        let mut errored = completed.clone();
        errored["error"] = serde_json::json!({"name": "ProviderError"});
        assert!(!is_completed_compaction(&errored));

        // An ordinary assistant turn, and a summary carrying another mode.
        let mut plain = completed.clone();
        plain["mode"] = serde_json::json!("build");
        assert!(!is_completed_compaction(&plain));
        let mut user = completed.clone();
        user["role"] = serde_json::json!("user");
        assert!(!is_completed_compaction(&user));
    }

    #[test]
    fn a_live_compaction_message_classifies_as_completed() {
        let frame = r#"data: {"payload":{"type":"message.updated","properties":{"sessionID":"s1","info":{"id":"cmp-1","sessionID":"s1","role":"assistant","mode":"compaction","summary":true,"finish":"stop"}}}}"#;
        match parse_frame(frame).expect("event") {
            OpencodeEvent::MessageUpdated {
                compaction,
                compaction_completed,
                ..
            } => {
                assert!(compaction, "the activity flag stays as loose as it was");
                assert!(compaction_completed);
            }
            other => panic!("unexpected {other:?}"),
        }

        // The loose flag still lights the activity for an in-flight summary;
        // the narrow one does not count it.
        let in_flight = r#"data: {"payload":{"type":"message.updated","properties":{"sessionID":"s1","info":{"id":"cmp-1","sessionID":"s1","role":"assistant","mode":"compaction","summary":true}}}}"#;
        match parse_frame(in_flight).expect("event") {
            OpencodeEvent::MessageUpdated {
                compaction,
                compaction_completed,
                ..
            } => {
                assert!(compaction);
                assert!(!compaction_completed);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_compaction_message_and_compacted_event() {
        // `summary: true` marks the history-compaction assistant message
        // (`packages/schema/src/v1/session.ts` AssistantMessage).
        let frame = r#"data: {"payload":{"type":"message.updated","properties":{"sessionID":"s1","info":{"id":"m9","sessionID":"s1","role":"assistant","mode":"compaction","summary":true}}}}"#;
        match parse_frame(frame).expect("event") {
            OpencodeEvent::MessageUpdated { compaction, .. } => assert!(compaction),
            other => panic!("unexpected: {other:?}"),
        }

        // `mode` alone is enough for builds that omit `summary`.
        let frame = r#"data: {"payload":{"type":"message.updated","properties":{"sessionID":"s1","info":{"id":"m9","sessionID":"s1","role":"assistant","mode":"compaction"}}}}"#;
        match parse_frame(frame).expect("event") {
            OpencodeEvent::MessageUpdated { compaction, .. } => assert!(compaction),
            other => panic!("unexpected: {other:?}"),
        }

        let frame =
            r#"data: {"payload":{"type":"session.compacted","properties":{"sessionID":"s1"}}}"#;
        match parse_frame(frame).expect("event") {
            OpencodeEvent::SessionCompacted { session_id } => assert_eq!(session_id, "s1"),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_message_updated_completed() {
        let frame = r#"data: {"payload":{"type":"message.updated","properties":{"sessionID":"s1","info":{"id":"m1","sessionID":"s1","role":"assistant","finish":"stop","tokens":{"input":3,"output":5,"reasoning":1,"cache":{"read":2,"write":4}}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessageUpdated {
                session_id,
                message_id,
                role,
                finish,
                tokens,
                compaction,
                compaction_completed,
                ..
            } => {
                assert!(!compaction_completed);
                assert_eq!(session_id, "s1");
                assert_eq!(message_id, "m1");
                assert_eq!(role, "assistant");
                assert_eq!(finish.as_deref(), Some("stop"));
                assert!(!compaction);
                let t = tokens.expect("tokens");
                assert_eq!(t.output, 5);
                assert_eq!(t.cache_read, 2);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_sync_wrapped_message_updated() {
        let frame = r#"data: {"payload":{"id":"evt_outer","type":"sync","syncEvent":{"id":"evt_inner","seq":42,"type":"message.updated.1","data":{"sessionID":"s1","info":{"id":"m1","sessionID":"s1","role":"assistant","finish":"stop"}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessageUpdated {
                session_id,
                message_id,
                ..
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(message_id, "m1");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_message_part_delta() {
        let frame = r#"data: {"payload":{"type":"message.part.delta","properties":{"sessionID":"s1","messageID":"m1","partID":"p1","field":"text","delta":"abc"}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessagePartDelta {
                session_id,
                message_id,
                part_id,
                field,
                delta,
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(message_id, "m1");
                assert_eq!(part_id, "p1");
                assert_eq!(field, "text");
                assert_eq!(delta, "abc");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_text_and_reasoning_part_updates() {
        let text = r#"data: {"payload":{"type":"message.part.updated","properties":{"sessionID":"s1","part":{"sessionID":"s1","messageID":"m1","id":"p-text","type":"text","text":"Hello"}}}}"#;
        match parse_frame(text).expect("event") {
            OpencodeEvent::MessagePartUpdated {
                message_id,
                part_id,
                part: PartUpdate::Text { text },
                ..
            } => {
                assert_eq!(message_id, "m1");
                assert_eq!(part_id, "p-text");
                assert_eq!(text, "Hello");
            }
            other => panic!("unexpected: {other:?}"),
        }
        let reasoning = r#"data: {"payload":{"type":"message.part.updated","properties":{"sessionID":"s1","part":{"sessionID":"s1","messageID":"m1","id":"p-think","type":"reasoning","text":""}}}}"#;
        match parse_frame(reasoning).expect("event") {
            OpencodeEvent::MessagePartUpdated {
                part_id,
                part: PartUpdate::Reasoning,
                ..
            } => assert_eq!(part_id, "p-think"),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_message_part_updated_tool_running() {
        let frame = r#"data: {"payload":{"type":"message.part.updated","properties":{"part":{"sessionID":"s1","messageID":"m1","id":"p1","type":"tool","tool":"bash","state":{"type":"running"}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessagePartUpdated {
                session_id,
                part_id,
                part: PartUpdate::Tool { tool, state },
                ..
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(part_id, "p1");
                assert_eq!(tool, "bash");
                assert_eq!(state, ToolState::Running);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_message_part_updated_tool_error_with_detail() {
        let frame = r#"data: {"payload":{"type":"message.part.updated","properties":{"part":{"sessionID":"s1","messageID":"m1","id":"p2","type":"tool","tool":"unc_save_memory","state":{"type":"error","error":"oops"}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessagePartUpdated {
                part: PartUpdate::Tool { tool, state },
                ..
            } => {
                assert_eq!(tool, "unc_save_memory");
                assert_eq!(state, ToolState::Error(Some("oops".into())));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_message_part_updated_subtask_legacy_shape() {
        // Spec-described shape: dedicated `part.type=subtask`. Not produced by
        // opencode 1.14.46 in practice; we keep the parser branch for
        // forward/spec compatibility.
        let frame = r#"data: {"payload":{"type":"message.part.updated","properties":{"part":{"sessionID":"s1","messageID":"m1","id":"p3","type":"subtask","agent":"general","prompt":"do stuff","description":"a task","metadata":{"sessionId":"child-1"},"state":{"type":"running"}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessagePartUpdated {
                part:
                    PartUpdate::Subtask {
                        agent_type,
                        child_session_id,
                        prompt,
                        description,
                        output,
                        state,
                        ..
                    },
                ..
            } => {
                assert_eq!(agent_type, "general");
                assert_eq!(child_session_id, "child-1");
                assert_eq!(prompt.as_deref(), Some("do stuff"));
                assert_eq!(description.as_deref(), Some("a task"));
                assert_eq!(output, None);
                assert_eq!(state, SubtaskState::Running);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_task_tool_as_subtask_completed() {
        // Real-world shape: `type=tool, tool=task` with metadata under state.
        // Verified against opencode 1.14.46.
        let frame = r#"data: {"payload":{"type":"message.part.updated","properties":{"part":{"sessionID":"s1","messageID":"m1","id":"p4","type":"tool","tool":"task","state":{"status":"completed","input":{"subagent_type":"general","prompt":"echo back","description":"E"},"metadata":{"sessionId":"child-9"},"output":"<task_result>subagent-ok</task_result>"}}}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::MessagePartUpdated {
                part:
                    PartUpdate::Subtask {
                        agent_type,
                        child_session_id,
                        prompt,
                        description,
                        output,
                        state,
                        ..
                    },
                ..
            } => {
                assert_eq!(agent_type, "general");
                assert_eq!(child_session_id, "child-9");
                assert_eq!(prompt.as_deref(), Some("echo back"));
                assert_eq!(description.as_deref(), Some("E"));
                assert!(output
                    .as_deref()
                    .map(|s| s.contains("subagent-ok"))
                    .unwrap_or(false));
                assert_eq!(state, SubtaskState::Completed);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_question_and_permission_events() {
        let frame = r#"data: {"payload":{"type":"question.asked","properties":{"id":"q-1","sessionID":"s1","questions":[{"question":"Which framework?","header":"Frontend","options":[{"label":"React","description":""},{"label":"Vue","description":""}],"custom":true}]}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::QuestionAsked {
                session_id,
                request_id,
                questions,
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(request_id, "q-1");
                assert_eq!(questions.len(), 1);
                assert_eq!(questions[0].header, "Frontend");
                assert_eq!(questions[0].options, vec!["React", "Vue"]);
                assert!(questions[0].custom);
                assert!(!questions[0].multiple);
            }
            other => panic!("unexpected: {other:?}"),
        }

        let frame = r#"data: {"payload":{"type":"question.replied","properties":{"sessionID":"s1","requestID":"q-1","answers":[["React"]]}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::QuestionReplied {
                session_id,
                request_id,
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(request_id, "q-1");
            }
            other => panic!("unexpected: {other:?}"),
        }

        let frame = r#"data: {"payload":{"type":"question.rejected","properties":{"sessionID":"s1","requestID":"q-1"}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::QuestionRejected {
                session_id,
                request_id,
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(request_id, "q-1");
            }
            other => panic!("unexpected: {other:?}"),
        }

        let frame = r#"data: {"payload":{"type":"permission.asked","properties":{"sessionID":"s1","requestID":"req-1","permission":"doom_loop"}}}"#;
        let p = parse_frame(frame).expect("event");
        match p {
            OpencodeEvent::PermissionAsked {
                session_id,
                request_id,
                permission,
            } => {
                assert_eq!(session_id, "s1");
                assert_eq!(request_id, "req-1");
                assert_eq!(permission, "doom_loop");
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_server_heartbeat() {
        let frame = r#"data: {"payload":{"type":"server.heartbeat"}}"#;
        let p = parse_frame(frame).expect("event");
        assert!(matches!(p, OpencodeEvent::ServerHeartbeat));
    }

    #[test]
    fn unknown_type_becomes_other() {
        let frame = r#"data: {"payload":{"type":"server.connected"}}"#;
        let p = parse_frame(frame).expect("event");
        assert!(matches!(p, OpencodeEvent::Other(ref n) if n == "server.connected"));
    }

    #[test]
    fn comment_only_frame_is_none() {
        assert!(parse_frame(": comment").is_none());
    }

    // ----- consume_one_stream tests against a localhost TcpListener -----

    use std::time::Duration;

    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    /// Run a single HTTP/1.1 request handler that:
    /// - returns 200 + text/event-stream headers
    /// - writes `pre_frames` immediately, then waits `gap` ms, then writes
    ///   `post_frames`, then closes the connection.
    ///
    /// Returns the bound base URL ("http://127.0.0.1:<port>").
    async fn spawn_sse_stub(
        pre_frames: Vec<&'static str>,
        gap: Duration,
        post_frames: Vec<&'static str>,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{}", addr);
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 4096];
            let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut req).await;
            sock.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
            )
            .await
            .unwrap();
            for f in pre_frames {
                let body = format!("data: {}\n\n", f);
                let chunk = format!("{:x}\r\n{}\r\n", body.len(), body);
                sock.write_all(chunk.as_bytes()).await.unwrap();
            }
            tokio::time::sleep(gap).await;
            for f in post_frames {
                let body = format!("data: {}\n\n", f);
                let chunk = format!("{:x}\r\n{}\r\n", body.len(), body);
                sock.write_all(chunk.as_bytes()).await.unwrap();
            }
            sock.write_all(b"0\r\n\r\n").await.unwrap();
            let _ = sock.shutdown().await;
        });
        base
    }

    #[tokio::test]
    async fn consume_one_stream_closes_gracefully() {
        let base = spawn_sse_stub(
            vec![r#"{"payload":{"type":"server.heartbeat"}}"#],
            Duration::from_millis(10),
            vec![],
        )
        .await;
        let client = Client::new();
        let mut events = vec![];
        let res = timeout(
            Duration::from_secs(2),
            consume_one_stream(&client, &base, Duration::from_secs(5), |p| {
                events.push(format!("{:?}", p));
                true
            }),
        )
        .await
        .expect("timeout");
        assert!(matches!(res, Ok(SseExit::Closed)), "got {res:?}");
        assert_eq!(events.len(), 1);
        assert!(events[0].contains("ServerHeartbeat"));
    }

    #[tokio::test]
    async fn consume_one_stream_sse_inactivity_timeout() {
        let base = spawn_sse_stub(
            vec![r#"{"payload":{"type":"server.heartbeat"}}"#],
            Duration::from_secs(2),
            vec![],
        )
        .await;
        let client = Client::new();
        let res = timeout(
            Duration::from_secs(3),
            consume_one_stream(&client, &base, Duration::from_millis(300), |_| true),
        )
        .await
        .expect("timeout");
        assert!(
            matches!(res, Err(SseError::SseInactivityTimeout)),
            "got {res:?}"
        );
    }

    #[tokio::test]
    async fn consume_one_stream_callback_false_stops() {
        let base = spawn_sse_stub(
            vec![
                r#"{"payload":{"type":"server.heartbeat"}}"#,
                r#"{"payload":{"type":"server.heartbeat"}}"#,
            ],
            Duration::from_millis(10),
            vec![],
        )
        .await;
        let client = Client::new();
        let mut seen = 0;
        let res = timeout(
            Duration::from_secs(2),
            consume_one_stream(&client, &base, Duration::from_secs(5), |_| {
                seen += 1;
                false
            }),
        )
        .await
        .expect("timeout");
        assert!(matches!(res, Ok(SseExit::Cancelled)), "got {res:?}");
        assert_eq!(seen, 1);
    }
    #[test]
    fn error_headers_and_failed_summary_survive_parsing() {
        let frame = r#"data: {"payload":{"type":"session.error","properties":{"sessionID":"s1","error":{"name":"APIError","data":{"statusCode":429,"message":"usage limit exceeded","responseHeaders":{"Retry-After":"120"}}}}}}"#;
        let OpencodeEvent::SessionError { context, .. } = parse_frame(frame).unwrap() else {
            panic!("expected error");
        };
        assert_eq!(
            context
                .response_headers
                .get("Retry-After")
                .map(String::as_str),
            Some("120")
        );
        let event = map_event(
            "message.updated",
            &serde_json::json!({"info":{"id":"cmp-failed","sessionID":"s1","role":"assistant","mode":"compaction","summary":true,"finish":"error","error":{"name":"ContextOverflowError"}}}),
        );
        assert!(matches!(
            event,
            OpencodeEvent::MessageUpdated {
                compaction_failed: true,
                compaction_completed: false,
                ..
            }
        ));
    }
}
