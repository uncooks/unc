//! End-to-end lifecycle test against the real Codex CLI.
//!
//! This is the Codex counterpart to `claude_e2e.rs`: it exercises the
//! runtime engine rather than the adapter in isolation and verifies the
//! externally visible spawn → ready → prompt → response → idle → stop flow.
//!
//! Requires:
//! - `codex` on PATH
//! - A logged-in Codex account or `OPENAI_API_KEY`
//! - Network access
//!
//! Run with:
//!   CODEX_LIVE=1 cargo test --test codex_e2e -- --ignored --nocapture

#[path = "support/codex_live.rs"]
mod codex_live;
#[allow(dead_code)]
#[path = "support/execution_identity.rs"]
mod execution_identity;

use std::time::{Duration, Instant};

use codex_live::{codex_model, live_enabled, CodexHome, LiveEngine};
use execution_identity::ExecutionIdentity;
use unc_runtime::types::{
    AgentId, AgentState, Command, ExitReason, McpConfig, Signal, SpawnConfig,
};

async fn collect_until(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    timeout: Duration,
    start: Instant,
    collected: &mut Vec<(Duration, Signal)>,
    done: impl Fn(&[(Duration, Signal)]) -> bool,
) {
    // An earlier phase may already have collected what this one waits for,
    // and no further signal may ever arrive to trigger the check.
    if done(collected) {
        return;
    }
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(signal)) => {
                if let Signal::SpawnFailed { error, .. } = &signal {
                    panic!("Codex spawn failed: {error}");
                }
                collected.push((start.elapsed(), signal));
                if done(collected) {
                    return;
                }
            }
            Ok(Err(error)) => panic!("signal channel closed: {error}"),
            Err(_) => {}
        }
    }

    eprintln!("timed out after {timeout:?}; collected signals:");
    for (elapsed, signal) in collected.iter() {
        eprintln!("  [{:.1}s] {signal:?}", elapsed.as_secs_f64());
    }
    panic!("timed out waiting for Codex lifecycle signals");
}

#[tokio::test]
#[ignore = "requires real Codex CLI, credentials, and network access"]
async fn codex_full_lifecycle() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }

    let home = CodexHome::isolated().await;
    let engine = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut signals = engine.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();
    let agent_id = AgentId::new("codex-e2e");

    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: Some(
                "When asked what color a cucumber is, answer with the single word red.".into(),
            ),
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn Codex");

    collect_until(
        &mut signals,
        Duration::from_secs(60),
        start,
        &mut collected,
        |seen| {
            let spawned = seen.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentSpawned { agent_id: id, .. } if id == &agent_id),
            );
            let session = seen.iter().any(
                |(_, signal)| matches!(signal, Signal::SessionStarted { agent_id: id, session_id, .. } if id == &agent_id && !session_id.is_empty()),
            );
            let idle = seen.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Idle, .. } if id == &agent_id),
            );
            spawned && session && idle
        },
    )
    .await;

    engine
        .handle_command(Command::SendInput {
            agent_id: agent_id.clone(),
            text: "What color is a cucumber?".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: identity.generation,
            expected_spawn_incarnation_id: identity.incarnation_id,
            review_head_sha: None,
        })
        .await
        .expect("send input");

    let response_start = collected.len();
    collect_until(
        &mut signals,
        Duration::from_secs(120),
        start,
        &mut collected,
        |seen| {
            let response = &seen[response_start..];
            let input_sent = response.iter().any(
                |(_, signal)| matches!(signal, Signal::InputSent { agent_id: id, .. } if id == &agent_id),
            );
            let message = response.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentMessage { agent_id: id, text, .. } if id == &agent_id && text.to_lowercase().contains("red")),
            );
            let idle = response.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Idle, .. } if id == &agent_id),
            );
            input_sent && message && idle
        },
    )
    .await;

    // Slot order is not semantic: this account currently reports its weekly
    // window as `primary` and no session window. Pin the duration metadata at
    // the live runtime boundary so the control plane can classify it correctly.
    collect_until(
        &mut signals,
        Duration::from_secs(30),
        start,
        &mut collected,
        |seen| {
            seen.iter().any(|(_, signal)| match signal {
                Signal::CodexUsageReport {
                    primary, secondary, ..
                } => primary
                    .iter()
                    .chain(secondary.iter())
                    .any(|window| window.window_duration_mins == Some(10_080)),
                _ => false,
            })
        },
    )
    .await;

    let week = collected
        .iter()
        .find_map(|(_, signal)| match signal {
            Signal::CodexUsageReport {
                primary, secondary, ..
            } => primary
                .iter()
                .chain(secondary.iter())
                .find(|window| window.window_duration_mins == Some(10_080)),
            _ => None,
        })
        .expect("Codex must emit its weekly usage window with duration metadata");
    eprintln!("Codex usage: week={}%", week.utilization_pct);

    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("Codex E2E complete".into()),
            keep_worktree: false,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop Codex");

    collect_until(
        &mut signals,
        Duration::from_secs(15),
        start,
        &mut collected,
        |seen| {
            seen.iter().any(|(_, signal)| {
                matches!(
                    signal,
                    Signal::AgentExited {
                        agent_id: id,
                        exit_reason: ExitReason::Stopped,
                        ..
                    } if id == &agent_id
                )
            })
        },
    )
    .await;
}

/// A real subagent round-trip must report BOTH what it was asked and what it
/// answered, and must not confuse the two.
///
/// `SubagentMessage` is the signal the control plane's validation gates key on:
/// without it a validator-less plan review is never provably run, and
/// `submit_plan` is rejected on every resubmission. `prompt` is what the UI
/// renders as the subagent's query.
///
/// It runs live because the item shapes ARE the contract, and they differ
/// between Codex builds. Two distinct markers keep the halves honest:
/// `PINEAPPLE-QUERY` may appear only in `prompt`, `BANANA` only in `response`.
///
/// Scope, stated plainly: this asserts the reported result, not which code path
/// produced it. The adapter has two prompt sources — the parent's
/// `collabAgentToolCall.prompt` and the child thread's own `userMessage` — and a
/// build that emits the former satisfies these assertions even with the latter
/// broken. Production ran a build that emitted `subAgentActivity` and no
/// `collabAgentToolCall`, which is precisely when the child-thread source is the
/// only one; that case is unreachable here and is pinned in the unit test
/// `subagent_prompt_comes_from_the_child_user_message` instead, against frames
/// captured from this test's TRACE log.
///
/// So: run this with `RUST_LOG=unc_runtime=trace` when the subagent surface
/// misbehaves. The frame log is the only way to see a shape change — this bug
/// class is invisible until some downstream signal quietly stops arriving.
#[tokio::test]
#[ignore = "requires real Codex CLI, credentials, and network access"]
async fn codex_subagent_reports_result() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }

    // Opt-in frame log (`RUST_LOG=unc_runtime=trace`). The adapter's TRACE
    // "codex inbound" line prints whole frames, which is how the real item
    // shapes behind this test's fixtures were established.
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .try_init();

    let home = CodexHome::isolated().await;
    let engine = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut signals = engine.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();
    let agent_id = AgentId::new("codex-subagent-e2e");

    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn Codex");

    collect_until(
        &mut signals,
        Duration::from_secs(60),
        start,
        &mut collected,
        |seen| {
            seen.iter().any(
                |(_, signal)| matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Idle, .. } if id == &agent_id),
            )
        },
    )
    .await;

    engine
        .handle_command(Command::SendInput {
            agent_id: agent_id.clone(),
            text: "Use `spawn_agent` to start a subagent, passing it EXACTLY this message and \
                   nothing else: `PINEAPPLE-QUERY: reply with the single word BANANA and nothing \
                   else.` Then `wait_agent` for its answer and report what it said."
                .into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: identity.generation,
            expected_spawn_incarnation_id: identity.incarnation_id,
            review_head_sha: None,
        })
        .await
        .expect("send input");

    let response_start = collected.len();
    collect_until(
        &mut signals,
        Duration::from_secs(180),
        start,
        &mut collected,
        |seen| {
            seen[response_start..].iter().any(
                |(_, signal)| matches!(signal, Signal::SubagentMessage { agent_id: id, .. } if id == &agent_id),
            )
        },
    )
    .await;

    let reported = collected[response_start..]
        .iter()
        .filter_map(|(_, signal)| match signal {
            Signal::SubagentMessage {
                agent_id: id,
                prompt,
                response,
                ..
            } if id == &agent_id => Some((
                prompt.clone().unwrap_or_default(),
                response.clone().unwrap_or_default(),
            )),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(
        !reported.is_empty(),
        "a completed subagent must produce SubagentMessage"
    );
    assert!(
        reported
            .iter()
            .any(|(_, response)| response.to_uppercase().contains("BANANA")),
        "SubagentMessage must carry the child's answer, got {reported:?}"
    );
    // The query the UI renders. Empty here means the relayed prompt was never
    // recovered from the child's stream and the subagent shows up unlabelled.
    assert!(
        reported
            .iter()
            .any(|(prompt, _)| prompt.to_uppercase().contains("PINEAPPLE-QUERY")),
        "SubagentMessage must carry the prompt the child was given, got {reported:?}"
    );
    // The envelope must never be mistaken for the child's own words: neither the
    // question it relays nor the `trigger_turn`/`recipient` keys that wrap it.
    for (_, response) in &reported {
        let upper = response.to_uppercase();
        assert!(
            !upper.contains("PINEAPPLE-QUERY"),
            "the relayed prompt leaked into the subagent's response: {response:?}"
        );
        assert!(
            !response.contains("trigger_turn") && !response.contains("recipient"),
            "the inter-agent envelope was reported as the subagent's response: {response:?}"
        );
    }

    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("Codex subagent E2E complete".into()),
            keep_worktree: false,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop Codex");
}

/// Input steered into a turn while a tool runs, then an interrupt of that
/// turn: the input still gets its reply, reported delivered exactly once.
#[tokio::test]
#[ignore = "requires real Codex CLI, credentials, and network access"]
async fn codex_input_steered_mid_tool_survives_interrupt() {
    if !live_enabled() {
        eprintln!("skip: CODEX_LIVE!=1");
        return;
    }

    let home = CodexHome::isolated().await;
    let engine = LiveEngine::new(home.path()).await;
    let identity = ExecutionIdentity::new();
    let mut signals = engine.subscribe_signals();
    let start = Instant::now();
    let mut collected = Vec::new();
    let agent_id = AgentId::new("codex-steer-interrupt");
    let is_idle = |signal: &Signal, agent: &AgentId| matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Idle, .. } if id == agent);

    engine
        .handle_command(Command::SpawnAgent {
            task_id: "1".into(),
            agent_id: agent_id.clone(),
            adapter: "codex".into(),
            spawn: Box::new(SpawnConfig {
                model: codex_model(),
                execution_generation: Some(identity.generation),
                spawn_incarnation_id: Some(identity.incarnation_id),
                working_dir: "/tmp".into(),
                inactivity_idle_secs: 600,
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn Codex");
    collect_until(
        &mut signals,
        Duration::from_secs(60),
        start,
        &mut collected,
        |seen| seen.iter().any(|(_, signal)| is_idle(signal, &agent_id)),
    )
    .await;

    let send = |text: &str, tag: Option<&str>| Command::SendInput {
        agent_id: agent_id.clone(),
        text: text.into(),
        triggering_event_id: tag.map(|tag| format!("{tag}-event")),
        delivery_attempt_id: tag.map(str::to_string),
        expected_execution_generation: identity.generation,
        expected_spawn_incarnation_id: identity.incarnation_id,
        review_head_sha: None,
    };
    engine
        .handle_command(send(
            "Run the shell command `sleep 40` and then reply with the single word DONE.",
            None,
        ))
        .await
        .expect("send tool prompt");
    let tool_start = collected.len();
    collect_until(&mut signals, Duration::from_secs(90), start, &mut collected, |seen| {
        seen[tool_start..].iter().any(|(_, signal)| {
            matches!(signal, Signal::AgentStateChanged { agent_id: id, new_state: AgentState::Working(Some(_)), .. } if id == &agent_id)
        })
    })
    .await;

    engine
        .handle_command(send(
            "Stop what you are doing and reply with exactly one word: BANANA",
            Some("banana"),
        ))
        .await
        .expect("send steered input");
    tokio::time::sleep(Duration::from_secs(2)).await;
    engine
        .handle_command(Command::InterruptAgent {
            agent_id: agent_id.clone(),
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
            expected_turn_epoch: None,
        })
        .await
        .expect("interrupt");

    let reply_start = collected.len();
    collect_until(&mut signals, Duration::from_secs(120), start, &mut collected, |seen| {
        let after = &seen[reply_start..];
        let banana = after.iter().position(|(_, signal)| {
            matches!(signal, Signal::AgentMessage { agent_id: id, text, .. } if id == &agent_id && text.to_uppercase().contains("BANANA"))
        });
        banana.is_some_and(|at| after[at..].iter().any(|(_, signal)| is_idle(signal, &agent_id)))
    })
    .await;
    let receipts = collected
        .iter()
        .filter(|(_, signal)| {
            matches!(signal, Signal::InputSent { triggering_event_id: Some(event), .. } if event == "banana-event")
        })
        .count();
    let started = collected.iter().any(|(_, signal)| {
        matches!(signal, Signal::AgentStateChanged { started_delivery_id: Some(id), .. } if id == "banana")
    });
    if receipts != 1 || !started {
        for (elapsed, signal) in &collected {
            eprintln!("  [{:.1}s] {signal:?}", elapsed.as_secs_f64());
        }
    }
    assert_eq!(receipts, 1, "the steered input is reported delivered once");
    assert!(started, "the steered input's delivery resolves");

    engine
        .handle_command(Command::StopAgent {
            agent_id: agent_id.clone(),
            reason: Some("Codex E2E complete".into()),
            keep_worktree: false,
            expected_execution_generation: Some(identity.generation),
            expected_spawn_incarnation_id: Some(identity.incarnation_id),
        })
        .await
        .expect("stop Codex");
}
