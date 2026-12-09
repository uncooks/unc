//! Live resume-flow tests for the OpenCode adapter (spec §4 Resume).
//!
//! Each test exercises one piece of the resume contract end-to-end against
//! a real `opencode serve` process. Gated behind `OPENCODE_LIVE=1` and
//! `#[ignore]` so they never run in CI by default.
//!
//! Run locally:
//!
//! ```sh
//! OPENCODE_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!     --test opencode_resume -- --ignored --test-threads=1
//! ```
//!
//! Prerequisites:
//!   - `opencode` binary on PATH.
//!   - `opencode auth login` completed for some provider.

use std::time::Duration;

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig, WorkingActivity,
};

fn live_enabled() -> bool {
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

async fn spawn_with_resume(
    eng: &RuntimeEngine,
    id: &str,
    session_id: Option<String>,
    initial_prompt: Option<&str>,
) {
    let wd = tempfile::tempdir().unwrap().keep();
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: AgentId::new(id),
        adapter: "opencode".into(),
        spawn: Box::new(SpawnConfig {
            working_dir: wd,
            inactivity_idle_secs: 3600,
            ..Default::default()
        }),
        mcp: McpConfig::default(),
        git: None,
        linked_repos: vec![],
        initial_prompt: initial_prompt.map(String::from),
        session_id,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("SpawnAgent");
}

async fn stop_agent(eng: &RuntimeEngine, id: &str) {
    let _ = eng
        .handle_command(Command::StopAgent {
            agent_id: AgentId::new(id),
            reason: None,
            keep_worktree: false,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await;
}

/// `Command::StopAgent` is fire-and-forget at the engine layer — the
/// supervisor task that owns the process-group SIGTERM→SIGKILL sequence
/// runs asynchronously and may not have reaped the Bun worker by the time
/// the test returns. Without waiting for the `AgentExited` signal, the
/// test's tokio runtime drops, aborts the supervisor mid-shutdown, and
/// leaks the worker into the host's process table. Each test calls this
/// at teardown to guarantee a clean exit.
async fn stop_and_wait(
    eng: &RuntimeEngine,
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    id: &str,
) {
    let _ = eng
        .handle_command(Command::StopAgent {
            agent_id: AgentId::new(id),
            reason: None,
            keep_worktree: false,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await;
    // Allow up to 20s (5s SIGTERM grace + slack) for the supervisor to
    // emit AgentExited. Match agent_id strictly so a stale signal from
    // a previously-stopped agent in the same test doesn't satisfy us.
    // Recv errors: `Closed` is terminal (sender gone), but `Lagged` is
    // recoverable — we must keep reading or we'd return early and miss
    // the AgentExited that's still queued, defeating the purpose.
    let want_id = AgentId::new(id);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Ok(Signal::AgentExited { agent_id, .. })) if agent_id == want_id => return,
            Ok(Ok(_)) => continue,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => return,
            Err(_) => {} // tokio timeout — keep polling
        }
    }
    tracing::warn!("stop_and_wait: AgentExited for {id} not seen within 20s");
}

/// Wait for either: (a) an `AgentStateChanged { Idle }` arrived, optionally
/// after some other activity, returning the captured `pid` and `session_id`
/// from the spawn signals; or (b) deadline.
async fn wait_ready(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
) -> Option<ReadyInfo> {
    let stop = tokio::time::Instant::now() + deadline;
    let mut pid = None;
    let mut session_id = None;
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Ok(Signal::AgentSpawned { pid: p, .. })) => pid = Some(p),
            Ok(Ok(Signal::SessionStarted {
                session_id: sid, ..
            })) => session_id = Some(sid),
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => {
                if let (Some(p), Some(s)) = (pid, session_id.clone()) {
                    return Some(ReadyInfo {
                        pid: p,
                        session_id: s,
                    });
                }
            }
            Ok(Ok(Signal::SpawnFailed { error, .. })) => panic!("SpawnFailed: {error}"),
            Ok(Ok(_)) => {}
            Ok(Err(_)) => return None,
            Err(_) => {}
        }
    }
    None
}

#[derive(Debug, Clone)]
struct ReadyInfo {
    pid: u32,
    session_id: String,
}

/// SIGKILL the opencode process group. opencode is a Node launcher that
/// forks a platform-specific Bun worker; killing only the direct child
/// (`kill -9 <pid>`) leaves the worker orphaned, holding sqlite locks and
/// quietly continuing to write to the session — which makes the resume
/// reconcile flow observe inconsistent state.
///
/// `http_supervisor::spawn_http_child` calls `setsid()` so the child is the
/// leader of its own process group, meaning `pid == pgid`. `kill(-pid, …)`
/// targets the entire group.
fn kill_pgroup_9(pid: u32) {
    use nix::sys::signal::{kill, Signal as Sig};
    use nix::unistd::Pid;
    // SIGKILL the whole group (negative pid).
    let _ = kill(Pid::from_raw(-(pid as i32)), Sig::SIGKILL);
}

/// Drain signals into a vec until either deadline or `done(snapshot)`.
async fn collect_until<F>(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    deadline: Duration,
    mut done: F,
) -> Vec<Signal>
where
    F: FnMut(&[Signal]) -> bool,
{
    let stop = tokio::time::Instant::now() + deadline;
    let mut out: Vec<Signal> = Vec::new();
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(sig)) => {
                out.push(sig);
                if done(&out) {
                    return out;
                }
            }
            Ok(Err(_)) => return out,
            Err(_) => {}
        }
    }
    out
}

// ---------------------------------------------------------------------------

/// Spawn with a deliberately-stale persisted `session_id` that opencode's
/// sqlite does not know about. The runtime must fail reset-required and must
/// not silently POST a fresh session with a stale initial-prompt snapshot.
#[tokio::test]
#[ignore]
async fn cold_db_404_requires_explicit_reset() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();

    let stale = "ses_does_not_exist_in_sqlite_xyz".to_string();
    spawn_with_resume(&eng, "cold-1", Some(stale.clone()), None).await;

    let signals = collect_until(&mut rx, Duration::from_secs(60), |signals| {
        signals.iter().any(|signal| {
            matches!(
                signal,
                Signal::SpawnFailed { agent_id, .. } if *agent_id == AgentId::new("cold-1")
            )
        })
    })
    .await;
    assert!(
        signals.iter().any(|signal| matches!(
            signal,
            Signal::SpawnFailed { agent_id, error, .. }
                if *agent_id == AgentId::new("cold-1") && error.contains("reset required")
        )),
        "missing reset-required SpawnFailed: {signals:#?}"
    );
    assert!(
        !signals.iter().any(|signal| matches!(
            signal,
            Signal::SessionStarted { agent_id, .. } if *agent_id == AgentId::new("cold-1")
        )),
        "stale resume silently created a fresh session: {signals:#?}"
    );

    stop_and_wait(&eng, &mut rx, "cold-1").await;
}

/// Spawn → capture session_id → SIGKILL opencode → spawn again with the
/// captured session_id → assert no second `SessionStarted` and that the
/// second run can drive opencode (proves reuse, not stale-recreate).
#[tokio::test]
#[ignore]
async fn serve_restart_resume_reuses_session() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();

    spawn_with_resume(&eng, "rs-1", None, None).await;
    let r1 = wait_ready(&mut rx, Duration::from_secs(60))
        .await
        .expect("first spawn not ready");
    let captured_sid = r1.session_id.clone();

    // Kill opencode. Supervisor will observe child exit, emit AgentExited.
    kill_pgroup_9(r1.pid);

    // Drain until AgentExited so the engine slot is in a quiescent state.
    let _exit = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;

    // The engine still has "rs-1" in its agents map until StopAgent. Free it.
    stop_agent(&eng, "rs-1").await;
    // Drain briefly so prior signals don't interfere with the next phase.
    let _ = collect_until(&mut rx, Duration::from_millis(500), |_| false).await;

    // Spawn fresh with the captured session id.
    spawn_with_resume(&eng, "rs-2", Some(captured_sid.clone()), None).await;

    let snap = collect_until(&mut rx, Duration::from_secs(60), |sigs| {
        sigs.iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        })
    })
    .await;

    let session_started: Vec<_> = snap
        .iter()
        .filter_map(|s| match s {
            Signal::SessionStarted { session_id, .. } => Some(session_id.clone()),
            _ => None,
        })
        .collect();
    assert!(
        session_started.is_empty(),
        "on resume the runtime must NOT emit SessionStarted, got: {session_started:?}"
    );

    // Drive a follow-up prompt to prove the resumed session is functional.
    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("rs-2"),
        text: "reply with the single word: ok".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input on resumed session");

    let post = collect_until(&mut rx, Duration::from_secs(90), |sigs| {
        sigs.iter()
            .any(|s| matches!(s, Signal::AgentMessage { .. }))
    })
    .await;
    assert!(
        post.iter()
            .any(|s| matches!(s, Signal::AgentMessage { .. })),
        "resumed session never produced an AgentMessage"
    );

    stop_and_wait(&eng, &mut rx, "rs-2").await;
}

/// Crash opencode mid-tool. On respawn, the supervisor must PATCH the
/// stale tool parts to error so opencode's session is no longer "in
/// flight". Operationally we verify that by:
///   1. Reaching Idle on the resumed run (would block forever otherwise).
///   2. Driving a fresh prompt that completes — opencode rejects new
///      `prompt_async` against an in-flight turn with a 400 BusyError, so
///      a successful follow-up proves the PATCH unstuck the session.
/// If the model happened to stream text before the kill, we additionally
/// assert that a synthetic `AgentMessage` with a fresh response_id was
/// emitted during reconcile — but that path is best-effort (depends on
/// opencode persisting partial parts to sqlite before the kill).
#[tokio::test]
#[ignore]
async fn mid_stream_crash_resume_clears_stale_state() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();

    spawn_with_resume(&eng, "mc-1", None, None).await;
    let r1 = wait_ready(&mut rx, Duration::from_secs(60))
        .await
        .expect("not ready");
    let session_id = r1.session_id.clone();

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("mc-1"),
        // Force a long-running tool call so we have a guaranteed in-flight
        // tool part to PATCH on resume. `sleep 30` keeps the assistant
        // turn busy long enough that our SIGKILL lands while the tool is
        // running, never after the turn completed.
        text: "Use the bash tool to run exactly this command: sleep 30 && echo done. Do not respond with text until the command finishes."
            .into(),
        triggering_event_id: None, delivery_attempt_id: None, expected_execution_generation: 0, expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Wait specifically for a tool-call Working state — generic Working(None)
    // would fire before any tool actually started. We need to be certain a
    // bash invocation is in flight when we kill.
    let snap = collect_until(&mut rx, Duration::from_secs(90), |sigs| {
        sigs.iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::ToolCall(_))),
                    ..
                }
            )
        })
    })
    .await;
    assert!(
        snap.iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::ToolCall(_))),
                ..
            }
        )),
        "did not observe a tool-call Working state in time; got: {snap:#?}"
    );

    // Give the tool a beat to actually start executing server-side before
    // we kill. 1s is plenty — `sleep 30` is already in flight.
    tokio::time::sleep(Duration::from_secs(1)).await;
    kill_pgroup_9(r1.pid);

    // Wait until the supervisor reports exit.
    let _ = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;
    stop_agent(&eng, "mc-1").await;
    let _ = collect_until(&mut rx, Duration::from_millis(500), |_| false).await;

    // Respawn with the captured session id.
    spawn_with_resume(&eng, "mc-2", Some(session_id), None).await;

    // Capture everything up to (and including) the second Idle. Any
    // reconcile-time synthetic AgentMessage arrives in this window.
    let post_resume = collect_until(&mut rx, Duration::from_secs(60), |sigs| {
        sigs.iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        })
    })
    .await;
    assert!(
        post_resume.iter().any(|s| matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )),
        "resumed agent never reached Idle within 60s; got: {post_resume:#?}"
    );

    // If a synthetic AgentMessage was emitted during reconcile, sanity-check
    // its response_id is fresh (counter resets on respawn → first id is 1).
    let synthetic: Vec<_> = post_resume
        .iter()
        .filter_map(|s| match s {
            Signal::AgentMessage {
                response_id, text, ..
            } => Some((*response_id, text.clone())),
            _ => None,
        })
        .collect();
    if let Some((rid, _)) = synthetic.first() {
        assert_eq!(
            *rid, 1,
            "synthetic response_id must be the first allocation post-respawn"
        );
    } else {
        eprintln!(
            "mid_stream_crash_resume_clears_stale_state: no synthetic AgentMessage \
             (no text was streamed pre-kill). PATCH-cleared resume verified via \
             follow-up prompt below."
        );
    }

    // Operational PATCH check: if the stale tool part wasn't PATCHed,
    // opencode would reject this `prompt_async` with HTTP 400 BusyError
    // and the agent would never produce an AgentMessage.
    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("mc-2"),
        text: "reply with the single word: resumed".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input on resumed session");

    let post_input = collect_until(&mut rx, Duration::from_secs(90), |sigs| {
        // Look for an AgentMessage AFTER this point — synthetic messages
        // already arrived before SendInput.
        sigs.iter()
            .filter(|s| matches!(s, Signal::AgentMessage { .. }))
            .count()
            > synthetic.len()
    })
    .await;
    let total_agent_messages = post_input
        .iter()
        .filter(|s| matches!(s, Signal::AgentMessage { .. }))
        .count();
    assert!(
        total_agent_messages > synthetic.len(),
        "follow-up prompt produced no AgentMessage — PATCH likely failed and opencode is stuck"
    );

    stop_and_wait(&eng, &mut rx, "mc-2").await;
}

// NOTE: spec §4 Resume describes a synthetic `AgentMessage` carrying
// `partial_text` from the interrupted assistant message. Verified live:
// **opencode 1.14.46 does not persist mid-stream assistant message parts
// to sqlite** — only completed (or explicitly aborted) turns are written.
// Consequently the synthetic-with-text path is unreachable end-to-end
// against the current opencode build. Unit-level coverage in
// `runtime/src/adapter/opencode_aggregator.rs::tests::
//   synthetic_resume_emits_agent_message_with_composite_id`
// and `late_delta_after_synthetic_resume_is_dropped` exercises the code
// path on synthetic inputs. Re-evaluate when opencode supports
// mid-stream durable writes; until then the operational PATCH-cleared
// path is verified by `mid_stream_crash_resume_clears_stale_state` above.

/// Crash opencode AFTER the assistant message has completed (finish=set).
/// On respawn, no synthetic AgentMessage may be emitted for that message.
#[tokio::test]
#[ignore]
async fn no_re_emit_if_completed_pre_crash() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();

    spawn_with_resume(&eng, "nr-1", None, None).await;
    let r1 = wait_ready(&mut rx, Duration::from_secs(60))
        .await
        .expect("not ready");
    let session_id = r1.session_id.clone();

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("nr-1"),
        text: "reply with: pre-crash-done".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Wait for the complete turn (AgentMessage + return to Idle).
    let _ = collect_until(&mut rx, Duration::from_secs(90), |sigs| {
        sigs.iter()
            .any(|s| matches!(s, Signal::AgentMessage { .. }))
            && sigs.iter().any(|s| {
                matches!(
                    s,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                )
            })
    })
    .await;

    kill_pgroup_9(r1.pid);
    let _ = collect_until(&mut rx, Duration::from_secs(15), |sigs| {
        sigs.iter().any(|s| matches!(s, Signal::AgentExited { .. }))
    })
    .await;
    stop_agent(&eng, "nr-1").await;
    let _ = collect_until(&mut rx, Duration::from_millis(500), |_| false).await;

    // Respawn — should NOT emit a synthetic AgentMessage for the completed
    // message. Allow 8s for any spurious emission, then assert absence.
    spawn_with_resume(&eng, "nr-2", Some(session_id), None).await;
    let snap = collect_until(&mut rx, Duration::from_secs(20), |sigs| {
        // Stop early once we reach Idle on the resumed run — any synthetic
        // AgentMessage would have already arrived during the reconcile
        // step that runs before the second Idle.
        sigs.iter().any(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        }) && sigs.len() >= 2
    })
    .await;

    let agent_messages: Vec<_> = snap
        .iter()
        .filter(|s| matches!(s, Signal::AgentMessage { .. }))
        .collect();
    assert!(
        agent_messages.is_empty(),
        "must not re-emit AgentMessage for completed pre-crash turn; got: {agent_messages:?}"
    );

    stop_and_wait(&eng, &mut rx, "nr-2").await;
}
