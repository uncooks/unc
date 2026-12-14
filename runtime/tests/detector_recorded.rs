use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use unc_runtime::adapter::mock::SimpleScreenParser;
use unc_runtime::adapter::Adapter;
use unc_runtime::adapter::ClaudeAdapter;
use unc_runtime::detector::{StateDetector, DELTA_SETTLE};
use unc_runtime::types::{AgentState, WorkingActivity};

/// Adopt whatever preview has settled, as the supervisor's drain does, and
/// return its `Responding` label.
fn adopted(d: &mut StateDetector) -> Option<String> {
    match d.adopt_preview(true) {
        Some(AgentState::Working(Some(WorkingActivity::Responding(line)))) => Some(line),
        _ => None,
    }
}

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

#[test]
fn recorded_output_reaches_idle() {
    let raw = fs::read_to_string(fixture_path("detector_idle.txt")).unwrap();
    let mut d = StateDetector::new(
        Box::new(SimpleScreenParser {
            prompt: "ready>".to_string(),
            response_marker: "working: ".to_string(),
        }),
        Duration::from_millis(20),
    );

    let now = Instant::now();
    d.on_bytes_at(raw.as_bytes(), now);
    let before = d.on_tick(now + Duration::from_millis(19));
    assert!(!matches!(d.state(), unc_runtime::types::AgentState::Idle));
    assert!(!before
        .iter()
        .any(|s| matches!(s, unc_runtime::types::AgentState::Idle)));
    let t = d.on_tick(now + Duration::from_millis(21));
    assert!(
        t.iter()
            .any(|s| matches!(s, unc_runtime::types::AgentState::Idle)),
        "expected Idle, state={:?} transitions={t:?}",
        d.state()
    );
}

/// Replay interactive recording snapshots through the Claude detector,
/// printing every state transition and preview it detects.
///
/// Run with:
///   cargo test -p unc --test detector_recorded -- --ignored --nocapture replay_interactive
#[test]
#[ignore = "requires interactive recording in tests/fixtures/interactive/"]
fn replay_interactive() {
    let dir = fixture_path("interactive");
    let mut entries: Vec<_> = fs::read_dir(&dir)
        .unwrap_or_else(|_| panic!("missing {dir:?} — run record_claude_interactive first"))
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|ext| ext == "bin"))
        .collect();
    entries.sort_by_key(|e| e.file_name());

    assert!(!entries.is_empty(), "no .bin files in {dir:?}");

    let adapter = ClaudeAdapter;
    let mut d = StateDetector::new(adapter.screen_parser(), Duration::from_millis(0));

    eprintln!(
        "\n=== Replaying {} snapshots from {dir:?} ===\n",
        entries.len()
    );

    for entry in &entries {
        let name = entry.file_name();
        let raw = fs::read(entry.path()).unwrap();
        if raw.is_empty() {
            continue;
        }

        let transitions = d.on_bytes(&raw);
        // Settle the preview on its own clock and adopt it, as the
        // supervisor's drain does, before the idle tick can end the turn.
        d.settle_preview(Instant::now() + DELTA_SETTLE);
        let previews = adopted(&mut d);

        // Tick with a synthetic "far future" instant so idle detection fires
        let tick_transitions = d.on_tick(Instant::now() + Duration::from_secs(10));
        let tick_previews = adopted(&mut d);

        let has_output = !transitions.is_empty()
            || !tick_transitions.is_empty()
            || previews.is_some()
            || tick_previews.is_some();

        // Dump screen for all snapshots when DUMP_ALL is set
        if std::env::var("DUMP_ALL").is_ok() {
            eprintln!("--- {name:?} ({} bytes) ---", raw.len());
            for line in d.screen_contents().lines() {
                let t = line.trim_end();
                if !t.is_empty() {
                    eprintln!("  | {t}");
                }
            }
        }

        if !has_output {
            continue;
        }

        eprintln!("--- {name:?} ({} bytes) ---", raw.len());
        if std::env::var("DUMP_SCREEN").is_ok() {
            eprintln!("  [screen]");
            for line in d.screen_contents().lines() {
                let t = line.trim_end();
                if !t.is_empty() {
                    eprintln!("  | {t}");
                }
            }
        }

        for s in &transitions {
            eprintln!("  state: {s:?}");
        }
        for s in &tick_transitions {
            eprintln!("  state (tick): {s:?}");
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

    eprintln!("\n  final state: {:?}", d.state());
    eprintln!("=== Done ===\n");
}
