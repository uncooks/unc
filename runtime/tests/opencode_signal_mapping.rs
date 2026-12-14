//! Live signal-mapping tests for the OpenCode adapter (M4).
//!
//! Gated behind `OPENCODE_LIVE=1` and `#[ignore]`. Each test exercises one
//! piece of the §5 signal vocabulary end-to-end against a real `opencode
//! serve` process.
//!
//! Run baseline suite:
//!     OPENCODE_LIVE=1 cargo test --manifest-path runtime/Cargo.toml \
//!         --test opencode_signal_mapping -- --ignored
//!
//! Extra-gated brittle tests (provider-behaviour-dependent):
//!     OPENCODE_LIVE=1 OPENCODE_SUBAGENT_LIVE=1   ...   live_subagent_roundtrip
//!     OPENCODE_LIVE=1 OPENCODE_PARALLEL_LIVE=1   ...   live_parallel_tools
//!     OPENCODE_LIVE=1 OPENCODE_DOOM_LOOP_LIVE=1  ...   live_doom_loop_auto_reply

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Once};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use unc_runtime::engine::RuntimeEngine;
use unc_runtime::types::{
    AgentErrorKind, AgentId, AgentState, Command, McpConfig, Signal, SpawnConfig, WorkingActivity,
};

static INIT_TRACING: Once = Once::new();

/// Adapter logs go to the test writer so a failed live run explains itself
/// (`RUST_LOG=unc_runtime=debug` for the full firehose).
fn init_tracing() {
    INIT_TRACING.call_once(|| {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                    tracing_subscriber::EnvFilter::new("unc_runtime=info,warn")
                }),
            )
            .with_test_writer()
            .init();
    });
}

fn live_enabled() -> bool {
    init_tracing();
    std::env::var("OPENCODE_LIVE").ok().as_deref() == Some("1")
}

fn opt_enabled(name: &str) -> bool {
    std::env::var(name).ok().as_deref() == Some("1")
}

/// Model these tests spawn with, e.g.
/// `OPENCODE_TEST_MODEL=openrouter/moonshotai/kimi-k3`. Unset → let opencode
/// resolve its own default from the host's `opencode auth` state.
fn test_model() -> Option<String> {
    std::env::var("OPENCODE_TEST_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
}

/// Spawn a fresh opencode agent in its own temp working dir. Returns the
/// AgentId used.
async fn spawn_agent(
    eng: &RuntimeEngine,
    id: &str,
    model: Option<String>,
    mcp: McpConfig,
    initial_prompt: Option<&str>,
) -> AgentId {
    let wd = tempfile::tempdir().unwrap().keep();
    let mut spawn_cfg = SpawnConfig {
        working_dir: wd,
        inactivity_idle_secs: 3600,
        ..Default::default()
    };
    if let Some(m) = model {
        spawn_cfg.model = m;
    }
    let agent_id = AgentId::new(id);
    eng.handle_command(Command::SpawnAgent {
        task_id: "1".into(),
        agent_id: agent_id.clone(),
        adapter: "opencode".into(),
        spawn: Box::new(spawn_cfg),
        mcp,
        git: None,
        linked_repos: vec![],
        initial_prompt: initial_prompt.map(String::from),
        session_id: None,
        session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
        fork_from: None,
        project_slug: "unc".to_string(),
        files: Vec::new(),
    })
    .await
    .expect("spawn opencode");
    agent_id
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

/// Wait for the agent to reach `Idle` for the first time after spawn.
async fn wait_idle(rx: &mut tokio::sync::broadcast::Receiver<Signal>, deadline: Duration) -> bool {
    let stop = tokio::time::Instant::now() + deadline;
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => return true,
            Ok(Ok(Signal::SpawnFailed { error, .. })) => panic!("SpawnFailed: {error}"),
            Ok(Ok(_)) => {}
            Ok(Err(_)) => return false,
            Err(_) => {}
        }
    }
    false
}

/// Drain signals for `window` seconds after a SendInput. Returns the ordered
/// list — caller asserts patterns.
async fn collect_for(
    rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    window: Duration,
) -> Vec<Signal> {
    let stop = tokio::time::Instant::now() + window;
    let mut out = Vec::new();
    while tokio::time::Instant::now() < stop {
        match tokio::time::timeout(Duration::from_millis(300), rx.recv()).await {
            Ok(Ok(sig)) => {
                let is_idle = matches!(
                    &sig,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                );
                out.push(sig);
                if is_idle && !out.is_empty() {
                    // Idle after activity → assume turn complete.
                    return out;
                }
            }
            Ok(Err(_)) => return out,
            Err(_) => {}
        }
    }
    out
}

// ----- baseline live tests -----

#[tokio::test]
#[ignore]
async fn live_tool_roundtrip() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    let _id = spawn_agent(&eng, "lt-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("lt-1"),
        text: "Use the bash tool to run the command: echo hello-from-unc. Then say done.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let signals = collect_for(&mut rx, Duration::from_secs(120)).await;

    let mut saw_bash_tool = false;
    let mut saw_message = false;
    for s in &signals {
        match s {
            Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::ToolCall(name))),
                ..
            } if name == "bash" => saw_bash_tool = true,
            Signal::AgentMessage { text, .. } if !text.is_empty() => {
                saw_message = true;
            }
            _ => {}
        }
    }
    assert!(
        saw_bash_tool,
        "no Working(ToolCall(\"bash\")) in {:#?}",
        compact(&signals)
    );
    assert!(saw_message, "no AgentMessage in {:#?}", compact(&signals));
    stop_agent(&eng, "lt-1").await;
}

#[tokio::test]
#[ignore]
async fn live_token_throttle_flush() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "tk-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("tk-1"),
        text: "Write a 200-word reflection on persistent software craft. Take your time.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Collect until Idle, watching for TokenUsage events.
    let collected = collect_for(&mut rx, Duration::from_secs(180)).await;
    let in_stream_tokens: Vec<_> = collected
        .iter()
        .filter_map(|s| match s {
            Signal::TokenUsage { usage, .. } => Some(usage.output_tokens),
            _ => None,
        })
        .collect();

    // Stop the agent to force the final flush.
    stop_agent(&eng, "tk-1").await;
    // Drain remaining signals briefly.
    let post_stop = collect_for(&mut rx, Duration::from_secs(5)).await;
    let post_tokens: Vec<_> = post_stop
        .iter()
        .filter_map(|s| match s {
            Signal::TokenUsage { usage, .. } => Some(usage.output_tokens),
            _ => None,
        })
        .collect();

    // Spec §5: throttled in-stream emissions + one final flush on shutdown.
    // The provider may answer in a single round so in_stream_tokens might be 0
    // or 1; what matters is that *some* TokenUsage arrives across the run.
    let total = in_stream_tokens.len() + post_tokens.len();
    assert!(
        total >= 1,
        "expected ≥1 TokenUsage, got in_stream={in_stream_tokens:?} post_stop={post_tokens:?}"
    );
    // Monotonic non-decreasing on output_tokens across the full sequence.
    let mut all = in_stream_tokens.clone();
    all.extend(post_tokens);
    for w in all.windows(2) {
        assert!(
            w[1] >= w[0],
            "TokenUsage output not monotonic: {} -> {}",
            w[0],
            w[1]
        );
    }
}

#[tokio::test]
#[ignore]
async fn live_error_invalid_model() {
    // Probed against opencode 1.14.46 + Anthropic — the provider silently
    // accepted a bogus model id and ran a normal turn. session.error needs a
    // host-specific scenario (e.g. unauthenticated provider, broken /auth).
    // Gated under an extra flag so the baseline suite stays deterministic.
    if !live_enabled() || !opt_enabled("OPENCODE_ERROR_LIVE") {
        eprintln!("skip: OPENCODE_LIVE/OPENCODE_ERROR_LIVE != 1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(
        &eng,
        "er-1",
        Some("anthropic/this-model-does-not-exist-xyz".into()),
        McpConfig::default(),
        None,
    )
    .await;

    // Wait for either SpawnFailed (rejected at create_session) or Idle then
    // see a session.error after SendInput.
    let mut saw_errored = false;
    let mut saw_idle = false;
    let mut saw_spawn_failed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while tokio::time::Instant::now() < deadline && !saw_errored && !saw_spawn_failed {
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })) => saw_idle = true,
            Ok(Ok(Signal::AgentStateChanged {
                new_state: AgentState::Errored(_),
                ..
            })) => saw_errored = true,
            Ok(Ok(Signal::SpawnFailed { error, .. })) => {
                eprintln!("SpawnFailed (expected for bad model): {error}");
                saw_spawn_failed = true;
            }
            _ => {}
        }
    }

    if saw_spawn_failed {
        // Provider was rejected at session creation — this is also a valid
        // "errored" path for the test (opencode never reached Idle).
        return;
    }
    assert!(
        saw_idle,
        "neither Errored nor SpawnFailed reached and never Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("er-1"),
        text: "say hi".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .ok();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while tokio::time::Instant::now() < deadline && !saw_errored {
        if let Ok(Ok(Signal::AgentStateChanged {
            new_state: AgentState::Errored(_),
            ..
        })) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
        {
            saw_errored = true;
        }
    }
    assert!(saw_errored, "no Errored state observed");
    stop_agent(&eng, "er-1").await;
}

#[tokio::test]
#[ignore]
async fn live_heartbeat_resilience() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "hb-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    // Idle past the 15s heartbeat gap × 2 to exercise reconnect.
    tokio::time::sleep(Duration::from_secs(35)).await;

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("hb-1"),
        text: "say a single word: ok".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let collected = collect_for(&mut rx, Duration::from_secs(60)).await;
    let saw_msg = collected
        .iter()
        .any(|s| matches!(s, Signal::AgentMessage { text, .. } if !text.is_empty()));
    assert!(
        saw_msg,
        "no AgentMessage after idle+reconnect: {:#?}",
        compact(&collected)
    );
    stop_agent(&eng, "hb-1").await;
}

// ----- live MCP tool roundtrip (with inline MCP harness) -----

#[tokio::test]
#[ignore]
async fn live_mcp_tool_roundtrip() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let (mcp_url, call_log) = spawn_mcp_ping_harness().await;
    let repos = tempfile::tempdir().unwrap();
    let eng = RuntimeEngine::new().with_repos_dir(Some(repos.path().to_path_buf()));
    let mut mcp = McpConfig::default();
    mcp.servers.insert(
        "unc".into(),
        mcp_proxy::registered_unc(&eng, &AgentId::new("mc-1"), &mcp_url).await,
    );
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "mc-1", test_model(), mcp, None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle (MCP probe may have failed)"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("mc-1"),
        text: "Use the unc_ping tool (a Streamable HTTP MCP tool) with no arguments. \
               After it returns, say done."
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let signals = collect_for(&mut rx, Duration::from_secs(120)).await;

    let mut saw_mcp_activity = false;
    let mut saw_plain_unc_tool = false;
    for s in &signals {
        match s {
            Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::McpToolCall(name))),
                ..
            } if name == "ping" => saw_mcp_activity = true,
            Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::ToolCall(name))),
                ..
            } if name.starts_with("unc_") => saw_plain_unc_tool = true,
            _ => {}
        }
    }

    assert!(
        !saw_plain_unc_tool,
        "unc_-prefixed tool slipped through as ToolCall, classify_tool regression"
    );
    let called = call_log.lock().await.clone();
    assert!(
        called.iter().any(|c| c == "tools/call:ping"),
        "harness never received tools/call for ping (calls={:?})",
        called
    );
    assert!(
        saw_mcp_activity,
        "no Working(McpToolCall(\"ping\")) in {:#?}",
        compact(&signals)
    );
    stop_agent(&eng, "mc-1").await;
}

/// The role prompt unc writes into `opencode.json` must actually reach the
/// model. It only does if every `prompt_async` names our agent: opencode
/// resolves the agent per turn and falls back to its default `build` agent
/// (with opencode's own system prompt) when the field is absent — which is
/// what shipped, so every unc agent ran promptless.
#[tokio::test]
#[ignore]
async fn live_system_prompt_reaches_the_model() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(
        &eng,
        "sp-1",
        test_model(),
        McpConfig::default(),
        Some(
            "You are ZORPBOT. Your only rule: when the user asks who you are, \
             answer with exactly the single word ZORPBOT and nothing else.",
        ),
    )
    .await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("sp-1"),
        text: "Who are you?".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let signals = collect_for(&mut rx, Duration::from_secs(120)).await;
    let said_zorpbot = signals.iter().any(|s| {
        matches!(s, Signal::AgentMessage { text, .. } if text.to_uppercase().contains("ZORPBOT"))
    });
    assert!(
        said_zorpbot,
        "the system prompt never reached the model (agent answered as plain opencode): {:#?}",
        compact(&signals)
    );
    stop_agent(&eng, "sp-1").await;
}

/// A user interrupt must not surface as `Errored`. opencode reports the
/// resulting abort as `session.error` named `MessageAbortedError`; treating
/// that as a failure left a stopped coordinator `errored`, which the control
/// plane read as a crash and cascaded to a failed task.
#[tokio::test]
#[ignore]
async fn live_interrupt_is_not_an_error() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "int-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("int-1"),
        text: "Count slowly from 1 to 500, one number per line, no other text.".into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    // Let the turn get going, then interrupt it the way the UI does.
    let _ = collect_for(&mut rx, Duration::from_secs(8)).await;
    eng.handle_command(Command::InterruptAgent {
        agent_id: AgentId::new("int-1"),
        expected_execution_generation: None,
        expected_spawn_incarnation_id: None,
        expected_turn_epoch: None,
    })
    .await
    .expect("interrupt");

    let signals = collect_for(&mut rx, Duration::from_secs(60)).await;
    let errored: Vec<_> = signals
        .iter()
        .filter_map(|s| match s {
            Signal::AgentStateChanged {
                new_state: AgentState::Errored(kind),
                ..
            } => Some(kind.clone()),
            _ => None,
        })
        .collect();
    assert!(
        errored.is_empty(),
        "interrupt reported as Errored({errored:?}) in {:#?}",
        compact(&signals)
    );
    stop_agent(&eng, "int-1").await;
}

/// Context occupancy and cumulative spend come from two different opencode
/// sources and must not be crossed: `session.updated` carries running totals
/// (spend), `message.updated` carries the turn's own tokens (occupancy).
/// Feeding session totals to `ContextLength` made the UI climb past the window
/// forever (2.1M used of a 1.0M window); feeding per-message tokens to
/// `TokenUsage` — which the control plane REPLACES — reported a 30-minute
/// agent as having spent a few hundred output tokens.
#[tokio::test]
#[ignore]
async fn live_context_and_usage_semantics() {
    if !live_enabled() {
        eprintln!("skip: OPENCODE_LIVE!=1");
        return;
    }
    let model = test_model().unwrap_or_else(|| "openrouter/moonshotai/kimi-k3".to_string());
    // ContextLength needs a known window; the engine only has one via its
    // model catalog, which in production comes from the handshake.
    let catalog = std::sync::Arc::new(unc_runtime::adapter::AdapterCatalog::new(vec![
        unc_runtime::adapter::AdapterInfo {
            id: "opencode".to_string(),
            name: "OpenCode".to_string(),
            models: vec![unc_runtime::types::ModelEntry {
                tier: None,
                family: None,
                version: None,
                label: None,
                resolves_to: None,
                id: model.clone(),
                context_length: Some(262_144),
                output_limit: None,
                efforts: vec![],
            }],
        },
    ]));
    let eng = RuntimeEngine::new().with_adapter_catalog(catalog);
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "cx-1", Some(model), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    let mut context: Vec<(u64, u64)> = Vec::new();
    let mut usage: Vec<u64> = Vec::new();
    for q in ["say one", "say two", "say three"] {
        eng.handle_command(Command::SendInput {
            agent_id: AgentId::new("cx-1"),
            text: q.into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            expected_execution_generation: 0,
            expected_spawn_incarnation_id: uuid::Uuid::nil(),
            review_head_sha: None,
        })
        .await
        .expect("send input");
        for s in collect_for(&mut rx, Duration::from_secs(90)).await {
            match s {
                Signal::ContextLength {
                    tokens_used,
                    tokens_max,
                    ..
                } => context.push((tokens_used, tokens_max)),
                Signal::TokenUsage { usage: u, .. } => {
                    usage.push(u.input_tokens + u.output_tokens + u.cache_read_input_tokens)
                }
                _ => {}
            }
        }
    }

    // `TokenUsage` is throttled to one per 10s, so three quick turns yield a
    // single in-stream sample; the authoritative cumulative figure is the
    // flush the aggregator emits on shutdown.
    stop_agent(&eng, "cx-1").await;
    for s in collect_for(&mut rx, Duration::from_secs(10)).await {
        if let Signal::TokenUsage { usage: u, .. } = s {
            usage.push(u.input_tokens + u.output_tokens + u.cache_read_input_tokens);
        }
    }

    assert!(!context.is_empty(), "no ContextLength signals arrived");
    for (used, max) in &context {
        assert!(
            used <= max,
            "context {used} exceeds the window {max} — session totals leaking into ContextLength? {context:?}"
        );
    }
    // Cumulative spend only ever grows.
    for w in usage.windows(2) {
        assert!(
            w[1] >= w[0],
            "TokenUsage went backwards ({} -> {}) — per-message values reported as cumulative: {usage:?}",
            w[0],
            w[1]
        );
    }
    // The discriminator. Each turn re-reads the whole conversation, so after
    // several turns the cumulative spend is a multiple of what is actually
    // resident in the window. If the two are equal, ContextLength is being fed
    // the session's running totals — the bug — rather than the turn's own.
    // The discriminator: occupancy is what's resident RIGHT NOW, so across
    // short turns it barely moves, while cumulative spend grows by a whole
    // turn each time. If context grew like the cumulative did, ContextLength
    // is being fed the session's running totals — the bug.
    assert!(
        context.len() >= 2 && usage.len() >= 2,
        "need two samples of each: {context:?} / {usage:?}"
    );
    let context_growth = context.last().unwrap().0.saturating_sub(context[0].0);
    let usage_growth = usage.last().unwrap().saturating_sub(usage[0]);
    assert!(
        context_growth * 2 < usage_growth,
        "context grew by {context_growth} while spend grew by {usage_growth} — \
         the two token sources are crossed ({context:?} / {usage:?})"
    );
    // The pre-fix signature was both sources emitting into ContextLength, so
    // every other sample was the running total: [15016, 15021, 29989, 15073].
    // Turns this short cannot double what is resident.
    let baseline = context[0].0;
    assert!(
        context.iter().all(|(used, _)| *used < baseline * 2),
        "a context sample doubled the first one — session totals interleaved \
         into ContextLength: {context:?}"
    );
}

// ----- extra-gated brittle tests -----

#[tokio::test]
#[ignore]
async fn live_subagent_roundtrip() {
    if !live_enabled() || !opt_enabled("OPENCODE_SUBAGENT_LIVE") {
        eprintln!("skip: OPENCODE_LIVE/OPENCODE_SUBAGENT_LIVE != 1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "sa-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("sa-1"),
        text: "Use the task tool to launch a subagent of type general with the prompt: \
               'echo back exactly the phrase subagent-ok'. Wait for it to finish, then say done."
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let signals = collect_for(&mut rx, Duration::from_secs(240)).await;

    let mut saw_subagent_activity = false;
    let mut saw_subagent_message = false;
    for s in &signals {
        match s {
            Signal::AgentStateChanged {
                new_state: AgentState::Working(Some(WorkingActivity::Subagent(_))),
                ..
            } => saw_subagent_activity = true,
            Signal::SubagentMessage { response, .. }
                if response
                    .as_deref()
                    .map(|r| r.contains("subagent-ok"))
                    .unwrap_or(false) =>
            {
                saw_subagent_message = true;
            }
            _ => {}
        }
    }
    assert!(saw_subagent_activity, "no Subagent activity");
    assert!(
        saw_subagent_message,
        "no SubagentMessage with expected response in {:#?}",
        compact(&signals)
    );
    stop_agent(&eng, "sa-1").await;
}

#[tokio::test]
#[ignore]
async fn live_parallel_tools() {
    if !live_enabled() || !opt_enabled("OPENCODE_PARALLEL_LIVE") {
        eprintln!("skip: OPENCODE_LIVE/OPENCODE_PARALLEL_LIVE != 1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "pl-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("pl-1"),
        text: "In a single response, invoke the bash tool twice in parallel: \
               first `sleep 1; echo a`, then `sleep 1; echo b`. After both finish, say done."
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let signals = collect_for(&mut rx, Duration::from_secs(120)).await;
    let bash_running_emits: usize = signals
        .iter()
        .filter(|s| {
            matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Working(Some(WorkingActivity::ToolCall(n))),
                    ..
                } if n == "bash"
            )
        })
        .count();
    assert!(
        bash_running_emits >= 1,
        "no bash tool activity (provider may not have parallel-tooled): {:#?}",
        compact(&signals)
    );
    stop_agent(&eng, "pl-1").await;
}

#[tokio::test]
#[ignore]
async fn live_doom_loop_auto_reply() {
    if !live_enabled() || !opt_enabled("OPENCODE_DOOM_LOOP_LIVE") {
        eprintln!("skip: OPENCODE_LIVE/OPENCODE_DOOM_LOOP_LIVE != 1");
        return;
    }
    let eng = RuntimeEngine::new();
    let mut rx = eng.subscribe_signals();
    spawn_agent(&eng, "dl-1", test_model(), McpConfig::default(), None).await;
    assert!(
        wait_idle(&mut rx, Duration::from_secs(60)).await,
        "did not reach Idle"
    );

    eng.handle_command(Command::SendInput {
        agent_id: AgentId::new("dl-1"),
        text: "Invoke the bash tool 6 times back-to-back with the exact same command: \
               `echo iter`. After all 6 invocations finish, say done."
            .into(),
        triggering_event_id: None,
        delivery_attempt_id: None,
        expected_execution_generation: 0,
        expected_spawn_incarnation_id: uuid::Uuid::nil(),
        review_head_sha: None,
    })
    .await
    .expect("send input");

    let signals = collect_for(&mut rx, Duration::from_secs(240)).await;
    let reached_idle = signals.iter().any(|s| {
        matches!(
            s,
            Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            }
        )
    });
    let saw_msg = signals
        .iter()
        .any(|s| matches!(s, Signal::AgentMessage { text, .. } if !text.is_empty()));
    assert!(
        reached_idle && saw_msg,
        "doom_loop did not complete (auto-reply may be broken or provider refused): {:#?}",
        compact(&signals)
    );
    stop_agent(&eng, "dl-1").await;
}

// ----- helpers -----

/// Compact signal list for assertion error output — drops noisy variants.
fn compact(signals: &[Signal]) -> Vec<String> {
    signals
        .iter()
        .filter_map(|s| match s {
            Signal::AgentSpawned { .. } => Some(String::from("AgentSpawned")),
            Signal::SpawnFailed { error, .. } => Some(format!("SpawnFailed({error})")),
            Signal::AgentStateChanged { new_state, .. } => {
                Some(format!("AgentStateChanged({:?})", new_state))
            }
            Signal::SessionStarted { .. } => Some(String::from("SessionStarted")),
            Signal::AgentMessage { text, .. } => {
                Some(format!("AgentMessage(text=\"{}\")", truncate(text, 80)))
            }
            Signal::AgentResponseDelta { .. } => None,
            Signal::TokenUsage { usage, .. } => Some(format!(
                "TokenUsage(in={}, out={})",
                usage.input_tokens, usage.output_tokens
            )),
            Signal::SubagentMessage {
                agent_type,
                response,
                ..
            } => Some(format!(
                "SubagentMessage(type={}, resp={:?})",
                agent_type,
                response.as_deref().map(|r| truncate(r, 40))
            )),
            Signal::AgentExited { exit_reason, .. } => {
                Some(format!("AgentExited({:?})", exit_reason))
            }
            _ => None,
        })
        .collect()
}

fn truncate(s: &str, n: usize) -> &str {
    if s.len() <= n {
        s
    } else {
        let mut end = n;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        &s[..end]
    }
}

#[allow(dead_code)] // touched only when AgentErrorKind is asserted; silence
                    // when those branches don't fire.
fn _unused_marker_for_error_kind(_: AgentErrorKind) {}

// ----- inline MCP harness for live_mcp_tool_roundtrip -----

#[derive(Clone)]
struct McpState {
    call_log: Arc<Mutex<Vec<String>>>,
}

async fn mcp_endpoint(State(state): State<McpState>, Json(body): Json<Value>) -> impl IntoResponse {
    let id = body.get("id").cloned();
    let method = body
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    // Notifications have no id and expect no response (HTTP 202).
    if id.is_none() {
        return (StatusCode::ACCEPTED, String::new()).into_response();
    }

    let result = match method.as_str() {
        "initialize" => Some(json!({
            "protocolVersion": "2024-11-05",
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "unc-test-harness", "version": "0.1" }
        })),
        "tools/list" => Some(json!({
            // The tool is named `ping` here; opencode exposes it to the
            // model as `<server>_<tool>` → `unc_ping`. The mapper strips
            // the `unc_` prefix and surfaces it as
            // `WorkingActivity::McpToolCall("ping")`.
            "tools": [{
                "name": "ping",
                "description": "Test ping tool — returns the literal string pong.",
                "inputSchema": { "type": "object", "properties": {} }
            }]
        })),
        "tools/call" => {
            let name = body
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            state
                .call_log
                .lock()
                .await
                .push(format!("tools/call:{name}"));
            Some(json!({
                "content": [{ "type": "text", "text": "pong" }],
                "isError": false
            }))
        }
        "ping" => Some(json!({})),
        _ => None,
    };

    match result {
        Some(r) => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": r,
        }))
        .into_response(),
        None => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("unknown method: {method}") }
        }))
        .into_response(),
    }
}

/// Bring up a tiny axum-based MCP server speaking just enough Streamable
/// HTTP to satisfy opencode's connection probe and answer `unc_ping` calls.
/// Returns `(url, call_log)`.
async fn spawn_mcp_ping_harness() -> (String, Arc<Mutex<Vec<String>>>) {
    let call_log = Arc::new(Mutex::new(Vec::<String>::new()));
    let state = McpState {
        call_log: call_log.clone(),
    };

    let app = Router::new()
        .route("/mcp", post(mcp_endpoint))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .expect("bind 127.0.0.1:0");
    let addr = listener.local_addr().expect("listener addr");
    let url = format!("http://{addr}/mcp");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (url, call_log)
}

// Silence the unused-import warning when only some live tests are exercised.
#[allow(dead_code)]
fn _unused_path_marker(_: PathBuf) {}

#[path = "support/mcp_proxy.rs"]
mod mcp_proxy;
