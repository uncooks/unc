use std::time::{Duration, Instant};

use crate::adapter::claude_reset_parse::{QuotaResetFreeze, ResetZone};
use crate::adapter::{ComposerState, ScreenParser};
use crate::types::{AgentError, AgentErrorKind, AgentState, UserQuestion, WorkingActivity};

const DEFAULT_IDLE: Duration = Duration::from_secs(2);

/// How long a response first line must stay unchanged on screen before it is
/// queued as the [`WorkingActivity::Responding`] preview. One Ink repaint can exceed a single
/// PTY read, so `on_bytes` sometimes sees a half-painted screen: a first line
/// cut short, or a row overwritten only partway. The reads that finish the
/// repaint arrive back to back, microseconds to a few milliseconds apart, and
/// each read that changes the first line restarts this clock. A torn line
/// therefore never lasts long enough to be previewed.
pub const DELTA_SETTLE: Duration = Duration::from_millis(100);

/// An `Unknown` error line waiting for [`DELTA_SETTLE`]; see
/// `StateDetector::error_candidate`.
#[derive(Debug, Clone)]
struct ErrorCandidate {
    line: String,
    error: AgentError,
    seen: Instant,
}

/// How long an AskUserQuestion dialog must parse the same way before it is
/// published, and how long it must stay off screen before a published one is
/// retracted. Both edges need it because Claude paints the dialog, and repaints
/// it after a resize (`ESC[2J` first), across several PTY reads: a read that
/// carries only the transcript says nothing about whether the dialog is still
/// open. Those reads land within milliseconds of each other.
///
/// This clock runs on the dialog's own parse, never on `last_output`. A tool
/// row behind the dialog can keep blinking its `●` for as long as the dialog
/// waits, and that counts as output, so an idle-threshold gate never opens.
pub const ASK_USER_SETTLE: Duration = Duration::from_millis(300);

/// Longest `Responding` label, in chars. The preview is a status line, not
/// the message: the message itself arrives through the session log.
const RESPONDING_PREVIEW_MAX_CHARS: usize = 256;

/// What a first line is compared by when deciding whether the screen shows a
/// message the session log already finalized: its letters and digits only.
/// The log carries the markdown source (`` `name` ``, `**bold**`, `- item`)
/// while the screen shows it rendered, so an exact comparison never matches.
fn preview_key(line: &str) -> String {
    line.chars().filter(|c| c.is_alphanumeric()).collect()
}

/// Default terminal size for the virtual screen.
/// Must match the PTY size in `pty/mod.rs`.
const DEFAULT_ROWS: u16 = 50;
const DEFAULT_COLS: u16 = 250;

/// State detector backed by a virtual terminal (`vt100`) and an
/// adapter-provided [`ScreenParser`]. The detector owns the state machine
/// and the settled message preview it adopts as `Working(Responding)`. Response IDs are managed externally by the session
/// tailer via [`acknowledge_jsonl_message`]. All screen interpretation
/// (content extraction, idle detection, response parsing, noise filtering)
/// is delegated to the parser.
pub struct StateDetector {
    state: AgentState,
    last_output: Option<Instant>,
    idle_threshold: Duration,
    parser: Box<dyn ScreenParser>,

    /// Virtual terminal that processes raw PTY bytes.
    vt: vt100::Parser,
    /// Previous content area text for change detection.
    prev_content: String,

    /// ID of the response currently being streamed. Only advanced by
    /// `acknowledge_jsonl_message()` when a JSONL entry is consumed.
    current_response_id: u64,
    /// Settled first line of the current response, held until
    /// [`Self::adopt_preview`] takes it.
    pending_preview: Option<String>,
    /// Whether the current response's preview has been taken.
    preview_emitted: bool,
    /// First line of the most recent response block seen on screen. Used to
    /// detect a genuinely new response block by identity rather than by a
    /// monotonically-growing count — the count is unreliable because long
    /// tool output can scroll prior response blocks out of the terminal
    /// buffer, causing the count to shrink and re-grow and miss new blocks.
    last_response_first_line: Option<String>,
    /// First lines whose preview has already been taken in this response.
    /// Prevents re-emission when `●` marker painting causes `extract_responses`
    /// to temporarily return a different block as "latest", then flip back.
    emitted_first_lines: std::collections::HashSet<String>,
    /// [`preview_key`]s of the first lines of assistant messages already
    /// finalized via `acknowledge_jsonl_message`. A just-finished message
    /// stays on screen under the *next* `response_id` and would otherwise be
    /// previewed again. Bounded FIFO (only on-screen history can re-surface).
    finalized_first_lines: std::collections::VecDeque<String>,
    /// First line waiting to become the preview, with the instant it was
    /// first seen as the latest current-turn first line. Promoted by
    /// [`Self::settle_preview`] once it has stayed unchanged for
    /// [`DELTA_SETTLE`]; replaced whenever a read shows a different line.
    preview_candidate: Option<(String, Instant)>,
    /// Latest tool/subagent/MCP activity detected on screen.
    current_activity: Option<WorkingActivity>,
    /// Stable parser-provided identity for the screen line that produced
    /// `current_activity`. Used to detect single-frame bullet flicker: when
    /// Claude redraws an active tool-call line without its `●` glyph, a pure
    /// marker scan would regress to an older completed tool-call line above and
    /// flip-flop the activity at frame rate. The identity omits provider-owned
    /// volatile chrome such as elapsed timers, so the same lower live row can
    /// still be found on its next repaint.
    current_activity_line: Option<String>,
    /// What the provider's own session log says is running, once it has said
    /// anything at all. `None` means it never has — no session file was
    /// resolved — and the screen scan below stays in charge. Once it is
    /// `Some`, the log is the only source of tool/subagent/MCP activity and
    /// the `●` scan no longer sets one.
    ///
    /// The screen cannot answer the question the log answers. A finished
    /// `Read` and a running one paint the same row, so the last bullet stayed
    /// reported through the whole thinking gap after it, with the elapsed
    /// counter beside it claiming minutes. Handing the question to the log
    /// also removes any need to correlate the two sources: a `tool_use`
    /// recorded before the PTY paints its bullet used to re-open adoption onto
    /// the PREVIOUS tool's row.
    jsonl_activity: Option<Option<WorkingActivity>>,
    quota_reset_freeze: QuotaResetFreeze,
    /// The AskUserQuestion dialog parsed off the latest read, with the instant
    /// it first parsed exactly this way. [`Self::on_tick`] publishes it once it
    /// is [`ASK_USER_SETTLE`] old. A read that parses different questions
    /// restarts the clock; a read with no dialog clears it.
    ask_user_candidate: Option<(Vec<UserQuestion>, Instant)>,
    /// First read that showed no dialog while `AskingUser` is published.
    /// Cleared by any read that parses the dialog again. The activity is held
    /// until this is [`ASK_USER_SETTLE`] old.
    ask_user_absent_since: Option<Instant>,
    /// When the provider's own output (a classified error line, a live quota
    /// banner) put the current `Errored` state in place. `None` for a
    /// runtime-provisional error from [`Self::note_operational_error`]. Read
    /// only while the state is `Errored`: every exit and re-entry overwrites it.
    provider_error_at: Option<Instant>,
    /// A resumed session repaints human-gated banners from its transcript, so
    /// on screen they are history until the session log or the signed-out
    /// footer proves one current.
    banners_need_proof: bool,
    /// Write time of the input that opened, or was last taken into, the turn
    /// the session log is in. An error the log reports answers that input.
    logged_turn_input_at: Option<Instant>,
    /// Latest write proven to have entered the CLI.
    last_confirmed_write: Option<Instant>,
    /// The last read showed a live auth banner together with the footer.
    footer_proved_auth: bool,
    /// A PTY line that classified as `Unknown`, held until it has stayed on
    /// screen unchanged for [`DELTA_SETTLE`]. A read can end mid-repaint
    /// (`● API Error: Conn`), and the half-drawn line names nothing the
    /// classifier knows; the read that completes it names the real failure.
    /// Publishing the torn line first would report a failure needing a human
    /// before the retryable one it really is. Promoted by
    /// [`Self::settle_error_candidate`]; replaced by a different `Unknown`
    /// line and dropped by any definitive classification.
    error_candidate: Option<ErrorCandidate>,
    /// The published error a runtime recovery nudge (`continue`) answered.
    /// While a live error banner is still the newest thing on screen, the
    /// prompt the nudge returns to is not recovery: the tick that would
    /// settle Idle reports this error instead. Cleared by work below the
    /// banner, by tool activity the session log reports, by a settled question
    /// dialog, by the banner leaving the screen, or by other input.
    recovery_hold: Option<AgentError>,
    /// When this incarnation first wrote a delivery to the PTY. Separates a
    /// resumed transcript's repainted error (seen before any write) from a
    /// live one answering this incarnation's input.
    first_delivery_write: Option<Instant>,
}

/// A tool, MCP or subagent call, as opposed to a screen state.
fn is_call_activity(activity: Option<&WorkingActivity>) -> bool {
    matches!(
        activity,
        Some(
            WorkingActivity::ToolCall(_)
                | WorkingActivity::McpToolCall(_)
                | WorkingActivity::Subagent(_)
        )
    )
}

impl StateDetector {
    pub fn new(parser: Box<dyn ScreenParser>, idle_threshold: Duration) -> Self {
        Self {
            state: AgentState::Starting,
            last_output: None,
            idle_threshold,
            parser,
            vt: vt100::Parser::new(DEFAULT_ROWS, DEFAULT_COLS, 0),
            prev_content: String::new(),
            current_response_id: 1,
            pending_preview: None,
            preview_emitted: false,
            last_response_first_line: None,
            emitted_first_lines: std::collections::HashSet::new(),
            finalized_first_lines: std::collections::VecDeque::new(),
            preview_candidate: None,
            current_activity: None,
            current_activity_line: None,
            jsonl_activity: None,
            quota_reset_freeze: QuotaResetFreeze::default(),
            ask_user_candidate: None,
            ask_user_absent_since: None,
            provider_error_at: None,
            banners_need_proof: false,
            logged_turn_input_at: None,
            last_confirmed_write: None,
            footer_proved_auth: false,
            error_candidate: None,
            recovery_hold: None,
            first_delivery_write: None,
        }
    }

    pub fn with_defaults(parser: Box<dyn ScreenParser>) -> Self {
        Self::new(parser, DEFAULT_IDLE)
    }

    /// Require proof for human-gated banners: the session is resumed and its
    /// log is tailed.
    pub fn with_banner_proof(mut self, required: bool) -> Self {
        self.banners_need_proof = required;
        self
    }

    /// Whether a logged error is tied to the prompt it answers, so that a later
    /// prompt ends it: resumed sessions with a tailed log only.
    pub fn ties_errors_to_prompts(&self) -> bool {
        self.banners_need_proof
    }

    /// Read zone-less quota reset times (Claude's auto-continue notice) in
    /// `zone`, the agent CLI's own zone.
    pub fn with_reset_zone(mut self, zone: ResetZone) -> Self {
        self.quota_reset_freeze = QuotaResetFreeze::with_zone(zone);
        self
    }

    /// Create a detector with a custom terminal size.
    pub fn with_size(
        rows: u16,
        cols: u16,
        parser: Box<dyn ScreenParser>,
        idle_threshold: Duration,
    ) -> Self {
        let mut d = Self::new(parser, idle_threshold);
        d.vt = vt100::Parser::new(rows, cols, 0);
        d
    }

    pub fn state(&self) -> AgentState {
        self.state.clone()
    }

    /// Resize the virtual terminal to match a new PTY size.
    pub fn resize(&mut self, rows: u16, cols: u16) {
        self.vt.screen_mut().set_size(rows, cols);
    }

    /// Ask the parser what the screen looks like RIGHT NOW, independently of
    /// [`Self::state`].
    ///
    /// `state() == Idle` is sticky and can outlive the reading that produced
    /// it. `on_tick` only leaves `Idle` when new content arrives, and
    /// `on_bytes` emits no transition while the content diff is empty — so a
    /// screen whose content area is frozen behind a live spinner (a long tool
    /// call that prints nothing) keeps the detector in `Idle` long after
    /// `is_idle` has gone back to `false`. `is_idle` and `extract_content` cut
    /// the screen at different points, which is what lets the spinner appear
    /// and disappear without touching the content area at all.
    ///
    /// Any decision that means "the agent is quiescent NOW" has to consult
    /// this as well as the state.
    pub fn screen_reads_idle(&self) -> bool {
        self.reads_idle(&self.screen_contents())
    }

    /// The live screen shows the CLI's prompt with nothing running, even if a
    /// human-gated error banner above it still holds [`Self::screen_reads_idle`]
    /// false. Proves the CLI started; says nothing about whether the banner is
    /// current.
    pub fn screen_reads_prompt(&self) -> bool {
        self.parser.is_idle_past_error_hold(&self.screen_contents())
    }

    /// Read the live composer once, preserving absent versus empty.
    pub fn composer_state(&self) -> ComposerState {
        self.parser.composer_state(self.vt.screen())
    }

    /// Return owned text only when the adapter found a live composer.
    pub fn extract_input(&self) -> Option<String> {
        match self.composer_state() {
            ComposerState::Text(text, _) => Some(text),
            ComposerState::Absent | ComposerState::Empty => None,
        }
    }

    /// Return escape codes that reproduce the full terminal state:
    /// screen contents with ANSI formatting, terminal modes, and cursor
    /// position. Suitable for feeding into xterm.js to snapshot a TUI.
    pub fn screen_state_snapshot(&self) -> Vec<u8> {
        let screen = self.vt.screen();
        let mut out = Vec::new();
        // Full reset so the receiving terminal starts clean.
        out.extend_from_slice(b"\x1bc");
        // Screen contents + formatting + terminal input modes.
        out.extend_from_slice(&screen.state_formatted());
        // Cursor position and visibility.
        out.extend_from_slice(&screen.cursor_state_formatted());
        out
    }

    /// Get the current rendered screen contents.
    pub fn screen_contents(&self) -> String {
        self.parser.sanitize_screen(self.vt.screen())
    }

    /// Feed raw PTY bytes into the vt100 parser only (no state detection).
    /// Use during tab discovery to update the screen without triggering
    /// state transitions that would interfere with the discovery loop.
    pub fn process_bytes_only(&mut self, chunk: &[u8]) {
        self.vt.process(chunk);
    }

    /// Feed raw PTY bytes; returns state changes (deduped).
    pub fn on_bytes(&mut self, chunk: &[u8]) -> Vec<AgentState> {
        self.on_bytes_at(chunk, Instant::now())
    }

    /// [`Self::on_bytes`] with the read's arrival instant supplied by the
    /// caller, so tests can model reads of one repaint burst and the
    /// [`DELTA_SETTLE`] window deterministically.
    pub fn on_bytes_at(&mut self, chunk: &[u8], now: Instant) -> Vec<AgentState> {
        self.vt.process(chunk);

        let screen = self.parser.sanitize_screen(self.vt.screen());
        let content = self.parser.extract_content(&screen);

        // State detection: diff content area for new lines
        let new_lines = diff_content(&self.prev_content, &content);
        // `diff_content` drops a line already on screen, so a repeated
        // identical error is only visible as an appended line.
        let error_appended = appended_lines(&self.prev_content, &content)
            .iter()
            .any(|line| self.classify_current_error(line).is_some());
        let prev_content = std::mem::replace(&mut self.prev_content, content.clone());

        // Only consider this "output" if visible content actually changed.
        // Cursor blink / attribute-only bytes should not reset the idle timer.
        if !new_lines.is_empty() {
            self.last_output = Some(now);
        }

        // Determine the most recent tool/subagent/MCP activity by scanning
        // marker-prefixed lines on the *full* current screen (not just the
        // diff). Claude often draws a tool-call line first without the bullet
        // and then paints the bullet in later — a pure diff-based scan misses
        // that second step because the trailing terminal UI (separators,
        // prompt line, status bar) still matches the previous frame, so the
        // redrawn line falls outside `new_lines`. Scanning the whole screen
        // sidesteps that and also gracefully handles the several filled-
        // circle glyphs Claude's CLI uses as the marker across versions
        // (see `claude::RESPONSE_MARKER_CHARS`).
        let content_lines: Vec<&str> = content.lines().collect();
        let line_is_done = |i: usize| -> bool {
            content_lines[i + 1..]
                .iter()
                .map(|l| l.trim())
                .find(|l| !l.is_empty())
                .is_some_and(|l| l.starts_with('⎿') && l.contains("Done"))
        };

        // Collect every marker-prefixed tool-call line that hasn't completed.
        // The last one in document order is normally the active tool call.
        let mut active_lines: Vec<(usize, String, WorkingActivity)> = Vec::new();
        for (i, line) in content_lines.iter().enumerate() {
            let trimmed = line.trim();
            let Some(rest) = trimmed.strip_prefix(crate::adapter::claude::is_response_marker_char)
            else {
                continue;
            };
            let text = rest.trim();
            if let Some(activity) =
                self.parser
                    .classify_tool_call_with_context(&content_lines, i, text)
            {
                if !line_is_done(i) {
                    active_lines.push((
                        i,
                        self.parser.activity_line_identity(text).into_owned(),
                        activity,
                    ));
                }
            }
        }

        // Locate the line that produced our previous activity. The match is
        // done on the body text *after* any response-marker glyph so a
        // momentarily-unbulleted redraw still matches.
        // The LAST occurrence, not the first: two identically-worded bullets
        // can share the screen (an older, completed `Bash(git status)` above a
        // live one). Matching the first would report the older row's done
        // state and retract an activity that is still running.
        let prev_line_idx_and_done: Option<(usize, bool)> =
            self.current_activity_line.as_ref().and_then(|prev_text| {
                content_lines.iter().enumerate().rev().find_map(|(i, l)| {
                    let trimmed = l.trim();
                    let body = trimmed
                        .strip_prefix(crate::adapter::claude::is_response_marker_char)
                        .map(|r| r.trim())
                        .unwrap_or(trimmed);
                    (self.parser.activity_line_identity(body).as_ref() == prev_text.as_str())
                        .then_some((i, line_is_done(i)))
                })
            });

        // Decide the new activity. Reject candidates that sit ABOVE a
        // still-active previous line — those are stale, completed tool calls
        // surfaced only because the active line lost its `●` glyph for one
        // redraw cycle.
        let candidate = active_lines.last().cloned();
        // Set when the screen proved the current activity finished, so the
        // emission guard at the bottom knows this empty `current_activity` is
        // a retraction and not just a frame that happened to paint no bullet.
        let mut activity_retracted = false;
        let (new_activity, new_activity_line) = match (candidate, prev_line_idx_and_done) {
            (Some((cand_idx, _, _)), Some((prev_idx, false))) if cand_idx < prev_idx => (
                self.current_activity.clone(),
                self.current_activity_line.clone(),
            ),
            (Some((_, cand_text, cand_act)), _) => (Some(cand_act), Some(cand_text)),
            // The line that produced the activity is still on screen and now
            // carries its `⎿ … Done`: the call is over, and keeping its name
            // through the thinking that follows is a claim the screen has just
            // disproved.
            (None, Some((_, true))) => {
                activity_retracted = self.current_activity.is_some();
                (None, None)
            }
            // No candidate and no proof: the previous line lost its `●` for a
            // frame, or scrolled off, or rewrapped past an identity match.
            // Keep what we had — clearing on absence alone flaps at frame rate.
            (None, _) => (
                self.current_activity.clone(),
                self.current_activity_line.clone(),
            ),
        };
        // A published AskUserQuestion dialog is a screen state the log cannot
        // see (the `ask_user` call is simply still open) and the question panel
        // is hung off it, so it outranks both the log and the `●` scan for as
        // long as it is open. A tool row still animating behind the dialog
        // would otherwise take the activity back on its next repaint. "Open"
        // is judged with [`ASK_USER_SETTLE`] on both edges: a read without
        // the dialog may be the first half of a repaint.
        let hold_ask_user = self.track_ask_user_dialog(&screen, now);
        let asking_user = matches!(self.current_activity, Some(WorkingActivity::AskingUser(_)));
        // The dialog has been gone long enough to be closed. The scan's
        // keep-what-we-had arm would otherwise carry the AskingUser over.
        let (new_activity, new_activity_line) = if asking_user
            && !hold_ask_user
            && matches!(new_activity, Some(WorkingActivity::AskingUser(_)))
        {
            activity_retracted = true;
            (None, None)
        } else {
            (new_activity, new_activity_line)
        };
        // While the nudge's error hold stands and its banner is still the
        // newest thing on screen, every `●` row is above it: scrollback from
        // before the error, not work that answered the nudge.
        let (new_activity, new_activity_line) = if self.recovery_hold.is_some()
            && self.parser.has_live_error_banner(&content)
            && is_call_activity(new_activity.as_ref())
        {
            (None, None)
        } else {
            (new_activity, new_activity_line)
        };
        // Once the session log has spoken it owns this question, and the `●`
        // scan above is only there to keep the fallback path warm.
        let responding_live = self.responding_live();
        let (new_activity, new_activity_line) = match &self.jsonl_activity {
            _ if hold_ask_user => (self.current_activity.clone(), None),
            // Nothing running is exactly the phase a live preview describes:
            // the message is being written. Only a real report replaces it.
            Some(None) if responding_live => (self.current_activity.clone(), None),
            Some(reported) => {
                // The log's own answer replaces the screen's proof rather than
                // discarding it: a `None` here is the provider saying nothing
                // is running, which is exactly what the emission guard below
                // needs to publish a downgrade. This is the handoff back from a
                // screen state that has just left — an answered dialog, a
                // finished compaction, a retry that resumed — where the report
                // arrived while the screen state still outranked it and was
                // cached. Without it the label would sit there until some
                // unrelated response block or idle transition cleared it.
                activity_retracted = reported.is_none() && self.current_activity.is_some();
                (reported.clone(), None)
            }
            _ => (new_activity, new_activity_line),
        };

        // Screen-state activities override the per-line `●` scan. While the
        // CLI is compacting, the `● Bash(...)` lines visible above the
        // spinner are necessarily history — you cannot be compacting and
        // running a tool simultaneously. Without this override `on_bytes`
        // would re-pick the latest stale tool-call line every time the
        // compacting spinner glyph repaints, while `on_tick` re-detects
        // Compacting — producing state flip-flop at frame rate.
        // Detect the screen-state activities from the *live* screen once, so the
        // `screen_state_activity` guard below can key off what is actually on
        // screen rather than the possibly-stale preserved `current_activity`.
        let compacting_on_screen = self.parser.detect_compacting(&screen);
        let retrying_on_screen = if compacting_on_screen {
            None
        } else {
            self.parser.detect_retrying(&screen)
        };
        let (new_activity, new_activity_line) = if compacting_on_screen {
            (Some(WorkingActivity::Compacting), None)
        } else if let Some(retrying) = retrying_on_screen.clone() {
            // Provider-side auto-retry (e.g. `✻ API error · Retrying · attempt
            // 7/10`) — a screen-state activity like compacting: the `●` lines
            // above are history, so override the per-line scan. Keeps the agent
            // reporting Working(Retrying) instead of settling Idle (the retry
            // line carries no `…`, and `is_idle`/`has_active_spinner_line` now
            // recognise it as an active spinner).
            (Some(retrying), None)
        } else {
            (new_activity, new_activity_line)
        };
        self.current_activity = new_activity;
        self.current_activity_line = new_activity_line;

        // Detect a genuinely-new response block by first-line identity.
        // Using block count alone is unreliable: long tool output can scroll
        // prior response blocks out of the terminal buffer, causing the count
        // to shrink. A later `>`-comparison then misses a legitimately-new
        // block because the count hasn't grown past the old high-water mark.
        // First-line identity is stable within a streaming block (the first
        // line is set once and doesn't change as more text is appended) and
        // unique across consecutive blocks in practice.
        let blocks = self.parser.extract_responses(&content);
        let latest_first_line = blocks
            .last()
            .and_then(|b| b.lines().next())
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            // Drop a stale latest block: when a submitted user message follows
            // it on screen, the user has begun a new turn the agent has not
            // answered yet — that block is from a prior turn, not the current
            // streaming response.
            .filter(|_| self.parser.latest_response_is_current_turn(&content));
        let new_response_block =
            latest_first_line.is_some() && latest_first_line != self.last_response_first_line;
        // Only act on genuinely new blocks — not previously-seen ones cycling
        // back due to async `●` marker painting, and not messages already
        // finalized via JSONL (those linger on screen and would otherwise be
        // re-previewed under the next response_id).
        let genuinely_new_response = new_response_block
            && latest_first_line
                .as_ref()
                .is_some_and(|fl| !self.emitted_first_lines.contains(fl) && !self.is_finalized(fl));
        // A genuinely-new response block clears a *per-line* tool/subagent
        // activity (the tool phase is over → Working(Some(ToolCall)) drops to
        // Working(None)). A screen-state activity (Compacting, Retrying) must
        // survive this ONLY while it is genuinely on screen: the `●` blocks it
        // overrode are history that streams in as "new" on a fresh detector, and
        // wiping it then would flap the agent to Working(None) mid-compaction/
        // -retry. But once the compacting/retry line has left the screen (it
        // scrolled off, or a `●`/`⏺` bullet now sits below it so
        // `detect_retrying` returns None), the preserved `current_activity` is
        // stale — a new response block MUST clear it. Keying off the live-screen
        // detections (not the preserved value) is what lets the agent leave
        // `Retrying N/M` after it resumes working past the retry.
        let screen_state_activity =
            compacting_on_screen || retrying_on_screen.is_some() || hold_ask_user;
        // Two more survive it. A tool the session log reports as running is
        // over when the log says so, not when the screen paints a row the
        // parser reads as prose — Claude labels a running Bash call with its
        // bare `description`. And a live preview is replaced by the next
        // preview, not cleared to nothing in between.
        let log_tool_live = self
            .jsonl_activity
            .as_ref()
            .is_some_and(|reported| reported.is_some() && *reported == self.current_activity);
        if new_response_block {
            self.last_response_first_line = latest_first_line.clone();
            if genuinely_new_response {
                self.preview_emitted = false;
                if !screen_state_activity && !log_tool_live && !responding_live {
                    self.current_activity = None;
                    self.current_activity_line = None;
                }
            }
        }

        let mut transitions = Vec::new();
        let mut starting_consumed = false;
        // Track whether we already emitted a Working transition for a
        // non-activity reason (Starting→Working, Idle→Working, Error→Working).
        // Activity-only changes while already Working are deferred and emitted
        // once after the loop to avoid per-line noise.
        let mut emitted_working = false;

        // Recovery: if we are currently Errored but the agent has resumed
        // working — an active spinner or a `●` response/tool-call bullet now
        // sits below the error line (`error_banner_is_stale`) — the error is
        // stale scrollback and the state must reset to Working. This covers the
        // case where the error was the newest content when first seen (so it
        // legitimately entered Errored) and work then resumed: an active
        // spinner alone now clears it, not only a brand-new response block. A
        // benign repaint of the error line with nothing working below it is not
        // stale, so this never flaps Errored↔Working while genuinely halted.
        if matches!(self.state, AgentState::Errored(_))
            && self.parser.error_banner_is_stale(&content)
        {
            self.quota_reset_freeze.clear();
            self.state = AgentState::Working(self.resume_activity());
            transitions.push(self.state.clone());
            emitted_working = true;
        }

        for line in &new_lines {
            if let Some(err) = self.classify_current_error(line) {
                let err = self.quota_reset_freeze.stabilize(line, err);
                // The `⎿` error line must not be reported while the agent has
                // legitimate updates after it. The CLI keeps error lines (a
                // "You've hit your limit · resets …" banner, an overloaded/
                // network notice, …) in history once work resumes; if a
                // response/tool-call bullet or an active spinner appears below
                // the error, it is stale and re-classifying it would flap the
                // agent into Errored. A genuine, unrecovered halt (the error or
                // its dialog is the newest content) still emits.
                if self.parser.error_banner_is_stale(&content) {
                    continue;
                }
                let next = AgentState::Errored(err);
                if let AgentState::Errored(err) = &next {
                    if err.kind == AgentErrorKind::Unknown {
                        if !self.state.same_reportable_state(&next) {
                            self.hold_error_candidate(line, err.clone(), now);
                        }
                        continue;
                    }
                }
                self.error_candidate = None;
                if !self.state.same_reportable_state(&next) {
                    tracing::warn!(
                        error = ?next,
                        prev_state = ?self.state,
                        matched_line = %line,
                        "error state transition triggered by PTY line"
                    );
                    self.state = next;
                    self.provider_error_at = Some(now);
                    transitions.push(self.state.clone());
                    emitted_working = false;
                }
                continue;
            }

            match &self.state {
                AgentState::Starting if !starting_consumed => {
                    starting_consumed = true;
                    self.state = AgentState::Working(self.resume_activity());
                    transitions.push(self.state.clone());
                    emitted_working = true;
                }
                AgentState::Idle => {
                    // Benign repaints of an idle screen must not flip
                    // Idle→Working. Claude Code periodically redraws a settled
                    // screen (the `✘ Auto-update failed …` toast, the
                    // `✻ Worked for Ns` timer, status-bar/cursor updates); each
                    // redraw produces a visible content diff, which would
                    // otherwise wake the agent and then re-idle after the idle
                    // threshold — idle ↔ working oscillation at frame rate while
                    // the agent is genuinely idle (mirrors the Errored-arm guard
                    // below). Wake only when the screen actually shows activity
                    // again: a genuinely-new assistant response block, or a
                    // non-idle screen (active spinner / running tool / non-empty
                    // prompt — the same `is_idle` check `on_tick` settles on).
                    // Input-driven turns are handled separately by
                    // `note_input_sent`, so this never strands a real wakeup.
                    if !genuinely_new_response && self.reads_idle(&screen) {
                        continue;
                    }
                    self.state = AgentState::Working(self.resume_activity());
                    transitions.push(self.state.clone());
                    emitted_working = true;
                }
                AgentState::Errored(_) => {
                    // Exit Errored only on a genuinely-new assistant response
                    // block, and never while a newer live error banner remains
                    // on screen. `genuinely_new_response` is computed for the
                    // whole repaint: the response may be history above an error
                    // that was painted later in the same chunk, so it is not by
                    // itself proof of recovery. Benign lines (spinner repaints,
                    // tool-result `⎿ Done` lines, status-bar updates) must not
                    // flip state back to Working either. A control-plane resume
                    // sends fresh input; the CLI's new response block clears
                    // Errored.
                    // `on_tick` covers the alternate path where the CLI
                    // settles on a clean idle prompt without producing new
                    // output (Errored → Idle).
                    if !genuinely_new_response || self.parser.has_live_error_banner(&content) {
                        continue;
                    }
                    self.state = AgentState::Working(self.resume_activity());
                    transitions.push(self.state.clone());
                    emitted_working = true;
                }
                _ => {
                    // Already working — activity may have changed but we defer
                    // emission until after the loop.
                }
            }
        }

        // Emit at most one activity-change transition per chunk.
        // Fires when:
        //   - a new tool activity was detected (current_activity is Some and
        //     differs from the state's current activity), OR
        //   - a new response block cleared the tool activity (downgrade from
        //     Working(Some(Tool)) → Working(None)).
        // The guard `current_activity.is_some() || new_response_block` prevents
        // spurious downgrades: when no ⏺ tool-call line appeared in this chunk
        // and no new response block was seen either, a momentarily-empty
        // `current_activity` must NOT downgrade the already-running activity.
        if matches!(self.state, AgentState::Working(_)) {
            let latest = AgentState::Working(self.current_activity.clone());
            if latest != self.state
                && (self.current_activity.is_some() || new_response_block || activity_retracted)
            {
                self.state = latest;
                // If we already emitted a Working transition above (e.g.
                // Idle→Working), replace it with the final activity instead
                // of adding a second one.
                if emitted_working {
                    if let Some(last) = transitions.last_mut() {
                        if matches!(last, AgentState::Working(_)) {
                            *last = self.state.clone();
                        }
                    }
                } else {
                    transitions.push(self.state.clone());
                }
            }
        }

        // `diff_content` drops a line already on screen, so an error that
        // repeats one still in scrollback (a retry answered by the same
        // banner) never reaches the loop above. The appended copy is a new
        // occurrence: when nothing below it shows recovery, it is the state.
        if error_appended
            && !matches!(self.state, AgentState::Errored(_))
            && !self.parser.error_banner_is_stale(&content)
        {
            if let Some((line, err)) = appended_lines(&prev_content, &content)
                .into_iter()
                .rev()
                .find_map(|line| Some((line, self.classify_current_error(line)?)))
            {
                let err = self.quota_reset_freeze.stabilize(line, err);
                if err.kind == AgentErrorKind::Unknown {
                    self.hold_error_candidate(line, err, now);
                } else {
                    tracing::warn!(
                        error = ?err,
                        prev_state = ?self.state,
                        matched_line = %line,
                        "error state transition triggered by a repeated PTY error line"
                    );
                    self.error_candidate = None;
                    self.state = AgentState::Errored(err);
                    transitions.push(self.state.clone());
                }
            }
        }

        // Every live error painted below the previous screen is an occurrence,
        // even when it repeats the current state: a retry answered by the same
        // error must order after its write so its confirmation keeps it.
        if error_appended
            && matches!(self.state, AgentState::Errored(_))
            && !self.parser.error_banner_is_stale(&content)
        {
            self.provider_error_at = Some(now);
        }

        // On its first appearance only: a repaint must not undo a delivery
        // confirmed since. A screen that settles still signed out is `on_tick`'s.
        let proof = self.footer_proof(&screen, &content);
        if !std::mem::replace(&mut self.footer_proved_auth, proof.is_some()) {
            if let Some(state) = proof.and_then(|error| self.enter_footer_proof(error, now)) {
                transitions.push(state);
            }
        }

        // Track the first line of the latest response block as the preview
        // candidate, but only for a genuinely-new current-turn message: never
        // one already previewed (cosmetic redraws) and never one already
        // finalized via JSONL (a finished message lingers on screen and must
        // not be re-previewed under a later response_id). The candidate keeps
        // the instant it was first seen while reads leave it unchanged; any
        // other reading drops or replaces it, so a line torn mid-repaint is
        // superseded by the read that completes it before it can settle.
        let eligible = latest_first_line.as_ref().filter(|first_line| {
            !self.preview_emitted
                && !self.emitted_first_lines.contains(*first_line)
                && !self.is_finalized(first_line)
        });
        match (eligible, &self.preview_candidate) {
            (Some(line), Some((candidate, _))) if line == candidate => {}
            (Some(line), _) if !new_lines.is_empty() => {
                self.preview_candidate = Some((line.clone(), now));
            }
            _ => self.preview_candidate = None,
        }
        self.settle_preview(now);
        // A genuinely-new response block in a later read is the harness
        // resuming on its own: the held line is history, exactly as an
        // `Errored` state exits on one (unless an error banner is still live).
        if genuinely_new_response
            && self
                .error_candidate
                .as_ref()
                .is_some_and(|candidate| candidate.seen < now)
            && !self.parser.has_live_error_banner(&content)
        {
            self.error_candidate = None;
        }
        // The provider answered the recovery nudge with real output.
        if genuinely_new_response && !self.parser.has_live_error_banner(&content) {
            self.recovery_hold = None;
        }
        if let Some(state) = self.settle_error_candidate(now) {
            transitions.push(state);
        }

        transitions
    }

    /// `line` as an error of this process. A human-gated banner in a resumed
    /// session is transcript text here; its proof arrives separately.
    fn classify_current_error(&self, line: &str) -> Option<AgentError> {
        self.parser
            .classify_error(line)
            .filter(|error| !(self.banners_need_proof && error.kind.awaits_human()))
    }

    /// Whether `Errored` was entered on proof that a human-gated failure is
    /// current. Only the session log and the footer enter it.
    pub fn human_gate_is_proven(&self) -> bool {
        self.banners_need_proof
            && matches!(&self.state, AgentState::Errored(error) if error.kind.awaits_human())
    }

    /// The parser's idle reading. An unproven banner does not hold it.
    fn reads_idle(&self, screen: &str) -> bool {
        if self.banners_need_proof && !self.human_gate_is_proven() {
            self.parser.is_idle_past_error_hold(screen)
        } else {
            self.parser.is_idle(screen)
        }
    }

    /// The auth failure the live signed-out footer proves: the newest error on
    /// screen is a credential banner with no recovery below it.
    fn footer_proof(&self, screen: &str, content: &str) -> Option<AgentError> {
        if !self.banners_need_proof || !self.parser.live_auth_footer(screen) {
            return None;
        }
        content
            .lines()
            .rev()
            .find_map(|line| self.parser.classify_error(line))
            .filter(|error| error.kind == AgentErrorKind::AuthFailure)
            .filter(|_| !self.parser.error_banner_is_stale(content))
    }

    /// Enter `Errored` on footer proof observed at `now`. The time orders it
    /// against writes: confirming an earlier one keeps it, a later one clears it.
    fn enter_footer_proof(&mut self, error: AgentError, now: Instant) -> Option<AgentState> {
        let next = AgentState::Errored(error);
        if self.state.same_reportable_state(&next) {
            return None;
        }
        self.current_activity = None;
        self.current_activity_line = None;
        self.state = next;
        self.provider_error_at = Some(now);
        Some(self.state.clone())
    }

    /// Hold an `Unknown` error line as the pending candidate. The same line
    /// keeps its first-seen instant; a different line restarts the clock.
    fn hold_error_candidate(&mut self, line: &str, error: AgentError, now: Instant) {
        if self
            .error_candidate
            .as_ref()
            .is_some_and(|candidate| candidate.line == line)
        {
            return;
        }
        self.error_candidate = Some(ErrorCandidate {
            line: line.to_string(),
            error,
            seen: now,
        });
    }

    /// Publish the pending `Unknown` error once its line has stayed on screen
    /// unchanged for [`DELTA_SETTLE`]. Separate from idle inference: the
    /// supervisor calls it on every tick, including ticks that skip
    /// [`Self::on_tick`] while a delivery awaits confirmation, and nested
    /// PTY drains call it on every poll whether or not bytes arrived.
    pub fn settle_error_candidate(&mut self, now: Instant) -> Option<AgentState> {
        let seen = self.error_candidate.as_ref()?.seen;
        if now.saturating_duration_since(seen) < DELTA_SETTLE {
            return None;
        }
        let candidate = self.error_candidate.take()?;
        self.commit_error_candidate(candidate)
    }

    /// Publish a pending `Unknown` error first seen at or after
    /// `submitted_at` without waiting for it to settle. A delivery whose
    /// recovery budget expired was answered by that error, and the provider's
    /// own report beats the runtime's provisional one.
    pub fn flush_error_candidate_answering(&mut self, submitted_at: Instant) -> Option<AgentState> {
        if !self
            .error_candidate
            .as_ref()
            .is_some_and(|candidate| candidate.seen >= submitted_at)
        {
            return None;
        }
        let candidate = self.error_candidate.take()?;
        self.commit_error_candidate(candidate)
    }

    /// Whether an `Unknown` error line is still waiting to settle.
    pub fn has_error_candidate(&self) -> bool {
        self.error_candidate.is_some()
    }

    fn commit_error_candidate(&mut self, candidate: ErrorCandidate) -> Option<AgentState> {
        let on_screen = self
            .prev_content
            .lines()
            .any(|line| line.trim() == candidate.line);
        if !on_screen || self.parser.error_banner_is_stale(&self.prev_content) {
            return None;
        }
        let next = AgentState::Errored(candidate.error);
        if self.state.same_reportable_state(&next) {
            return None;
        }
        tracing::warn!(
            error = ?next,
            prev_state = ?self.state,
            matched_line = %candidate.line,
            "error state transition triggered by a settled PTY line"
        );
        self.state = next;
        self.provider_error_at = Some(candidate.seen);
        Some(self.state.clone())
    }

    /// Queue the preview once the candidate first line has stayed unchanged
    /// for [`DELTA_SETTLE`]. Called from every read and every tick, so a
    /// settled line is queued without waiting for more PTY output; it waits
    /// for [`Self::adopt_preview`], which runs after the session log has been
    /// read, so a message the log finalizes in the meantime discards it.
    pub fn settle_preview(&mut self, now: Instant) {
        let Some((line, seen)) = &self.preview_candidate else {
            return;
        };
        if now.saturating_duration_since(*seen) < DELTA_SETTLE {
            return;
        }
        let line = line.clone();
        self.preview_candidate = None;
        if !self.preview_emitted && !self.is_finalized(&line) {
            self.pending_preview = Some(line);
        }
    }

    /// Whether `line` is the first line of a message the session log already
    /// finalized. A line with nothing to compare (a rule, a lone bullet) never
    /// is.
    fn is_finalized(&self, line: &str) -> bool {
        let key = preview_key(line);
        !key.is_empty() && self.finalized_first_lines.contains(&key)
    }

    /// Whether the state is a live preview.
    fn responding_live(&self) -> bool {
        matches!(
            self.state,
            AgentState::Working(Some(WorkingActivity::Responding(_)))
        )
    }

    /// The activity to resume with when entering `Working` from another
    /// state. A preview is never one: it described a message that the error,
    /// idle or restart since has ended.
    fn resume_activity(&mut self) -> Option<WorkingActivity> {
        if matches!(self.current_activity, Some(WorkingActivity::Responding(_))) {
            self.current_activity = None;
            self.current_activity_line = None;
        }
        self.current_activity.clone()
    }

    /// Call on timer tick to detect idle + prompt → Idle.
    pub fn on_tick(&mut self, now: Instant) -> Vec<AgentState> {
        self.settle_preview(now);
        let mut out = Vec::new();
        if let Some(state) = self.settle_error_candidate(now) {
            out.push(state);
        }
        // Ahead of the idle gate: the dialog settles on its own clock, and an
        // animated row behind it keeps `last_output` fresh indefinitely.
        if let Some(state) = self.settle_ask_user(now) {
            out.push(state);
        }

        let Some(last) = self.last_output else {
            return out;
        };
        if now.duration_since(last) < self.idle_threshold {
            return out;
        }

        let screen = self.parser.sanitize_screen(self.vt.screen());

        // A live quota banner is a *block until reset*, not idleness, and not
        // work either. When a screen carries a current (non-stale) "You've hit
        // your limit · resets …" banner as its newest error, the agent must
        // report `Errored(QuotaExceeded)`. This prevents an already-detected
        // quota error from flapping, and it lets the tick enter Errored when the
        // banner was suppressed-as-stale at the moment it first rendered (a
        // spinner was still finishing below it) and only settled afterwards.
        //
        // Checked ahead of `is_idle` rather than inside it. A halted CLI does not
        // reliably leave a screen that reads as an idle prompt — it can be parked
        // on its own chrome, or holding a menu — and requiring one made the quota
        // block visible only on the subset of halted screens that happened to
        // look like a finished turn. The staleness test is what keeps this honest:
        // a bullet or an active spinner below the banner means work resumed, so
        // `live_quota_banner` returns `None` and a genuinely working agent falls
        // through to the activity arms below exactly as before.
        if matches!(self.state, AgentState::Working(_) | AgentState::Errored(_)) {
            if let Some((err, banner_line)) = self.parser.live_quota_banner(&screen) {
                let err = self.quota_reset_freeze.stabilize(&banner_line, err);
                let next = AgentState::Errored(err);
                if !self.state.same_reportable_state(&next) {
                    self.current_activity = None;
                    self.current_activity_line = None;
                    self.state = next;
                    self.provider_error_at = Some(now);
                    out.push(self.state.clone());
                }
                return out;
            }
        }

        if self.reads_idle(&screen)
            && matches!(self.state, AgentState::Working(_) | AgentState::Errored(_))
        {
            // A recovery nudge that only led back to the prompt under a live
            // error banner: the error it answered still stands. Any work
            // below the banner (a tool call, a response, a spinner) or a
            // screen that no longer shows it is recovery, so the hold ends.
            let content = self.parser.extract_content(&screen);
            if self.recovery_hold.is_some() && !self.parser.has_live_error_banner(&content) {
                self.recovery_hold = None;
            }
            if let Some(error) = &self.recovery_hold {
                if matches!(self.state, AgentState::Working(_)) {
                    self.current_activity = None;
                    self.current_activity_line = None;
                    self.state = AgentState::Errored(error.clone());
                    out.push(self.state.clone());
                }
                return out;
            }
            // The prompt is back, but the CLI still says it is signed out.
            if let Some(error) = self.footer_proof(&screen, &content) {
                out.extend(self.enter_footer_proof(error, now));
                return out;
            }
            self.current_activity = None;
            self.current_activity_line = None;
            self.quota_reset_freeze.clear();
            self.state = AgentState::Idle;
            out.push(self.state.clone());
        } else if matches!(self.state, AgentState::Working(_)) {
            // Check for compacting — emit Compacting activity.
            if self.parser.detect_compacting(&screen) {
                let new_activity = Some(WorkingActivity::Compacting);
                if self.current_activity != new_activity {
                    self.current_activity = new_activity.clone();
                    self.current_activity_line = None;
                    self.state = AgentState::Working(new_activity);
                    out.push(self.state.clone());
                }
            }
            // Check for a provider-side auto-retry — emit Retrying activity.
            // `is_idle` is false while the retry line shows (it counts as an
            // active spinner), so this branch is reached instead of the Idle
            // arm above, keeping the agent Working(Retrying) across the retry.
            else if let Some(new_activity) = self.parser.detect_retrying(&screen) {
                let new_activity = Some(new_activity);
                if self.current_activity != new_activity {
                    self.current_activity = new_activity.clone();
                    self.current_activity_line = None;
                    self.state = AgentState::Working(new_activity);
                    out.push(self.state.clone());
                }
            }
        }
        out
    }

    /// Update the dialog candidate and absence clock from this read's screen.
    /// Returns whether a published `AskingUser` must be held: the dialog parses
    /// on screen, or it has been missing for less than [`ASK_USER_SETTLE`].
    fn track_ask_user_dialog(&mut self, screen: &str, now: Instant) -> bool {
        let asking_user = matches!(self.current_activity, Some(WorkingActivity::AskingUser(_)));
        match self.parser.detect_ask_user(screen) {
            Some(questions) => {
                self.ask_user_absent_since = None;
                if !matches!(&self.ask_user_candidate, Some((seen, _)) if *seen == questions) {
                    self.ask_user_candidate = Some((questions, now));
                }
            }
            None => {
                self.ask_user_candidate = None;
                self.ask_user_absent_since = if asking_user {
                    self.ask_user_absent_since.or(Some(now))
                } else {
                    None
                };
            }
        }
        asking_user
            && self
                .ask_user_absent_since
                .is_none_or(|since| now.saturating_duration_since(since) < ASK_USER_SETTLE)
    }

    /// Publish a dialog that has parsed the same way for [`ASK_USER_SETTLE`],
    /// or retract a published one that has been off screen that long. A
    /// retraction hands the activity back to the session log's cached report,
    /// or to `None` when no log was resolved.
    fn settle_ask_user(&mut self, now: Instant) -> Option<AgentState> {
        if !matches!(self.state, AgentState::Working(_)) {
            return None;
        }
        let settled = |since: Instant| now.saturating_duration_since(since) >= ASK_USER_SETTLE;
        let next = if matches!(self.current_activity, Some(WorkingActivity::AskingUser(_)))
            && self.ask_user_absent_since.is_some_and(settled)
        {
            self.ask_user_absent_since = None;
            self.jsonl_activity.clone().flatten()
        } else {
            let (questions, seen) = self.ask_user_candidate.as_ref()?;
            if !settled(*seen) {
                return None;
            }
            let next = Some(WorkingActivity::AskingUser(questions.clone()));
            if next == self.current_activity {
                return None;
            }
            // Compacting and a provider retry outrank the dialog, as in
            // `on_bytes`; they are re-derived from the screen each read.
            let screen = self.parser.sanitize_screen(self.vt.screen());
            if self.parser.detect_compacting(&screen)
                || self.parser.detect_retrying(&screen).is_some()
            {
                return None;
            }
            next
        };
        self.current_activity = next;
        self.current_activity_line = None;
        self.end_recovery_hold_on_work();
        let next = AgentState::Working(self.current_activity.clone());
        if next == self.state {
            return None;
        }
        self.state = next;
        Some(self.state.clone())
    }

    /// After user input is sent, we expect activity again.
    pub fn note_input_sent(&mut self) {
        self.last_output = Some(Instant::now());
        self.recovery_hold = None;
        if matches!(self.state, AgentState::Idle) {
            self.current_activity = None;
            self.current_activity_line = None;
            self.state = AgentState::Working(None);
        }
    }

    /// Record a runtime recovery nudge written to answer `error`, the
    /// published error the agent settled idle under. Like any input it starts
    /// a turn; unlike other input, the turn ending at the prompt with a live
    /// error banner still newest leaves the agent `Errored(error)` rather
    /// than `Idle`.
    pub fn note_recovery_nudge_sent(&mut self, error: AgentError) {
        self.note_input_sent();
        self.recovery_hold = Some(error);
    }

    /// A tool, MCP or subagent call the session log reports, or a question
    /// dialog settled on screen, is the provider working: whatever the screen
    /// paints afterwards, the nudge's error is over. The screen's `●` scan is
    /// not evidence (a finished call in scrollback reads as running), nor are
    /// compacting and a provider retry; a retry that fails paints the same
    /// banner again.
    fn end_recovery_hold_on_work(&mut self) {
        if is_call_activity(self.current_activity.as_ref())
            || matches!(self.current_activity, Some(WorkingActivity::AskingUser(_)))
        {
            self.recovery_hold = None;
        }
    }

    /// Record that a delivery was written to the PTY at `at`. Only the
    /// earliest write of the incarnation is kept.
    pub fn note_delivery_written(&mut self, at: Instant) {
        self.first_delivery_write =
            Some(self.first_delivery_write.map_or(at, |first| first.min(at)));
    }

    /// Whether the current `Errored` state is the provider's answer to input
    /// written at `submitted_at`: the provider reported it at or after that
    /// write. Confirming such an input is not evidence of recovery.
    pub fn error_answers_input(&self, submitted_at: Instant) -> bool {
        matches!(self.state, AgentState::Errored(_))
            && self.provider_error_at.is_some_and(|at| at >= submitted_at)
    }

    /// Whether the current `Errored` state was reported by the provider after
    /// this incarnation's first delivery write. During resume warm-up such an
    /// error is live, not repainted scrollback.
    pub fn live_error_after_write(&self) -> bool {
        self.first_delivery_write
            .is_some_and(|written| self.error_answers_input(written))
    }

    /// Whether the current state is `Errored(AuthFailure)` and the CLI's own
    /// live signed-out chrome is on screen. The chrome is painted by this
    /// process, so the credential failure is current even when the banner
    /// that raised it was repainted from a resumed transcript.
    pub fn auth_failure_is_live(&self) -> bool {
        matches!(&self.state, AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure)
            && self.parser.live_auth_footer(&self.screen_contents())
    }

    /// Whether the current `Errored` state is live rather than possibly a
    /// resume replay: the session log or the footer proved it, the provider
    /// reported it after this incarnation's first write, or it is a credential
    /// failure the live chrome confirms.
    pub fn error_is_live(&self) -> bool {
        self.human_gate_is_proven() || self.live_error_after_write() || self.auth_failure_is_live()
    }

    /// Record positive evidence that a delivery written at `submitted_at`
    /// entered a turn. This clears a provisional delivery error, or a provider
    /// error that predates the write, while preserving live activity. A
    /// provider error reported after the write is that input's answer and
    /// stays.
    pub fn note_delivery_confirmed(&mut self, submitted_at: Instant) -> AgentState {
        self.last_output = Some(Instant::now());
        self.note_write_accepted(submitted_at);
        if self.error_answers_input(submitted_at) {
            return self.state.clone();
        }
        if !matches!(self.state, AgentState::Working(_)) {
            self.current_activity = None;
            self.current_activity_line = None;
            self.state = AgentState::Working(None);
        }
        self.state.clone()
    }

    /// Record that input written at `submitted_at` entered the CLI.
    pub fn note_write_accepted(&mut self, submitted_at: Instant) {
        self.last_confirmed_write = self.last_confirmed_write.max(Some(submitted_at));
    }

    /// Record that the session log opened a turn with, or took into the
    /// running turn, the input written at `written_at`. `None` for a turn this
    /// runtime did not write.
    pub fn note_logged_turn_input(&mut self, written_at: Option<Instant>) {
        self.logged_turn_input_at = written_at;
    }

    /// Record an error from the provider's session log.
    ///
    /// In a resumed session it answers the input of the turn the log is in,
    /// and one logged before an input that has since entered the CLI is
    /// superseded: it changes nothing and returns `None`.
    pub fn note_logged_error(
        &mut self,
        error: AgentError,
        logged_at: Option<Instant>,
    ) -> Option<AgentState> {
        if !self.banners_need_proof {
            return Some(self.note_operational_error(error));
        }
        if logged_at.is_some_and(|at| self.last_confirmed_write.is_some_and(|w| at < w)) {
            return None;
        }
        // A repeat of the current error with no known input keeps its time.
        let known = self
            .state
            .same_reportable_state(&AgentState::Errored(error.clone()))
            .then_some(self.provider_error_at)
            .flatten();
        let state = self.note_operational_error(error);
        self.provider_error_at = self.logged_turn_input_at.or(known);
        Some(state)
    }

    /// Record what the provider's session log says is running: the still-open
    /// tool call, or `None` when it has none.
    ///
    /// Arms the log as the source of activity — from the first call on, the
    /// screen scan in `on_bytes` no longer sets one. A detector that never
    /// receives this (no session file was ever resolved) keeps reporting off
    /// the screen exactly as before.
    ///
    /// Returns the state to publish, or `None` when there is nothing to say.
    /// Deliberately narrow: it publishes ONLY when the agent is already
    /// `Working`, because a tool-result error can move the state to `Errored`
    /// while an activity is still cached, and the log drain runs in the same
    /// handler — an unconditional publish would quietly recover from a live
    /// error. `Idle`, `Errored` and everything else keep their state and get
    /// the cached value applied the next time work resumes.
    pub fn note_tool_activity(&mut self, activity: Option<WorkingActivity>) -> Option<AgentState> {
        self.jsonl_activity = Some(activity.clone());
        // Nothing running is what a live preview already says.
        if activity.is_none() && self.responding_live() {
            return None;
        }
        // Compacting, Retrying and a live AskUserQuestion dialog are screen
        // states, not tool calls. They outrank whatever the log reports and are
        // re-derived from the live screen, so leave them be — the report stays
        // cached and lands once the screen state is gone.
        if matches!(
            self.current_activity,
            Some(WorkingActivity::Compacting)
                | Some(WorkingActivity::Retrying { .. })
                | Some(WorkingActivity::AskingUser(_))
        ) {
            return None;
        }
        self.current_activity = activity;
        self.current_activity_line = None;
        self.end_recovery_hold_on_work();
        if !matches!(self.state, AgentState::Working(_)) {
            return None;
        }
        let next = AgentState::Working(self.current_activity.clone());
        if next == self.state {
            return None;
        }
        self.state = next;
        Some(self.state.clone())
    }

    /// Pin an operational error into the detector so benign repaints cannot
    /// erase the recovery state before real response activity resumes.
    pub fn note_operational_error(&mut self, error: crate::types::AgentError) -> AgentState {
        self.current_activity = None;
        self.current_activity_line = None;
        self.state = AgentState::Errored(error);
        self.provider_error_at = None;
        self.state.clone()
    }

    /// Returns current response_id (managed by acknowledge_jsonl_message).
    pub fn current_response_id(&self) -> u64 {
        self.current_response_id
    }

    /// Maximum number of finalized first-lines retained for re-emission
    /// suppression. Only messages still visible on screen can re-surface as the
    /// "latest" block, so a small bounded window is sufficient.
    const FINALIZED_HISTORY_CAP: usize = 32;

    /// Called when a JSONL-sourced AgentMessage is emitted, with the message
    /// `text`. Advances response_id for the next response, discards a preview
    /// not yet adopted, and records the message's first line so it is not
    /// previewed again under the next response_id (the finished message stays
    /// on screen). Returns the response_id to use for the AgentMessage.
    pub fn acknowledge_jsonl_message(&mut self, text: &str) -> u64 {
        let rid = self.current_response_id;
        self.current_response_id += 1;
        self.pending_preview = None;
        self.preview_candidate = None;
        // Note: preview_emitted is NOT reset here. It is only reset in
        // on_bytes() when a new response block appears on screen: resetting it
        // here would let stale screen content be previewed again under the new
        // response_id.
        // Record the finalized message's first line in the (bounded) finalized
        // set so the *next* response does not re-preview it while it is still on
        // screen — this, not `emitted_first_lines`, is what blocks cross-response
        // stale re-emission. The log's first line is markdown; the screen shows
        // it rendered, so both sides compare by `preview_key`.
        if let Some(key) = text.lines().map(preview_key).find(|k| !k.is_empty()) {
            if !self.finalized_first_lines.contains(&key) {
                self.finalized_first_lines.push_back(key);
                while self.finalized_first_lines.len() > Self::FINALIZED_HISTORY_CAP {
                    self.finalized_first_lines.pop_front();
                }
            }
        }
        // `emitted_first_lines` only guards against intra-response flip-flop
        // (async `●` repaints), so it is scoped per-response: clear it here to
        // bound its growth. Cross-response staleness is handled above.
        self.emitted_first_lines.clear();
        rid
    }

    /// Take the settled preview (at most one per response, only after its
    /// line settled for [`DELTA_SETTLE`]) and, when `adopt` is set, make it
    /// the state: `Working(Responding(line))`, returned for publication. Call
    /// it after the session log has been read, so an acknowledged message has
    /// already discarded its own preview. A preview is only adopted over plain
    /// `Working` or an older preview; a tool, a dialog, compaction, a retry
    /// and every non-working state outrank it, and it is dropped. `adopt` is
    /// cleared while the CLI repaints a resumed transcript: the line is
    /// consumed so it is not previewed once the repaint is over.
    pub fn adopt_preview(&mut self, adopt: bool) -> Option<AgentState> {
        let line = self.pending_preview.take()?;
        self.preview_emitted = true;
        // Record this first line so it won't be previewed again if the
        // response block temporarily cycles out and back as "latest".
        if let Some(ref fl) = self.last_response_first_line {
            self.emitted_first_lines.insert(fl.clone());
        }
        if !adopt {
            return None;
        }
        let preview: String = line.chars().take(RESPONDING_PREVIEW_MAX_CHARS).collect();
        match &self.state {
            AgentState::Working(None) => {}
            AgentState::Working(Some(WorkingActivity::Responding(current)))
                if *current != preview => {}
            _ => return None,
        }
        self.current_activity = Some(WorkingActivity::Responding(preview));
        self.current_activity_line = None;
        self.state = AgentState::Working(self.current_activity.clone());
        Some(self.state.clone())
    }
}

/// Diff two content snapshots, returning genuinely new lines.
///
/// Lines that differ from their previous version by only a single
/// character are treated as cosmetic updates (spinner animation,
/// timer ticks) and excluded from the result.
/// The lines `current` adds to `previous`, repeats kept (order is not
/// meaningful). Trailing chrome common to both is set aside; the longest tail
/// of the previous body that the current body starts with is the scrolled but
/// kept part, and the rest was appended. Without such a tail (in-place edits),
/// each line counts once per copy beyond the copies `previous` had.
fn appended_lines<'a>(previous: &str, current: &'a str) -> Vec<&'a str> {
    if previous == current {
        return Vec::new();
    }
    fn lines(text: &str) -> Vec<&str> {
        text.lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect()
    }
    let prev = lines(previous);
    let curr = lines(current);
    let chrome = prev
        .iter()
        .rev()
        .zip(curr.iter().rev())
        .take_while(|(p, c)| p == c)
        .count();
    let prev_body = &prev[..prev.len() - chrome];
    let curr_body = &curr[..curr.len() - chrome];
    if let Some(kept) = (0..prev_body.len())
        .map(|start| &prev_body[start..])
        .find(|tail| curr_body.starts_with(tail))
    {
        return curr_body[kept.len()..].to_vec();
    }
    let mut prev_copies: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for line in &prev {
        *prev_copies.entry(line).or_default() += 1;
    }
    curr.into_iter()
        .filter(|line| match prev_copies.get_mut(line) {
            Some(copies) if *copies > 0 => {
                *copies -= 1;
                false
            }
            _ => true,
        })
        .collect()
}

fn diff_content(previous: &str, current: &str) -> Vec<String> {
    if previous == current {
        return Vec::new();
    }

    let prev_lines: Vec<&str> = previous
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    let curr_lines: Vec<&str> = current
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();

    // Same number of lines — only in-place edits, no appended content.
    // Return lines that changed structurally. Lines differing by at
    // most 3 characters on a line longer than 20 chars are cosmetic
    // updates (spinner char + timer + token counter) and are excluded.
    if prev_lines.len() == curr_lines.len() {
        return prev_lines
            .iter()
            .zip(curr_lines.iter())
            .filter(|(p, c)| {
                if p == c {
                    return false;
                }
                let diffs = char_diff_count(p, c);
                diffs > 3 || c.len() < 20
            })
            .map(|(_, c)| c.to_string())
            .collect();
    }

    // Different line counts — content was appended or scrolled.
    // Find the longest common suffix to identify genuinely new lines.
    let max_overlap = prev_lines.len().min(curr_lines.len());
    let mut overlap = 0;
    for i in 0..max_overlap {
        let pi = prev_lines.len() - max_overlap + i;
        let ci = curr_lines.len() - max_overlap + i;
        if prev_lines[pi] == curr_lines[ci] {
            if overlap == 0 {
                overlap = max_overlap - i;
            }
        } else {
            overlap = 0;
        }
    }

    if overlap > 0 {
        // Suffix matched — new content is everything BEFORE the suffix
        // that wasn't in the previous content.
        let new_start = curr_lines.len() - overlap;
        let prev_set: std::collections::HashSet<&str> = prev_lines.iter().copied().collect();
        curr_lines[..new_start]
            .iter()
            .filter(|l| !prev_set.contains(**l))
            .map(|l| l.to_string())
            .collect()
    } else if prev_lines.is_empty() {
        curr_lines.iter().map(|l| l.to_string()).collect()
    } else {
        // No suffix match — use set difference.
        let prev_set: std::collections::HashSet<&str> = prev_lines.iter().copied().collect();
        curr_lines
            .iter()
            .filter(|l| !prev_set.contains(**l))
            .map(|l| l.to_string())
            .collect()
    }
}

/// Count character-level differences between two strings.
/// Returns `usize::MAX` if the strings have different lengths.
fn char_diff_count(a: &str, b: &str) -> usize {
    let mut a_chars = a.chars();
    let mut b_chars = b.chars();
    let mut diffs: usize = 0;
    loop {
        match (a_chars.next(), b_chars.next()) {
            (Some(ac), Some(bc)) => {
                if ac != bc {
                    diffs += 1;
                }
            }
            (None, None) => return diffs,
            _ => return usize::MAX,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::claude::ClaudeScreenParser;
    use crate::adapter::mock::SimpleScreenParser;

    /// Let the preview candidate settle, then adopt it: models each read in
    /// a test arriving well apart from the next, as separate repaints do.
    fn settled_previews(d: &mut StateDetector) -> Vec<String> {
        d.settle_preview(Instant::now() + DELTA_SETTLE);
        adopted(d)
    }

    /// Adopt whatever preview has settled, as the supervisor's drain does,
    /// and return its label.
    fn adopted(d: &mut StateDetector) -> Vec<String> {
        match d.adopt_preview(true) {
            Some(AgentState::Working(Some(WorkingActivity::Responding(line)))) => vec![line],
            _ => Vec::new(),
        }
    }

    fn mock_detector() -> StateDetector {
        StateDetector::new(
            Box::new(SimpleScreenParser {
                prompt: "ready>".to_string(),
                response_marker: "working: ".to_string(),
            }),
            Duration::from_millis(50),
        )
    }

    /// A minimal AskUserQuestion dialog: the tab bar's checkbox, one numbered
    /// option, and the footer pair the parser keys off.
    const ASK_USER_SCREEN: &str = concat!(
        "\x1b[2J\x1b[H",
        " ☐ Pick one\r\n",
        "  1. Alpha\r\n",
        "  2. Beta\r\n",
        " Enter to select · Esc to cancel\r\n",
    );

    fn claude_detector() -> StateDetector {
        StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(50))
    }

    #[test]
    fn starting_to_working_on_first_line() {
        let mut d = mock_detector();
        let t = d.on_bytes(b"hello\r\n");
        assert!(t.contains(&AgentState::Working(None)));
        assert_eq!(d.state(), AgentState::Working(None));
    }

    #[test]
    fn working_to_idle_after_quiet_and_prompt() {
        let mut d = mock_detector();
        d.on_bytes(b"out\r\nready> \r\n");
        std::thread::sleep(Duration::from_millis(80));
        let t = d.on_tick(Instant::now());
        assert!(t.contains(&AgentState::Idle));
    }

    #[test]
    fn working_to_idle_when_prompt_has_no_trailing_newline() {
        let mut d = mock_detector();
        d.on_bytes(b"out\r\n");
        d.on_bytes(b"ready> ");
        std::thread::sleep(Duration::from_millis(80));
        let t = d.on_tick(Instant::now());
        assert!(
            t.contains(&AgentState::Idle),
            "prompt without newline should be visible on screen"
        );
    }

    #[test]
    fn error_transition() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        // Real CLI errors are ⎿-prefixed lines.
        let t = d.on_bytes("  ⎿  rate limit hit\r\n".as_bytes());
        assert!(t.iter().any(|s| {
            matches!(s, AgentState::Errored(e) if e.kind == crate::types::AgentErrorKind::RateLimited)
        }));
    }

    fn is_auth_failure(state: &AgentState) -> bool {
        matches!(state, AgentState::Errored(e) if e.kind == crate::types::AgentErrorKind::AuthFailure)
    }

    /// The prompt was written, the provider answered it with an auth error,
    /// and only then did its delivery confirmation arrive. The confirmation is
    /// the input the error answered, not a recovery.
    #[test]
    fn late_confirmation_of_the_answered_input_keeps_the_provider_error() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        let written = Instant::now();
        d.note_delivery_written(written);
        let errored_at = written + Duration::from_millis(100);
        d.on_bytes_at(
            "  ⎿  Not logged in · Please run /login\r\n".as_bytes(),
            errored_at,
        );
        assert!(is_auth_failure(&d.state()));
        assert!(d.error_answers_input(written));
        assert!(d.live_error_after_write());
        assert!(is_auth_failure(&d.note_delivery_confirmed(written)));
        assert!(is_auth_failure(&d.state()));
        // Input written after the error is new evidence and clears it.
        assert_eq!(
            d.note_delivery_confirmed(errored_at + Duration::from_millis(1)),
            AgentState::Working(None)
        );
    }

    /// A retry written while the agent already holds an auth failure is
    /// answered by the same error. The repeat emits no transition, yet the
    /// retry's late confirmation must still keep it.
    #[test]
    fn a_repeated_identical_error_answers_the_retry_written_before_it() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        let first_at = Instant::now();
        d.on_bytes_at(
            "  ⎿  Not logged in · Please run /login\r\n".as_bytes(),
            first_at,
        );
        assert!(is_auth_failure(&d.state()));
        let retry_written = first_at + Duration::from_millis(100);
        d.note_delivery_written(retry_written);
        assert!(!d.error_answers_input(retry_written));
        let repeated = d.on_bytes_at(
            "> retry\r\n  ⎿  Not logged in · Please run /login\r\n".as_bytes(),
            retry_written + Duration::from_millis(50),
        );
        assert!(repeated.is_empty(), "the repeat is not a new transition");
        assert!(d.error_answers_input(retry_written));
        assert!(is_auth_failure(&d.note_delivery_confirmed(retry_written)));
    }

    #[test]
    fn appended_lines_keep_repeats_across_scroll_and_chrome() {
        let err = "⎿  Not logged in · Please run /login";
        let prev = format!("a\n{err}\n> \nstatus");
        // Scrolled by one line, retry echoed, same error repainted below it.
        let curr = format!("{err}\n> retry\n{err}\n> \nstatus");
        let mut appended = super::appended_lines(&prev, &curr);
        appended.sort_unstable();
        assert_eq!(appended, vec!["> retry", err]);
        assert!(super::appended_lines(&prev, &prev).is_empty());
        // An in-place chrome change appends only the changed line.
        let chrome_only = format!("a\n{err}\n> \nstatus 2");
        assert_eq!(super::appended_lines(&prev, &chrome_only), vec!["status 2"]);
        // A fresh error under an unchanged history is one occurrence.
        let fresh = format!("a\n{err}\n> \n{err}\nstatus");
        assert_eq!(super::appended_lines(&prev, &fresh), vec![err]);
    }

    #[test]
    fn confirmation_clears_a_provider_error_older_than_the_write() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        let errored_at = Instant::now();
        d.on_bytes_at(
            "  ⎿  Not logged in · Please run /login\r\n".as_bytes(),
            errored_at,
        );
        let written = errored_at + Duration::from_millis(100);
        d.note_delivery_written(written);
        assert!(!d.error_answers_input(written));
        // A repainted error from before this incarnation wrote anything.
        assert!(!d.live_error_after_write());
        assert_eq!(
            d.note_delivery_confirmed(written),
            AgentState::Working(None)
        );
    }

    /// Paint a full Claude screen: `history` above the composer, and the
    /// optional live footer on the bypass line below it.
    fn claude_screen(history: &[&str], footer: bool) -> Vec<u8> {
        let rule = "─".repeat(60);
        let mut out = String::from("\x1b[2J\x1b[H");
        for line in history {
            out.push_str(line);
            out.push_str("\r\n");
        }
        out.push_str(&format!("{rule}\r\n❯ \r\n{rule}\r\n"));
        out.push_str("  ⏵⏵ bypass permissions on (shift+tab to cycle)");
        if footer {
            out.push_str("          Not logged in · Run /login");
        }
        out.into_bytes()
    }

    const AUTH_BANNER: &str = "  ⎿  Not logged in · Please run /login";

    /// The answer to a retry repeats the banner still in scrollback, so
    /// `diff_content` drops it. Once a confirmation has cleared the older
    /// error, the appended copy must still put the agent back in Errored, and
    /// as the answer to the write.
    #[test]
    fn a_repeated_banner_under_its_older_copy_re_enters_errored() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(
            &claude_screen(&["❯ old task", AUTH_BANNER, "✻ Cooked for 0s"], true),
            t0,
        );
        assert!(
            matches!(d.state(), AgentState::Errored(e) if e.kind == AgentErrorKind::AuthFailure)
        );
        let written = t0 + Duration::from_millis(100);
        d.note_delivery_written(written);
        assert_eq!(
            d.note_delivery_confirmed(written),
            AgentState::Working(None)
        );

        let answered_at = written + Duration::from_millis(100);
        let transitions = d.on_bytes_at(
            &claude_screen(
                &[
                    "❯ old task",
                    AUTH_BANNER,
                    "✻ Cooked for 0s",
                    "❯ continue",
                    AUTH_BANNER,
                    "✻ Crunched for 0s",
                ],
                true,
            ),
            answered_at,
        );
        assert!(
            transitions.iter().any(|s| matches!(
                s,
                AgentState::Errored(e) if e.kind == AgentErrorKind::AuthFailure
                    && e.message.as_deref() == Some("Not logged in · Please run /login")
            )),
            "{transitions:?}"
        );
        assert!(d.live_error_after_write());
        assert!(d.error_answers_input(written));
    }

    fn resumed_detector() -> StateDetector {
        StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(50))
            .with_banner_proof(true)
    }

    /// A replayed banner is transcript text: the session starts and settles
    /// Idle, and nothing that merely repaints it raises an error.
    #[test]
    fn a_resumed_banner_without_proof_never_holds_or_raises() {
        let mut d = resumed_detector();
        let t0 = Instant::now();
        let wide = format!("\u{276f} Continue fixing the failing tests\r\n{AUTH_BANNER}");
        let wrapped = format!("\u{276f} Continue fixing\r\n  the failing tests\r\n{AUTH_BANNER}");
        let torn = format!("\u{276f} Continue fixing\r\n{AUTH_BANNER}");
        assert_eq!(
            d.on_bytes_at(&claude_screen(&[AUTH_BANNER], false), t0),
            vec![AgentState::Working(None)]
        );
        d.on_bytes_at(&claude_screen(&[wide.as_str()], false), t0);
        assert_eq!(
            d.on_tick(t0 + Duration::from_secs(1)),
            vec![AgentState::Idle]
        );
        assert!(d.screen_reads_idle());
        d.note_delivery_written(t0 + Duration::from_secs(2));
        d.note_input_sent();
        let twice = format!("{wide}\r\n{torn}");
        for (n, history) in [&wrapped, &torn, &wide, &twice, &wrapped]
            .into_iter()
            .enumerate()
        {
            d.resize(if n % 2 == 0 { 20 } else { 40 }, 80);
            let out = d.on_bytes_at(
                &claude_screen(&[history.as_str()], false),
                t0 + Duration::from_secs(3 + n as u64),
            );
            assert!(
                !out.iter().any(|s| matches!(s, AgentState::Errored(_))),
                "{n}: {out:?}"
            );
        }
        assert!(!d.error_is_live());
    }

    /// The footer proves the banner when it appears, once: a retry confirmed
    /// after it is not undone by the next repaint.
    #[test]
    fn a_late_footer_proves_a_resumed_banner_once() {
        let mut d = resumed_detector();
        let t0 = Instant::now();
        d.on_bytes_at(&claude_screen(&[AUTH_BANNER], false), t0);
        d.on_tick(t0 + Duration::from_secs(1));
        assert_eq!(d.state(), AgentState::Idle);
        let out = d.on_bytes_at(
            &claude_screen(&[AUTH_BANNER], true),
            t0 + Duration::from_secs(9),
        );
        assert!(
            matches!(&out[..], [AgentState::Errored(e)] if e.kind == AgentErrorKind::AuthFailure),
            "{out:?}"
        );
        assert!(d.error_is_live() && !d.screen_reads_idle());
        assert!(d.on_tick(t0 + Duration::from_secs(20)).is_empty());
        d.note_delivery_confirmed(t0 + Duration::from_secs(21));
        assert!(d
            .on_bytes_at(
                &claude_screen(&[AUTH_BANNER], true),
                t0 + Duration::from_secs(22)
            )
            .is_empty());
        assert!(matches!(d.state(), AgentState::Working(_)));
        // Still signed out when the screen settles, with no log: it is back, once.
        let settled = t0 + Duration::from_secs(60);
        let out = d.on_tick(settled);
        assert!(
            matches!(&out[..], [AgentState::Errored(e)] if e.kind == AgentErrorKind::AuthFailure),
            "{out:?}"
        );
        assert!(d.on_tick(settled + Duration::from_secs(5)).is_empty());
        // Signed in: the footer is gone and the next prompt settles Idle.
        d.on_bytes_at(
            &claude_screen(&[AUTH_BANNER], false),
            settled + Duration::from_secs(6),
        );
        d.note_delivery_confirmed(settled + Duration::from_secs(7));
        assert_eq!(
            d.on_tick(settled + Duration::from_secs(20)),
            vec![AgentState::Idle]
        );
    }

    /// No session log: the repaint that empties the composer also brings the
    /// footer. Confirming that same prompt keeps the failure.
    #[test]
    fn footer_proof_survives_the_confirmation_of_its_own_prompt() {
        let mut d = resumed_detector();
        let t0 = Instant::now();
        d.on_bytes_at(&claude_screen(&[AUTH_BANNER], false), t0);
        let written = t0 + Duration::from_secs(1);
        d.note_delivery_written(written);
        d.on_bytes_at(
            &claude_screen(&[AUTH_BANNER, "\u{276f} continue", AUTH_BANNER], true),
            t0 + Duration::from_secs(2),
        );
        assert!(is_auth_failure(&d.note_delivery_confirmed(written)));
        assert!(matches!(
            d.note_delivery_confirmed(t0 + Duration::from_secs(3)),
            AgentState::Working(_)
        ));
    }

    /// The live signed-out footer makes a replayed credential banner current;
    /// without it a replayed banner stays a replay candidate.
    #[test]
    fn auth_failure_is_live_only_with_the_live_footer() {
        let history = ["❯ old task", AUTH_BANNER, "✻ Cooked for 0s"];
        let mut live = claude_detector();
        live.on_bytes(&claude_screen(&history, true));
        assert!(live.auth_failure_is_live());
        assert!(live.error_is_live());
        assert!(!live.live_error_after_write());

        let mut replay = claude_detector();
        replay.on_bytes(&claude_screen(&history, false));
        assert!(
            matches!(replay.state(), AgentState::Errored(e) if e.kind == AgentErrorKind::AuthFailure)
        );
        assert!(!replay.auth_failure_is_live());
        assert!(!replay.error_is_live());
    }

    /// A fresh signed-out CLI with no banner reaches Idle: the footer alone is
    /// never an error.
    #[test]
    fn the_signed_out_footer_alone_settles_idle() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(&claude_screen(&["Welcome back"], true), t0);
        let transitions = d.on_tick(t0 + Duration::from_secs(5));
        assert_eq!(transitions, vec![AgentState::Idle]);
        assert!(!d.auth_failure_is_live());
        assert!(!d.error_is_live());
    }

    #[test]
    fn confirmation_clears_a_runtime_provisional_error() {
        let mut d = mock_detector();
        let written = Instant::now();
        d.note_delivery_written(written);
        d.note_operational_error(crate::types::AgentError {
            kind: crate::types::AgentErrorKind::Unknown,
            provider_code: Some("input_delivery_unconfirmed".into()),
            message: None,
        });
        assert!(!d.error_answers_input(written));
        assert!(!d.live_error_after_write());
        assert_eq!(
            d.note_delivery_confirmed(written),
            AgentState::Working(None)
        );
    }

    #[test]
    fn the_first_write_is_the_earliest_one_noted() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        let first = Instant::now();
        d.note_delivery_written(first + Duration::from_millis(500));
        d.note_delivery_written(first);
        d.on_bytes_at(
            "  ⎿  Not logged in · Please run /login\r\n".as_bytes(),
            first + Duration::from_millis(200),
        );
        assert!(d.live_error_after_write());
    }

    #[test]
    fn quota_exceeded_transition() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        let t = d.on_bytes(
            "  ⎿  You're out of extra usage · resets 8pm (Europe/Istanbul)\r\n".as_bytes(),
        );
        assert!(t.iter().any(|s| {
            matches!(
                s,
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                    ..
                })
            )
        }));
    }

    #[test]
    fn errored_persists_across_benign_redraw() {
        // Regression: the CLI repaints the `⎿ …out of extra usage…` line and
        // surrounding chrome while waiting for quota reset. Prior to the fix,
        // every benign non-error line in `new_lines` flipped `Errored → Working`,
        // producing errored↔working oscillation at frame rate.
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        d.on_bytes("  ⎿  You're out of extra usage · resets 8pm (UTC)\r\n".as_bytes());
        assert!(matches!(
            d.state(),
            AgentState::Errored(crate::types::AgentError {
                kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ));

        // A benign non-error non-response-block line must not exit Errored.
        let transitions = d.on_bytes(b"  some unrelated status text\r\n");
        assert!(
            !transitions
                .iter()
                .any(|s| matches!(s, AgentState::Working(_))),
            "benign redraw must not transition Errored→Working, got: {transitions:?}"
        );
        assert!(matches!(
            d.state(),
            AgentState::Errored(crate::types::AgentError {
                kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ));
    }

    /// Two API-error banners that classify the same but read differently must
    /// produce ONE transition, not one per repaint.
    ///
    /// This is `same_reportable_state` doing its job at the detector: the
    /// provider's prose varies between renders (a truncated retry countdown, a
    /// reworded 5xx blurb) while the kind and the provider code do not.
    #[test]
    fn a_reworded_banner_of_the_same_kind_does_not_re_emit() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");

        let first = d.on_bytes(
            "● API Error: 500 Internal server error. Try again in a moment.\r\n".as_bytes(),
        );
        assert_eq!(
            first
                .iter()
                .filter(|s| matches!(s, AgentState::Errored(_)))
                .count(),
            1,
            "the first banner must emit exactly one Errored, got: {first:?}"
        );

        // Same frame, same kind, different words. The message differs; the
        // kind and `api_error` provider code do not.
        let second = d.on_bytes(
            "● API Error: 500 Internal server error. This is a server-side issue.\r\n".as_bytes(),
        );
        assert!(
            !second.iter().any(|s| matches!(s, AgentState::Errored(_))),
            "a reworded banner of the same kind must not re-emit, got: {second:?}"
        );

        // A genuinely different kind still emits.
        let third = d.on_bytes("● API Error: 529 Overloaded. Try again shortly.\r\n".as_bytes());
        assert!(
            third.iter().any(|s| matches!(
                s,
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::Overloaded,
                    ..
                })
            )),
            "a different kind must still emit, got: {third:?}"
        );
    }

    fn errored_states(states: &[AgentState]) -> Vec<&crate::types::AgentError> {
        states
            .iter()
            .filter_map(|state| match state {
                AgentState::Errored(error) => Some(error),
                _ => None,
            })
            .collect()
    }

    /// A read can end mid-repaint. The torn `API Error:` line names nothing
    /// the classifier knows; the read that completes it names the real,
    /// retryable failure, and only that one is published.
    #[test]
    fn a_torn_api_error_line_publishes_only_its_completed_kind() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(b"x\r\n", t0);

        let torn = d.on_bytes_at("● API Error: Conn".as_bytes(), t0);
        assert!(
            errored_states(&torn).is_empty(),
            "torn line published: {torn:?}"
        );
        assert!(d.has_error_candidate());

        let completed = d.on_bytes_at(
            "ection error. Retrying shortly.\r\n".as_bytes(),
            t0 + Duration::from_millis(20),
        );
        let errors = errored_states(&completed);
        assert_eq!(errors.len(), 1, "{completed:?}");
        assert_eq!(errors[0].kind, crate::types::AgentErrorKind::Network);
        assert!(!d.has_error_candidate());

        let later = d.on_tick(t0 + Duration::from_secs(1));
        assert!(errored_states(&later).is_empty(), "{later:?}");
    }

    /// A complete banner the classifier cannot name still reports `Unknown`,
    /// once it has stayed on screen for `DELTA_SETTLE` — from a tick, with no
    /// further output.
    #[test]
    fn an_unclassifiable_api_error_settles_from_a_tick() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(b"x\r\n", t0);
        let read = d.on_bytes_at("● API Error: zq-77 gremlin\r\n".as_bytes(), t0);
        assert!(errored_states(&read).is_empty(), "{read:?}");

        assert!(d.settle_error_candidate(t0 + DELTA_SETTLE / 2).is_none());
        let settled = d.on_tick(t0 + DELTA_SETTLE);
        let errors = errored_states(&settled);
        assert_eq!(errors.len(), 1, "{settled:?}");
        assert_eq!(errors[0].kind, crate::types::AgentErrorKind::Unknown);
        assert_eq!(
            errors[0].provider_code.as_deref(),
            Some(crate::adapter::claude::CLAUDE_API_ERROR_CODE)
        );
        // It answers an input written before it was first painted.
        assert!(d.error_answers_input(t0));
    }

    /// A delivery whose confirmation budget expires is answered by the held
    /// provider error, published without waiting for it to settle.
    #[test]
    fn a_held_error_answering_an_input_flushes_on_demand() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(b"x\r\n", t0);
        let written = t0 + Duration::from_millis(5);
        d.on_bytes_at(
            "● API Error: zq-77 gremlin\r\n".as_bytes(),
            t0 + Duration::from_millis(10),
        );
        assert!(d
            .flush_error_candidate_answering(t0 + Duration::from_millis(50))
            .is_none());
        let flushed = d.flush_error_candidate_answering(written).expect("flushed");
        assert!(matches!(
            flushed,
            AgentState::Errored(crate::types::AgentError {
                kind: crate::types::AgentErrorKind::Unknown,
                ..
            })
        ));
        assert!(!d.has_error_candidate());
    }

    #[test]
    fn errored_exits_on_new_response_block() {
        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");
        d.on_bytes("  ⎿  You're out of extra usage · resets 8pm (UTC)\r\n".as_bytes());
        assert!(matches!(
            d.state(),
            AgentState::Errored(crate::types::AgentError {
                kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ));

        // A genuinely-new assistant response block legitimately clears Errored.
        let transitions = d.on_bytes("⏺ Recovering after reset.\r\n".as_bytes());
        assert!(
            transitions
                .iter()
                .any(|s| matches!(s, AgentState::Working(_))),
            "new response block must transition Errored→Working, got: {transitions:?}"
        );
        assert_eq!(d.state(), AgentState::Working(None));
    }

    #[test]
    fn retrying_clears_when_agent_resumes_after_retry() {
        // Regression: the UI status line stayed on `Retrying · API error (2/10)`
        // long after the agent resumed working. `Retrying` is a screen-state
        // activity kept alive across a genuinely-new response block while the
        // retry line is on screen, but the guard used the stale preserved
        // `current_activity` instead of the live screen — so once the retry line
        // was superseded/gone, the activity was never cleared and the agent was
        // stranded reporting Retrying.
        use crate::types::WorkingActivity;

        let mut d = claude_detector();
        d.on_bytes(b"x\r\n");

        // Provider-side auto-retry line on screen → Working(Retrying{2/10}).
        d.on_bytes("✻ API error · Retrying in 3s · attempt 2/10\r\n".as_bytes());
        assert!(
            matches!(
                d.state(),
                AgentState::Working(Some(WorkingActivity::Retrying {
                    attempt: 2,
                    max: Some(10),
                    ..
                }))
            ),
            "expected Working(Retrying{{2/10}}) while the retry line is on screen, got: {:?}",
            d.state()
        );

        // The agent resumes: a new `⏺` response bullet now sits below the retry
        // line, so `detect_retrying` treats it as superseded (None). The stale
        // Retrying activity must clear and the detector must emit Working(None).
        let transitions = d.on_bytes("⏺ Resumed and moving on.\r\n".as_bytes());
        assert!(
            transitions.contains(&AgentState::Working(None)),
            "resumed work must emit Working(None) to clear the stale Retrying, \
             got: {transitions:?}"
        );
        assert_eq!(
            d.state(),
            AgentState::Working(None),
            "agent must not stay stuck on Retrying after resuming work"
        );
    }

    #[test]
    fn errored_to_idle_via_tick() {
        // After the CLI auto-picks "Stop and wait for limit to reset" from the
        // rate-limit dialog, the screen settles on a clean `❯` prompt. The
        // tick path should then transition Errored→Idle without needing a new
        // response block.
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes(b"x\r\n");
        d.on_bytes("  ⎿  You're out of extra usage · resets 8pm (UTC)\r\n".as_bytes());
        assert!(matches!(
            d.state(),
            AgentState::Errored(crate::types::AgentError {
                kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ));

        // Feed a settled screen: response + separators + empty prompt + status bar.
        // No active spinner so `is_idle` returns true.
        d.on_bytes(
            concat!(
                "● Paused.\r\n",
                "────────────────────────────────────────\r\n",
                "❯ \r\n",
                "────────────────────────────────────────\r\n",
                "  ⏵⏵ bypass permissions on\r\n",
            )
            .as_bytes(),
        );

        let tick_t = d.on_tick(Instant::now() + Duration::from_secs(10));
        assert!(
            tick_t.iter().any(|s| matches!(s, AgentState::Idle)),
            "expected Errored→Idle via tick on clean prompt, got: {tick_t:?}"
        );
        assert_eq!(d.state(), AgentState::Idle);
    }

    #[test]
    fn live_quota_banner_stays_errored_via_tick() {
        // A live quota banner at a settled, empty prompt is a block until reset —
        // the tick must keep the agent `Errored(QuotaExceeded)`, never settle it
        // to `Idle` the way a recovered/stale banner does
        // (`errored_to_idle_via_tick`).
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes(b"x\r\n");
        d.on_bytes(
            "  \u{23bf}  You've hit your session limit \u{b7} resets 3:20pm (UTC)\r\n".as_bytes(),
        );
        // A finished turn settles below the banner: no `\u{25cf}` bullet, no active
        // spinner — so the banner is the newest, non-stale error and `is_idle` is
        // true (empty prompt).
        d.on_bytes(
            concat!(
                "\u{273b} Crunched for 0s\r\n",
                "\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\r\n",
                "\u{276f} \r\n",
                "\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\r\n",
                "  \u{23f5}\u{23f5} bypass permissions on\r\n",
            )
            .as_bytes(),
        );
        assert!(
            matches!(
                d.state(),
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                    ..
                })
            ),
            "banner as newest content must enter Errored(QuotaExceeded), got: {:?}",
            d.state()
        );

        let tick_t = d.on_tick(Instant::now() + Duration::from_secs(10));
        assert!(
            !tick_t.iter().any(|s| matches!(s, AgentState::Idle)),
            "a live quota block must not settle Idle on tick, got: {tick_t:?}"
        );
        assert!(
            matches!(
                d.state(),
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::QuotaExceeded(_),
                    ..
                })
            ),
            "final state must stay Errored(QuotaExceeded), got: {:?}",
            d.state()
        );
    }

    /// The screen Claude Code 2.1.326 leaves when a cap is reached as a turn
    /// completes: the model's last message, the turn summary, the
    /// auto-continue notice, then an empty prompt.
    fn auto_continue_quota_screen() -> &'static str {
        concat!(
            "\u{25cf} Your usage limit has been reached, so I stopped partway through step 9d.\r\n",
            "\u{273b} Worked for 27m 12s\r\n",
            "\u{25cf} Usage limit reached \u{b7} continuing automatically at 10:10pm \u{b7} esc to cancel\r\n",
            "\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\r\n",
            "\u{276f} \r\n",
            "\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\r\n",
            "  \u{23f5}\u{23f5} bypass permissions on\r\n",
        )
    }

    #[test]
    fn auto_continue_notice_holds_quota_until_work_resumes() {
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes(b"x\r\n");
        let transitions = d.on_bytes(auto_continue_quota_screen().as_bytes());
        assert!(
            matches!(
                d.state(),
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::QuotaExceeded(Some(_)),
                    ..
                })
            ),
            "the notice must enter Errored(QuotaExceeded) with a reset, got: {:?}",
            d.state()
        );
        assert!(
            !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
            "an idle prompt under the notice must not report Idle, got: {transitions:?}"
        );

        let tick = d.on_tick(Instant::now() + Duration::from_secs(10));
        assert!(
            !tick.iter().any(|s| matches!(s, AgentState::Idle)),
            "the tick must hold the block, got: {tick:?}"
        );
        assert!(matches!(d.state(), AgentState::Errored(_)));

        // The CLI continues at reset and repaints with the model's answer
        // below the notice, above the composer.
        let repaint = auto_continue_quota_screen().replacen(
            "\u{2500}",
            "\u{25cf} Picking up the app-side wiring.\r\n\u{2500}",
            1,
        );
        let resumed = d.on_bytes(format!("\x1b[2J\x1b[H{repaint}").as_bytes());
        assert!(
            resumed.iter().any(|s| matches!(s, AgentState::Working(_))),
            "output below the notice must clear the block, got: {resumed:?}"
        );
    }

    /// A banner only a human can answer sits above the empty composer: the
    /// unchanged screen must never decay to Idle, which would read as recovery
    /// and cancel the coordinator's no-recovery close.
    #[test]
    fn a_human_only_api_error_above_an_empty_prompt_never_turns_idle() {
        for (banner, kind) in [
            (
                "\u{25cf} API Error: 402 {\"type\":\"error\",\"error\":{\"message\":\"Your credit balance is too low\"}}",
                crate::types::AgentErrorKind::InsufficientCredits,
            ),
            (
                "\u{25cf} API Error: 400 prompt is too long: 210000 tokens > 200000 maximum",
                crate::types::AgentErrorKind::ContextExhausted,
            ),
        ] {
            let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
            d.on_bytes(b"x\r\n");
            let screen = format!(
                "\u{276f} do the thing\r\n{banner}\r\n\r\n\u{2500}\u{2500}\u{2500}\u{2500}\r\n\u{276f} \r\n\u{2500}\u{2500}\u{2500}\u{2500}\r\n  \u{23f5}\u{23f5} bypass permissions on\r\n"
            );
            let mut seen = d.on_bytes(screen.as_bytes());
            let start = Instant::now();
            for secs in [1, 5, 30, 120] {
                seen.extend(d.on_tick(start + Duration::from_secs(secs)));
            }
            assert!(
                seen.iter().any(|s| matches!(
                    s,
                    AgentState::Errored(crate::types::AgentError { kind: k, .. }) if *k == kind
                )),
                "{banner}: expected Errored({kind:?}), got {seen:?}"
            );
            assert!(
                !seen.iter().any(|s| matches!(s, AgentState::Idle)),
                "{banner}: the unchanged prompt must not report Idle, got {seen:?}"
            );
            assert!(matches!(d.state(), AgentState::Errored(_)), "{banner}");
        }
    }

    /// A `continue` nudge is an attempt: the prompt it returns to under the
    /// same live error is not recovery, and only a new response ends it.
    #[test]
    fn a_recovery_nudge_that_returns_to_the_prompt_keeps_the_error() {
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes(b"x\r\n");
        let composer = "\u{2500}\u{2500}\u{2500}\u{2500}\r\n\u{276f} \r\n\u{2500}\u{2500}\u{2500}\u{2500}\r\n  \u{23f5}\u{23f5} bypass permissions on\r\n";
        let screen =
            format!("\u{276f} do the thing\r\n\u{25cf} API Error: zq-77\r\n\r\n{composer}");
        d.on_bytes(screen.as_bytes());
        let start = Instant::now();
        d.settle_error_candidate(start + Duration::from_secs(1));
        let AgentState::Errored(error) = d.state() else {
            panic!("expected the api error to settle, got {:?}", d.state());
        };
        assert_eq!(error.kind, crate::types::AgentErrorKind::Unknown);
        d.on_tick(start + Duration::from_secs(2));
        assert_eq!(
            d.state(),
            AgentState::Idle,
            "the nudge fires from this Idle"
        );

        d.note_recovery_nudge_sent(error.clone());
        assert!(matches!(d.state(), AgentState::Working(_)));
        let again = format!(
            "\x1b[2J\x1b[H\u{276f} do the thing\r\n\u{25cf} API Error: zq-77\r\n\u{276f} continue\r\n\u{25cf} API Error: zq-77\r\n\r\n{composer}"
        );
        d.on_bytes(again.as_bytes());
        let later = Instant::now();
        for secs in [1, 5, 30] {
            d.on_tick(later + Duration::from_secs(secs));
            assert_eq!(d.state(), AgentState::Errored(error.clone()), "{secs}s");
        }

        let resumed = format!(
            "\x1b[2J\x1b[H\u{276f} continue\r\n\u{25cf} API Error: zq-77\r\n\u{25cf} Picking up where I left off.\r\n\r\n{composer}"
        );
        let transitions = d.on_bytes(resumed.as_bytes());
        assert!(
            transitions
                .iter()
                .any(|s| matches!(s, AgentState::Working(_))),
            "a new response ends the error, got {transitions:?}"
        );
        d.on_tick(Instant::now() + Duration::from_secs(1));
        assert_eq!(d.state(), AgentState::Idle);
    }

    /// A retry that answers `continue` with tool work only (no prose) is
    /// recovery: the next quiet tick settles Idle, never the old error.
    #[test]
    fn a_recovery_nudge_answered_by_tool_work_settles_idle() {
        let composer = "\u{2500}\u{2500}\u{2500}\u{2500}\r\n\u{276f} \r\n\u{2500}\u{2500}\u{2500}\u{2500}\r\n  \u{23f5}\u{23f5} bypass permissions on\r\n";
        for answer in [
            // The tool call and its result sit below the banner.
            format!(
                "\x1b[2J\x1b[H\u{276f} do the thing\r\n\u{25cf} API Error: zq-77\r\n\u{276f} continue\r\n\u{25cf} Bash(ls)\r\n  \u{23bf}  README.md\r\n\r\n{composer}"
            ),
            // The banner scrolled away under the tool output.
            format!(
                "\x1b[2J\x1b[H\u{25cf} Bash(ls)\r\n  \u{23bf}  README.md\r\n\r\n{composer}"
            ),
        ] {
            let mut d =
                StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
            d.on_bytes(b"x\r\n");
            d.on_bytes(
                format!("\u{276f} do the thing\r\n\u{25cf} API Error: zq-77\r\n\r\n{composer}")
                    .as_bytes(),
            );
            let start = Instant::now();
            d.settle_error_candidate(start + Duration::from_secs(1));
            let AgentState::Errored(error) = d.state() else {
                panic!("expected the api error to settle, got {:?}", d.state());
            };
            d.on_tick(start + Duration::from_secs(2));
            d.note_recovery_nudge_sent(error);
            let mut seen = d.on_bytes(answer.as_bytes());
            let later = Instant::now();
            for secs in [1, 5] {
                seen.extend(d.on_tick(later + Duration::from_secs(secs)));
            }
            assert!(
                !seen.iter().any(|s| matches!(s, AgentState::Errored(_))),
                "the old error must not come back after tool work, got {seen:?}"
            );
            assert_eq!(d.state(), AgentState::Idle, "{answer}");
        }
    }

    /// A finished tool call in scrollback above the banner is history: a
    /// `continue` that echoes and returns to the prompt, with or without the
    /// same error again, never reads as tool work and keeps the error.
    #[test]
    fn a_recovery_nudge_over_tool_scrollback_keeps_the_error() {
        let composer = "\u{2500}\u{2500}\u{2500}\u{2500}\r\n\u{276f} \r\n\u{2500}\u{2500}\u{2500}\u{2500}\r\n  \u{23f5}\u{23f5} bypass permissions on\r\n";
        let history = "\u{276f} list it\r\n\u{25cf} Bash(ls)\r\n  \u{23bf}  README.md\r\n\u{25cf} API Error: zq-77\r\n";
        for repeated in ["", "\u{25cf} API Error: zq-77\r\n"] {
            let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
            d.on_bytes(b"x\r\n");
            d.on_bytes(format!("{history}\r\n{composer}").as_bytes());
            let start = Instant::now();
            d.settle_error_candidate(start + Duration::from_secs(1));
            let AgentState::Errored(error) = d.state() else {
                panic!("expected the api error to settle, got {:?}", d.state());
            };
            d.on_tick(start + Duration::from_secs(2));
            d.note_recovery_nudge_sent(error.clone());

            let mut seen = d.on_bytes(
                format!("\x1b[2J\x1b[H{history}\u{276f} continue\r\n{repeated}\r\n{composer}")
                    .as_bytes(),
            );
            let later = Instant::now();
            for secs in [1, 5, 30] {
                seen.extend(d.on_tick(later + Duration::from_secs(secs)));
            }
            assert!(
                !seen
                    .iter()
                    .any(|s| matches!(s, AgentState::Working(Some(_)) | AgentState::Idle)),
                "scrollback is not recovery, got {seen:?}"
            );
            assert_eq!(
                d.state(),
                AgentState::Errored(error),
                "repeated: {repeated:?}"
            );
        }
    }

    /// Tool activity the session log reports after `continue` is recovery even
    /// when the screen only ever shows a passing spinner and then the old
    /// banner above a quiet prompt; a spinner alone is not.
    #[test]
    fn a_recovery_nudge_answered_by_logged_tool_activity_settles_idle() {
        let composer = "\u{2500}\u{2500}\u{2500}\u{2500}\r\n\u{276f} \r\n\u{2500}\u{2500}\u{2500}\u{2500}\r\n  \u{23f5}\u{23f5} bypass permissions on\r\n";
        let banner = "\u{276f} do the thing\r\n\u{25cf} API Error: zq-77\r\n\u{276f} continue\r\n";
        for logged_tool in [true, false] {
            let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
            d.on_bytes(b"x\r\n");
            d.on_bytes(
                format!("\u{276f} do the thing\r\n\u{25cf} API Error: zq-77\r\n\r\n{composer}")
                    .as_bytes(),
            );
            let start = Instant::now();
            d.settle_error_candidate(start + Duration::from_secs(1));
            let AgentState::Errored(error) = d.state() else {
                panic!("expected the api error to settle, got {:?}", d.state());
            };
            d.on_tick(start + Duration::from_secs(2));
            d.note_recovery_nudge_sent(error.clone());

            let mut seen = d.on_bytes(
                format!("\x1b[2J\x1b[H{banner}\u{273b} Thinking\u{2026}\r\n\r\n{composer}")
                    .as_bytes(),
            );
            if logged_tool {
                let published =
                    d.note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into())));
                assert!(
                    matches!(
                        published,
                        Some(AgentState::Working(Some(WorkingActivity::ToolCall(_))))
                    ),
                    "{published:?}"
                );
            }
            seen.extend(d.on_bytes(format!("\x1b[2J\x1b[H{banner}\r\n{composer}").as_bytes()));
            let later = Instant::now();
            for secs in [1, 5] {
                seen.extend(d.on_tick(later + Duration::from_secs(secs)));
            }
            if logged_tool {
                assert!(
                    !seen.iter().any(|s| matches!(s, AgentState::Errored(_))),
                    "the old error must not come back after logged tool work, got {seen:?}"
                );
                assert_eq!(d.state(), AgentState::Idle);
            } else {
                assert_eq!(
                    d.state(),
                    AgentState::Errored(error),
                    "a spinner alone is not recovery"
                );
            }
        }
    }

    #[test]
    fn auto_continue_notice_reset_reads_in_the_child_zone() {
        // The child runs in Europe/Istanbul (UTC+3, no DST) whatever zone the
        // runtime has: its `10:10pm` is 19:10 UTC.
        let zone = ResetZone::Named("Europe/Istanbul".parse().unwrap());
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0))
            .with_reset_zone(zone);
        let before = chrono::Utc::now();
        d.on_bytes(b"x\r\n");
        d.on_bytes(auto_continue_quota_screen().as_bytes());
        let AgentState::Errored(crate::types::AgentError {
            kind: crate::types::AgentErrorKind::QuotaExceeded(Some(reset)),
            ..
        }) = d.state()
        else {
            panic!(
                "expected Errored(QuotaExceeded(Some)), got: {:?}",
                d.state()
            );
        };
        use chrono::Timelike;
        assert_eq!((reset.hour(), reset.minute()), (19, 10));
        assert!(reset > before && reset - before <= chrono::Duration::days(1));
    }

    #[test]
    fn live_quota_banner_reports_from_a_screen_that_does_not_read_idle() {
        // The tick's quota branch used to sit behind `is_idle`, so the block was
        // only visible on the subset of halted screens that happened to look like
        // a finished turn. A CLI that parks on its own chrome is just as halted
        // and reports just as little, and there is no further output coming to
        // change either fact.
        //
        // Here the screen ends on the rate-limit menu: no composer, so `is_idle`
        // is false, and the newest error line is a live banner with nothing
        // working below it.
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes(b"x\r\n");
        d.on_bytes(
            concat!(
                "  \u{23bf}  You've hit your weekly limit \u{b7} resets Sep 23, 3pm (UTC)\r\n",
                "\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\u{2500}\r\n",
                "  What do you want to do?\r\n",
                "  \u{276f} 1. Stop and wait for limit to reset\r\n",
                "    2. Request more\r\n",
                "  Enter to confirm \u{b7} Esc to cancel\r\n",
            )
            .as_bytes(),
        );
        // Force the state back to Working so the tick has to make the call
        // itself rather than inheriting what `on_bytes` already decided.
        d.note_input_sent();
        d.state = AgentState::Working(None);

        let transitions = d.on_tick(Instant::now() + Duration::from_secs(10));
        assert!(
            transitions.iter().any(|s| matches!(
                s,
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::QuotaExceeded(Some(_)),
                    ..
                })
            )),
            "a live banner on a non-idle screen must still report the block, got: {transitions:?}"
        );
    }

    #[test]
    fn a_working_agent_below_a_quota_banner_is_untouched_by_the_tick() {
        // The other half of dropping the `is_idle` gate: staleness is now the
        // only thing keeping a working agent out of Errored, so prove it holds.
        // Same banner, but an active spinner below it — work resumed, the banner
        // is history, and the tick must leave the activity arms alone.
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes(b"x\r\n");
        d.on_bytes(
            concat!(
                "  \u{23bf}  You've hit your weekly limit \u{b7} resets Sep 23, 3pm (UTC)\r\n",
                "\u{25cf} Back to work\r\n",
                "\u{273b} Compacting conversation\u{2026} (5s \u{b7} esc to interrupt)\r\n",
            )
            .as_bytes(),
        );
        d.state = AgentState::Working(None);

        let transitions = d.on_tick(Instant::now() + Duration::from_secs(10));
        assert!(
            !transitions
                .iter()
                .any(|s| matches!(s, AgentState::Errored(_))),
            "a stale banner with work below it must not report a block, got: {transitions:?}"
        );
    }

    #[test]
    fn errored_recovers_to_working_when_spinner_resumes() {
        // Regression: an error line (here `⎿ overloaded`, but any kind) that is
        // the newest content legitimately enters Errored. Once the agent resumes
        // working — an active spinner appears below the error line — the detector
        // must reset Errored→Working, not stay stuck reporting an error while the
        // agent is plainly working. Mirrors quota's stale-scrollback recovery,
        // generalized to every error kind.
        let mut d = claude_detector();
        d.on_bytes("● Bash(grep -n Overloaded runtime/src/wire.rs)\r\n".as_bytes());
        d.on_bytes("  ⎿  overloaded\r\n".as_bytes());
        assert!(
            matches!(
                d.state(),
                AgentState::Errored(crate::types::AgentError {
                    kind: crate::types::AgentErrorKind::Overloaded,
                    ..
                })
            ),
            "the error line as newest content must enter Errored, got: {:?}",
            d.state()
        );

        // An active spinner below the error line means work resumed.
        let transitions =
            d.on_bytes("✽ Reticulating… (12s · ↓ 1.2k tokens · still thinking)\r\n".as_bytes());
        assert!(
            transitions
                .iter()
                .any(|s| matches!(s, AgentState::Working(_))),
            "an active spinner below the error must transition Errored→Working, got: {transitions:?}"
        );
        assert!(
            matches!(d.state(), AgentState::Working(_)),
            "final state must be Working, got: {:?}",
            d.state()
        );
    }

    #[test]
    fn grep_result_with_error_keyword_never_errors() {
        // Regression: an agent grepping this codebase for its own error kinds
        // renders `⎿`-prefixed grep results/command echoes that contain error
        // keywords (`Overloaded`, `api_error`, …) as substrings. Those are tool
        // OUTPUT, not error banners — the detector must stay Working.
        let mut d = claude_detector();
        let transitions = d.on_bytes(
            concat!(
                "● Bash(grep -n \"Overloaded\\|api_error\\|rate limit\" runtime/src/wire.rs)\r\n",
                "  ⎿  runtime/src/wire.rs:120:    AgentErrorKind::Overloaded => \"overloaded\",\r\n",
                "     runtime/src/wire.rs:121:    AgentErrorKind::RateLimited => \"rate_limited\",\r\n",
                "✽ Reticulating… (12s · ↓ 1.2k tokens · still thinking)\r\n",
            )
            .as_bytes(),
        );
        assert!(
            !transitions
                .iter()
                .any(|s| matches!(s, AgentState::Errored(_))),
            "grep output mentioning error keywords must not enter Errored, got: {transitions:?}"
        );
        assert!(
            matches!(d.state(), AgentState::Working(_)),
            "final state must be Working, got: {:?}",
            d.state()
        );
    }

    // --- preview extraction ---

    #[test]
    fn previews_take_the_first_line_only() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Hello\r\n".as_bytes());
        let d1 = settled_previews(&mut d);
        assert_eq!(d1, vec!["Hello"]);

        // A second preview for the same response is suppressed.
        d.on_bytes("world.\r\n".as_bytes());
        let d2 = settled_previews(&mut d);
        assert!(d2.is_empty(), "subsequent previews should be suppressed");
    }

    /// Size reports with a fresh sequence every 100 ms can replace the preview
    /// candidate before each 200 ms supervisor tick reaches its settle deadline.
    #[test]
    fn changing_geometry_reports_can_starve_previews_until_stable() {
        let mut d = mock_detector();
        let start = Instant::now();
        for n in 0..600 {
            let now = start + Duration::from_millis(n * 100);
            d.on_bytes_at(format!("working: {n}@48x46\r\n").as_bytes(), now);
            if n % 2 == 0 {
                d.on_tick(now + Duration::from_millis(50));
            }
            assert!(adopted(&mut d).is_empty(), "report {n} has not settled");
        }

        // A request-driven report remains unchanged until the next request.
        let final_report = start + Duration::from_secs(60);
        d.on_bytes_at(b"working: restored@50x250\r\n", final_report);
        d.on_tick(final_report + DELTA_SETTLE - Duration::from_millis(1));
        assert!(adopted(&mut d).is_empty());
        d.on_tick(final_report + DELTA_SETTLE);
        assert_eq!(adopted(&mut d), vec!["restored@50x250"]);
    }

    #[test]
    fn preview_waits_for_line_to_settle() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at("⏺ Hello there.\r\n".as_bytes(), t0);
        d.settle_preview(t0 + DELTA_SETTLE - Duration::from_millis(1));
        assert!(
            adopted(&mut d).is_empty(),
            "a line seen for less than DELTA_SETTLE must not be previewed"
        );
        d.settle_preview(t0 + DELTA_SETTLE);
        assert_eq!(adopted(&mut d), vec!["Hello there."]);
    }

    /// One repaint split over three PTY reads: the first leaves the message's
    /// first line cut short, the second only moves the cursor (first line
    /// unchanged), the third completes the line. The cut-short text must never
    /// be previewed; only the completed line is, once it settles.
    #[test]
    fn torn_first_line_is_not_previewed() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at("⏺ Checking with ts whether agents added".as_bytes(), t0);
        d.on_bytes_at(b"\x1b[?25l", t0 + Duration::from_micros(100));
        d.on_bytes_at(
            " to a task are covered.\r\n".as_bytes(),
            t0 + Duration::from_micros(200),
        );
        d.settle_preview(t0 + Duration::from_millis(50));
        assert!(adopted(&mut d).is_empty());
        d.settle_preview(t0 + Duration::from_micros(200) + DELTA_SETTLE);
        assert_eq!(
            adopted(&mut d),
            vec!["Checking with ts whether agents added to a task are covered."]
        );
    }

    /// JSONL finalizes a message before the CLI finishes painting it. The
    /// half-painted prefix on screen is not the finalized first line, and the
    /// read that completes it is — so nothing is previewed under the next
    /// response_id.
    #[test]
    fn torn_prefix_of_finalized_message_is_not_previewed() {
        let mut d = claude_detector();
        d.acknowledge_jsonl_message("Checking with ts whether agents added to a task are covered.");
        let t0 = Instant::now();
        d.on_bytes_at("⏺ Checking with ts whether agents added".as_bytes(), t0);
        d.on_bytes_at(b"\x1b[?25l", t0 + Duration::from_micros(100));
        d.on_bytes_at(
            " to a task are covered.\r\n".as_bytes(),
            t0 + Duration::from_micros(200),
        );
        d.settle_preview(t0 + Duration::from_secs(10));
        assert!(
            adopted(&mut d).is_empty(),
            "a finalized message must not be previewed from a torn repaint"
        );
    }

    #[test]
    fn response_id_stable_across_previews() {
        let mut d = claude_detector();
        assert_eq!(d.current_response_id(), 1);

        d.on_bytes("⏺ Hello\r\n".as_bytes());
        settled_previews(&mut d);
        assert_eq!(d.current_response_id(), 1);

        d.on_bytes("world.\r\n".as_bytes());
        settled_previews(&mut d);
        assert_eq!(
            d.current_response_id(),
            1,
            "ID should not change from terminal"
        );
    }

    #[test]
    fn acknowledge_advances_response_id() {
        let mut d = claude_detector();
        assert_eq!(d.current_response_id(), 1);

        let rid = d.acknowledge_jsonl_message("first message");
        assert_eq!(rid, 1);
        assert_eq!(d.current_response_id(), 2);

        let rid2 = d.acknowledge_jsonl_message("second message");
        assert_eq!(rid2, 2);
        assert_eq!(d.current_response_id(), 3);
    }

    #[test]
    fn finalized_message_not_repreviewed_under_next_response() {
        let mut d = claude_detector();

        // First message appears and is finalized via JSONL before its preview
        // was ever adopted (a response whose only prior preview was chrome),
        // so `preview_emitted` is false entering the next response_id.
        d.on_bytes("⏺ First message line.\r\n".as_bytes());
        d.acknowledge_jsonl_message("First message line.");
        assert!(settled_previews(&mut d).is_empty());

        // The finished message lingers on screen while a tool runs. A redraw
        // must NOT re-preview it under the new response_id even though
        // preview_emitted is false — the finalized-first-line guard catches it.
        d.on_bytes("⏺ Reading 1 file…\r\n".as_bytes());
        assert!(
            settled_previews(&mut d).is_empty(),
            "finalized message must not be re-previewed under the next response_id"
        );

        // A genuinely-new prose line IS previewed under the new response_id.
        d.on_bytes("⏺ Second message line.\r\n".as_bytes());
        assert_eq!(settled_previews(&mut d), vec!["Second message line."]);
    }

    fn responding(line: &str) -> AgentState {
        AgentState::Working(Some(WorkingActivity::Responding(line.into())))
    }

    /// The session log carries the message as markdown; the screen shows it
    /// rendered. A marker blink that makes the finished message the latest
    /// block again must not preview it.
    #[test]
    fn markdown_finalized_message_is_not_repreviewed_across_a_marker_blink() {
        let mut d = claude_detector();
        d.acknowledge_jsonl_message("Earlier note.");
        d.acknowledge_jsonl_message(
            "Still exploring: `post_to_channel` is **hidden**\n\n- more detail",
        );
        let marked =
            "\x1b[2J\x1b[H● Earlier note.\r\n● Still exploring: post_to_channel is hidden\r\n";
        let blinked =
            "\x1b[2J\x1b[H● Earlier note.\r\n  Still exploring: post_to_channel is hidden\r\n";
        for frame in [marked, blinked, marked, blinked, marked] {
            d.on_bytes(frame.as_bytes());
            assert!(
                settled_previews(&mut d).is_empty(),
                "a finalized message must not be previewed, state: {:?}",
                d.state()
            );
        }
        assert_eq!(d.state(), AgentState::Working(None));
    }

    #[test]
    fn a_live_preview_survives_no_activity_reports_until_a_tool_replaces_it() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Looking into the inbound path\r\n".as_bytes());
        assert_eq!(
            settled_previews(&mut d),
            vec!["Looking into the inbound path"]
        );
        assert_eq!(d.state(), responding("Looking into the inbound path"));

        assert_eq!(d.note_tool_activity(None), None);
        assert_eq!(
            d.on_bytes("  and the hidden channel rows\r\n".as_bytes()),
            vec![]
        );
        assert_eq!(d.state(), responding("Looking into the inbound path"));

        assert_eq!(
            d.note_tool_activity(Some(WorkingActivity::ToolCall("Read".into()))),
            Some(AgentState::Working(Some(WorkingActivity::ToolCall(
                "Read".into()
            ))))
        );
    }

    /// Claude labels a running Bash call with its bare `description`, which
    /// reads as prose. While the session log says Bash is running, that row
    /// neither clears the tool nor becomes the preview — whether a later read
    /// or a tick settles it.
    #[test]
    fn a_tool_label_row_does_not_displace_a_running_log_tool() {
        let bash = AgentState::Working(Some(WorkingActivity::ToolCall("Bash".into())));
        for settle_by_tick in [false, true] {
            let mut d = claude_detector();
            let t0 = Instant::now();
            d.on_bytes_at("⏺ Checking the senders\r\n".as_bytes(), t0);
            d.acknowledge_jsonl_message("Checking the senders");
            assert_eq!(
                d.note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into()))),
                Some(bash.clone())
            );

            let t1 = t0 + Duration::from_millis(10);
            assert_eq!(
                d.on_bytes_at("⏺ Finding post_to_channel usages\r\n".as_bytes(), t1),
                vec![]
            );
            assert_eq!(d.state(), bash);
            let settled_at = t1 + DELTA_SETTLE;
            if settle_by_tick {
                d.on_tick(settled_at);
            } else {
                d.on_bytes_at(b"\x1b[?25l", settled_at);
            }
            assert_eq!(d.adopt_preview(true), None);
            assert_eq!(d.state(), bash, "settled by tick: {settle_by_tick}");
        }
    }

    /// A preview never outlives the turn it described: after an error or an
    /// idle prompt, work resuming with no new prose resumes without it.
    #[test]
    fn a_preview_is_not_restored_when_work_resumes() {
        // An error, then a spinner below it: the early stale-banner recovery.
        let mut d = claude_detector();
        d.on_bytes("⏺ Looking into the inbound path\r\n".as_bytes());
        assert_eq!(
            settled_previews(&mut d),
            vec!["Looking into the inbound path"]
        );
        d.acknowledge_jsonl_message("Looking into the inbound path");
        d.on_bytes("  ⎿  overloaded\r\n".as_bytes());
        assert!(
            matches!(d.state(), AgentState::Errored(_)),
            "{:?}",
            d.state()
        );
        let resumed =
            d.on_bytes("✽ Reticulating… (12s · ↓ 1.2k tokens · still thinking)\r\n".as_bytes());
        assert_eq!(resumed, vec![AgentState::Working(None)]);
        assert_eq!(d.state(), AgentState::Working(None));

        // An idle prompt, then a spinner: the per-line Idle arm.
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));
        d.on_bytes("⏺ Looking into the inbound path\r\n".as_bytes());
        assert_eq!(
            settled_previews(&mut d),
            vec!["Looking into the inbound path"]
        );
        d.acknowledge_jsonl_message("Looking into the inbound path");
        d.on_bytes(
            concat!(
                "────────────────────────────────────────\r\n",
                "❯ \r\n",
                "────────────────────────────────────────\r\n",
            )
            .as_bytes(),
        );
        d.on_tick(Instant::now() + Duration::from_secs(10));
        assert_eq!(d.state(), AgentState::Idle);
        d.on_bytes(
            concat!(
                "\x1b[2J\x1b[H⏺ Looking into the inbound path\r\n",
                "✽ Reticulating… (2s · thinking)\r\n",
                "────────────────────────────────────────\r\n",
                "❯ \r\n",
                "────────────────────────────────────────\r\n",
            )
            .as_bytes(),
        );
        assert_eq!(d.state(), AgentState::Working(None));
    }

    #[test]
    fn an_ack_before_adoption_discards_the_settled_preview() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at("⏺ All done here.\r\n".as_bytes(), t0);
        d.on_tick(t0 + DELTA_SETTLE);
        d.acknowledge_jsonl_message("All done here.");
        assert_eq!(d.adopt_preview(true), None);
        assert_eq!(d.state(), AgentState::Working(None));
    }

    /// A resumed session repaints its transcript: the preview is taken
    /// without being adopted, and is not adopted once the repaint is over.
    #[test]
    fn a_withheld_preview_is_consumed() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at("⏺ From before the restart.\r\n".as_bytes(), t0);
        d.on_tick(t0 + DELTA_SETTLE);
        assert_eq!(d.adopt_preview(false), None);
        assert_eq!(d.adopt_preview(true), None);
        d.on_bytes("  still the same message\r\n".as_bytes());
        assert!(settled_previews(&mut d).is_empty());
        assert_eq!(d.state(), AgentState::Working(None));
    }

    #[test]
    fn spinner_noise_filtered_during_streaming() {
        let mut d = claude_detector();
        d.on_bytes(
            concat!(
                "⏺ Start of response.\r\n",
                "✻\r\n",
                "✶ Simmering…\r\n",
                "(thinking)\r\n",
                "Continuation text.\r\n",
            )
            .as_bytes(),
        );
        let deltas = settled_previews(&mut d);
        // Only first line emitted, subsequent content suppressed.
        assert_eq!(deltas, vec!["Start of response."]);
    }

    #[test]
    fn note_input_sent_does_not_reemit_old_content() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Response text.\r\n".as_bytes());
        let d1 = settled_previews(&mut d);
        assert_eq!(d1, vec!["Response text."]);

        // After input sent, old content still on screen should not be re-emitted.
        d.note_input_sent();
        assert!(settled_previews(&mut d).is_empty());
        // Simulate screen update that still shows the old response.
        d.on_bytes(b"\r\n");
        assert!(
            settled_previews(&mut d).is_empty(),
            "old content should not be re-emitted"
        );
    }

    // --- activity clear after tool call ---

    #[test]
    fn activity_clears_when_assistant_message_follows_tool_call() {
        // Regression: runtime used to leave the "Working with MCP/tool"
        // activity set forever after a tool call, even once the assistant
        // started writing its response. The next ⏺-prefixed line that
        // classifies as a regular message must clear the activity so the
        // UI status drops back from Working(Some(ToolCall)) to Working(None).
        let mut d = claude_detector();

        // First assistant message establishes prior state.
        d.on_bytes("⏺ Working on it.\r\n".as_bytes());
        assert_eq!(settled_previews(&mut d), vec!["Working on it."]);

        // Tool call — activity must be set.
        d.on_bytes("⏺ Bash(ls -la)\r\n".as_bytes());
        match d.state() {
            AgentState::Working(Some(WorkingActivity::ToolCall(ref n))) if n == "Bash" => {}
            other => panic!("expected Working(Some(ToolCall(\"Bash\"))), got {other:?}"),
        }

        // Assistant message after the tool call.
        d.on_bytes("⏺ Done — see output above.\r\n".as_bytes());

        assert_eq!(
            d.state(),
            AgentState::Working(None),
            "activity must clear when a regular message appears after a tool call"
        );
        assert_eq!(
            settled_previews(&mut d),
            vec!["Done — see output above."],
            "new assistant message must produce a delta"
        );
    }

    /// The screen fallback for a completed call: the row that produced the
    /// activity now carries its `⎿ … Done`, so the activity is over. Nothing
    /// else changes on that frame — no new response block, no new bullet — so
    /// the retraction has to reach the emission guard on its own.
    #[test]
    fn done_line_retracts_its_own_activity() {
        let mut d = claude_detector();

        d.on_bytes("⏺ Explore(runtime codebase structure)\r\n".as_bytes());
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::Subagent(
                "runtime codebase structure".into()
            )))
        );

        let transitions =
            d.on_bytes("  ⎿  Done (29 tool uses · 80.7k tokens · 1m 41s)\r\n".as_bytes());
        assert_eq!(
            transitions,
            vec![AgentState::Working(None)],
            "the finished call must retract itself, not wait for the next response block"
        );
        assert_eq!(d.state(), AgentState::Working(None));
    }

    /// Claude redraws an active row without its `●` for a frame. There is no
    /// proof of completion there, so the activity stays — clearing on absence
    /// alone flaps at frame rate.
    #[test]
    fn one_frame_bullet_loss_keeps_the_activity() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Bash(git status)\r\n".as_bytes());
        let before = d.state();

        // Same screen, same row, no bullet.
        let transitions = d.on_bytes("\x1b[2J\x1b[H  Bash(git status)\r\n".as_bytes());
        assert!(transitions.is_empty(), "a repaint is not a state change");
        assert_eq!(d.state(), before);
    }

    /// Two identically-worded rows, the older one done. The live row is the
    /// one the activity belongs to, so a repaint that drops its bullet must
    /// not be answered with the older row's completion.
    #[test]
    fn a_done_twin_above_the_live_row_does_not_retract_it() {
        let mut d = claude_detector();
        d.on_bytes(
            concat!(
                "⏺ Bash(git status)\r\n",
                "  ⎿  Done\r\n",
                "⏺ Bash(git status)\r\n",
            )
            .as_bytes(),
        );
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall("Bash".into()))),
            "the live row below the finished twin is the active one"
        );

        // The live row loses its bullet for one frame; the done twin keeps its.
        let transitions = d.on_bytes(
            concat!(
                "\x1b[2J\x1b[H",
                "⏺ Bash(git status)\r\n",
                "  ⎿  Done\r\n",
                "  Bash(git status)\r\n",
            )
            .as_bytes(),
        );
        assert!(
            transitions.is_empty(),
            "the older row's completion says nothing about the live one: {transitions:?}"
        );
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall("Bash".into())))
        );
    }

    // --- activity from the session log ---

    /// Once the log has spoken it owns the question. A retraction sticks even
    /// though the finished row is still sitting on screen with no `Done` line
    /// under it — which is what a completed `Read` actually looks like.
    #[test]
    fn a_log_retraction_survives_the_stale_bullet_still_on_screen() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Read(src/main.rs)\r\n".as_bytes());

        let emitted = d.note_tool_activity(None);
        assert_eq!(emitted, Some(AgentState::Working(None)));

        // The row has not gone anywhere, and the spinner keeps repainting.
        d.on_bytes("✶ Thinking…\r\n".as_bytes());
        assert_eq!(
            d.state(),
            AgentState::Working(None),
            "the screen scan must not re-adopt a row the provider says is finished"
        );
    }

    /// And the log can name the next call with nothing on screen yet — the
    /// `tool_use` is written before the CLI paints its bullet.
    #[test]
    fn a_log_report_names_a_call_with_no_bullet_on_screen() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Read(src/main.rs)\r\n".as_bytes());
        d.note_tool_activity(None);

        let emitted = d.note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into())));
        assert_eq!(
            emitted,
            Some(AgentState::Working(Some(WorkingActivity::ToolCall(
                "Bash".into()
            ))))
        );
        d.on_bytes("✶ Thinking…\r\n".as_bytes());
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall("Bash".into())))
        );
    }

    /// A tool result can carry an error that moves the agent to `Errored`, and
    /// the log drain runs in the same handler. Publishing a `Working` frame off
    /// a report would quietly undo the error.
    #[test]
    fn a_log_report_never_recovers_an_errored_agent() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Bash(deploy)\r\n".as_bytes());
        d.note_operational_error(crate::types::AgentError::kind_only(
            crate::types::AgentErrorKind::Network,
        ));
        assert!(matches!(d.state(), AgentState::Errored(_)));

        assert_eq!(d.note_tool_activity(None), None);
        assert!(
            matches!(d.state(), AgentState::Errored(_)),
            "the error stands until something proves work resumed"
        );
    }

    /// Compacting is a screen state the log cannot see — it reports nothing
    /// running, which is true and beside the point. Handing that to the status
    /// line would replace a two-minute compaction with a blank.
    #[test]
    fn a_log_report_does_not_displace_compacting() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Bash(ls)\r\n".as_bytes());
        d.on_bytes("✻ Compacting conversation…\r\n".as_bytes());
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::Compacting))
        );

        assert_eq!(d.note_tool_activity(None), None);
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::Compacting))
        );
    }

    /// A screen state outranks the log while it is up, so a report that lands
    /// during one is only cached. When the screen state leaves, that cached
    /// report has to take effect on its own: what follows a finished
    /// compaction or an answered question is usually silent thinking, not a
    /// new assistant response block, and waiting for one leaves the label up
    /// for as long as the thinking lasts.
    #[test]
    fn a_report_cached_under_compacting_lands_when_the_compaction_ends() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Bash(ls)\r\n".as_bytes());
        d.on_bytes("✻ Compacting conversation…\r\n".as_bytes());
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::Compacting))
        );

        assert_eq!(d.note_tool_activity(None), None, "cached, not applied");

        // The compaction line is gone and the model is thinking. No bullet, no
        // new response block — nothing else that could clear the label.
        let transitions = d.on_bytes("\x1b[2J\x1b[H✶ Thinking…\r\n".as_bytes());
        assert_eq!(
            transitions,
            vec![AgentState::Working(None)],
            "the finished compaction must give way to what the log reported"
        );
        assert_eq!(d.state(), AgentState::Working(None));
    }

    #[test]
    fn a_report_cached_under_retrying_lands_when_the_retry_resumes() {
        let mut d = claude_detector();
        d.on_bytes("⏺ Bash(ls)\r\n".as_bytes());
        d.on_bytes("✻ API error · Retrying in 3s · attempt 7/10\r\n".as_bytes());
        assert!(
            matches!(
                d.state(),
                AgentState::Working(Some(WorkingActivity::Retrying { .. }))
            ),
            "expected Retrying, got {:?}",
            d.state()
        );

        assert_eq!(d.note_tool_activity(None), None, "cached, not applied");

        let transitions = d.on_bytes("\x1b[2J\x1b[H✶ Thinking…\r\n".as_bytes());
        assert_eq!(transitions, vec![AgentState::Working(None)]);
        assert_eq!(d.state(), AgentState::Working(None));
    }

    /// The dialog case, which is the one that would strand the question panel:
    /// the `ask_user` tool result lands while the dialog is still painted, and
    /// the next repaint is the dialog going away.
    #[test]
    fn a_report_cached_under_the_ask_user_dialog_lands_when_it_closes() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(ASK_USER_SCREEN.as_bytes(), t0);
        d.on_tick(t0 + ASK_USER_SETTLE);
        assert!(
            matches!(
                d.state(),
                AgentState::Working(Some(WorkingActivity::AskingUser(_)))
            ),
            "expected AskingUser, got {:?}",
            d.state()
        );

        // The answer is submitted: the tool result closes the call while the
        // dialog is still on screen.
        assert_eq!(d.note_tool_activity(None), None, "cached, not applied");
        let t1 = t0 + Duration::from_secs(1);
        d.on_bytes_at(ASK_USER_SCREEN.as_bytes(), t1);
        assert!(
            matches!(
                d.state(),
                AgentState::Working(Some(WorkingActivity::AskingUser(_)))
            ),
            "the dialog is still up, so it still outranks the log"
        );

        let t2 = t1 + Duration::from_millis(10);
        let transitions = d.on_bytes_at("\x1b[2J\x1b[H✶ Thinking…\r\n".as_bytes(), t2);
        assert_eq!(
            transitions,
            vec![],
            "one read without the dialog proves nothing yet"
        );
        assert_eq!(
            d.on_tick(t2 + ASK_USER_SETTLE),
            vec![AgentState::Working(None)],
            "the answered question must not stay on the status line"
        );
        assert_eq!(d.state(), AgentState::Working(None));
    }

    /// The dialog over a running tool row whose `●` marker blinks, as Claude
    /// paints a tool that keeps running while it asks.
    fn dialog_over_tool(marker: &str) -> String {
        format!(
            "\x1b[2J\x1b[H{marker} Bash(sleep 100)\r\n{}",
            &ASK_USER_SCREEN[7..]
        )
    }

    fn is_asking(state: &AgentState) -> bool {
        matches!(
            state,
            AgentState::Working(Some(WorkingActivity::AskingUser(_)))
        )
    }

    /// A tool row behind the dialog blinks its `●` every 0.6s. Each blink is
    /// output, so the idle gate stays shut, and each blink offers the tool row
    /// as the activity. The dialog is published once and outranks the row.
    #[test]
    fn ask_user_dialog_settles_and_outranks_a_tool_row_blinking_behind_it() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(dialog_over_tool("⏺").as_bytes(), t0);
        d.note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into())));

        let mut published = Vec::new();
        let mut ms = 0;
        while ms <= 5_000 {
            let at = t0 + Duration::from_millis(ms);
            if ms % 600 == 0 && ms > 0 {
                let marker = if (ms / 600) % 2 == 0 { "⏺" } else { " " };
                for s in d.on_bytes_at(dialog_over_tool(marker).as_bytes(), at) {
                    published.push((ms, s));
                }
            }
            for s in d.on_tick(at) {
                published.push((ms, s));
            }
            ms += 200;
        }
        assert_eq!(published.len(), 1, "one transition, got {published:?}");
        let (at_ms, state) = &published[0];
        assert!(is_asking(state), "expected AskingUser, got {state:?}");
        assert!(*at_ms <= 400, "published {at_ms}ms after the paint");
    }

    /// A resize repaints from `ESC[2J` across several reads; the first ones
    /// carry no dialog. The published dialog must ride through them.
    #[test]
    fn a_published_dialog_repainted_across_reads_does_not_flap() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(dialog_over_tool("⏺").as_bytes(), t0);
        d.note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into())));
        d.on_tick(t0 + ASK_USER_SETTLE);
        assert!(is_asking(&d.state()), "got {:?}", d.state());

        let t1 = t0 + Duration::from_secs(2);
        let first_half = "\x1b[2J\x1b[H⏺ Bash(sleep 100)\r\n";
        assert_eq!(d.on_bytes_at(first_half.as_bytes(), t1), vec![]);
        assert_eq!(d.on_tick(t1 + Duration::from_millis(1)), vec![]);
        let rest = &ASK_USER_SCREEN[7..];
        let t2 = t1 + Duration::from_millis(2);
        assert_eq!(d.on_bytes_at(rest.as_bytes(), t2), vec![]);
        assert_eq!(d.on_tick(t2 + ASK_USER_SETTLE), vec![]);
        assert!(is_asking(&d.state()), "got {:?}", d.state());
    }

    /// Without a session log the `●` scan keeps whatever it had when it finds
    /// no candidate. A closed dialog must still retract, once its absence settles.
    #[test]
    fn a_closed_dialog_retracts_after_settling_without_a_session_log() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        d.on_bytes_at(ASK_USER_SCREEN.as_bytes(), t0);
        d.on_tick(t0 + ASK_USER_SETTLE);
        assert!(is_asking(&d.state()), "got {:?}", d.state());

        let t1 = t0 + Duration::from_secs(1);
        assert_eq!(
            d.on_bytes_at("\x1b[2J\x1b[H✶ Thinking…\r\n".as_bytes(), t1),
            vec![]
        );
        assert_eq!(
            d.on_tick(t1 + ASK_USER_SETTLE - Duration::from_millis(1)),
            vec![]
        );
        assert_eq!(
            d.on_tick(t1 + ASK_USER_SETTLE),
            vec![AgentState::Working(None)]
        );
    }

    /// A dialog still being painted parses differently read to read. Only the
    /// parse that holds for the settle window is published.
    #[test]
    fn a_dialog_parse_still_changing_is_not_published() {
        let mut d = claude_detector();
        let t0 = Instant::now();
        let partial =
            "\x1b[2J\x1b[H ☐ Pick one\r\n  1. Alpha\r\n Enter to select · Esc to cancel\r\n";
        d.on_bytes_at(partial.as_bytes(), t0);
        let t1 = t0 + Duration::from_millis(200);
        d.on_bytes_at(ASK_USER_SCREEN.as_bytes(), t1);
        assert_eq!(d.on_tick(t0 + ASK_USER_SETTLE), vec![]);
        let published = d.on_tick(t1 + ASK_USER_SETTLE);
        let [AgentState::Working(Some(WorkingActivity::AskingUser(qs)))] = published.as_slice()
        else {
            panic!("expected AskingUser, got {published:?}");
        };
        assert_eq!(qs[0].options.len(), 2);
    }

    #[test]
    fn preview_adopted_when_prior_response_scrolled_off() {
        // Regression: block-count-based new-response detection missed the
        // second assistant message when the first one scrolled off the
        // 50-row vt100 buffer during a long tool output. With first-line
        // identity tracking, the new message is detected regardless.
        let mut d = claude_detector();

        d.on_bytes("⏺ First assistant message.\r\n".as_bytes());
        assert_eq!(settled_previews(&mut d), vec!["First assistant message."]);

        // A ⏺ tool-call line…
        d.on_bytes("⏺ Bash(make build)\r\n".as_bytes());
        // …followed by enough output lines to overflow the 50-row buffer
        // and scroll the first assistant message off the top.
        let bulk: String = (0..80)
            .map(|i| format!("  tool output line {i}\r\n"))
            .collect();
        d.on_bytes(bulk.as_bytes());

        // Sanity: the first message should no longer be extractable from
        // the current screen — only the tool-output tail remains.
        let screen = d.screen_contents();
        let content = ClaudeScreenParser.extract_content(&screen);
        let blocks_mid = ClaudeScreenParser.extract_responses(&content);
        assert!(
            blocks_mid
                .iter()
                .all(|b| !b.contains("First assistant message")),
            "setup failed — first message should have scrolled off, got: {blocks_mid:?}"
        );

        // The real new assistant response. It would not have grown the
        // block count past the old high-water mark — first-line identity
        // tracking catches it.
        d.on_bytes("⏺ Second assistant message.\r\n".as_bytes());

        assert_eq!(
            settled_previews(&mut d),
            vec!["Second assistant message."],
            "a new message must be previewed even when prior ones scrolled off"
        );
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::Responding(
                "Second assistant message.".into()
            ))),
            "the tool label must give way as the assistant resumes writing"
        );
    }

    #[test]
    fn spinner_frame_does_not_reemit_delta() {
        // Regression: spinner animation in the content area (e.g.
        // "✻ Razzle-dazzling…" → "✶ Razzle-dazzling…") produced
        // non-empty new_lines, which re-queued the first-line delta
        // on every frame.
        let mut d = claude_detector();

        // Frame 1: response block + spinner line.
        d.on_bytes(
            concat!(
                "● Let me look at the webhook route:\r\n",
                "  Searched for 3 patterns\r\n",
                "✻ Razzle-dazzling… (1m · thinking)\r\n",
            )
            .as_bytes(),
        );
        let d1 = settled_previews(&mut d);
        assert_eq!(d1, vec!["Let me look at the webhook route:"]);

        // Frame 2: only the spinner char changed.
        d.on_bytes(
            concat!(
                "● Let me look at the webhook route:\r\n",
                "  Searched for 3 patterns\r\n",
                "✶ Razzle-dazzling… (1m · thinking)\r\n",
            )
            .as_bytes(),
        );
        let d2 = settled_previews(&mut d);
        assert!(
            d2.is_empty(),
            "spinner-only change must not re-emit delta, got: {d2:?}"
        );

        // Frame 3: another spinner char.
        d.on_bytes(
            concat!(
                "● Let me look at the webhook route:\r\n",
                "  Searched for 3 patterns\r\n",
                "✽ Razzle-dazzling… (1m · thinking)\r\n",
            )
            .as_bytes(),
        );
        let d3 = settled_previews(&mut d);
        assert!(
            d3.is_empty(),
            "spinner-only change must not re-emit delta, got: {d3:?}"
        );
    }

    #[test]
    fn spinner_with_prompt_stays_working() {
        // When an active spinner (e.g. thinking) is visible alongside an
        // empty prompt, the agent must stay Working — the spinner indicates
        // ongoing activity even though the prompt appears idle.
        let mut d = StateDetector::new(Box::new(ClaudeScreenParser), Duration::from_millis(0));

        // Full screen with response, spinner, separators, prompt.
        let frame1 = concat!(
            "● Let me look at the webhook route:\r\n",
            "  Searched for 3 patterns\r\n",
            "✻ Razzle-dazzling… (1m · thinking)\r\n",
            "────────────────────────────────────────\r\n",
            "❯ \r\n",
            "────────────────────────────────────────\r\n",
            "  ⏵⏵ bypass permissions on\r\n",
        );
        d.on_bytes(frame1.as_bytes());
        let d1 = settled_previews(&mut d);
        assert_eq!(d1, vec!["Let me look at the webhook route:"]);

        // Tick: must NOT go Idle — spinner is active.
        let tick_t = d.on_tick(Instant::now() + Duration::from_secs(10));
        assert!(
            !tick_t.iter().any(|s| matches!(s, AgentState::Idle)),
            "must not transition to Idle while spinner is active, got: {tick_t:?}"
        );
        assert_eq!(
            d.state(),
            AgentState::Working(Some(WorkingActivity::Responding(
                "Let me look at the webhook route:".into()
            )))
        );
        assert!(settled_previews(&mut d).is_empty());

        // Frame 2: spinner char changed — should stay Working, no delta.
        let frame2 = concat!(
            "● Let me look at the webhook route:\r\n",
            "  Searched for 3 patterns\r\n",
            "✶ Razzle-dazzling… (1m · thinking)\r\n",
            "────────────────────────────────────────\r\n",
            "❯ \r\n",
            "────────────────────────────────────────\r\n",
            "  ⏵⏵ bypass permissions on\r\n",
        );
        d.on_bytes(frame2.as_bytes());
        let d2 = settled_previews(&mut d);
        assert!(
            d2.is_empty(),
            "spinner-only change must not re-emit delta, got: {d2:?}"
        );
    }

    #[test]
    fn marker_paint_flicker_does_not_reemit_delta() {
        // Regression: Claude's TUI paints ● markers asynchronously. When the
        // ● drops from the last response block line, extract_responses sees a
        // different block as "latest", and when it re-appears, the old block
        // becomes latest again — re-emitting its delta.
        let mut d = claude_detector();

        // Frame 1: two response blocks, "Thinking" is last.
        d.on_bytes(
            concat!(
                "● Now let me look at the DB schema:\r\n",
                "  Searching for 10 patterns\r\n",
                "● Thinking\r\n",
                "  ⎿  This one needs a moment…\r\n",
            )
            .as_bytes(),
        );
        let d1 = settled_previews(&mut d);
        assert_eq!(d1, vec!["Thinking"]);

        // Frame 2: ● drops from "Thinking" (async repaint). Now
        // "Now let me look at..." is the last response block.
        d.on_bytes(
            concat!(
                "● Now let me look at the DB schema:\r\n",
                "  Searching for 10 patterns\r\n",
                "  Thinking\r\n",
                "  ⎿  This one needs a moment…\r\n",
            )
            .as_bytes(),
        );
        let d2 = settled_previews(&mut d);
        // "Now let me look at..." is newly the latest — first time, emit.
        assert_eq!(d2, vec!["Now let me look at the DB schema:"]);

        // Frame 3: ● re-appears on "Thinking", making it latest again.
        // Must NOT re-preview "Thinking" since it was already previewed.
        d.on_bytes(
            concat!(
                "● Now let me look at the DB schema:\r\n",
                "  Searching for 10 patterns\r\n",
                "● Thinking\r\n",
                "  ⎿  Working through it…\r\n",
            )
            .as_bytes(),
        );
        let d3 = settled_previews(&mut d);
        assert!(
            d3.is_empty(),
            "must not re-emit 'Thinking' after marker flicker, got: {d3:?}"
        );

        // Frame 4: ● drops again. Must NOT re-emit "Now let me look at...".
        d.on_bytes(
            concat!(
                "● Now let me look at the DB schema:\r\n",
                "  Searching for 10 patterns\r\n",
                "  Thinking\r\n",
                "  ⎿  Working through it…\r\n",
            )
            .as_bytes(),
        );
        let d4 = settled_previews(&mut d);
        assert!(
            d4.is_empty(),
            "must not re-emit after second flicker cycle, got: {d4:?}"
        );
    }

    // --- diff ---

    #[test]
    fn diff_empty_to_content() {
        let lines = diff_content("", "hello\nworld");
        assert_eq!(lines, vec!["hello", "world"]);
    }

    #[test]
    fn diff_no_change() {
        let lines = diff_content("hello\nworld", "hello\nworld");
        assert!(lines.is_empty());
    }

    #[test]
    fn diff_new_line_added() {
        let lines = diff_content("hello", "hello\nworld");
        assert_eq!(lines, vec!["world"]);
    }

    #[test]
    fn diff_line_changed() {
        let lines = diff_content("hello\nold", "hello\nnew");
        assert_eq!(lines, vec!["new"]);
    }
}
