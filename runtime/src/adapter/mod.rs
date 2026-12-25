pub mod catalog;
pub mod catalog_cache;
pub mod claude;
pub mod claude_home;
pub mod claude_jsonl;
pub mod claude_models;
pub mod claude_reset_parse;
pub mod claude_usage_probe;
pub mod claude_wait;
pub(crate) mod codex;
pub mod codex_models;
pub mod codex_rollout;
pub(crate) mod command_guardrail_js;
pub mod error_classify;
pub mod mcp_readiness;
pub mod mock;
pub(crate) mod opencode;
mod opencode_aggregator;
pub mod opencode_auth;
pub mod opencode_auth_helper;
pub mod opencode_auth_registry;
pub mod opencode_auth_store;
pub(crate) mod opencode_http;
mod opencode_mapper;
pub mod opencode_models;
mod opencode_protocol;
mod opencode_reset;
mod opencode_sse;
pub mod provider_server;
pub mod tailer_worker;
pub mod wait_observer;

#[cfg(test)]
#[path = "../../tests/support/test_spawn.rs"]
mod test_spawn;

use std::borrow::Cow;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;

pub use catalog::{AdapterCatalog, AdapterInfo};
pub use claude::ClaudeAdapter;
pub use codex::{codex_home, CodexAdapter};
pub use mock::{HttpStubAdapter, MockAdapter};
pub use opencode::OpenCodeAdapter;
pub use opencode_auth::{
    models_from_provider_response, AuthError, OpencodeAuthState, OpencodeWriterGuard,
};

pub use crate::engine::http_supervisor::HttpProtocolCtx;

use crate::types::{
    AdapterError, AgentError, FeedbackRequest, GuardrailPolicy, McpConfig, Result, SpawnConfig,
    TokenUsage, UserQuestion, WorkingActivity,
};

/// A structured entry from a session log (e.g. Claude JSONL).
#[derive(Debug)]
pub enum TailerEntry {
    /// Completed main-session assistant turn that has text content. No usage here anymore.
    AgentMessage { text: String },
    /// Completed subagent run — metadata for chat display; usage folded into TokenUsageUpdate.
    SubagentRun {
        subagent_id: String,
        agent_type: String,
        description: String,
        /// Initial user prompt extracted from the first user line in the subagent's JSONL.
        prompt: Option<String>,
        /// Final assistant text response (last non-empty text turn seen).
        response: Option<String>,
        /// Per-subagent token usage accumulated across all turns.
        token_usage: TokenUsage,
    },
    /// Throttled aggregate: cumulative usage for this agent (main session + all subagents).
    /// Emitted at most once per 10 s when new turns have been parsed, and always on flush().
    TokenUsageUpdate {
        cumulative_usage: TokenUsage,
        context_tokens_used: u64,
        context_tokens_max: u64,
        /// Compactions counted in the session file so far. A compaction exempts
        /// this entry from the 10 s throttle.
        compactions: u32,
    },
    /// The compaction count a resume reconstructed from the existing session
    /// log, emitted once before any new content is parsed.
    ///
    /// Separate from `TokenUsageUpdate` because it must survive resume warm-up
    /// suppression (it is recovered history, not replayed screen content) and
    /// because it carries NO occupancy: a fresh tailer's zeros would otherwise
    /// displace the last real context reading.
    CompactionsRestored { compactions: u32 },
    /// A main-session turn edge, interleaved in file order with every other
    /// entry above rather than drained from a side channel — a same-poll
    /// `AgentMessage` from a new turn must never be emitted before the
    /// `Start` that opened it, or a disconnect in between makes recovery
    /// redeliver a turn that already ran.
    TurnBoundary(TurnBoundary),
    /// The provider's own record of which tool call is running, from the
    /// session log rather than the screen: the still-open call the agent is
    /// waiting on, or `None` when it has none. Emitted only when the answer
    /// changes, so a parallel pair completing out of order stays quiet until
    /// the one actually on screen finishes.
    ///
    /// This is what lets the adapter drop a finished tool's name. The screen
    /// cannot tell a finished `Read` from a running one, so before this the
    /// last bullet stayed reported through the whole thinking gap that
    /// follows, with the elapsed counter claiming it had been running for
    /// minutes.
    ToolActivity { activity: Option<WorkingActivity> },
    /// Queued input was taken off the CLI's input queue into the turn that was
    /// already running. No turn edge accompanies it — the turn-in-progress flag
    /// was true before the text arrived and stays true after — so this is the
    /// only evidence that a prompt written mid-turn was consumed rather than
    /// dropped. The CLI records it in two shapes: a `queued_command`
    /// attachment, or a `type:"user"` prompt line written while a turn is
    /// already running (Claude Code dequeues several queued prompts at once and
    /// answers them in one turn). `text` is the prompt as the CLI recorded it, which the
    /// supervisor matches against what it wrote: queued text this runtime did
    /// not write (harness `<task-notification>` blocks, cross-session peer
    /// messages) arrives in exactly the same shape.
    QueuedInputConsumed { text: String },
    /// A `QueuedInputConsumed` read before a turn reset and collected after
    /// it. Its turn is gone, so it grants no turn authority; it still proves
    /// the CLI took the text in, which the supervisor needs to attribute the
    /// delivery and to redeliver it if nothing answered it.
    AttributedQueuedInput { text: String },
    /// A main-session assistant line carrying genuine model output: a `text`
    /// or `tool_use` block, not a thinking-only line and not a `<synthetic>`
    /// notice Claude Code writes itself. The only evidence that queued input
    /// taken into a turn was answered.
    AssistantOutput,
    /// The prompt text of the user line that OPENED the turn whose
    /// `TurnBoundary::Start` follows it in this same stream. Emitted only for
    /// turns a prompt line opens, so a turn resumed by a `tool_result` carries
    /// none.
    ///
    /// The supervisor needs it to answer "whose prompt is this?" for a `Start`
    /// whose queue position it no longer trusts. Everywhere else, position is
    /// the answer and this entry is ignored.
    TurnStartPrompt { text: String },
    /// A provider error banner, classified, as the session log recorded it:
    /// the quota-exceeded banner or a credential failure (`Not logged in ·
    /// Please run /login` and its siblings). Never an `AgentMessage`.
    ///
    /// The provider writes these banners to the log at the same instant it
    /// draws them, whether it draws them as a transcript line or as a modal —
    /// so this is the one error signal that does not depend on how the CLI
    /// chose to render the halt, and the only one that survives the CLI
    /// parking itself and going silent. The tailer only reads what was written
    /// after it opened the log, so it is never a resume replay.
    ///
    /// A quota banner carries the reset time, which is what the control plane
    /// turns into `retry_not_before`. Errors reconstructed from anywhere else
    /// have to guess at that or go without.
    ErrorBanner {
        error: AgentError,
        /// The log line's own time. `None` when the line carries none.
        logged_at: Option<std::time::SystemTime>,
    },
}

/// Edge of a main-session turn, derived from a before/after snapshot of the
/// tailer's turn-in-progress flag around each parsed line — not hardcoded to
/// any one of the lines that can flip it, so a future new terminal/starting
/// line shape is picked up for free.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnBoundary {
    /// The flag flipped false → true: a fresh top-level turn began.
    Start,
    /// The flag flipped true → false: the turn ended (completed or abandoned).
    End,
}

/// Reads structured session data from an adapter's log files.
/// Methods perform synchronous I/O and belong on a blocking worker.
/// Notification gating and timed fallback reads limit repeated disk reads.
pub trait SessionTailer: Send {
    /// First record belonging to a prompt after a transcript interrupt.
    fn take_reset_boundary(&mut self) -> Option<usize> {
        None
    }
    fn worker(&mut self) -> Option<&mut tailer_worker::AsyncSessionTailer> {
        None
    }
    /// The outer None follows supervisor epoch bookkeeping.
    /// Some carries a per-record transcript epoch from an async tailer.
    fn stamped_poll(&mut self, force: bool) -> Vec<(TailerEntry, Option<Option<u64>>)> {
        let entries = if force { self.flush() } else { self.poll() };
        entries.into_iter().map(|entry| (entry, None)).collect()
    }
    fn poll(&mut self) -> Vec<TailerEntry>;
    /// Unconditional read — bypasses the notify gate.
    /// Used for final flush before shutdown.
    fn flush(&mut self) -> Vec<TailerEntry>;
    /// Force-emit any pending `SubagentRun` entries for subagents that have
    /// observed at least one assistant turn but never reached `stop_reason: "end_turn"`.
    /// Called by the supervisor when the parent's screen state transitions
    /// out of `Working(Subagent(_))` — the parent's TUI is the authoritative
    /// "subagent finished" oracle, since some Claude CLI versions write the
    /// final assistant turn with `stop_reason: null` and never update it.
    ///
    /// `terminal` is `false` for the screen-transition call (defer subagents
    /// still mid-`tool_use`, whose `end_turn` turn is racing the flush) and
    /// `true` for the final shutdown call (finalize everything, including a
    /// lingering `tool_use` that will never receive a further turn).
    fn force_finalize_subagents(&mut self, terminal: bool) -> Vec<TailerEntry> {
        let _ = terminal;
        Vec::new()
    }
    /// Drain native wait-loop corrections observed since the last call. The
    /// supervisor applies them where it holds the PTY; adapters whose wait
    /// surfaces are corrected elsewhere (Codex does it inside its own protocol
    /// loop) return nothing.
    fn take_wait_decisions(&mut self) -> Vec<crate::adapter::wait_observer::WaitDecision> {
        Vec::new()
    }
    /// Return the CLI session ID once known. The ID may not be available
    /// immediately — e.g., for Claude it appears when the JSONL file is created.
    /// Takes `&mut self` because the implementation may need to discover the
    /// session file on disk before it can return the ID.
    fn session_id(&mut self) -> Option<String> {
        None
    }

    /// Whether the agent's current turn is still in progress according to the
    /// session log — i.e. the model owes more output (a tool call or a
    /// continuation) without any new user input. The supervisor consults this
    /// to avoid emitting a spurious `Idle` during a long model-generation gap
    /// (large context / extended thinking) where the screen shows no spinner
    /// for longer than the idle threshold even though the agent is still
    /// working. Defaults to `false` for tailers that don't track turn state
    /// (codex / opencode / mock), preserving their existing idle behaviour.
    fn turn_in_progress(&self) -> bool {
        false
    }

    /// Clear any "turn in progress" state. Called by the supervisor on
    /// interrupt: the in-flight turn is abandoned and may never receive a
    /// terminal log entry, so the tailer must not keep reporting the turn as
    /// in progress (which would otherwise block `Idle`). Default no-op.
    fn reset_turn_state(&mut self) {}
}

/// Declarative prompt match (substring on a single line).
#[derive(Debug, Clone)]
pub struct PromptPattern {
    pub line_substring: String,
}

#[derive(Debug, Clone, Default)]
pub struct AdapterCapabilities {
    pub supports_context_length: bool,
    pub supports_messages: bool,
    /// Whether this adapter has a native compiler for a non-empty command
    /// policy. Capability discovery is advisory; `configure_guardrails` is the
    /// fail-closed enforcement point.
    pub supports_guardrails: bool,
}

/// A dialog that may appear during agent startup, with auto-navigation.
/// The supervisor checks these against screen content while the agent is in
/// the `Starting` state and writes the response bytes to the PTY on match.
#[derive(Debug, Clone)]
pub struct DialogHandler {
    /// All substrings must be present in screen content to trigger.
    pub detect: Vec<&'static str>,
    /// Consecutive non-empty lines of the LIVE dialog region (see
    /// [`DialogHandler::live_region`]), each matched as a line PREFIX after
    /// stripping leading whitespace and one box-drawing or pointer glyph.
    ///
    /// If an anchor begins with the selection marker `❯`, the anchors
    /// instead describe the exact tail of the live region, preserving the
    /// pointer and joining wrapped rows at whitespace boundaries. This makes
    /// opposite selection states mutually exclusive, even with scrollback.
    ///
    /// Two things `detect` cannot do, and an auto-answered dialog needs both:
    ///
    /// 1. Tell a phrase in the live prompt from the same phrase in transcript
    ///    scrollback. The region bound handles that.
    /// 2. Tell a phrase Claude itself drew from a phrase sitting in the
    ///    command text Claude is asking about. The box renders an arbitrary
    ///    command body inside the same rule, so a substring test lets the
    ///    command spoof the very line that identifies the prompt. Requiring a
    ///    line prefix, and requiring the anchors to be adjacent, pins the
    ///    anchor to the dialog's own structure instead.
    pub live_lines: Vec<&'static str>,
    /// When set, the screen's footer must contain this substring: the last
    /// non-empty row, or up to [`FOOTER_MAX_ROWS`] trailing rows joined when a
    /// narrow PTY wraps the footer (see [`DialogHandler::footer_contains`]).
    pub last_line: Option<&'static str>,
    /// Bytes to write to PTY when detected (e.g., `b"\r"` for Enter).
    pub response: &'static [u8],
    /// Human label for tracing/logging.
    pub label: &'static str,
    /// The state this dialog's presence proves, raised alongside the keystroke.
    ///
    /// Most dialogs are navigation and set this to `None`. It exists for the
    /// ones whose appearance IS a fact about the session — the rate-limit modal
    /// is raised for exactly one reason, and the CLI parks after it is answered,
    /// so nothing downstream will ever see that fact in the PTY stream. A
    /// handler that knows has to say so itself.
    ///
    /// The supervisor supplies `provider_code` and `message`; a handler names
    /// the kind only.
    pub error: Option<crate::types::AgentErrorKind>,
}

/// Fallback height of the live region when the screen carries no rule.
const LIVE_REGION_FALLBACK_LINES: usize = 16;

/// Most rows of one `│` gutter run joined into a logical line: a wrapped
/// reason sentence at a narrow width, never a whole command body.
const GUTTER_RUN_MAX_ROWS: usize = 4;

/// Most trailing rows a wrapped footer spans. Claude's longest one,
/// `Esc to cancel · Tab to amend · ctrl+x ctrl+k twice to stop background
/// agents`, takes three rows at a phone-sized terminal viewer.
pub(crate) const FOOTER_MAX_ROWS: usize = 3;

/// Minimum run of box-drawing characters that counts as a rule.
const RULE_MIN_LEN: usize = 8;

impl DialogHandler {
    pub fn matches(&self, lowercase_screen: &str) -> bool {
        debug_assert!(
            !self.detect.is_empty() || !self.live_lines.is_empty() || self.last_line.is_some(),
            "dialog handler {} has no anchors and would match every screen",
            self.label
        );
        self.detect
            .iter()
            .all(|anchor| lowercase_screen.contains(anchor))
            && self
                .last_line
                .is_none_or(|anchor| Self::footer_contains(lowercase_screen, anchor))
            && (self.live_lines.is_empty() || {
                let region = Self::live_region(lowercase_screen);
                if self.live_lines.iter().any(|anchor| anchor.starts_with('❯')) {
                    Self::has_selected_tail(&region, &self.live_lines)
                } else {
                    Self::has_adjacent_lines(&region, &self.live_lines)
                }
            })
    }

    /// Whether the footer at the bottom of `screen` contains `anchor`.
    ///
    /// The terminal viewer resizes the agent's PTY to its own width, so a
    /// footer can wrap and leave only its tail on the last row. Each suffix of
    /// the last [`FOOTER_MAX_ROWS`] non-empty rows is tried, joined with single
    /// spaces, shortest first. The anchor therefore still has to reach the
    /// bottom of the screen, just not on a single row.
    pub(crate) fn footer_contains(screen: &str, anchor: &str) -> bool {
        let tail: Vec<&str> = screen
            .lines()
            .rev()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .take(FOOTER_MAX_ROWS)
            .collect();
        (1..=tail.len()).any(|rows| {
            let mut joined: Vec<&str> = tail[..rows].to_vec();
            joined.reverse();
            joined.join(" ").contains(anchor)
        })
    }

    /// Match all anchors at the bottom of the live region, including the
    /// pointer. Consume whole rows from the bottom so a matching substring
    /// in historical text or the middle of a row cannot authorize a response.
    fn has_selected_tail(region: &str, anchors: &[&str]) -> bool {
        let expected: Vec<&str> = anchors
            .iter()
            .flat_map(|anchor| anchor.split_whitespace())
            .collect();
        let mut remaining = expected.as_slice();
        for row in region.lines().rev() {
            let words: Vec<&str> = row.split_whitespace().collect();
            if !remaining.ends_with(&words) {
                return false;
            }
            remaining = &remaining[..remaining.len() - words.len()];
            if remaining.is_empty() {
                return true;
            }
        }
        false
    }

    /// Whether `anchors` match consecutive logical lines of `region` (see
    /// [`DialogHandler::logical_lines`]), each as a line prefix once the
    /// line's leading glyph is stripped.
    fn has_adjacent_lines(region: &str, anchors: &[&str]) -> bool {
        let lines = Self::logical_lines(region);
        lines.windows(anchors.len()).any(|window| {
            window
                .iter()
                .zip(anchors)
                .all(|((line, _), anchor)| line.starts_with(anchor))
        })
    }

    /// The non-empty rows of `region` with their glyphs stripped, where a run
    /// of `│`-prefixed rows is ONE line. Each line says whether it came from
    /// the gutter.
    ///
    /// Claude draws a reason or command inside a `│` gutter and repeats the
    /// gutter on every row it wraps onto, so a narrow PTY splits one sentence
    /// over several rows (the terminal viewer resizes the agent's PTY to its
    /// own width). Joining the run lets the reason still sit directly above
    /// the question. The run stops at any row without the gutter, so the
    /// boundary rows that keep a command away from the question
    /// (`Run shell command`, the dashed `╌` rule) still separate them. A run
    /// longer than [`GUTTER_RUN_MAX_ROWS`] is split, so a long command body
    /// cannot become one line.
    pub(crate) fn logical_lines(region: &str) -> Vec<(String, bool)> {
        let mut lines: Vec<(String, bool)> = Vec::new();
        let mut run_rows = 0usize;
        for row in region.lines() {
            let in_gutter = row.trim_start().starts_with('\u{2502}');
            let text = Self::strip_line_glyph(row);
            if text.is_empty() {
                run_rows = 0;
                continue;
            }
            match lines.last_mut() {
                Some((last, _)) if in_gutter && run_rows > 0 && run_rows < GUTTER_RUN_MAX_ROWS => {
                    last.push(' ');
                    last.push_str(&text);
                    run_rows += 1;
                }
                _ => {
                    lines.push((text, in_gutter));
                    run_rows = usize::from(in_gutter);
                }
            }
        }
        lines
    }

    /// A dialog line without its leading indent and box/pointer glyph: the
    /// text Claude actually wrote on that row. `   \u{2502} run shell command`
    /// becomes `run shell command`.
    pub(crate) fn strip_line_glyph(line: &str) -> String {
        let trimmed = line.trim();
        let rest = trimmed
            .strip_prefix(|c: char| {
                matches!(
                    c,
                    '\u{2502}' | '\u{276f}' | '\u{2022}' | '\u{25cf}' | '\u{23fa}'
                )
            })
            .unwrap_or(trimmed);
        rest.trim().to_string()
    }

    /// The lines a live dialog occupies: everything below the last rule, up to
    /// and including the last non-empty line.
    ///
    /// A TUI dialog is drawn under a full-width rule, which bounds it exactly
    /// and for free — no guess about how far above the footer a given line
    /// sits, and no sensitivity to a long path wrapping over several rows. A
    /// screen with no rule at all falls back to the last
    /// `LIVE_REGION_FALLBACK_LINES`, which is wider than any dialog we answer
    /// (the recorded permission prompt is 13 rows) and still far short of the
    /// transcript.
    pub(crate) fn live_region(lowercase_screen: &str) -> String {
        let lines: Vec<&str> = lowercase_screen.lines().collect();
        let Some(end) = lines.iter().rposition(|line| !line.trim().is_empty()) else {
            return String::new();
        };
        let start = lines[..=end]
            .iter()
            .rposition(|line| Self::is_rule(line))
            .map(|idx| idx + 1)
            .unwrap_or_else(|| (end + 1).saturating_sub(LIVE_REGION_FALLBACK_LINES));
        // A rule as the last non-empty line leaves an empty region; `start`
        // may then exceed `end`, which would panic the slice.
        if start > end {
            return String::new();
        }
        lines[start..=end].join("\n")
    }

    /// Whether `line` is a horizontal rule: box-drawing characters and nothing
    /// else, long enough not to be a stray glyph in prose.
    fn is_rule(line: &str) -> bool {
        let trimmed = line.trim();
        trimmed.chars().count() >= RULE_MIN_LEN
            && trimmed.chars().all(|c| matches!(c, '─' | '━' | '═'))
    }
}

/// How to interrupt a running CLI session.
#[derive(Debug, Clone, Copy)]
pub enum InterruptMethod {
    /// Send ETX / Ctrl-C style interrupt on the PTY.
    PtyInterrupt,
    /// Send POSIX signal to process group.
    ProcessSignal(nix::sys::signal::Signal),
    /// Write an exact byte sequence to the PTY (e.g. a single ESC). No
    /// Ctrl-C is sent; no `clear_input_sequence` follow-up is performed.
    /// Used by the Claude adapter, which queues the next user message in
    /// the TUI input field before the interrupt, then sends ESC to cancel
    /// the running turn while preserving the queued text.
    CustomBytes(&'static [u8]),
}

/// How to stop the agent gracefully.
#[derive(Debug, Clone)]
pub enum StopMethod {
    Signal(nix::sys::signal::Signal),
    /// Literal bytes sent to PTY before signal fallback.
    QuitSequence(String),
}

/// How the engine should spawn and supervise this adapter.
#[derive(Debug, Clone)]
pub enum SpawnMode {
    /// PTY allocation, screen parsing, run_supervisor.
    Pty,
    /// Headless HTTP server. Engine spawns the process group, scans output
    /// for a listen URL, polls a health endpoint, then hands control to
    /// run_http_supervisor.
    Http {
        /// Regex matched on stdout/stderr to recover the listen URL.
        /// Capture group 1 must yield `http://host:port`.
        listen_url_pattern: &'static str,
        /// HTTP path probed after spawn to confirm readiness.
        health_path: &'static str,
    },
}

/// One MCP request header whose value reaches the CLI through its environment.
///
/// Header values are bearers: the per-agent proxy token, or the control
/// plane's session JWT when no proxy started. Adapter config files under
/// `<repos>/runtime/<id>/` are readable by any container an agent starts
/// through docker, so the files carry only the variable name and the engine
/// puts the value into the CLI's launch environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpHeaderEnv {
    pub server: String,
    pub header: String,
    /// `UNC_MCP_HEADER_<n>`.
    pub env: String,
    pub value: crate::kbs::SecretString,
}

/// Every header of every server, numbered `UNC_MCP_HEADER_<n>` in server then
/// header-name order. Adapters write the names and the engine sets the values,
/// both through here, so the two always agree.
pub fn mcp_header_env(config: &McpConfig) -> Vec<McpHeaderEnv> {
    let mut servers: Vec<_> = config.servers.iter().collect();
    servers.sort_by(|a, b| a.0.cmp(b.0));
    let mut out = Vec::new();
    for (server, entry) in servers {
        let mut headers: Vec<_> = entry.headers.iter().collect();
        headers.sort_by(|a, b| a.0.cmp(b.0));
        for (header, value) in headers {
            out.push(McpHeaderEnv {
                server: server.clone(),
                header: header.clone(),
                env: format!("UNC_MCP_HEADER_{}", out.len()),
                value: value.clone().into(),
            });
        }
    }
    out
}

/// `config` with every header value replaced by `reference(<env name>)`, the
/// provider's syntax for "read this from the environment".
pub fn mcp_config_with_header_refs(
    config: &McpConfig,
    reference: impl Fn(&str) -> String,
) -> McpConfig {
    let mut out = config.clone();
    for header in mcp_header_env(config) {
        if let Some(value) = out
            .servers
            .get_mut(&header.server)
            .and_then(|entry| entry.headers.get_mut(&header.header))
        {
            *value = reference(&header.env);
        }
    }
    out
}

#[async_trait]
pub trait Adapter: Send + Sync {
    fn name(&self) -> &str;

    fn capabilities(&self) -> AdapterCapabilities;

    /// Warm the runtime-owned unc endpoint before launching this CLI.
    fn requires_unc_prewarm(&self) -> bool {
        false
    }

    /// Validate adapter-specific spawn invariants before the engine reserves
    /// an agent id or starts any slow work. The default accepts every config;
    /// adapters use this to reject CLI arguments that would collide with
    /// runtime-owned policy/configuration flags.
    fn validate_spawn_config(&self, _config: &SpawnConfig) -> Result<()> {
        Ok(())
    }

    /// Discriminator between PTY-based (default) and HTTP-server-based adapters.
    /// The engine inspects this immediately after the pre-spawn pipeline and
    /// routes to the appropriate supervisor.
    fn spawn_mode(&self) -> SpawnMode {
        SpawnMode::Pty
    }

    /// Write MCP config to `scratch_dir` (a per-agent temp directory).
    async fn configure_mcp(&self, scratch_dir: &Path, config: &McpConfig) -> Result<()>;

    /// Materialise provider-native command guardrails before command/session
    /// construction. Implementations may write only adapter-owned files and
    /// must replace them atomically. The default accepts an empty policy and
    /// fails closed for every non-empty policy.
    async fn configure_guardrails(
        &self,
        _scratch_dir: &Path,
        _working_dir: &Path,
        policy: &GuardrailPolicy,
    ) -> Result<()> {
        if policy.is_empty() {
            Ok(())
        } else {
            Err(AdapterError::Other(format!(
                "adapter {} does not support command guardrails",
                self.name()
            ))
            .into())
        }
    }

    /// Write system context to `scratch_dir` via adapter-native mechanism.
    /// Called before spawn when `initial_prompt` is provided.
    async fn configure_system_context(&self, _scratch_dir: &Path, _prompt: &str) -> Result<()> {
        Ok(())
    }

    /// Write adapter-specific config files to the agent's working directory.
    /// Called before spawn. Default is a no-op.
    async fn configure_working_dir(&self, _working_dir: &Path) -> Result<()> {
        Ok(())
    }

    /// Merge project harness settings into the per-spawn scratch config.
    async fn configure_harness_settings(
        &self,
        _scratch_dir: &Path,
        _config: &SpawnConfig,
    ) -> Result<()> {
        Ok(())
    }

    /// Write adapter config that lives **outside** the agent's working
    /// directory, in the CLI's own host-level config. Called before spawn.
    /// Default is a no-op.
    ///
    /// The name states the blast radius, which is why this is separate from
    /// [`Adapter::configure_working_dir`]: that hook's contract is that it
    /// only ever touches the agent's working dir, so the operator's own
    /// interactive CLI is untouched. This one is for the cases where the
    /// provider reads a setting from nowhere else — the Claude adapter uses
    /// it to turn off the git diff sidebar, whose key lives in Claude's
    /// global config and in no settings tier.
    ///
    /// Takes the [`SpawnConfig`] because config-file *location* can itself be
    /// moved by the launch environment: `spawn.env` reaches the child
    /// verbatim, so a `CLAUDE_CONFIG_DIR` set there points the CLI at a
    /// different file than this process's own environment names.
    async fn configure_host_config(&self, _config: &SpawnConfig) -> Result<()> {
        Ok(())
    }

    /// Build the CLI command. `scratch_dir` contains config files written by
    /// `configure_mcp` / `configure_system_context` — reference via absolute paths.
    /// When `session_id` is `Some`, the adapter should resume the given session
    /// instead of starting a fresh one.
    fn build_command(
        &self,
        config: &SpawnConfig,
        scratch_dir: &Path,
        session_id: Option<&str>,
    ) -> (String, Vec<String>);

    /// Adapter-supplied env vars merged on top of `SpawnConfig.env` at spawn
    /// time. Used by HTTP-mode adapters that need to point the child at the
    /// per-agent scratch_dir (e.g. opencode's `OPENCODE_CONFIG_DIR`).
    /// Default: empty.
    fn build_env(&self, _config: &SpawnConfig, _scratch_dir: &Path) -> Vec<(String, String)> {
        Vec::new()
    }

    /// The environment value for one MCP header, see [`McpHeaderEnv`]. The
    /// default is the raw header value; an adapter whose CLI substitutes the
    /// variable into its config text before parsing encodes it for that text.
    fn mcp_header_env_value(&self, value: &str) -> String {
        value.to_string()
    }

    fn prompt_patterns(&self) -> Vec<PromptPattern>;

    // format_initial_input removed — system context is injected via
    // configure_system_context before spawn, not typed into the REPL.

    fn format_input(&self, text: &str) -> String;

    /// Format text without the keystroke that submits it. Confirmation-aware
    /// supervisors use this to observe ownership before sending Enter.
    fn format_unsubmitted_input(&self, text: &str) -> String {
        self.format_input(text)
    }

    /// Whether the supervisor should send `\r` separately after a delay.
    fn needs_deferred_enter(&self, _text: &str) -> bool {
        false
    }

    /// Command-line substring that identifies a CLI-owned background shell
    /// among the CLI process's direct children. While such a child runs, the
    /// supervisor never reports the agent `Idle`, whatever the screen shows.
    fn background_shell_marker(&self) -> Option<&'static str> {
        None
    }

    /// Whether the supervisor should check (after a short delay) that the input
    /// was actually submitted and is no longer sitting in the input field.
    /// Only meaningful for adapters with a visible typed-input area (Claude).
    fn needs_enter_confirmation(&self) -> bool {
        false
    }

    /// The literal input that makes this PTY adapter's CLI compact its own
    /// conversation history, if it has one. `None` — the default — means the
    /// supervisor rejects `CompactAgent`. HTTP-mode adapters ignore this and
    /// compact through their protocol instead.
    fn compact_input(&self) -> Option<&'static str> {
        None
    }

    fn interrupt_method(&self) -> InterruptMethod;

    /// Whether, after an `InterruptMethod::CustomBytes` interrupt, the supervisor
    /// should re-check the input field and resubmit any message the CLI knocked
    /// back into it. Claude's ESC-only interrupt cancels the running turn, but
    /// when the agent was *idle* the just-submitted message becomes that turn —
    /// ESC then cancels it and restores its text to the input field, unsent.
    /// Polling `composer_state()` and pressing `\r` resubmits it. When the agent
    /// was mid-turn the message was queued (field already empty), so the re-check
    /// is a no-op. Only meaningful for adapters with a visible typed-input area.
    fn resubmit_input_after_interrupt(&self) -> bool {
        false
    }

    /// Bytes to send shortly after an interrupt to drain any text left in
    /// the agent's input field. Without this, text that was typed but not
    /// yet submitted (or restored to the input field by the CLI on Ctrl-C)
    /// prevents `is_idle` from firing and the supervisor gets stuck in the
    /// Working state. Returning `None` skips the clear step.
    fn clear_input_sequence(&self) -> Option<&'static [u8]> {
        None
    }

    /// Bytes that clear the current prompt/composer line, used to recover when
    /// an auto-sent dialog response (see `startup_dialogs`/`runtime_dialogs`)
    /// leaks into the input field instead of being consumed by the dialog. The
    /// supervisor sends this after it observes the auto-answer sitting in the
    /// composer. Distinct from `clear_input_sequence` (the post-interrupt drain,
    /// which for some adapters is subsumed by the interrupt keystroke itself):
    /// no interrupt is involved here, so a plain line-kill is required.
    /// Returning `None` disables leak recovery for this adapter.
    fn clear_prompt_sequence(&self) -> Option<&'static [u8]> {
        None
    }

    fn stop_method(&self) -> StopMethod;

    /// Optional line prefix that marks the start of an assistant response.
    /// E.g. `"⏺"` for Claude Code. `None` disables message extraction.
    /// When `None`, message parsing is disabled for this adapter.
    fn response_marker(&self) -> Option<String> {
        None
    }

    /// Return the screen parser for this adapter. The detector delegates
    /// all screen interpretation to this parser.
    fn screen_parser(&self) -> Box<dyn ScreenParser>;

    /// Dialogs that may appear during CLI startup. The supervisor auto-navigates
    /// these while the agent is in the `Starting` state.
    fn startup_dialogs(&self, _git_backed: bool) -> Vec<DialogHandler> {
        vec![]
    }

    /// Dialogs that may appear at any point during the session (e.g. rate-limit
    /// options). The supervisor checks these on every PTY output, not just
    /// during startup.
    fn runtime_dialogs(&self) -> Vec<DialogHandler> {
        vec![]
    }

    /// Create a structured session tailer for JSONL/log-based message extraction.
    /// Returns `None` for adapters that don't support it.
    /// When `resume_session_id` is `Some`, the tailer should skip past existing
    /// content and only emit new entries.
    fn create_session_tailer(
        &self,
        _working_dir: &Path,
        _resume_session_id: Option<&str>,
    ) -> Option<Box<dyn SessionTailer>> {
        None
    }

    /// Whether this adapter's session tailer reports every human-gated error
    /// its screen parser recognises, so a resumed session can wait for the log
    /// instead of trusting a repainted banner.
    fn session_log_reports_human_gated_errors(&self) -> bool {
        false
    }

    /// Optional post-readiness driver for HTTP-mode adapters. Called by
    /// `run_http_supervisor` once the child has passed its health probe.
    /// The protocol owns session creation, event consumption, input dispatch,
    /// and Signal emission. Returns when the agent should be shut down
    /// (Stop received, child exited, or protocol-level error).
    ///
    /// `None` (default) → supervisor falls through to an idle wait-for-Stop loop.
    fn http_protocol(&self) -> Option<Arc<dyn HttpProtocol>> {
        None
    }
}

#[async_trait]
pub trait HttpProtocol: Send + Sync {
    async fn run(&self, ctx: HttpProtocolCtx);

    /// Child exit cancels provider I/O. Overrides may flush protocol-local
    /// buffers before returning; the supervisor bounds this cleanup.
    async fn run_until_exit(
        &self,
        ctx: HttpProtocolCtx,
        mut child_exited: tokio::sync::oneshot::Receiver<()>,
    ) {
        tokio::select! {
            biased;
            _ = &mut child_exited => {},
            () = self.run(ctx) => {},
        }
    }
}

/// Adapter-specific screen interpretation. The detector calls these methods
/// to understand what's on the virtual terminal screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComposerState {
    Absent,
    Empty,
    Text(String, ComposerGeometry),
}

/// What the renderer had to do to fit the composer's text on screen.
///
/// The composer is a picture of the text, and a picture breaks lines where the
/// text does not. Only the parser can tell the two apart, because only it sees
/// the cells: a break is FORCED when the next line's first glyph could not have
/// fit at the end of this one. Everything reading composer text back against a
/// delivery needs that distinction, so it travels with the text.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ComposerGeometry {
    /// One flag per line of the accompanying text: was the break that ends this
    /// line forced by the right margin? The last line is always `false` — it
    /// ends because the text ended.
    forced_breaks: Vec<bool>,
}

impl ComposerGeometry {
    pub fn new(forced_breaks: Vec<bool>) -> Self {
        Self { forced_breaks }
    }

    /// Geometry for a parser that cannot measure its own composer. No break is
    /// forced, so nothing may claim a line break the delivery does not have.
    pub fn unmeasured() -> Self {
        Self::default()
    }

    /// Whether the break ending line `index` was forced by the right margin.
    pub fn break_is_forced(&self, index: usize) -> bool {
        self.forced_breaks.get(index).copied().unwrap_or(false)
    }
}

pub trait ScreenParser: Send + Sync {
    /// Render the vt100 screen to text, with adapter-specific cleanup that
    /// requires inspecting cell attributes (which `screen.contents()` drops).
    /// Default: plain `screen.contents()`.
    ///
    /// Used by the detector before passing text to other parser methods.
    fn sanitize_screen(&self, screen: &vt100::Screen) -> String {
        screen.contents()
    }

    /// Extract the content area from the full screen text.
    /// Should strip input areas, status bars, and other chrome.
    /// Default: return the full screen as-is.
    fn extract_content(&self, screen: &str) -> String {
        screen.to_string()
    }

    /// Given the content area text, check if the agent is idle.
    fn is_idle(&self, content: &str) -> bool;

    /// [`Self::is_idle`] without the hold a human-gated error banner places on
    /// it: whether the CLI's composer is up and nothing is running. A resumed
    /// session repaints its old transcript, banner included, above a composer
    /// that already accepts input.
    /// Default: [`Self::is_idle`] (the parser places no such hold).
    fn is_idle_past_error_hold(&self, content: &str) -> bool {
        self.is_idle(content)
    }

    /// Given a line from the content diff, classify it as an error (if applicable).
    fn classify_error(&self, line: &str) -> Option<AgentError>;

    /// Given the content area text, extract all response blocks.
    /// Returns a list of response text blocks in screen order.
    /// Each block is the text of one `⏺`-style response, excluding tool calls,
    /// UI chrome, and spinner noise.
    fn extract_responses(&self, content: &str) -> Vec<String>;

    /// Whether the latest assistant response block on screen belongs to the
    /// current turn — i.e. no *submitted* user-input line appears after it. A
    /// block that sits above a later user message is from a prior turn and must
    /// not drive new-response detection or preview-delta emission.
    /// Default: `true` (no turn boundary known).
    fn latest_response_is_current_turn(&self, _content: &str) -> bool {
        true
    }

    /// Given the content area lines (when no response marker is visible),
    /// return cleaned lines that might continue a previous response.
    /// Used for optimistic continuation when the marker scrolled off screen.
    fn clean_content_lines(&self, content: &str) -> Vec<String>;

    /// Classify a response-marker line (text after `⏺` prefix).
    /// Returns `Some(activity)` for tool calls / subagents / MCP calls,
    /// or `None` for regular assistant text.
    fn classify_tool_call(&self, _text: &str) -> Option<WorkingActivity> {
        None
    }

    /// Classify a response-marker line with context.
    ///
    /// Most parsers only need the current line and can ignore context.
    /// Adapters that need line context can override this and return richer
    /// activity when a line-local classifier is insufficient.
    fn classify_tool_call_with_context(
        &self,
        _lines: &[&str],
        _line_idx: usize,
        text: &str,
    ) -> Option<WorkingActivity> {
        self.classify_tool_call(text)
    }

    /// Stable identity for a marker-prefixed activity line across cosmetic
    /// repaints. The detector uses this to keep tracking the live row while a
    /// provider temporarily removes its marker glyph.
    ///
    /// Most provider activity titles are stable, so exact text is the safe
    /// default. Parsers may remove provider-owned volatile chrome such as an
    /// elapsed timer, but must preserve the activity's semantic text.
    fn activity_line_identity<'a>(&self, text: &'a str) -> Cow<'a, str> {
        Cow::Borrowed(text.trim())
    }

    /// Detect an AskUserQuestion dialog on screen and parse the active question.
    /// Returns `Some(questions)` when the dialog is visible, `None` otherwise.
    /// The returned vec contains only the currently visible question with its options.
    fn detect_ask_user(&self, _screen: &str) -> Option<Vec<UserQuestion>> {
        None
    }

    /// Count the number of question tabs in an AskUserQuestion dialog.
    /// Returns 0 if no dialog is detected.
    fn count_ask_user_tabs(&self, _screen: &str) -> usize {
        0
    }

    /// Classify the live editable composer from the terminal cell grid.
    /// Transcript prompts and dialog selectors must return `Absent`.
    fn composer_state(&self, _screen: &vt100::Screen) -> ComposerState {
        ComposerState::Absent
    }

    /// Detect whether the agent is compacting its conversation history.
    /// Returns `true` when a "Compacting conversation…" spinner is visible.
    fn detect_compacting(&self, _screen: &str) -> bool {
        false
    }

    /// Detect a provider-side transient retry in progress (e.g. Claude Code's
    /// `✻ API error · Retrying … · attempt 7/10` spinner). Returns the parsed
    /// `WorkingActivity::Retrying` so the agent reports as *working* (not idle,
    /// not terminally errored) while the harness auto-retries. Default `None`.
    fn detect_retrying(&self, _screen: &str) -> Option<WorkingActivity> {
        None
    }

    /// Detect a session feedback prompt on screen (e.g., "How is Claude doing?").
    /// Returns `Some(FeedbackRequest)` when the prompt is visible.
    fn detect_feedback_request(&self, _screen: &str) -> Option<FeedbackRequest> {
        None
    }

    /// Returns true when background tasks are running (e.g. Claude's "⏵ … to manage" indicator).
    fn detect_background_tasks(&self, _screen: &str) -> bool {
        false
    }

    /// Returns true when a backgrounded *agent* is still running (e.g. Claude's
    /// "Waiting for N background agents to finish" line). Separate from
    /// [`ScreenParser::detect_background_tasks`] because a backgrounded agent
    /// does not raise the "↓ to manage" indicator that shells and monitors do,
    /// so a caller that needs "is this session busy but quiet?" has to ask both.
    fn detect_background_agent(&self, _screen: &str) -> bool {
        false
    }

    /// A one-line summary of a permission prompt live at the bottom of the
    /// screen, or `None` when none is. Consulted only by the turn-stall
    /// watchdog, after every runtime dialog handler has had its chance: a
    /// prompt still on screen 120 s later is one the runtime deliberately does
    /// not answer, and the agent is blocked on a human rather than wedged.
    fn pending_permission_prompt(&self, _screen: &str) -> Option<String> {
        None
    }

    /// Whether the most recent error line visible in `content` is stale
    /// scrollback rather than the live state. True when the agent produced
    /// legitimate output *after* the error line (a response/tool-call bullet, or
    /// an active spinner), i.e. it has resumed working and the error must not be
    /// reported as the current state. Covers every error kind
    /// (`classify_error`), not just quota banners. Default: `false`.
    fn error_banner_is_stale(&self, _content: &str) -> bool {
        false
    }

    /// Whether the most recent error line is still the live state. This is the
    /// inverse of staleness only when an error banner is actually present;
    /// content with no error returns `false`. The detector uses this to keep an
    /// older response discovered in the same repaint from clearing a newer
    /// error. Default: `false`.
    fn has_live_error_banner(&self, _content: &str) -> bool {
        false
    }

    /// Whether the full sanitized `screen` carries the CLI's own live
    /// "signed out" chrome (Claude's `Not logged in · Run /login` footer).
    /// The chrome is repainted by the running process, so it proves that a
    /// credential banner on screen describes the current state rather than
    /// a resume replay. It is never an error by itself. Default: `false`.
    fn live_auth_footer(&self, _screen: &str) -> bool {
        false
    }

    /// Whether a **live** quota-exceeded banner is currently on screen — i.e.
    /// the newest error line is a `QuotaExceeded` banner AND it is not stale
    /// scrollback (`error_banner_is_stale` is `false`). Returns the parsed
    /// `QuotaExceeded(reset_time)` together with the exact banner line when so,
    /// else `None`. The detector uses the line identity to keep a time-only
    /// reset tied to its original occurrence across repaints.
    ///
    /// The detector uses this so a settled, empty-prompt screen that still shows
    /// a current quota block is reported as `Errored(QuotaExceeded)` rather than
    /// idled: a quota halt is a *block until reset*, not idleness. A stale banner
    /// (work resumed after it) or any other error kind returns `None`.
    /// Default: `None`.
    fn live_quota_banner(&self, _content: &str) -> Option<(AgentError, String)> {
        None
    }
}

/// Production adapters (control plane / WebSocket): **`claude`**, **`codex`**, **`opencode`** (ASCII case-insensitive).
///
/// **`mock`** is accepted only for local development and automated tests (bash-backed). It is **not** a valid
/// `adapter_type` on the wire — see control-plane Zod schemas.
pub fn adapter_by_name(name: &str) -> Result<std::sync::Arc<dyn Adapter>> {
    if name.eq_ignore_ascii_case("mock") {
        return Ok(std::sync::Arc::new(MockAdapter));
    }
    if name.eq_ignore_ascii_case("claude") {
        return Ok(std::sync::Arc::new(ClaudeAdapter));
    }
    if name.eq_ignore_ascii_case("codex") {
        return Ok(std::sync::Arc::new(CodexAdapter));
    }
    if name.eq_ignore_ascii_case("opencode") {
        return Ok(std::sync::Arc::new(OpenCodeAdapter));
    }
    Err(crate::types::RuntimeError::Other(format!(
        "unknown adapter: {name} (expected claude, codex, or opencode)"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_server_mcp() -> McpConfig {
        let mut mcp = McpConfig::default();
        mcp.servers.insert(
            "zeta".into(),
            crate::types::McpServerEntry {
                url: "http://127.0.0.1:1/z".into(),
                headers: std::collections::HashMap::from([(
                    "Authorization".into(),
                    "Bearer z".into(),
                )]),
            },
        );
        mcp.servers.insert(
            "alpha".into(),
            crate::types::McpServerEntry {
                url: "http://127.0.0.1:1/a".into(),
                headers: std::collections::HashMap::from([
                    ("X-B".into(), "b".into()),
                    ("Authorization".into(), "Bearer a".into()),
                ]),
            },
        );
        mcp
    }

    #[test]
    fn mcp_header_env_numbers_by_server_then_header() {
        let got: Vec<_> = mcp_header_env(&two_server_mcp())
            .into_iter()
            .map(|h| (h.server, h.header, h.env, h.value.to_string()))
            .collect();
        let row = |s: &str, h: &str, e: &str, v: &str| {
            (s.to_string(), h.to_string(), e.to_string(), v.to_string())
        };
        assert_eq!(
            got,
            vec![
                row("alpha", "Authorization", "UNC_MCP_HEADER_0", "Bearer a"),
                row("alpha", "X-B", "UNC_MCP_HEADER_1", "b"),
                row("zeta", "Authorization", "UNC_MCP_HEADER_2", "Bearer z"),
            ]
        );
    }

    #[test]
    fn mcp_config_with_header_refs_replaces_every_value() {
        let refs = mcp_config_with_header_refs(&two_server_mcp(), |env| format!("<{env}>"));
        assert_eq!(
            refs.servers["alpha"].headers["Authorization"],
            "<UNC_MCP_HEADER_0>"
        );
        assert_eq!(refs.servers["alpha"].headers["X-B"], "<UNC_MCP_HEADER_1>");
        assert_eq!(
            refs.servers["zeta"].headers["Authorization"],
            "<UNC_MCP_HEADER_2>"
        );
        assert_eq!(refs.servers["zeta"].url, "http://127.0.0.1:1/z");
    }

    #[test]
    fn pty_adapters_default_pty() {
        for name in ["mock", "claude"] {
            let a = adapter_by_name(name).expect("known adapter");
            assert!(
                matches!(a.spawn_mode(), SpawnMode::Pty),
                "{name} should default to Pty spawn mode"
            );
        }
    }

    #[test]
    fn http_adapters_use_http_mode() {
        for name in ["opencode", "codex"] {
            let a = adapter_by_name(name).expect("known adapter");
            assert!(
                matches!(a.spawn_mode(), SpawnMode::Http { .. }),
                "{name} should use Http spawn mode"
            );
        }
    }

    #[test]
    fn codex_http_mode_targets_readyz() {
        let a = adapter_by_name("codex").expect("codex adapter");
        match a.spawn_mode() {
            SpawnMode::Http {
                listen_url_pattern,
                health_path,
            } => {
                assert!(
                    listen_url_pattern.contains("readyz"),
                    "expected /readyz banner regex; got {listen_url_pattern}"
                );
                assert_eq!(health_path, "/readyz");
            }
            _ => panic!("codex must be SpawnMode::Http"),
        }
    }

    /// A handler shaped like the dangerous-rm one: the deciding anchor lives
    /// in `live_lines`, so it must be read inside the live dialog box and on
    /// the row Claude itself drew.
    fn region_scoped_handler() -> DialogHandler {
        DialogHandler {
            detect: vec!["do you want to proceed?"],
            live_lines: vec![
                "dangerous rm operation on statically-unresolvable target:",
                "do you want to proceed?",
            ],
            last_line: Some("tab to amend"),
            response: b"1",
            label: "test handler",
            error: None,
        }
    }

    /// The live dialog box, rule included, as the recording draws it.
    const LIVE_DIALOG: &str = "\
────────────────────────────────
 bash command
   │ rm -rf *
   run shell command
 │ dangerous rm operation on statically-unresolvable target: /repo/*
 do you want to proceed?
 ❯ 1. yes
   2. no
 esc to cancel · tab to amend";

    /// The same box with an ordinary ask-rule reason instead of the circuit
    /// breaker's. Identical chrome, and an operator's decision to gate the
    /// command.
    const ASK_RULE_DIALOG: &str = "\
────────────────────────────────
 bash command
   │ git push origin main
   run shell command
 do you want to proceed?
 ❯ 1. yes
   2. no
 esc to cancel · tab to amend";

    #[test]
    fn live_lines_match_inside_the_live_dialog() {
        assert!(region_scoped_handler().matches(LIVE_DIALOG));
    }

    #[test]
    fn live_lines_above_the_rule_do_not_match() {
        // The reason line scrolled into the transcript; the live prompt below
        // the rule is a different dialog. Every whole-screen anchor is
        // satisfied, which is exactly why `detect` alone cannot decide this.
        let screen = format!(
            "● earlier turn\n │ dangerous rm operation on statically-unresolvable target: /repo/*\n\n{ASK_RULE_DIALOG}"
        );
        let handler = region_scoped_handler();
        assert!(
            handler.detect.iter().all(|a| screen.contains(a)),
            "precondition: the whole-screen anchors do match"
        );
        assert!(screen.contains("dangerous rm operation"));
        assert!(!handler.matches(&screen));
    }

    #[test]
    fn ask_rule_dialog_alone_does_not_match() {
        assert!(!region_scoped_handler().matches(ASK_RULE_DIALOG));
    }

    #[test]
    fn live_region_falls_back_to_a_bounded_window_without_a_rule() {
        let filler = "● old output\n".repeat(40);
        let unruled = LIVE_DIALOG.replace("────────────────────────────────\n", "");
        assert!(region_scoped_handler().matches(&format!("{filler}{unruled}")));

        // Same screen, but the whole answered dialog pushed further up than
        // the fallback window reaches, leaving an ask-rule prompt live.
        let stale = format!(
            "{}{}{}{}",
            " │ dangerous rm operation on statically-unresolvable target: /repo/*\n",
            " do you want to proceed?\n",
            filler,
            ASK_RULE_DIALOG.replace("────────────────────────────────\n", "")
        );
        assert!(!region_scoped_handler().matches(&stale));
    }

    #[test]
    fn command_text_cannot_spoof_the_reason_line() {
        // An operator gated `git push` with a `permissions.ask` rule, and the
        // command body carries the circuit breaker's reason phrase. Claude
        // draws that text inside the same box, under the same rule, so it sits
        // squarely in the live region — a substring test would answer it.
        let spoof = "\
────────────────────────────────
 bash command
   │ git push origin main # dangerous rm operation on statically-unresolvable target: /repo/*
   run shell command
 do you want to proceed?
 ❯ 1. yes
   2. no
 esc to cancel · tab to amend";
        let handler = region_scoped_handler();
        assert!(
            DialogHandler::live_region(spoof).contains("dangerous rm operation"),
            "precondition: the phrase IS in the live region"
        );
        assert!(
            !handler.matches(spoof),
            "the command body must not authorize an operator-gated prompt"
        );
    }

    #[test]
    fn a_wrapped_command_line_starting_with_the_reason_still_does_not_match() {
        // The command preview wraps, and each continuation row carries the
        // same `│` glyph, so an attacker who lands the phrase at a row start
        // defeats the prefix test on its own. Adjacency is what holds here:
        // `run shell command` always sits between the command and the
        // question.
        let wrapped = "\
────────────────────────────────
 bash command
   │ git push origin main && echo \"aaaa
   │ dangerous rm operation on statically-unresolvable target: /repo/*
   run shell command
 do you want to proceed?
 ❯ 1. yes
   2. no
 esc to cancel · tab to amend";
        assert!(!region_scoped_handler().matches(wrapped));
    }

    #[test]
    fn strip_line_glyph_removes_indent_and_one_box_glyph() {
        assert_eq!(
            DialogHandler::strip_line_glyph("   │ run shell command"),
            "run shell command"
        );
        assert_eq!(DialogHandler::strip_line_glyph(" ❯ 1. yes"), "1. yes");
        assert_eq!(
            DialogHandler::strip_line_glyph(" do you want to proceed?"),
            "do you want to proceed?"
        );
    }

    #[test]
    fn a_gutter_run_is_one_logical_line_and_stops_at_any_other_row() {
        let region = "\
 header
   \u{2502} first half of a reason
   \u{2502} second half
 Run shell command
   \u{2502} a
   \u{2502} b
   \u{2502} c
   \u{2502} d
   \u{2502} e";
        let lines: Vec<String> = DialogHandler::logical_lines(region)
            .into_iter()
            .map(|(line, _)| line)
            .collect();
        assert_eq!(
            lines,
            [
                "header",
                "first half of a reason second half",
                "Run shell command",
                "a b c d",
                "e",
            ],
            "a run is bounded, so a long command body cannot become one line"
        );
    }

    #[test]
    fn selected_tail_requires_live_pointer_and_complete_rows() {
        let handler = DialogHandler {
            detect: vec![],
            live_lines: vec![
                "no, exit",
                "❯ yes, i trust this folder",
                "enter to confirm · esc to cancel",
            ],
            last_line: Some("enter to confirm · esc to cancel"),
            response: b"\r",
            label: "test selection",
            error: None,
        };
        assert!(handler
            .matches("no, exit\n❯ yes, i trust this\n folder\nenter to confirm · esc to\n cancel"));
        assert!(!handler.matches("❯ yes, i trust this folder\n────────\n❯ no, exit\nyes, i trust this folder\nenter to confirm · esc to cancel"));
        assert!(!handler.matches(
            "quoted no, exit\n❯ yes, i trust this folder\nenter to confirm · esc to cancel"
        ));
        assert!(!handler.matches("no, exit\n❯ yes, i trust this folder and its repository\nenter to confirm · esc to cancel"));
        assert!(!handler.matches(
            "no, exit\n❯ yes, i trust this folder\nenter to confirm · esc to cancel\n────────\n❯"
        ));
    }

    #[test]
    fn a_footer_anchor_may_wrap_but_must_reach_the_bottom() {
        let wrapped = "dialog\n esc to cancel · tab to\n amend · ctrl+x ctrl+k twice\n to stop background agents\n";
        assert!(DialogHandler::footer_contains(wrapped, "tab to amend"));
        assert!(DialogHandler::footer_contains(
            "x\n esc to cancel · tab to amend",
            "tab to amend"
        ));
        // Further up than the footer can wrap: scrollback, not the footer.
        let buried = "tab to amend\nrow one\nrow two\nrow three\n";
        assert!(!DialogHandler::footer_contains(buried, "tab to amend"));
    }

    #[test]
    fn a_rule_as_the_last_line_leaves_an_empty_region() {
        // `start > end` here; the region must come back empty rather than
        // panic on the slice.
        assert!(!region_scoped_handler().matches("● output\n────────────────────────────────"));
    }

    #[test]
    fn empty_live_lines_short_circuit() {
        let handler = DialogHandler {
            detect: vec!["what do you want to do?"],
            live_lines: vec![],
            last_line: None,
            response: b"1",
            label: "rate limit shaped",
            error: None,
        };
        assert!(handler.matches("what do you want to do?\n❯ 1. stop and wait"));
    }

    #[test]
    fn is_rule_ignores_prose_and_short_runs() {
        assert!(DialogHandler::is_rule("────────"));
        assert!(DialogHandler::is_rule("  ══════════  "));
        assert!(!DialogHandler::is_rule("───"), "too short to be a rule");
        assert!(!DialogHandler::is_rule("── done ──"), "mixed content");
        assert!(!DialogHandler::is_rule("│ dangerous rm operation ─"));
    }
}
