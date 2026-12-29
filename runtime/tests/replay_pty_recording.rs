use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use unc_runtime::adapter::claude_usage_probe::{parse_usage_screen_at, UsageWindow};
use unc_runtime::adapter::Adapter;
use unc_runtime::adapter::ClaudeAdapter;
use unc_runtime::detector::{StateDetector, DELTA_SETTLE};
use unc_runtime::types::{AgentState, WorkingActivity};

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

/// Adopt whatever preview has settled, as the supervisor's drain does, and
/// return its `Responding` label.
fn adopted(detector: &mut StateDetector) -> Option<String> {
    match detector.adopt_preview(true) {
        Some(AgentState::Working(Some(WorkingActivity::Responding(line)))) => Some(line),
        _ => None,
    }
}

/// Settle the preview candidate on its own clock, then adopt it. The replays
/// tick far in the future to drive idle inference, and a preview still
/// waiting when that tick ends the turn is dropped; settling first keeps the
/// preview checks about what the parser previews.
fn adopt_settled(detector: &mut StateDetector, read_at: Instant) -> Option<String> {
    detector.settle_preview(read_at + DELTA_SETTLE);
    adopted(detector)
}

/// Replay all `.bin` files from a directory through the state detector,
/// returning collected state transitions.
fn replay_fixture_dir(dir: PathBuf) -> (Vec<AgentState>, StateDetector) {
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());

    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));
    let mut all_transitions = Vec::new();
    let far_future = Instant::now() + Duration::from_secs(60);

    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }

        let mut transitions = detector.on_bytes(&raw);
        transitions.extend(detector.on_tick(far_future));
        all_transitions.extend(transitions);
    }

    (all_transitions, detector)
}

/// Settled replay observations collected from one traversal of the chunks.
struct ReplayDetails {
    transitions: Vec<AgentState>,
    detector: StateDetector,
    previews: Vec<String>,
}

fn replay_fixture_details(dir: PathBuf) -> ReplayDetails {
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let mut detector = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::from_millis(0));
    let far_future = Instant::now() + Duration::from_secs(60);
    let mut transitions = Vec::new();
    let mut previews = Vec::new();
    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }
        transitions.extend(detector.on_bytes(&raw));
        previews.extend(adopt_settled(&mut detector, Instant::now()));
        transitions.extend(detector.on_tick(far_future));
        previews.extend(adopted(&mut detector));
    }
    ReplayDetails {
        transitions,
        detector,
        previews,
    }
}

/// Like [`replay_fixture_dir`], but keeps each chunk's transitions separate so
/// a test can tell a cold start from a later repaint.
fn replay_fixture_dir_per_chunk(dir: PathBuf) -> (Vec<Vec<AgentState>>, StateDetector) {
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));
    let mut per_chunk = Vec::new();
    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }
        per_chunk.push(detector.on_bytes(&raw));
    }
    (per_chunk, detector)
}

/// Replay all `.bin` files from a directory through the state detector,
/// returning every `Responding` preview it adopted along the way.
///
/// Previews are adopted after both `on_bytes` and `on_tick` because either can
/// settle one, and adoption takes it — adopting only once would silently
/// swallow half of them and make a leak-regression test pass for the wrong
/// reason.
fn replay_fixture_previews(dir: PathBuf) -> Vec<String> {
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));
    let far_future = Instant::now() + Duration::from_secs(60);
    let mut all_previews = Vec::new();
    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }
        detector.on_bytes(&raw);
        all_previews.extend(adopt_settled(&mut detector, Instant::now()));
        detector.on_tick(far_future);
        all_previews.extend(adopted(&mut detector));
    }
    all_previews
}

/// Replay a fixture as ONE burst of PTY reads, the way a repaint larger than
/// one read reaches the detector: every chunk arrives within microseconds of
/// the previous one. `before` runs on the fresh detector first (e.g. to ack a
/// JSONL message that beat the paint). Returns every preview adopted during
/// the burst and after it settles.
fn replay_fixture_burst_previews(
    dir: PathBuf,
    before: impl FnOnce(&mut StateDetector),
) -> Vec<String> {
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));
    before(&mut detector);
    let t0 = Instant::now();
    let mut at = t0;
    let mut all_previews = Vec::new();
    for entry in &entries {
        at += Duration::from_micros(50);
        detector.on_bytes_at(&fs::read(entry.path()).unwrap(), at);
        all_previews.extend(adopted(&mut detector));
    }
    all_previews.extend(adopt_settled(&mut detector, at));
    all_previews
}

/// Claude Code 2.1.266 auto-opens a git diff sidebar as a second column on
/// the right of the terminal. At the runtime's 250-column PTY the transcript
/// is squeezed into columns 0-159 and the sidebar paints 161-249, so a screen
/// row read as one line carries transcript text plus unrelated diff text.
///
/// That made the response-block first line change on every sidebar repaint:
/// the detector saw a genuinely-new assistant response several times a second,
/// cleared the running tool activity each time, and queued a preview. The
/// recording yielded 337 previews, the last of them reading
/// `Running cd .. && python3 … · 1m 20s` followed by sixty spaces and a diff
/// row from the sidebar.
///
/// These three frames hold one running `Bash` tool row while the sidebar
/// repaints and its elapsed timer advances 15s → 44s.
#[test]
fn replay_claude_diff_sidebar_fixture() {
    let dir = fixture_path("claude_diff_sidebar");
    let (per_frame, detector) = replay_fixture_dir_per_chunk(dir.clone());

    // Text that exists ONLY in the sidebar of these frames.
    const SIDEBAR_ONLY: &[&str] = &[
        "files changed",
        "renderExamplePaletteForNotebook",
        "MAX_PLACEHOLDER_ITEMS_PER_EXAMPLE_SET",
    ];
    let screen = detector.screen_contents();
    for needle in SIDEBAR_ONLY {
        assert!(
            !screen.contains(needle),
            "sidebar text {needle:?} survived into the parsed screen:\n{screen}"
        );
    }

    for preview in replay_fixture_previews(dir) {
        for needle in SIDEBAR_ONLY {
            assert!(
                !preview.contains(needle),
                "sidebar text {needle:?} leaked into a preview: {preview:?}"
            );
        }
    }

    // The first frame is a cold start: the whole screen arrives at once and
    // the detector legitimately works out where it stands. Everything after it
    // is the live case — a sidebar repainting beside a tool that keeps running.
    for (i, transitions) in per_frame.iter().enumerate().skip(1) {
        assert!(
            !transitions
                .iter()
                .any(|s| matches!(s, AgentState::Working(None))),
            "frame {i}: a sidebar repaint must not retract the running tool activity, \
             got: {transitions:?}"
        );
    }
    // The last two frames hold the same tool with only its elapsed timer
    // advancing. A timer repaint alone must not emit a preview.
    assert!(
        per_frame.last().is_some_and(|t| t.is_empty()),
        "a pure sidebar-and-timer repaint must publish no state at all, got: {:?}",
        per_frame.last()
    );
    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall(_)))
        ),
        "the running tool must still be reported, got: {:?}",
        detector.state()
    );
}

/// The same sidebar with nothing to show yet — just its header and `No changes
/// this session`, painted on the rows beside a fresh assistant response. The
/// close button already proves a panel is mounted, so this crops like any
/// other; a content threshold here would leave that response row carrying
/// sidebar text into a preview.
#[test]
fn replay_claude_diff_sidebar_sparse_fixture() {
    let dir = fixture_path("claude_diff_sidebar_sparse");
    let (_transitions, detector) = replay_fixture_dir(dir.clone());

    const SIDEBAR_ONLY: &str = "No changes this session";
    let screen = detector.screen_contents();
    assert!(
        !screen.contains(SIDEBAR_ONLY),
        "sparse sidebar survived into the parsed screen:\n{screen}"
    );

    let previews = replay_fixture_previews(dir);
    for preview in &previews {
        assert!(
            !preview.contains(SIDEBAR_ONLY),
            "sparse sidebar leaked into a preview: {preview:?}"
        );
    }
    assert!(
        previews
            .iter()
            .any(|d| d.starts_with("Revised plan submitted.")),
        "the response painted beside the sparse sidebar must still be previewed, got: {previews:?}"
    );
}

/// Replay the checked-in `interactive_ask` fixtures and verify the detector
/// produces expected state transitions. This runs in CI.
#[test]
fn replay_interactive_ask_fixtures() {
    let dir = fixture_path("interactive_ask");
    let (transitions, _detector) = replay_fixture_dir(dir);

    // The recording starts with startup output, so we should see Working.
    assert!(
        transitions
            .iter()
            .any(|s| matches!(s, AgentState::Working(_))),
        "expected at least one Working transition, got: {transitions:?}"
    );
}

/// Replay a session that hit its quota. The settled screen retains
/// Claude's live "session limit · resets 2pm" banner and must remain a quota
/// error rather than being mistaken for an ordinary idle prompt.
#[test]
fn replay_claude_quota_reset_fixture() {
    let dir = fixture_path("claude_quota_reset");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|state| matches!(
            state,
            AgentState::Errored(unc_runtime::types::AgentError {
                kind: unc_runtime::types::AgentErrorKind::QuotaExceeded(Some(_)),
                ..
            })
        )),
        "expected a quota error with a parsed reset, got: {transitions:?}"
    );
    assert!(
        matches!(
            detector.state(),
            AgentState::Errored(unc_runtime::types::AgentError {
                kind: unc_runtime::types::AgentErrorKind::QuotaExceeded(Some(_)),
                ..
            })
        ),
        "live quota banner must keep the final detector state errored"
    );
}

/// Replay the checked-in `claude_compacting` fixtures and verify the detector
/// recognises compacting as Working(Some(Compacting)), never Idle.
#[test]
fn replay_compacting_fixtures() {
    let dir = fixture_path("claude_compacting");
    let (transitions, _detector) = replay_fixture_dir(dir);

    use unc_runtime::types::WorkingActivity;

    // Must see Working(Some(Compacting)) at some point.
    assert!(
        transitions
            .iter()
            .any(|s| matches!(s, AgentState::Working(Some(WorkingActivity::Compacting)))),
        "expected Working(Some(Compacting)) transition, got: {transitions:?}"
    );

    // Must never transition to Idle while compacting is on screen.
    // The recording ends while still compacting, so no Idle should appear.
    assert!(
        !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "must not transition to Idle during compacting, got: {transitions:?}"
    );
}

/// Replay the `claude_thinking_idle` fixture and verify the detector never
/// transitions to Idle while the thinking spinner is visible. The prompt
/// appears empty during extended thinking, which used to fool `is_idle()`.
#[test]
fn replay_thinking_idle_fixture() {
    let dir = fixture_path("claude_thinking_idle");
    let (transitions, _detector) = replay_fixture_dir(dir);

    // Must see Working at some point (the agent is clearly doing work).
    assert!(
        transitions
            .iter()
            .any(|s| matches!(s, AgentState::Working(_))),
        "expected at least one Working transition, got: {transitions:?}"
    );

    // Must never transition to Idle while the thinking spinner is on screen.
    assert!(
        !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "must not transition to Idle during thinking, got: {transitions:?}"
    );
}

/// Replay `claude_idle_with_collapsed_output` and verify the detector DOES
/// reach `Idle` when the screen shows a final assistant message followed by
/// collapsed tool-output notices (`… +N lines (ctrl+o to expand)`) and an
/// empty `❯` prompt. Regression: `has_active_spinner_line` used to treat
/// those `…`-prefixed notices as active spinners and suppressed Idle.
#[test]
fn replay_idle_with_collapsed_output_fixture() {
    let dir = fixture_path("claude_idle_with_collapsed_output");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle transition when agent settles at empty prompt, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_truncated_bash` and verify the detector reaches
/// Idle when a completed `● Bash(…)` tool call wraps across terminal lines.
/// Regression: the wrapped continuation line (e.g. `"--FLAG"; cmd… )`) was
/// misidentified as an active spinner because `…)` contains `…` and the
/// leading `"` passes `is_spinner_noise`.
#[test]
fn replay_idle_with_truncated_bash_fixture() {
    let dir = fixture_path("claude_idle_with_truncated_bash");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle transition when agent settles at empty prompt, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_quoted_ellipsis` and verify the detector reaches
/// Idle when the conversation history contains an assistant line that starts
/// with a non-alphanumeric char (e.g. `` ` ``) and quotes a string with `…`
/// inside (e.g. `` `Signal::AgentResponseDelta { delta: "continue…" }` ``).
/// Regression: `has_active_spinner_line` matched that line as a live spinner
/// because backtick passed `is_spinner_noise` and the quoted `…` satisfied the
/// ellipsis check, even though several `●` response lines and a `❯ <text>`
/// history echo followed it on screen.
#[test]
fn replay_idle_with_quoted_ellipsis_fixture() {
    let dir = fixture_path("claude_idle_with_quoted_ellipsis");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle transition when agent settles at empty prompt, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_quoted_ellipsis_in_bullet` and verify the
/// detector reaches `Idle` when the assistant's plan summary contains a
/// markdown bullet line whose content quotes a string with `…` inside
/// (e.g. `- input below the buttons ("Or type a custom answer…")`).
/// Regression: `has_active_spinner_line` treated the bullet line as a live
/// spinner because `-` passed `is_spinner_noise` and the quoted `…` satisfied
/// the ellipsis check, with no later `●`/`❯ <text>` line on screen to reject
/// the candidate. The plan summary's empty `❯` prompt then could not settle
/// to Idle, leaving the agent stuck in `Working(Some(ToolCall("Bash")))`
/// once the visible Bash line was promoted to current activity.
#[test]
fn replay_idle_with_quoted_ellipsis_in_bullet_fixture() {
    let dir = fixture_path("claude_idle_with_quoted_ellipsis_in_bullet");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle when plan summary settles at empty prompt, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_ellipsis_paren_in_bullet` (synthetic repaint): an
/// indented reply bullet containing `… (` must allow the empty prompt to
/// settle to Idle.
#[test]
fn replay_idle_with_ellipsis_paren_in_bullet_fixture() {
    let dir = fixture_path("claude_idle_with_ellipsis_paren_in_bullet");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle when a reply bullet with `… (` settles at an empty prompt, \
         got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_ellipsis_in_prose` and verify the detector reaches
/// `Idle` when the assistant's plan summary contains a markdown bullet whose
/// quoted string has a mid-sentence `…` followed by whitespace and more prose
/// (e.g. `- "When in doubt … memory_search before asking" → folded`).
/// Regression: `has_spinner_terminating_ellipsis` previously treated *any* `…`
/// followed by whitespace or end-of-line as a real spinner, so this kind of
/// line satisfied the spinner check and suppressed Idle. Real spinners are
/// structurally `<verb-ing>… [ (<status>)]` — after `…` there is either
/// end-of-line or, after optional whitespace, an opening `(`. Embedded `…` in
/// prose continues with arbitrary words instead.
#[test]
fn replay_idle_with_ellipsis_in_prose_fixture() {
    let dir = fixture_path("claude_idle_with_ellipsis_in_prose");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle when plan summary settles at empty prompt, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_autosuggestion` and verify the detector reaches
/// `Idle` when Claude Code parks an autosuggestion (`Try "fix lint errors"`)
/// in the empty prompt. Regression: the placeholder is rendered as real cell
/// text — `screen.contents()` cannot tell it from typed input, and `is_idle()`
/// used to read those characters and conclude the user had typed something,
/// leaving the agent stuck in `Working(None)` until heartbeat timeout.
#[test]
fn replay_idle_with_autosuggestion_fixture() {
    let dir = fixture_path("claude_idle_with_autosuggestion");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle when only an autosuggestion placeholder fills the \
         prompt, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay `claude_idle_with_autoupdate_toast` (a user-provided PTY capture)
/// and verify the detector reaches `Idle` when a finished turn settles at an
/// empty `❯` prompt while Claude Code's auto-update notification toast
/// (`✘ Auto-update failed: no write permission …`) is shown in the footer.
/// Regression: `has_active_spinner_line` treated that toast as a live spinner
/// — its leading `✘` passes `is_spinner_noise` and the trailing `…` passes the
/// spinner-ellipsis check — so `is_idle` stayed false and the agent was stuck
/// reporting `Working` until heartbeat timeout.
#[test]
fn replay_idle_with_autoupdate_toast_fixture() {
    let dir = fixture_path("claude_idle_with_autoupdate_toast");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle when a finished turn settles at an empty prompt with the \
         auto-update toast on screen, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );
}

/// Replay the `claude_rate_limit_dialog` fixture and verify the detector
/// detects `Errored(QuotaExceeded)`, and the runtime dialog handler matches
/// the screen so it can auto-select option 1 ("Stop and wait").
#[test]
fn replay_rate_limit_dialog_fixtures() {
    let dir = fixture_path("claude_rate_limit_dialog");
    let (transitions, detector) = replay_fixture_dir(dir);

    use unc_runtime::adapter::Adapter;
    use unc_runtime::types::{AgentError, AgentErrorKind};

    // The detector must recognise the quota-exceeded error.
    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        )),
        "expected Errored(QuotaExceeded), got: {transitions:?}"
    );

    // The runtime dialog handler must match the final screen.
    let screen = detector.screen_contents();
    let lower = screen.to_lowercase();
    let adapter = ClaudeAdapter;
    let dialog = adapter
        .runtime_dialogs()
        .into_iter()
        .find(|d| d.label == "rate limit options dialog")
        .expect("rate limit dialog handler is registered");
    assert!(
        dialog.matches(&lower),
        "all detect substrings must be present in the rendered screen; \
         detect={:?}, screen excerpt={:?}",
        dialog.detect,
        lower
            .lines()
            .filter(|l| !l.trim().is_empty())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        dialog.response, b"1",
        "must auto-select option 1 (stop and wait for limit to reset)"
    );
    assert_eq!(
        dialog.error,
        Some(AgentErrorKind::QuotaExceeded(None)),
        "the handler must raise the cap itself: answering option 1 parks the CLI, \
         and a parked CLI emits nothing further for the classifier to read"
    );

    // The screen classifier must keep leaving `provider_code` unset. The control
    // plane's resume warm-up guard reads exactly that: a quota signal WITHOUT a
    // live-evidence code may be a repainted transcript and is suppressed inside
    // the window, one WITH it may not be. Give the screen path a code and that
    // guard stops working.
    let screen_quota = transitions.iter().find_map(|s| match s {
        AgentState::Errored(
            err @ AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            },
        ) => Some(err),
        _ => None,
    });
    assert_eq!(
        screen_quota.and_then(|err| err.provider_code.as_deref()),
        None,
        "a screen-classified quota banner must carry no provider code"
    );
}

/// Replay `claude_rate_limit_dialog_v2` and verify detection still works
/// with Claude Code's updated wording: the error line is now
/// `You've hit your limit · resets …` (was `You're out of extra usage · resets …`)
/// and option 2 in the dialog is `Request more` (was `Upgrade your plan`).
#[test]
fn replay_rate_limit_dialog_v2_fixtures() {
    let dir = fixture_path("claude_rate_limit_dialog_v2");
    let (transitions, detector) = replay_fixture_dir(dir);

    use unc_runtime::adapter::Adapter;
    use unc_runtime::types::{AgentError, AgentErrorKind};

    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        )),
        "expected Errored(QuotaExceeded), got: {transitions:?}"
    );

    let screen = detector.screen_contents();
    let lower = screen.to_lowercase();
    let adapter = ClaudeAdapter;
    let dialog = adapter
        .runtime_dialogs()
        .into_iter()
        .find(|d| d.label == "rate limit options dialog")
        .expect("rate limit dialog handler is registered");
    assert!(
        dialog.matches(&lower),
        "all detect substrings must be present in the rendered screen; \
         detect={:?}, screen excerpt={:?}",
        dialog.detect,
        lower
            .lines()
            .filter(|l| !l.trim().is_empty())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        dialog.response, b"1",
        "must auto-select option 1 (stop and wait for limit to reset)"
    );
    assert_eq!(
        dialog.error,
        Some(AgentErrorKind::QuotaExceeded(None)),
        "the handler must raise the cap itself: answering option 1 parks the CLI, \
         and a parked CLI emits nothing further for the classifier to read"
    );

    // The screen classifier must keep leaving `provider_code` unset. The control
    // plane's resume warm-up guard reads exactly that: a quota signal WITHOUT a
    // live-evidence code may be a repainted transcript and is suppressed inside
    // the window, one WITH it may not be. Give the screen path a code and that
    // guard stops working.
    let screen_quota = transitions.iter().find_map(|s| match s {
        AgentState::Errored(
            err @ AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            },
        ) => Some(err),
        _ => None,
    });
    assert_eq!(
        screen_quota.and_then(|err| err.provider_code.as_deref()),
        None,
        "a screen-classified quota banner must carry no provider code"
    );
}

/// Replay `claude_quota_stale_scrollback` (a user-provided PTY capture) and
/// verify the detector does NOT report `Errored(QuotaExceeded)`. The screen
/// shows a stale `⎿ You've hit your session limit · resets …` banner in
/// scrollback, but the agent has legitimate updates after it: newer `●`
/// response/tool-call bullets and an active `✽ Wibbling…` spinner. The banner
/// is history, not the current state, so it must not flap the agent into
/// Errored. The recording ends mid-write, so the final state must be Working.
#[test]
fn replay_quota_stale_scrollback_fixture() {
    use unc_runtime::types::{AgentError, AgentErrorKind};

    let dir = fixture_path("claude_quota_stale_scrollback");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        !transitions.iter().any(|s| matches!(
            s,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        )),
        "stale quota banner with legitimate updates after it must not be \
         reported as QuotaExceeded, got: {transitions:?}"
    );

    assert!(
        matches!(detector.state(), AgentState::Working(_)),
        "final state must be Working (agent kept working past the stale \
         banner), got: {:?}",
        detector.state()
    );
}

/// Replay `claude_quota_idle_prompt` (a user-provided PTY capture) and verify a
/// **live** quota banner at a settled, empty `❯` prompt is reported as
/// `Errored(QuotaExceeded)` — and STAYS there — rather than flapping to `Idle`.
///
/// The session hit its session limit (`⎿ You've hit your session limit · resets
/// 3:20pm (UTC)`); the turn had just finished (`✻ Crunched for 0s`) so the screen
/// looks idle. Regression: `on_tick`'s idle arm settled any `Working | Errored`
/// state to `Idle` once the prompt was empty, so the quota block was overwritten
/// with `Idle` and never surfaced. The fix keeps/enters `Errored(QuotaExceeded)`
/// while the banner is the newest, non-stale error on screen.
#[test]
fn replay_quota_idle_prompt_fixture() {
    use unc_runtime::types::{AgentError, AgentErrorKind};

    let dir = fixture_path("claude_quota_idle_prompt");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        )),
        "expected Errored(QuotaExceeded), got: {transitions:?}"
    );

    // The turn settled at an empty prompt but the quota banner is live, so the
    // agent must remain quota-blocked, NOT idle.
    assert!(
        matches!(
            detector.state(),
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ),
        "final state must stay Errored(QuotaExceeded), got: {:?}",
        detector.state()
    );
}

/// Replay `claude_quota_newer_than_response` (a user-provided PTY capture) and
/// verify a response block discovered in the same terminal repaint cannot
/// clear a newer, live quota banner. The response is legitimate history above
/// the final `You've hit your session limit` line; it is not recovery output.
#[test]
fn replay_quota_newer_than_response_fixture() {
    use unc_runtime::types::{AgentError, AgentErrorKind};

    let dir = fixture_path("claude_quota_newer_than_response");
    let first = fs::read(dir.join("0000.bin")).expect("missing first fixture chunk");
    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));

    let transitions = detector.on_bytes(&first);
    assert!(
        matches!(
            detector.state(),
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ),
        "the newest live quota banner must win before any idle tick; \
         transitions={transitions:?}, final={:?}",
        detector.state()
    );
    assert!(
        !matches!(transitions.last(), Some(AgentState::Working(_))),
        "must not emit a trailing Working transition after the live quota banner: \
         {transitions:?}"
    );

    let (all_transitions, detector) = replay_fixture_dir(dir);
    assert!(
        all_transitions.iter().any(|s| matches!(
            s,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        )),
        "expected Errored(QuotaExceeded), got: {all_transitions:?}"
    );
    assert!(
        matches!(
            detector.state(),
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::QuotaExceeded(_),
                ..
            })
        ),
        "final replay state must remain quota-errored, got: {:?}",
        detector.state()
    );
}

/// Replay the `claude_api_error_retry` fixture (a user-provided PTY capture).
/// Claude Code is auto-retrying a failing request and renders a spinner-style
/// status line `✻ API error · Retrying in 0s · attempt 7/10` above an empty `❯`
/// prompt. The detector must report the agent as
/// `Working(Some(Retrying { reason: "API error", attempt: 7, max: Some(10) }))`
/// — NOT settle to `Idle` (the pre-fix bug: the retry line carries no `…`, so
/// it was treated as inactive and `on_tick` idled the agent while it was
/// actively erroring).
#[test]
fn replay_api_error_retry_fixtures() {
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_api_error_retry");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Working(Some(WorkingActivity::Retrying { reason, attempt, max }))
                if reason == "API error" && *attempt == 7 && *max == Some(10)
        )),
        "expected Working(Retrying{{reason:\"API error\", attempt:7, max:Some(10)}}), \
         got: {transitions:?}"
    );

    // The agent must never be reported Idle while it is retrying.
    assert!(
        !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "must not go Idle while auto-retrying an API error, got: {transitions:?}"
    );

    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::Retrying { .. }))
        ),
        "final state must be Working(Retrying), got: {:?}",
        detector.state()
    );
}

/// Replay the `claude_api_error_500` fixture and verify the detector emits
/// `Errored(Other("api_error"))` rather than silently going Idle.
#[test]
fn replay_api_error_500_fixtures() {
    let dir = fixture_path("claude_api_error_500");
    let (transitions, _detector) = replay_fixture_dir(dir);

    use unc_runtime::types::AgentError;

    assert!(
        transitions.iter().any(
            |s| matches!(s, AgentState::Errored(AgentError { provider_code: Some(c), .. }) if c == "api_error")
        ),
        "expected Errored(Other(\"api_error\")), got: {transitions:?}"
    );
}

/// Replay the `claude_api_error_notice` recordings: Claude 2.1.358 draws a
/// provider failure behind its `∷` notice marker. Each one is an error of its
/// kind, never a preview, and a failure that waits for a person stays.
#[test]
fn replay_api_error_notice_fixtures() {
    use unc_runtime::types::AgentErrorKind;

    for (status, kind) in [
        ("500", AgentErrorKind::Network),
        ("529", AgentErrorKind::Overloaded),
        ("402", AgentErrorKind::InsufficientCredits),
    ] {
        let cast = fs::read_to_string(
            fixture_path("claude_api_error_notice").join(format!("{status}.cast")),
        )
        .unwrap();
        let mut detector = {
            let mut detector =
                StateDetector::new(ClaudeAdapter.screen_parser(), Duration::from_secs(2));
            detector.resize(50, 250);
            detector
        };
        let t0 = Instant::now();
        let (mut errors, mut previews) = (Vec::new(), Vec::new());
        let mut last = t0;
        for line in cast.lines().skip(1) {
            let (at, event, data): (f64, String, String) = serde_json::from_str(line).unwrap();
            last = t0 + Duration::from_secs_f64(at);
            if event == "o" {
                errors.extend(detector.on_bytes_at(data.as_bytes(), last));
                previews.extend(adopted(&mut detector));
            }
        }
        errors.retain(|state| matches!(state, AgentState::Errored(_)));
        assert!(
            matches!(&errors[..], [AgentState::Errored(error)] if error.kind == kind),
            "{status}: {errors:?}"
        );
        assert_eq!(previews, Vec::<String>::new(), "{status}");
        detector.on_tick(last + Duration::from_secs(60));
        assert_eq!(
            matches!(detector.state(), AgentState::Errored(_)),
            kind.awaits_human(),
            "{status}: {:?}",
            detector.state()
        );
    }
}

/// Replay the `claude_api_error_connection_closed` fixture (a user-provided PTY
/// capture). Claude Code dropped its connection mid-turn and rendered
/// `● API Error: Connection closed mid-response. The response above may be
/// incomplete.` as a `●` response bullet, then settled at an empty `❯` prompt.
/// The detector must:
///   (a) emit `Errored(Other("api_error"))` so the error surfaces to the UI
///       (rather than silently going Idle as it did before), then
///   (b) settle to `Idle` once the screen is quiet — and stay there across the
///       trailing repaint chunks (no Errored↔Idle flapping), and
///   (c) never emit the incomplete-response text as a preview.
#[test]
fn replay_api_error_connection_closed_fixtures() {
    use unc_runtime::types::AgentError;

    let dir = fixture_path("claude_api_error_connection_closed");

    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));
    let far_future = Instant::now() + Duration::from_secs(60);
    let mut transitions = Vec::new();
    let mut previews = Vec::new();
    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }
        transitions.extend(detector.on_bytes(&raw));
        previews.extend(adopt_settled(&mut detector, Instant::now()));
        transitions.extend(detector.on_tick(far_future));
        previews.extend(adopted(&mut detector));
    }

    // (a) The mid-response connection drop must be reported as api_error.
    assert!(
        transitions.iter().any(
            |s| matches!(s, AgentState::Errored(AgentError { provider_code: Some(c), .. }) if c == "api_error")
        ),
        "expected Errored(Other(\"api_error\")), got: {transitions:?}"
    );

    // (b) The final state must settle Idle (the turn was abandoned, prompt is
    // empty) without the trailing repaints flapping it back to Errored.
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must settle Idle, got: {:?}",
        detector.state()
    );

    // (c) The error line carries a `●` marker but is UI chrome — it must never
    // be emitted as a preview.
    assert!(
        !previews.iter().any(|d| d
            .to_lowercase()
            .contains("response above may be incomplete")),
        "connection-closed error must not appear in previews, got: {previews:?}"
    );
}

/// Replay the `claude_api_error_overloaded_retry` fixture (a user-provided PTY
/// capture). The screen shows two `● API Error: 529 Overloaded …` banners in
/// scrollback (each followed by the control plane's idle-nudge — proof the
/// errored agent was previously mis-read as Idle) and a live auto-retry status
/// line `✻ 529 Overl… · Retrying in 31s · attempt 8/10` at the bottom above an
/// empty `❯` prompt. The detector must report
/// `Working(Some(Retrying { reason ~ "529…", attempt: 8, max: Some(10) }))` —
/// NOT settle to `Idle`. Regression: the retry line's reason segment is the
/// specific (truncated) error rather than the literal "API error", so
/// `parse_api_error_retry_line` failed to recognise it and `on_tick` idled the
/// agent while it was actively retrying.
#[test]
fn replay_api_error_overloaded_retry_fixtures() {
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_api_error_overloaded_retry");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Working(Some(WorkingActivity::Retrying { reason, attempt, max }))
                if reason.contains("529") && *attempt == 8 && *max == Some(10)
        )),
        "expected Working(Retrying{{reason:~\"529\", attempt:8, max:Some(10)}}), \
         got: {transitions:?}"
    );

    // The agent must never be reported Idle while it is retrying.
    assert!(
        !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "must not go Idle while auto-retrying an overloaded API error, got: {transitions:?}"
    );

    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::Retrying { .. }))
        ),
        "final state must be Working(Retrying), got: {:?}",
        detector.state()
    );
}

/// Replay the `claude_api_error_500_bullet` fixture (a user-provided PTY
/// capture). Claude Code rendered a provider-side failure as a `●` response
/// bullet — `● API Error: 500 Internal server error. This is a server-side
/// issue …` — rather than the `⎿  API Error: 500 {…}` tool-result form. The
/// user then typed `Retry` and the agent resumed working (a `✽ Wandering…`
/// spinner and a `● Running 1 shell command…` line sit below the banner). The
/// detector must:
///   (a) stay `Working` (the agent recovered) and never get stuck `Errored` —
///       the now-classifiable banner is stale scrollback with live work below
///       it, so `error_banner_is_stale` must suppress it; and
///   (b) never emit the banner text as a preview (it carries
///       a `●` marker but is UI chrome).
#[test]
fn replay_api_error_500_bullet_fixtures() {
    use unc_runtime::types::AgentError;

    let dir = fixture_path("claude_api_error_500_bullet");

    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));
    let far_future = Instant::now() + Duration::from_secs(60);
    let mut transitions = Vec::new();
    let mut previews = Vec::new();
    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }
        transitions.extend(detector.on_bytes(&raw));
        previews.extend(adopt_settled(&mut detector, Instant::now()));
        transitions.extend(detector.on_tick(far_future));
        previews.extend(adopted(&mut detector));
    }

    // (a) The agent recovered — it must stay Working, never Errored, and end
    // Working (not Idle: the recording ends with an active thinking spinner).
    assert!(
        !transitions
            .iter()
            .any(|s| matches!(s, AgentState::Errored(_))),
        "recovered `●`-bullet API error is stale scrollback and must not be \
         reported as Errored, got: {transitions:?}"
    );
    assert!(
        matches!(detector.state(), AgentState::Working(_)),
        "final state must be Working (agent resumed past the banner), got: {:?}",
        detector.state()
    );
    // Belt and suspenders: the api_error kind must never surface for this
    // recovered capture.
    assert!(
        !transitions.iter().any(
            |s| matches!(s, AgentState::Errored(AgentError { provider_code: Some(c), .. }) if c == "api_error")
        ),
        "recovered banner must not be classified as api_error, got: {transitions:?}"
    );

    // (b) The banner carries a `●` marker but is UI chrome — never a preview.
    assert!(
        !previews
            .iter()
            .any(|d| d.to_lowercase().contains("internal server error")),
        "bullet API-error banner must not appear in previews, got: {previews:?}"
    );
}

/// Replay the `claude_feedback_request` fixture and verify the screen parser
/// detects the feedback prompt on the final screen.
#[test]
fn replay_feedback_request_fixtures() {
    let dir = fixture_path("claude_feedback_request");
    let ReplayDetails {
        transitions,
        detector,
        previews,
    } = replay_fixture_details(dir);

    // The agent should be Idle (feedback is non-blocking).
    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle transition, got: {transitions:?}"
    );

    // The screen parser should detect the feedback prompt on the final screen.
    let screen = detector.screen_contents();
    let adapter = ClaudeAdapter;
    let feedback = adapter.screen_parser().detect_feedback_request(&screen);
    assert!(
        feedback.is_some(),
        "expected feedback request on final screen"
    );
    let req = feedback.unwrap();
    assert!(
        req.question.contains("doing this session"),
        "unexpected question: {:?}",
        req.question
    );
    assert_eq!(
        req.options.len(),
        4,
        "expected 4 options, got: {:?}",
        req.options
    );

    assert!(
        !previews
            .iter()
            .any(|d| d.to_lowercase().contains("doing this session")),
        "claude_feedback_request question must not appear in previews, got: {previews:?}"
    );
}

/// Replay the `claude_session_share_request` fixture — the SECOND step of
/// Claude's session survey, shown once the user answers the quality question:
///
/// ```text
/// ● Can Anthropic look at your session transcript to help us improve Claude Code?
///   Learn more: https://code.claude.com/docs/en/data-usage#session-quality-surveys
///   y: Yes    n: No     d: Don't ask again
/// ```
///
/// Regression: this prompt was never surfaced to the user, so the agent sat at
/// it indefinitely. Three things kept it invisible — the parser triggered only
/// on the literal "doing this session", it accepted only digit option keys and
/// only on the line directly below the question (this prompt has a `Learn more:`
/// line in between), and the supervisor emitted FeedbackRequested at most once
/// per lifetime (already spent on step one).
#[test]
fn replay_session_share_request_fixtures() {
    let dir = fixture_path("claude_session_share_request");
    let ReplayDetails {
        transitions,
        detector,
        previews,
    } = replay_fixture_details(dir);

    // The supervisor only emits FeedbackRequested while Idle, so the prompt is
    // only reachable if the screen settles.
    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle transition, got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle"
    );

    let screen = detector.screen_contents();
    let adapter = ClaudeAdapter;
    let feedback = adapter.screen_parser().detect_feedback_request(&screen);
    assert!(
        feedback.is_some(),
        "expected session-share request on final screen"
    );
    let req = feedback.unwrap();
    assert!(
        req.question.contains("session transcript"),
        "unexpected question: {:?}",
        req.question
    );
    // Letter keys, and the `Learn more:` line must not have been parsed as one.
    let parsed: Vec<(&str, &str)> = req
        .options
        .iter()
        .map(|o| (o.key.as_str(), o.label.as_str()))
        .collect();
    assert_eq!(
        parsed,
        vec![("y", "Yes"), ("n", "No"), ("d", "Don't ask again")],
        "unexpected options"
    );

    assert!(
        !previews
            .iter()
            .any(|d| d.to_lowercase().contains("session transcript")),
        "claude_session_share_request question must not appear in previews, got: {previews:?}"
    );
}

/// Replay `claude_subagent_single` and verify that a single `Explore(...)`
/// tool-call line (using the newer `●` bullet glyph) is detected as
/// `Working(Some(Subagent(_)))`.
#[test]
fn replay_subagent_single_fixture() {
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_subagent_single");
    let (transitions, _detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Working(Some(WorkingActivity::Subagent(d))) if d.contains("Validate taxonomy")
        )),
        "expected Working(Some(Subagent(\"…Validate taxonomy…\"))), got: {transitions:?}"
    );
}

/// Replay `claude_subagent_parallel` and verify the parallel-subagents
/// aggregate line (`● Running N Explore agents…`) is detected as
/// `Working(Some(Subagent(_)))`.
#[test]
fn replay_subagent_parallel_fixture() {
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_subagent_parallel");
    let (transitions, _detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Working(Some(WorkingActivity::Subagent(d)))
                if d.contains("Explore agents")
        )),
        "expected Working(Some(Subagent(\"Running N Explore agents\"))), got: {transitions:?}"
    );
}

/// Replay `claude_background_tasks` and verify the detector does NOT
/// transition to Idle while background shells/monitors are still running.
/// The screen shows "✻ Brewed for 5m 16s · 1 shell, 1 monitor still running"
/// with an empty ❯ prompt — but the agent is not idle.
#[test]
fn replay_background_tasks_fixture() {
    let dir = fixture_path("claude_background_tasks");
    let (transitions, detector) = replay_fixture_dir(dir);

    // Must see Working (the screen has content from an active session).
    assert!(
        transitions
            .iter()
            .any(|s| matches!(s, AgentState::Working(_))),
        "expected at least one Working transition, got: {transitions:?}"
    );

    // Must NOT transition to Idle while background tasks are still running.
    assert!(
        !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "must not transition to Idle while background tasks are running, got: {transitions:?}"
    );

    assert!(
        matches!(detector.state(), AgentState::Working(_)),
        "final state must be Working, got: {:?}",
        detector.state()
    );
}

/// Replay `claude_idle_with_background_agent` (a user-provided PTY capture) and
/// verify the detector does NOT report `Idle` while a backgrounded `Agent(...)`
/// subagent is still running. The screen shows `✻ Waiting for 1 background agent
/// to finish` above the input and a `◯ general-purpose … ↓ Nk tokens` manager
/// panel below it. Unlike shells/monitors, a backgrounded agent puts no
/// "↓ to manage" on the `⏵⏵` bypass line, so `is_idle` used to treat a settled
/// empty prompt as idle and the busy session was reported quiescent. The
/// screen-detector side of the fix keys off the "background agent … to finish"
/// status line (see `ClaudeScreenParser::has_background_agent_running`).
#[test]
fn replay_idle_with_background_agent_fixture() {
    let dir = fixture_path("claude_idle_with_background_agent");
    let (transitions, detector) = replay_fixture_dir(dir);

    // The agent is clearly doing work (a code-review subagent is running).
    assert!(
        transitions
            .iter()
            .any(|s| matches!(s, AgentState::Working(_))),
        "expected at least one Working transition, got: {transitions:?}"
    );

    // Must NOT transition to Idle while the background agent is still running.
    assert!(
        !transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "must not transition to Idle while a background agent is running, got: {transitions:?}"
    );

    assert!(
        matches!(detector.state(), AgentState::Working(_)),
        "final state must be Working, got: {:?}",
        detector.state()
    );
}

/// Replay `claude_subagent_bullet_flicker` and verify that a transient loss
/// of the `●` bullet on an active `Agent(...)` subagent line does NOT cause
/// the detector to regress to a stale `● Bash(git cherry-pick …)` line that
/// sits earlier on screen. Without a fix, the activity flip-flops between
/// `Subagent(…)` and `ToolCall("Bash")` at frame rate, flooding the event
/// log with `AgentStateChanged` rows.
#[test]
fn replay_subagent_bullet_flicker_fixture() {
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_subagent_bullet_flicker");
    let (transitions, detector) = replay_fixture_dir(dir);

    // Sanity: the subagent must be detected at least once.
    assert!(
        transitions.iter().any(|s| matches!(
            s,
            AgentState::Working(Some(WorkingActivity::Subagent(d)))
                if d.contains("Code review")
        )),
        "expected Working(Some(Subagent(\"…Code review…\"))), got: {transitions:?}"
    );

    // The only `Bash(...)` line on screen is `● Bash(git cherry-pick 4537955)`,
    // a completed cherry-pick from BEFORE the subagent started. It must never
    // surface as the active tool — that's the regression this test guards.
    let bash_count = transitions
        .iter()
        .filter(|s| {
            matches!(
                s,
                AgentState::Working(Some(WorkingActivity::ToolCall(n))) if n == "Bash"
            )
        })
        .count();
    assert_eq!(
        bash_count, 0,
        "active subagent must not flip-flop to stale Bash tool call, got: {transitions:?}"
    );

    // The recording ends mid-subagent (child shows `Running…`) — the final
    // state must reflect that, not the stale Bash.
    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::Subagent(ref d))) if d.contains("Code review")
        ),
        "final state must be Working(Some(Subagent(...))), got: {:?}",
        detector.state()
    );
}

/// Replay the activity repaint sequence from session 1680. Claude alternates a
/// live row's leading `●` with a blank. The later Bash row also advances its
/// elapsed timer on the blank frame. Stale `Write(...)` and completed
/// `Task Output abc123xyz` markers remain above the live row throughout.
#[test]
fn replay_claude_activity_timer_flicker_fixture() {
    let (transitions, detector) = replay_fixture_dir(fixture_path("claude_activity_timer_flicker"));

    let task_output = WorkingActivity::ToolCall("Task Output abc123xyz".to_string());
    let task_output_idx = transitions
        .iter()
        .position(|state| state == &AgentState::Working(Some(task_output.clone())))
        .expect("blocking TaskOutput panel must be classified as tool activity");

    let running_idx = transitions
        .iter()
        .position(|state| {
            matches!(
                state,
                AgentState::Working(Some(WorkingActivity::ToolCall(detail)))
                    if detail.starts_with("Running UNC_ARTIFACTS_DIR=")
            )
        })
        .expect("timed Bash activity must appear in the fixture");

    assert!(
        !transitions[task_output_idx + 1..].iter().any(|state| {
            matches!(
                state,
                AgentState::Working(Some(WorkingActivity::ToolCall(detail))) if detail == "Write"
            )
        }),
        "TaskOutput marker loss must not regress to the stale Write row: {transitions:?}"
    );
    assert!(
        !transitions[running_idx + 1..]
            .iter()
            .any(|state| state == &AgentState::Working(Some(task_output.clone()))),
        "timer repaint must not regress from the live Bash row to stale TaskOutput: {transitions:?}"
    );
    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall(ref detail)))
                if detail.starts_with("Running UNC_ARTIFACTS_DIR=")
        ),
        "final activity must remain the live timed Bash row: {:?}",
        detector.state()
    );
}

/// Replay the `claude_usage_screen` fixture (PTY capture of `/usage` rendering)
/// through a vt100 parser, then verify `parse_usage_screen_at` extracts the
/// expected three windows with parsed reset timestamps.
#[test]
fn replay_usage_screen_fixture() {
    use chrono::{NaiveDate, TimeZone, Utc};

    let dir = fixture_path("claude_usage_screen");
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    // Replay through a vt100 screen at the same dimensions we use in the
    // detector elsewhere.
    let mut parser = vt100::Parser::new(50, 250, 0);
    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if !raw.is_empty() {
            parser.process(&raw);
        }
    }
    let screen = parser.screen().contents();

    // Anchor "now" before the recorded reset times so the time-only "12:30pm"
    // resolves to today (rather than tomorrow due to next-occurrence rollover).
    let now = Utc.from_utc_datetime(
        &NaiveDate::from_ymd_opt(2026, 5, 7)
            .unwrap()
            .and_hms_opt(9, 0, 0)
            .unwrap(),
    );
    let parsed = parse_usage_screen_at(&screen, now);

    let today_1230 = Utc.from_utc_datetime(
        &NaiveDate::from_ymd_opt(2026, 5, 7)
            .unwrap()
            .and_hms_opt(12, 30, 0)
            .unwrap(),
    );
    let may14_0300 = Utc.from_utc_datetime(
        &NaiveDate::from_ymd_opt(2026, 5, 14)
            .unwrap()
            .and_hms_opt(3, 0, 0)
            .unwrap(),
    );

    assert_eq!(
        parsed.five_hour,
        Some(UsageWindow {
            utilization_pct: 50,
            resets_at: Some(today_1230),
        }),
        "5h window mismatch (rendered screen):\n{screen}",
    );
    assert_eq!(
        parsed.seven_day,
        Some(UsageWindow {
            utilization_pct: 7,
            resets_at: Some(may14_0300),
        }),
        "7d-all window mismatch",
    );
    assert_eq!(
        parsed.seven_day_sonnet,
        Some(UsageWindow {
            utilization_pct: 3,
            resets_at: Some(may14_0300),
        }),
        "7d-Sonnet window mismatch",
    );
}

/// Replay `claude_calling_status` and verify the in-flight tool-call status
/// line (`● Calling unc, running 8 shell commands…` with a `⎿  $ …` detail
/// beneath it) is never adopted as a `Responding` preview. The line carries
/// the `●` response marker, but its spinner-terminating `…` and `⎿` detail
/// make it transient tool chrome, not message prose.
#[test]
fn replay_calling_status_does_not_pollute_previews() {
    let all_previews = replay_fixture_previews(fixture_path("claude_calling_status"));

    assert!(
        !all_previews
            .iter()
            .any(|d| d.to_lowercase().contains("calling unc")
                || d.to_lowercase().contains("shell command")),
        "in-flight tool-call status must not appear in previews, got: {all_previews:?}"
    );
}

/// Replay `claude_wrapped_tool_status` (a user-provided PTY capture at 120
/// columns) and verify a tool-summary status line that **wraps** across two
/// terminal rows is not emitted as a preview.
///
/// The screen shows:
///
/// ```text
/// ● I'll start by getting my task assignment.
///
///   Searching for 18 patterns, reading 6 files, listing 2 directories, calling unc, metabase 6 times, running 6 shell
///   commands…
///   ⎿  lambda/novels-chat/src/http/index.ts
/// ```
///
/// The `●` marker on the status row is animated (it toggles with a blank), so
/// on the frames where it is painted the row looks like a response-marker line
/// whose text carries no terminating `…`: the ellipsis wrapped onto the next
/// row. The counters change on every redraw (`7 patterns` → `8 patterns` → …),
/// so read as a message, each redraw would be a new response block and a new
/// `Responding` label under the same `response_id`. The wrapped-status gate
/// folds the continuation row and keeps every such frame out of the previews.
#[test]
fn replay_wrapped_tool_status_does_not_pollute_previews() {
    let all_previews = replay_fixture_previews(fixture_path("claude_wrapped_tool_status"));

    assert!(
        !all_previews.iter().any(|d| {
            let d = d.to_lowercase();
            d.contains("searching for") || d.contains("shell") || d.contains("metabase")
        }),
        "wrapped in-flight tool status must not appear in previews, got: {all_previews:?}"
    );

    // Guard against the test passing because nothing is emitted at all: the
    // genuine assistant prose on the same screen must still be previewed.
    assert!(
        all_previews
            .iter()
            .any(|d| d.contains("I'll start by getting my task assignment.")),
        "genuine current-turn prose must still be previewed, got: {all_previews:?}"
    );
}

/// Replay `claude_timed_tool_status` (a user-provided PTY capture) and verify
/// Claude Code's **description-style** running-tool bullet is not emitted as a
/// preview. The screen shows:
///
/// ```text
/// ● Running engine, trpc, mcp suites · 1m 41s
///   ⎿  $ cd app 2>/dev/null; pnpm vitest run tests/engine/ … (1m 41s)
///      (ctrl+b to run in background)
/// ✻ Reticulating… (9m 15s · ↓ 16.6k tokens)
/// ```
///
/// The bullet is the agent-written Bash `description` plus an elapsed timer —
/// no `Name(args)` and no spinner-terminating `…`, so every pre-existing gate
/// missed it and the line leaked into the chat transcript as a grey assistant
/// message (and counted as a new response block for state detection).
#[test]
fn replay_timed_tool_status_does_not_pollute_previews() {
    let ReplayDetails {
        detector,
        previews: all_previews,
        ..
    } = replay_fixture_details(fixture_path("claude_timed_tool_status"));

    assert!(
        !all_previews.iter().any(|d| {
            let d = d.to_lowercase();
            d.contains("running engine") || d.contains("trpc, mcp suites")
        }),
        "description-style running-tool bullet must not appear in previews, got: {all_previews:?}"
    );

    // The capture is a single in-flight tool call with no assistant prose on
    // screen, so nothing at all should be previewed.
    assert!(
        all_previews.is_empty(),
        "no previews expected from this capture, got: {all_previews:?}"
    );

    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall(name)))
                if name == "Running engine, trpc, mcp suites"
        ),
        "timed tool-status fixture should report Working(Some(ToolCall(\"Running engine, trpc, mcp suites\")), got {:?}",
        detector.state()
    );
}

/// Replay `claude_untimed_description_status` (a user-provided PTY capture) and
/// verify that the earliest frame of a description-style tool call — before
/// Claude Code paints an elapsed timer or a `$ ` shell echo — is not emitted
/// as a preview. The screen
/// shows, e.g.:
///
/// ```text
/// ● Let me pull key memories: …
/// ● Finding buildExampleFolder definition
///   ⎿  …
/// ```
///
/// and later, for a Read tool call:
///
/// ```text
/// ● Reading src/sample/module/recipes/banner.md
///   ⎿  src/sample/module/recipes/placeholder.md
/// ```
///
/// Regression: neither bullet has a trailing timer, a `$ ` echo, or a
/// spinner-terminating `…`, so every pre-existing gate (including the
/// existing `marker_is_timed_tool_status` timer/`$ ` signals) missed both —
/// they leaked into the chat transcript as grey assistant messages, each
/// displacing the genuine "Let me pull key memories…" preview.
#[test]
fn replay_untimed_description_status_does_not_pollute_previews() {
    let ReplayDetails {
        detector,
        previews: all_previews,
        ..
    } = replay_fixture_details(fixture_path("claude_untimed_description_status"));

    assert!(
        !all_previews.iter().any(|d| {
            let d = d.to_lowercase();
            d.contains("finding buildexamplefolder")
                || d.contains("finding rendersamplebanner")
                || d.contains("reading src/sample/module/recipes/banner.md")
        }),
        "untimed description-style tool bullets must not appear in previews, got: {all_previews:?}"
    );

    // Guard against the test passing because nothing is emitted at all: the
    // genuine assistant prose on screen throughout the capture must still be
    // previewed.
    assert!(
        all_previews
            .iter()
            .any(|d| d.contains("Let me pull key memories")),
        "genuine current-turn prose must still be previewed, got: {all_previews:?}"
    );

    // Bonus: the fix reuses `classify_timed_tool_status_tool_call`, so the
    // detector also reports the in-flight Read tool call instead of
    // `Working(None)`.
    assert!(
        matches!(
            detector.state(),
            AgentState::Working(Some(WorkingActivity::ToolCall(name)))
                if name == "Reading src/sample/module/recipes/banner.md"
        ),
        "untimed description-status fixture should report \
         Working(Some(ToolCall(\"Reading src/sample/module/recipes/banner.md\"))), got {:?}",
        detector.state()
    );
}

/// Replay `claude_stale_delta_prev_turn` (a user-provided PTY capture) and
/// verify the `Responding` preview never surfaces a *previous* turn's
/// answer. At the captured point the screen shows a finished assistant message
/// (`Demo updated with decorative banner…`, and an earlier `Dropped the
/// open-in-new-tab…`) sitting ABOVE a newer user message (`❯ check how we
/// display big drawers…`) that the agent is still working on (it is reading a
/// file / "still thinking"). The latest `●` block is therefore from a prior
/// turn: `latest_response_is_current_turn` rejects it, so it is never
/// adopted as the current turn's preview.
#[test]
fn replay_stale_delta_prev_turn_fixture() {
    let all_previews = replay_fixture_previews(fixture_path("claude_stale_delta_prev_turn"));

    assert!(
        !all_previews
            .iter()
            .any(|d| d.contains("Demo updated with decorative banner")
                || d.contains("Painted the blue-on-red-box")),
        "previous-turn answer must not be emitted as a preview, got: {all_previews:?}"
    );
}

/// Recorded torn repaint (Claude Code 2.1.282, 250 columns).
/// `0000.bin` is a snapshot of the screen before the burst; `0001`–`0003` are
/// the three PTY reads of one repaint as recorded. The second read ends right
/// after `● Callin`, leaving the row reading `● Callink_user for unrelated
/// questions…` (the tail of the old row); the third completes it to
/// `● Calling unc…`. Production previewed the torn row. The rest
/// are spinner-only repaints.
#[test]
fn replay_torn_tool_row_is_not_previewed() {
    let all_previews =
        replay_fixture_burst_previews(fixture_path("claude_torn_frame_tool_row"), |_| {});
    assert!(
        !all_previews.iter().any(|d| d.contains("Callin")),
        "a half-repainted row must not be previewed, got: {all_previews:?}"
    );
}

/// Recorded torn repaint (same session). The session log delivered the
/// message first, so it is acked before the burst. `0001.bin` is the recorded
/// 4095-byte read that stops mid-line at `…outside the`; production previewed
/// that prefix under the next response_id, after the final `AgentMessage`.
/// The recording ends there, so `0002.bin` is a synthesized completing read
/// that paints the rest of the line and shows the cursor.
#[test]
fn replay_torn_prefix_of_finalized_message_is_not_previewed() {
    let all_previews =
        replay_fixture_burst_previews(fixture_path("claude_torn_frame_after_message"), |d| {
            d.acknowledge_jsonl_message(
                "Checking with Al whether plants grown in a test outside the planters are \
                 healthy; I'll reply once we confirm.",
            );
        });
    assert!(
        all_previews.is_empty(),
        "a finalized message must not be previewed from a torn repaint, got: {all_previews:?}"
    );
}

/// Replay `claude_interrupt_idle` (a user-provided PTY capture of clicking the
/// status-bar interrupt button mid-tool-call). After the ESC interrupt the
/// screen settles to an empty `❯` prompt with `⎿ Interrupted · What should
/// Claude do instead?` on it, so the detector must reach `Idle`. Regression:
/// interrupting an agent left its status stuck on "Working" — though that bug
/// lived in the JSONL turn tracker (see
/// `claude_jsonl::interrupt_tool_result_clears_turn_in_progress`), this guards
/// the screen-detector half: the interrupted prompt must be recognised as idle.
#[test]
fn replay_interrupt_idle_fixture() {
    let dir = fixture_path("claude_interrupt_idle");
    let (transitions, detector) = replay_fixture_dir(dir);

    assert!(
        transitions.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected Idle when the interrupted turn settles at an empty prompt, \
         got: {transitions:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle after an interrupt"
    );
}

/// Replay `claude_idle_repaint_no_flap` (a user-provided PTY capture) with a
/// realistic idle threshold and a per-frame tick, and verify the detector does
/// NOT flap `Idle → Working` when an already-idle screen merely repaints.
///
/// The recording is a coordinator that has settled to an empty `❯` prompt
/// (`✻ Worked for 4s`, final `●` message, `✘ Auto-update failed …` toast).
/// A later chunk is a pure repaint of that same idle screen — only the toast's
/// left padding shifts. Before the fix, every such repaint produced a visible
/// content diff and woke `Idle → Working`, which then re-idled after the
/// threshold — idle ↔ working oscillation at frame rate while the agent was
/// genuinely idle. That churn raced the control-plane quiescence/dream gate
/// (a stale `idle` snapshot fired a coordinator dream after a repaint had
/// already flipped the live state back to `working`). The fix guards the
/// `Idle` arm of `on_bytes` so benign repaints stay `Idle`.
#[test]
fn replay_idle_repaint_does_not_flap_to_working() {
    let dir = fixture_path("claude_idle_repaint_no_flap");
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing fixture dir: {dir:?}"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());
    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    // Realistic 2s idle threshold (matches `StateDetector::with_defaults`).
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_secs(2));

    let start = Instant::now();
    let mut clock = start;
    let mut all: Vec<AgentState> = Vec::new();
    let mut reached_idle = false;
    let mut flaps_after_idle = 0usize;

    for entry in &entries {
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }
        let mut step: Vec<AgentState> = detector.on_bytes(&raw);
        // Advance past the idle threshold so a settled screen can report Idle.
        clock += Duration::from_secs(3);
        step.extend(detector.on_tick(clock));

        for s in &step {
            if reached_idle && matches!(s, AgentState::Working(_)) {
                flaps_after_idle += 1;
            }
            if matches!(s, AgentState::Idle) {
                reached_idle = true;
            }
        }
        all.extend(step);
    }

    assert!(
        all.iter().any(|s| matches!(s, AgentState::Idle)),
        "expected the settled screen to report Idle, got: {all:?}"
    );
    assert_eq!(
        flaps_after_idle, 0,
        "an already-idle screen repaint must not flap Idle → Working, got: {all:?}"
    );
    assert_eq!(
        detector.state(),
        AgentState::Idle,
        "final state must be Idle, got: {:?}",
        detector.state()
    );
}

/// Replay `claude_grep_error_keywords` and verify an agent grepping this
/// codebase for its own error kinds is never reported as `Errored`. The `⎿`
/// grep-result lines contain error keywords (`Overloaded`, `rate limit`,
/// `api_error`) as substrings — tool OUTPUT, not error banners. Regression: a
/// user-captured session showed a working coordinator (grepping `wire.rs` for
/// error handling) flipped into `errored`, because `classify_error` matched
/// error keywords anywhere in a `⎿` line. The detector must stay `Working`.
#[test]
fn replay_grep_error_keywords_stays_working() {
    use unc_runtime::types::{AgentError, AgentErrorKind};

    let dir = fixture_path("claude_grep_error_keywords");
    let (transitions, detector) = replay_fixture_dir(dir);

    // The agent is clearly doing work.
    assert!(
        transitions
            .iter()
            .any(|s| matches!(s, AgentState::Working(_))),
        "expected at least one Working transition, got: {transitions:?}"
    );

    // Grep output mentioning error keywords must never be reported as an error.
    assert!(
        !transitions
            .iter()
            .any(|s| matches!(s, AgentState::Errored(_))),
        "grep results mentioning error keywords must not be reported as Errored, \
         got: {transitions:?}"
    );

    // The recording ends mid-turn (spinner still thinking) — final state Working.
    assert!(
        matches!(detector.state(), AgentState::Working(_)),
        "final state must be Working, got: {:?}",
        detector.state()
    );

    // Belt and suspenders: the Overloaded keyword in the grep output must never
    // have surfaced as a quota/overloaded error at any point.
    assert!(
        !transitions.iter().any(|s| matches!(
            s,
            AgentState::Errored(AgentError {
                kind: AgentErrorKind::Overloaded,
                ..
            })
        )),
        "the 'Overloaded' grep match must not be classified as an Overloaded error"
    );
}

/// Render fixture chunks `0..=end` of a directory through a vt100 screen,
/// matching the dimensions the detector uses elsewhere.
fn render_fixture_at(dir: &str, end: usize) -> String {
    let fixture_dir = fixture_path(dir);
    let mut parser = vt100::Parser::new(50, 250, 0);
    for i in 0..=end {
        let bin_path = fixture_dir.join(format!("{i:04}.bin"));
        if let Ok(data) = fs::read(&bin_path) {
            parser.process(&data);
        }
    }
    parser.screen().contents()
}

/// Replay `claude_ask_multiselect_r3` (a real claude 2.1.187 recording of a
/// 2-question dialog whose first question is multi-select) and verify the
/// detector surfaces the multi-select question with a CLEAN free-text label —
/// the `Next` button must not leak into `"Type something"`.
#[test]
fn replay_ask_multiselect_recording() {
    use unc_runtime::adapter::Adapter;
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_ask_multiselect_r3");
    let (transitions, _detector) = replay_fixture_dir(dir);

    // The multi-select first question must appear among the transitions, with a
    // free-text option labelled exactly "Type something" (no `— Next`).
    let multi = transitions.iter().find_map(|s| match s {
        AgentState::Working(Some(WorkingActivity::AskingUser(qs))) => {
            qs.iter().find(|q| q.multi_select).cloned()
        }
        _ => None,
    });
    let q = multi.expect("expected a multi-select AskingUser transition");
    let free = q
        .options
        .iter()
        .find(|o| o.is_free_text)
        .expect("multi-select question has a free-text option");
    assert_eq!(
        free.label, "Type something",
        "free-text label must not absorb the Next button, got: {:?}",
        free.label
    );

    // The Review/Submit screen (last chunk) is NOT an answerable dialog — it has
    // no `Enter to select … Esc to cancel` footer, so detect_ask_user → None.
    let last = fs::read_dir(fixture_path("claude_ask_multiselect_r3"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|x| x == "bin"))
        .count()
        - 1;
    let submit_screen = render_fixture_at("claude_ask_multiselect_r3", last);
    assert!(
        submit_screen.contains("Submit answers"),
        "final frame should be the Review/Submit screen, got:\n{submit_screen}"
    );
    let adapter = ClaudeAdapter;
    assert!(
        adapter
            .screen_parser()
            .detect_ask_user(&submit_screen)
            .is_none(),
        "the Review/Submit screen must not be parsed as an answerable dialog"
    );
}

/// Replay `claude_ask_wrapped_footer` (a user-provided PTY capture) and verify
/// the detector surfaces the `AskUserQuestion` dialog as
/// `Working(Some(AskingUser(...)))`. Claude Code 2.x's footer gained
/// `· n to add notes`, and on this narrow-terminal capture it wraps across two
/// rows so `Enter to select` and `Esc to cancel` land on different lines.
/// Regression: single-line footer detection missed it, the parser bailed, and
/// the runtime reported `Working(None)` — no answerable dialog, so the user's
/// submitted answer had nowhere to route.
#[test]
fn replay_ask_wrapped_footer_fixture() {
    use unc_runtime::types::WorkingActivity;

    let dir = fixture_path("claude_ask_wrapped_footer");
    let (transitions, _detector) = replay_fixture_dir(dir);

    let asking = transitions.iter().find_map(|s| match s {
        AgentState::Working(Some(WorkingActivity::AskingUser(qs))) => Some(qs.clone()),
        _ => None,
    });
    let qs =
        asking.expect("wrapped two-row footer must be detected as Working(Some(AskingUser(...)))");
    let q = &qs[0];
    assert!(
        q.options.len() >= 2,
        "both options must be parsed, got: {:?}",
        q.options
    );
    assert!(
        q.options
            .iter()
            .any(|o| o.label.contains("Full per-workflow"))
            && q.options
                .iter()
                .any(|o| o.label.contains("Coordinator only")),
        "expected the two config options, got: {:?}",
        q.options
    );
}

/// In this session recording, Claude paints its `☐ Model switch` dialog ("Opus 5.5's
/// safeguards flagged this session…") while a Bash call is still running. The
/// tool row behind the dialog blinks its `●` every ~0.6s, which counts as
/// output and keeps the 2s idle gate shut. The dialog must be published within
/// a second of its paint and stay published through every blink.
///
/// `0000.bin` is a vt100 snapshot taken before cast event 1434. `0001`..`0046`
/// are events 1434..1479 (the dialog paint and 25s of blinking); `0047`..`0058`
/// are events 3852..3863, the repaints after the user opened the terminal.
/// The 2372 events between them only toggle the marker and end on the same
/// screen. The export ends inside the last repaint: `0058.bin` clears the
/// screen and the read that would repaint the dialog was never recorded.
/// `offsets_ms.txt` holds each read's recorded offset from event 1434.
#[test]
fn replay_model_switch_dialog_over_a_blinking_tool_row() {
    use unc_runtime::detector::ASK_USER_SETTLE;

    let dir = fixture_path("claude_model_switch_dialog");
    let offsets: Vec<(String, u64)> = fs::read_to_string(dir.join("offsets_ms.txt"))
        .unwrap()
        .lines()
        .map(|l| {
            let (name, ms) = l.split_once(' ').unwrap();
            (name.to_string(), ms.parse().unwrap())
        })
        .collect();

    // The production idle threshold: the bug lived behind it.
    let mut detector = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::from_secs(2));
    let t0 = Instant::now();
    detector.on_bytes_at(&fs::read(dir.join("0000.bin")).unwrap(), t0);
    // The session log owns activity in production and reports the open Bash.
    detector.note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into())));

    let tick = Duration::from_millis(200);
    // Feed every read, then stop one tick later: inside the settle window
    // that the truncated last repaint opened.
    let last = Duration::from_millis(offsets.last().unwrap().1);
    let end = last + tick;
    assert!(tick < ASK_USER_SETTLE);
    let mut published: Vec<(Duration, AgentState)> = Vec::new();
    let mut next = offsets.iter().peekable();
    let mut elapsed = Duration::ZERO;
    while elapsed <= end {
        while let Some((name, ms)) = next.next_if(|(_, ms)| Duration::from_millis(*ms) <= elapsed) {
            let at = t0 + Duration::from_millis(*ms);
            let raw = fs::read(dir.join(name)).unwrap();
            for state in detector.on_bytes_at(&raw, at) {
                published.push((Duration::from_millis(*ms), state));
            }
        }
        for state in detector.on_tick(t0 + elapsed) {
            published.push((elapsed, state));
        }
        elapsed += tick;
    }

    let (at, AgentState::Working(Some(WorkingActivity::AskingUser(questions)))) = &published[0]
    else {
        panic!("first transition must be AskingUser, got {published:?}");
    };
    assert!(
        *at <= Duration::from_secs(1),
        "the dialog was published {at:?} after it was painted"
    );
    assert_eq!(
        published.len(),
        1,
        "the dialog stays published through the blinking and the resize repaints: {published:?}"
    );

    // Nothing repaints the dialog after the truncated repaint, so once that
    // absence settles the log's open Bash call takes the activity back.
    assert_eq!(
        detector.on_tick(t0 + last + ASK_USER_SETTLE),
        vec![AgentState::Working(Some(WorkingActivity::ToolCall(
            "Bash".into()
        )))]
    );

    let q = &questions[0];
    assert!(
        q.title
            .starts_with("Opus 5.5's safeguards flagged this session.")
            && !q.title.contains('│'),
        "title: {:?}",
        q.title
    );
    let labels: Vec<&str> = q.options.iter().map(|o| o.label.as_str()).collect();
    assert_eq!(
        labels,
        [
            "Switch automatically — Continue on Opus 4.8 now, and switch without asking from now on",
            "Stay on Opus 5.5 — Stop here without switching, and ask me each time a message is flagged",
            "Type something.",
        ]
    );
}

/// Keep each cast output event intact so short-lived composer states survive replay.
/// Returns the chunk count and the header's recorded `(rows, cols)`.
fn cast_to_binary_chunks(
    cast_path: &Path,
    out_dir: &Path,
) -> std::io::Result<(usize, Option<(u16, u16)>)> {
    fs::create_dir_all(out_dir)?;
    let content = fs::read_to_string(cast_path)?;
    let mut lines = content.lines();
    let geometry = lines.next().and_then(cast_header_geometry);
    let mut chunk_num = 0;
    for line in lines {
        let frame: serde_json::Value = serde_json::from_str(line)?;
        if frame.get(1).and_then(|v| v.as_str()) != Some("o") {
            continue;
        }
        if let Some(data) = frame.get(2).and_then(|v| v.as_str()) {
            // Fixed width past any realistic event count, so a file-name sort
            // replays chunks in recorded order.
            fs::write(out_dir.join(format!("{chunk_num:08}.bin")), data.as_bytes())?;
            chunk_num += 1;
        }
    }
    Ok((chunk_num, geometry))
}

#[test]
fn cast_conversion_preserves_output_boundaries() {
    let dir = tempfile::tempdir().unwrap();
    let cast = dir.path().join("session.cast");
    fs::write(
        &cast,
        "{}\n[0.1,\"o\",\"first\"]\n[0.2,\"i\",\"ignored\"]\n[0.3,\"o\",\"second\"]\n",
    )
    .unwrap();
    let out = dir.path().join("out");
    assert_eq!(cast_to_binary_chunks(&cast, &out).unwrap(), (2, None));
    assert_eq!(fs::read(out.join("00000000.bin")).unwrap(), b"first");
    assert_eq!(fs::read(out.join("00000001.bin")).unwrap(), b"second");
}

#[test]
fn replay_source_orders_chunks_past_ten_thousand_events() {
    let dir = tempfile::tempdir().unwrap();
    let mut cast = String::from("{\"version\":2,\"width\":80,\"height\":24}\n");
    for event in 0..10_001 {
        cast.push_str(&format!("[0.0,\"o\",\"{event}\"]\n"));
    }
    fs::write(dir.path().join("session.cast"), cast).unwrap();
    let source = replay_source(dir.path());
    assert_eq!(source.chunks.len(), 10_001);
    for (event, chunk) in source.chunks.iter().enumerate() {
        assert_eq!(fs::read_to_string(chunk).unwrap(), event.to_string());
    }
}

#[test]
fn replay_source_uses_the_recorded_geometry() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("pty")).unwrap();
    fs::write(
        dir.path().join("pty/session.cast"),
        "{\"version\":2,\"width\":33,\"height\":7}\n[0.1,\"o\",\"\\u001b[999;999HZ\"]\n",
    )
    .unwrap();
    let mut source = replay_source(dir.path());
    for chunk in &source.chunks {
        source.detector.on_bytes(&fs::read(chunk).unwrap());
    }
    let screen = source.detector.screen_contents();
    let rows: Vec<&str> = screen.lines().collect();
    assert_eq!(rows.len(), 7, "{screen:?}");
    assert_eq!(rows[6].chars().count(), 33, "{screen:?}");
    assert!(rows[6].ends_with('Z'), "{screen:?}");
}

/// The recorded unframed input splits at byte 2048. The first paste token
/// has valid syntax even though it represents only part of the message.
#[test]
fn replay_split_paste_preserves_partial_and_mixed_composers() {
    use unc_runtime::adapter::ComposerState;

    let adapter = ClaudeAdapter;
    let mut detector = StateDetector::new(adapter.screen_parser(), Duration::ZERO);
    let dir = fixture_path("claude_split_paste");
    for i in 0..7 {
        detector.on_bytes(&fs::read(dir.join(format!("{i:04}.bin"))).unwrap());
    }
    let ComposerState::Text(placeholder, _) = detector.composer_state() else {
        panic!("collapsed paste must be visible text");
    };
    assert_eq!(placeholder, "[Pasted text #1 +12 lines]");
    detector.on_bytes(&fs::read(dir.join("0007.bin")).unwrap());
    let ComposerState::Text(text, _) = detector.composer_state() else {
        panic!("mixed paste must remain visible text");
    };
    assert!(
        text.starts_with("[Pasted text #1 +12 lines]_KEY`)"),
        "{text}"
    );
    assert!(text.ends_with("with the full answer)"), "{text}");
}

/// The terminal size an asciicast v2 header line records, as `(rows, cols)`.
fn cast_header_geometry(header: &str) -> Option<(u16, u16)> {
    let header: serde_json::Value = serde_json::from_str(header).ok()?;
    let dimension = |key: &str| {
        header
            .get(key)
            .and_then(serde_json::Value::as_u64)
            .and_then(|value| u16::try_from(value).ok())
    };
    Some((dimension("height")?, dimension("width")?))
}

/// A recording ready to replay: its chunks in recorded order, a Claude
/// detector at the recorded terminal size (default size when the recording
/// carries none), and the temp dir holding converted chunks.
struct ReplaySource {
    detector: StateDetector,
    chunks: Vec<PathBuf>,
    _temp_dir: Option<tempfile::TempDir>,
}

fn replay_source(input_dir: &Path) -> ReplaySource {
    let (bin_dir, geometry, temp_dir) = prepare_recording_dir(input_dir);
    let mut chunks: Vec<PathBuf> = fs::read_dir(&bin_dir)
        .unwrap_or_else(|_| panic!("cannot read {bin_dir:?}"))
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "bin"))
        .collect();
    chunks.sort();
    let parser = ClaudeAdapter.screen_parser();
    let detector = match geometry {
        Some((rows, cols)) => {
            let mut detector = StateDetector::new(parser, Duration::ZERO);
            detector.resize(rows, cols);
            detector
        }
        None => StateDetector::new(parser, Duration::ZERO),
    };
    ReplaySource {
        detector,
        chunks,
        _temp_dir: temp_dir,
    }
}

/// Detect recording format and prepare binary chunks.
/// Returns the directory containing .bin files, the recorded `(rows, cols)`
/// when a cast header carries them, and a temp dir (if created).
fn prepare_recording_dir(
    input_dir: &Path,
) -> (PathBuf, Option<(u16, u16)>, Option<tempfile::TempDir>) {
    // Check for .bin files
    if let Ok(entries) = fs::read_dir(input_dir) {
        if entries
            .filter_map(|e| e.ok())
            .any(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        {
            return (input_dir.to_path_buf(), None, None);
        }
    }

    // A .cast file in the pty/ subdirectory, else one directly inside.
    let cast_in_pty = input_dir.join("pty/session.cast");
    let cast = if cast_in_pty.exists() {
        Some(cast_in_pty)
    } else {
        fs::read_dir(input_dir).ok().and_then(|entries| {
            entries
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .find(|path| path.extension().is_some_and(|ext| ext == "cast"))
        })
    };
    if let Some(cast) = cast {
        let temp_dir = tempfile::tempdir().expect("failed to create temp dir for conversion");
        let temp_path = temp_dir.path().to_path_buf();
        eprintln!("Converting .cast file to binary chunks...");
        let (count, geometry) =
            cast_to_binary_chunks(&cast, &temp_path).expect("failed to convert cast file");
        eprintln!("Converted to {} chunks", count);
        return (temp_path, geometry, Some(temp_dir));
    }

    panic!(
        "no .bin files or .cast file found in {input_dir:?} (checked pty/session.cast and root)"
    );
}

/// A `--resume` while signed out (recorded session). The replayed banner
/// alone is a replay candidate: the detector reads AuthFailure, but nothing
/// proves it is current, so warm-up keeps suppressing it. The live footer the
/// running CLI paints ten seconds later is that proof. The banner never leaks
/// into a preview. The composer below the replayed banner proves the CLI
/// started even while the banner holds the screen out of idle.
#[test]
fn replay_claude_resume_not_logged_in_proves_auth_failure_by_its_footer() {
    use unc_runtime::types::AgentErrorKind;

    let cast = fs::read_to_string(fixture_path("claude_resume_not_logged_in").join("session.cast"))
        .unwrap();
    let mut lines = cast.lines();
    let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert_eq!(
        (header["height"].as_u64(), header["width"].as_u64()),
        (Some(50), Some(250))
    );
    let adapter = ClaudeAdapter;
    let mut detector = {
        let mut detector = StateDetector::new(adapter.screen_parser(), Duration::from_secs(600));
        detector.resize(50, 250);
        detector
    };
    let t0 = Instant::now();
    let mut previews = Vec::new();
    let mut prompt_behind_replay = false;
    for line in lines {
        let event: serde_json::Value = serde_json::from_str(line).unwrap();
        let at = event[0].as_f64().unwrap();
        let now = t0 + Duration::from_secs_f64(at);
        let footer_painted = at > 10.0;
        if !footer_painted {
            assert!(!detector.screen_reads_idle());
            prompt_behind_replay |= detector.screen_reads_prompt();
        }
        if footer_painted {
            // Everything before the footer: the replay alone.
            assert!(
                matches!(detector.state(), AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure),
                "{:?}",
                detector.state()
            );
            assert!(!detector.auth_failure_is_live());
            assert!(!detector.error_is_live());
        }
        detector.on_bytes_at(event[2].as_str().unwrap().as_bytes(), now);
        detector.on_tick(now + DELTA_SETTLE);
        previews.extend(adopted(&mut detector));
    }
    assert!(matches!(
        detector.state(),
        AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure
            && error.message.as_deref() == Some("Not logged in · Please run /login")
    ));
    assert!(detector.auth_failure_is_live());
    assert!(detector.error_is_live());
    assert!(
        prompt_behind_replay,
        "the composer behind the replayed banner reads as a prompt"
    );
    assert!(
        previews
            .iter()
            .all(|preview| !preview.contains("Not logged in")),
        "{previews:?}"
    );
}

/// The same recording as the supervisor reads it when the session log is
/// tailed: the replayed banner is transcript text, so the session settles Idle
/// with nobody typing, and the footer that comes ten seconds later raises the
/// failure once.
#[test]
fn replay_claude_resume_not_logged_in_is_idle_until_its_footer() {
    use unc_runtime::types::AgentErrorKind;

    let cast = fs::read_to_string(fixture_path("claude_resume_not_logged_in").join("session.cast"))
        .unwrap();
    let idle_threshold = Duration::from_secs(2);
    let mut detector = {
        let mut detector = StateDetector::new(ClaudeAdapter.screen_parser(), idle_threshold);
        detector.resize(50, 250);
        detector
    }
    .with_banner_proof(true);
    let t0 = Instant::now();
    let mut states = Vec::new();
    let mut last = t0;
    for line in cast.lines().skip(1) {
        let (at, _, data): (f64, String, String) = serde_json::from_str(line).unwrap();
        let now = t0 + Duration::from_secs_f64(at);
        // The production tick runs between reads; the quiet gaps settle here.
        if now.duration_since(last) > idle_threshold {
            states.extend(detector.on_tick(last + idle_threshold));
        }
        states.extend(detector.on_bytes_at(data.as_bytes(), now));
        last = now;
    }
    states.extend(detector.on_tick(last + Duration::from_secs(60)));
    assert!(
        matches!(
            &states[..],
            [AgentState::Working(None), AgentState::Idle, AgentState::Errored(error)]
                if error.kind == AgentErrorKind::AuthFailure
        ),
        "{states:?}"
    );
    assert!(detector.error_is_live() && detector.auth_failure_is_live());
}

/// A resumed prompt that quotes the sign-in footer on a row of its own, above
/// the banner that answered it. Signed in, nothing proves the banner current;
/// signed out, the footer the CLI draws above the composer does.
#[test]
fn replay_claude_resume_quoted_footer_is_not_proof() {
    use unc_runtime::types::AgentErrorKind;

    for (name, signed_out) in [("signed_in.cast", false), ("signed_out.cast", true)] {
        let cast =
            fs::read_to_string(fixture_path("claude_resume_quoted_footer").join(name)).unwrap();
        let mut detector = {
            let mut detector =
                StateDetector::new(ClaudeAdapter.screen_parser(), Duration::from_secs(2));
            detector.resize(50, 250);
            detector
        }
        .with_banner_proof(true);
        let t0 = Instant::now();
        let mut states = Vec::new();
        for line in cast.lines().skip(1) {
            let (at, _, data): (f64, String, String) = serde_json::from_str(line).unwrap();
            let now = t0 + Duration::from_secs_f64(at);
            states.extend(detector.on_bytes_at(data.as_bytes(), now));
        }
        let screen = detector.screen_contents();
        assert!(
            screen
                .lines()
                .any(|line| line.trim_end() == "  Not logged in · Run /login"),
            "{screen}"
        );
        states.extend(detector.on_tick(t0 + Duration::from_secs(60)));
        let auth_failures = states
            .iter()
            .filter(|state| {
                matches!(state, AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure)
            })
            .count();
        assert_eq!(auth_failures, usize::from(signed_out), "{name}: {states:?}");
        assert_eq!(detector.auth_failure_is_live(), signed_out, "{name}");
        assert_eq!(
            matches!(detector.state(), AgentState::Idle),
            !signed_out,
            "{name}: {states:?}"
        );
    }
}

/// A login-expiry response holds AuthFailure through the production inactivity
/// timeout and keeps the provider banner out of assistant response previews.
#[test]
fn replay_claude_login_expired_holds_auth_failure_and_recovers() {
    use unc_runtime::types::AgentErrorKind;

    let cast =
        fs::read_to_string(fixture_path("claude_login_expired").join("session.cast")).unwrap();
    for recovery in ["response", "spinner", "confirmed input"] {
        let adapter = ClaudeAdapter;
        let mut lines = cast.lines();
        let header: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
        assert_eq!(
            (header["height"].as_u64(), header["width"].as_u64()),
            (Some(50), Some(250))
        );
        let mut detector = {
            let mut detector =
                StateDetector::new(adapter.screen_parser(), Duration::from_secs(600));
            detector.resize(50, 250);
            detector
        };
        let t0 = Instant::now();
        let mut transitions = Vec::new();
        let mut previews = Vec::new();
        let mut last = t0;
        for line in lines {
            let event: serde_json::Value = serde_json::from_str(line).unwrap();
            assert_eq!(event[1], "o");
            last = t0 + Duration::from_secs_f64(event[0].as_f64().unwrap());
            transitions.extend(detector.on_bytes_at(event[2].as_str().unwrap().as_bytes(), last));
            previews.extend(adopted(&mut detector));
            transitions.extend(detector.on_tick(last + DELTA_SETTLE));
            previews.extend(adopted(&mut detector));
        }
        assert!(transitions.iter().any(|state| matches!(
            state,
            AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure
                && error.message.as_deref() == Some("Login reached its time limit · Please run /login")
        )), "{transitions:?}");
        assert!(
            previews
                .iter()
                .all(|preview| !preview.contains("Login reached its time limit")),
            "{previews:?}"
        );
        for elapsed in [601, 1200] {
            assert!(detector
                .on_tick(last + Duration::from_secs(elapsed))
                .is_empty());
            assert!(
                matches!(detector.state(), AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure)
            );
        }

        let resumed_at = last + Duration::from_secs(1201);
        match recovery {
            "response" => {
                let recovered = detector.on_bytes_at(
                    "\x1b[25;1H● Signed in. Ready to continue.".as_bytes(),
                    resumed_at,
                );
                assert!(
                    recovered
                        .iter()
                        .any(|state| matches!(state, AgentState::Working(_))),
                    "{recovered:?}"
                );
                assert_eq!(
                    detector.on_tick(resumed_at + Duration::from_secs(601)),
                    vec![AgentState::Idle]
                );
            }
            "spinner" => {
                let recovered =
                    detector.on_bytes_at("\x1b[25;1H✽ Wibbling…".as_bytes(), resumed_at);
                assert!(
                    recovered
                        .iter()
                        .any(|state| matches!(state, AgentState::Working(_))),
                    "{recovered:?}"
                );
                detector.on_tick(resumed_at + Duration::from_secs(601));
                assert!(matches!(detector.state(), AgentState::Working(_)));
            }
            _ => {
                // Merely sending input is not delivery proof. A late
                // confirmation of the input the error answered (written
                // before it appeared) is not recovery either. Confirmed entry
                // of input written after the error clears the recovery state
                // independently of whether the CLI has repainted its
                // historical banner.
                detector.note_input_sent();
                assert!(matches!(detector.state(), AgentState::Errored(_)));
                assert!(matches!(
                    detector.note_delivery_confirmed(t0),
                    AgentState::Errored(error) if error.kind == AgentErrorKind::AuthFailure
                ));
                assert_eq!(
                    detector.note_delivery_confirmed(resumed_at),
                    AgentState::Working(None)
                );
            }
        }
    }
}

/// Replay a user-provided recording directory (e.g. unzipped from the UI
/// save button). Set `RECORDING_DIR` env var to the extracted directory path.
///
/// Supports both:
/// - Directory with .bin files (pre-extracted)
/// - Directory with pty/session.cast (asciinema format, auto-converts)
///
/// Run with:
///   RECORDING_DIR=path/to/dir cargo test -p unc --test replay_pty_recording -- --ignored --nocapture replay_user_recording
#[test]
#[ignore = "requires RECORDING_DIR env var pointing to an extracted recording"]
fn replay_user_recording() {
    let dir = std::env::var("RECORDING_DIR")
        .expect("set RECORDING_DIR to the extracted recording directory");
    let dir = PathBuf::from(dir);

    let ReplaySource {
        mut detector,
        chunks: entries,
        _temp_dir,
    } = replay_source(&dir);

    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let far_future = Instant::now() + Duration::from_secs(60);

    eprintln!(
        "\n=== Replaying {} chunks from {dir:?} ===\n",
        entries.len()
    );

    for entry in &entries {
        let name = entry.file_name().unwrap().to_owned();
        let raw = fs::read(entry).unwrap();
        if raw.is_empty() {
            continue;
        }

        let transitions = detector.on_bytes(&raw);
        let composer = detector.composer_state();
        let previews = adopt_settled(&mut detector, Instant::now());
        let tick_transitions = detector.on_tick(far_future);
        let tick_previews = adopted(&mut detector);

        let has_output = !transitions.is_empty()
            || !tick_transitions.is_empty()
            || previews.is_some()
            || tick_previews.is_some();

        if std::env::var("DUMP_ALL").is_ok() {
            eprintln!(
                "--- {name:?} ({} bytes), composer: {composer:?} ---",
                raw.len()
            );
            for line in detector.screen_contents().lines() {
                let t = line.trim_end();
                if !t.is_empty() {
                    eprintln!("  | {t}");
                }
            }
        }

        // `FIXTURE_OUT=<dir>` writes each chunk's settled screen there as a
        // self-contained full repaint, which is exactly the `.bin` shape the
        // checked-in `claude_*` fixture directories use. Turning an incident
        // recording into a regression fixture is then: replay with this set,
        // pick the frames that show the shape, copy them into
        // `tests/fixtures/<name>/` renumbered from `0000.bin`.
        if let Ok(out_dir) = std::env::var("FIXTURE_OUT") {
            let out_dir = PathBuf::from(out_dir);
            fs::create_dir_all(&out_dir).unwrap();
            fs::write(out_dir.join(&name), detector.screen_state_snapshot()).unwrap();
        }

        if !has_output {
            continue;
        }

        eprintln!("--- {name:?} ({} bytes) ---", raw.len());
        if std::env::var("DUMP_SCREEN").is_ok() {
            eprintln!("  [screen]");
            for line in detector.screen_contents().lines() {
                let t = line.trim_end();
                if !t.is_empty() {
                    eprintln!("  | {t}");
                }
            }
        }

        for s in &transitions {
            if matches!(s, AgentState::Errored(_)) {
                eprintln!("  *** state: {s:?}");
            } else {
                eprintln!("  state: {s:?}");
            }
        }
        for s in &tick_transitions {
            if matches!(s, AgentState::Errored(_)) {
                eprintln!("  *** state (tick): {s:?}");
            } else {
                eprintln!("  state (tick): {s:?}");
            }
        }
        if let Some(preview) = &previews {
            let shown: String = preview.chars().take(80).collect();
            eprintln!("  responding: {shown:?}");
        }
        if let Some(preview) = &tick_previews {
            let shown: String = preview.chars().take(80).collect();
            eprintln!("  responding (tick): {shown:?}");
        }
    }

    eprintln!("\n  final state: {:?}", detector.state());
    eprintln!("=== Done ===\n");
}

/// A PTY read can end mid-banner. Splitting the `claude_api_error_500`
/// capture inside `API Error: 5…` must not publish the torn line's `Unknown`
/// ahead of the completed banner's kind: the replay reports exactly the
/// kinds the unsplit capture reports.
#[test]
fn replay_api_error_500_split_mid_banner() {
    use unc_runtime::types::{AgentError, AgentErrorKind};

    let raw = fs::read(fixture_path("claude_api_error_500").join("0000.bin")).unwrap();
    let marker = b"API Error: 5";
    let split = raw
        .windows(marker.len())
        .position(|window| window == marker)
        .expect("banner in capture")
        + marker.len();

    let api_error_kinds = |states: &[AgentState]| -> Vec<AgentErrorKind> {
        states
            .iter()
            .filter_map(|state| match state {
                AgentState::Errored(AgentError {
                    kind,
                    provider_code: Some(code),
                    ..
                }) if code == "api_error" => Some(kind.clone()),
                _ => None,
            })
            .collect()
    };

    let t0 = Instant::now();
    let far_future = t0 + Duration::from_secs(60);

    let mut whole = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::from_millis(0));
    let mut unsplit = whole.on_bytes_at(&raw, t0);
    unsplit.extend(whole.on_tick(far_future));
    let expected = api_error_kinds(&unsplit);
    assert_eq!(expected.len(), 1, "{unsplit:?}");
    assert_ne!(expected[0], AgentErrorKind::Unknown, "{unsplit:?}");

    let mut torn = StateDetector::new(ClaudeAdapter.screen_parser(), Duration::from_millis(0));
    let mut split_states = torn.on_bytes_at(&raw[..split], t0);
    split_states.extend(torn.on_bytes_at(&raw[split..], t0 + Duration::from_millis(10)));
    split_states.extend(torn.on_tick(far_future));
    assert_eq!(api_error_kinds(&split_states), expected, "{split_states:?}");
}
