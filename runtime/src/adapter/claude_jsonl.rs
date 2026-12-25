use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use notify::RecommendedWatcher;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};

use crate::types::{TokenUsage, WorkingActivity};

use super::claude_models::ModelWindow;
use super::claude_wait::ClaudeWaitTracker;
use super::wait_observer::WaitDecision;
use super::{SessionTailer, TailerEntry, TurnBoundary};

/// Maximum staleness for JSONL reads when inotify notifications are missed.
/// `poll()` always reads on a notify event (fast path); absent any event it
/// still reads at least this often so a dropped/overflowed inotify event cannot
/// stall JSONL-derived signals for an entire turn. The read is cheap when the
/// file has not grown (a single `metadata()` stat, early-returns).
const FALLBACK_READ_INTERVAL: Duration = Duration::from_secs(1);

/// Tails Claude Code JSONL session files for authoritative `AgentMessage` data.
///
/// Claude Code writes session data to `~/.claude/projects/{hash}/{session}.jsonl`.
/// Each line is a JSON object; lines with `"type": "assistant"` carry the full
/// response text and API token usage.
///
/// Task-tool subagents write to `~/.claude/projects/{hash}/{session}/subagents/agent-{id}.jsonl`
/// with a sibling `agent-{id}.meta.json`. Per-subagent usage is folded into the
/// cumulative `TokenUsageUpdate` signal emitted periodically by the tailer.
pub struct ClaudeJsonlTailer {
    /// Created for a resumed session.
    resumed: bool,
    project_dir: PathBuf,
    session_file: Option<PathBuf>,
    file_offset: u64,
    partial_line: Vec<u8>,
    /// Only consider JSONL files created after this instant (prevents picking up stale sessions).
    created_at: std::time::SystemTime,
    notify_rx: mpsc::Receiver<PathBuf>,
    notify_tx: mpsc::Sender<PathBuf>,
    _debouncer: Option<Debouncer<RecommendedWatcher>>,
    /// Watcher for `{session}/subagents/`, attached lazily once the session_id is known.
    _subagents_debouncer: Option<Debouncer<RecommendedWatcher>>,
    /// Resolved `{project_dir}/{session_id}/subagents/` path, set once the main session is known.
    subagents_dir: Option<PathBuf>,
    /// Per-subagent-file accumulated state.
    subagent_state: HashMap<PathBuf, SubagentFile>,
    /// Native wait-loop correction over main-session tool calls.
    wait: ClaudeWaitTracker,
    /// Main-session tool calls the provider has recorded as started and not yet
    /// finished, oldest first. The screen cannot answer this: a completed
    /// `Read` prints a result row and a running `Bash` prints a `⎿  $ …` echo,
    /// so a `⎿` child proves nothing either way. The JSONL does — a tool runs
    /// exactly while its id has a `tool_use` and no `tool_result` — which is
    /// what lets the adapter drop a finished tool's name instead of leaving it
    /// on screen through the thinking gap that follows.
    ///
    /// Ordered like the codex adapter's `active_activities`: only a change at
    /// the TOP emits, so completing an older sibling of a parallel pair stays
    /// silent while the one actually on screen keeps its label.
    pending_tool_calls: Vec<(String, WorkingActivity)>,
    /// Corrections produced since the supervisor last drained them.
    wait_decisions: Vec<WaitDecision>,
    /// Cumulative usage: sum of all main-session turns + all completed subagent runs.
    cumulative_usage: TokenUsage,
    /// Latest context length from the most recent main-session turn (input + cache_read + cache_creation).
    context_tokens_used: u64,
    /// Context window size derived from the model name. Defaults to 200_000.
    context_tokens_max: u64,
    /// Compactions counted in this session file. Absolute, re-derived from the
    /// file on resume, so redelivery and restarts land on the same number.
    compactions: u32,
    /// True when new turns have been parsed since the last `TokenUsageUpdate` emission.
    usage_dirty: bool,
    /// A resume's reconstructed count, owed to the wire before anything else
    /// and taken exactly once. `None` on a fresh spawn and after the emission.
    restored_compactions: Option<u32>,
    /// Set by a compaction so the next emission skips the 10 s usage throttle.
    /// A compaction is the one thing on this path someone is watching for, and
    /// it can easily be the only change in a quiet window.
    usage_force_emit: bool,
    /// When the last `TokenUsageUpdate` was emitted (for throttling).
    last_usage_emit: Option<Instant>,
    /// Last accumulated `message.id` — used to deduplicate multiple JSONL lines
    /// from the same API response (Claude writes one line per content block).
    last_message_id: Option<String>,
    /// Whether the main session's latest turn is still in progress: the model
    /// owes more output (a `user`/`tool_result` line is the most recent, or the
    /// last assistant turn's `stop_reason` is non-terminal). The supervisor uses
    /// this to suppress a spurious `Idle` during long model-generation gaps
    /// (large context / extended thinking) where the screen has no spinner for
    /// longer than the idle threshold even though the agent is still working.
    /// `false` until the first main-session line is parsed, so startup idle
    /// detection is unaffected.
    main_turn_in_progress: bool,
    /// A `reset_turn_state` cleared `main_turn_in_progress` while a turn was
    /// open, so that turn's interruption marker no longer flips the flag. The
    /// marker still owes the `TurnBoundary::End` the reset suppressed: without
    /// it the reset-epoch tail never closes and turn evidence stays unknown.
    /// Survives repeated resets; cleared by the marker or by any line that
    /// re-opens the main turn.
    reset_abandoned_turn: bool,
    interrupted_since_prompt: bool,
    reset_boundary: Option<usize>,
    /// When `poll()` last performed a disk read. inotify is best-effort and can
    /// silently drop events under heavy load (queue overflow); relying on it as
    /// the sole read trigger lets a missed notification stall every
    /// JSONL-derived signal (`AgentMessage`/`TokenUsage`/`ContextLength`) for
    /// the rest of a turn. This timestamp drives a throttled fallback read so a
    /// dropped notify can stall reads for at most `FALLBACK_READ_INTERVAL`.
    /// `None` until the first read, so the first `poll()` always reads.
    last_poll_read: Option<Instant>,
}

struct SubagentFile {
    offset: u64,
    subagent_id: String,
    agent_type: String,
    description: String,
    usage_total: TokenUsage,
    /// Set once we've parsed at least one assistant turn from this file.
    /// Guards `force_finalize_subagents` against firing on empty subagent files.
    seen_any_turn: bool,
    /// Set once we've emitted a `SubagentRun` for this file; prevents re-emission.
    emitted: bool,
    /// Initial user prompt from the first user line (before any assistant turn).
    initial_prompt: Option<String>,
    /// Most-recent non-empty assistant text seen; updated on every textual assistant turn.
    last_response: Option<String>,
    /// True once we've parsed at least one assistant line (guards initial_prompt capture).
    seen_assistant_line: bool,
    /// `stop_reason` of the most-recent assistant line seen. When this is
    /// still in-progress (`None` / `Some("tool_use")` / `Some("pause_turn")`)
    /// the subagent is mid-flight: either its final turn is still being flushed
    /// to disk, or the on-disk tail is an intermediate content-block line
    /// (Claude Code splits one turn into thinking → text → tool_use lines and
    /// only the terminating line carries a non-null `stop_reason`). In that
    /// state `force_finalize_subagents` must NOT finalize it with the stale
    /// `last_response` — the real `end_turn` turn is coming and will be emitted
    /// by the normal poll path.
    last_stop_reason: Option<String>,
}

// ---------------------------------------------------------------------------
// Public path helpers — shared with the fork-copy logic in engine/mod.rs
// ---------------------------------------------------------------------------

/// Return the Claude project directory for a given working directory.
///
/// Claude hashes the **canonical** path by replacing every `/` and `.`
/// with `-`, then stores session files under
/// `<config_dir>/projects/<hash>/`. This function replicates that hash
/// exactly so the engine can locate (and copy) JSONL files without
/// duplicating the hashing logic.
pub fn project_dir_for(working_dir: &std::path::Path) -> PathBuf {
    let canonical =
        std::fs::canonicalize(working_dir).unwrap_or_else(|_| working_dir.to_path_buf());
    project_dir_for_exact_cwd(&canonical)
}

/// Historical cwd evidence must be hashed literally, even if a pathname now
/// resolves to a different directory or to a different mounted repository.
pub(crate) fn project_dir_for_exact_cwd(cwd: &std::path::Path) -> PathBuf {
    project_dir_in(claude_config_dir(), cwd)
}

pub(crate) fn project_dir_in(config_dir: PathBuf, cwd: &Path) -> PathBuf {
    // Claude CLI replaces '/', '.' AND '_' with '-' when hashing the cwd.
    // Verified empirically against real JSONL directories.
    let hash = cwd.to_string_lossy().replace(['/', '.', '_'], "-");
    config_dir.join("projects").join(hash)
}

/// Return the JSONL path for a given working directory and session id.
///
/// Full path: `<config_dir>/projects/<hash(cwd)>/<session_id>.jsonl`
pub fn jsonl_path_for(working_dir: &std::path::Path, session_id: &str) -> PathBuf {
    project_dir_for(working_dir).join(format!("{session_id}.jsonl"))
}

/// Classify a model name from the JSONL.
///
/// Backed by the live `GET /v1/models` catalog discovered at startup
/// (`claude_models`), falling back to a static table when discovery was
/// unavailable. Accepts both concrete ids (`claude-sonnet-5`) and bare
/// aliases (`opus`), both of which appear in Claude Code's JSONL.
fn classify_model(model: &str) -> ModelWindow {
    super::claude_models::context_window_for(model)
}

impl ClaudeJsonlTailer {
    /// Create a new tailer. `working_dir` is the agent's CWD; the Claude
    /// project hash is derived from it (slashes, dots, and underscores replaced
    /// with dashes — matching Claude CLI's own hashing behaviour).
    /// When `resume_session_id` is `Some`, the tailer immediately locates the
    /// existing JSONL file and seeks to its end so that only new entries are emitted.
    pub fn new(working_dir: &Path, resume_session_id: Option<&str>) -> Self {
        // Use the shared helper so the hash logic is never duplicated.
        Self::in_project_dir(project_dir_for(working_dir), resume_session_id)
    }

    #[cfg(test)]
    pub(crate) fn from_test_file(path: PathBuf) -> Self {
        let mut tailer = Self::in_project_dir(path.parent().unwrap().to_path_buf(), None);
        tailer.session_file = Some(path);
        tailer
    }

    #[cfg(test)]
    pub(crate) fn resume_from_test_file(path: &Path) -> Self {
        Self::in_project_dir(
            path.parent().unwrap().to_path_buf(),
            path.file_stem().and_then(|stem| stem.to_str()),
        )
    }

    fn in_project_dir(project_dir: PathBuf, resume_session_id: Option<&str>) -> Self {
        // Ensure the directory exists so the watcher has something to watch.
        let _ = std::fs::create_dir_all(&project_dir);

        let (tx, rx) = mpsc::channel::<PathBuf>();
        let debouncer = attach_jsonl_watcher(&project_dir, tx.clone());

        // When resuming, locate the existing session file, count the
        // compactions already recorded in it, and start tailing at the same
        // boundary that scan stopped at.
        let (session_file, file_offset, compactions, subagent_state) =
            if let Some(sid) = resume_session_id {
                let path = project_dir.join(format!("{}.jsonl", sid));
                if path.exists() {
                    let scan = scan_existing_compactions(&path);
                    let subagents =
                        subagent_resume_boundaries(&project_dir.join(sid).join("subagents"));
                    tracing::debug!(
                        file = %path.display(),
                        skip_bytes = scan.boundary,
                        compactions = scan.compactions,
                        subagent_files = subagents.len(),
                        "resuming JSONL tailer, skipping existing content"
                    );
                    (Some(path), scan.boundary, scan.compactions, subagents)
                } else {
                    (None, 0, 0, HashMap::new())
                }
            } else {
                (None, 0, 0, HashMap::new())
            };

        tracing::debug!(
            project_dir = %project_dir.display(),
            watcher_active = debouncer.is_some(),
            "claude JSONL tailer created"
        );

        Self {
            resumed: resume_session_id.is_some(),
            project_dir,
            session_file,
            file_offset,
            partial_line: Vec::new(),
            created_at: std::time::SystemTime::now(),
            notify_rx: rx,
            notify_tx: tx,
            _debouncer: debouncer,
            _subagents_debouncer: None,
            subagents_dir: None,
            subagent_state,
            wait: ClaudeWaitTracker::default(),
            pending_tool_calls: Vec::new(),
            wait_decisions: Vec::new(),
            cumulative_usage: TokenUsage::default(),
            context_tokens_used: 0,
            context_tokens_max: 200_000,
            compactions,
            restored_compactions: (compactions > 0).then_some(compactions),
            usage_dirty: false,
            usage_force_emit: false,
            last_usage_emit: None,
            last_message_id: None,
            main_turn_in_progress: false,
            reset_abandoned_turn: false,
            interrupted_since_prompt: false,
            reset_boundary: None,
            last_poll_read: None,
        }
    }

    /// Whether the main-session turn is currently in progress (the model owes
    /// more output without new user input). See [`Self::main_turn_in_progress`].
    pub fn turn_in_progress(&self) -> bool {
        self.main_turn_in_progress
    }

    /// Mark the current turn as no longer in progress. Called when the
    /// supervisor interrupts the agent: the in-flight turn is abandoned and may
    /// never receive a terminal assistant line, so without this the flag could
    /// stay `true` and block `Idle` forever. A subsequent prompt starts a fresh
    /// turn whose assistant lines set the flag again.
    pub fn reset_turn_state(&mut self) {
        self.reset_abandoned_turn |= self.main_turn_in_progress;
        self.main_turn_in_progress = false;
    }

    /// Synchronous poll: returns new entries since last call.
    ///
    /// Reads on every notify event (fast path). inotify is best-effort and can
    /// drop events under load, so as a fallback it also reads unconditionally at
    /// least once per `FALLBACK_READ_INTERVAL` — otherwise a single missed
    /// notification stalls every JSONL-derived signal for the rest of a turn.
    /// The fallback read is cheap when the file has not grown.
    pub fn poll(&mut self) -> Vec<TailerEntry> {
        // Check if there are any file-change notifications.
        let mut had_event = false;
        while self.notify_rx.try_recv().is_ok() {
            had_event = true;
        }
        let fallback_due = self
            .last_poll_read
            .is_none_or(|t| t.elapsed() >= FALLBACK_READ_INTERVAL);
        if !had_event && !fallback_due {
            return Vec::new();
        }
        self.last_poll_read = Some(Instant::now());
        self.read_new_entries()
    }

    /// Read any new entries unconditionally (bypasses notify gate).
    /// Always emits a final `TokenUsageUpdate` if there is any dirty or
    /// previously-unemitted cumulative usage.
    pub fn flush(&mut self) -> Vec<TailerEntry> {
        // Drain pending notify events too.
        while self.notify_rx.try_recv().is_ok() {}
        let mut entries = self.read_new_entries();
        // Unconditional final emit: fire if dirty OR if we have nonzero usage
        // but have never emitted before.
        let has_any_usage = self.cumulative_usage.input_tokens > 0
            || self.cumulative_usage.output_tokens > 0
            || self.cumulative_usage.cache_read_input_tokens > 0
            || self.cumulative_usage.cache_creation_input_tokens > 0;
        if self.usage_dirty || (has_any_usage && self.last_usage_emit.is_none()) {
            entries.push(TailerEntry::TokenUsageUpdate {
                cumulative_usage: self.cumulative_usage.clone(),
                context_tokens_used: self.context_tokens_used,
                context_tokens_max: self.context_tokens_max,
                compactions: self.compactions,
            });
            self.usage_dirty = false;
            self.usage_force_emit = false;
            self.last_usage_emit = Some(Instant::now());
        }
        entries
    }

    /// Shared: discover session file if needed, read new bytes, parse entries.
    fn read_new_entries(&mut self) -> Vec<TailerEntry> {
        // Discover session file if we haven't yet.
        if self.session_file.is_none() {
            self.session_file = newest_jsonl_since(&self.project_dir, self.created_at);
            if let Some(ref f) = self.session_file {
                tracing::debug!(file = %f.display(), "discovered Claude JSONL session file");
            }
        }

        let mut entries = Vec::new();
        // Ahead of anything parsed: a compaction Claude wrote and the runtime
        // died before polling is recovered by the resume scan, and a session
        // that stays quiet from here would otherwise never report it.
        if let Some(compactions) = self.restored_compactions.take() {
            entries.push(TailerEntry::CompactionsRestored { compactions });
        }
        if self.session_file.is_some() {
            self.read_main_entries(&mut entries);
            // Now that we have a session_id, make sure the subagents dir is
            // watched and scan it for new subagent activity.
            self.ensure_subagents_watcher();
            self.read_subagent_entries(&mut entries);
        }
        entries
    }

    fn read_main_entries(&mut self, out: &mut Vec<TailerEntry>) {
        let Some(path) = self.session_file.clone() else {
            return;
        };

        let Ok(file) = std::fs::File::open(&path) else {
            return;
        };
        let metadata = match file.metadata() {
            Ok(m) => m,
            Err(_) => return,
        };
        let file_len = metadata.len();
        if file_len <= self.file_offset {
            return;
        }

        use std::io::{Read, Seek, SeekFrom};
        let mut file = file;
        if self.file_offset > 0 && file.seek(SeekFrom::Start(self.file_offset)).is_err() {
            return;
        }
        let mut appended = Vec::new();
        let _ = file.read_to_end(&mut appended);
        self.file_offset += appended.len() as u64;
        self.partial_line.extend(appended);
        let complete_len = self
            .partial_line
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |at| at + 1);
        let complete: Vec<_> = self.partial_line.drain(..complete_len).collect();
        for line in complete.split(|byte| *byte == b'\n') {
            let Ok(line) = std::str::from_utf8(line) else {
                continue;
            };
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            // Generic before/after snapshot of the turn-in-progress flag
            // around this line's whole branch dispatch below — not hardcoded
            // to any one of the four sites that can flip it, so a future new
            // terminal/starting line shape is picked up for free. Interleaved
            // into the SAME `out` stream as AgentMessage/SubagentRun/
            // TokenUsageUpdate, in file order, rather than a side vector: a
            // same-poll AgentMessage from a new turn must never be emitted
            // before the Start that opened it.
            let turn_in_progress_before = self.main_turn_in_progress;
            // Prompt text of a line that opens a turn, held until the boundary
            // push below so it lands immediately before its own `Start`.
            let mut opening_prompt: Option<String> = None;
            // The marker of a turn a reset already closed in the flag.
            let mut closes_reset_turn = false;
            // The tool stack is read before the dispatch below and cleared
            // inside it, in that order. Every line shape that clears is a
            // system or user line, or an assistant line whose `stop_reason` is
            // terminal — and an assistant line carrying `tool_use` blocks has
            // the non-terminal `tool_use` stop_reason — so no clear can ever
            // wipe a `tool_use` recorded on its own line.
            let tool_top_before = self.top_tool_activity();
            for (tool_use_id, name, input) in main_tool_uses(line) {
                self.wait.observe_tool_use(&tool_use_id, &name, &input);
                self.pending_tool_calls
                    .push((tool_use_id, classify_tool_activity(&name, &input)));
            }
            for (tool_use_id, text) in main_tool_results(line) {
                if let Some(decision) = self.wait.observe_tool_result(&tool_use_id, &text) {
                    self.wait_decisions.push(decision);
                }
                self.pending_tool_calls.retain(|(id, _)| id != &tool_use_id);
            }
            if is_main_interruption_line(line) {
                closes_reset_turn =
                    std::mem::take(&mut self.reset_abandoned_turn) && !turn_in_progress_before;
                self.interrupted_since_prompt = true;
                self.main_turn_in_progress = false;
                self.wait.end_turn();
                self.pending_tool_calls.clear();
            } else if let Some(parsed) = parse_main_assistant_line(line) {
                // Turn-state: a non-terminal stop_reason means the model still
                // owes output (tool call / continuation) — turn in progress.
                self.main_turn_in_progress =
                    stop_reason_is_in_progress(parsed.stop_reason.as_deref());
                if !self.main_turn_in_progress {
                    // The turn is over, so nothing it started can still be
                    // running. See `pending_tool_calls`.
                    self.pending_tool_calls.clear();
                }
                // Classify the model tag once. `NotAModel` means the line
                // carries a tag that names no model at all: Claude Code
                // writes genuine assistant lines tagged "<synthetic>" for
                // notices it renders itself (session-limit banners, "No
                // response requested.").
                //
                // It governs two things below: usage accounting, and whether
                // a line is allowed to be read as the quota banner. Only Claude
                // Code writes that banner, and it writes it synthetically.
                //
                // Such lines carry an all-zero usage block, so they must be
                // excluded from the whole usage path, not just from window
                // sizing — accumulating them would resize a 1M session to
                // 200k *and* reset context_tokens_used to 0, blanking the
                // readout until the next real turn. After a session-limit
                // banner that can be an hour, which is precisely when someone
                // is looking at it.
                //
                // Only `NotAModel` may skip usage. A real model we merely
                // can't size (`UnknownWidth`) still counts — conflating the
                // two would silently disable token accounting.
                let model_window = parsed.model.as_deref().map(classify_model);
                // Skipping usage requires both halves of the claim: the tag
                // names no model *and* the line reports no usage. The tag
                // check alone would rest on an assumption about pseudo-tags
                // that don't exist yet — a future one attached to a line with
                // real usage would have that usage silently dropped. Requiring
                // the zeroes makes the rule self-validating, and is a no-op on
                // every synthetic line observed today.
                let is_synthetic = matches!(model_window, Some(ModelWindow::NotAModel))
                    && parsed.usage.input_tokens == 0
                    && parsed.usage.output_tokens == 0
                    && parsed.usage.cache_read_input_tokens == 0
                    && parsed.usage.cache_creation_input_tokens == 0;

                // Track the context window of whichever model most recently
                // produced output. Updating on every recognised model (rather
                // than only off the 200k default, as this used to) keeps the
                // readout correct when a session switches models mid-run — an
                // opus→haiku switch previously left a stale 1M.
                if let Some(ModelWindow::Sized(max)) = model_window {
                    self.context_tokens_max = u64::from(max);
                }

                if !is_synthetic {
                    // Deduplicate: Claude Code writes multiple JSONL lines per
                    // API response (one per content block), all sharing the
                    // same message.id and usage. Only accumulate once per
                    // message.
                    let is_dup =
                        parsed.message_id.is_some() && parsed.message_id == self.last_message_id;
                    if !is_dup {
                        self.cumulative_usage.input_tokens += parsed.usage.input_tokens;
                        self.cumulative_usage.output_tokens += parsed.usage.output_tokens;
                        self.cumulative_usage.cache_read_input_tokens +=
                            parsed.usage.cache_read_input_tokens;
                        self.cumulative_usage.cache_creation_input_tokens +=
                            parsed.usage.cache_creation_input_tokens;
                        self.usage_dirty = true;
                    }
                    if parsed.message_id.is_some() {
                        self.last_message_id = parsed.message_id;
                    }
                    // Track latest context length (input + cache reads, not
                    // output).
                    self.context_tokens_used = parsed.usage.input_tokens
                        + parsed.usage.cache_read_input_tokens
                        + parsed.usage.cache_creation_input_tokens;
                }
                // Only emit AgentMessage when the turn has visible text — and
                // never emit the quota-exceeded banner ("You've hit your limit
                // · resets …" / "You're out of extra usage · resets …"), which
                // Claude Code records as an assistant message in JSONL but is
                // really UI chrome describing an error. Emitting it as an
                // AgentMessage would pollute the conversation transcript with
                // the error banner.
                //
                // It goes out as `ErrorBanner` instead of being dropped. The
                // screen classifier reads the same words, but only when the CLI
                // renders them as a `⎿` transcript line: render the halt as a
                // modal instead and the CLI parks with nothing further on the
                // PTY, so the classifier is never given a line to read. This
                // file is written either way, and it is read off the 200 ms
                // supervisor tick rather than off PTY output, so it is the one
                // path a silent process cannot close.
                //
                // `is_synthetic` is the gate, not the words. The words are
                // ordinary English and a real model turn can produce them: quote
                // the banner back, or answer a question about limits, and the
                // substring check matches. Parking a healthy agent on its own
                // prose is worse than the silence this path replaced, so the
                // line must also be one Claude Code wrote itself — tagged
                // `<synthetic>`, zero usage. That is how the real banner is
                // recorded. A model's own sentence about limits stays an
                // `AgentMessage` and belongs in the transcript.
                if !is_synthetic && carries_answer_block(line) {
                    out.push(TailerEntry::AssistantOutput);
                }
                // A credential failure is the same kind of chrome: Claude Code
                // writes `Not logged in · Please run /login` (and its siblings)
                // as a synthetic assistant line flagged `isApiErrorMessage`
                // with `error: "authentication_failed"`. It is an error the
                // person fixes with /login, never a message from the agent.
                if let Some(text) = parsed.text {
                    if is_synthetic && is_quota_limit_banner(&text) {
                        out.push(TailerEntry::ErrorBanner {
                            error: quota_banner_error(&text, parsed.written_at),
                            logged_at: parsed.written_at.map(Into::into),
                        });
                    } else if let Some(error) = is_synthetic
                        .then(|| credential_banner_error(&text, parsed.api_error.as_deref()))
                        .flatten()
                    {
                        out.push(TailerEntry::ErrorBanner {
                            error,
                            logged_at: parsed.written_at.map(Into::into),
                        });
                    } else {
                        // On a resumed session's screen such a line may be
                        // repainted history, so the log has to report it.
                        let error = (self.resumed && is_synthetic && parsed.api_error.is_some())
                            .then(|| super::claude::human_gated_api_error(&text))
                            .flatten();
                        out.push(TailerEntry::AgentMessage { text });
                        if let Some(error) = error {
                            out.push(TailerEntry::ErrorBanner {
                                error,
                                logged_at: parsed.written_at.map(Into::into),
                            });
                        }
                    }
                }
            } else if is_main_user_tool_result_line(line) {
                // A tool_result returned to the model: it now owes a response,
                // so the turn is in progress until the next terminal assistant
                // turn. (Plain prompts and synthetic/meta user lines are
                // excluded — see is_main_user_tool_result_line.)
                //
                // EXCEPTION: when the user interrupts mid-tool-call (ESC), Claude
                // Code records the cancellation AS a tool_result whose content is
                // the "[Request interrupted by user …]" sentinel (rendered on
                // screen as `⎿ Interrupted · What should Claude do instead?`).
                // That turn is abandoned — the agent drops to its idle prompt and
                // no terminal assistant `stop_reason` / `turn_duration` line ever
                // follows. Treating it as "in progress" would strand the flag at
                // `true` and suppress `Idle` forever (the supervisor's
                // `reset_turn_state` on interrupt is defeated because this line
                // arrives after it and re-arms the flag). So clear the flag.
                if is_user_interruption_tool_result(line) {
                    self.main_turn_in_progress = false;
                    // The turn was abandoned; its wait episode dies with it,
                    // and so does any tool call it left open — no result will
                    // ever arrive for one, and a later turn's tool completing
                    // above it would otherwise restore a name from this turn.
                    self.wait.end_turn();
                    self.pending_tool_calls.clear();
                } else {
                    self.main_turn_in_progress = true;
                }
            } else if is_main_compact_boundary_line(line) {
                self.compactions += 1;
                self.usage_dirty = true;
                self.usage_force_emit = true;
            } else if is_main_turn_complete_line(line) {
                // Claude Code (v2.1.156+) writes a `{"type":"system",
                // "subtype":"turn_duration"}` line at the end of EVERY turn.
                // It is the authoritative turn-completion marker — and the only
                // signal when a turn's last action is a tool call with no
                // trailing assistant message (e.g. the model calls an MCP tool
                // like `finish_assignment` and then has nothing more to say):
                // the JSONL ends `tool_use → tool_result → turn_duration` with
                // no terminal assistant `stop_reason`, so without this branch
                // `main_turn_in_progress` would stay stuck at `true` and `Idle`
                // would never be emitted. It cannot cause a spurious mid-turn
                // idle: the line is written only once the turn has fully
                // completed (no `turn_duration` exists during a long
                // generation gap).
                self.main_turn_in_progress = false;
                self.wait.end_turn();
                // The authoritative turn end, and the ONLY one for a turn whose
                // last action is a tool call with no trailing assistant
                // message. Without this an interrupted or crashed tool call
                // outlives its turn, sits under the next turn's calls, and gets
                // re-reported when one of those completes above it.
                self.pending_tool_calls.clear();
            } else if is_main_user_prompt_line(line) {
                if self.interrupted_since_prompt {
                    self.reset_boundary = Some(out.len());
                    self.interrupted_since_prompt = false;
                }
                // A submitted main-session user prompt BEGINS a turn: the model
                // now owes a response, so the turn is in progress until the next
                // terminal marker (terminal assistant `stop_reason` /
                // `turn_duration` / interrupt) clears it.
                //
                // This closes the gap between prompt submission and the first
                // assistant JSONL line. On a large context the time-to-first-
                // token can be tens of seconds of extended thinking with no
                // detectable spinner, so the screen detector reaches `Idle` and
                // — because nothing had armed `main_turn_in_progress` yet — the
                // supervisor emitted a spurious mid-turn `Idle`, driving the
                // control plane to fire `incomplete_todos_nudge` at a busy agent
                // every ~4s until its first assistant line finally armed the
                // flag. Arming on the prompt supersedes the earlier assumption
                // (see `is_main_user_tool_result_line`) that the on-screen
                // spinner always covers this window — it does not on long
                // first-token gaps. Stranding is bounded the same way as the
                // `tool_result` branch: every turn ends with a `turn_duration`
                // line (v2.1.156+) and the `heartbeat_idle` PTY backstop covers
                // a genuinely hung turn. Sidechain / `isMeta` / interruption
                // lines are excluded by the detector so they can't strand it.
                self.main_turn_in_progress = true;
                if !turn_in_progress_before {
                    // A prompt that OPENS a turn supersedes whatever the
                    // previous one left open. A queued prompt consumed
                    // mid-turn does not: the flag was already true and the
                    // running tool is still running.
                    self.pending_tool_calls.clear();
                }
                if let Some(text) = main_user_prompt_text(line) {
                    self.wait.observe_user_text(&text);
                    if turn_in_progress_before {
                        // A prompt line inside a running turn opens nothing,
                        // so no `Start` can claim its delivery. Claude Code
                        // writes one when it dequeues several queued prompts
                        // at once: the first opens the turn, the rest follow
                        // as consecutive prompt lines answered in that same
                        // turn. Report it the way a `queued_command`
                        // attachment is reported, so the supervisor matches it
                        // by text instead of reaping it at the next Idle.
                        out.push(TailerEntry::QueuedInputConsumed { text });
                    } else {
                        opening_prompt = Some(text);
                    }
                }
            } else if let Some(text) = queued_input_text(line) {
                // Harness `<task-notification>` blocks are the proof a
                // background result was PUSHED, which is what makes any later
                // poll of it redundant. They reach the session through the
                // input queue, not as user prompt lines: Claude Code records
                // them as a `queue-operation` and as a `queued_command`
                // attachment, and the prompt line the model finally reads
                // carries no text of its own.
                self.wait.observe_user_text(&text);
                // The `queued_command` attachment records queued text taken
                // into a turn that is already running, with no `type:"user"`
                // prompt line of its own, so no `main_turn_in_progress` edge
                // and no `TurnBoundary::Start` accompanies it. (A batched
                // dequeue writes prompt lines instead; the prompt-line branch
                // above reports those.) Emit it so the
                // supervisor can attribute a delivery written mid-turn.
                // Foreign queued text (harness `<task-notification>` blocks,
                // cross-session peer messages) uses the same shape and is
                // emitted too — the text fence that keeps it from consuming a
                // real delivery lives in the supervisor, which is the only
                // side that knows what this runtime actually wrote.
                if let Some(prompt) = queued_command_prompt(line) {
                    out.push(TailerEntry::QueuedInputConsumed { text: prompt });
                }
            }

            // Before the turn edge, so a `Start` frame reports the cleared
            // activity rather than the previous turn's last tool.
            let tool_top_after = self.top_tool_activity();
            if tool_top_after != tool_top_before {
                out.push(TailerEntry::ToolActivity {
                    activity: tool_top_after,
                });
            }

            if self.main_turn_in_progress != turn_in_progress_before {
                if let Some(text) = opening_prompt.take() {
                    out.push(TailerEntry::TurnStartPrompt { text });
                }
                out.push(TailerEntry::TurnBoundary(if self.main_turn_in_progress {
                    TurnBoundary::Start
                } else {
                    TurnBoundary::End
                }));
            } else if closes_reset_turn {
                out.push(TailerEntry::TurnBoundary(TurnBoundary::End));
            }
            if self.main_turn_in_progress {
                self.reset_abandoned_turn = false;
            }
        }

        // Throttled TokenUsageUpdate: emit at most once per 10 s when dirty,
        // except for a compaction, which is exempt (see `usage_force_emit`).
        if self.usage_dirty
            && (self.usage_force_emit
                || self
                    .last_usage_emit
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(10)))
        {
            out.push(TailerEntry::TokenUsageUpdate {
                cumulative_usage: self.cumulative_usage.clone(),
                context_tokens_used: self.context_tokens_used,
                context_tokens_max: self.context_tokens_max,
                compactions: self.compactions,
            });
            self.usage_dirty = false;
            self.usage_force_emit = false;
            self.last_usage_emit = Some(Instant::now());
        }
    }

    /// The tool call the agent is actually waiting on — the newest still-open
    /// one. `None` when the provider has none open, which is most of a turn:
    /// over a measured live session, a tool was outstanding for 14 seconds of
    /// 530 seconds of turn time. The rest is the model thinking, and reporting
    /// the last tool through it is what this replaces.
    fn top_tool_activity(&self) -> Option<WorkingActivity> {
        self.pending_tool_calls.last().map(|(_, a)| a.clone())
    }

    /// Set `subagents_dir` and attach a watcher the first time the main session
    /// file is known. Idempotent.
    fn ensure_subagents_watcher(&mut self) {
        if self.subagents_dir.is_some() {
            return;
        }
        let Some(ref session_path) = self.session_file else {
            return;
        };
        let Some(stem) = session_path.file_stem().and_then(|s| s.to_str()) else {
            return;
        };
        let dir = self.project_dir.join(stem).join("subagents");
        let _ = std::fs::create_dir_all(&dir);
        self._subagents_debouncer = attach_jsonl_watcher(&dir, self.notify_tx.clone());
        tracing::debug!(
            dir = %dir.display(),
            watcher_active = self._subagents_debouncer.is_some(),
            "claude subagents watcher attached"
        );
        self.subagents_dir = Some(dir);
    }

    fn read_subagent_entries(&mut self, out: &mut Vec<TailerEntry>) {
        let Some(ref dir) = self.subagents_dir else {
            return;
        };
        let Ok(read) = std::fs::read_dir(dir) else {
            return;
        };
        let paths: Vec<PathBuf> = read
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("jsonl"))
            .collect();

        for path in paths {
            if let Some(entry) = self.read_one_subagent_file(&path) {
                out.push(entry);
            }
        }
    }

    /// Read new bytes for a single subagent JSONL, updating state.
    /// Returns a `TailerEntry::SubagentRun` the first time an `end_turn` line
    /// is seen for this file. Also folds the subagent's accumulated usage into
    /// `self.cumulative_usage` and sets `self.usage_dirty`.
    fn read_one_subagent_file(&mut self, path: &Path) -> Option<TailerEntry> {
        // Fast-exit if we've already emitted.
        if self.subagent_state.get(path).is_some_and(|s| s.emitted) {
            return None;
        }

        let file_len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        let offset = self.subagent_state.get(path).map(|s| s.offset).unwrap_or(0);
        if file_len <= offset {
            return None;
        }

        use std::io::{Read, Seek, SeekFrom};
        let Ok(mut file) = std::fs::File::open(path) else {
            return None;
        };
        if offset > 0 && file.seek(SeekFrom::Start(offset)).is_err() {
            return None;
        }
        let mut buf = String::new();
        if file.read_to_string(&mut buf).is_err() {
            return None;
        }

        // Ensure state entry exists before iterating.
        if !self.subagent_state.contains_key(path) {
            let (subagent_id, agent_type, description) = load_subagent_meta(path);
            self.subagent_state.insert(
                path.to_path_buf(),
                SubagentFile {
                    offset: 0,
                    subagent_id,
                    agent_type,
                    description,
                    usage_total: TokenUsage::default(),
                    seen_any_turn: false,
                    emitted: false,
                    initial_prompt: None,
                    last_response: None,
                    seen_assistant_line: false,
                    last_stop_reason: None,
                },
            );
        }

        let mut end_turn_seen = false;
        for line in buf.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }

            // Capture initial user prompt — only before the first assistant turn.
            let want_prompt = self
                .subagent_state
                .get(path)
                .is_some_and(|s| s.initial_prompt.is_none() && !s.seen_assistant_line);
            if want_prompt {
                if let Some(prompt_text) = parse_subagent_user_line(line) {
                    if let Some(state) = self.subagent_state.get_mut(path) {
                        state.initial_prompt = Some(prompt_text);
                    }
                    continue; // user lines can't also be assistant lines
                }
            }

            if let Some(parsed) = parse_subagent_assistant_line(line) {
                if let Some(state) = self.subagent_state.get_mut(path) {
                    state.usage_total.input_tokens += parsed.usage.input_tokens;
                    state.usage_total.output_tokens += parsed.usage.output_tokens;
                    state.usage_total.cache_read_input_tokens +=
                        parsed.usage.cache_read_input_tokens;
                    state.usage_total.cache_creation_input_tokens +=
                        parsed.usage.cache_creation_input_tokens;
                    state.seen_any_turn = true;
                    state.seen_assistant_line = true;
                    if let Some(text) = parsed.text {
                        if !text.is_empty() {
                            state.last_response = Some(text);
                        }
                    }
                    state.last_stop_reason = parsed.stop_reason.clone();
                    if parsed.stop_reason.as_deref() == Some("end_turn") {
                        end_turn_seen = true;
                    }
                }
            }
        }

        let state = self.subagent_state.get_mut(path)?;
        state.offset = file_len;

        // If meta was missing the first time (race with subagent startup),
        // try to backfill.
        if state.agent_type.is_empty() && state.description.is_empty() {
            let (_, agent_type, description) = load_subagent_meta(path);
            state.agent_type = agent_type;
            state.description = description;
        }

        if end_turn_seen && !state.emitted {
            state.emitted = true;
            // Clone the values we need before releasing the borrow on subagent_state.
            let subagent_id = state.subagent_id.clone();
            let agent_type = state.agent_type.clone();
            let description = state.description.clone();
            let subagent_usage = state.usage_total.clone();
            let prompt = state.initial_prompt.clone();
            let response = state.last_response.clone();

            // Fold subagent usage into cumulative (subagent_state borrow ends here).
            self.cumulative_usage.input_tokens += subagent_usage.input_tokens;
            self.cumulative_usage.output_tokens += subagent_usage.output_tokens;
            self.cumulative_usage.cache_read_input_tokens += subagent_usage.cache_read_input_tokens;
            self.cumulative_usage.cache_creation_input_tokens +=
                subagent_usage.cache_creation_input_tokens;
            self.usage_dirty = true;

            Some(TailerEntry::SubagentRun {
                subagent_id,
                agent_type,
                description,
                prompt,
                response,
                token_usage: subagent_usage,
            })
        } else {
            None
        }
    }

    /// Re-read every known subagent file once, then emit `SubagentRun` for any
    /// file that has parsed at least one assistant turn but never reached
    /// `stop_reason: "end_turn"` and so was never emitted by the normal path.
    /// Marks each finalized state `emitted = true` and folds its accumulated
    /// usage into `cumulative_usage` (the same bookkeeping the normal path does).
    ///
    /// `terminal` distinguishes the two callers:
    /// - `false` (parent screen left `Working(Subagent)`): a subagent whose last
    ///   seen turn is still in-progress (`stop_reason` null / `tool_use` /
    ///   `pause_turn`) is mid-flight — its `end_turn` turn is being flushed to
    ///   disk, or the on-disk tail is an intermediate content-block line whose
    ///   `stop_reason` is null (Claude Code splits one turn into
    ///   thinking → text → tool_use lines). Finalizing now would capture the
    ///   stale narration that precedes the final answer, so we DEFER it; the
    ///   normal `end_turn` poll path emits the correct final turn moments later.
    /// - `true` (agent is terminating): a lingering in-progress turn is no longer
    ///   "mid-flight" — no further turn is coming, so finalize it with whatever
    ///   text exists rather than dropping the run (and its token accounting).
    pub fn force_finalize_subagents(&mut self, terminal: bool) -> Vec<TailerEntry> {
        let mut out = Vec::new();
        // Re-read first to capture any lines written between the last poll and
        // the parent transitioning out of Working(Subagent).
        self.read_subagent_entries(&mut out);

        let pending: Vec<PathBuf> = self
            .subagent_state
            .iter()
            .filter(|(_, s)| {
                !s.emitted
                    && s.seen_any_turn
                    && (terminal || !stop_reason_is_in_progress(s.last_stop_reason.as_deref()))
            })
            .map(|(k, _)| k.clone())
            .collect();

        for path in pending {
            let Some(state) = self.subagent_state.get_mut(&path) else {
                continue;
            };
            state.emitted = true;
            let subagent_id = state.subagent_id.clone();
            let agent_type = state.agent_type.clone();
            let description = state.description.clone();
            let subagent_usage = state.usage_total.clone();
            let prompt = state.initial_prompt.clone();
            let response = state.last_response.clone();

            self.cumulative_usage.input_tokens += subagent_usage.input_tokens;
            self.cumulative_usage.output_tokens += subagent_usage.output_tokens;
            self.cumulative_usage.cache_read_input_tokens += subagent_usage.cache_read_input_tokens;
            self.cumulative_usage.cache_creation_input_tokens +=
                subagent_usage.cache_creation_input_tokens;
            self.usage_dirty = true;

            out.push(TailerEntry::SubagentRun {
                subagent_id,
                agent_type,
                description,
                prompt,
                response,
                token_usage: subagent_usage,
            });
        }

        out
    }
}

impl SessionTailer for ClaudeJsonlTailer {
    fn take_reset_boundary(&mut self) -> Option<usize> {
        self.reset_boundary.take()
    }
    fn poll(&mut self) -> Vec<TailerEntry> {
        ClaudeJsonlTailer::poll(self)
    }
    fn flush(&mut self) -> Vec<TailerEntry> {
        ClaudeJsonlTailer::flush(self)
    }
    fn force_finalize_subagents(&mut self, terminal: bool) -> Vec<TailerEntry> {
        ClaudeJsonlTailer::force_finalize_subagents(self, terminal)
    }
    fn take_wait_decisions(&mut self) -> Vec<WaitDecision> {
        std::mem::take(&mut self.wait_decisions)
    }
    fn session_id(&mut self) -> Option<String> {
        if self.session_file.is_none() {
            self.session_file = newest_jsonl_since(&self.project_dir, self.created_at);
        }
        self.session_file
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| s.to_string_lossy().into_owned())
    }
    fn turn_in_progress(&self) -> bool {
        ClaudeJsonlTailer::turn_in_progress(self)
    }
    fn reset_turn_state(&mut self) {
        ClaudeJsonlTailer::reset_turn_state(self)
    }
}

/// Attach a debounced non-recursive `.jsonl` watcher on `dir`, piping paths to `tx`.
fn attach_jsonl_watcher(
    dir: &Path,
    tx: mpsc::Sender<PathBuf>,
) -> Option<Debouncer<RecommendedWatcher>> {
    let dir_clone = dir.to_path_buf();
    new_debouncer(
        Duration::from_millis(200),
        move |res: DebounceEventResult| {
            if let Ok(events) = res {
                for event in events {
                    if event.path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                        let _ = tx.send(event.path);
                    }
                }
            }
        },
    )
    .ok()
    .and_then(|mut deb| {
        deb.watcher()
            .watch(&dir_clone, notify::RecursiveMode::NonRecursive)
            .ok()?;
        Some(deb)
    })
}

/// Parsed result from a main-session assistant line.
struct ParsedMainLine {
    /// Assistant text content, if any (None for tool-only turns).
    text: Option<String>,
    usage: TokenUsage,
    /// Model name from the message, if present.
    model: Option<String>,
    /// `message.id` from the API response — unique per API call.
    message_id: Option<String>,
    /// `stop_reason` of this assistant turn. `Some("tool_use")`/`Some("pause_turn")`/
    /// `None` mean the model still owes more output (turn in progress); a terminal
    /// value such as `end_turn` means the turn is complete.
    stop_reason: Option<String>,
    /// See [`RawAssistantLine::api_error`].
    api_error: Option<String>,
    /// See [`RawAssistantLine::written_at`].
    written_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// Parse a main-session assistant line (no sidechain).
/// Returns `None` only when the line is not an assistant line, `is_sidechain == true`,
/// or `message.usage` is missing. Tool-only turns return `Some(ParsedMainLine { text: None, .. })`.
fn parse_main_assistant_line(line: &str) -> Option<ParsedMainLine> {
    let parsed = parse_assistant_line_raw(line)?;
    if parsed.is_sidechain {
        return None;
    }
    Some(ParsedMainLine {
        text: parsed.text,
        usage: parsed.usage,
        model: parsed.model,
        message_id: parsed.message_id,
        stop_reason: parsed.stop_reason,
        api_error: parsed.api_error,
        written_at: parsed.written_at,
    })
}

/// True when `stop_reason` indicates the assistant turn is still in progress —
/// i.e. the model will produce more output (a tool call result or a continuation)
/// without any new user input. `None` (still streaming / not yet finalized),
/// `tool_use` (a tool call follows), and `pause_turn` (server-side long-turn
/// pause) all mean "more coming". Any other terminal reason (`end_turn`,
/// `stop_sequence`, `max_tokens`, `refusal`, …) ends the turn.
fn stop_reason_is_in_progress(stop_reason: Option<&str>) -> bool {
    matches!(stop_reason, None | Some("tool_use") | Some("pause_turn"))
}

/// True when `line` is a main-session (non-sidechain) `user` message that
/// carries a `tool_result` block — a tool's output returned to the model, which
/// now owes a response. The turn stays in progress until the next terminal
/// assistant turn.
///
/// Deliberately narrow: only `tool_result` lines flip the flag. Plain user
/// prompts are excluded (the screen shows a spinner while the model responds,
/// and the assistant lines themselves carry the turn state), and — crucially —
/// plain-text synthetic/meta `user` lines (the bare `[Request interrupted by
/// user]` text sentinel, `isMeta` notices) are excluded too: those are NOT
/// followed by an assistant turn, so flipping the flag on them would strand
/// `main_turn_in_progress` at `true` and prevent `Idle` from ever being emitted.
///
/// NOTE: the *for-tool-use* interrupt variant IS a real `tool_result` block
/// (content `[Request interrupted by user for tool use]`), so it DOES match
/// here — the caller in `poll()` special-cases it via
/// `is_user_interruption_tool_result` to clear the flag rather than set it.
fn is_main_user_tool_result_line(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("user") {
        return false;
    }
    // Subagent (sidechain) user lines do not bear on the main-session turn.
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return false;
    }
    // Require a tool_result content block.
    obj.get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
        .is_some_and(|arr| {
            arr.iter()
                .any(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_result"))
        })
}

/// True when `line` is a genuine main-session submitted **user prompt** — the
/// line Claude Code writes when a prompt (human-typed OR control-plane-injected,
/// e.g. an assignment/question/nudge) is submitted and a turn begins.
///
/// Used by `poll()` to arm `main_turn_in_progress` at prompt-submission time so
/// a long time-to-first-token (extended thinking on a large context, no visible
/// spinner) does not read as a spurious mid-turn `Idle`. Deliberately excludes
/// everything that is NOT the start of a fresh model turn, so the flag can never
/// be stranded `true`:
/// - sidechain (`isSidechain == true`) — a subagent prompt, not the main turn;
/// - `isMeta == true` — synthetic notices (system reminders, command chrome)
///   that are not answered by a model turn;
/// - `tool_result` content — handled by `is_main_user_tool_result_line` (and it
///   is matched earlier in `poll()`'s if/else chain regardless);
/// - the `[Request interrupted by user …]` sentinel — a turn END, not a start.
///
/// Requires actual prompt text: a `String` content, or an array carrying at
/// least one `text` block (and no `tool_result` block).
fn is_main_interruption_line(line: &str) -> bool {
    if is_user_interruption_tool_result(line) {
        return true;
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    if value["type"] != "user" || value["isSidechain"] == true {
        return false;
    }
    let sentinel = |text: &str| {
        text.trim()
            .to_ascii_lowercase()
            .starts_with("[request interrupted by user")
    };
    let content = &value["message"]["content"];
    content.as_str().is_some_and(sentinel)
        || content.as_array().is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block["type"] == "text" && block["text"].as_str().is_some_and(sentinel)
            })
        })
}

fn is_main_user_prompt_line(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("user") {
        return false;
    }
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return false;
    }
    if obj.get("isMeta").and_then(|v| v.as_bool()) == Some(true) {
        return false;
    }
    let Some(content) = obj.get("message").and_then(|m| m.get("content")) else {
        return false;
    };
    let is_interruption = |s: &str| {
        s.trim_start()
            .to_lowercase()
            .starts_with("[request interrupted by user")
    };
    match content {
        // content: "the prompt text"
        serde_json::Value::String(s) => !s.trim().is_empty() && !is_interruption(s),
        // content: [{ "type": "text", "text": "…" }, …] — a real prompt has a
        // text block and no tool_result block, and isn't the interrupt sentinel.
        serde_json::Value::Array(blocks) => {
            let has_tool_result = blocks
                .iter()
                .any(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_result"));
            if has_tool_result {
                return false;
            }
            blocks.iter().any(|b| {
                b.get("type").and_then(|t| t.as_str()) == Some("text")
                    && b.get("text")
                        .and_then(|t| t.as_str())
                        .is_some_and(|s| !s.trim().is_empty() && !is_interruption(s))
            })
        }
        _ => false,
    }
}

/// True when `line` is a main-session (non-sidechain) `user` `tool_result` line
/// recording a user interruption — Claude Code writes the synthetic
/// `[Request interrupted by user …]` / `[Request interrupted by user for tool
/// use]` sentinel as the tool's result when the user presses ESC mid-tool-call.
/// Such a line is the END of the turn (the agent now waits for input), not a
/// real tool result the model will answer, so the caller must clear
/// `main_turn_in_progress` rather than set it.
///
/// `tool_result` content may be a plain string or an array of content blocks;
/// both shapes are checked with an anchored prefix match (the sentinel must
/// begin the trimmed content) so a real tool result that merely embeds the
/// phrase is not misclassified.
fn is_user_interruption_tool_result(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("user") {
        return false;
    }
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return false;
    }
    let Some(blocks) = obj
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    else {
        return false;
    };
    // Anchor to the bracketed sentinel at the START of the (trimmed) content.
    // A genuine interruption tool_result's content IS exactly
    // "[Request interrupted by user …]" — anchoring avoids false positives when
    // a real tool's output merely embeds the phrase (e.g. a grep/Read result
    // over source that contains it, like this very file).
    let is_interruption = |s: &str| {
        s.trim_start()
            .to_lowercase()
            .starts_with("[request interrupted by user")
    };
    blocks.iter().any(|b| {
        if b.get("type").and_then(|t| t.as_str()) != Some("tool_result") {
            return false;
        }
        match b.get("content") {
            // content: "[Request interrupted by user for tool use]"
            Some(serde_json::Value::String(s)) => is_interruption(s),
            // content: [{ "type": "text", "text": "[Request interrupted …]" }, …]
            Some(serde_json::Value::Array(items)) => items.iter().any(|it| {
                it.get("text")
                    .and_then(|t| t.as_str())
                    .is_some_and(is_interruption)
            }),
            _ => false,
        }
    })
}

/// Whether an assistant line carries a non-empty `text` block or a `tool_use`
/// block. Thinking blocks, narration included, are not an answer.
fn carries_answer_block(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    val.pointer("/message/content")
        .and_then(|c| c.as_array())
        .is_some_and(|blocks| {
            blocks
                .iter()
                .any(|b| match b.get("type").and_then(|t| t.as_str()) {
                    Some("text") => b
                        .get("text")
                        .and_then(|t| t.as_str())
                        .is_some_and(|t| !t.trim().is_empty()),
                    Some("tool_use") => true,
                    _ => false,
                })
        })
}

/// Main-session (`isSidechain != true`) assistant `tool_use` blocks as
/// `(id, name, input)`. This is the only place the runtime sees WHICH tool an
/// agent called and with what arguments, which is what the native wait
/// correction is decoded from.
fn main_tool_uses(line: &str) -> Vec<(String, String, serde_json::Value)> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return Vec::new();
    };
    let Some(obj) = val.as_object() else {
        return Vec::new();
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("assistant") {
        return Vec::new();
    }
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return Vec::new();
    }
    let Some(blocks) = obj
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    else {
        return Vec::new();
    };
    blocks
        .iter()
        .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_use"))
        .filter_map(|b| {
            Some((
                b.get("id").and_then(|v| v.as_str())?.to_string(),
                b.get("name").and_then(|v| v.as_str())?.to_string(),
                b.get("input").cloned().unwrap_or(serde_json::Value::Null),
            ))
        })
        .collect()
}

/// Classify a main-session `tool_use` into the activity the UI reports.
///
/// Mirrors what `ClaudeScreenParser::classify_tool_call` produces for the same
/// call, so moving the source from the screen to the session log does not
/// change a single rendered label:
///
/// - a subagent — an input carrying `subagent_type`, which is the reliable
///   discriminator across CLI versions (the tool is `Agent` now and was `Task`)
///   — is `Subagent(description)`, the detail-only shape the screen produces
///   for `● Explore(runtime codebase structure)`. Falls back to the
///   `subagent_type` when there is no description to use.
/// - `mcp__<server>__<tool>` is `McpToolCall(tool)`, the trailing method name
///   the screen reads out of `server - tool (MCP)`.
/// - everything else is `ToolCall(name)`, matching `● Bash(ls -la)`.
fn classify_tool_activity(name: &str, input: &serde_json::Value) -> WorkingActivity {
    let subagent_type = input.get("subagent_type").and_then(|v| v.as_str());
    if let Some(subagent_type) = subagent_type {
        let description = input
            .get("description")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .unwrap_or(subagent_type);
        return WorkingActivity::Subagent(description.to_string());
    }
    if let Some(rest) = name.strip_prefix("mcp__") {
        if let Some((_, tool)) = rest.rsplit_once("__") {
            if !tool.is_empty() {
                return WorkingActivity::McpToolCall(tool.to_string());
            }
        }
    }
    WorkingActivity::ToolCall(name.to_string())
}

/// Main-session `tool_result` blocks as `(tool_use_id, text)`. Content is either
/// a plain string or an array of content blocks.
fn main_tool_results(line: &str) -> Vec<(String, String)> {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return Vec::new();
    };
    let Some(obj) = val.as_object() else {
        return Vec::new();
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("user") {
        return Vec::new();
    }
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return Vec::new();
    }
    let Some(blocks) = obj
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_array())
    else {
        return Vec::new();
    };
    blocks
        .iter()
        .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_result"))
        .filter_map(|b| {
            let id = b.get("tool_use_id").and_then(|v| v.as_str())?.to_string();
            let text = match b.get("content") {
                Some(serde_json::Value::String(s)) => s.clone(),
                Some(serde_json::Value::Array(items)) => items
                    .iter()
                    .filter_map(|it| it.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join(""),
                _ => String::new(),
            };
            Some((id, text))
        })
        .collect()
}

/// Text of a main-session user prompt line.
fn main_user_prompt_text(line: &str) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(line).ok()?;
    let content = val.get("message")?.get("content")?;
    let text = match content {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|it| it.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => return None,
    };
    // After the join: a pasted prompt is one text block, and the wrapper the
    // CLI stored around it is not part of what the runtime wrote.
    Some(unwrap_pasted_content(&text).to_string())
}

/// Text of an input queued into the main session, across the two shapes Claude
/// Code writes for one: `{"type":"queue-operation","operation":"enqueue",
/// "content":"…"}` and `{"type":"attachment","attachment":{"type":
/// "queued_command","prompt":"…"}}`. Background results and subagent results
/// are delivered this way, so this is where `<task-notification>` blocks
/// actually appear; the user line that eventually carries them into the model's
/// context has no text block of its own. Later `remove`/`dequeue` operations
/// repeat the same content and are ignored: the enqueue already said it.
fn queued_input_text(line: &str) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(line).ok()?;
    let obj = val.as_object()?;
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }
    match obj.get("type").and_then(|v| v.as_str())? {
        "queue-operation" => {
            if obj.get("operation").and_then(|v| v.as_str()) != Some("enqueue") {
                return None;
            }
            Some(unwrap_pasted_content(obj.get("content")?.as_str()?).to_string())
        }
        "attachment" => {
            let attachment = obj.get("attachment")?.as_object()?;
            if attachment.get("type").and_then(|v| v.as_str()) != Some("queued_command") {
                return None;
            }
            Some(unwrap_pasted_content(attachment.get("prompt")?.as_str()?).to_string())
        }
        _ => None,
    }
}

/// Body of a Claude Code paste wrapper, or the text unchanged.
///
/// The runtime writes multiline or long input as one bracketed paste
/// (`ClaudeAdapter::format_unsubmitted_input`), and Claude Code stores such a
/// prompt wrapped:
///
/// ```text
/// <pasted_content id="74f6">
/// …the text the runtime wrote…
/// </pasted_content id="74f6">
/// ```
///
/// The wrapper is a storage artifact of our own framing: it never reaches the
/// PTY, where a paste renders as `[Pasted text #N +M lines]` instead. The
/// supervisor's delivery fence compares recorded text against the exact bytes
/// handed to `SupervisorMsg::Input`, so the wrapper has to come off here or no
/// pasted delivery can ever be matched.
///
/// Claude Code 2.1.285 stores the same wrapper inside a fixed envelope, two
/// newlines before the opening tag and one after the closing tag:
///
/// ```text
/// \n\n<pasted_content id="5a12">\n…\n</pasted_content id="5a12">\n
/// ```
///
/// Recognition is deliberately narrow. The opening tag must start at byte 0,
/// or right after that exact `\n\n` prefix. The closing tag must end at the
/// final byte, or right before that exact `\n` suffix. Nothing else is trimmed,
/// and the body is a slice of the original so every interior byte survives.
/// Text that merely contains a wrapper is left alone, which is what keeps a
/// message quoting one of these blocks intact; a payload that is itself a
/// wrapper unwraps exactly one level. Any other whitespace around the wrapper
/// does not unwrap: a miss costs a duplicate delivery, while a false match
/// deletes an outbox row for good.
///
/// The id is not unique per paste (one observed session used `74f6` for all
/// seven), so it identifies nothing on its own. Only the equality of one
/// block's opening and closing id is used.
pub fn unwrap_pasted_content(text: &str) -> &str {
    let bare = unwrap_bare_pasted_content(text);
    if bare.len() != text.len() {
        return bare;
    }
    let Some(enveloped) = text
        .strip_prefix(PASTE_ENVELOPE_PREFIX)
        .and_then(|rest| rest.strip_suffix(PASTE_ENVELOPE_SUFFIX))
    else {
        return text;
    };
    let body = unwrap_bare_pasted_content(enveloped);
    if body.len() == enveloped.len() {
        return text;
    }
    body
}

/// The envelope Claude Code 2.1.285 stores around a paste wrapper.
const PASTE_ENVELOPE_PREFIX: &str = "\n\n";
const PASTE_ENVELOPE_SUFFIX: &str = "\n";

/// The whole-string wrapper match behind [`unwrap_pasted_content`].
fn unwrap_bare_pasted_content(text: &str) -> &str {
    const OPEN: &str = "<pasted_content id=\"";
    const CLOSE_HEAD: &str = "\n</pasted_content id=\"";
    const TAIL: &str = "\">";

    let Some(after_open) = text.strip_prefix(OPEN) else {
        return text;
    };
    let Some(id_end) = after_open.find(TAIL) else {
        return text;
    };
    let id = &after_open[..id_end];
    // The opening tag owns the rest of its line, and the body starts after it.
    let body_start = OPEN.len() + id_end + TAIL.len();
    if text.as_bytes().get(body_start) != Some(&b'\n') {
        return text;
    }
    let body_start = body_start + 1;

    // `ends_with` rather than a computed slice: the offset it implies is only
    // a char boundary once the match holds.
    let closing = format!("{CLOSE_HEAD}{id}{TAIL}");
    if !text.ends_with(closing.as_str()) {
        return text;
    }
    let body_end = text.len() - closing.len();
    if body_end < body_start {
        return text;
    }
    &text[body_start..body_end]
}

/// Prompt of an `attachment` / `queued_command` line: queued input handed to
/// the model. Claude Code writes it at the moment the text leaves the input
/// queue and enters the conversation, parented to whatever line preceded it —
/// mid-turn that is a `tool_result`, and no `type:"user"` prompt line follows.
///
/// This is the narrow half of [`queued_input_text`], which also matches the
/// `queue-operation` enqueue that fires when the text is merely typed. Only
/// this shape proves the text was actually taken into the turn.
fn queued_command_prompt(line: &str) -> Option<String> {
    let val = serde_json::from_str::<serde_json::Value>(line).ok()?;
    let obj = val.as_object()?;
    if obj.get("isSidechain").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }
    if obj.get("type").and_then(|v| v.as_str()) != Some("attachment") {
        return None;
    }
    let attachment = obj.get("attachment")?.as_object()?;
    if attachment.get("type").and_then(|v| v.as_str()) != Some("queued_command") {
        return None;
    }
    // The supervisor matches this against the bytes it handed to
    // `SupervisorMsg::Input`, so the paste wrapper comes off first.
    Some(unwrap_pasted_content(attachment.get("prompt")?.as_str()?).to_string())
}

/// True for a main-session turn-completion marker:
/// `{"type":"system","subtype":"turn_duration", ...}`. Claude Code writes this
/// line once at the end of every turn (after both `end_turn` turns and turns
/// whose last action is a tool call with no trailing assistant message).
/// Sidechain (`isSidechain == true`) lines are excluded — a subagent's turn end
/// does not complete the main-session turn.
/// What a pre-tail scan of an existing session file found.
pub(super) struct ExistingCompactions {
    /// Offset just past the last newline within the length captured by the
    /// scan. Counting stops here and tailing starts here, so a record appended
    /// during initialization is read exactly once (by the tail) and a partial
    /// trailing line is completed there rather than half-counted.
    pub boundary: u64,
    pub compactions: u32,
}

/// Count the compactions already recorded in a session file, and report the
/// byte boundary the tail must start from.
pub(super) fn scan_existing_compactions(path: &Path) -> ExistingCompactions {
    use std::io::Read;
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => {
            return ExistingCompactions {
                boundary: 0,
                compactions: 0,
            }
        }
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = vec![0u8; len as usize];
    if file.read_exact(&mut buf).is_err() {
        // Short read: the file is being written under us. Start from what we
        // could not verify rather than guessing — an unreadable file yields no
        // count and a tail from the top.
        return ExistingCompactions {
            boundary: 0,
            compactions: 0,
        };
    }
    let boundary = match buf.iter().rposition(|b| *b == b'\n') {
        Some(idx) => idx as u64 + 1,
        None => {
            return ExistingCompactions {
                boundary: 0,
                compactions: 0,
            }
        }
    };
    let complete = String::from_utf8_lossy(&buf[..boundary as usize]);
    let compactions = complete
        .lines()
        .filter(|line| is_main_compact_boundary_line(line.trim()))
        .count() as u32;
    ExistingCompactions {
        boundary,
        compactions,
    }
}

/// True for a main-session compaction marker:
/// `{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":…}}`.
/// Claude Code writes one per compaction, auto and manual alike, which makes
/// the session file the authoritative count: it survives a runtime restart and
/// cannot double-count the way a screen spinner can. Sidechain lines are
/// excluded — a subagent compacting its own context is not the main session's
/// compaction.
fn is_main_compact_boundary_line(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("system") {
        return false;
    }
    if obj.get("subtype").and_then(|v| v.as_str()) != Some("compact_boundary") {
        return false;
    }
    obj.get("isSidechain").and_then(|v| v.as_bool()) != Some(true)
}

fn is_main_turn_complete_line(line: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("type").and_then(|v| v.as_str()) != Some("system") {
        return false;
    }
    if obj.get("subtype").and_then(|v| v.as_str()) != Some("turn_duration") {
        return false;
    }
    obj.get("isSidechain").and_then(|v| v.as_bool()) != Some(true)
}

struct SubagentTurn {
    usage: TokenUsage,
    stop_reason: Option<String>,
    /// Joined text content from all `type:"text"` blocks (None for tool-only turns).
    text: Option<String>,
}

/// Parse a subagent (`isSidechain: true`) assistant line. Returns usage + stop_reason + text
/// regardless of whether the turn had any text (tool-only turns still count, text is None).
fn parse_subagent_assistant_line(line: &str) -> Option<SubagentTurn> {
    let parsed = parse_assistant_line_raw(line)?;
    Some(SubagentTurn {
        usage: parsed.usage,
        stop_reason: parsed.stop_reason,
        text: parsed.text,
    })
}

/// Parse a subagent user line and return the prompt text if present.
///
/// Accepts lines with `type == "user"`. When `isSidechain` is explicitly `false`,
/// the line is from the main session and is skipped. Missing `isSidechain` is
/// tolerated (forward-compat).
///
/// `message.content` may be a plain string or an array of content blocks.
/// Only `type:"text"` blocks are included; `tool_result` and other blocks are skipped.
fn parse_subagent_user_line(line: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(line).ok()?;
    let obj = val.as_object()?;

    if obj.get("type")?.as_str()? != "user" {
        return None;
    }

    // If isSidechain is explicitly false, this belongs to the main session.
    if let Some(false) = obj.get("isSidechain").and_then(|v| v.as_bool()) {
        return None;
    }

    let message = obj.get("message")?.as_object()?;
    let content = message.get("content")?;

    let text = if let Some(s) = content.as_str() {
        s.trim().to_string()
    } else {
        let arr = content.as_array()?;
        let parts: Vec<&str> = arr
            .iter()
            .filter(|item| item.get("type").and_then(|t| t.as_str()) == Some("text"))
            .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .collect();
        parts.join("\n")
    };

    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

struct RawAssistantLine {
    is_sidechain: bool,
    /// Top-level `error` of a line Claude Code flagged `isApiErrorMessage`
    /// (`authentication_failed`, `rate_limit`, …). `None` for model output.
    api_error: Option<String>,
    /// Top-level `timestamp`: when Claude Code wrote the line.
    written_at: Option<chrono::DateTime<chrono::Utc>>,
    text: Option<String>,
    usage: TokenUsage,
    stop_reason: Option<String>,
    message_id: Option<String>,
    model: Option<String>,
}

/// Shared low-level parser. Returns `None` only for non-assistant lines or lines
/// missing `message.usage`.
/// True when an assistant text is the Claude Code quota-exceeded banner.
/// Mirrors the substrings used by `ClaudeAdapter::classify_quota_exceeded` in
/// `adapter/claude.rs` so JSONL filtering and screen detection stay in sync.
fn is_quota_limit_banner(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("out of extra usage")
        || (lower.contains("hit your") && lower.contains("limit") && lower.contains("resets"))
}

/// Classify a credential banner the session log recorded.
///
/// The text goes through the screen classifier's
/// [`credential_banner_kind`](super::claude::credential_banner_kind), so both
/// producers describe one failure with the same kind and message, and the
/// transition dedup sees one state. Claude Code's own `authentication_failed`
/// tag covers a wording that table does not know yet. `provider_code` stays
/// `None`, matching the screen classifier.
fn credential_banner_error(
    text: &str,
    api_error: Option<&str>,
) -> Option<crate::types::AgentError> {
    let kind = super::claude::credential_banner_kind(text).or_else(|| {
        (api_error == Some("authentication_failed"))
            .then_some(crate::types::AgentErrorKind::AuthFailure)
    })?;
    Some(crate::types::AgentError {
        kind,
        provider_code: None,
        message: Some(super::error_classify::truncate_scalars(
            text.trim(),
            super::error_classify::ERROR_MESSAGE_MAX_CHARS,
        )),
    })
}

/// Classify a quota banner the session log recorded.
///
/// Built to the same shape as `ClaudeScreenParser::classify_error`'s quota arm —
/// same reset parser, same message truncation — so the two producers describe one
/// halt the same way. `provider_code` is the one deliberate difference: the screen
/// classifier leaves it `None` because rendered text may be a repaint, and this
/// cannot be, so it carries [`CLAUDE_QUOTA_LIVE_CODE`](super::claude::CLAUDE_QUOTA_LIVE_CODE).
///
/// A time-only reset names the next such time after the line was written, so
/// it is read against the line's own `timestamp`: the tailer can reach the line
/// after that time has passed, and the reading must still be the same instant.
fn quota_banner_error(
    text: &str,
    written_at: Option<chrono::DateTime<chrono::Utc>>,
) -> crate::types::AgentError {
    crate::types::AgentError {
        kind: crate::types::AgentErrorKind::QuotaExceeded(
            super::claude_reset_parse::parse_reset_line_at(
                &text.to_lowercase(),
                written_at.unwrap_or_else(chrono::Utc::now),
            ),
        ),
        provider_code: Some(super::claude::CLAUDE_QUOTA_LIVE_CODE.to_string()),
        message: Some(super::error_classify::truncate_scalars(
            text.trim(),
            super::error_classify::ERROR_MESSAGE_MAX_CHARS,
        )),
    }
}

/// True when a `thinking` block's signature carries the server's `narration`
/// tag. Claude Code writes some user-visible assistant prose as such blocks
/// (non-empty `thinking`, rendered like a `text` block), so their text is the
/// agent's message.
///
/// Mirrors Claude Code's own classifier: base64-decode the signature, read it
/// as protobuf, and follow field 2 → field 1 → field 8, which holds the block
/// tag (`"narration"`, or `"thinking"` for ordinary reasoning). The last
/// occurrence of a field wins and any malformed input classifies as not
/// narration.
fn is_narration_signature(signature: &str) -> bool {
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    use base64::Engine as _;
    const ENGINE: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let Ok(bytes) = ENGINE.decode(signature.trim()) else {
        return false;
    };
    protobuf_bytes_field(&bytes, 2)
        .and_then(|outer| protobuf_bytes_field(outer, 1))
        .and_then(|inner| protobuf_bytes_field(inner, 8))
        == Some(b"narration".as_slice())
}

/// Read a protobuf varint at `pos`; returns the value and the next position.
fn protobuf_varint(buf: &[u8], pos: usize) -> Option<(u64, usize)> {
    let mut value: u64 = 0;
    for i in 0..10 {
        let byte = *buf.get(pos + i)?;
        value |= u64::from(byte & 0x7f) << (7 * i);
        if byte & 0x80 == 0 {
            return Some((value, pos + i + 1));
        }
    }
    None
}

/// The payload of the last length-delimited field `field` in a protobuf
/// message, or `None` when absent or when the message does not parse.
fn protobuf_bytes_field(buf: &[u8], field: u64) -> Option<&[u8]> {
    let mut found = None;
    let mut pos = 0;
    while pos < buf.len() {
        let (key, next) = protobuf_varint(buf, pos)?;
        pos = next;
        match key & 7 {
            0 => pos = protobuf_varint(buf, pos)?.1,
            1 => pos = pos.checked_add(8).filter(|end| *end <= buf.len())?,
            2 => {
                let (len, start) = protobuf_varint(buf, pos)?;
                let end = usize::try_from(len)
                    .ok()
                    .and_then(|len| start.checked_add(len))
                    .filter(|end| *end <= buf.len())?;
                if key >> 3 == field {
                    found = Some(&buf[start..end]);
                }
                pos = end;
            }
            5 => pos = pos.checked_add(4).filter(|end| *end <= buf.len())?,
            _ => return None,
        }
    }
    found
}

fn parse_assistant_line_raw(line: &str) -> Option<RawAssistantLine> {
    let val: serde_json::Value = serde_json::from_str(line).ok()?;
    let obj = val.as_object()?;

    if obj.get("type")?.as_str()? != "assistant" {
        return None;
    }

    let is_sidechain = obj
        .get("isSidechain")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let api_error = obj
        .get("isApiErrorMessage")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        .then(|| {
            obj.get("error")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .flatten();

    let written_at = obj
        .get("timestamp")
        .and_then(|v| v.as_str())
        .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
        .map(|at| at.with_timezone(&chrono::Utc));

    let message = obj.get("message")?.as_object()?;

    let content = message.get("content")?.as_array()?;
    let mut text_parts = Vec::new();
    for item in content {
        match item.get("type").and_then(|t| t.as_str()) {
            Some("text") => {
                if let Some(t) = item.get("text").and_then(|t| t.as_str()) {
                    text_parts.push(t);
                }
            }
            Some("thinking") => {
                let narration = item
                    .get("signature")
                    .and_then(|s| s.as_str())
                    .is_some_and(is_narration_signature);
                if narration {
                    if let Some(t) = item.get("thinking").and_then(|t| t.as_str()) {
                        let t = t.trim();
                        if !t.is_empty() {
                            text_parts.push(t);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let text_joined = text_parts.join("\n").trim().to_string();
    let text = if text_joined.is_empty() {
        None
    } else {
        Some(text_joined)
    };

    let usage_val = message.get("usage")?;
    let usage = TokenUsage {
        input_tokens: usage_val
            .get("input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        output_tokens: usage_val
            .get("output_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        cache_read_input_tokens: usage_val
            .get("cache_read_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        cache_creation_input_tokens: usage_val
            .get("cache_creation_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
    };

    let stop_reason = message
        .get("stop_reason")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let model = message
        .get("model")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let message_id = message
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    Some(RawAssistantLine {
        is_sidechain,
        api_error,
        written_at,
        text,
        usage,
        stop_reason,
        message_id,
        model,
    })
}

/// Look up `{file_stem}.meta.json` beside the given subagent JSONL and parse
/// `{agentType, description}`. Falls back to empty strings when missing/malformed.
/// `subagent_id` is derived from the filename stem (`agent-{id}`), stripping the `agent-` prefix.
/// A resume's starting point for every subagent log that already exists: the
/// end of the file, with nothing counted. The bytes before it belong to the
/// previous incarnation, which reported them. Records Claude appends after
/// the boundary (a resumed subagent keeps its agent id and its file) are read
/// as a fresh run and reported once, on their own `end_turn`, with only their
/// own usage.
fn subagent_resume_boundaries(dir: &Path) -> HashMap<PathBuf, SubagentFile> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return HashMap::new();
    };
    read.filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("jsonl"))
        .map(|path| {
            let offset = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let (subagent_id, agent_type, description) = load_subagent_meta(&path);
            let state = SubagentFile {
                offset,
                subagent_id,
                agent_type,
                description,
                usage_total: TokenUsage::default(),
                seen_any_turn: false,
                emitted: false,
                initial_prompt: None,
                last_response: None,
                seen_assistant_line: false,
                last_stop_reason: None,
            };
            (path, state)
        })
        .collect()
}

fn load_subagent_meta(jsonl_path: &Path) -> (String, String, String) {
    let stem = jsonl_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let subagent_id = stem.strip_prefix("agent-").unwrap_or(stem).to_string();

    let meta_path = jsonl_path.with_extension("meta.json");
    let Ok(contents) = std::fs::read_to_string(&meta_path) else {
        return (subagent_id, String::new(), String::new());
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&contents) else {
        return (subagent_id, String::new(), String::new());
    };
    let obj = match val.as_object() {
        Some(o) => o,
        None => return (subagent_id, String::new(), String::new()),
    };
    let agent_type = obj
        .get("agentType")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let description = obj
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    (subagent_id, agent_type, description)
}

/// Find the newest `.jsonl` file in a directory, modified after `since`.
fn newest_jsonl_since(dir: &Path, since: std::time::SystemTime) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    entries
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|ext| ext.to_str()) == Some("jsonl"))
        .filter(|e| {
            e.metadata()
                .and_then(|m| m.modified())
                .ok()
                .is_some_and(|t| t >= since)
        })
        .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok())
        .map(|e| e.path())
}

/// The home directory Claude Code will use, resolved the way it resolves it.
///
/// Claude Code asks Node for `os.homedir()`, which is `$HOME` when that is set
/// and otherwise the account's home from the password database (libuv falls
/// back to `getpwuid_r`). A runtime service started without `HOME` — a systemd
/// unit, a bare container entrypoint — would otherwise send us to a different
/// directory than the CLI reads, so every file we resolve from home would be
/// one nothing looks at.
pub(crate) fn account_home(env: &dyn Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(home) = env("HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(home));
    }
    nix::unistd::User::from_uid(nix::unistd::Uid::current())
        .ok()
        .flatten()
        .map(|user| user.dir)
}

/// Return Claude's config directory. Respects `CLAUDE_CONFIG_DIR` env var,
/// falls back to `<home>/.claude`.
pub(crate) fn claude_config_dir() -> PathBuf {
    if let Some(homes) = crate::agent_env::configured_provider_homes() {
        return homes.claude_config.clone();
    }
    if let Some(dir) = std::env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .filter(|dir| !dir.is_empty())
    {
        return PathBuf::from(dir);
    }
    account_home(&|key| std::env::var(key).ok())
        .map(|home| home.join(".claude"))
        .unwrap_or_else(|| PathBuf::from("/tmp/.claude"))
}

/// Return Claude's **global config** file — the store behind `theme`,
/// `verbose`, `editorMode`, `diffSidebarOpen` and friends. This is NOT a
/// settings tier: no `--settings` file, project `.claude/settings.json` or
/// managed-settings file can carry these keys.
///
/// Claude Code 2.1.266 resolves it in two steps, and this mirrors them:
///
/// ```js
/// if (existsSync(join(configHome(), ".config.json"))) return join(configHome(), ".config.json");
/// return join(process.env.CLAUDE_CONFIG_DIR || homedir(), `.claude${fileSuffixForOauthConfig()}.json`);
/// ```
///
/// A v5 host keeps the file at `<config home>/.config.json`; a legacy host
/// keeps it at `<home>/.claude.json`. Targeting only the legacy name would
/// silently edit a dead file on a v5 host. `fileSuffixForOauthConfig()` is
/// empty on prod and `-custom-oauth` when `CLAUDE_CODE_CUSTOM_OAUTH_URL` is
/// set. `homedir()` is [`account_home`] — `$HOME`, or the password database
/// when that is unset.
///
/// `env` resolves against the environment the **child** will see, not the
/// runtime's own: `engine::spawn` builds the launch env from `spawn.env`
/// first and hands it to the child verbatim, so a control-plane-configured
/// `CLAUDE_CONFIG_DIR` moves Claude's config file while leaving this
/// process's env untouched.
pub(crate) fn claude_global_config_path(env: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    let config_dir_var = env("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty());
    let home = account_home(env);

    let config_home = match config_dir_var.as_ref() {
        Some(dir) => PathBuf::from(dir),
        None => match home.as_ref() {
            Some(h) => h.join(".claude"),
            None => PathBuf::from("/tmp/.claude"),
        },
    };
    let v5 = config_home.join(".config.json");
    if v5.exists() {
        return v5;
    }

    let suffix = match env("CLAUDE_CODE_CUSTOM_OAUTH_URL").filter(|v| !v.is_empty()) {
        Some(_) => "-custom-oauth",
        None => "",
    };
    let legacy_name = format!(".claude{suffix}.json");
    match config_dir_var.as_ref() {
        Some(dir) => PathBuf::from(dir).join(legacy_name),
        None => match home.as_ref() {
            Some(h) => h.join(legacy_name),
            None => PathBuf::from("/tmp").join(legacy_name),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn make_tailer(project_dir: PathBuf, session_file: Option<PathBuf>) -> ClaudeJsonlTailer {
        let (tx, rx) = std::sync::mpsc::channel();
        ClaudeJsonlTailer {
            resumed: false,
            project_dir,
            session_file,
            file_offset: 0,
            partial_line: Vec::new(),
            created_at: std::time::SystemTime::UNIX_EPOCH,
            notify_rx: rx,
            notify_tx: tx,
            _debouncer: None,
            _subagents_debouncer: None,
            subagents_dir: None,
            subagent_state: HashMap::new(),
            wait: ClaudeWaitTracker::default(),
            pending_tool_calls: Vec::new(),
            wait_decisions: Vec::new(),
            cumulative_usage: TokenUsage::default(),
            context_tokens_used: 0,
            context_tokens_max: 200_000,
            compactions: 0,
            restored_compactions: None,
            usage_dirty: false,
            usage_force_emit: false,
            last_usage_emit: None,
            last_message_id: None,
            main_turn_in_progress: false,
            reset_abandoned_turn: false,
            interrupted_since_prompt: false,
            reset_boundary: None,
            last_poll_read: None,
        }
    }

    #[test]
    fn parse_assistant_line_extracts_text_and_usage() {
        let line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Hello world"}],"model":"claude-sonnet-4-5","usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}"#;
        let result = parse_main_assistant_line(line).unwrap();
        assert_eq!(result.text.as_deref(), Some("Hello world"));
        assert_eq!(result.usage.input_tokens, 100);
        assert_eq!(result.usage.output_tokens, 50);
        assert_eq!(result.usage.cache_read_input_tokens, 10);
        assert_eq!(result.usage.cache_creation_input_tokens, 5);
        assert_eq!(result.model.as_deref(), Some("claude-sonnet-4-5"));
    }

    #[test]
    fn parse_non_assistant_returns_none() {
        let line = r#"{"type":"user","message":{"role":"user","content":"hi"}}"#;
        assert!(parse_main_assistant_line(line).is_none());
    }

    #[test]
    fn parse_assistant_tool_only_returns_some_with_no_text() {
        // Tool-only turns should return Some(ParsedMainLine { text: None }) —
        // usage must still be captured (this is the root-cause fix).
        let line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Read"}],"usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let result = parse_main_assistant_line(line).unwrap();
        assert!(result.text.is_none(), "tool-only turn should have no text");
        assert_eq!(result.usage.input_tokens, 1);
        assert_eq!(result.usage.output_tokens, 2);
    }

    #[test]
    fn parse_file_history_returns_none() {
        let line = r#"{"type":"file-history-snapshot","messageId":"abc","snapshot":{}}"#;
        assert!(parse_main_assistant_line(line).is_none());
    }

    #[test]
    fn parse_sidechain_line_excluded_from_main() {
        // isSidechain lines belong to subagents, not the main agent.
        let line = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"sub"}],"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        assert!(parse_main_assistant_line(line).is_none());
    }

    /// A narration-tagged `thinking` block's signature as Claude Code 2.1.310
    /// recorded it (field 2 → field 1 → field 8 = `"narration"`).
    const CAPTURED_NARRATION_SIGNATURE: &str = "CAQSiQcKEQgTGAI4AUIJbmFycmF0aW9uEgyveGWdKOqVeB6nX2waDLH3wSSJ27sPB/qa2yIwQJ4wUkxYzURQTGQLqkB852mOROZdbXNrPzJENJAvx306+T/8QwgGgpUqIrm3yUGgKqUG0wOdK8LMhecmkMR8hILv7EvNuTizujQOo4kLDqCY00QCMwD2ykcUp1gVc+Zj776YSNiB/3Pxok1SE2OKnfk/7o213R0fFqg4LRAUpwLNHIa7wyiQS3oifAupb+ve61sorlxqniciZ6lb8Rf3NAnr5wXI75vHdpiML/lIXy2g6RRoi8xGkQFRBLeMmoAfMkBa8cxLZN+JusmOv5J5JItYULEO08W97tLKkXsABkI1iMkMWa3UX3qcQAXmvg4AsAHfJ0WGxZDmFRs+xU6hIw+ZiqtZY6mz/9bRdnsvzkpPlY5871cKPGW+VPuXO2tyURjpyp7JIYKNYzfF2SwAgohFkJZiOnp0+tgmbfOt6DFlWh9YvjEBt/xZegTv6ydCAgAoLM9BjL0YizTGO87nmMU8DDjcnAQi/OGRiG7gorgylB8ISpsiKAYaZ7aqB82J0Ivc/UDLt45UPs+JY3cAHIJ31qaTUFHJXvs1MA7ImBLKmmEc0ZaXXlPX5a6Xekpju3OkEmVBvtLppSUIwSmveo3iJc0vAqwy6Ab3D9D11RMTBuELQq7hrRFFDXhbwSAZDc0GMBlP7OkBKSlxzI/omhdnDfsw3BIhqNKT575cyMw9R38Diy/Kx/GsopR0rALFZatA7BCQmw6y46ho24HXvyk6xOAU8E2D44MWhsFH/+7ggffEAj2SN8ILnk3+iOp2gyIi/gGUH7WO32NIhClD4pQILQVzZBXtVejdypQfEwJ0iFoUdP1i8wZHKplObRP4wFLxupMv7UH4xzJKT4zNRQiQ3VsX7lx1eQaM6emzXk1iwakV8xYVLhNx34rD4HPRKDd8ggKCYxqy75sj7rylJTw1f6yL5jiTgDSF2j2ajX2wURrSrtqIdwVbsDpwEqGpR1BgHciAL++J0w7MFiUTCJFf/u+Kyj+KH1jyF+uX6eSqAfV3aQHndh78y/QMfNlPPkk88Mk9G384ddLRP3gZbNGBWn/MZpaMwlZmn8Ptd/wZqTfe+7QWFng4E3Xhp0jIyGfbfObHunwe5rqLI3CZUBob0fETVRZH0LjlrV3Q2a6uuuahqY+D5hgB";

    fn protobuf_bytes(field: u64, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![u8::try_from((field << 3) | 2).unwrap()];
        let mut len = payload.len();
        loop {
            let byte = u8::try_from(len & 0x7f).unwrap();
            len >>= 7;
            if len == 0 {
                out.push(byte);
                break;
            }
            out.push(byte | 0x80);
        }
        out.extend_from_slice(payload);
        out
    }

    /// A signature shaped like the server's: a varint, then field 2 holding
    /// field 1 (varints + the tag in field 8) and an opaque field 2.
    fn signature_tagged(tag: &str) -> String {
        use base64::Engine as _;
        let mut inner = vec![0x08, 0x13, 0x18, 0x02, 0x38, 0x01];
        inner.extend(protobuf_bytes(8, tag.as_bytes()));
        let mut outer = protobuf_bytes(1, &inner);
        outer.extend(protobuf_bytes(2, &[0xaa; 200]));
        let mut sig = vec![0x08, 0x04];
        sig.extend(protobuf_bytes(2, &outer));
        base64::engine::general_purpose::STANDARD.encode(sig)
    }

    fn thinking_line(thinking: &str, signature: &str) -> String {
        serde_json::json!({
            "type": "assistant",
            "message": {
                "id": "msg_narration",
                "role": "assistant",
                "content": [{"type": "thinking", "thinking": thinking, "signature": signature}],
                "stop_reason": "tool_use",
                "usage": {
                    "input_tokens": 1,
                    "output_tokens": 1,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0
                }
            }
        })
        .to_string()
    }

    #[test]
    fn narration_signature_matches_claude_code_classifier() {
        assert!(is_narration_signature(CAPTURED_NARRATION_SIGNATURE));
        assert!(is_narration_signature(&signature_tagged("narration")));
        assert!(is_narration_signature(
            signature_tagged("narration").trim_end_matches('=')
        ));
        assert!(!is_narration_signature(&signature_tagged("thinking")));
        assert!(!is_narration_signature(&signature_tagged("narrationx")));
        // A truncated message does not parse, so it is not narration.
        assert!(!is_narration_signature(&CAPTURED_NARRATION_SIGNATURE[..80]));
        assert!(!is_narration_signature("not base64 !!"));
        assert!(!is_narration_signature(""));
    }

    /// Claude Code records some visible prose as a `thinking` block tagged
    /// `narration`. The tailer must emit it as the turn's `AgentMessage`,
    /// otherwise only the screen-scraped deltas ever reach the transcript.
    #[test]
    fn narration_thinking_block_is_one_agent_message() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let prose = "All checks pass except one false failure. I'll now run fence-smoke.";
        let lines = [
            thinking_line("", &signature_tagged("thinking")),
            thinking_line(&format!("{prose}\n\n"), CAPTURED_NARRATION_SIGNATURE),
        ];
        fs::write(&session_file, format!("{}\n{}\n", lines[0], lines[1])).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let messages: Vec<String> = tailer
            .flush()
            .into_iter()
            .filter_map(|entry| match entry {
                TailerEntry::AgentMessage { text } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(messages, vec![prose.to_string()]);
    }

    /// Ordinary reasoning stays private even when its text is present, and a
    /// narration block with blank text carries no message.
    #[test]
    fn non_narration_or_blank_thinking_is_not_text() {
        let reasoning = thinking_line("private reasoning", &signature_tagged("thinking"));
        assert!(parse_main_assistant_line(&reasoning)
            .unwrap()
            .text
            .is_none());
        let unsigned = thinking_line("private reasoning", "");
        assert!(parse_main_assistant_line(&unsigned).unwrap().text.is_none());
        let blank = thinking_line("  \n", &signature_tagged("narration"));
        assert!(parse_main_assistant_line(&blank).unwrap().text.is_none());
    }

    /// The prose an agent writes before asking through unc's `ask_user` must
    /// reach the transcript whole. Claude Code records the turn as one line per
    /// content block (shared `message.id`, `stop_reason` on every line once the
    /// message completes); `ask_user` returns at once, so the lines land before
    /// the user is asked. The full multiline text goes out as exactly one
    /// `AgentMessage`, never only its first line.
    #[test]
    fn prose_before_ask_user_tool_use_is_one_full_agent_message() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let prose = "Got it. Acme, Example and the test server are out.\n\n| kind | purpose |\n|---|---|\n| host | machines |\n| runbook | procedures |\n\nApprove the taxonomy above?";
        let usage = serde_json::json!({
            "input_tokens": 1,
            "output_tokens": 1,
            "cache_read_input_tokens": 0,
            "cache_creation_input_tokens": 0
        });
        let block_line = |block: serde_json::Value| {
            serde_json::json!({
                "type": "assistant",
                "message": {
                    "id": "msg_ask",
                    "role": "assistant",
                    "content": [block],
                    "stop_reason": "tool_use",
                    "usage": usage,
                }
            })
            .to_string()
        };
        let text_line = block_line(serde_json::json!({"type": "text", "text": prose}));
        let tool_line = block_line(serde_json::json!({
            "type": "tool_use",
            "id": "toolu_ask",
            "name": "mcp__unc__ask_user",
            "input": {"user": "user_joe", "questions": [{"content": "Approve?"}]}
        }));
        let result_line = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_ask","content":"{\"id\":1}"}]}}"#;
        fs::write(
            &session_file,
            format!("{text_line}\n{tool_line}\n{result_line}\n"),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let messages: Vec<String> = tailer
            .flush()
            .into_iter()
            .filter_map(|entry| match entry {
                TailerEntry::AgentMessage { text } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(messages, vec![prose.to_string()], "the whole prose, once");
    }

    #[test]
    fn tool_only_turn_no_agent_message_usage_accumulated() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        let tool_only_line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"toolu_01","input":{}}],"usage":{"input_tokens":500,"output_tokens":20,"cache_read_input_tokens":1000,"cache_creation_input_tokens":50}}}"#;
        fs::write(&session_file, format!("{tool_only_line}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        // No AgentMessage (tool-only turn has no text).
        assert!(
            entries
                .iter()
                .all(|e| !matches!(e, TailerEntry::AgentMessage { .. })),
            "no AgentMessage expected for tool-only turn"
        );
        // One TokenUsageUpdate with the correct usage.
        let updates: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(updates.len(), 1, "expected exactly one TokenUsageUpdate");
        assert_eq!(updates[0].input_tokens, 500);
        assert_eq!(updates[0].output_tokens, 20);
        assert_eq!(updates[0].cache_read_input_tokens, 1000);
        assert_eq!(updates[0].cache_creation_input_tokens, 50);
    }

    /// The banner Claude Code renders itself: `<synthetic>` model tag, all-zero
    /// usage. Those lines leave the transcript as `ErrorBanner`, carrying the
    /// reset time the screen classifier never sees when the halt is a modal.
    #[test]
    fn synthetic_quota_banner_becomes_a_classified_error() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        // Newer wording (post-Claude-Code rename).
        let new_wording = synthetic_line("You've hit your limit · resets 1:40pm (UTC)");
        // Older wording (still in the wild).
        let old_wording =
            synthetic_line("You're out of extra usage · resets 8pm (Europe/Istanbul)");
        // Even newer wording inserts "session" between "your" and "limit".
        let session_wording = synthetic_line("You've hit your session limit · resets 5pm (UTC)");
        // Sanity: a normal text turn should still emit AgentMessage.
        let normal = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Hello!"}],"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(
            &session_file,
            format!("{new_wording}\n{old_wording}\n{session_wording}\n{normal}\n"),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();
        let messages: Vec<String> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();

        assert_eq!(
            messages,
            vec!["Hello!".to_string()],
            "limit banners must be filtered, normal text passes through"
        );

        // Filtered out of the transcript, but not thrown away: each banner goes
        // out as the classified quota error. This is what reports a cap the CLI
        // rendered as a modal, where the screen classifier never gets a line —
        // and it is the only producer that knows the reset time.
        let banners: Vec<&crate::types::AgentError> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::ErrorBanner { error, .. } => Some(error),
                _ => None,
            })
            .collect();
        assert_eq!(banners.len(), 3, "one per wording: {entries:?}");
        for error in &banners {
            assert!(
                matches!(
                    error.kind,
                    crate::types::AgentErrorKind::QuotaExceeded(Some(_))
                ),
                "every wording must yield a parsed reset time, got: {:?}",
                error.kind
            );
            assert_eq!(
                error.provider_code.as_deref(),
                Some(crate::adapter::claude::CLAUDE_QUOTA_LIVE_CODE),
                "log-sourced banners are live evidence — the tailer opened the \
                 file past everything that existed before the resume"
            );
            assert!(
                error.message.as_ref().is_some_and(|m| m.contains("resets")),
                "the banner text rides along as the error message: {:?}",
                error.message
            );
        }
    }

    /// The tailer can reach a banner after its reset time has passed. The
    /// reading is anchored to the line's own `timestamp`, so it names the
    /// same instant whenever it is read.
    #[test]
    fn a_banner_reset_is_read_against_the_line_timestamp() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let line = synthetic_line("You've hit your limit · resets 3pm (UTC)").replacen(
            r#"{"type":"assistant","#,
            r#"{"type":"assistant","timestamp":"2026-03-02T10:00:00.000Z","#,
            1,
        );
        fs::write(&session_file, format!("{line}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let resets: Vec<_> = tailer
            .flush()
            .into_iter()
            .filter_map(|e| match e {
                TailerEntry::ErrorBanner { error, .. } => Some(error.kind),
                _ => None,
            })
            .collect();
        let expected = chrono::DateTime::parse_from_rfc3339("2026-03-02T15:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(
            resets,
            vec![crate::types::AgentErrorKind::QuotaExceeded(Some(expected))]
        );
    }

    /// A real model turn that happens to contain the banner's words must not
    /// park the agent. The words are ordinary English: the model can quote the
    /// banner back, or answer a question about usage caps, and the substring
    /// test matches either way. Only a line Claude Code wrote itself is
    /// evidence of a cap, and it writes those with the `<synthetic>` tag and no
    /// usage.
    #[test]
    fn model_prose_about_limits_is_not_a_quota_banner() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let quoted = "The banner said: You've hit your limit · resets 1:40pm (UTC). \
                      I'll wait it out.";
        let untagged = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"You're out of extra usage · resets 8pm (UTC)"}],"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let real_model = format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","model":"claude-opus-4","content":[{{"type":"text","text":{}}}],"usage":{{"input_tokens":120,"output_tokens":40,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#,
            serde_json::to_string(quoted).unwrap()
        );

        let session_file = session_dir.join("session.jsonl");
        fs::write(&session_file, format!("{untagged}\n{real_model}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        assert!(
            !entries
                .iter()
                .any(|e| matches!(e, TailerEntry::ErrorBanner { .. })),
            "prose from a real model turn must never park a healthy agent: {entries:?}"
        );
        let messages: Vec<String> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            messages.len(),
            2,
            "and it stays in the transcript, where the model's own words belong: {entries:?}"
        );
    }

    /// The real banner's line shape: the tag that names no model, and the
    /// all-zero usage block that goes with it.
    /// A credential failure is chrome, not a message from the agent: the
    /// recorded `Not logged in` line (verbatim from a session export)
    /// leaves as `ErrorBanner{AuthFailure}`, as does a wording the table does
    /// not know yet when Claude Code tagged it `authentication_failed`. Model
    /// prose about `/login` stays an `AgentMessage`.
    #[test]
    fn synthetic_credential_banner_becomes_auth_failure_not_a_message() {
        use crate::types::AgentErrorKind;
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");
        let recorded = r#"{"error":"authentication_failed","isApiErrorMessage":true,"isSidechain":false,"message":{"content":[{"text":"Not logged in · Please run /login","type":"text"}],"id":"532eff17","model":"<synthetic>","role":"assistant","stop_reason":"stop_sequence","stop_sequence":"","type":"message","usage":{"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"input_tokens":0,"output_tokens":0}},"type":"assistant"}"#;
        let unknown_wording = r#"{"error":"authentication_failed","isApiErrorMessage":true,"message":{"content":[{"text":"Sign-in rejected by a future renderer","type":"text"}],"model":"<synthetic>","role":"assistant","usage":{"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"input_tokens":0,"output_tokens":0}},"type":"assistant"}"#;
        let generic_401 = synthetic_line("Please run /login · API Error: 401 invalid x-api-key");
        let prose = r#"{"type":"assistant","message":{"role":"assistant","model":"claude-opus-4-1","content":[{"type":"text","text":"Not logged in · Please run /login is what the CLI prints."}],"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let untagged_notice = synthetic_line("No response requested.");
        fs::write(
            &session_file,
            format!("{recorded}\n{unknown_wording}\n{generic_401}\n{prose}\n{untagged_notice}\n"),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();
        let messages: Vec<&str> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            messages,
            vec![
                "Not logged in · Please run /login is what the CLI prints.",
                "No response requested."
            ]
        );
        let errors: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::ErrorBanner { error, .. } => Some(error.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(errors.len(), 3, "{errors:?}");
        for error in &errors {
            assert_eq!(error.kind, AgentErrorKind::AuthFailure);
            assert_eq!(error.provider_code, None);
        }
        assert_eq!(
            errors[0].message.as_deref(),
            Some("Not logged in · Please run /login")
        );
        assert_eq!(
            errors[1].message.as_deref(),
            Some("Sign-in rejected by a future renderer")
        );
    }

    /// An `API Error:` line that waits for a person is reported as an error
    /// next to its message, in a resumed session only. The lines are Claude
    /// 2.1.358's; the last one is a model quoting the error.
    #[test]
    fn a_human_gated_api_error_is_reported_in_a_resumed_session() {
        use crate::types::AgentErrorKind;
        let context =
            "API Error: 400 input length and `max_tokens` exceed context length: 190000 + 32000 > 200000";
        let retryable = "API Error: 500 Internal server error.";
        let tag = |line: String, error: &str| {
            line.replacen(
                r#"{"type":"assistant","#,
                &format!(
                    r#"{{"type":"assistant","timestamp":"2026-03-02T10:00:00.000Z","isApiErrorMessage":true,"error":"{error}","#
                ),
                1,
            )
        };
        let log = [
            tag(synthetic_line(context), "unknown"),
            tag(synthetic_line(retryable), "server_error"),
            synthetic_line(context).replace("<synthetic>", "claude-opus-4-1"),
        ]
        .join("\n");
        let logged_at: std::time::SystemTime =
            chrono::DateTime::parse_from_rfc3339("2026-03-02T10:00:00Z")
                .unwrap()
                .into();
        for resumed in [true, false] {
            let dir = tempdir().unwrap();
            let session_file = dir.path().join("session.jsonl");
            fs::write(&session_file, format!("{log}\n")).unwrap();
            let mut tailer = make_tailer(dir.path().to_path_buf(), Some(session_file));
            tailer.resumed = resumed;
            let seen: Vec<_> = tailer
                .flush()
                .into_iter()
                .filter_map(|entry| match entry {
                    TailerEntry::AgentMessage { text } => Some(Ok(text)),
                    TailerEntry::ErrorBanner { error, logged_at } => {
                        Some(Err((error.kind, logged_at)))
                    }
                    _ => None,
                })
                .collect();
            let mut expected = vec![Ok(context.into()), Ok(retryable.into()), Ok(context.into())];
            if resumed {
                expected.insert(1, Err((AgentErrorKind::ContextExhausted, Some(logged_at))));
            }
            assert_eq!(seen, expected, "resumed={resumed}");
        }
    }

    fn synthetic_line(text: &str) -> String {
        format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","model":"<synthetic>","content":[{{"type":"text","text":{}}}],"usage":{{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#,
            serde_json::to_string(text).unwrap()
        )
    }

    #[test]
    fn text_turn_emits_agent_message_and_token_usage_update() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        let text_line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Hello!"}],"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}"#;
        fs::write(&session_file, format!("{text_line}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        // One AgentMessage with the text.
        let messages: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(messages.len(), 1, "expected one AgentMessage");
        assert_eq!(messages[0], "Hello!");

        // One TokenUsageUpdate with the usage.
        let updates: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(updates.len(), 1, "expected one TokenUsageUpdate");
        assert_eq!(updates[0].input_tokens, 100);
        assert_eq!(updates[0].output_tokens, 50);
        assert_eq!(updates[0].cache_read_input_tokens, 10);
        assert_eq!(updates[0].cache_creation_input_tokens, 5);
    }

    /// End-to-end through the tailer: a background task announces itself, the
    /// harness pushes its completion, and the agent keeps re-reading the output
    /// anyway. Sidechain lines are invisible to the tracker throughout.
    #[test]
    fn wait_decisions_surface_from_main_session_tool_calls_only() {
        let dir = tempfile::tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let output = "/tmp/claude/tasks/bg1.output";

        let tool_use = |id: &str, name: &str, input: &str, sidechain: bool| {
            format!(
                r#"{{"type":"assistant"{}, "message":{{"role":"assistant","content":[{{"type":"tool_use","id":"{id}","name":"{name}","input":{input}}}],"stop_reason":"tool_use","usage":{{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#,
                if sidechain {
                    r#","isSidechain":true"#
                } else {
                    ""
                }
            )
        };
        let tool_result = |id: &str, text: &str, sidechain: bool| {
            format!(
                r#"{{"type":"user"{}, "message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"{id}","content":"{text}"}}]}}}}"#,
                if sidechain {
                    r#","isSidechain":true"#
                } else {
                    ""
                }
            )
        };
        let poll = |id: &str, sidechain: bool| {
            vec![
                tool_use(
                    id,
                    "Bash",
                    &format!(r#"{{"command":"tail -c 600 {output}"}}"#),
                    sidechain,
                ),
                tool_result(id, "same bytes", sidechain),
            ]
        };

        let mut lines = vec![
            tool_use("s1", "Bash", r#"{"command":"pnpm lint","run_in_background":true}"#, false),
            tool_result(
                "s1",
                &format!("Command running in background with ID: bg1. Output is being written to: {output}"),
                false,
            ),
            r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"<task-notification>\\n<task-id>bg1</task-id>\\n<status>completed</status>\\n</task-notification>"}]}}"#.to_string(),
        ];
        // A subagent polling the same file must never contribute evidence.
        lines.extend(poll("x1", true));
        lines.extend(poll("x2", true));
        lines.extend(poll("x3", true));
        // Real work between the polls: only the notification-backed (sticky)
        // rule can still correct this, which is what makes the assertion below
        // a test of the pushed-result path and not merely of back-to-back reads.
        for (poll_id, work_id) in [("p1", "w1"), ("p2", "w2"), ("p3", "w3")] {
            lines.extend(poll(poll_id, false));
            lines.push(tool_use(
                work_id,
                "Read",
                r#"{"file_path":"/repo/src/main.rs"}"#,
                false,
            ));
            lines.push(tool_result(work_id, "fn main() {}", false));
        }
        fs::write(&session_file, format!("{}\n", lines.join("\n"))).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let _ = tailer.flush();
        assert_eq!(
            tailer.take_wait_decisions(),
            vec![WaitDecision::Steer, WaitDecision::Interrupt],
            "the second and third main-session polls of an already-notified task"
        );
        assert!(
            tailer.take_wait_decisions().is_empty(),
            "decisions drain exactly once"
        );
    }

    /// A pushed result announces itself through the input queue, not as a user
    /// prompt: Claude Code writes a `queue-operation` line (and a
    /// `queued_command` attachment), and the user line the model eventually
    /// reads carries no text block. Reading only prompts left the tracker
    /// believing nothing had ever been pushed, so the sticky rule never fired
    /// in production.
    #[test]
    fn queued_task_notification_marks_the_task_finished() {
        let dir = tempfile::tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let output = "/tmp/claude/tasks/bg1.output";

        let tool_use = |id: &str, name: &str, input: &str| {
            format!(
                r#"{{"type":"assistant","isSidechain":false,"message":{{"role":"assistant","content":[{{"type":"tool_use","id":"{id}","name":"{name}","input":{input}}}],"stop_reason":"tool_use","usage":{{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
            )
        };
        let tool_result = |id: &str, text: &str| {
            format!(
                r#"{{"type":"user","isSidechain":false,"message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"{id}","content":"{text}"}}]}}}}"#
            )
        };

        let mut lines = vec![
            tool_use("s1", "Bash", r#"{"command":"pnpm lint","run_in_background":true}"#),
            tool_result(
                "s1",
                &format!("Command running in background with ID: bg1. Output is being written to: {output}"),
            ),
            // The real shape, verbatim from an exported session.
            r#"{"type":"queue-operation","operation":"enqueue","timestamp":"2026-08-25T16:02:56.695Z","sessionId":"s","content":"<task-notification>\n<task-id>bg1</task-id>\n<output-file>/tmp/claude/tasks/bg1.output</output-file>\n<status>completed</status>\n<summary>Background command \"pnpm lint\" completed (exit code 0)</summary>\n</task-notification>"}"#.to_string(),
        ];
        // Real work between the polls, so only the sticky (already-notified)
        // rule can correct them.
        for (poll_id, work_id) in [("p1", "w1"), ("p2", "w2"), ("p3", "w3")] {
            lines.push(tool_use(
                poll_id,
                "Bash",
                &format!(r#"{{"command":"tail -c 600 {output}"}}"#),
            ));
            lines.push(tool_result(poll_id, "same bytes"));
            lines.push(tool_use(
                work_id,
                "Read",
                r#"{"file_path":"/repo/src/main.rs"}"#,
            ));
            lines.push(tool_result(work_id, "fn main() {}"));
        }
        fs::write(&session_file, format!("{}\n", lines.join("\n"))).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let _ = tailer.flush();
        assert_eq!(
            tailer.take_wait_decisions(),
            vec![WaitDecision::Steer, WaitDecision::Interrupt],
            "the queued notification is what makes the repeat polls redundant"
        );
    }

    #[test]
    fn poll_reads_without_notify_event() {
        // Regression: the JSONL tailer must not gate reads solely on inotify.
        // inotify can drop events under load; relying on it stalls every
        // JSONL-derived signal (AgentMessage/TokenUsage/ContextLength) for the
        // rest of a turn. poll() must still surface new entries when no
        // notify event was delivered.
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        let text_line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Let me re-run the two affected suites."}],"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{text_line}\n")).unwrap();

        // `make_tailer` wires a channel with no watcher attached, so no notify
        // event is ever delivered — exactly the "missed notification" condition.
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.poll();

        let messages: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            messages,
            vec!["Let me re-run the two affected suites.".to_string()],
            "poll() must read new JSONL entries even with no notify event"
        );
    }

    #[test]
    fn poll_throttles_then_falls_back_without_notify() {
        // Covers the time-based fallback branch: with no notify events, a read
        // within FALLBACK_READ_INTERVAL of the last read is suppressed, but once
        // the interval elapses poll() reads again. `last_poll_read` is driven
        // directly so the test is deterministic (no sleeping).
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        let line1 = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"first"}],"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{line1}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        // First poll (last_poll_read == None) always reads.
        let first: Vec<String> = tailer
            .poll()
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(first, vec!["first".to_string()]);

        // Append a new line but pretend we just read: within the interval and
        // with no notify event, poll() must NOT read.
        let line2 = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"second"}],"usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        append(&session_file, &format!("{line2}\n"));
        tailer.last_poll_read = Some(Instant::now());
        assert!(
            tailer.poll().is_empty(),
            "poll() within FALLBACK_READ_INTERVAL with no notify event must not read"
        );

        // Once the interval has elapsed, the fallback read fires.
        tailer.last_poll_read =
            Instant::now().checked_sub(FALLBACK_READ_INTERVAL + Duration::from_millis(1));
        let second: Vec<String> = tailer
            .poll()
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            second,
            vec!["second".to_string()],
            "poll() must read after FALLBACK_READ_INTERVAL elapses even with no notify event"
        );
    }

    /// Append `content` to `path` (used to simulate the CLI streaming new lines).
    fn append(path: &Path, content: &str) {
        use std::io::Write;
        let mut f = fs::OpenOptions::new().append(true).open(path).unwrap();
        f.write_all(content.as_bytes()).unwrap();
    }

    #[test]
    fn turn_in_progress_default_false_before_any_read() {
        let dir = tempdir().unwrap();
        let tailer = make_tailer(dir.path().to_path_buf(), None);
        assert!(
            !tailer.turn_in_progress(),
            "a fresh tailer must report turn complete so startup idle is unaffected"
        );
    }

    #[test]
    fn turn_in_progress_tracks_stop_reason_and_tool_result() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        // A completed assistant turn (end_turn) → idle-eligible.
        let end_turn = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{end_turn}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(!tailer.turn_in_progress(), "end_turn ends the turn");

        // Assistant turn that calls a tool (stop_reason tool_use) → in progress.
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        append(&session_file, &format!("{tool_use}\n"));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "tool_use means more output is coming"
        );

        // The tool_result comes back → model owes a response → still in progress.
        // In the recorded session there is a long (16–28s) gap after this line
        // before the next assistant turn, during which the screen shows no spinner.
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        append(&session_file, &format!("{tool_result}\n"));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "after a tool_result the model owes output — must stay in progress through the gap"
        );

        // The model finally finishes the turn → idle-eligible again.
        append(&session_file, &format!("{end_turn}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "terminal stop_reason completes the turn"
        );
    }

    /// Regression: when a turn's last action is a tool call with no
    /// trailing assistant message — e.g. the model calls an MCP tool like
    /// `finish_assignment` and has nothing more to say — the JSONL ends
    /// `tool_use → tool_result → system/turn_duration` with NO terminal
    /// assistant `stop_reason`. Claude Code's `turn_duration` system line must
    /// be recognised as the turn-completion marker so `turn_in_progress` clears
    /// and `Idle` can be emitted (otherwise the agent is stuck in Working).
    fn compactions_of(entries: &[TailerEntry]) -> Option<u32> {
        entries.iter().rev().find_map(|e| match e {
            TailerEntry::TokenUsageUpdate { compactions, .. } => Some(*compactions),
            _ => None,
        })
    }

    fn boundary_line(trigger: &str) -> String {
        format!(
            r#"{{"isSidechain":false,"type":"system","subtype":"compact_boundary","content":"Conversation compacted","compactMetadata":{{"trigger":"{trigger}","preTokens":222545,"postTokens":9264}}}}"#
        )
    }

    #[test]
    fn counts_main_session_compact_boundaries_whatever_the_trigger() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let sidechain = r#"{"isSidechain":true,"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"auto"}}"#;
        fs::write(
            &session_file,
            format!(
                "{}\n{}\n{}\n",
                boundary_line("auto"),
                sidechain,
                boundary_line("manual")
            ),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();
        assert_eq!(
            compactions_of(&entries),
            Some(2),
            "auto and manual both count; a subagent's own compaction does not"
        );
    }

    /// The 10 s usage throttle must not hold a compaction back: it is the one
    /// thing on this path that can be the only change in a quiet window.
    #[test]
    fn a_compaction_emits_without_waiting_for_the_usage_throttle() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let turn = r#"{"type":"assistant","message":{"id":"m1","model":"claude-opus-4-20250514","role":"assistant","content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{turn}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        // Consumes the first emission and arms the throttle.
        assert_eq!(compactions_of(&tailer.flush()), Some(0));

        append(&session_file, &format!("{}\n", boundary_line("auto")));
        let entries = tailer.read_new_entries();
        assert_eq!(compactions_of(&entries), Some(1));
    }

    /// Claude can write a compact boundary and the runtime die before polling
    /// it. The resume scan recovers the count; a session that then stays quiet
    /// forever must still report it, so the recovery has an entry of its own
    /// rather than riding the next usage update that may never come.
    #[test]
    fn a_resumed_tailer_reports_its_recovered_count_with_no_new_content() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        fs::write(
            &session_file,
            format!("{}\n{}\n", boundary_line("auto"), boundary_line("manual")),
        )
        .unwrap();

        let scan = scan_existing_compactions(&session_file);
        let mut tailer = make_tailer(session_dir, Some(session_file));
        tailer.file_offset = scan.boundary;
        tailer.compactions = scan.compactions;
        tailer.restored_compactions = Some(scan.compactions);

        let entries = tailer.flush();
        assert!(
            entries
                .iter()
                .any(|e| matches!(e, TailerEntry::CompactionsRestored { compactions: 2 })),
            "a quiet resumed session still owes the wire its recovered count: {entries:#?}"
        );
        assert!(
            !tailer
                .flush()
                .iter()
                .any(|e| matches!(e, TailerEntry::CompactionsRestored { .. })),
            "and owes it exactly once"
        );
    }

    /// A record appended while the tailer is opening belongs to the tail, not
    /// to the resume scan. Counted in both it would be two compactions.
    #[test]
    fn a_record_appended_across_initialization_counts_once() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        // A trailing partial line is what an in-progress append looks like.
        fs::write(
            &session_file,
            format!("{}\n{{\"type\":\"system\",\"subty", boundary_line("auto")),
        )
        .unwrap();

        let scan = scan_existing_compactions(&session_file);
        assert_eq!(scan.compactions, 1, "the partial line is not counted here");

        // The resume hands the tail both halves of what it found.
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.file_offset = scan.boundary;
        tailer.compactions = scan.compactions;

        append(
            &session_file,
            "pe\":\"compact_boundary\",\"isSidechain\":false}\n",
        );
        let entries = tailer.flush();
        assert_eq!(
            compactions_of(&entries),
            Some(2),
            "one from the resume scan, one from the tail that completed the partial line"
        );
    }
    #[test]
    fn split_turn_duration_waits_for_newline_and_preserves_utf8() {
        let line =
            "{\"type\":\"system\",\"subtype\":\"turn_duration\",\"durationMs\":1,\"note\":\"雪\"}";
        for split in 0..=line.len() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("session.jsonl");
            fs::write(&path, &line.as_bytes()[..split]).unwrap();
            let mut tailer = make_tailer(dir.path().to_path_buf(), Some(path.clone()));
            tailer.main_turn_in_progress = true;
            tailer.flush();
            assert!(
                tailer.turn_in_progress(),
                "unterminated JSON cleared turn at {split}"
            );
            assert_eq!(tailer.file_offset, split as u64);
            use std::io::Write;
            let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
            file.write_all(&line.as_bytes()[split..]).unwrap();
            file.write_all(b"\n").unwrap();
            file.flush().unwrap();
            tailer.flush();
            assert!(!tailer.turn_in_progress(), "split marker lost at {split}");
            assert_eq!(tailer.file_offset, line.len() as u64 + 1);
            assert!(tailer.partial_line.is_empty());
        }
    }

    #[test]
    fn turn_duration_system_line_completes_turn() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        // Turn whose final action is an MCP tool call.
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"mcp__unc__finish_assignment","id":"t1","input":{"id":1,"outcome":"100"}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"tool_use_id":"t1","type":"tool_result","content":[{"type":"text","text":"{\"ok\":true}"}]}}]}}"#;
        fs::write(&session_file, format!("{tool_use}\n{tool_result}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "after the tool_result, with no terminal assistant turn yet, the turn is in progress"
        );

        // Claude Code closes the turn with a turn_duration system line — no
        // assistant `end_turn` ever follows.
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":7178,"messageCount":10,"isSidechain":false,"isMeta":false}"#;
        append(&session_file, &format!("{turn_duration}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "a turn_duration system line completes the turn even without a terminal assistant stop_reason"
        );
    }

    /// A sidechain (subagent) `turn_duration` line must NOT complete the main
    /// session's turn — only the main-session marker does.
    #[test]
    fn sidechain_turn_duration_does_not_complete_main_turn() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        fs::write(&session_file, format!("{tool_use}\n{tool_result}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(tailer.turn_in_progress());

        let sidechain_turn_duration =
            r#"{"type":"system","subtype":"turn_duration","durationMs":1000,"isSidechain":true}"#;
        append(&session_file, &format!("{sidechain_turn_duration}\n"));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "a sidechain turn_duration must not clear the main-session turn flag"
        );
    }

    // ------------------------------------------------------------------
    // TurnBoundary: edge-triggered Start/End interleaved in the same entry
    // stream as AgentMessage/SubagentRun/TokenUsageUpdate.
    // ------------------------------------------------------------------

    /// A genuine main-session user prompt line produces exactly one
    /// `TurnBoundary::Start`, edge-triggered off the false->true flip of
    /// `main_turn_in_progress` — not hardcoded to this one line shape.
    #[test]
    fn user_prompt_line_emits_turn_boundary_start() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        fs::write(&session_file, format!("{prompt}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let starts = entries
            .iter()
            .filter(|e| matches!(e, TailerEntry::TurnBoundary(TurnBoundary::Start)))
            .count();
        assert_eq!(
            starts, 1,
            "exactly one Start for the prompt line: {entries:?}"
        );
        assert!(
            !entries
                .iter()
                .any(|e| matches!(e, TailerEntry::TurnBoundary(TurnBoundary::End))),
            "no End yet — the turn just began"
        );
    }

    // --- tool activity from the session log ---

    fn tool_use_line(id: &str, name: &str, input: &str) -> String {
        format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","content":[{{"type":"tool_use","name":"{name}","id":"{id}","input":{input}}}],"stop_reason":"tool_use","usage":{{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
        )
    }

    fn tool_result_line(id: &str) -> String {
        format!(
            r#"{{"type":"user","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"{id}","content":"ok"}}]}}}}"#
        )
    }

    fn tool_activities(entries: &[TailerEntry]) -> Vec<Option<WorkingActivity>> {
        entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::ToolActivity { activity } => Some(activity.clone()),
                _ => None,
            })
            .collect()
    }

    fn tool_activities_for(lines: &[String]) -> Vec<Option<WorkingActivity>> {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        fs::write(&session_file, format!("{}\n", lines.join("\n"))).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        tool_activities(&tailer.flush())
    }

    /// `AssistantOutput` per line, in file order, alongside `ToolActivity`.
    fn answer_trace(lines: &[String]) -> Vec<&'static str> {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        fs::write(&session_file, format!("{}\n", lines.join("\n"))).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        tailer
            .flush()
            .iter()
            .filter_map(|entry| match entry {
                TailerEntry::AssistantOutput => Some("output"),
                TailerEntry::ToolActivity { .. } => Some("tool"),
                _ => None,
            })
            .collect()
    }

    /// Only genuine model output answers queued input: a text or `tool_use`
    /// block. Thinking, sidechain lines, a `<synthetic>` banner and a
    /// `tool_result` restoring an older pending call are not output.
    #[test]
    fn assistant_output_marks_only_genuine_model_output() {
        let usage = r#""usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}"#;
        let text = format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","content":[{{"type":"text","text":"Hi"}}],"stop_reason":"end_turn",{usage}}}}}"#
        );
        let thinking = format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","content":[{{"type":"thinking","thinking":"hmm","signature":"x"}}],{usage}}}}}"#
        );
        let sidechain = format!(
            r#"{{"type":"assistant","isSidechain":true,"message":{{"role":"assistant","content":[{{"type":"text","text":"Sub"}}],{usage}}}}}"#
        );
        assert_eq!(answer_trace(&[text]), vec!["output"]);
        assert!(answer_trace(&[thinking]).is_empty());
        assert!(answer_trace(&[sidechain]).is_empty());
        assert!(
            answer_trace(&[synthetic_line("You've hit your limit · resets 3pm (UTC)")]).is_empty()
        );
        assert_eq!(
            answer_trace(&[
                tool_use_line("t1", "Read", r#"{"file_path":"a.rs"}"#),
                tool_use_line("t2", "Bash", r#"{"command":"ls"}"#),
                tool_result_line("t2"),
            ]),
            vec!["output", "tool", "output", "tool", "tool"],
            "the restoring tool_result changes activity without output"
        );
    }

    /// Sequential calls: each one is reported when it starts, and its own
    /// completion retracts it. Nothing carries into the gap that follows —
    /// that gap is where the model thinks, and it is most of a turn.
    #[test]
    fn sequential_tool_calls_report_and_retract() {
        let acts = tool_activities_for(&[
            tool_use_line("t1", "Read", r#"{"file_path":"a.rs"}"#),
            tool_result_line("t1"),
            tool_use_line("t2", "Bash", r#"{"command":"ls"}"#),
            tool_result_line("t2"),
        ]);
        assert_eq!(
            acts,
            vec![
                Some(WorkingActivity::ToolCall("Read".into())),
                None,
                Some(WorkingActivity::ToolCall("Bash".into())),
                None,
            ]
        );
    }

    /// A parallel pair finishing newest-first: B is on screen, so its result
    /// restores A, and A's result then clears.
    #[test]
    fn parallel_pair_completing_top_first_restores_the_older_call() {
        let acts = tool_activities_for(&[
            tool_use_line("t1", "Read", r#"{"file_path":"a.rs"}"#),
            tool_use_line("t2", "Bash", r#"{"command":"ls"}"#),
            tool_result_line("t2"),
            tool_result_line("t1"),
        ]);
        assert_eq!(
            acts,
            vec![
                Some(WorkingActivity::ToolCall("Read".into())),
                Some(WorkingActivity::ToolCall("Bash".into())),
                Some(WorkingActivity::ToolCall("Read".into())),
                None,
            ]
        );
    }

    /// The same pair finishing oldest-first. A is not the one being reported,
    /// so its completion says nothing at all — re-announcing B here would
    /// restart the elapsed counter on a call that never stopped running.
    #[test]
    fn parallel_pair_completing_bottom_first_stays_silent_until_the_top_ends() {
        let acts = tool_activities_for(&[
            tool_use_line("t1", "Read", r#"{"file_path":"a.rs"}"#),
            tool_use_line("t2", "Bash", r#"{"command":"ls"}"#),
            tool_result_line("t1"),
            tool_result_line("t2"),
        ]);
        assert_eq!(
            acts,
            vec![
                Some(WorkingActivity::ToolCall("Read".into())),
                Some(WorkingActivity::ToolCall("Bash".into())),
                None,
            ]
        );
    }

    /// The three shapes, each matching what `ClaudeScreenParser` produces for
    /// the same call so the rendered label does not change with the source.
    #[test]
    fn classification_matches_the_screen_parser_shapes() {
        assert_eq!(
            classify_tool_activity("Bash", &serde_json::json!({"command":"ls"})),
            WorkingActivity::ToolCall("Bash".into())
        );
        assert_eq!(
            classify_tool_activity("mcp__unc__get_task", &serde_json::json!({})),
            WorkingActivity::McpToolCall("get_task".into())
        );
        assert_eq!(
            classify_tool_activity(
                "Agent",
                &serde_json::json!({"subagent_type":"Explore","description":"runtime codebase structure"})
            ),
            WorkingActivity::Subagent("runtime codebase structure".into())
        );
        // The tool was named `Task` before it was `Agent`, so the input shape
        // decides, not the name. With no description the type is the label.
        assert_eq!(
            classify_tool_activity("Task", &serde_json::json!({"subagent_type":"Plan"})),
            WorkingActivity::Subagent("Plan".into())
        );
    }

    /// An orphaned call — killed process, crash, a result that never lands —
    /// must not outlive its turn. Left in place it sits under the NEXT turn's
    /// calls and gets re-reported when one of those completes above it,
    /// naming a tool that finished turns ago.
    #[test]
    fn an_orphaned_call_dies_with_its_turn_and_never_returns() {
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":100,"isSidechain":false,"isMeta":false}"#;
        let acts = tool_activities_for(&[
            r#"{"type":"user","message":{"role":"user","content":"first"}}"#.to_string(),
            tool_use_line("orphan", "Read", r#"{"file_path":"a.rs"}"#),
            turn_duration.to_string(),
            r#"{"type":"user","message":{"role":"user","content":"second"}}"#.to_string(),
            tool_use_line("t2", "Bash", r#"{"command":"ls"}"#),
            tool_result_line("t2"),
            turn_duration.to_string(),
        ]);
        assert_eq!(
            acts,
            vec![
                Some(WorkingActivity::ToolCall("Read".into())),
                None,
                Some(WorkingActivity::ToolCall("Bash".into())),
                None,
            ],
            "the orphan is retracted at its own turn's end and never restored"
        );
    }

    /// The tool-only turn shape: `tool_use → tool_result → turn_duration` with
    /// no terminal assistant line. `turn_duration` is the only clear available,
    /// and an orphan from the previous turn must not survive into it.
    #[test]
    fn a_tool_only_turn_clears_an_orphan_on_turn_duration_alone() {
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":100,"isSidechain":false,"isMeta":false}"#;
        let acts = tool_activities_for(&[
            tool_use_line("orphan", "Read", r#"{"file_path":"a.rs"}"#),
            tool_use_line("t2", "Bash", r#"{"command":"ls"}"#),
            turn_duration.to_string(),
        ]);
        assert_eq!(
            acts,
            vec![
                Some(WorkingActivity::ToolCall("Read".into())),
                Some(WorkingActivity::ToolCall("Bash".into())),
                None,
            ]
        );
    }

    /// A prompt consumed mid-turn does not end the turn, so it must not
    /// retract the call the agent is still waiting on.
    #[test]
    fn a_queued_prompt_mid_turn_leaves_a_running_call_alone() {
        let acts = tool_activities_for(&[
            r#"{"type":"user","message":{"role":"user","content":"first"}}"#.to_string(),
            tool_use_line("t1", "Bash", r#"{"command":"sleep 30"}"#),
            r#"{"type":"user","message":{"role":"user","content":"and also this"}}"#.to_string(),
            tool_result_line("t1"),
        ]);
        assert_eq!(
            acts,
            vec![Some(WorkingActivity::ToolCall("Bash".into())), None],
            "the mid-turn prompt is not a turn edge and clears nothing"
        );
    }

    /// A `turn_duration` line completing an in-progress turn produces exactly
    /// one `TurnBoundary::End` — no boundary at all on lines that don't flip
    /// `main_turn_in_progress` (the tool_use/tool_result lines in between).
    #[test]
    fn turn_duration_line_emits_turn_boundary_end() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":100,"isSidechain":false,"isMeta":false}"#;
        fs::write(
            &session_file,
            format!("{prompt}\n{tool_use}\n{tool_result}\n{turn_duration}\n"),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let boundaries: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnBoundary(b) => Some(*b),
                _ => None,
            })
            .collect();
        assert_eq!(
            boundaries,
            vec![TurnBoundary::Start, TurnBoundary::End],
            "exactly one Start (the prompt) and one End (turn_duration), nothing \
             from the tool_use/tool_result lines in between: {entries:?}"
        );
    }

    /// The prompt that opens a turn is handed over with the `Start`, in that
    /// order, and only for the opening prompt: a second prompt absorbed into
    /// the turn already running flips nothing and gets no boundary, so it must
    /// not announce one either.
    #[test]
    fn an_opening_prompt_is_named_just_before_its_start() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"the worker report"}}"#;
        let second = r#"{"type":"user","message":{"role":"user","content":"and one more thing"}}"#;
        fs::write(&session_file, format!("{prompt}\n{second}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let named: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnStartPrompt { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(named, vec!["the worker report"], "{entries:?}");
        let prompt_at = entries
            .iter()
            .position(|e| matches!(e, TailerEntry::TurnStartPrompt { .. }))
            .expect("the opening prompt is announced");
        let start_at = entries
            .iter()
            .position(|e| matches!(e, TailerEntry::TurnBoundary(TurnBoundary::Start)))
            .expect("and the turn opens");
        assert_eq!(prompt_at + 1, start_at, "{entries:?}");
    }

    /// Interrupt tool_result is also a genuine End: the abandoned turn closes
    /// without a `turn_duration` line ever following.
    #[test]
    fn interruption_tool_result_emits_turn_boundary_end() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let interrupted = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"[Request interrupted by user]","is_error":true}]}}"#;
        fs::write(
            &session_file,
            format!("{prompt}\n{tool_use}\n{interrupted}\n"),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let boundaries: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnBoundary(b) => Some(*b),
                _ => None,
            })
            .collect();
        assert_eq!(boundaries, vec![TurnBoundary::Start, TurnBoundary::End]);
    }

    /// Same-poll `[End, Start]`: a turn's `turn_duration` line immediately
    /// followed (in the same batch of new file bytes) by the next prompt
    /// produces both boundaries, interleaved in exact file order — not
    /// collapsed, not reordered, and not deduplicated against each other.
    #[test]
    fn same_poll_end_then_start_in_file_order() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt1 = r#"{"type":"user","message":{"role":"user","content":"first"}}"#;
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":50,"isSidechain":false,"isMeta":false}"#;
        let prompt2 = r#"{"type":"user","message":{"role":"user","content":"second"}}"#;
        fs::write(
            &session_file,
            format!("{prompt1}\n{turn_duration}\n{prompt2}\n"),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let boundaries: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnBoundary(b) => Some(*b),
                _ => None,
            })
            .collect();
        assert_eq!(
            boundaries,
            vec![TurnBoundary::Start, TurnBoundary::End, TurnBoundary::Start],
            "End (first turn) must precede Start (second turn) in file order: {entries:?}"
        );
    }

    /// A turn's own `AgentMessage` must never precede the `TurnBoundary::Start`
    /// that opened it — interleaved in one ordered stream, not a side vector.
    #[test]
    fn agent_message_follows_its_turn_start_in_entry_order() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        let reply = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"On it."}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{prompt}\n{reply}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let start_pos = entries
            .iter()
            .position(|e| matches!(e, TailerEntry::TurnBoundary(TurnBoundary::Start)))
            .expect("expected a Start entry");
        let message_pos = entries
            .iter()
            .position(|e| matches!(e, TailerEntry::AgentMessage { .. }))
            .expect("expected an AgentMessage entry");
        assert!(
            start_pos < message_pos,
            "Start must precede the message it belongs to: {entries:?}"
        );
    }

    /// `reset_turn_state()` (called synchronously by the supervisor's
    /// interrupt paths) must not push a boundary of its own — a queued `End`
    /// drained later would clear work those paths already did correctly.
    #[test]
    fn reset_turn_state_pushes_no_boundary() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        fs::write(&session_file, format!("{prompt}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let _ = tailer.flush();

        tailer.reset_turn_state();
        assert!(!tailer.turn_in_progress());

        // No new entries at all — reset_turn_state() is a pure local flag
        // clear, not a source of TailerEntry output.
        let entries = tailer.flush();
        assert!(
            entries
                .iter()
                .all(|e| !matches!(e, TailerEntry::TurnBoundary(_))),
            "reset_turn_state() must never itself produce a TurnBoundary: {entries:?}"
        );
    }

    fn reset_test_boundaries(entries: &[TailerEntry]) -> Vec<TurnBoundary> {
        entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnBoundary(b) => Some(*b),
                _ => None,
            })
            .collect()
    }

    /// Plain interrupt marker as Claude 2.1.330 writes it after ESC lands
    /// while the model is streaming (no tool call outstanding).
    const PLAIN_INTERRUPT_MARKER: &str = r#"{"type":"user","isSidechain":false,"interruptedMessageId":"msg_1","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;

    /// The UI interrupt resets the turn after its last `tool_result` was
    /// already read; the marker that follows must still close the turn.
    #[test]
    fn interrupt_marker_after_reset_of_open_turn_ends_it_once() {
        use std::io::Write as _;
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        fs::write(
            &session_file,
            format!("{prompt}\n{tool_use}\n{tool_result}\n"),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        assert_eq!(
            reset_test_boundaries(&tailer.flush()),
            vec![TurnBoundary::Start]
        );

        // Two ordered resets (two interrupts) before the marker is read.
        tailer.reset_turn_state();
        tailer.reset_turn_state();
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&session_file)
            .unwrap();
        writeln!(file, "{PLAIN_INTERRUPT_MARKER}").unwrap();
        assert_eq!(
            reset_test_boundaries(&tailer.flush()),
            vec![TurnBoundary::End]
        );
        assert!(!tailer.turn_in_progress());

        // The debt is paid: a second marker closes nothing.
        writeln!(file, "{PLAIN_INTERRUPT_MARKER}").unwrap();
        assert!(reset_test_boundaries(&tailer.flush()).is_empty());
    }

    /// A reset with no open turn owes nothing, and a turn that re-opens after
    /// the reset reports its own edges, not a duplicate `End`.
    #[test]
    fn interrupt_marker_after_idle_reset_or_reopened_turn_adds_no_end() {
        use std::io::Write as _;
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let done = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{done}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        tailer.reset_turn_state();
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&session_file)
            .unwrap();
        writeln!(file, "{PLAIN_INTERRUPT_MARKER}").unwrap();
        assert!(reset_test_boundaries(&tailer.flush()).is_empty());

        // Open turn reset, then a rejected tool result re-opens it: the
        // marker is an ordinary edge, emitted exactly once.
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t2","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        writeln!(file, "{tool_use}").unwrap();
        assert_eq!(
            reset_test_boundaries(&tailer.flush()),
            vec![TurnBoundary::Start]
        );
        tailer.reset_turn_state();
        let rejected = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"The user doesn't want to proceed with this tool use."}]}}"#;
        writeln!(file, "{rejected}\n{PLAIN_INTERRUPT_MARKER}").unwrap();
        assert_eq!(
            reset_test_boundaries(&tailer.flush()),
            vec![TurnBoundary::Start, TurnBoundary::End]
        );
    }

    // ------------------------------------------------------------------
    // Mid-turn absorbed input. The line shapes below are copied from a real
    // session: a message written into a working CLI is recorded as a
    // `queue-operation` enqueue and, when the text is actually taken into the
    // running turn, an `attachment`/`queued_command` parented to the preceding
    // `tool_result`. No `type:"user"` prompt line is ever written for it,
    // which is why no turn edge can carry it.
    // ------------------------------------------------------------------

    /// The absorption shape emits `QueuedInputConsumed` carrying the prompt,
    /// and no boundary: the turn was already in progress and stays that way.
    #[test]
    fn queued_command_attachment_emits_consumed_without_a_boundary() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let prompt = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        let enqueue = r#"{"type":"queue-operation","operation":"enqueue","content":"Revert that"}"#;
        let absorbed = r#"{"type":"attachment","isSidechain":false,"attachment":{"type":"queued_command","prompt":"Revert that","commandMode":"prompt","origin":{"kind":"human"}}}"#;
        fs::write(
            &session_file,
            format!("{prompt}\n{tool_use}\n{tool_result}\n{enqueue}\n{absorbed}\n"),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let consumed: Vec<&str> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::QueuedInputConsumed { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(
            consumed,
            vec!["Revert that"],
            "exactly one consumption, from the attachment — the enqueue line \
             only says the text was typed: {entries:?}"
        );
        let boundaries: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnBoundary(b) => Some(*b),
                _ => None,
            })
            .collect();
        assert_eq!(
            boundaries,
            vec![TurnBoundary::Start],
            "only the opening prompt's Start — the absorbed text produces no \
             edge of its own: {entries:?}"
        );
        assert!(
            tailer.turn_in_progress(),
            "absorbing queued input must not disturb the running turn's flag"
        );
    }

    /// A harness `<task-notification>` uses the identical attachment shape, so
    /// the tailer emits it too. Filtering it out here would need the tailer to
    /// know what the supervisor wrote; the supervisor's text match is the
    /// fence, and it is the only side that can be right about this.
    #[test]
    fn task_notification_attachment_is_emitted_like_any_queued_command() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let notification = r#"{"type":"attachment","isSidechain":false,"attachment":{"type":"queued_command","prompt":"<task-notification>\nagent done\n</task-notification>","commandMode":"task-notification"}}"#;
        fs::write(&session_file, format!("{notification}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        assert!(
            entries.iter().any(|e| matches!(
                e,
                TailerEntry::QueuedInputConsumed { text } if text.contains("<task-notification>")
            )),
            "the harness shape is emitted; the supervisor drops it on text: {entries:?}"
        );
    }

    // ------------------------------------------------------------------
    // Paste storage. The runtime writes every multiline or long input as one
    // bracketed paste, and Claude Code stores that prompt wrapped in
    // `<pasted_content id="…">` tags. The supervisor's delivery fence compares
    // recorded text against the exact bytes it wrote, so the wrapper has to be
    // gone by the time an entry leaves this module.
    // ------------------------------------------------------------------

    /// What `followup.ts` builds for a user chat message: always multiline, so
    /// always pasted.
    fn unc_envelope(body: &str) -> String {
        format!("Message from user_joe via unc UI at 2026-09-21T09:36:03Z:\n{body}")
    }

    fn pasted(id: &str, text: &str) -> String {
        format!("<pasted_content id=\"{id}\">\n{text}\n</pasted_content id=\"{id}\">")
    }

    fn absorbed_line(prompt: &str) -> String {
        serde_json::json!({
            "type": "attachment",
            "isSidechain": false,
            "attachment": {
                "type": "queued_command",
                "prompt": prompt,
                "commandMode": "prompt",
                "origin": {"kind": "human"},
            },
        })
        .to_string()
    }

    fn user_prompt_line(prompt: &str) -> String {
        serde_json::json!({
            "type": "user",
            "isSidechain": false,
            "message": {"role": "user", "content": prompt},
        })
        .to_string()
    }

    fn consumed_texts(entries: &[TailerEntry]) -> Vec<&str> {
        entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::QueuedInputConsumed { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    /// Drive one wrapped prompt through the parser and report what came out.
    fn consumed_from(prompt: &str) -> String {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        fs::write(&session_file, format!("{}\n", absorbed_line(prompt))).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();
        consumed_texts(&entries)
            .first()
            .unwrap_or_else(|| panic!("no consumption emitted for {prompt:?}"))
            .to_string()
    }

    /// The regression that had three answered user messages reported as
    /// delivery failures: a mid-turn absorption must report the envelope the
    /// runtime wrote, not the CLI's stored paste wrapper around it.
    #[test]
    fn an_absorbed_pasted_delivery_reports_what_the_runtime_wrote() {
        let envelope = unc_envelope("validate parser against sample docs as well");
        assert_eq!(
            consumed_from(&pasted("74f6", &envelope)),
            envelope,
            "the supervisor matches this byte for byte against its own write"
        );
    }

    /// The same wrapper rides the `type:"user"` prompt line that opens a turn,
    /// where it decides whether a quarantined entry can be claimed.
    #[test]
    fn a_pasted_opening_prompt_reports_the_unwrapped_text() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let envelope = unc_envelope("by docs I meant https://example.invalid/guide");
        fs::write(
            &session_file,
            format!("{}\n", user_prompt_line(&pasted("74f6", &envelope))),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let prompts: Vec<&str> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnStartPrompt { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(prompts, vec![envelope.as_str()], "{entries:?}");
        assert!(
            entries
                .iter()
                .any(|e| matches!(e, TailerEntry::TurnBoundary(TurnBoundary::Start))),
            "unwrapping must not cost the turn edge: {entries:?}"
        );
    }

    /// Claude Code can dequeue two queued prompts in the same
    /// millisecond and write them as consecutive `type:"user"` lines answered in
    /// one turn. The first opens the turn. The second has no edge of its own,
    /// so it is reported as consumed into that turn, unwrapped like any other
    /// recorded prompt.
    #[test]
    fn a_batched_second_prompt_line_is_reported_as_consumed() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let notice = "task left review";
        let chat = unc_envelope("update related memories");
        fs::write(
            &session_file,
            format!(
                "{}\n{}\n",
                user_prompt_line(notice),
                user_prompt_line(&pasted("5a12", &chat)),
            ),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let shape: Vec<String> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnStartPrompt { text } => Some(format!("prompt: {text}")),
                TailerEntry::TurnBoundary(b) => Some(format!("boundary: {b:?}")),
                TailerEntry::QueuedInputConsumed { text } => Some(format!("consumed: {text}")),
                _ => None,
            })
            .collect();
        assert_eq!(
            shape,
            vec![
                format!("prompt: {notice}"),
                "boundary: Start".to_string(),
                format!("consumed: {chat}"),
            ],
            "one turn edge for the batch, and the second prompt still reported: {entries:?}"
        );
    }

    /// A recorded session in order: an assignment opens a turn, two user
    /// messages are absorbed into it, the turn ends, and a third message opens
    /// the next one. The `turn_duration` line is load-bearing — without a turn
    /// end the later prompt produces no edge and therefore no start prompt.
    #[test]
    fn the_incident_line_sequence_reports_every_message_intact() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");

        let assignment = "Use `get_task` MCP to get your assignment.";
        let absorbed_one = unc_envelope("validate parser against sample docs as well");
        let absorbed_two = unc_envelope("by docs I meant https://example.invalid/guide");
        let reopened = unc_envelope("same text, sent again");

        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}"#;
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":7178,"messageCount":10,"isSidechain":false,"isMeta":false}"#;

        fs::write(
            &session_file,
            format!(
                "{}\n{tool_use}\n{tool_result}\n{}\n{}\n{turn_duration}\n{}\n",
                user_prompt_line(assignment),
                absorbed_line(&pasted("74f6", &absorbed_one)),
                absorbed_line(&pasted("74f6", &absorbed_two)),
                user_prompt_line(&pasted("74f6", &reopened)),
            ),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let observed: Vec<String> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnStartPrompt { text } => Some(format!("prompt: {text}")),
                TailerEntry::QueuedInputConsumed { text } => Some(format!("consumed: {text}")),
                TailerEntry::TurnBoundary(b) => Some(format!("boundary: {b:?}")),
                _ => None,
            })
            .collect();
        assert_eq!(
            observed,
            vec![
                format!("prompt: {assignment}"),
                "boundary: Start".to_string(),
                format!("consumed: {absorbed_one}"),
                format!("consumed: {absorbed_two}"),
                "boundary: End".to_string(),
                format!("prompt: {reopened}"),
                "boundary: Start".to_string(),
            ],
            "each message must come back exactly as the runtime wrote it, in order: {entries:?}"
        );
    }

    /// Recognition is whole-string. Padding is not a wrapper this runtime
    /// produced, and normalizing it would hand `body` to the supervisor's
    /// fence, where it could claim an unrelated entry that happens to hold
    /// that text. A miss costs a duplicate; a false claim deletes an outbox
    /// row for good.
    #[test]
    fn whitespace_around_a_paste_wrapper_is_not_unwrapped() {
        let padded = format!(" \n{}\n ", pasted("74f6", "body"));
        assert_eq!(consumed_from(&padded), padded);
    }

    /// Claude Code 2.1.285 stores a paste as `\n\n<wrapper>\n`.
    fn enveloped(id: &str, text: &str) -> String {
        format!("\n\n{}\n", pasted(id, text))
    }

    #[test]
    fn an_absorbed_enveloped_paste_reports_what_the_runtime_wrote() {
        let envelope = unc_envelope("validate parser against sample docs as well");
        assert_eq!(consumed_from(&enveloped("5a12", &envelope)), envelope);
    }

    #[test]
    fn an_enveloped_opening_prompt_reports_the_unwrapped_text() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        let session_file = session_dir.join("session.jsonl");
        let envelope = unc_envelope("by docs I meant https://example.invalid/guide");
        fs::write(
            &session_file,
            format!("{}\n", user_prompt_line(&enveloped("5a12", &envelope))),
        )
        .unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let prompts: Vec<&str> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TurnStartPrompt { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(prompts, vec![envelope.as_str()], "{entries:?}");
    }

    /// The envelope alone proves nothing: text inside it must still be one
    /// whole wrapper, and a near miss on the envelope stays untouched.
    #[test]
    fn an_envelope_without_a_wrapper_is_not_unwrapped() {
        let plain = "\n\nnot a paste\n";
        assert_eq!(consumed_from(plain), plain);
        let extra_newline = format!("\n\n{}\n\n", pasted("5a12", "body"));
        assert_eq!(consumed_from(&extra_newline), extra_newline);
        let one_leading = format!("\n{}\n", pasted("5a12", "body"));
        assert_eq!(consumed_from(&one_leading), one_leading);
    }

    /// A message quoting one of these blocks — this bug's own report, for
    /// instance — is not a paste wrapper.
    #[test]
    fn a_paste_wrapper_inside_a_larger_body_is_not_unwrapped() {
        let quoting = format!(
            "Claude Code recorded that prompt as:\n\n{}\n\nso the comparison cannot match.",
            pasted("74f6", "the inner text")
        );
        assert_eq!(consumed_from(&quoting), quoting);
    }

    /// The id proves nothing on its own — one observed session used `74f6`
    /// for all seven pastes — but a block's own tags do have to agree.
    #[test]
    fn mismatched_paste_ids_are_not_unwrapped() {
        let crossed = "<pasted_content id=\"74f6\">\nbody\n</pasted_content id=\"a1b2\">";
        assert_eq!(consumed_from(crossed), crossed);
    }

    /// Exactly one level, so a payload that is itself a wrapper round-trips.
    #[test]
    fn a_wrapped_wrapper_unwraps_exactly_one_level() {
        let inner = pasted("a1b2", "the innermost text");
        assert_eq!(consumed_from(&pasted("74f6", &inner)), inner);
    }

    /// A sidechain attachment belongs to a subagent and never to the main
    /// session's input queue.
    #[test]
    fn sidechain_queued_command_is_ignored() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let sidechain = r#"{"type":"attachment","isSidechain":true,"attachment":{"type":"queued_command","prompt":"subagent text","commandMode":"prompt"}}"#;
        let other = r#"{"type":"attachment","isSidechain":false,"attachment":{"type":"total_tokens_reminder","text":"<total_tokens>1</total_tokens>"}}"#;
        fs::write(&session_file, format!("{sidechain}\n{other}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        assert!(
            !entries
                .iter()
                .any(|e| matches!(e, TailerEntry::QueuedInputConsumed { .. })),
            "neither a sidechain queued_command nor an unrelated attachment \
             type is a main-session consumption: {entries:?}"
        );
    }

    #[test]
    fn turn_in_progress_pause_turn_is_not_terminal() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");
        let pause = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"thinking..."}],"stop_reason":"pause_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{pause}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "pause_turn is a server-side long-turn pause — more output is coming"
        );
    }

    #[test]
    fn turn_in_progress_ignores_sidechain_user_lines() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        let end_turn = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{end_turn}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(!tailer.turn_in_progress());

        // A subagent (sidechain) user line must not flip the main-session turn state.
        let sidechain_user = r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"s1","content":"sub"}]}}"#;
        append(&session_file, &format!("{sidechain_user}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "sidechain (subagent) lines must not affect the main-session turn state"
        );
    }

    #[test]
    fn turn_in_progress_not_stranded_by_meta_or_interrupt_user_line() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        // Model emits a tool call (turn in progress)...
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{tool_use}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(tailer.turn_in_progress());

        // ...then a synthetic interrupt user line (no tool_result block). It must
        // NOT keep the turn in progress on its own — but the prior tool_use is
        // still pending, so the flag is cleared via reset_turn_state on interrupt.
        let interrupt = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;
        append(&session_file, &format!("{interrupt}\n"));
        tailer.flush();
        // The user line alone is not a tool_result, so it did not RE-set the flag;
        // but it also must not be what holds it. Simulate the interrupt reset:
        tailer.reset_turn_state();
        assert!(
            !tailer.turn_in_progress(),
            "an abandoned turn must not strand turn_in_progress=true after interrupt"
        );

        // A synthetic `isMeta` user line (system reminder / command chrome) must
        // NOT arm the flag — it is not a submitted prompt the model answers, so
        // arming on it could strand `turn_in_progress` true. (A genuine submitted
        // prompt DOES arm it — see `turn_in_progress_armed_by_user_prompt`.)
        let meta_line = r#"{"type":"user","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"<system-reminder>noted</system-reminder>"}]}}"#;
        append(&session_file, &format!("{meta_line}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "a synthetic isMeta user line must not set turn_in_progress"
        );
    }

    /// A submitted main-session user prompt BEGINS a turn and must arm
    /// `turn_in_progress`, closing the gap between prompt submission and the
    /// first assistant JSONL line. Regression for the nudge storm:
    /// on a large context the time-to-first-token was ~81s of extended thinking
    /// with no detectable spinner, so — because nothing had armed the flag yet —
    /// the supervisor emitted a spurious mid-turn `Idle` every ~4s and the
    /// control plane fired `incomplete_todos_nudge` at a busy agent 12 times.
    #[test]
    fn turn_in_progress_armed_by_user_prompt() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        // Fresh session opens on a completed turn boundary → idle-eligible.
        let end_turn = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Ready."}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{end_turn}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(!tailer.turn_in_progress());

        // A submitted prompt (string content) arms the flag: the model now owes
        // output even before it writes its first assistant line.
        let prompt = r#"{"type":"user","message":{"role":"user","content":"Explore the codebase and report back."}}"#;
        append(&session_file, &format!("{prompt}\n"));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "a submitted user prompt begins a turn and must arm turn_in_progress"
        );

        // Array-form prompt (text block, no tool_result) arms it too.
        let end_turn2 = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        append(&session_file, &format!("{end_turn2}\n"));
        tailer.flush();
        assert!(!tailer.turn_in_progress(), "terminal stop_reason clears it");
        let prompt_arr = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Another question."}]}}"#;
        append(&session_file, &format!("{prompt_arr}\n"));
        tailer.flush();
        assert!(
            tailer.turn_in_progress(),
            "an array-form text prompt must arm turn_in_progress"
        );

        // The turn completes with a turn_duration line (no trailing assistant
        // message) → flag cleared, not stranded.
        let turn_duration = r#"{"type":"system","subtype":"turn_duration","durationMs":81000,"isSidechain":false,"isMeta":false}"#;
        append(&session_file, &format!("{turn_duration}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "a terminal marker must clear the prompt-armed flag"
        );

        // A sidechain (subagent) user prompt must NOT arm the main-session turn.
        let sidechain_prompt = r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":"subagent prompt"}}"#;
        append(&session_file, &format!("{sidechain_prompt}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "a sidechain user prompt must not arm the main-session turn"
        );

        // The interruption sentinel as a plain text user line must NOT arm it.
        let interrupt_text = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;
        append(&session_file, &format!("{interrupt_text}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "the interruption sentinel is a turn end, not a prompt — must not arm"
        );
    }

    #[test]
    fn interrupt_tool_result_clears_turn_in_progress() {
        // Regression: interrupting an agent mid-tool-call left its status stuck on
        // "Working". When the user presses ESC during a tool call, Claude Code
        // records the cancellation as a `user` tool_result whose content is the
        // "[Request interrupted by user for tool use]" sentinel. That tool_result
        // used to re-arm `main_turn_in_progress = true` (it matches
        // is_main_user_tool_result_line), and since the abandoned turn never gets a
        // terminal assistant stop_reason / turn_duration line, the flag stayed
        // stuck and `Idle` was suppressed forever.
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");

        // Model emits a tool call (turn in progress)...
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Read","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{tool_use}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        tailer.flush();
        assert!(tailer.turn_in_progress(), "tool_use turn is in progress");

        // ...then the user interrupts mid-tool-call: Claude writes the cancellation
        // as a tool_result carrying the interruption sentinel. This must CLEAR the
        // turn — note we do NOT call reset_turn_state(): the fix must hold on its
        // own, because in production this line arrives after the supervisor's
        // reset and would otherwise re-arm the flag.
        let interrupt_tool_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"[Request interrupted by user for tool use]"}]}}"#;
        append(&session_file, &format!("{interrupt_tool_result}\n"));
        tailer.flush();
        assert!(
            !tailer.turn_in_progress(),
            "an interrupt tool_result must end the turn, not keep it in progress"
        );

        // Also accept the array-of-text-blocks content shape.
        fs::write(&session_file, format!("{tool_use}\n")).unwrap();
        let mut tailer2 = make_tailer(dir.path().to_path_buf(), Some(session_file.clone()));
        tailer2.flush();
        assert!(tailer2.turn_in_progress());
        let interrupt_array = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"[Request interrupted by user]"}]}]}}"#;
        append(&session_file, &format!("{interrupt_array}\n"));
        tailer2.flush();
        assert!(
            !tailer2.turn_in_progress(),
            "interrupt tool_result with array content must also end the turn"
        );

        // A NORMAL tool_result (real tool output) must still keep the turn in
        // progress — the model owes a response.
        fs::write(&session_file, format!("{tool_use}\n")).unwrap();
        let mut tailer3 = make_tailer(dir.path().to_path_buf(), Some(session_file.clone()));
        tailer3.flush();
        let real_result = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"file contents here"}]}}"#;
        append(&session_file, &format!("{real_result}\n"));
        tailer3.flush();
        assert!(
            tailer3.turn_in_progress(),
            "a real tool_result must keep the turn in progress"
        );

        // A real tool_result that merely EMBEDS the sentinel phrase mid-output
        // (e.g. a grep/Read over source code that contains it) must NOT be
        // mistaken for an interruption — the match is anchored to the start.
        fs::write(&session_file, format!("{tool_use}\n")).unwrap();
        let mut tailer4 = make_tailer(dir.path().to_path_buf(), Some(session_file.clone()));
        tailer4.flush();
        let embedded = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"line 42: // \"[Request interrupted by user]\" sentinel\nline 43: more code"}]}}"#;
        append(&session_file, &format!("{embedded}\n"));
        tailer4.flush();
        assert!(
            tailer4.turn_in_progress(),
            "a tool_result that merely embeds the sentinel mid-output must keep \
             the turn in progress"
        );
    }

    #[test]
    fn reset_turn_state_clears_in_progress() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();
        let session_file = session_dir.join("session.jsonl");
        let tool_use = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{tool_use}\n")).unwrap();
        let mut tailer = make_tailer(session_dir, Some(session_file));
        tailer.flush();
        assert!(tailer.turn_in_progress());
        tailer.reset_turn_state();
        assert!(!tailer.turn_in_progress());
    }

    #[test]
    fn two_turns_combined_usage() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        let text_line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done!"}],"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_line = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"usage":{"input_tokens":200,"output_tokens":5,"cache_read_input_tokens":300,"cache_creation_input_tokens":0}}}"#;
        fs::write(&session_file, format!("{text_line}\n{tool_line}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        // One AgentMessage (only from the text turn).
        let messages: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::AgentMessage { text } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0], "Done!");

        // One TokenUsageUpdate with combined usage from both turns.
        let updates: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(updates.len(), 1, "expected one TokenUsageUpdate");
        assert_eq!(updates[0].input_tokens, 300); // 100 + 200
        assert_eq!(updates[0].output_tokens, 55); // 50 + 5
        assert_eq!(updates[0].cache_read_input_tokens, 300);
        assert_eq!(updates[0].cache_creation_input_tokens, 0);
    }

    #[test]
    fn duplicate_content_blocks_not_double_counted() {
        // Claude Code writes one JSONL line per content block within the same API
        // response. All lines share the same message.id and usage. The adapter
        // must only accumulate usage once per unique message.id.
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");

        // Same message.id, same usage — simulates text + tool_use blocks from one response
        let line_a = r#"{"type":"assistant","message":{"id":"msg_001","role":"assistant","content":[{"type":"text","text":"Let me check."}],"usage":{"input_tokens":10,"output_tokens":50,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200}}}"#;
        let line_b = r#"{"type":"assistant","message":{"id":"msg_001","role":"assistant","content":[{"type":"tool_use","name":"Read","id":"t1","input":{}}],"usage":{"input_tokens":10,"output_tokens":50,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200}}}"#;
        // Different message.id — a second API call
        let line_c = r#"{"type":"assistant","message":{"id":"msg_002","role":"assistant","content":[{"type":"text","text":"Done."}],"usage":{"input_tokens":12,"output_tokens":30,"cache_read_input_tokens":1200,"cache_creation_input_tokens":100}}}"#;

        fs::write(&session_file, format!("{line_a}\n{line_b}\n{line_c}\n")).unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let updates: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(updates.len(), 1, "expected one TokenUsageUpdate");
        // msg_001 counted once (10+12=22), not twice (10+10+12=32)
        assert_eq!(updates[0].input_tokens, 22);
        assert_eq!(updates[0].output_tokens, 80); // 50 + 30
        assert_eq!(updates[0].cache_read_input_tokens, 2200); // 1000 + 1200
        assert_eq!(updates[0].cache_creation_input_tokens, 300); // 200 + 100
    }

    #[test]
    fn subagent_usage_folds_into_cumulative() {
        // Main session has only a user line (no assistant turns → no main usage).
        // Subagent completes with end_turn.
        // flush() should emit one TokenUsageUpdate that includes subagent usage.
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-sub";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        let sub_jsonl = sub_dir.join("agent-xyz.jsonl");
        let turn = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"done"}],"stop_reason":"end_turn","usage":{"input_tokens":111,"output_tokens":22,"cache_read_input_tokens":333,"cache_creation_input_tokens":44}}}"#;
        fs::write(&sub_jsonl, format!("{turn}\n")).unwrap();
        fs::write(
            sub_dir.join("agent-xyz.meta.json"),
            r#"{"agentType":"Test","description":"Test subagent"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let entries = tailer.flush();

        // One SubagentRun emitted.
        let runs: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::SubagentRun { subagent_id, .. } => Some(subagent_id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(runs.len(), 1, "expected one SubagentRun");
        assert_eq!(runs[0], "xyz");

        // The last TokenUsageUpdate has the subagent usage folded in.
        let updates: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .collect();
        assert!(
            !updates.is_empty(),
            "expected at least one TokenUsageUpdate"
        );
        let last = updates.last().unwrap();
        assert_eq!(last.input_tokens, 111);
        assert_eq!(last.output_tokens, 22);
        assert_eq!(last.cache_read_input_tokens, 333);
        assert_eq!(last.cache_creation_input_tokens, 44);
    }

    const SUBAGENT_PROMPT: &str =
        r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":"look it up"}}"#;

    fn subagent_turn(text: &str, stop_reason: &str, input_tokens: u64) -> String {
        format!(
            r#"{{"type":"assistant","isSidechain":true,"message":{{"role":"assistant","content":[{{"type":"text","text":"{text}"}}],"stop_reason":"{stop_reason}","usage":{{"input_tokens":{input_tokens},"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
        )
    }

    fn subagent_runs(
        entries: &[TailerEntry],
    ) -> Vec<(String, Option<String>, Option<String>, u64)> {
        entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    prompt,
                    response,
                    token_usage,
                    ..
                } => Some((
                    subagent_id.clone(),
                    prompt.clone(),
                    response.clone(),
                    token_usage.input_tokens,
                )),
                _ => None,
            })
            .collect()
    }

    fn last_cumulative_input(entries: &[TailerEntry]) -> Option<u64> {
        entries.iter().rev().find_map(|e| match e {
            TailerEntry::TokenUsageUpdate {
                cumulative_usage, ..
            } => Some(cumulative_usage.input_tokens),
            _ => None,
        })
    }

    /// A resumed session whose subagent logs predate the resume: one finished,
    /// one cut off mid-run by the restart. Returns the session file and the
    /// unfinished subagent's log.
    fn resumed_session_with_subagent_history(dir: &Path) -> (PathBuf, PathBuf) {
        let session = "resumed-session";
        let session_file = dir.join(format!("{session}.jsonl"));
        fs::write(
            &session_file,
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();
        let sub_dir = dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        fs::write(
            sub_dir.join("agent-done.jsonl"),
            format!(
                "{SUBAGENT_PROMPT}\n{}\n",
                subagent_turn("old answer", "end_turn", 500)
            ),
        )
        .unwrap();
        let unfinished = sub_dir.join("agent-open.jsonl");
        fs::write(
            &unfinished,
            format!(
                "{SUBAGENT_PROMPT}\n{}\n",
                subagent_turn("old progress", "tool_use", 700)
            ),
        )
        .unwrap();
        (session_file, unfinished)
    }

    /// Subagent history written before a resume was reported by the previous
    /// incarnation. Reading those logs from the start again would publish
    /// every finished run a second time and count its usage again.
    #[test]
    fn a_resume_does_not_replay_subagent_history() {
        let dir = tempdir().unwrap();
        let (session_file, _) = resumed_session_with_subagent_history(dir.path());
        let mut tailer = ClaudeJsonlTailer::resume_from_test_file(&session_file);

        let entries = tailer.flush();
        assert!(subagent_runs(&entries).is_empty(), "{entries:#?}");
        assert_eq!(last_cumulative_input(&entries).unwrap_or(0), 0);
        assert!(
            tailer.force_finalize_subagents(true).is_empty(),
            "a run cut off before the resume is not this incarnation's to finalize"
        );
    }

    /// Claude can resume a subagent after the parent restarts; it keeps its
    /// agent id and appends to the same log. Only the appended run is new.
    #[test]
    fn a_subagent_resumed_after_the_parent_reports_only_its_new_run() {
        let dir = tempdir().unwrap();
        let (session_file, unfinished) = resumed_session_with_subagent_history(dir.path());
        let mut tailer = ClaudeJsonlTailer::resume_from_test_file(&session_file);
        assert!(subagent_runs(&tailer.flush()).is_empty());

        append(
            &unfinished,
            &format!(
                "{}\n{}\n",
                r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":"keep going"}}"#,
                subagent_turn("new answer", "end_turn", 40)
            ),
        );
        let entries = tailer.flush();
        assert_eq!(
            subagent_runs(&entries),
            vec![(
                "open".to_string(),
                Some("keep going".to_string()),
                Some("new answer".to_string()),
                40
            )]
        );
        assert_eq!(last_cumulative_input(&entries), Some(40));
        assert!(subagent_runs(&tailer.flush()).is_empty());
        assert!(tailer.force_finalize_subagents(true).is_empty());
    }

    /// The boundary covers only files that existed at resume; a subagent
    /// started afterwards, and the main log, are read as before.
    #[test]
    fn a_resume_still_reports_new_subagents_and_main_log_activity() {
        let dir = tempdir().unwrap();
        let (session_file, unfinished) = resumed_session_with_subagent_history(dir.path());
        let mut tailer = ClaudeJsonlTailer::resume_from_test_file(&session_file);
        assert!(subagent_runs(&tailer.flush()).is_empty());

        fs::write(
            unfinished.with_file_name("agent-fresh.jsonl"),
            format!(
                "{SUBAGENT_PROMPT}\n{}\n",
                subagent_turn("fresh answer", "end_turn", 9)
            ),
        )
        .unwrap();
        append(
            &session_file,
            &format!(
                "{}\n",
                r#"{"type":"assistant","message":{"id":"m1","model":"claude-opus-4-20250514","role":"assistant","content":[{"type":"text","text":"main reply"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#
            ),
        );
        let entries = tailer.flush();
        assert_eq!(
            subagent_runs(&entries),
            vec![(
                "fresh".to_string(),
                Some("look it up".to_string()),
                Some("fresh answer".to_string()),
                9
            )]
        );
        assert!(
            entries.iter().any(|e| matches!(
                e,
                TailerEntry::AgentMessage { text } if text == "main reply"
            )),
            "{entries:#?}"
        );
        assert_eq!(last_cumulative_input(&entries), Some(12));
    }

    #[test]
    fn session_id_returns_jsonl_stem() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().join(".claude").join("projects").join("test");
        fs::create_dir_all(&session_dir).unwrap();
        fs::write(
            session_dir.join("25da3d7b-356e-4b2e-9599-415c772ad093.jsonl"),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}"#,
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, None);
        // session_id() should auto-discover the JSONL file
        assert_eq!(
            tailer.session_id(),
            Some("25da3d7b-356e-4b2e-9599-415c772ad093".to_string()),
        );
    }

    #[test]
    fn session_id_none_before_discovery() {
        let mut tailer = make_tailer(PathBuf::from("/nonexistent"), None);
        assert_eq!(tailer.session_id(), None);
    }

    #[test]
    fn session_id_ignores_stale_files() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&session_dir).unwrap();
        fs::write(
            session_dir.join("old-session.jsonl"),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}"#,
        )
        .unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        // created_at is in the future relative to the file — should be ignored
        let mut tailer = ClaudeJsonlTailer {
            resumed: false,
            project_dir: session_dir.clone(),
            session_file: None,
            file_offset: 0,
            partial_line: Vec::new(),
            created_at: std::time::SystemTime::now() + std::time::Duration::from_secs(10),
            notify_rx: rx,
            notify_tx: tx,
            _debouncer: None,
            _subagents_debouncer: None,
            subagents_dir: None,
            subagent_state: HashMap::new(),
            wait: ClaudeWaitTracker::default(),
            pending_tool_calls: Vec::new(),
            wait_decisions: Vec::new(),
            cumulative_usage: TokenUsage::default(),
            context_tokens_used: 0,
            context_tokens_max: 200_000,
            compactions: 0,
            restored_compactions: None,
            usage_dirty: false,
            usage_force_emit: false,
            last_usage_emit: None,
            last_message_id: None,
            main_turn_in_progress: false,
            reset_abandoned_turn: false,
            interrupted_since_prompt: false,
            reset_boundary: None,
            last_poll_read: None,
        };
        assert_eq!(tailer.session_id(), None);
    }

    #[test]
    fn newest_jsonl_since_finds_latest() {
        let dir = tempdir().unwrap();
        let since = std::time::SystemTime::UNIX_EPOCH;
        fs::write(dir.path().join("old.jsonl"), "{}").unwrap();
        fs::write(dir.path().join("new.jsonl"), "{}").unwrap();
        for (name, seconds) in [("old.jsonl", 1), ("new.jsonl", 2)] {
            fs::File::options()
                .write(true)
                .open(dir.path().join(name))
                .unwrap()
                .set_modified(since + std::time::Duration::from_secs(seconds))
                .unwrap();
        }
        fs::write(dir.path().join("not-jsonl.txt"), "{}").unwrap();

        let result = newest_jsonl_since(dir.path(), since).unwrap();
        assert_eq!(result.file_name().unwrap(), "new.jsonl");
    }

    #[test]
    fn subagent_run_emits_once_subagent_run_no_usage_field_and_token_usage_update_has_usage() {
        // Layout:
        //   {project_dir}/{session}.jsonl                          (main, one user line is enough)
        //   {project_dir}/{session}/subagents/agent-abc.jsonl      (two assistant turns)
        //   {project_dir}/{session}/subagents/agent-abc.meta.json  ({agentType, description})
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-xyz";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        let sub_jsonl = sub_dir.join("agent-abc.jsonl");
        let turn1 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"step 1"}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":100}}}"#;
        let turn2 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"done"}],"stop_reason":"end_turn","usage":{"input_tokens":20,"output_tokens":7,"cache_read_input_tokens":200,"cache_creation_input_tokens":0}}}"#;
        fs::write(&sub_jsonl, format!("{turn1}\n{turn2}\n")).unwrap();
        fs::write(
            sub_dir.join("agent-abc.meta.json"),
            r#"{"agentType":"Explore","description":"Audit spec folder"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));

        let entries = tailer.flush();

        // Exactly one SubagentRun (no usage field anymore).
        let runs: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    agent_type,
                    description,
                    ..
                } => Some((subagent_id.clone(), agent_type.clone(), description.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(runs.len(), 1, "expected exactly one SubagentRun");
        let (subagent_id, agent_type, description) = &runs[0];
        assert_eq!(subagent_id, "abc");
        assert_eq!(agent_type, "Explore");
        assert_eq!(description, "Audit spec folder");

        // Usage now lives in the final TokenUsageUpdate.
        let updates: Vec<_> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .collect();
        assert!(
            !updates.is_empty(),
            "expected at least one TokenUsageUpdate"
        );
        let usage = updates.last().unwrap();
        assert_eq!(usage.input_tokens, 30);
        assert_eq!(usage.output_tokens, 12);
        assert_eq!(usage.cache_read_input_tokens, 200);
        assert_eq!(usage.cache_creation_input_tokens, 100);

        // Second flush: no duplicate emission.
        let entries2 = tailer.flush();
        assert!(entries2
            .iter()
            .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })));
    }

    /// Contract: a subagent whose last on-disk turn is still in-progress
    /// (`stop_reason: null`) must NOT be finalized on the non-terminal
    /// screen-transition path — a null-stop line is either a final turn still
    /// being flushed or an intermediate content-block line, and finalizing early
    /// would capture stale narration. It IS finalized at true shutdown
    /// (`terminal = true`), which emits one `SubagentRun` with the metadata and
    /// folds accumulated usage into the cumulative token counter.
    #[test]
    fn force_finalize_subagents_defers_null_stop_until_terminal() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-stuck";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        let sub_jsonl = sub_dir.join("agent-stuck.jsonl");
        // 12 tool_use turns then a final text-only turn with stop_reason=null —
        // mirrors the production-observed JSONL on s1.
        let tool_use = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"thinking"}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let final_null = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"final review"}],"stop_reason":null,"usage":{"input_tokens":50,"output_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let mut body = String::new();
        for _ in 0..12 {
            body.push_str(tool_use);
            body.push('\n');
        }
        body.push_str(final_null);
        body.push('\n');
        fs::write(&sub_jsonl, body).unwrap();
        fs::write(
            sub_dir.join("agent-stuck.meta.json"),
            r#"{"agentType":"general-purpose","description":"Code review of mobile drawer changes"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));

        // Normal flush: must NOT emit SubagentRun (no end_turn ever seen).
        let entries = tailer.flush();
        assert!(
            entries
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "regular flush must not emit SubagentRun without end_turn"
        );

        // Non-terminal force-finalize: last turn is null-stop (in progress) →
        // must DEFER, emitting no SubagentRun.
        let deferred = tailer.force_finalize_subagents(false);
        assert!(
            deferred
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "non-terminal finalize must defer a null-stop subagent"
        );

        // Terminal force-finalize (shutdown): must emit exactly one SubagentRun
        // with the metadata — no further turn is coming.
        let forced = tailer.force_finalize_subagents(true);
        let runs: Vec<_> = forced
            .iter()
            .filter_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    agent_type,
                    description,
                    ..
                } => Some((subagent_id.clone(), agent_type.clone(), description.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(runs.len(), 1, "expected exactly one forced SubagentRun");
        let (sid, atype, desc) = &runs[0];
        assert_eq!(sid, "stuck");
        assert_eq!(atype, "general-purpose");
        assert_eq!(desc, "Code review of mobile drawer changes");

        // Idempotence: a second terminal force-finalize must not re-emit.
        let forced2 = tailer.force_finalize_subagents(true);
        assert!(
            forced2
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "force_finalize must be idempotent"
        );

        // The folded usage from all 13 turns must reach cumulative_usage.
        // Drive a flush so TokenUsageUpdate is emitted.
        let after = tailer.flush();
        let usage = after
            .iter()
            .rev()
            .find_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    cumulative_usage, ..
                } => Some(cumulative_usage.clone()),
                _ => None,
            })
            .expect("TokenUsageUpdate after force-finalize");
        assert_eq!(usage.input_tokens, 12 + 50);
        assert_eq!(usage.output_tokens, 12 + 100);
    }

    /// Race regression: the parent screen leaves `Working(Subagent)` and
    /// `force_finalize_subagents` fires *before* the subagent's final
    /// `stop_reason:"end_turn"` line is flushed to disk. At that moment the last
    /// on-disk turn is a `tool_use` whose text is mid-run narration. Finalizing
    /// then must NOT emit a stale `SubagentRun`; once the real `end_turn` line
    /// lands, the normal poll path must emit the correct final response.
    #[test]
    fn force_finalize_defers_subagent_still_in_tool_use() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-race";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        let sub_jsonl = sub_dir.join("agent-race.jsonl");
        fs::write(
            sub_dir.join("agent-race.meta.json"),
            r#"{"agentType":"general-purpose","description":"Investigate the bug"}"#,
        )
        .unwrap();

        // On-disk state at force-finalize time: a user prompt and two tool_use
        // turns. The final `end_turn` turn has NOT been written yet. The last
        // assistant text is mid-run narration.
        let user_line =
            r#"{"type":"user","message":{"role":"user","content":"Investigate the bug"}}"#;
        let turn1 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Let me look at the file"}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let turn2 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Perfect. Now let me verify the edge cases..."}],"stop_reason":"tool_use","usage":{"input_tokens":20,"output_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":0}}}"#;
        fs::write(&sub_jsonl, format!("{user_line}\n{turn1}\n{turn2}\n")).unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));

        // Normal flush: no end_turn yet → no SubagentRun.
        let entries = tailer.flush();
        assert!(
            entries
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "flush must not emit SubagentRun before end_turn"
        );

        // Force-finalize during the race: last turn is tool_use → must defer,
        // emitting NO SubagentRun with the stale narration.
        let forced = tailer.force_finalize_subagents(false);
        assert!(
            forced
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "force_finalize must not finalize a subagent still in tool_use"
        );

        // The real final turn lands a moment later (end_turn + full report).
        let final_turn = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Done. The bug was an off-by-one in the loop bound; full report follows."}],"stop_reason":"end_turn","usage":{"input_tokens":30,"output_tokens":40,"cache_read_input_tokens":200,"cache_creation_input_tokens":0}}}"#;
        {
            use std::io::Write as _;
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&sub_jsonl)
                .unwrap();
            writeln!(f, "{final_turn}").unwrap();
        }

        // Normal poll path picks up the end_turn line and emits the correct
        // final response — not the intermediate narration.
        let after = tailer.flush();
        let run = after
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    response,
                    ..
                } => Some((subagent_id.clone(), response.clone())),
                _ => None,
            })
            .expect("expected SubagentRun after end_turn landed");
        assert_eq!(run.0, "race");
        assert_eq!(
            run.1.as_deref(),
            Some("Done. The bug was an off-by-one in the loop bound; full report follows."),
            "response must be the final end_turn turn, not the narration"
        );
    }

    /// Race regression (the real drawer bug): the parent screen transiently
    /// leaves `Working(Subagent)` while the subagent's on-disk tail is an
    /// intermediate content-block line — a `thinking`/`text` line with
    /// `stop_reason: null` that precedes the turn's `tool_use` line. The last
    /// text is the first-narration ("I'll start by reading …"). Finalizing then
    /// must NOT emit that stale narration; once the real `end_turn` line lands,
    /// the normal poll path emits the correct final response.
    #[test]
    fn force_finalize_defers_subagent_on_null_intermediate_line() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-null";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        let sub_jsonl = sub_dir.join("agent-null.jsonl");
        fs::write(
            sub_dir.join("agent-null.meta.json"),
            r#"{"agentType":"general-purpose","description":"Validate VAPID plan against codebase"}"#,
        )
        .unwrap();

        // On-disk tail at the race: prompt, then the first turn's split content
        // blocks — a `thinking` line and a `text` line, both `stop_reason: null`.
        // The turn's `tool_use` line has NOT been written yet.
        let user_line = r#"{"type":"user","message":{"role":"user","content":"You are a critical technical reviewer."}}"#;
        let thinking = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"thinking","thinking":"planning"}],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let narration = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"I'll start by reading the plan and the key files in parallel."}],"stop_reason":null,"usage":{"input_tokens":10,"output_tokens":6,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(
            &sub_jsonl,
            format!("{user_line}\n{thinking}\n{narration}\n"),
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));

        // Normal flush: no end_turn yet → no SubagentRun.
        let entries = tailer.flush();
        assert!(
            entries
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "flush must not emit SubagentRun before end_turn"
        );

        // Force-finalize during the transient screen transition: last line is a
        // null-stop intermediate block → must defer, emitting no stale narration.
        let forced = tailer.force_finalize_subagents(false);
        assert!(
            forced
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "force_finalize must not finalize on a null-stop intermediate line"
        );

        // The turn continues: tool_use → tool_result → final end_turn answer.
        let tool_use = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":4,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let tool_result = r#"{"type":"user","isSidechain":true,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"file contents"}]}}"#;
        let final_turn = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"I have all the evidence needed. Here is my review."}],"stop_reason":"end_turn","usage":{"input_tokens":30,"output_tokens":40,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        {
            use std::io::Write as _;
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(&sub_jsonl)
                .unwrap();
            writeln!(f, "{tool_use}").unwrap();
            writeln!(f, "{tool_result}").unwrap();
            writeln!(f, "{final_turn}").unwrap();
        }

        // Normal poll path picks up end_turn and emits the correct final
        // response — not the first narration.
        let after = tailer.flush();
        let run = after
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    response,
                    ..
                } => Some((subagent_id.clone(), response.clone())),
                _ => None,
            })
            .expect("expected SubagentRun after end_turn landed");
        assert_eq!(run.0, "null");
        assert_eq!(
            run.1.as_deref(),
            Some("I have all the evidence needed. Here is my review."),
            "response must be the final end_turn answer, not the first narration"
        );
    }

    /// Terminal finalize: a subagent whose last turn is `tool_use` and which
    /// never produced an `end_turn` (aborted / killed mid-tool-call) must still
    /// be emitted on shutdown (`terminal = true`) so neither the run nor its
    /// token accounting is lost — even though the non-terminal path defers it.
    #[test]
    fn force_finalize_terminal_emits_subagent_stuck_in_tool_use() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-abort";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        let sub_jsonl = sub_dir.join("agent-abort.jsonl");
        fs::write(
            sub_dir.join("agent-abort.meta.json"),
            r#"{"agentType":"general-purpose","description":"Aborted run"}"#,
        )
        .unwrap();

        let user_line = r#"{"type":"user","message":{"role":"user","content":"do the thing"}}"#;
        let turn1 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Working on it"}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        fs::write(&sub_jsonl, format!("{user_line}\n{turn1}\n")).unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let _ = tailer.flush();

        // Non-terminal finalize defers (last turn is tool_use, end_turn may come).
        let deferred = tailer.force_finalize_subagents(false);
        assert!(
            deferred
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "non-terminal finalize must defer a tool_use-terminated subagent"
        );

        // Terminal finalize (shutdown) must emit it — no further turn is coming.
        let forced = tailer.force_finalize_subagents(true);
        let runs: Vec<_> = forced
            .iter()
            .filter_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    response,
                    token_usage,
                    ..
                } => Some((subagent_id.clone(), response.clone(), token_usage.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(runs.len(), 1, "terminal finalize must emit the stuck run");
        assert_eq!(runs[0].0, "abort");
        assert_eq!(runs[0].1.as_deref(), Some("Working on it"));
        assert_eq!(runs[0].2.input_tokens, 10);

        // Idempotent: a second terminal finalize re-emits nothing.
        let again = tailer.force_finalize_subagents(true);
        assert!(
            again
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "terminal finalize must be idempotent"
        );
    }

    /// Empty subagent file must not be force-finalized (no parsed turns yet).
    #[test]
    fn force_finalize_subagents_skips_empty_files() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("test");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "session-empty";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            r#"{"type":"user","message":{"role":"user","content":"hi"}}
"#,
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();
        // Create an empty subagent JSONL — no assistant turns parsed.
        fs::write(sub_dir.join("agent-empty.jsonl"), "").unwrap();
        fs::write(
            sub_dir.join("agent-empty.meta.json"),
            r#"{"agentType":"Explore","description":"x"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let _ = tailer.flush();
        let forced = tailer.force_finalize_subagents(false);
        assert!(
            forced
                .iter()
                .all(|e| !matches!(e, TailerEntry::SubagentRun { .. })),
            "must not finalize a subagent file with no parsed turns"
        );
    }

    /// Values pinned against `GET /v1/models`. These run without discovery
    /// having been initialised, so they exercise the static fallback in
    /// `claude_models` — the path a credential-less runtime takes.
    #[test]
    fn context_window_for_1m_models() {
        assert_eq!(
            classify_model("claude-opus-4-8"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            classify_model("claude-opus-4-6"),
            ModelWindow::Sized(1_000_000)
        );
        // The reported bug: every Sonnet is 1M, not 200k.
        assert_eq!(
            classify_model("claude-sonnet-5"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            classify_model("claude-sonnet-4-6"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            classify_model("claude-sonnet-4-5-20250929"),
            ModelWindow::Sized(1_000_000)
        );
        assert_eq!(
            classify_model("claude-fable-5"),
            ModelWindow::Sized(1_000_000)
        );
    }

    /// Helper: build an assistant JSONL line tagged with `model`.
    fn assistant_line(model: &str, msg_id: &str) -> String {
        format!(
            r#"{{"type":"assistant","message":{{"role":"assistant","id":"{msg_id}","model":"{model}","content":[{{"type":"text","text":"hi"}}],"usage":{{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}}}}"#
        )
    }

    /// The reported bug, end to end: a Sonnet session must report a 1M
    /// window on the emitted usage update, not the 200k default.
    #[test]
    fn tailer_reports_1m_window_for_sonnet() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        fs::write(
            &session_file,
            format!("{}\n", assistant_line("claude-sonnet-4-6", "msg_01")),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let entries = tailer.flush();

        let maxes: Vec<u64> = entries
            .iter()
            .filter_map(|e| match e {
                TailerEntry::TokenUsageUpdate {
                    context_tokens_max, ..
                } => Some(*context_tokens_max),
                _ => None,
            })
            .collect();
        assert_eq!(maxes, vec![1_000_000], "sonnet must report a 1M window");
    }

    /// A session that switches models must follow the new model's window.
    /// The previous implementation only upgraded off the 200k default, so an
    /// opus→haiku switch left a stale 1M.
    #[test]
    fn tailer_window_follows_model_switch() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        fs::write(
            &session_file,
            format!("{}\n", assistant_line("claude-opus-4-8", "msg_01")),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir.clone(), Some(session_file.clone()));
        let _ = tailer.flush();
        assert_eq!(tailer.context_tokens_max, 1_000_000, "opus 4.8 is 1M");

        // Same session continues on a 200k model.
        let mut appended = fs::read_to_string(&session_file).unwrap();
        appended.push_str(&assistant_line("claude-haiku-4-5-20251001", "msg_02"));
        appended.push('\n');
        fs::write(&session_file, appended).unwrap();

        let _ = tailer.flush();
        assert_eq!(
            tailer.context_tokens_max, 200_000,
            "window must follow the switch to haiku, not stay at 1M"
        );
    }

    /// Usage is skipped only when the line both names no model *and* reports
    /// no usage. A pseudo-tag carrying real usage must still be counted —
    /// otherwise a future tag shape would silently drop tokens.
    #[test]
    fn synthetic_tag_with_real_usage_is_still_counted() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        fs::write(
            &session_file,
            format!(
                "{}\n",
                r#"{"type":"assistant","message":{"role":"assistant","id":"msg_01","model":"<future-tag>","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":700,"output_tokens":30,"cache_read_input_tokens":100,"cache_creation_input_tokens":0}}}"#
            ),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file));
        let _ = tailer.flush();

        assert_eq!(
            tailer.cumulative_usage.input_tokens, 700,
            "usage on a pseudo-tagged line must not be discarded"
        );
        assert_eq!(tailer.context_tokens_used, 800);
        // The tag still names no model, so the window is left alone.
        assert_eq!(tailer.context_tokens_max, 200_000);
    }

    #[test]
    fn context_window_for_200k_models() {
        // Regression: the old `contains("opus-4")` rule reported these as 1M.
        assert_eq!(
            classify_model("claude-opus-4-5-20251101"),
            ModelWindow::Sized(200_000)
        );
        assert_eq!(
            classify_model("claude-opus-4-1-20250805"),
            ModelWindow::Sized(200_000)
        );
        assert_eq!(
            classify_model("claude-haiku-4-5-20251001"),
            ModelWindow::Sized(200_000)
        );
        assert_eq!(
            classify_model("claude-opus-3-5"),
            ModelWindow::Sized(200_000)
        );
    }

    #[test]
    fn context_window_for_synthetic_is_unknown() {
        // Claude Code tags its own notices "<synthetic>". Sizing them would
        // collapse a 1M session's readout to the 200k default.
        assert_eq!(classify_model("<synthetic>"), ModelWindow::NotAModel);
    }

    /// A `"<synthetic>"` notice mid-session must not disturb the window.
    /// These lines are main-agent assistant lines with all-zero usage, so
    /// before this guard they resized a 1M session down to 200k.
    #[test]
    fn tailer_window_survives_synthetic_line() {
        let dir = tempdir().unwrap();
        let session_dir = dir.path().to_path_buf();
        fs::create_dir_all(&session_dir).unwrap();

        let session_file = session_dir.join("session.jsonl");
        fs::write(
            &session_file,
            format!("{}\n", assistant_line("claude-opus-4-8", "msg_01")),
        )
        .unwrap();

        let mut tailer = make_tailer(session_dir, Some(session_file.clone()));
        let _ = tailer.flush();
        assert_eq!(tailer.context_tokens_max, 1_000_000);
        let used_before = tailer.context_tokens_used;
        let cumulative_before = tailer.cumulative_usage.clone();
        assert!(used_before > 0, "precondition: real usage was recorded");

        let mut appended = fs::read_to_string(&session_file).unwrap();
        appended.push_str(
            r#"{"type":"assistant","message":{"role":"assistant","id":"msg_02","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}],"usage":{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#,
        );
        appended.push('\n');
        fs::write(&session_file, appended).unwrap();

        let _ = tailer.flush();
        assert_eq!(
            tailer.context_tokens_max, 1_000_000,
            "a <synthetic> notice must not resize the window"
        );
        // The other half: synthetic lines carry all-zero usage, so letting
        // them through would blank the readout to 0 / 1M.
        assert_eq!(
            tailer.context_tokens_used, used_before,
            "a <synthetic> notice must not reset the used counter"
        );
        assert_eq!(
            tailer.cumulative_usage.input_tokens, cumulative_before.input_tokens,
            "a <synthetic> notice must not disturb cumulative usage"
        );
        assert_eq!(
            tailer.cumulative_usage.output_tokens,
            cumulative_before.output_tokens
        );
    }

    // ─── new: prompt / response capture ──────────────────────────────────────

    /// First user line (string content) is captured as prompt.
    /// Last assistant line with `stop_reason:"end_turn"` is captured as response.
    /// token_usage sums all turns.
    #[test]
    fn subagent_extracts_string_prompt_and_final_response() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("p");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "ses-prompt-str";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();

        let user_line =
            r#"{"type":"user","message":{"role":"user","content":"Fix the bug in foo.rs"}}"#;
        let turn1 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Let me look at the file"}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let turn2 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Done! Fixed the off-by-one."}],"stop_reason":"end_turn","usage":{"input_tokens":20,"output_tokens":15,"cache_read_input_tokens":100,"cache_creation_input_tokens":50}}}"#;

        let sub_jsonl = sub_dir.join("agent-prm.jsonl");
        fs::write(&sub_jsonl, format!("{user_line}\n{turn1}\n{turn2}\n")).unwrap();
        fs::write(
            sub_dir.join("agent-prm.meta.json"),
            r#"{"agentType":"general-purpose","description":"Fix bug"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let entries = tailer.flush();

        let run = entries
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun {
                    subagent_id,
                    prompt,
                    response,
                    token_usage,
                    ..
                } => Some((
                    subagent_id.clone(),
                    prompt.clone(),
                    response.clone(),
                    token_usage.clone(),
                )),
                _ => None,
            })
            .expect("expected SubagentRun");

        assert_eq!(run.0, "prm");
        assert_eq!(run.1.as_deref(), Some("Fix the bug in foo.rs"));
        assert_eq!(run.2.as_deref(), Some("Done! Fixed the off-by-one."));
        assert_eq!(run.3.input_tokens, 30);
        assert_eq!(run.3.output_tokens, 20);
        assert_eq!(run.3.cache_read_input_tokens, 100);
        assert_eq!(run.3.cache_creation_input_tokens, 50);
    }

    /// First user line with array content: only `type:"text"` blocks are joined;
    /// `tool_result` blocks are skipped.
    #[test]
    fn subagent_extracts_array_prompt() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("p");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "ses-arr-prompt";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();

        // Array content: one text block + one tool_result block (should be skipped).
        let user_line = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Refactor the module"},{"type":"tool_result","tool_use_id":"t1","content":"some output"}]}}"#;
        let turn = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Refactored."}],"stop_reason":"end_turn","usage":{"input_tokens":5,"output_tokens":3,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;

        let sub_jsonl = sub_dir.join("agent-arr.jsonl");
        fs::write(&sub_jsonl, format!("{user_line}\n{turn}\n")).unwrap();
        fs::write(
            sub_dir.join("agent-arr.meta.json"),
            r#"{"agentType":"general-purpose","description":"Refactor"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let entries = tailer.flush();

        let prompt = entries
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun { prompt, .. } => Some(prompt.clone()),
                _ => None,
            })
            .expect("expected SubagentRun");

        // Only the text block should be included; tool_result is skipped.
        assert_eq!(prompt.as_deref(), Some("Refactor the module"));
    }

    /// When the first user line contains only non-text content (e.g. tool_result),
    /// `prompt` should remain `None`.
    #[test]
    fn subagent_skips_non_text_first_user_line() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("p");
        fs::create_dir_all(&project_dir).unwrap();

        let session = "ses-no-text";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();

        // User line with only tool_result content (no text block).
        let user_line = r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"output"}]}}"#;
        let turn = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"OK"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;

        let sub_jsonl = sub_dir.join("agent-nt.jsonl");
        fs::write(&sub_jsonl, format!("{user_line}\n{turn}\n")).unwrap();
        fs::write(
            sub_dir.join("agent-nt.meta.json"),
            r#"{"agentType":"general-purpose","description":"no text prompt"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let entries = tailer.flush();

        let prompt = entries
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun { prompt, .. } => Some(prompt.clone()),
                _ => None,
            })
            .expect("expected SubagentRun");

        // No text in the user line → prompt stays None.
        assert!(
            prompt.is_none(),
            "prompt should be None when user line has no text content, got {prompt:?}"
        );
    }

    /// Tool-only assistant turns must not clobber `last_response`.
    ///
    /// Scenario A: textful → tool-only → textful(end_turn) → response = third text.
    /// Scenario B: textful → textful(end_turn) → tool-only-but-end_turn-already-emitted
    ///   (checked via force_finalize on a different file where final turn is tool-only).
    #[test]
    fn subagent_tool_only_turn_does_not_clobber_response() {
        let dir = tempdir().unwrap();
        let project_dir = dir.path().join("projects").join("p");
        fs::create_dir_all(&project_dir).unwrap();

        // Scenario A: three turns, middle is tool-only, last has end_turn text.
        let session = "ses-tool-clobber";
        fs::write(
            project_dir.join(format!("{session}.jsonl")),
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();

        let sub_dir = project_dir.join(session).join("subagents");
        fs::create_dir_all(&sub_dir).unwrap();

        let turn1 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"First reply"}],"stop_reason":"tool_use","usage":{"input_tokens":5,"output_tokens":3,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let turn2_tool_only = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t1","input":{}}],"stop_reason":"tool_use","usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let turn3 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Final answer"}],"stop_reason":"end_turn","usage":{"input_tokens":15,"output_tokens":8,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;

        let sub_jsonl = sub_dir.join("agent-tc.jsonl");
        fs::write(&sub_jsonl, format!("{turn1}\n{turn2_tool_only}\n{turn3}\n")).unwrap();
        fs::write(
            sub_dir.join("agent-tc.meta.json"),
            r#"{"agentType":"general-purpose","description":"tool clobber test"}"#,
        )
        .unwrap();

        let session_file = project_dir.join(format!("{session}.jsonl"));
        let mut tailer = make_tailer(project_dir.clone(), Some(session_file));
        let entries = tailer.flush();

        let run = entries
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun { response, .. } => Some(response.clone()),
                _ => None,
            })
            .expect("expected SubagentRun");

        // Tool-only turn2 must not clear response; final text turn3 wins.
        assert_eq!(
            run.as_deref(),
            Some("Final answer"),
            "response should be from the last textful turn"
        );

        // Scenario B: final turn is tool-only → response = last textful turn (turn1 here).
        let dir2 = tempdir().unwrap();
        let project_dir2 = dir2.path().join("projects").join("p2");
        fs::create_dir_all(&project_dir2).unwrap();

        let session2 = "ses-final-tool";
        fs::write(
            project_dir2.join(format!("{session2}.jsonl")),
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
        )
        .unwrap();

        let sub_dir2 = project_dir2.join(session2).join("subagents");
        fs::create_dir_all(&sub_dir2).unwrap();

        let t1 = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"Good text"}],"stop_reason":"tool_use","usage":{"input_tokens":5,"output_tokens":3,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;
        let t2_tool_end = r#"{"type":"assistant","isSidechain":true,"message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"t2","input":{}}],"stop_reason":"end_turn","usage":{"input_tokens":8,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#;

        let sub_jsonl2 = sub_dir2.join("agent-ft.jsonl");
        fs::write(&sub_jsonl2, format!("{t1}\n{t2_tool_end}\n")).unwrap();
        fs::write(
            sub_dir2.join("agent-ft.meta.json"),
            r#"{"agentType":"general-purpose","description":"final tool only"}"#,
        )
        .unwrap();

        let session_file2 = project_dir2.join(format!("{session2}.jsonl"));
        let mut tailer2 = make_tailer(project_dir2.clone(), Some(session_file2));
        let entries2 = tailer2.flush();

        let run2 = entries2
            .iter()
            .find_map(|e| match e {
                TailerEntry::SubagentRun { response, .. } => Some(response.clone()),
                _ => None,
            })
            .expect("expected SubagentRun for scenario B");

        // Final turn is tool-only → response stays as last textful turn (t1).
        assert_eq!(
            run2.as_deref(),
            Some("Good text"),
            "when final turn is tool-only, response should be from last textful turn"
        );
    }

    // ---------------------------------------------------------------------------
    // Fork path-helper tests
    // ---------------------------------------------------------------------------

    /// `project_dir_for` must replace '/', '.' AND '_' with '-' in the hash.
    /// Verified against Claude CLI's actual JSONL project directory naming.
    #[test]
    fn project_dir_for_replaces_slash_dot_and_underscore() {
        // Use a synthetic (non-existent) path so canonicalize falls back to the
        // raw value. We can still assert the hash transformation.
        let path = std::path::Path::new("/home/user/my.project/work_dir");
        let dir = project_dir_for(path);
        let hash = dir.file_name().unwrap().to_string_lossy();
        // All three separators must be replaced with '-'.
        assert!(!hash.contains('/'), "hash must not contain '/': {hash}");
        assert!(!hash.contains('.'), "hash must not contain '.': {hash}");
        assert!(!hash.contains('_'), "hash must not contain '_': {hash}");
        // Verify the known transformation explicitly.
        // "/home/user/my.project/work_dir" → "-home-user-my-project-work-dir"
        assert_eq!(hash.as_ref(), "-home-user-my-project-work-dir");
    }

    /// `jsonl_path_for` appends `<sid>.jsonl` under the project dir.
    #[test]
    fn jsonl_path_for_appends_jsonl() {
        let path = std::path::Path::new("/repos/worktrees/my.repo/agent-42");
        let sid = "abc123-dead-beef";
        let jsonl = jsonl_path_for(path, sid);
        let fname = jsonl.file_name().unwrap().to_string_lossy();
        assert_eq!(fname.as_ref(), "abc123-dead-beef.jsonl");
        // Parent must be the project_dir for the same path.
        assert_eq!(jsonl.parent().unwrap(), project_dir_for(path));
    }

    /// Claude's global config is a two-layout affair: a v5 host keeps it at
    /// `<config home>/.config.json`, a legacy host at `$HOME/.claude.json`.
    /// Writing only the legacy name would edit a dead file on a v5 host.
    #[test]
    fn global_config_path_prefers_the_v5_file_when_it_exists() {
        let home = tempdir().unwrap();
        let config_home = home.path().join(".claude");
        fs::create_dir_all(&config_home).unwrap();
        fs::write(config_home.join(".config.json"), b"{}").unwrap();

        let env = |k: &str| match k {
            "HOME" => Some(home.path().display().to_string()),
            _ => None,
        };
        assert_eq!(
            claude_global_config_path(&env),
            config_home.join(".config.json")
        );
    }

    #[test]
    fn global_config_path_falls_back_to_the_legacy_dotfile() {
        let home = tempdir().unwrap();
        let env = |k: &str| match k {
            "HOME" => Some(home.path().display().to_string()),
            _ => None,
        };
        assert_eq!(
            claude_global_config_path(&env),
            home.path().join(".claude.json")
        );
    }

    /// `CLAUDE_CONFIG_DIR` set only in `spawn.env` still moves Claude's config
    /// file, because the engine hands `spawn.env` to the child verbatim. The
    /// resolver must read the child's environment, never the runtime's.
    #[test]
    fn global_config_path_follows_a_spawn_env_config_dir() {
        let root = tempdir().unwrap();
        let config_dir = root.path().join("elsewhere");
        fs::create_dir_all(&config_dir).unwrap();
        let env = |k: &str| match k {
            "HOME" => Some(root.path().join("home").display().to_string()),
            "CLAUDE_CONFIG_DIR" => Some(config_dir.display().to_string()),
            _ => None,
        };
        // No `.config.json` yet: legacy name, but under the overridden dir.
        assert_eq!(
            claude_global_config_path(&env),
            config_dir.join(".claude.json")
        );

        fs::write(config_dir.join(".config.json"), b"{}").unwrap();
        assert_eq!(
            claude_global_config_path(&env),
            config_dir.join(".config.json")
        );
    }

    /// Claude Code asks Node for `os.homedir()`, which falls back to the
    /// password database when `HOME` is unset — a runtime service started
    /// without it would otherwise write a file the CLI never reads.
    #[test]
    fn global_config_path_resolves_home_without_the_env_var() {
        let real_home = std::env::var("HOME").expect("this test needs a HOME to compare against");
        let no_env = |_: &str| None;

        assert_eq!(
            claude_global_config_path(&no_env),
            PathBuf::from(&real_home).join(".claude.json"),
            "with HOME unset the account's own home must still be found"
        );
    }

    #[test]
    fn global_config_path_honours_the_custom_oauth_suffix() {
        let home = tempdir().unwrap();
        let env = |k: &str| match k {
            "HOME" => Some(home.path().display().to_string()),
            "CLAUDE_CODE_CUSTOM_OAUTH_URL" => Some("https://oauth.example".to_string()),
            _ => None,
        };
        assert_eq!(
            claude_global_config_path(&env),
            home.path().join(".claude-custom-oauth.json")
        );
    }
}
