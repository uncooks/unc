//! `HttpProtocol` implementation for opencode (M4).
//!
//! Flow after `run_http_supervisor`'s health probe:
//!   1. Wait for the runtime's MCP server (`unc`) to report connected.
//!   2. Create the per-agent session.
//!   3. Subscribe to `/global/event` with a reconnect loop: heartbeat-aware
//!      single-stream consumer, exp backoff with jitter, and a REST read of
//!      the latest messages on reconnect (`reconnect_catch_up`).
//!   4. Announce the synthetic initial Idle once a frame proves opencode's
//!      bus listener is installed (`proves_sse_listener`, forced by the
//!      `probe_session_title` echo).
//!   5. Pump events through `EventAggregator` and dispatch the resulting
//!      `Action`s (Signal sends + fire-and-forget `permission_reply`).
//!   6. Pump `SupervisorMsg::Input` → `prompt_async`, `Interrupt` → `abort`,
//!      `Stop` → finalize aggregator, drop SSE task, return.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use async_trait::async_trait;
use reqwest::Client;
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use super::opencode::{load_command_policy, PRIMARY_AGENT_NAME};
use super::opencode_aggregator::{Action, EventAggregator};
use super::opencode_http::{
    self, append_session_permission, dispose_instance, permission_reply, split_model, ModelSplit,
    SessionLookup,
};
use super::opencode_sse::{self, OpencodeEvent, SessionStatusKind, SseExit};
use super::{HttpProtocol, HttpProtocolCtx};
use crate::engine::agent_supervisor::{CompactResult, SupervisorMsg};
use crate::types::{AgentId, AgentRecord, AgentState, Signal};

/// Spec §5: 15s without a frame (including `server.heartbeat`) → reconnect.
/// Overridable by `UNC_OPENCODE_HEARTBEAT_GAP_MS` for the SSE-resilience
/// live tests (which need to provoke a heartbeat timeout in a bounded time
/// without waiting the full 15s of real-life behaviour).
const HEARTBEAT_GAP_DEFAULT: Duration = Duration::from_secs(15);
/// Backoff bounds for reconnect (spec §5).
const BACKOFF_INITIAL: Duration = Duration::from_millis(200);
const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// Consecutive failed `/global/event` attempts before the protocol gives up.
/// Retrying forever hides a dead `opencode serve` behind a silent backoff loop:
/// no event ever arrives, nothing marks the protocol failed, and the agent sits
/// in its last state until something else tears it down. Giving up surfaces
/// `Errored(Network)` + `ExitReason::Error`, matching the codex adapter.
const MAX_SSE_RECONNECT_ATTEMPTS: u32 = 5;
/// A stream that stayed up this long was healthy; its failure starts a fresh
/// reconnect budget rather than counting toward the previous run's.
const HEALTHY_STREAM: Duration = Duration::from_secs(30);
/// Spec §3: graceful stop waits up to 5s for `session.status type=idle`
/// after `POST /session/<id>/abort` before issuing `/instance/dispose`.
const GRACEFUL_IDLE_WAIT: Duration = Duration::from_secs(5);
/// Spec §3: `/instance/dispose` POST has a 5s timeout; on timeout or 5xx
/// we proceed to SIGTERM anyway — sqlite writes are durable.
const DISPOSE_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum consecutive failed dispatch attempts for a single head-of-queue
/// input before dropping it. Covers BusyError (a state-disagreement between
/// opencode and the aggregator) and transport-level `prompt_async` failures
/// alike — a user message is worth retrying rather than discarding on the
/// first error, but the cap stops us from pinning the queue head forever.
const MAX_DISPATCH_RETRIES: u32 = 5;
/// Retry interval for the `/global/event` listener probe. A probe published
/// before opencode installed the listener is never echoed, so it is re-sent
/// until an echo (or any other post-connected frame) arrives.
const LISTENER_PROBE_INTERVAL: Duration = Duration::from_millis(500);

fn automatic_compaction_candidate(
    observed_context: Option<(u64, u32)>,
    threshold: u32,
    last_requested_at: Option<u32>,
) -> Option<u32> {
    let (tokens_used, compactions) = observed_context?;
    (tokens_used >= u64::from(threshold) && Some(compactions) != last_requested_at)
        .then_some(compactions)
}

const COMPACTION_TIMEOUT: Duration = Duration::from_secs(120);

/// Sample the clock that owns protocol timers, including stationary test clocks.
fn protocol_now() -> Instant {
    tokio::time::Instant::now().into_std()
}

/// Protocol deadlines. `Default` is the production configuration; tests set
/// the deadlines they do not exercise past their hang guard.
#[derive(Clone, Copy, Debug)]
struct ProtocolTimings {
    compaction_timeout: Duration,
    graceful_idle_wait: Duration,
}

impl Default for ProtocolTimings {
    fn default() -> Self {
        Self {
            compaction_timeout: COMPACTION_TIMEOUT,
            graceful_idle_wait: GRACEFUL_IDLE_WAIT,
        }
    }
}
type CompactReply = tokio::sync::oneshot::Sender<Result<CompactResult, String>>;
struct CompactionRequestFailure {
    message: String,
    outcome_unknown: bool,
}
type CompactionRequest = tokio::task::JoinHandle<Result<HashSet<String>, CompactionRequestFailure>>;
type CompactionHistory = tokio::task::JoinHandle<Result<Vec<serde_json::Value>, String>>;

/// The baseline history read is an ordinary REST call; `/summarize` answers
/// only once the summary is written, so it gets the compaction deadline.
#[derive(Clone)]
struct CompactionClients {
    history: Client,
    summarize: Client,
}

/// Owns both the asynchronous HTTP request and the completion barrier. The
/// history snapshot is taken before summarize so replayed old IDs cannot win.
struct CompactionFlight {
    request: Option<CompactionRequest>,
    history: Option<CompactionHistory>,
    baseline: Option<HashSet<String>>,
    known_before: HashSet<String>,
    /// Primary summaries observed finishing, and finishing with an error.
    succeeded: HashSet<String>,
    failed_terminals: HashSet<String>,
    failed: Option<String>,
    /// Supersedes a compaction opencode still owes from a dead runtime (see
    /// `opencode_http::pending_compaction`). Input stays held until it
    /// succeeds; any other outcome fails the protocol, because the next
    /// prompt would be answered by the stale compaction instead.
    recovery: bool,
    request_outcome_unknown: bool,
    reply: Option<CompactReply>,
    deadline: tokio::time::Instant,
    history_at: tokio::time::Instant,
}

impl Drop for CompactionFlight {
    fn drop(&mut self) {
        if let Some(task) = &self.request {
            task.abort();
        }
        if let Some(task) = &self.history {
            task.abort();
        }
    }
}

impl CompactionFlight {
    fn start(
        clients: &CompactionClients,
        base_url: &str,
        worktree: &str,
        session_id: &str,
        model: &ModelSplit,
        reply: Option<CompactReply>,
        timeout: Duration,
    ) -> Self {
        let CompactionClients { history, summarize } = clients.clone();
        let (base, worktree, session) = (
            base_url.to_string(),
            worktree.to_string(),
            session_id.to_string(),
        );
        let (provider, model) = (model.provider_id.clone(), model.id.clone());
        let request = tokio::spawn(async move {
            let messages = opencode_http::list_messages(&history, &base, &worktree, &session)
                .await
                .map_err(|message| CompactionRequestFailure {
                    message,
                    outcome_unknown: false,
                })?;
            let baseline = messages
                .iter()
                .filter_map(|m| {
                    m.get("info")
                        .and_then(|i| i.get("id"))
                        .and_then(|id| id.as_str())
                        .map(String::from)
                })
                .collect();
            opencode_http::summarize(&summarize, &base, &worktree, &session, &provider, &model)
                .await
                .map_err(|error| CompactionRequestFailure {
                    outcome_unknown: matches!(&error, opencode_http::SummarizeError::Transport(_)),
                    message: error.to_string(),
                })?;
            Ok(baseline)
        });
        Self {
            request: Some(request),
            history: None,
            baseline: None,
            known_before: HashSet::new(),
            succeeded: HashSet::new(),
            failed_terminals: HashSet::new(),
            failed: None,
            recovery: false,
            request_outcome_unknown: false,
            reply,
            deadline: tokio::time::Instant::now() + timeout,
            history_at: tokio::time::Instant::now() + Duration::from_secs(1),
        }
    }

    fn with_known_ids(mut self, ids: HashSet<String>) -> Self {
        self.known_before = ids;
        self
    }

    fn recovery(mut self) -> Self {
        self.recovery = true;
        self
    }

    fn observe(&mut self, event: &OpencodeEvent, primary: &str) {
        match event {
            OpencodeEvent::MessageUpdated {
                session_id,
                message_id,
                compaction: true,
                compaction_completed,
                compaction_failed,
                ..
            } if session_id == primary && *compaction_completed => {
                self.succeeded.insert(message_id.clone());
            }
            OpencodeEvent::MessageUpdated {
                session_id,
                message_id,
                compaction: true,
                compaction_failed: true,
                ..
            } if session_id == primary => {
                self.failed_terminals.insert(message_id.clone());
            }
            OpencodeEvent::SessionError {
                session_id, name, ..
            } if session_id == primary && name.as_deref() != Some(opencode_sse::ABORTED_ERROR) => {
                self.failed = Some("opencode compaction failed: session.error".into());
            }
            _ => {}
        }
    }

    fn completed(&self) -> bool {
        self.failed.is_some()
            || self.baseline.as_ref().is_some_and(|known| {
                self.succeeded
                    .iter()
                    .chain(&self.failed_terminals)
                    .any(|id| !known.contains(id))
            })
    }

    /// How a completed flight ended: `Ok` only for a new summary that
    /// finished without error and nothing else failing the flight.
    fn outcome(&self) -> Result<(), String> {
        if let Some(error) = &self.failed {
            return Err(error.clone());
        }
        let succeeded = self
            .baseline
            .as_ref()
            .is_some_and(|known| self.succeeded.iter().any(|id| !known.contains(id)));
        if succeeded {
            Ok(())
        } else {
            Err("opencode compaction failed: summary error".into())
        }
    }

    async fn poll(
        &mut self,
        client: &Client,
        base: &str,
        worktree: &str,
        session: &str,
    ) -> Vec<OpencodeEvent> {
        if self.request.as_ref().is_some_and(|task| task.is_finished()) {
            match self.request.take().unwrap().await.unwrap_or_else(|e| {
                Err(CompactionRequestFailure {
                    message: e.to_string(),
                    outcome_unknown: true,
                })
            }) {
                Ok(mut baseline) => {
                    baseline.extend(self.known_before.drain());
                    self.baseline = Some(baseline);
                    if let Some(reply) = self.reply.take() {
                        let _ = reply.send(Ok(CompactResult::Applied));
                    }
                }
                Err(error) => {
                    if let Some(reply) = self.reply.take() {
                        let _ = reply.send(Err(error.message.clone()));
                    }
                    self.request_outcome_unknown = error.outcome_unknown;
                    self.failed = Some(error.message);
                }
            }
        }
        let mut updates = Vec::new();
        if self.history.as_ref().is_some_and(|task| task.is_finished()) {
            if let Ok(Ok(messages)) = self.history.take().unwrap().await {
                for message in messages {
                    let Some(info) = message.get("info") else {
                        continue;
                    };
                    let Some(id) = info.get("id").and_then(|id| id.as_str()) else {
                        continue;
                    };
                    if self
                        .baseline
                        .as_ref()
                        .is_none_or(|known| known.contains(id))
                    {
                        continue;
                    }
                    let event = opencode_sse::map_event(
                        "message.updated",
                        &serde_json::json!({ "sessionID":session, "info":info }),
                    );
                    if matches!(
                        event,
                        OpencodeEvent::MessageUpdated {
                            compaction: true,
                            compaction_completed: true,
                            ..
                        } | OpencodeEvent::MessageUpdated {
                            compaction: true,
                            compaction_failed: true,
                            ..
                        }
                    ) {
                        updates.push(event);
                    }
                }
            }
        }
        if self.baseline.is_some()
            && !self.completed()
            && self.history.is_none()
            && tokio::time::Instant::now() >= self.history_at
        {
            let (client, base, worktree, session) = (
                client.clone(),
                base.to_string(),
                worktree.to_string(),
                session.to_string(),
            );
            self.history = Some(tokio::spawn(async move {
                opencode_http::list_messages(&client, &base, &worktree, &session).await
            }));
            self.history_at = tokio::time::Instant::now() + Duration::from_secs(1);
        }
        updates
    }
}

/// The error a compaction flight fails the protocol with. A latched provider
/// error is what the session last reported, and its kind (a quota window, an
/// auth failure) is what the control plane recovers by, so it wins over the
/// flight's own timeout, transport or summary failure.
fn flight_failure(
    aggregator: &EventAggregator,
    fallback: crate::types::AgentError,
) -> crate::types::AgentError {
    aggregator.latched_error().unwrap_or(fallback)
}

fn unknown_error(message: String) -> crate::types::AgentError {
    crate::types::AgentError {
        kind: crate::types::AgentErrorKind::Unknown,
        provider_code: None,
        message: Some(message),
    }
}

/// Debounce window for `AgentResponseDelta` coalescing. Opencode's SSE stream
/// emits one `MessagePartDelta` per text fragment (often a single word).
/// Forwarding each as its own `Signal::AgentResponseDelta` writes one row to
/// the `events` table and broadcasts to the UI per fragment, which is wasteful
/// for typical 10-30 word replies. Merging within this window collapses each
/// run to ≤ 1 emission per 250 ms — still well within "live streaming" feel
/// for a chat transcript. The deadline is set on the first delta of a window
/// and not re-extended on subsequent deltas, so a continuous stream flushes
/// at most every `DELTA_WINDOW`.
const DELTA_WINDOW: Duration = Duration::from_millis(250);

fn heartbeat_gap() -> Duration {
    match std::env::var("UNC_OPENCODE_HEARTBEAT_GAP_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    {
        Some(ms) if ms >= 100 => Duration::from_millis(ms),
        _ => HEARTBEAT_GAP_DEFAULT,
    }
}

struct AbortTaskOnDrop(tokio::task::AbortHandle);

impl Drop for AbortTaskOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub struct OpenCodeHttpProtocol;

#[async_trait]
impl HttpProtocol for OpenCodeHttpProtocol {
    async fn run(&self, ctx: HttpProtocolCtx) {
        self.run_with_timings(ctx, ProtocolTimings::default()).await;
    }

    async fn run_until_exit(
        &self,
        ctx: HttpProtocolCtx,
        child_exited: tokio::sync::oneshot::Receiver<()>,
    ) {
        self.run_with_child_exit(ctx, ProtocolTimings::default(), async {
            let _ = child_exited.await;
        })
        .await;
    }
}

#[derive(Default)]
struct ExitFlushState {
    aggregator: Option<EventAggregator>,
    delta_buf: DeltaBuffer,
}

impl OpenCodeHttpProtocol {
    async fn run_with_timings(&self, ctx: HttpProtocolCtx, timings: ProtocolTimings) {
        self.run_with_child_exit(ctx, timings, std::future::pending())
            .await;
    }

    async fn run_with_child_exit(
        &self,
        mut ctx: HttpProtocolCtx,
        timings: ProtocolTimings,
        child_exited: impl std::future::Future<Output = ()> + Send,
    ) {
        let mut local = ExitFlushState::default();
        tokio::select! {
            biased;
            () = child_exited => {},
            () = self.run_protocol(&mut ctx, timings, &mut local) => return,
        }
        // Dropping run_protocol cancels in-flight REST work, SSE, permission
        // replies and compaction tasks. Only local signals may follow exit.
        if let Some(Action::Signal(signal)) = flush_delta_buffer(&mut local.delta_buf) {
            dispatch_signal(&ctx, signal).await;
        }
        if let Some(aggregator) = &mut local.aggregator {
            for action in aggregator.finalize() {
                if let Action::Signal(signal) = action {
                    dispatch_signal(&ctx, signal).await;
                }
            }
        }
    }

    async fn run_protocol(
        &self,
        ctx: &mut HttpProtocolCtx,
        timings: ProtocolTimings,
        local: &mut ExitFlushState,
    ) {
        let compaction_timeout = timings.compaction_timeout;
        let clients = (|| {
            let rest =
                crate::http_timeouts::finite_client(crate::http_timeouts::HTTP_READ_TIMEOUT)?;
            // `/summarize` answers only once the summary is written, which
            // routinely outlasts the REST read timeout.
            let compaction = CompactionClients {
                history: rest.clone(),
                summarize: crate::http_timeouts::silent_finite_client(compaction_timeout)?,
            };
            // SSE has a read-idle policy, not a lifetime cap.
            let sse = Client::builder()
                .connect_timeout(super::opencode_sse::SSE_CONNECT_TIMEOUT)
                .read_timeout(heartbeat_gap().saturating_mul(2))
                .build()?;
            Ok::<_, reqwest::Error>((rest, compaction, sse))
        })();
        let (client, compaction_clients, sse_client) = match clients {
            Ok(clients) => clients,
            Err(error) => {
                ctx.mark_protocol_failed();
                let _ = ctx
                    .signal_tx
                    .send(Signal::SpawnFailed {
                        failed_repo_url: None,
                        error_class: Some(crate::types::ErrorClass::Permanent),
                        agent_id: ctx.agent_id.clone(),
                        execution_generation: ctx.execution_generation,
                        spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                        error: format!("OpenCode HTTP client build: {error}"),
                    })
                    .await;
                return;
            }
        };

        let worktree = ctx
            .worktree_path
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| ctx.working_dir.display().to_string());

        // `/session/<id>/summarize` demands an explicit provider+model pair.
        // `None` here (a plain identifier or `default`, which opencode resolves
        // through its own chain) means compaction is unavailable for this agent.
        let compact_model = split_model(&ctx.spawn_model);

        // OpenCode creates its instance and MCP clients lazily. This one-shot
        // request starts them; only proxy evidence admits input, never status.
        let mut startup_tasks = JoinSet::new();
        let trigger_client = client.clone();
        let trigger_url = ctx.base_url.clone();
        let trigger_worktree = worktree.clone();
        startup_tasks.spawn(async move {
            opencode_http::trigger_mcp(&trigger_client, &trigger_url, &trigger_worktree).await;
        });
        let mut startup_barrier = ctx.mcp_readiness.clone();

        // The provider this spawn names, when opencode has it in its catalog
        // with no credential. Probed once, here, because the answer is wanted
        // only if a turn later fails, and by then the failure message itself
        // cannot distinguish a missing credential from a typo'd model id. See
        // `opencode_http::unauthenticated_provider`.
        let unauthenticated_provider =
            opencode_http::unauthenticated_provider(&client, &ctx.base_url, &ctx.spawn_model).await;
        if let Some(provider) = unauthenticated_provider.as_deref() {
            tracing::info!(
                agent = %ctx.agent_id,
                provider,
                "opencode provider has no credential; a turn failure will be reported as auth_failure"
            );
        }

        // 2. Resolve session and materialize the current ordered native policy.
        // A persisted id that vanished from sqlite is a reset-required failure,
        // never an implicit fresh session carrying a stale prompt snapshot.
        let desired_permission = match load_command_policy(&ctx.scratch_dir).await {
            Ok(rules) => rules,
            Err(e) => {
                tracing::error!(agent = %ctx.agent_id, "opencode policy load failed: {e}");
                ctx.mark_protocol_failed();
                let _ = ctx
                    .signal_tx
                    .send(Signal::SpawnFailed {
                        failed_repo_url: None,
                        error_class: Some(crate::types::ErrorClass::Permanent),
                        agent_id: ctx.agent_id.clone(),
                        execution_generation: ctx.execution_generation,
                        spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                        error: format!("opencode policy load: {e}"),
                    })
                    .await;
                return;
            }
        };
        let ResolvedSession {
            id: session_id,
            fresh: is_fresh,
            title: session_title,
        } = match resolve_session(&client, ctx, &worktree, &desired_permission).await {
            Ok(r) => r,
            Err(e) => {
                tracing::error!(agent = %ctx.agent_id, "opencode session resolve failed: {e}");
                record_resolve_failure(ctx, &e);
                let _ = ctx
                    .signal_tx
                    .send(Signal::SpawnFailed {
                        failed_repo_url: None,
                        error_class: Some(crate::types::ErrorClass::Permanent),
                        agent_id: ctx.agent_id.clone(),
                        execution_generation: ctx.execution_generation,
                        spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                        error: format!("opencode session resolve: {e}"),
                    })
                    .await;
                return;
            }
        };
        if !ctx.signal_tx.review_ready().await {
            return;
        }
        if let Err(error) = ctx
            .signal_tx
            .record_session_started(&ctx.agent_id, &session_id, true, None)
            .await
        {
            ctx.mark_protocol_failed();
            let _ = ctx
                .signal_tx
                .send(Signal::SpawnFailed {
                    failed_repo_url: None,
                    error_class: Some(crate::types::ErrorClass::Permanent),
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: ctx.execution_generation,
                    spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                    error,
                })
                .await;
            return;
        }
        ctx.live_facts.set_session(&session_id, None);
        if is_fresh {
            let _ = ctx
                .signal_tx
                .send(Signal::SessionStarted {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: ctx.execution_generation,
                    spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                    session_id: session_id.clone(),
                    resumable: true,
                    replaces_session_id: None,
                })
                .await;
        } else {
            tracing::info!(
                agent = %ctx.agent_id,
                session_id = %session_id,
                "opencode resume: reusing session from sqlite"
            );
        }

        // 3. SSE reconnect-loop task.
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<OpencodeEvent>();
        let shutdown = Arc::new(AtomicBool::new(false));

        let sse_handle = {
            let client = sse_client;
            let base_url = ctx.base_url.clone();
            let shutdown = shutdown.clone();
            let hb = heartbeat_gap();
            let agent = ctx.agent_id.clone();
            tokio::spawn(async move {
                run_sse_reconnect_loop(agent, client, base_url, hb, shutdown, ev_tx).await;
            })
        };

        let _sse_abort = AbortTaskOnDrop(sse_handle.abort_handle());

        // 4. Aggregator. Resume reconcile runs BEFORE the synthetic Idle seed
        // so the wire order is (any synthetic AgentMessage for a pre-crash
        // partial turn) → `AgentStateChanged(Idle)`. That matches the
        // intuitive "process the past, then announce readiness" reading of
        // spec §3 step 8 / §4 Resume.
        let aggregator = local.aggregator.insert(EventAggregator::new(
            ctx.agent_id.clone(),
            session_id.clone(),
            ctx.context_length,
            unauthenticated_provider,
        ));
        let mut permission_tasks: JoinSet<()> = JoinSet::new();
        // Per-input retry counter for failed dispatch. A persistent failure on
        // the same head-of-queue input would otherwise re-enter the flush
        // loop every event tick; cap at MAX_DISPATCH_RETRIES and drop with a
        // warning. Set to 0 on every successful pop+dispatch.
        let mut dispatch_retries: u32 = 0;
        let mut pending_inputs: VecDeque<(String, Option<String>, Option<String>)> =
            VecDeque::new();
        let mut buffered_commands = VecDeque::new();
        let mut auth_hold = AuthHold::default();
        // A compaction requested while the session was busy. Drained ahead of
        // `pending_inputs` so the next queued message runs against the compacted
        // history rather than the one that ran out of room.
        let mut pending_compact = false;
        let mut compaction: Option<CompactionFlight> = None;
        let mut reconciled_events = VecDeque::new();
        let mut compact_tick = tokio::time::interval(Duration::from_millis(100));
        compact_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut pending_auto_compact: Option<u32> = None;
        let mut last_auto_compact_request: Option<u32> = None;
        // Mirror of the aggregator's latest pending question — needed at
        // dispatch time to translate `Command::ProvideAnswers` (numbered
        // / free-text shape) into opencode's reply shape (`string[][]`,
        // labels per question).
        let mut pending_question: Option<(String, Vec<super::opencode_sse::QuestionInfo>)> = None;
        // Delta coalescer: merges runs of `AgentResponseDelta` into one
        // emission per `DELTA_WINDOW`. See `coalesce_deltas`.
        let delta_buf = &mut local.delta_buf;

        // A resume whose history cannot be read, or that owes a compaction it
        // cannot supersede, never admits input: a prompt sent into a session
        // with a stale compaction pending gets the summary as its answer.
        let mut resume_failure: Option<String> = None;
        if !is_fresh {
            match reconcile_resume(
                &client,
                ctx,
                &worktree,
                &session_id,
                aggregator,
                &mut permission_tasks,
                &mut pending_question,
                delta_buf,
            )
            .await
            {
                Err(error) => {
                    resume_failure = Some(format!(
                        "opencode resume: cannot read session history: {error}"
                    ));
                }
                Ok(None) => {}
                Ok(Some(pending)) => {
                    let model = pending
                        .model
                        .map(|(provider_id, id)| ModelSplit {
                            provider_id,
                            id,
                            variant: None,
                        })
                        .or_else(|| compact_model.clone());
                    match model {
                        Some(model) => {
                            tracing::info!(agent = %ctx.agent_id, "opencode resume: superseding a pending compaction");
                            compaction = Some(
                                CompactionFlight::start(
                                    &compaction_clients,
                                    &ctx.base_url,
                                    &worktree,
                                    &session_id,
                                    &model,
                                    None,
                                    compaction_timeout,
                                )
                                .with_known_ids(aggregator.known_message_ids())
                                .recovery(),
                            );
                        }
                        None => {
                            resume_failure = Some(
                                "opencode resume: pending compaction has no provider-qualified model"
                                    .into(),
                            );
                        }
                    }
                }
            }
        }

        // The initial Idle waits for proof that opencode's `/global/event`
        // bus listener exists: `sse_ready`. opencode emits `server.connected`
        // BEFORE it installs that listener, so a prompt dispatched on the
        // strength of the connected frame alone can lose its Busy/Idle.
        // After `server.connected`, the protocol writes the session's own
        // title back every `LISTENER_PROBE_INTERVAL`; the `session.updated`
        // echo (or any other post-connected frame, see `proves_sse_listener`)
        // releases the gate. Until then the aggregator has no state, so
        // `is_idle()` holds every queued input and compaction.
        let mut sse_ready = false;
        let mut probe_at: Option<Instant> = None;
        // An Idle not yet on the wire: the one the startup barrier's opening
        // owes, or a turn-end Idle withheld because a held input starts the
        // next turn right away. Published once nothing is held and the
        // provider is idle; a dispatch or any later published state retires it.
        let mut retained_idle = false;

        loop {
            if let Some(message) = resume_failure.take() {
                ctx.fail_protocol(unknown_error(message));
                break;
            }
            let startup_deadline = startup_barrier
                .as_ref()
                .and_then(|barrier| barrier.deadline());
            tokio::select! {
                _ = sleep_until_optional(startup_deadline), if startup_deadline.is_some() => {}
                _ = async {
                    match startup_barrier.as_mut() {
                        Some(barrier) => { let _ = barrier.changed().await; }
                        None => std::future::pending().await,
                    }
                } => {}
                msg = ctx.recv_command(&mut buffered_commands) => match msg {
                    Some(SupervisorMsg::Stop { reason }) => {
                        tracing::info!(agent = %ctx.agent_id, ?reason, "opencode protocol: graceful stop");
                        let wait_for_idle = sse_ready && !aggregator.is_idle();
                        graceful_stop(
                            ctx,
                            &client,
                            &worktree,
                            &session_id,
                            wait_for_idle.then_some(timings.graceful_idle_wait),
                            &mut ev_rx,
                            aggregator,
                            &mut permission_tasks,
                            &mut pending_question,
                            delta_buf,
                        )
                        .await;
                        break;
                    }
                    Some(SupervisorMsg::Input { text, triggering_event_id, delivery_attempt_id }) => {
                        // Spec §4: opencode rejects concurrent `prompt_async`
                        // with 400 BusyError. Always queue; the flush step
                        // below pops one when the aggregator is Idle. Visible
                        // to a reconnecting control plane immediately —
                        // resolved (Started) on dispatch success below, or
                        // recorded Dropped if the retry budget is exhausted.
                        ctx.push_pending_delivery(delivery_attempt_id.clone());
                        pending_inputs.push_back((text, triggering_event_id, delivery_attempt_id));
                        auth_hold.admit();
                    }
                    Some(SupervisorMsg::CancelQueuedInput { delivery_attempt_id, spawn_incarnation_id }) => {
                        cancel_pending_input(
                            ctx,
                            &mut pending_inputs,
                            &mut dispatch_retries,
                            &delivery_attempt_id,
                            spawn_incarnation_id,
                        ).await;
                    }
                    Some(SupervisorMsg::Compact { reply }) => {
                        // `/session/<id>/summarize` needs both ids and the
                        // endpoint has no "use the session's model" form, so a
                        // model opencode resolves through its own chain (a plain
                        // identifier, or `default`) cannot be compacted.
                        let Some(model) = compact_model.as_ref() else {
                            let _ = reply.send(Err(
                                "opencode compaction needs a provider-qualified model (\"<provider>/<model>\")"
                                    .to_string(),
                            ));
                            continue;
                        };
                        if compaction.is_some() {
                            let _ = reply.send(Ok(CompactResult::Queued));
                            continue;
                        }
                        if !aggregator.provider_is_idle() {
                            pending_compact = true;
                            pending_auto_compact = None;
                            let _ = reply.send(Ok(CompactResult::Queued));
                            continue;
                        }
                        pending_auto_compact = None;
                        compaction = Some(CompactionFlight::start(&compaction_clients, &ctx.base_url, &worktree, &session_id, model, Some(reply), compaction_timeout).with_known_ids(aggregator.known_message_ids()));
                    }
                    Some(SupervisorMsg::Interrupt {
                        expected_spawn_incarnation_id,
                        expected_turn_epoch,
                        reply,
                    }) => {
                        if let Err(outcome) = ctx.validate_interrupt(
                            expected_spawn_incarnation_id,
                            expected_turn_epoch,
                        ) {
                            let _ = reply.send(Ok(outcome));
                            continue;
                        }
                        match opencode_http::abort(&client, &ctx.base_url, &worktree, &session_id).await {
                            Ok(()) => {
                                ctx.finish_top_level_turn();
                                let _ = reply.send(Ok(crate::engine::agent_supervisor::InterruptResult::Applied));
                            }
                            Err(e) => {
                                tracing::warn!(agent = %ctx.agent_id, "abort failed: {e}");
                                let _ = reply.send(Err(e.to_string()));
                            }
                        }
                    }
                    Some(SupervisorMsg::ProvideAnswers(answers)) => {
                        handle_provide_answers(
                            &client,
                            &ctx.base_url,
                            &worktree,
                            &ctx.agent_id,
                            pending_question.as_ref(),
                            &answers,
                        )
                        .await;
                    }
                    Some(other) => {
                        tracing::debug!(agent = %ctx.agent_id, "opencode protocol: dropping {other:?}");
                    }
                    None => {
                        tracing::info!(agent = %ctx.agent_id, "opencode protocol: cmd channel closed");
                        break;
                    }
                },
                ev = async {
                    match reconciled_events.pop_front() {
                        Some(event) => Some(event),
                        None => ev_rx.recv().await,
                    }
                } => match ev {
                    Some(OpencodeEvent::StreamResumed) => {
                        let caught_up = reconnect_catch_up(&client, ctx, &worktree, aggregator).await;
                        reconciled_events.extend(caught_up);
                    }
                    Some(ev) => {
                        if !sse_ready {
                            if proves_sse_listener(&ev) {
                                sse_ready = true;
                                probe_at = None;
                                let withhold =
                                    holds_next_turn(&pending_inputs, &buffered_commands, &auth_hold);
                                retained_idle |= seed_initial_idle(
                                    ctx,
                                    &client,
                                    &worktree,
                                    &session_id,
                                    aggregator,
                                    &mut permission_tasks,
                                    &mut pending_question,
                                    delta_buf,
                                    withhold,
                                )
                                .await;
                            } else if probe_at.is_none() {
                                probe_at = send_listener_probe(
                                    &client,
                                    ctx,
                                    &worktree,
                                    &session_id,
                                    session_title.as_deref(),
                                )
                                .await;
                            }
                        }
                        // Any SSE event = activity. Bump `last_activity` so
                        // the heartbeat watcher doesn't fire spurious
                        // timeouts on a busy agent. (Server heartbeats
                        // count too; that's intentional — opencode is
                        // alive as long as it's sending frames.)
                        ctx.status_tx.send_modify(|r: &mut AgentRecord| {
                            r.last_activity = SystemTime::now();
                        });
                        if let Some(flight) = &mut compaction { flight.observe(&ev, &session_id); }
                        let auth_was_latched = aggregator.holds_auth_failure();
                        let actions = aggregator.handle_event(ev, protocol_now());
                        auth_hold.observe(auth_was_latched, aggregator.holds_auth_failure());
                        if compaction.is_none() && pending_auto_compact.is_none() {
                            pending_auto_compact = automatic_compaction_candidate(
                                aggregator.automatic_compaction_context(),
                                ctx.auto_compact_tokens,
                                last_auto_compact_request,
                            );
                        }
                        let mut to_dispatch = coalesce_deltas(
                            sift_question_actions(actions, &mut pending_question),
                            delta_buf,
                            protocol_now(),
                            DELTA_WINDOW,
                        );
                        let publishes_state = to_dispatch.iter().any(|action| {
                            matches!(action, Action::Signal(Signal::AgentStateChanged { .. }))
                        });
                        if holds_next_turn(&pending_inputs, &buffered_commands, &auth_hold)
                            && withhold_idle(&mut to_dispatch)
                        {
                            // The held input starts the next turn as soon as
                            // this iteration dispatches it.
                            ctx.finish_top_level_turn();
                            retained_idle = true;
                        } else if publishes_state {
                            retained_idle = false;
                        }
                        dispatch_actions(ctx, &client, &mut permission_tasks, &worktree, to_dispatch).await;
                    }
                    None => {
                        // The SSE task only drops its sender on shutdown or
                        // after exhausting its reconnect budget. The latter
                        // means we have lost the event stream for good: mark
                        // the protocol failed so the supervisor reports
                        // `Errored(Network)` + `ExitReason::Error` instead of
                        // a clean stop.
                        if shutdown.load(Ordering::Relaxed) {
                            tracing::info!(agent = %ctx.agent_id, "opencode protocol: SSE channel closed");
                        } else {
                            tracing::error!(
                                agent = %ctx.agent_id,
                                session_id = %session_id,
                                "opencode protocol: SSE stream unrecoverable; failing the agent"
                            );
                            ctx.mark_protocol_failed();
                        }
                        break;
                    }
                },
                _ = compact_tick.tick(), if compaction.is_some() => {
                    let flight = compaction.as_mut().unwrap();
                    let recovered = flight.poll(&client, &ctx.base_url, &worktree, &session_id).await;
                    let awaiting_recovered_event = !recovered.is_empty();
                    reconciled_events.extend(recovered);
                    if tokio::time::Instant::now() >= flight.deadline && !flight.completed() && !awaiting_recovered_event {
                        let error = "opencode compaction completion timed out".to_string();
                        if let Some(reply) = flight.reply.take() { let _ = reply.send(Err(error.clone())); }
                        ctx.fail_protocol(flight_failure(aggregator, unknown_error(error)));
                        break;
                    }
                }
                // Reap completed permission_reply tasks so the JoinSet
                // doesn't grow unbounded under sustained doom_loop traffic.
                Some(_join_result) = permission_tasks.join_next(), if !permission_tasks.is_empty() => {}
                // Listener probe retry: the previous PATCH's echo never came,
                // so the listener was not installed yet when it was published.
                _ = sleep_until_optional(probe_at), if !sse_ready && probe_at.is_some() => {
                    probe_at = send_listener_probe(
                        &client,
                        ctx,
                        &worktree,
                        &session_id,
                        session_title.as_deref(),
                    )
                    .await;
                }
                // Delta-coalescer deadline: flush the accumulated text as a
                // single `AgentResponseDelta`. Inert when `flush_at` is None
                // via `sleep_until_optional` + the `if` guard.
                _ = sleep_until_optional(delta_buf.flush_at), if delta_buf.flush_at.is_some() => {
                    if let Some(a) = flush_delta_buffer(delta_buf) {
                        dispatch_actions(ctx, &client, &mut permission_tasks, &worktree, vec![a]).await;
                    }
                }
            }

            if compaction
                .as_ref()
                .is_some_and(|flight| flight.request_outcome_unknown)
            {
                ctx.fail_protocol(flight_failure(
                    aggregator,
                    crate::types::AgentError {
                        kind: crate::types::AgentErrorKind::Network,
                        provider_code: None,
                        message: compaction.as_ref().and_then(|flight| flight.failed.clone()),
                    },
                ));
                break;
            }
            if let Some(flight) = compaction.take_if(|flight| flight.completed()) {
                match flight.outcome() {
                    Err(message) if flight.recovery => {
                        ctx.fail_protocol(flight_failure(aggregator, unknown_error(message)));
                        break;
                    }
                    Err(message) => tracing::warn!(agent = %ctx.agent_id, "{message}"),
                    Ok(()) => {}
                }
            }
            // Manual requests take priority over automatic compaction and inputs.
            if compaction.is_none() && aggregator.provider_is_idle() {
                if pending_compact {
                    pending_compact = false;
                    pending_auto_compact = None;
                    if let Some(model) = compact_model.as_ref() {
                        compaction = Some(
                            CompactionFlight::start(
                                &compaction_clients,
                                &ctx.base_url,
                                &worktree,
                                &session_id,
                                model,
                                None,
                                compaction_timeout,
                            )
                            .with_known_ids(aggregator.known_message_ids()),
                        );
                    }
                } else if aggregator.holds_error() {
                    // The latched error stays on the wire, and the next input
                    // may answer it; the automatic compaction waits for the
                    // first idle after provider activity clears the error.
                } else if let Some(count) = pending_auto_compact.take() {
                    last_auto_compact_request = Some(count);
                    if let Some(model) = compact_model.as_ref() {
                        compaction = Some(
                            CompactionFlight::start(
                                &compaction_clients,
                                &ctx.base_url,
                                &worktree,
                                &session_id,
                                model,
                                None,
                                compaction_timeout,
                            )
                            .with_known_ids(aggregator.known_message_ids()),
                        );
                    }
                }
            }

            if let Some(barrier) = startup_barrier.as_mut() {
                let opened = barrier.observe(protocol_now());
                ctx.withhold_mcp_idle();
                if let Some(error) = barrier.failure(protocol_now()) {
                    ctx.fail_protocol(error);
                    break;
                }
                retained_idle |= opened
                    && sse_ready
                    && aggregator.provider_is_idle()
                    && !aggregator.holds_error();
            }
            // A latched provider error is what the wire shows; no Idle replaces it.
            if aggregator.holds_error() {
                retained_idle = false;
            }

            // Cancellation may have arrived while an SSE event released the idle gate.
            // Apply it before dispatch, then process retained commands in FIFO order.
            if ctx
                .drain_pending_cancellations(&mut pending_inputs, &mut buffered_commands)
                .await
            {
                dispatch_retries = 0;
            }
            if buffered_commands.is_empty()
                && compaction.is_none()
                && aggregator.provider_is_idle()
                && !auth_hold.blocks_dispatch()
                && dispatch_pending_input(
                    &client,
                    ctx,
                    &worktree,
                    &session_id,
                    &mut pending_inputs,
                    &mut dispatch_retries,
                )
                .await
            {
                retained_idle = false;
                aggregator.note_wire_state(AgentState::Working(None));
            }
            // After dispatch, which may have dropped the last held input on its
            // final retry. Retained commands go through the loop first, as for
            // dispatch: a send buffered behind a cancellation replaces the
            // cancelled input.
            if retained_idle
                && buffered_commands.is_empty()
                && pending_inputs.is_empty()
                && aggregator.provider_is_idle()
            {
                dispatch_signal(
                    ctx,
                    Signal::AgentStateChanged {
                        agent_id: ctx.agent_id.clone(),
                        execution_generation: ctx.execution_generation,
                        spawn_incarnation_id: None,
                        turn_epoch: None,
                        started_delivery_id: None,
                        new_state: AgentState::Idle,
                        rss_bytes: None,
                        cpu_percent: None,
                        resource_refresh: None,
                    },
                )
                .await;
                retained_idle = false;
            }
        }

        // 5. Shutdown. Signal the SSE task, drain its handle, drain pending
        // permission-reply tasks, and flush the aggregator.
        shutdown.store(true, Ordering::Relaxed);
        sse_handle.abort();
        let _ = sse_handle.await;
        // Reap any pending permission tasks (best-effort; ignore JoinErrors
        // from aborts during shutdown).
        permission_tasks.abort_all();
        while permission_tasks.join_next().await.is_some() {}
        let final_actions = aggregator.finalize();
        let mut final_to_dispatch = sift_question_actions(final_actions, &mut pending_question);
        // Flush any pending delta merge ahead of the finalize actions so the
        // last streamed chunk reaches the wire before terminal signals
        // (e.g. `AgentMessage` from `finalize`).
        if let Some(a) = flush_delta_buffer(delta_buf) {
            final_to_dispatch.insert(0, a);
        }
        dispatch_actions(
            ctx,
            &client,
            &mut permission_tasks,
            &worktree,
            final_to_dispatch,
        )
        .await;
    }
}

/// True when `ev` proves opencode's `/global/event` bus listener is
/// installed. opencode 1.19 builds that stream as `server.connected` followed
/// by (bus listener merged with a 10s heartbeat), and the listener is
/// installed only after `server.connected` is emitted. Every other frame,
/// a bus event, a `sync` frame or `server.heartbeat`, comes from the stream
/// that starts with the listener.
fn proves_sse_listener(ev: &OpencodeEvent) -> bool {
    !matches!(ev, OpencodeEvent::Other(name) if name == "server.connected")
}

/// Send one listener probe (`probe_session_title`) and return when the next
/// one is due. With no known title there is nothing to write back, so no
/// probe is armed and the first heartbeat releases the gate instead.
async fn send_listener_probe(
    client: &Client,
    ctx: &HttpProtocolCtx,
    worktree: &str,
    session_id: &str,
    title: Option<&str>,
) -> Option<Instant> {
    let Some(title) = title else {
        tracing::debug!(
            agent = %ctx.agent_id,
            "opencode session has no title; SSE readiness waits for the heartbeat"
        );
        return None;
    };
    if let Err(e) =
        opencode_http::probe_session_title(client, &ctx.base_url, worktree, session_id, title).await
    {
        tracing::warn!(agent = %ctx.agent_id, "opencode SSE listener probe failed: {e}");
    }
    Some(protocol_now() + LISTENER_PROBE_INTERVAL)
}

/// Seed the aggregator (and the wire) with the initial Idle state. opencode
/// emits no `session.status idle` for a freshly created session, so this
/// synthetic Idle is what tells subscribers the agent is ready. Called once,
/// when `proves_sse_listener` first holds. With `withhold`, input is held
/// that starts the first turn right away: the Idle stays off the wire and
/// the return value says so.
#[allow(clippy::too_many_arguments)]
async fn seed_initial_idle(
    ctx: &HttpProtocolCtx,
    client: &Client,
    worktree: &str,
    session_id: &str,
    aggregator: &mut EventAggregator,
    permission_tasks: &mut JoinSet<()>,
    pending_question: &mut Option<(String, Vec<super::opencode_sse::QuestionInfo>)>,
    delta_buf: &mut DeltaBuffer,
    withhold: bool,
) -> bool {
    let initial = aggregator.handle_event(
        OpencodeEvent::SessionStatus {
            session_id: session_id.to_string(),
            status: SessionStatusKind::Idle,
        },
        protocol_now(),
    );
    let mut to_dispatch = coalesce_deltas(
        sift_question_actions(initial, pending_question),
        delta_buf,
        protocol_now(),
        DELTA_WINDOW,
    );
    let withheld = withhold && withhold_idle(&mut to_dispatch);
    if withheld {
        ctx.finish_top_level_turn();
    }
    dispatch_actions(ctx, client, permission_tasks, worktree, to_dispatch).await;
    withheld
}

/// Remove the `Idle` state signals from `actions`, returning whether there
/// were any.
fn withhold_idle(actions: &mut Vec<Action>) -> bool {
    let before = actions.len();
    actions.retain(|action| {
        !matches!(
            action,
            Action::Signal(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })
        )
    });
    actions.len() != before
}

/// Inputs queued before an authentication failure wait instead of starting
/// turns that fail the same way. Dispatching one would report Working with
/// nothing having recovered, and the error would only come back on its turn.
/// A newly received input releases the hold and runs after the older ones, in
/// FIFO order. Provider activity that clears the latched error releases it
/// too. Respawn starts without a hold.
#[derive(Debug, Default)]
struct AuthHold {
    held: bool,
}

impl AuthHold {
    /// Track the aggregator's auth-failure latch across one event.
    fn observe(&mut self, was_latched: bool, latched: bool) {
        if latched && !was_latched {
            self.held = true;
        } else if !latched {
            self.held = false;
        }
    }

    fn admit(&mut self) {
        self.held = false;
    }

    fn blocks_dispatch(&self) -> bool {
        self.held
    }
}

/// Whether the loop holds input it starts as the next turn: a send read off
/// the channel but not yet admitted (admission also releases the auth hold),
/// or a queued input the auth hold lets through.
fn holds_next_turn(
    pending_inputs: &VecDeque<(String, Option<String>, Option<String>)>,
    buffered_commands: &VecDeque<SupervisorMsg>,
    auth_hold: &AuthHold,
) -> bool {
    crate::engine::http_supervisor::buffers_input(buffered_commands)
        || (!pending_inputs.is_empty() && !auth_hold.blocks_dispatch())
}

async fn cancel_pending_input(
    ctx: &HttpProtocolCtx,
    pending_inputs: &mut VecDeque<(String, Option<String>, Option<String>)>,
    dispatch_retries: &mut u32,
    delivery_attempt_id: &str,
    spawn_incarnation_id: uuid::Uuid,
) {
    if ctx
        .cancel_pending_input(pending_inputs, delivery_attempt_id, spawn_incarnation_id)
        .await
    {
        *dispatch_retries = 0;
    }
}

/// Pop and dispatch one queued input when the aggregator is idle. A no-op
/// when the queue is empty. Any dispatch failure — BusyError on a race, or a
/// transport-level error against a momentarily-unreachable `opencode
/// serve` — pushes the input back at the head so the next call retries it.
/// Bounded by `MAX_DISPATCH_RETRIES` so a permanently-unshippable input
/// doesn't pin the queue forever; past that, it is dropped and reported —
/// see `HttpProtocolCtx::record_delivery_dropped`.
///
/// Extracted from the main dispatch loop so it's directly testable against a
/// mock HTTP server without needing to stand up the full SSE/session-resolve
/// machinery `HttpProtocol::run` does first.
///
/// Returns true when `prompt_async` accepted the input. The input's turn is
/// then active, `AgentRecord.state` is `Working`, and `Working` went on the
/// wire directly. The caller records that state in the aggregator with
/// `note_wire_state`, so the provider's later Busy dedupes against it.
async fn dispatch_pending_input(
    client: &Client,
    ctx: &HttpProtocolCtx,
    worktree: &str,
    session_id: &str,
    pending_inputs: &mut VecDeque<(String, Option<String>, Option<String>)>,
    dispatch_retries: &mut u32,
) -> bool {
    if ctx
        .mcp_readiness
        .as_ref()
        .is_some_and(|barrier| !barrier.permits_input())
    {
        return false;
    }
    let Some((text, triggering_event_id, delivery_attempt_id)) = pending_inputs.pop_front() else {
        return false;
    };
    match opencode_http::prompt_async(
        client,
        &ctx.base_url,
        worktree,
        session_id,
        PRIMARY_AGENT_NAME,
        &text,
    )
    .await
    {
        Ok(()) => {
            *dispatch_retries = 0;
            ctx.activate_top_level_turn();
            ctx.resolve_delivery_started(delivery_attempt_id.clone());
            let _ = ctx
                .signal_tx
                .send(Signal::InputSent {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: ctx.execution_generation,
                    spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                    turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
                    text: text.clone(),
                    timestamp: SystemTime::now(),
                    triggering_event_id,
                })
                .await;
            // Send and start are the same event for opencode (no separate
            // "started" notification to wait for), so there is no race
            // window here — the accepted `prompt_async` response IS the
            // Start proof, tagged or not. Emitted directly (not through the
            // aggregator's deduped `emit_state`) so a tagged id is never
            // swallowed by a same-state collapse. The record carries the
            // same state, so an `ActiveAgents` snapshot taken before the
            // provider's Busy reports the active epoch as working.
            ctx.status_tx.send_modify(|r: &mut AgentRecord| {
                r.state = AgentState::Working(None);
                r.last_activity = SystemTime::now();
            });
            let _ = ctx
                .signal_tx
                .send(Signal::AgentStateChanged {
                    agent_id: ctx.agent_id.clone(),
                    execution_generation: ctx.execution_generation,
                    new_state: AgentState::Working(None),
                    spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                    turn_epoch: Some(crate::engine::signal_identity(&ctx.status_tx).1),
                    started_delivery_id: delivery_attempt_id,
                    rss_bytes: None,
                    cpu_percent: None,
                    resource_refresh: None,
                })
                .await;
            true
        }
        Err(e) => {
            let busy = is_busy_error(&e);
            *dispatch_retries = dispatch_retries.saturating_add(1);
            if *dispatch_retries >= MAX_DISPATCH_RETRIES {
                tracing::warn!(
                    agent = %ctx.agent_id,
                    retries = *dispatch_retries,
                    busy,
                    "prompt_async keeps failing; dropping input: {e}"
                );
                *dispatch_retries = 0;
                // Genuinely discarded, not queued for another retry — the
                // one concrete loss case this design has to make visible on
                // the wire.
                if let Some(id) = delivery_attempt_id.clone() {
                    ctx.record_delivery_dropped(Some(id.clone()));
                    let _ = ctx
                        .signal_tx
                        .send(Signal::InputDeliveryDropped {
                            agent_id: ctx.agent_id.clone(),
                            execution_generation: ctx.execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(&ctx.status_tx).0,
                            delivery_attempt_ids: vec![id],
                        })
                        .await;
                }
            } else {
                tracing::debug!(
                    agent = %ctx.agent_id,
                    retry = *dispatch_retries,
                    busy,
                    "prompt_async failed; requeueing input: {e}"
                );
                pending_inputs.push_front((text, triggering_event_id, delivery_attempt_id));
            }
            false
        }
    }
}

/// Identify opencode's BusyError shape on `prompt_async`. Spec §4:
/// "opencode rejects concurrent `prompt_async` on the same session with
/// HTTP 400 `BusyError`." The wrapper's error string is
/// `"prompt_async HTTP 400: <body>"` where `<body>` contains the literal
/// "BusyError" (verified against opencode 1.14.46). Matching just "400"
/// or "busy" each would false-positive on unrelated 4xx responses or
/// arbitrary log lines containing the word "busy" — narrow the check.
fn is_busy_error(err: &str) -> bool {
    // Fast path: opencode includes the literal "BusyError" identifier.
    if err.contains("BusyError") {
        return true;
    }
    // Fallback: HTTP 400 AND a "busy" substring (case-insensitive). Both
    // are required so e.g. "HTTP 404: not found" or "duration=400ms" can't
    // qualify on their own.
    err.contains("HTTP 400") && err.to_lowercase().contains("busy")
}

/// Reconnect-on-failure SSE loop. Re-runs `consume_one_stream` after every
/// non-shutdown exit (graceful close, heartbeat timeout, network error).
/// A reconnected stream announces itself with `OpencodeEvent::StreamResumed`
/// so the protocol can read back what the gap hid (`reconnect_catch_up`).
///
/// Reconnects are bounded: `MAX_SSE_RECONNECT_ATTEMPTS` consecutive failures
/// end the loop, which drops `ev_tx` and lets the protocol's event loop fail
/// the agent. A stream that stayed up for `HEALTHY_STREAM` resets the budget,
/// so an agent that reconnects once an hour never accumulates its way to a
/// spurious give-up.
async fn run_sse_reconnect_loop(
    agent_id: AgentId,
    client: Client,
    base_url: String,
    heartbeat_gap: Duration,
    shutdown: Arc<AtomicBool>,
    ev_tx: mpsc::UnboundedSender<OpencodeEvent>,
) {
    let mut backoff = BACKOFF_INITIAL;
    let mut first = true;
    let mut attempts: u32 = 0;
    loop {
        if shutdown.load(Ordering::Relaxed) {
            return;
        }
        // A reconnected stream misses what opencode published while no
        // listener was installed; `StreamResumed` asks the protocol to read it
        // back before the first event that proves the new listener.
        let mut resumed = !first;
        first = false;

        let started = protocol_now();
        let mut delivered: u64 = 0;
        let res = opencode_sse::consume_one_stream(
            &client,
            &base_url,
            heartbeat_gap,
            |event: OpencodeEvent| {
                delivered += 1;
                forward_stream_event(&mut resumed, &ev_tx, event)
            },
        )
        .await;

        if shutdown.load(Ordering::Relaxed) {
            return;
        }
        // A stream that ran healthily earns a fresh reconnect budget. "Healthy"
        // is *any frame delivered* (heartbeats included) or a long uptime — the
        // budget exists to catch a server we cannot talk to at all, and an
        // opencode that keeps feeding us events between drops is not that.
        if delivered > 0 || protocol_now().saturating_duration_since(started) >= HEALTHY_STREAM {
            attempts = 0;
            backoff = BACKOFF_INITIAL;
        }
        attempts += 1;
        match res {
            Ok(SseExit::Cancelled) => return, // ev_tx receiver closed
            Ok(SseExit::Closed) => {
                tracing::warn!(
                    agent = %agent_id,
                    attempt = attempts,
                    max = MAX_SSE_RECONNECT_ATTEMPTS,
                    delivered,
                    "opencode SSE closed; reconnecting"
                );
            }
            Err(e) => {
                tracing::warn!(
                    agent = %agent_id,
                    attempt = attempts,
                    max = MAX_SSE_RECONNECT_ATTEMPTS,
                    delivered,
                    "opencode SSE: {e}; reconnecting"
                );
            }
        }
        if attempts > MAX_SSE_RECONNECT_ATTEMPTS {
            tracing::error!(
                agent = %agent_id,
                "opencode SSE gave up after {MAX_SSE_RECONNECT_ATTEMPTS} reconnect attempts"
            );
            return;
        }
        let jitter = jitter_factor(&agent_id);
        let sleep_for = Duration::from_secs_f64(backoff.as_secs_f64() * jitter);
        tokio::time::sleep(sleep_for).await;
        backoff = std::cmp::min(backoff * 2, BACKOFF_MAX);
    }
}

/// Forward one stream event to the protocol, preceded by
/// `OpencodeEvent::StreamResumed` when it is the first to prove a reconnected
/// stream's listener (`resumed`). False once the protocol is gone.
fn forward_stream_event(
    resumed: &mut bool,
    ev_tx: &mpsc::UnboundedSender<OpencodeEvent>,
    event: OpencodeEvent,
) -> bool {
    if *resumed && proves_sse_listener(&event) {
        *resumed = false;
        if ev_tx.send(OpencodeEvent::StreamResumed).is_err() {
            return false;
        }
    }
    ev_tx.send(event).is_ok()
}

/// The newest messages read back per session after a reconnect. A
/// disconnect lasts at most a few heartbeat gaps; a turn writes far fewer
/// assistant messages than this in that time.
const RECONNECT_CATCH_UP_MESSAGES: usize = 20;

/// Read back what a reconnect hid: the latest messages of every session
/// whose reply text is still owed (`EventAggregator::catch_up_events`). The
/// events queue ahead of the live ones that followed the marker. The reads
/// run concurrently, so the command loop waits at most one REST timeout, as
/// it does for `prompt_async`. A session whose history cannot be read is
/// logged and left to the live stream.
async fn reconnect_catch_up(
    client: &Client,
    ctx: &HttpProtocolCtx,
    worktree: &str,
    aggregator: &EventAggregator,
) -> Vec<OpencodeEvent> {
    let sessions = aggregator.catch_up_sessions();
    let pages = futures_util::future::join_all(sessions.iter().map(|session| {
        opencode_http::list_latest_messages(
            client,
            &ctx.base_url,
            worktree,
            session,
            RECONNECT_CATCH_UP_MESSAGES,
        )
    }))
    .await;
    let mut events = Vec::new();
    for (session, page) in sessions.iter().zip(pages) {
        match page {
            Ok(messages) => events.extend(aggregator.catch_up_events(session, &messages)),
            Err(error) => {
                tracing::warn!(agent = %ctx.agent_id, session = %session, "opencode reconnect catch-up: {error}");
            }
        }
    }
    events
}

/// Multiplicative ±50% jitter seeded by `agent_id` + wall-clock subsec
/// nanos. Hashing the agent_id separates parallel reconnect loops across
/// agents (two agents reconnecting at the same instant pick different
/// factors); the time component varies per-call so the same agent's
/// successive retries don't stack on identical values.
fn jitter_factor(agent_id: &AgentId) -> f64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    agent_id.hash(&mut h);
    SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0)
        .hash(&mut h);
    // Mask to 53 bits (max safely-representable u64 in f64) and divide by
    // 2^53 to get a value in [0.0, 1.0). Even at u64::MAX of the hash
    // output, this never wraps to 1.0; jitter is uniformly in [0.5, 1.5).
    const F64_FRAC: u64 = 1u64 << 53;
    let bits = h.finish() & (F64_FRAC - 1);
    0.5 + (bits as f64 / F64_FRAC as f64)
}

/// Resolve the session id for this run. A persisted resume id is mandatory:
/// if sqlite no longer has it, the spawn fails reset-required. Before any
/// prompt on a valid resume, append the current neutralizing policy suffix iff
/// it is not already the exact tail. No resume id creates a fresh session.
async fn resolve_session(
    client: &Client,
    ctx: &HttpProtocolCtx,
    worktree: &str,
    desired_permission: &serde_json::Value,
) -> Result<ResolvedSession, OpenCodeResolveError> {
    if let Some(existing) = ctx.resume_session_id.as_deref() {
        let lookup = opencode_http::get_session(client, &ctx.base_url, worktree, existing).await?;
        let session = require_found_resume(existing, lookup)
            .map_err(OpenCodeResolveError::SessionRejected)?;
        if policy_suffix_missing(&session, desired_permission)? {
            append_session_permission(
                client,
                &ctx.base_url,
                worktree,
                existing,
                desired_permission,
            )
            .await?;
        }
        return Ok(ResolvedSession {
            id: existing.to_string(),
            fresh: false,
            title: opencode_http::session_title(&session),
        });
    }
    // `split_model` returns `None` for plain identifiers/sentinels (no
    // model override sent at all), in which case there's no `model` object
    // to carry a `variant` on either — effort selection is a no-op there.
    let mut model = split_model(&ctx.spawn_model);
    if let Some(m) = model.as_mut() {
        // Raw variant key from the control plane, straight through — must
        // NOT be the canonically-reordered form used for display.
        m.variant = ctx.spawn_effort.clone();
    }
    let (id, title) = opencode_http::create_session(
        client,
        &ctx.base_url,
        worktree,
        PRIMARY_AGENT_NAME,
        model.as_ref(),
        desired_permission,
    )
    .await?;
    Ok(ResolvedSession {
        id,
        fresh: true,
        title,
    })
}

/// The session this run drives. `title` feeds the `/global/event` listener
/// probe (`probe_session_title`); `None` leaves readiness to the heartbeat.
#[derive(Debug)]
struct ResolvedSession {
    id: String,
    fresh: bool,
    title: Option<String>,
}

/// Why resolving the OpenCode session failed. A server that answered "no such
/// session" answers the same on every retry; anything else may be a dropped
/// connection.
#[derive(Debug)]
enum OpenCodeResolveError {
    SessionRejected(String),
    Other(String),
}

impl From<String> for OpenCodeResolveError {
    fn from(error: String) -> Self {
        Self::Other(error)
    }
}

impl std::fmt::Display for OpenCodeResolveError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionRejected(error) | Self::Other(error) => formatter.write_str(error),
        }
    }
}

/// A refused session fails as `Unknown` with the server's words; anything
/// else keeps the supervisor's `Network` fallback.
fn record_resolve_failure(ctx: &HttpProtocolCtx, error: &OpenCodeResolveError) {
    match error {
        OpenCodeResolveError::SessionRejected(message) => {
            ctx.fail_protocol(super::error_classify::session_rejected(&format!(
                "opencode session resolve: {message}"
            )))
        }
        OpenCodeResolveError::Other(_) => ctx.mark_protocol_failed(),
    }
}

fn require_found_resume(
    existing: &str,
    lookup: SessionLookup,
) -> Result<serde_json::Value, String> {
    match lookup {
        SessionLookup::Found(session) => Ok(session),
        SessionLookup::NotFound => Err(format!(
            "persisted OpenCode session {existing:?} was not found; reset required"
        )),
    }
}

/// Whether a session needs the compiler's current suffix appended. Structural
/// comparison is deliberate: semantically-similar reordered/extra rules are
/// not canonical and get a fresh neutralizing suffix.
fn policy_suffix_missing(
    session: &serde_json::Value,
    desired_permission: &serde_json::Value,
) -> Result<bool, String> {
    let desired = desired_permission
        .as_array()
        .ok_or_else(|| "compiled OpenCode policy is not an array".to_string())?;
    let existing = match session.get("permission") {
        None | Some(serde_json::Value::Null) => &[][..],
        Some(value) => value
            .as_array()
            .ok_or_else(|| "persisted OpenCode session permission is not an array".to_string())?,
    };
    Ok(!existing.ends_with(desired))
}

/// Resume reconciliation per spec §4. Walks `GET /session/<id>/message`,
/// PATCHes stale tool parts on the most-recent assistant message to error,
/// and (if any text was streamed pre-crash) emits a synthetic `AgentMessage`
/// so the control plane sees the partial reply. Patch errors are logged and
/// do not abort the run. Returns the compaction the history still owes, if
/// any; `Err` when the history cannot be read, which the caller treats as
/// fatal because a pending compaction cannot be ruled out.
#[allow(clippy::too_many_arguments)]
async fn reconcile_resume(
    client: &Client,
    ctx: &HttpProtocolCtx,
    worktree: &str,
    session_id: &str,
    aggregator: &mut EventAggregator,
    permission_tasks: &mut JoinSet<()>,
    pending_question: &mut Option<(String, Vec<super::opencode_sse::QuestionInfo>)>,
    delta_buf: &mut DeltaBuffer,
) -> Result<Option<opencode_http::PendingCompaction>, String> {
    let messages =
        opencode_http::list_messages(client, &ctx.base_url, worktree, session_id).await?;
    let pending = opencode_http::pending_compaction(&messages);
    aggregator.note_history_message_ids(messages.iter().filter_map(|message| {
        message
            .get("info")
            .and_then(|info| info.get("id"))
            .and_then(|id| id.as_str())
            .map(String::from)
    }));
    // Before the early return below: the compactions in this history happened
    // whether or not the last turn was interrupted, and the live stream will
    // never replay them. Same predicate as the live path, keyed by message id,
    // so a compaction that is both seeded and replayed counts once.
    let seeded = aggregator.seed_completed_compactions(
        messages
            .iter()
            .filter_map(|m| m.get("info"))
            .filter(|info| super::opencode_sse::is_completed_compaction(info))
            .filter_map(|info| info.get("id").and_then(|v| v.as_str()).map(String::from)),
    );
    // Dispatched here, not left for a later message: on a session that never
    // speaks again the recovered count would never reach the wire.
    if !seeded.is_empty() {
        let to_dispatch = coalesce_deltas(
            sift_question_actions(seeded, pending_question),
            delta_buf,
            protocol_now(),
            DELTA_WINDOW,
        );
        dispatch_actions(ctx, client, permission_tasks, worktree, to_dispatch).await;
    }

    let Some(turn) = opencode_http::collect_interrupted_parts(&messages) else {
        // Last assistant message completed pre-crash — nothing to do.
        tracing::debug!(agent = %ctx.agent_id, "opencode resume: no interrupted assistant turn");
        return Ok(pending);
    };

    tracing::info!(
        agent = %ctx.agent_id,
        message_id = %turn.message_id,
        stale_parts = turn.stale_part_ids.len(),
        partial_text_len = turn.partial_text.len(),
        "opencode resume: reconciling interrupted assistant message"
    );

    for pid in &turn.stale_part_ids {
        if let Err(e) = opencode_http::patch_part_interrupted(
            client,
            &ctx.base_url,
            worktree,
            session_id,
            &turn.message_id,
            pid,
            "runtime restarted",
        )
        .await
        {
            tracing::warn!(
                agent = %ctx.agent_id,
                part = %pid,
                "opencode resume: patch_part_interrupted failed: {e}"
            );
        }
    }

    // Skip the synthetic AgentMessage when no text was streamed — emitting
    // an empty AgentMessage would clutter the control plane with a turn
    // that has no content.
    if !turn.partial_text.is_empty() {
        let actions = aggregator.emit_synthetic_resume_message(&turn.message_id, turn.partial_text);
        // Route through the real `permission_tasks` JoinSet so any future
        // aggregator change that yields a `PermissionReply` here doesn't
        // silently leak the spawned task. Sift question actions for the
        // same reason — any future aggregator change yielding a
        // PendingQuestion here would otherwise be silently dropped by
        // dispatch_actions's defensive no-op arm. Same logic for
        // `coalesce_deltas`: `emit_synthetic_resume_message` only emits
        // AgentMessage today, but routing through keeps the invariant
        // that *every* path emitting opencode signals goes through the
        // delta coalescer.
        let to_dispatch = coalesce_deltas(
            sift_question_actions(actions, pending_question),
            delta_buf,
            protocol_now(),
            DELTA_WINDOW,
        );
        dispatch_actions(ctx, client, permission_tasks, worktree, to_dispatch).await;
    }
    Ok(pending)
}

/// Spec §3 Graceful stop: POST /abort, wait up to `idle_wait` (5s in
/// production, `None` skips it) for the primary session to reach Idle (driving the aggregator with any events that
/// arrive in the meantime so subscribers see the transition), then POST
/// /instance/dispose with a 5s timeout. Errors are logged; the outer
/// supervisor will SIGTERM the pgroup regardless.
#[allow(clippy::too_many_arguments)]
async fn graceful_stop(
    ctx: &HttpProtocolCtx,
    client: &Client,
    worktree: &str,
    session_id: &str,
    idle_wait: Option<Duration>,
    ev_rx: &mut mpsc::UnboundedReceiver<OpencodeEvent>,
    aggregator: &mut EventAggregator,
    permission_tasks: &mut JoinSet<()>,
    pending_question: &mut Option<(String, Vec<super::opencode_sse::QuestionInfo>)>,
    delta_buf: &mut DeltaBuffer,
) {
    if let Err(e) = opencode_http::abort(client, &ctx.base_url, worktree, session_id).await {
        tracing::warn!(agent = %ctx.agent_id, "graceful stop: abort failed: {e}");
    }

    if let Some(idle_wait) = idle_wait {
        let deadline = tokio::time::Instant::now() + idle_wait;
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => {
                    tracing::debug!(agent = %ctx.agent_id, "graceful stop: idle wait deadline");
                    break;
                }
                ev = ev_rx.recv() => match ev {
                    Some(event) => {
                        let actions = aggregator.handle_event(event, protocol_now());
                        let to_dispatch = coalesce_deltas(
                            sift_question_actions(actions, pending_question),
                            delta_buf,
                            protocol_now(),
                            DELTA_WINDOW,
                        );
                        dispatch_actions(ctx, client, permission_tasks, worktree, to_dispatch).await;
                        if aggregator.is_idle() {
                            break;
                        }
                    }
                    None => break,
                }
            }
        }
    }

    match tokio::time::timeout(
        DISPOSE_TIMEOUT,
        dispose_instance(client, &ctx.base_url, worktree),
    )
    .await
    {
        Ok(Ok(())) => {
            tracing::debug!(agent = %ctx.agent_id, "graceful stop: dispose ok");
        }
        Ok(Err(e)) => {
            tracing::warn!(agent = %ctx.agent_id, "graceful stop: dispose error: {e}");
        }
        Err(_) => {
            tracing::warn!(agent = %ctx.agent_id, "graceful stop: dispose timed out");
        }
    }
}

/// Coalesce buffer for opencode's `AgentResponseDelta` signals. See
/// `DELTA_WINDOW` for rationale.
///
/// `pending` holds the in-progress merge: `(agent_id, response_id,
/// accumulated_text)`. `flush_at` is the absolute deadline; `None` when no
/// merge is in flight (i.e. nothing to flush).
#[derive(Default)]
struct DeltaBuffer {
    pending: Option<(AgentId, u64, String)>,
    flush_at: Option<Instant>,
}

/// Walk `actions` in order, coalescing consecutive `AgentResponseDelta`s that
/// share `response_id` into the buffer. Any non-delta action flushes the
/// pending merge first (so the merged delta precedes downstream signals such
/// as `AgentMessage` / state changes), then passes through. A delta with a
/// new `response_id` flushes the previous merge and starts a new one.
///
/// On the first delta of a window the deadline is set to `now + window`; it
/// is **not** re-extended by later deltas — a continuous stream flushes at
/// most every `window`. The remainder of the work is the per-deadline flush
/// driven by the event loop via [`flush_delta_buffer`].
fn coalesce_deltas(
    actions: Vec<Action>,
    buf: &mut DeltaBuffer,
    now: Instant,
    window: Duration,
) -> Vec<Action> {
    let mut out: Vec<Action> = Vec::with_capacity(actions.len());
    for action in actions {
        match action {
            Action::Signal(Signal::AgentResponseDelta {
                agent_id,
                response_id,
                delta,
                ..
            }) => {
                match buf.pending.as_mut() {
                    Some((p_agent, p_rid, p_text))
                        if *p_rid == response_id && *p_agent == agent_id =>
                    {
                        p_text.push_str(&delta);
                    }
                    Some(_) => {
                        // response_id (or agent_id) changed — flush previous merge first.
                        if let Some(a) = flush_delta_buffer(buf) {
                            out.push(a);
                        }
                        buf.pending = Some((agent_id, response_id, delta));
                        buf.flush_at = Some(now + window);
                    }
                    None => {
                        buf.pending = Some((agent_id, response_id, delta));
                        buf.flush_at = Some(now + window);
                    }
                }
            }
            other => {
                if let Some(a) = flush_delta_buffer(buf) {
                    out.push(a);
                }
                out.push(other);
            }
        }
    }
    out
}

/// Drain the pending merge into a single `AgentResponseDelta` signal and
/// clear `flush_at`. Returns `None` if nothing was pending.
fn flush_delta_buffer(buf: &mut DeltaBuffer) -> Option<Action> {
    let (agent_id, response_id, text) = buf.pending.take()?;
    buf.flush_at = None;
    Some(Action::Signal(Signal::AgentResponseDelta {
        agent_id,
        execution_generation: None,
        spawn_incarnation_id: None,
        turn_epoch: None,
        response_id,
        delta: text,
    }))
}

/// `select!`-friendly sleep that resolves at `at`, or stays pending forever
/// when `at` is `None`. Used to make the deadline branch inert when no merge
/// is in flight without restructuring the `select!`.
async fn sleep_until_optional(at: Option<Instant>) {
    match at {
        Some(t) => tokio::time::sleep_until(tokio::time::Instant::from_std(t)).await,
        None => std::future::pending::<()>().await,
    }
}

/// Filter the question-tracking actions out of an aggregator batch into the
/// protocol-layer `pending_question` mirror, returning the remainder for
/// `dispatch_actions`. Centralised so every path that dispatches
/// aggregator output (event loop, graceful_stop drain, resume reconcile,
/// finalize) updates the mirror — `dispatch_actions` itself treats the
/// question variants as a defensive no-op.
fn sift_question_actions(
    actions: Vec<Action>,
    pending_question: &mut Option<(String, Vec<super::opencode_sse::QuestionInfo>)>,
) -> Vec<Action> {
    let mut out: Vec<Action> = Vec::with_capacity(actions.len());
    for a in actions {
        match a {
            Action::PendingQuestion {
                request_id,
                questions,
            } => {
                *pending_question = Some((request_id, questions));
            }
            Action::PendingQuestionClear { request_id } => {
                if pending_question.as_ref().map(|(id, _)| id.as_str()) == Some(request_id.as_str())
                {
                    *pending_question = None;
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// Dispatch a batch of `Action`s the aggregator returned. Signals go to
/// `signal_tx` (with `status_tx` mirroring for state changes);
/// `PermissionReply` becomes a tracked `permission_reply` POST attached to
/// `permission_tasks` so the protocol can drain them on shutdown and stay
/// bounded under sustained doom_loop traffic.
async fn dispatch_actions(
    ctx: &HttpProtocolCtx,
    client: &Client,
    permission_tasks: &mut JoinSet<()>,
    worktree: &str,
    actions: Vec<Action>,
) {
    for action in actions {
        match action {
            Action::Signal(s) => dispatch_signal(ctx, s).await,
            Action::PermissionReply { request_id } => {
                let c = client.clone();
                let base_url = ctx.base_url.clone();
                let wt = worktree.to_string();
                let agent = ctx.agent_id.clone();
                permission_tasks.spawn(async move {
                    if let Err(e) = permission_reply(&c, &base_url, &wt, &request_id).await {
                        tracing::warn!(agent = %agent, "permission_reply: {e}");
                    }
                });
            }
            // PendingQuestion / PendingQuestionClear are filtered out by
            // the caller (the protocol's event loop owns the local mirror
            // for translating ProvideAnswers). If one reaches here it's a
            // bug — fall through silently to avoid panics in shutdown
            // paths that route ALL actions through dispatch_actions.
            Action::PendingQuestion { .. } | Action::PendingQuestionClear { .. } => {}
        }
    }
}

/// Publish a local signal without issuing provider requests.
async fn dispatch_signal(ctx: &HttpProtocolCtx, mut s: Signal) {
    let (spawn_incarnation_id, turn_epoch) = crate::engine::signal_identity(&ctx.status_tx);
    s.set_execution_identity(
        ctx.execution_generation,
        spawn_incarnation_id,
        Some(turn_epoch),
    );
    if let Signal::AgentStateChanged {
        new_state,
        spawn_incarnation_id,
        turn_epoch,
        ..
    } = &mut s
    {
        if matches!(new_state, AgentState::Idle) {
            ctx.finish_top_level_turn();
            if ctx
                .mcp_readiness
                .as_ref()
                .is_some_and(|barrier| !barrier.permits_state(new_state))
            {
                return;
            }
        }
        let ns = new_state.clone();
        ctx.status_tx.send_modify(|r: &mut AgentRecord| {
            r.state = ns;
            r.last_activity = SystemTime::now();
        });
        *spawn_incarnation_id = crate::engine::signal_identity(&ctx.status_tx).0;
        *turn_epoch = Some(crate::engine::signal_identity(&ctx.status_tx).1);
    }
    let _ = ctx.signal_tx.send(s).await;
}

/// Route an inbound `Command::ProvideAnswers` to opencode.
///
/// Resolution:
/// - No pending question → log + drop (control plane sent an answer for a
///   question we never tracked).
/// - Translation OK → POST `/question/<id>/reply`.
/// - Translation Err (e.g. answer-count mismatch) → POST
///   `/question/<id>/reject` so opencode's `Question.ask` promise resolves
///   with `RejectedError` instead of dangling forever. The pending state
///   is left for the SSE `question.rejected` event to clear via the
///   aggregator — single source of truth.
async fn handle_provide_answers(
    client: &Client,
    base_url: &str,
    worktree: &str,
    agent_id: &AgentId,
    pending_question: Option<&(String, Vec<super::opencode_sse::QuestionInfo>)>,
    answers: &[crate::types::QuestionAnswer],
) {
    let Some((req_id, questions)) = pending_question else {
        tracing::warn!(
            agent = %agent_id,
            "ProvideAnswers with no pending question — dropping"
        );
        return;
    };
    match translate_answers_for_opencode(answers, questions) {
        Ok(reply_answers) => {
            if let Err(e) =
                opencode_http::question_reply(client, base_url, worktree, req_id, reply_answers)
                    .await
            {
                tracing::warn!(
                    agent = %agent_id,
                    request_id = %req_id,
                    "question_reply failed: {e}"
                );
            }
        }
        Err(e) => {
            tracing::warn!(
                agent = %agent_id,
                request_id = %req_id,
                "ProvideAnswers translation failed: {e}; rejecting question to unblock opencode"
            );
            if let Err(e) = opencode_http::question_reject(client, base_url, worktree, req_id).await
            {
                tracing::warn!(
                    agent = %agent_id,
                    request_id = %req_id,
                    "question_reject failed: {e}"
                );
            }
        }
    }
}

/// Translate a wire-shape `Vec<QuestionAnswer>` into opencode's reply
/// shape `Vec<Vec<String>>` (one outer entry per question, inner is the
/// selected label(s) for that question). The runtime currently models a
/// single-select-per-question wire so each inner Vec has exactly one
/// element.
///
/// `SelectOption { option }` (1-indexed per `QuestionOption.number`):
///   - If `option <= q.options.len()` → that listed label.
///   - If `option == q.options.len() + 1` and `q.custom` → error (the
///     user picked the free-text slot but didn't supply text — caller
///     should have used `FreeText` instead).
///   - Otherwise → out-of-range error.
///
/// `FreeText { text }` → `[text]` (opencode accepts arbitrary strings as
/// answers; the model receives them as the labels typed).
fn translate_answers_for_opencode(
    answers: &[crate::types::QuestionAnswer],
    questions: &[super::opencode_sse::QuestionInfo],
) -> Result<Vec<Vec<String>>, String> {
    if answers.len() != questions.len() {
        return Err(format!(
            "answer count {} != question count {}",
            answers.len(),
            questions.len()
        ));
    }
    let mut out: Vec<Vec<String>> = Vec::with_capacity(answers.len());
    for (i, a) in answers.iter().enumerate() {
        let q = &questions[i];
        let translated: Vec<String> = match a {
            crate::types::QuestionAnswer::SelectOption { option } => {
                let idx = (*option as usize).saturating_sub(1);
                if idx < q.options.len() {
                    vec![q.options[idx].clone()]
                } else if idx == q.options.len() && q.custom {
                    return Err(format!(
                        "question {i}: SelectOption picked the free-text slot; use FreeText instead"
                    ));
                } else {
                    return Err(format!(
                        "question {i}: option {option} out of range (options.len={})",
                        q.options.len()
                    ));
                }
            }
            crate::types::QuestionAnswer::SelectOptions { options } => {
                // Multi-select: each option number maps to its listed label.
                // opencode's reply shape is one inner Vec per question, so the
                // selected labels go in directly.
                let mut labels = Vec::with_capacity(options.len());
                for option in options {
                    let idx = (*option as usize).saturating_sub(1);
                    if idx < q.options.len() {
                        labels.push(q.options[idx].clone());
                    } else {
                        return Err(format!(
                            "question {i}: option {option} out of range (options.len={})",
                            q.options.len()
                        ));
                    }
                }
                labels
            }
            crate::types::QuestionAnswer::FreeText { text } => vec![text.clone()],
        };
        out.push(translated);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn auth_hold_blocks_queued_input_until_new_input_or_recovery() {
        let mut hold = super::AuthHold::default();
        assert!(!hold.blocks_dispatch());
        // The auth failure latches: what is already queued waits.
        hold.observe(false, true);
        assert!(hold.blocks_dispatch());
        // A latched repeat (idle after the error) keeps waiting.
        hold.observe(true, true);
        assert!(hold.blocks_dispatch());
        // A newly received input releases it.
        hold.admit();
        assert!(!hold.blocks_dispatch());
        // The next failure holds again, and provider activity that clears
        // the latch releases it.
        hold.observe(false, true);
        assert!(hold.blocks_dispatch());
        hold.observe(true, false);
        assert!(!hold.blocks_dispatch());
    }

    #[tokio::test]
    async fn protocol_clock_follows_stationary_and_advanced_timer_time() {
        crate::test_clock::frozen(async {
            let start = super::protocol_now();
            tokio::task::yield_now().await;
            assert_eq!(super::protocol_now(), start);
            tokio::time::advance(super::DELTA_WINDOW * 2).await;
            assert_eq!(super::protocol_now(), start + super::DELTA_WINDOW * 2);
        })
        .await;
    }

    use super::opencode_sse::QuestionInfo;
    use super::*;
    use crate::adapter::opencode_sse::OpenCodeTokens;
    use crate::types::{DeliveryDisposition, Signal};
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{broadcast, oneshot, watch};

    fn qi(question: &str) -> QuestionInfo {
        QuestionInfo {
            question: question.into(),
            header: "h".into(),
            options: vec!["a".into(), "b".into()],
            multiple: false,
            custom: false,
        }
    }

    fn sig_state_change() -> Signal {
        Signal::AgentStateChanged {
            agent_id: AgentId::new("a1"),
            execution_generation: None,
            new_state: crate::types::AgentState::Idle,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        }
    }

    #[test]
    fn automatic_compaction_uses_threshold_once_per_compaction_count() {
        assert_eq!(
            automatic_compaction_candidate(Some((299_999, 1)), 300_000, None),
            None
        );
        assert_eq!(
            automatic_compaction_candidate(Some((300_000, 1)), 300_000, None),
            Some(1)
        );
        assert_eq!(
            automatic_compaction_candidate(Some((300_000, 1)), 300_000, Some(1)),
            None
        );
        assert_eq!(
            automatic_compaction_candidate(Some((450_000, 2)), 300_000, Some(1)),
            Some(2)
        );
    }

    #[test]
    fn automatic_compaction_with_unknown_context_waits_for_post_compaction_turn() {
        let mut aggregator =
            EventAggregator::new(AgentId::new("a1"), "session-1".into(), None, None);
        let actions = aggregator.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "session-1".into(),
                message_id: "message-1".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: Some(OpenCodeTokens {
                    total: Some(300_000),
                    ..Default::default()
                }),
                compaction: false,
                compaction_completed: false,
            },
            Instant::now(),
        );
        assert!(actions
            .iter()
            .all(|action| !matches!(action, Action::Signal(Signal::ContextLength { .. }))));

        let mut pending = automatic_compaction_candidate(
            aggregator.automatic_compaction_context(),
            300_000,
            None,
        );
        assert_eq!(pending, Some(0));

        let last_requested_at = pending.take();
        assert_eq!(last_requested_at, Some(0));

        let _ = aggregator.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "session-1".into(),
                message_id: "compaction-1".into(),
                role: "assistant".into(),
                finish: None,
                tokens: None,
                compaction: true,
                compaction_completed: false,
            },
            Instant::now(),
        );
        pending = automatic_compaction_candidate(
            aggregator.automatic_compaction_context(),
            300_000,
            last_requested_at,
        );
        assert_eq!(pending, None, "compaction start must not re-arm");

        let _ = aggregator.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "session-1".into(),
                message_id: "compaction-1".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: None,
                compaction: true,
                compaction_completed: true,
            },
            Instant::now(),
        );
        pending = automatic_compaction_candidate(
            aggregator.automatic_compaction_context(),
            300_000,
            last_requested_at,
        );
        assert_eq!(pending, None, "compaction completion must not re-arm");

        let _ = aggregator.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "session-1".into(),
                message_id: "warmup-2".into(),
                role: "assistant".into(),
                finish: None,
                tokens: Some(OpenCodeTokens {
                    total: Some(0),
                    ..Default::default()
                }),
                compaction: false,
                compaction_completed: false,
            },
            Instant::now(),
        );
        pending = automatic_compaction_candidate(
            aggregator.automatic_compaction_context(),
            300_000,
            last_requested_at,
        );
        assert_eq!(pending, None, "a zero-token warmup must not re-arm");

        let _ = aggregator.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "session-1".into(),
                message_id: "message-2".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: Some(OpenCodeTokens {
                    total: Some(120_000),
                    ..Default::default()
                }),
                compaction: false,
                compaction_completed: false,
            },
            Instant::now(),
        );
        pending = automatic_compaction_candidate(
            aggregator.automatic_compaction_context(),
            300_000,
            last_requested_at,
        );
        assert_eq!(pending, None, "a below-threshold turn must not re-arm");

        let _ = aggregator.handle_event(
            OpencodeEvent::MessageUpdated {
                compaction_failed: false,
                compaction_error: None,
                session_id: "session-1".into(),
                message_id: "message-3".into(),
                role: "assistant".into(),
                finish: Some("stop".into()),
                tokens: Some(OpenCodeTokens {
                    total: Some(310_000),
                    ..Default::default()
                }),
                compaction: false,
                compaction_completed: false,
            },
            Instant::now(),
        );
        pending = automatic_compaction_candidate(
            aggregator.automatic_compaction_context(),
            300_000,
            last_requested_at,
        );
        assert_eq!(pending, Some(1), "a later ordinary turn may re-arm");
    }

    fn touch_suffix() -> serde_json::Value {
        serde_json::json!([
            {"permission":"*", "pattern":"*", "action":"allow"},
            {"permission":"bash", "pattern":"touch", "action":"deny"},
            {"permission":"bash", "pattern":"touch *", "action":"deny"}
        ])
    }

    #[test]
    fn unchanged_resume_policy_has_no_duplicate_suffix() {
        let suffix = touch_suffix();
        let session = serde_json::json!({
            "permission": suffix.as_array().unwrap().clone()
        });
        assert!(!policy_suffix_missing(&session, &suffix).unwrap());
    }

    #[test]
    fn changed_or_removed_resume_policy_appends_neutralizer() {
        let old = touch_suffix();
        let removed = serde_json::json!([
            {"permission":"*", "pattern":"*", "action":"allow"}
        ]);
        let session = serde_json::json!({"permission": old});
        assert!(policy_suffix_missing(&session, &removed).unwrap());

        let mut appended = session["permission"].as_array().unwrap().clone();
        appended.extend(removed.as_array().unwrap().clone());
        assert_eq!(appended.last().unwrap()["action"], "allow");
        assert!(
            !policy_suffix_missing(&serde_json::json!({"permission": appended}), &removed).unwrap()
        );
    }

    #[test]
    fn stale_persisted_session_requires_explicit_reset() {
        let existing = "ses_stale";
        let error = require_found_resume(existing, SessionLookup::NotFound).unwrap_err();
        assert!(error.contains("reset required"));
        assert!(error.contains(existing));
    }

    // ---- sift_question_actions ----

    #[test]
    fn sift_pending_question_updates_mirror_and_drops_action() {
        let mut pending: Option<(String, Vec<QuestionInfo>)> = None;
        let actions = vec![
            Action::Signal(sig_state_change()),
            Action::PendingQuestion {
                request_id: "q-1".into(),
                questions: vec![qi("which?")],
            },
        ];
        let out = sift_question_actions(actions, &mut pending);
        assert_eq!(out.len(), 1, "PendingQuestion should be filtered out");
        assert!(matches!(out[0], Action::Signal(_)));
        let (id, qs) = pending.expect("mirror populated");
        assert_eq!(id, "q-1");
        assert_eq!(qs.len(), 1);
    }

    #[test]
    fn sift_clear_matching_request_id_clears_mirror() {
        let mut pending = Some(("q-1".to_string(), vec![qi("which?")]));
        let out = sift_question_actions(
            vec![Action::PendingQuestionClear {
                request_id: "q-1".into(),
            }],
            &mut pending,
        );
        assert!(out.is_empty());
        assert!(pending.is_none());
    }

    #[test]
    fn sift_clear_nonmatching_request_id_leaves_mirror() {
        let mut pending = Some(("q-7".to_string(), vec![qi("which?")]));
        let out = sift_question_actions(
            vec![Action::PendingQuestionClear {
                request_id: "q-1".into(),
            }],
            &mut pending,
        );
        assert!(out.is_empty());
        assert_eq!(
            pending.as_ref().map(|(id, _)| id.as_str()),
            Some("q-7"),
            "stray clear must not blow away an unrelated pending question"
        );
    }

    // ---- coalesce_deltas / flush_delta_buffer ----

    fn delta(rid: u64, s: &str) -> Action {
        Action::Signal(Signal::AgentResponseDelta {
            agent_id: AgentId::new("a1"),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            response_id: rid,
            delta: s.into(),
        })
    }

    fn unwrap_delta(a: &Action) -> (u64, &str) {
        if let Action::Signal(Signal::AgentResponseDelta {
            response_id, delta, ..
        }) = a
        {
            (*response_id, delta.as_str())
        } else {
            panic!("not an AgentResponseDelta: {a:?}");
        }
    }

    #[test]
    fn coalesce_merges_consecutive_deltas_within_window() {
        // Several deltas sharing the same response_id arrive in one batch.
        // None are emitted to `out`; they're buffered. A flush_delta_buffer
        // call then yields the merged text.
        let mut buf = DeltaBuffer::default();
        let now = Instant::now();
        let out = coalesce_deltas(
            vec![delta(1, "hi"), delta(1, " "), delta(1, "there")],
            &mut buf,
            now,
            DELTA_WINDOW,
        );
        assert!(out.is_empty(), "deltas buffered, not emitted: {out:?}");
        assert_eq!(buf.flush_at, Some(now + DELTA_WINDOW));
        let flushed = flush_delta_buffer(&mut buf).expect("buffer had pending");
        let (rid, text) = unwrap_delta(&flushed);
        assert_eq!(rid, 1);
        assert_eq!(text, "hi there");
        assert!(buf.pending.is_none());
        assert!(buf.flush_at.is_none());
    }

    #[test]
    fn coalesce_non_delta_action_flushes_pending_first() {
        // A non-delta action must emerge from coalesce_deltas AFTER the
        // flushed merged delta — ordering must be preserved so downstream
        // sees the streaming text before the terminal AgentMessage / state.
        let mut buf = DeltaBuffer::default();
        let now = Instant::now();
        let out = coalesce_deltas(
            vec![
                delta(1, "hi"),
                delta(1, " world"),
                Action::Signal(sig_state_change()),
            ],
            &mut buf,
            now,
            DELTA_WINDOW,
        );
        assert_eq!(out.len(), 2, "merged delta + state change");
        let (rid, text) = unwrap_delta(&out[0]);
        assert_eq!(rid, 1);
        assert_eq!(text, "hi world");
        assert!(matches!(
            out[1],
            Action::Signal(Signal::AgentStateChanged { .. })
        ));
        assert!(
            buf.pending.is_none(),
            "buffer drained by flush-before-pass-through"
        );
        assert!(buf.flush_at.is_none());
    }

    #[test]
    fn coalesce_response_id_change_flushes_previous_and_starts_new() {
        // Two response_ids back-to-back: the first merge flushes into the
        // output, the second remains buffered for the next window.
        let mut buf = DeltaBuffer::default();
        let now = Instant::now();
        let out = coalesce_deltas(
            vec![delta(1, "a"), delta(1, "b"), delta(2, "x"), delta(2, "y")],
            &mut buf,
            now,
            DELTA_WINDOW,
        );
        assert_eq!(out.len(), 1, "rid=1 merge flushed, rid=2 still buffered");
        let (rid, text) = unwrap_delta(&out[0]);
        assert_eq!(rid, 1);
        assert_eq!(text, "ab");
        // rid=2 is buffered and ready to flush on deadline.
        let flushed = flush_delta_buffer(&mut buf).expect("rid=2 pending");
        let (rid2, text2) = unwrap_delta(&flushed);
        assert_eq!(rid2, 2);
        assert_eq!(text2, "xy");
    }

    #[test]
    fn coalesce_different_agent_id_flushes_previous_and_starts_new() {
        // Belt-and-suspenders: the runtime only ever runs one agent per
        // `EventAggregator` (and thus per `DeltaBuffer`), but the merge
        // condition also checks agent_id. Verify that a foreign agent id in
        // the batch is treated like a response_id change.
        let mut buf = DeltaBuffer::default();
        let now = Instant::now();
        let out = coalesce_deltas(
            vec![
                Action::Signal(Signal::AgentResponseDelta {
                    agent_id: AgentId::new("a1"),
                    execution_generation: None,
                    spawn_incarnation_id: None,
                    turn_epoch: None,
                    response_id: 1,
                    delta: "hi".into(),
                }),
                Action::Signal(Signal::AgentResponseDelta {
                    agent_id: AgentId::new("a2"),
                    execution_generation: None,
                    spawn_incarnation_id: None,
                    turn_epoch: None,
                    response_id: 1,
                    delta: "bye".into(),
                }),
            ],
            &mut buf,
            now,
            DELTA_WINDOW,
        );
        assert_eq!(
            out.len(),
            1,
            "first agent's merge flushed by agent_id change"
        );
        let (_, text) = unwrap_delta(&out[0]);
        assert_eq!(text, "hi");
        // a2 is now pending.
        let flushed = flush_delta_buffer(&mut buf).expect("a2 pending");
        let (_, text2) = unwrap_delta(&flushed);
        assert_eq!(text2, "bye");
    }

    #[test]
    fn coalesce_resets_deadline_after_response_id_change() {
        // After a response_id change flushes the previous merge, the new
        // pending entry must arm a fresh deadline.
        let mut buf = DeltaBuffer::default();
        let now = Instant::now();
        let _ = coalesce_deltas(
            vec![delta(1, "a"), delta(2, "b")],
            &mut buf,
            now,
            DELTA_WINDOW,
        );
        assert_eq!(
            buf.flush_at,
            Some(now + DELTA_WINDOW),
            "new pending merge must have its own deadline"
        );
    }

    #[test]
    fn flush_delta_buffer_clears_state_and_is_idempotent() {
        // Empty buffer flush is None; flushing twice yields only one signal.
        let mut buf = DeltaBuffer::default();
        assert!(flush_delta_buffer(&mut buf).is_none());

        let now = Instant::now();
        let _ = coalesce_deltas(vec![delta(7, "hello")], &mut buf, now, DELTA_WINDOW);
        assert!(buf.pending.is_some());
        assert!(buf.flush_at.is_some());
        assert!(flush_delta_buffer(&mut buf).is_some());
        assert!(buf.pending.is_none());
        assert!(buf.flush_at.is_none());
        // Second flush is a no-op.
        assert!(flush_delta_buffer(&mut buf).is_none());
    }

    // ---- handle_provide_answers ----

    /// One-shot HTTP capture server: returns the URL + a receiver that
    /// yields the first request line (e.g. `POST /question/q-1/reject?...`).
    async fn one_shot_server() -> (String, oneshot::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{}", addr);
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let line = req.lines().next().unwrap_or("").to_string();
            let _ = tx.send(line);
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .await
                .unwrap();
            let _ = sock.shutdown().await;
        });
        (base, rx)
    }

    #[tokio::test]
    async fn provide_answers_mismatch_fewer_answers_hits_reject() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let pending = (
            "q-1".to_string(),
            vec![qi("which framework?"), qi("which db?")],
        );
        // Only one answer for two questions → translation Err → reject.
        let answers = vec![crate::types::QuestionAnswer::SelectOption { option: 1 }];
        handle_provide_answers(
            &client,
            &base,
            "/tmp/wt",
            &AgentId::new("a1"),
            Some(&pending),
            &answers,
        )
        .await;
        let line = rx.await.unwrap();
        assert!(
            line.starts_with("POST /question/q-1/reject?directory=/tmp/wt"),
            "expected reject, got: {line}"
        );
    }

    #[tokio::test]
    async fn provide_answers_mismatch_more_answers_hits_reject() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let pending = ("q-1".to_string(), vec![qi("which framework?")]);
        let answers = vec![
            crate::types::QuestionAnswer::SelectOption { option: 1 },
            crate::types::QuestionAnswer::SelectOption { option: 2 },
        ];
        handle_provide_answers(
            &client,
            &base,
            "/tmp/wt",
            &AgentId::new("a1"),
            Some(&pending),
            &answers,
        )
        .await;
        let line = rx.await.unwrap();
        assert!(
            line.starts_with("POST /question/q-1/reject?directory=/tmp/wt"),
            "expected reject, got: {line}"
        );
    }

    #[tokio::test]
    async fn provide_answers_ok_hits_reply() {
        let (base, rx) = one_shot_server().await;
        let client = Client::new();
        let pending = ("q-1".to_string(), vec![qi("which?")]);
        let answers = vec![crate::types::QuestionAnswer::SelectOption { option: 1 }];
        handle_provide_answers(
            &client,
            &base,
            "/tmp/wt",
            &AgentId::new("a1"),
            Some(&pending),
            &answers,
        )
        .await;
        let line = rx.await.unwrap();
        assert!(
            line.starts_with("POST /question/q-1/reply?directory=/tmp/wt"),
            "expected reply, got: {line}"
        );
    }

    // ------------------------------------------------------------------
    // Delivery-attempt correlation.
    // ------------------------------------------------------------------

    fn delivery_test_ctx(
        base_url: &str,
    ) -> (
        HttpProtocolCtx,
        mpsc::UnboundedSender<SupervisorMsg>,
        broadcast::Receiver<Signal>,
    ) {
        let agent_id = AgentId::new("opencode-test");
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let signal_tx = crate::engine::SignalSender::new(256);
        let signal_rx = signal_tx.subscribe();
        let (status_tx, _status_rx) = watch::channel(AgentRecord {
            id: agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "opencode".to_string(),
            state: AgentState::Starting,
            pid: None,
            worktree_name: None,
            worktree_path: None,
            last_activity: SystemTime::now(),
        });
        let ctx = HttpProtocolCtx {
            mcp_readiness: None,
            agent_id,
            execution_generation: None,
            adapter_name: "opencode".into(),
            base_url: base_url.to_string(),
            spawn_model: "claude-sonnet-4-5".into(),
            spawn_effort: None,
            context_length: None,
            auto_compact_tokens: 300_000,
            worktree_path: None,
            working_dir: std::path::PathBuf::from("/tmp"),
            scratch_dir: std::path::PathBuf::from("/tmp"),
            resume_session_id: None,
            session_resume_policy: crate::types::SessionResumePolicy::Required,
            codex_root: None,
            fork_from: None,
            cmd_rx,
            signal_tx,
            status_tx,
            turn_epoch_counter: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            protocol_failed: Arc::new(AtomicBool::new(false)),
            stop_requested: Arc::new(AtomicBool::new(false)),
            protocol_failure: Arc::new(std::sync::Mutex::new(None)),
            live_facts: std::sync::Arc::new(
                crate::engine::agent_supervisor::LiveSessionFacts::default(),
            ),
        };
        (ctx, cmd_tx, signal_rx)
    }

    async fn resolve_failure_for(status_line: &'static str) -> HttpProtocolCtx {
        let base = repeating_status_server(status_line).await;
        let (mut ctx, _commands, _signals) = delivery_test_ctx(&base);
        ctx.resume_session_id = Some("persisted-session".into());
        let error = resolve_session(&Client::new(), &ctx, "/tmp/wt", &serde_json::json!({}))
            .await
            .expect_err("resume of a missing session must fail");
        record_resolve_failure(&ctx, &error);
        ctx
    }

    #[tokio::test]
    async fn missing_resume_session_fails_unknown_with_message() {
        let ctx = resolve_failure_for("404 Not Found").await;
        assert!(ctx.protocol_failed.load(Ordering::Acquire));
        let error = ctx
            .protocol_failure
            .lock()
            .unwrap()
            .clone()
            .expect("a classified failure");
        assert_eq!(error.kind, crate::types::AgentErrorKind::Unknown);
        assert!(error.message.unwrap().contains("reset required"));
    }

    #[tokio::test]
    async fn unreachable_session_lookup_keeps_network_fallback() {
        let ctx = resolve_failure_for("503 Service Unavailable").await;
        assert!(ctx.protocol_failed.load(Ordering::Acquire));
        assert!(ctx.protocol_failure.lock().unwrap().is_none());
    }

    /// A server that accepts connections forever, responding to each with a
    /// fixed status line and empty JSON body — enough for `prompt_async` to
    /// read `resp.status()` and (on failure) `resp.text()`.
    async fn repeating_status_server(status_line: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let _ = sock.read(&mut buf).await;
                    let _ = sock
                        .write_all(
                            format!("HTTP/1.1 {status_line}\r\nContent-Length: 2\r\n\r\n{{}}")
                                .as_bytes(),
                        )
                        .await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        format!("http://{addr}")
    }

    /// Accept: the id is visible in `pending_delivery_ids` immediately, the
    /// moment `SupervisorMsg::Input` is queued — before any dispatch attempt.
    #[tokio::test]
    async fn delivery_id_pending_on_accept() {
        let (ctx, _cmd_tx, _sig) = delivery_test_ctx("http://127.0.0.1:0");
        ctx.push_pending_delivery(Some("oc-accept".to_string()));
        assert_eq!(
            ctx.status_tx.borrow().pending_delivery_ids,
            vec!["oc-accept".to_string()]
        );
        assert!(ctx.status_tx.borrow().delivery_dispositions.is_empty());
    }

    /// Start: a successful `prompt_async` — the same event as send for
    /// opencode, no separate "started" notification — resolves the id out of
    /// `pending_delivery_ids` and into a `Started` disposition.
    #[tokio::test]
    async fn dispatch_pending_input_marks_started_on_success() {
        let base = repeating_status_server("200 OK").await;
        let (ctx, _cmd_tx, _sig) = delivery_test_ctx(&base);
        let client = Client::new();
        let mut pending: VecDeque<(String, Option<String>, Option<String>)> = VecDeque::new();
        pending.push_back(("hello".to_string(), None, Some("oc-started".to_string())));
        let mut retries = 0u32;
        ctx.push_pending_delivery(Some("oc-started".to_string()));

        let sent_working = dispatch_pending_input(
            &client,
            &ctx,
            "/tmp/wt",
            "sess-1",
            &mut pending,
            &mut retries,
        )
        .await;

        assert!(
            sent_working,
            "the accepted prompt's Working went to the wire, so the caller records it in the aggregator"
        );

        assert!(
            pending.is_empty(),
            "the entry is dispatched, not left queued"
        );
        assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());
        assert!(ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "oc-started" && e.disposition == DeliveryDisposition::Started));
    }

    /// The accepted prompt's state lives on the record, not only on the
    /// wire: an `ActiveAgents` snapshot taken before the provider's Busy
    /// (a tool-only turn plus a WS reconnect) must report the active epoch
    /// as working.
    #[tokio::test]
    async fn accepted_tagged_prompt_records_working_state() {
        let base = repeating_status_server("200 OK").await;
        let (ctx, _cmd_tx, mut signals) = delivery_test_ctx(&base);
        ctx.status_tx
            .send_modify(|r: &mut AgentRecord| r.state = AgentState::Idle);
        let mut pending: VecDeque<(String, Option<String>, Option<String>)> = VecDeque::new();
        pending.push_back(("hello".to_string(), None, Some("oc-tagged".to_string())));
        ctx.push_pending_delivery(Some("oc-tagged".to_string()));
        let mut retries = 0u32;

        assert!(
            dispatch_pending_input(
                &Client::new(),
                &ctx,
                "/tmp/wt",
                "sess-1",
                &mut pending,
                &mut retries,
            )
            .await
        );

        let record = ctx.status_tx.borrow().clone();
        assert_eq!(record.state, AgentState::Working(None));
        let epoch = record.turn_epoch.expect("accepted prompt activates a turn");
        let snapshot = crate::wire::agent_record_to_snapshot(&record);
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["state"], "working", "snapshot: {json}");
        assert_eq!(snapshot.turn_epoch, Some(epoch));
        assert_eq!(
            working_started_ids(&mut signals),
            vec![Some("oc-tagged".to_string())]
        );
    }

    /// An untagged prompt starts a turn the same way, so it gets the same
    /// record state and wire `Working`, with no started delivery id.
    #[tokio::test]
    async fn accepted_untagged_prompt_records_and_emits_working() {
        let base = repeating_status_server("200 OK").await;
        let (ctx, _cmd_tx, mut signals) = delivery_test_ctx(&base);
        ctx.status_tx
            .send_modify(|r: &mut AgentRecord| r.state = AgentState::Idle);
        let mut pending: VecDeque<(String, Option<String>, Option<String>)> = VecDeque::new();
        pending.push_back(("hello".to_string(), None, None));
        let mut retries = 0u32;

        assert!(
            dispatch_pending_input(
                &Client::new(),
                &ctx,
                "/tmp/wt",
                "sess-1",
                &mut pending,
                &mut retries,
            )
            .await,
            "an accepted untagged prompt also reports Working to the caller"
        );

        let record = ctx.status_tx.borrow().clone();
        assert_eq!(record.state, AgentState::Working(None));
        assert!(record.turn_epoch.is_some());
        assert_eq!(working_started_ids(&mut signals), vec![None]);
    }

    /// `started_delivery_id` of every `AgentStateChanged(Working)` buffered
    /// on the signal receiver.
    fn working_started_ids(signals: &mut broadcast::Receiver<Signal>) -> Vec<Option<String>> {
        let mut ids = Vec::new();
        while let Ok(signal) = signals.try_recv() {
            if let Signal::AgentStateChanged {
                new_state: AgentState::Working(None),
                started_delivery_id,
                ..
            } = signal
            {
                ids.push(started_delivery_id);
            }
        }
        ids
    }

    #[tokio::test]
    async fn cancel_held_delivery_before_idle_dispatch_preserves_other_inputs() {
        let base = repeating_status_server("200 OK").await;
        let (ctx, _cmd_tx, mut signals) = delivery_test_ctx(&base);
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let mut pending = VecDeque::from([
            ("stale".to_string(), None, Some("stale-id".to_string())),
            ("keep".to_string(), None, Some("keep-id".to_string())),
            ("untagged".to_string(), None, None),
        ]);
        ctx.push_pending_delivery(Some("stale-id".into()));
        ctx.push_pending_delivery(Some("keep-id".into()));
        let mut retries = MAX_DISPATCH_RETRIES - 1;

        cancel_pending_input(
            &ctx,
            &mut pending,
            &mut retries,
            "stale-id",
            uuid::Uuid::new_v4(),
        )
        .await;
        cancel_pending_input(&ctx, &mut pending, &mut retries, "absent-id", incarnation).await;
        assert_eq!(pending.len(), 3);
        assert_eq!(retries, MAX_DISPATCH_RETRIES - 1);
        assert!(signals.try_recv().is_err());

        cancel_pending_input(&ctx, &mut pending, &mut retries, "stale-id", incarnation).await;
        assert_eq!(pending.len(), 2);
        assert_eq!(retries, 0);
        assert_eq!(ctx.status_tx.borrow().pending_delivery_ids, vec!["keep-id"]);
        assert!(ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .any(
                |entry| entry.id == "stale-id" && entry.disposition == DeliveryDisposition::Dropped
            ));
        assert!(
            matches!(signals.try_recv().unwrap(), Signal::InputDeliveryDropped {
            delivery_attempt_ids, spawn_incarnation_id, ..
        } if delivery_attempt_ids == vec!["stale-id"] && spawn_incarnation_id == Some(incarnation))
        );
        cancel_pending_input(&ctx, &mut pending, &mut retries, "stale-id", incarnation).await;
        assert!(signals.try_recv().is_err());

        // The same flush used after a busy session becomes idle dispatches only the survivor.
        assert!(
            dispatch_pending_input(
                &Client::new(),
                &ctx,
                "/tmp/wt",
                "sess-1",
                &mut pending,
                &mut retries
            )
            .await
        );
        cancel_pending_input(&ctx, &mut pending, &mut retries, "keep-id", incarnation).await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending.front().unwrap().0, "untagged");
        assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());
        assert!(ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .any(
                |entry| entry.id == "keep-id" && entry.disposition == DeliveryDisposition::Started
            ));
        while let Ok(signal) = signals.try_recv() {
            match signal {
                Signal::InputSent { text, .. } => assert_eq!(text, "keep"),
                Signal::AgentStateChanged {
                    started_delivery_id: Some(id),
                    ..
                } => assert_eq!(id, "keep-id"),
                Signal::InputDeliveryDropped { .. } => {
                    panic!("cancelled twice or cancelled a Started input")
                }
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn idle_flush_applies_queued_cancels_and_retains_other_commands_in_order() {
        let (mut ctx, commands, mut signals) = delivery_test_ctx("http://127.0.0.1:0");
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let mut pending = VecDeque::from([
            ("stale".to_string(), None, Some("stale-id".to_string())),
            ("keep".to_string(), None, Some("keep-id".to_string())),
        ]);
        ctx.push_pending_delivery(Some("stale-id".into()));
        ctx.push_pending_delivery(Some("keep-id".into()));
        commands
            .send(SupervisorMsg::Input {
                text: "buffered stale".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("buffered-id".into()),
            })
            .unwrap();
        for id in ["stale-id", "buffered-id"] {
            commands
                .send(SupervisorMsg::CancelQueuedInput {
                    delivery_attempt_id: id.into(),
                    spawn_incarnation_id: incarnation,
                })
                .unwrap();
        }
        commands
            .send(SupervisorMsg::Input {
                text: "later".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            })
            .unwrap();
        commands
            .send(SupervisorMsg::Stop {
                reason: Some("stop after input".into()),
            })
            .unwrap();
        let mut buffered = VecDeque::new();
        let mut retries = 2;
        if ctx
            .drain_pending_cancellations(&mut pending, &mut buffered)
            .await
        {
            retries = 0;
        }
        assert_eq!(retries, 0);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending.front().unwrap().0, "keep");
        assert_eq!(ctx.status_tx.borrow().pending_delivery_ids, vec!["keep-id"]);
        assert_eq!(buffered.len(), 2);
        assert!(matches!(ctx.recv_command(&mut buffered).await,
            Some(SupervisorMsg::Input { text, .. }) if text == "later"));
        assert!(matches!(ctx.recv_command(&mut buffered).await,
            Some(SupervisorMsg::Stop { reason: Some(reason) }) if reason == "stop after input"));
        assert!(buffered.is_empty());
        let mut dropped = Vec::new();
        while let Ok(signal) = signals.try_recv() {
            if let Signal::InputDeliveryDropped {
                delivery_attempt_ids,
                ..
            } = signal
            {
                dropped.extend(delivery_attempt_ids);
            }
        }
        assert_eq!(dropped, vec!["stale-id", "buffered-id"]);
    }

    #[tokio::test]
    async fn cancel_non_head_delivery_preserves_head_retry_budget() {
        let (ctx, _cmd_tx, _signals) = delivery_test_ctx("http://127.0.0.1:0");
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let mut pending = VecDeque::from([
            ("head".to_string(), None, Some("head-id".to_string())),
            ("tail".to_string(), None, Some("tail-id".to_string())),
        ]);
        ctx.push_pending_delivery(Some("head-id".into()));
        ctx.push_pending_delivery(Some("tail-id".into()));
        let mut retries = 2;
        cancel_pending_input(&ctx, &mut pending, &mut retries, "tail-id", incarnation).await;
        assert_eq!(retries, 2);
        assert_eq!(pending.len(), 1);
        assert_eq!(ctx.status_tx.borrow().pending_delivery_ids, vec!["head-id"]);
    }

    /// Drop: `prompt_async` failing `MAX_DISPATCH_RETRIES` times in a row
    /// exhausts the budget — the one concrete loss case in this design.
    /// Recorded `Dropped`, not left to retry forever, not silently vanished.
    #[tokio::test]
    async fn dispatch_pending_input_drops_after_retry_budget_exhausted() {
        let base = repeating_status_server("500 Internal Server Error").await;
        let (ctx, _cmd_tx, mut sig) = delivery_test_ctx(&base);
        let client = Client::new();
        let mut pending: VecDeque<(String, Option<String>, Option<String>)> = VecDeque::new();
        pending.push_back(("hello".to_string(), None, Some("oc-dropped".to_string())));
        let mut retries = 0u32;
        ctx.push_pending_delivery(Some("oc-dropped".to_string()));

        for _ in 0..MAX_DISPATCH_RETRIES {
            assert!(
                !dispatch_pending_input(
                    &client,
                    &ctx,
                    "/tmp/wt",
                    "sess-1",
                    &mut pending,
                    &mut retries,
                )
                .await
            );
        }

        assert!(
            pending.is_empty(),
            "the input is discarded, not requeued past the retry budget"
        );
        assert!(ctx.status_tx.borrow().pending_delivery_ids.is_empty());
        assert!(ctx
            .status_tx
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "oc-dropped" && e.disposition == DeliveryDisposition::Dropped));

        // Advisory signal too — the one loss case this design makes visible.
        // `SignalSender::new` publishes directly, so it is already queued.
        let mut saw_dropped = false;
        while let Ok(signal) = sig.try_recv() {
            if let Signal::InputDeliveryDropped {
                delivery_attempt_ids,
                ..
            } = signal
            {
                if delivery_attempt_ids == vec!["oc-dropped".to_string()] {
                    saw_dropped = true;
                    break;
                }
            }
        }
        assert!(saw_dropped, "expected an InputDeliveryDropped signal");
    }

    /// Snapshot: once `AgentRecord` is populated, `agent_record_to_snapshot`
    /// lights the fields up for free — verified directly, not assumed.
    #[tokio::test]
    async fn non_claude_agent_snapshot_carries_delivery_fields() {
        let (ctx, _cmd_tx, _sig) = delivery_test_ctx("http://127.0.0.1:0");
        // One id still pending, one resolved Started, one Dropped — the
        // snapshot must carry all three shapes.
        ctx.push_pending_delivery(Some("oc-snap-pending".to_string()));
        ctx.push_pending_delivery(Some("oc-snap-started".to_string()));
        ctx.resolve_delivery_started(Some("oc-snap-started".to_string()));
        ctx.record_delivery_dropped(Some("oc-snap-dropped".to_string()));

        let snapshot = crate::wire::agent_record_to_snapshot(&ctx.status_tx.borrow());
        assert_eq!(
            snapshot.pending_delivery_ids,
            vec!["oc-snap-pending".to_string()]
        );
        let ids: Vec<_> = snapshot
            .delivery_dispositions
            .iter()
            .map(|e| e.id.clone())
            .collect();
        assert!(ids.contains(&"oc-snap-started".to_string()));
        assert!(ids.contains(&"oc-snap-dropped".to_string()));

        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["pendingDeliveryIds"][0], "oc-snap-pending");
        assert!(json["deliveryDispositions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == "oc-snap-started" && e["disposition"] == "started"));
        assert!(json["deliveryDispositions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == "oc-snap-dropped" && e["disposition"] == "dropped"));
    }

    // ------------------------------------------------------------------
    // SSE listener readiness (startup gate).
    // ------------------------------------------------------------------

    #[test]
    fn only_server_connected_leaves_the_listener_unproven() {
        let parse = |frame: &str| super::opencode_sse::parse_frame(frame).expect("frame");
        assert!(!proves_sse_listener(&parse(
            r#"data: {"payload":{"type":"server.connected","properties":{}}}"#
        )));
        assert!(proves_sse_listener(&parse(
            r#"data: {"payload":{"type":"server.heartbeat","properties":{}}}"#
        )));
        assert!(proves_sse_listener(&parse(
            r#"data: {"payload":{"type":"session.updated","properties":{"sessionID":"s1","info":{"id":"s1"}}}}"#
        )));
        assert!(proves_sse_listener(&parse(
            r#"data: {"payload":{"type":"sync","syncEvent":{"type":"session.updated.1","seq":2}}}"#
        )));
    }

    /// Bound on every wait for the stub or the protocol. It only turns a
    /// hang into a failure: each wait is released by an event, and no
    /// deadline a test does not exercise expires before it.
    const STUB_HANG_GUARD: Duration = Duration::from_secs(60);

    const STUB_SESSION: &str = "ses_stub";
    const STUB_TITLE: &str = "New session - 2026-10-15T00:00:00.000Z";

    /// In-process opencode stand-in that separates `server.connected` from
    /// bus-listener installation, like opencode 1.19's `/global/event`.
    /// `/global/event` sends `server.connected` at once. Until the test calls
    /// `install_listener`, bus events (the title-probe echo, the prompt's
    /// Busy/Idle) are published to nobody and lost.
    #[derive(Clone, Default)]
    struct OpencodeStub {
        inner: Arc<StubInner>,
    }

    #[derive(Default)]
    struct StubInner {
        listener_installed: AtomicBool,
        sse: Mutex<Option<mpsc::UnboundedSender<String>>>,
        probe_titles: Mutex<Vec<String>>,
        prompts: std::sync::atomic::AtomicUsize,
        summaries: std::sync::atomic::AtomicUsize,
        hang_summary: AtomicBool,
        /// `summarize` holds its response while set; clearing it and
        /// notifying `changed` lets the response go out.
        hold_summary: AtomicBool,
        fail_summary: AtomicBool,
        fail_events: AtomicBool,
        /// `prompt_async` counts the request and answers 500.
        fail_prompts: AtomicBool,
        history: Mutex<Vec<serde_json::Value>>,
        /// `GET .../message` answers 503 while set.
        fail_history: AtomicBool,
        /// `GET .../message` holds its response while set, like `hold_summary`.
        hold_history: AtomicBool,
        /// What `GET .../message` serves for a session other than the primary.
        child_histories: Mutex<HashMap<String, Vec<serde_json::Value>>>,
        /// The session and query string of every `GET .../message`.
        message_requests: Mutex<Vec<(String, String)>>,
        /// `/global/event` connections opened so far.
        connections: std::sync::atomic::AtomicUsize,
        /// Every `summarize` request body, in order.
        summary_bodies: Mutex<Vec<serde_json::Value>>,
        permission_replies: Mutex<Vec<String>>,
        history_reads: std::sync::atomic::AtomicUsize,
        barriers: std::sync::atomic::AtomicUsize,
        changed: tokio::sync::Notify,
    }

    impl OpencodeStub {
        async fn start() -> (Self, String) {
            use axum::routing::{get, patch, post};
            let stub = Self::default();
            let app = axum::Router::new()
                .route("/mcp", get(|| async { axum::Json(serde_json::json!({})) }))
                .route(
                    "/session",
                    post(|| async {
                        axum::Json(serde_json::json!({"id": STUB_SESSION, "title": STUB_TITLE}))
                    }),
                )
                .route("/global/event", get(Self::global_event))
                .route(
                    "/session/{id}",
                    patch(Self::patch_session).get(|| async {
                        axum::Json(serde_json::json!({"id": STUB_SESSION, "title": STUB_TITLE}))
                    }),
                )
                .route("/session/{id}/prompt_async", post(Self::prompt_async))
                .route("/session/{id}/summarize", post(Self::summarize))
                .route("/session/{id}/message", get(Self::messages))
                .route("/session/{id}/abort", post(Self::abort))
                .route("/permission/{id}/reply", post(Self::permission_reply))
                .fallback(|| async { axum::Json(serde_json::json!({})) })
                .with_state(stub.clone());
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            (stub, base)
        }

        async fn global_event(
            axum::extract::State(stub): axum::extract::State<Self>,
        ) -> axum::response::Response {
            if stub.inner.fail_events.load(Ordering::SeqCst) {
                return axum::response::Response::builder()
                    .status(axum::http::StatusCode::SERVICE_UNAVAILABLE)
                    .body(axum::body::Body::empty())
                    .unwrap();
            }
            let (tx, rx) = mpsc::unbounded_channel::<String>();
            let _ = tx.send(frame(
                r#"{"payload":{"type":"server.connected","properties":{}}}"#,
            ));
            *stub.inner.sse.lock().unwrap() = Some(tx);
            stub.inner.connections.fetch_add(1, Ordering::SeqCst);
            stub.inner.changed.notify_waiters();
            let body = futures_util::stream::unfold(rx, |mut rx| async move {
                rx.recv()
                    .await
                    .map(|f| (Ok::<_, std::convert::Infallible>(f), rx))
            });
            axum::response::Response::builder()
                .header("content-type", "text/event-stream")
                .body(axum::body::Body::from_stream(body))
                .unwrap()
        }

        async fn patch_session(
            axum::extract::State(stub): axum::extract::State<Self>,
            axum::Json(body): axum::Json<serde_json::Value>,
        ) -> axum::Json<serde_json::Value> {
            if let Some(title) = body.get("title").and_then(|t| t.as_str()) {
                stub.inner
                    .probe_titles
                    .lock()
                    .unwrap()
                    .push(title.to_string());
            }
            stub.publish(&format!(
                r#"{{"payload":{{"type":"session.updated","properties":{{"sessionID":"{STUB_SESSION}","info":{{"id":"{STUB_SESSION}"}}}}}}}}"#
            ));
            stub.inner.changed.notify_waiters();
            axum::Json(serde_json::json!({}))
        }

        async fn prompt_async(
            axum::extract::State(stub): axum::extract::State<Self>,
        ) -> axum::http::StatusCode {
            stub.inner.prompts.fetch_add(1, Ordering::SeqCst);
            if stub.inner.fail_prompts.load(Ordering::SeqCst) {
                stub.inner.changed.notify_waiters();
                return axum::http::StatusCode::INTERNAL_SERVER_ERROR;
            }
            for status in ["busy", "idle"] {
                stub.publish(&format!(
                    r#"{{"payload":{{"type":"session.status","properties":{{"sessionID":"{STUB_SESSION}","status":{{"type":"{status}"}}}}}}}}"#
                ));
            }
            stub.inner.changed.notify_waiters();
            axum::http::StatusCode::NO_CONTENT
        }

        async fn summarize(
            axum::extract::State(stub): axum::extract::State<Self>,
            axum::Json(body): axum::Json<serde_json::Value>,
        ) -> axum::http::StatusCode {
            stub.inner.summary_bodies.lock().unwrap().push(body);
            stub.inner.summaries.fetch_add(1, Ordering::SeqCst);
            stub.inner.changed.notify_waiters();
            if stub.inner.hang_summary.load(Ordering::SeqCst) {
                std::future::pending::<()>().await;
            }
            loop {
                let changed = stub.inner.changed.notified();
                if !stub.inner.hold_summary.load(Ordering::SeqCst) {
                    break;
                }
                changed.await;
            }
            if stub.inner.fail_summary.load(Ordering::SeqCst) {
                axum::http::StatusCode::SERVICE_UNAVAILABLE
            } else {
                axum::http::StatusCode::NO_CONTENT
            }
        }
        async fn messages(
            axum::extract::State(stub): axum::extract::State<Self>,
            axum::extract::Path(session): axum::extract::Path<String>,
            axum::extract::RawQuery(query): axum::extract::RawQuery,
        ) -> Result<axum::Json<Vec<serde_json::Value>>, axum::http::StatusCode> {
            stub.inner
                .message_requests
                .lock()
                .unwrap()
                .push((session.clone(), query.unwrap_or_default()));
            stub.inner.history_reads.fetch_add(1, Ordering::SeqCst);
            stub.inner.changed.notify_waiters();
            loop {
                let changed = stub.inner.changed.notified();
                if !stub.inner.hold_history.load(Ordering::SeqCst) {
                    break;
                }
                changed.await;
            }
            let history = if session == STUB_SESSION {
                stub.inner.history.lock().unwrap().clone()
            } else {
                let children = stub.inner.child_histories.lock().unwrap();
                children.get(&session).cloned().unwrap_or_default()
            };
            if stub.inner.fail_history.load(Ordering::SeqCst) {
                return Err(axum::http::StatusCode::SERVICE_UNAVAILABLE);
            }
            Ok(axum::Json(history))
        }
        async fn abort(
            axum::extract::State(stub): axum::extract::State<Self>,
        ) -> axum::http::StatusCode {
            stub.status("idle");
            axum::http::StatusCode::NO_CONTENT
        }
        async fn permission_reply(
            axum::extract::State(stub): axum::extract::State<Self>,
            axum::extract::Path(id): axum::extract::Path<String>,
        ) -> axum::http::StatusCode {
            stub.inner.permission_replies.lock().unwrap().push(id);
            stub.inner.changed.notify_waiters();
            axum::http::StatusCode::NO_CONTENT
        }
        fn status(&self, status: &str) {
            self.publish(&serde_json::json!({"payload":{"type":"session.status","properties":{"sessionID":STUB_SESSION,"status":{"type":status}}}}).to_string());
        }
        fn summary(&self, session: &str, id: &str, failed: bool) {
            self.publish(&serde_json::json!({"payload":{"type":"message.updated","properties":{"sessionID":session,"info":summary_info(session,id,failed)}}}).to_string());
        }
        /// Wait for a stub request that satisfies `done`. Every handler
        /// notifies `changed` after it records its request.
        async fn wait_until(&self, what: &str, done: impl Fn(&Self) -> bool) {
            tokio::time::timeout(STUB_HANG_GUARD, async {
                loop {
                    let changed = self.inner.changed.notified();
                    if done(self) {
                        return;
                    }
                    changed.await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("stub never saw {what}"));
        }

        async fn wait_for_summaries(&self, count: usize) {
            self.wait_until(&format!("{count} summarize requests"), |stub| {
                stub.inner.summaries.load(Ordering::SeqCst) >= count
            })
            .await;
        }

        async fn wait_for_prompts(&self, count: usize) {
            self.wait_until(&format!("{count} prompts"), |stub| stub.prompts() >= count)
                .await;
        }

        /// Return once the protocol has handled every bus event published
        /// before this call. The protocol reads `/global/event` in order and
        /// finishes one loop iteration, including its flight-start and input
        /// dispatch checks, before it takes the next event. A `doom_loop`
        /// `permission.asked` changes no protocol state, and the reply POST
        /// it causes is spawned while that event is handled. When the stub
        /// records the reply, every earlier event and iteration is done, and
        /// any prompt one of them dispatched has reached the stub.
        async fn sse_barrier(&self) {
            let id = format!(
                "barrier-{}",
                self.inner.barriers.fetch_add(1, Ordering::SeqCst)
            );
            self.publish(&serde_json::json!({"payload":{"type":"permission.asked","properties":{"sessionID":STUB_SESSION,"requestID":id,"permission":"doom_loop"}}}).to_string());
            self.wait_until(&format!("the {id} permission reply"), |stub| {
                stub.inner.permission_replies.lock().unwrap().contains(&id)
            })
            .await;
        }

        /// A bus event: delivered only once the listener is installed.
        fn publish(&self, payload: &str) {
            if !self.inner.listener_installed.load(Ordering::SeqCst) {
                return;
            }
            if let Some(tx) = self.inner.sse.lock().unwrap().as_ref() {
                let _ = tx.send(frame(payload));
            }
        }

        fn install_listener(&self) {
            self.inner.listener_installed.store(true, Ordering::SeqCst);
        }

        fn probe_titles(&self) -> Vec<String> {
            self.inner.probe_titles.lock().unwrap().clone()
        }

        fn prompts(&self) -> usize {
            self.inner.prompts.load(Ordering::SeqCst)
        }

        async fn wait_for_probes(&self, count: usize) {
            self.wait_until(&format!("{count} listener probes"), |stub| {
                stub.probe_titles().len() >= count
            })
            .await;
        }
    }

    fn frame(payload: &str) -> String {
        format!("data: {payload}\n\n")
    }

    /// A ctx whose `run` gets past session creation against the stub: the
    /// policy file `load_command_policy` reads lives in a temp scratch dir.
    fn stub_run_ctx(
        base: &str,
    ) -> (
        HttpProtocolCtx,
        mpsc::UnboundedSender<SupervisorMsg>,
        broadcast::Receiver<Signal>,
        tempfile::TempDir,
    ) {
        let scratch = tempfile::tempdir().unwrap();
        std::fs::write(scratch.path().join("opencode-command-policy.json"), "[]").unwrap();
        let (mut ctx, cmd_tx, signals) = delivery_test_ctx(base);
        ctx.scratch_dir = scratch.path().to_path_buf();
        (ctx, cmd_tx, signals, scratch)
    }

    /// Next `AgentStateChanged` as `(state, started_delivery_id)`.
    async fn next_state(signals: &mut broadcast::Receiver<Signal>) -> (AgentState, Option<String>) {
        tokio::time::timeout(STUB_HANG_GUARD, async {
            loop {
                if let Signal::AgentStateChanged {
                    new_state,
                    started_delivery_id,
                    ..
                } = signals.recv().await.expect("signal channel open")
                {
                    return (new_state, started_delivery_id);
                }
            }
        })
        .await
        .expect("an AgentStateChanged before the hang guard")
    }

    /// `server.connected` arrives before opencode installs its bus listener.
    /// An input queued at startup must wait for the probe echo, and the
    /// turn it starts must still deliver its closing Idle.
    #[tokio::test]
    async fn startup_idle_and_dispatch_wait_for_the_sse_listener() {
        let (stub, base) = OpencodeStub::start().await;
        let (ctx, cmd_tx, mut signals, _scratch) = stub_run_ctx(&base);
        let status_rx = ctx.status_tx.subscribe();
        let run = tokio::spawn(async move { OpenCodeHttpProtocol.run(ctx).await });
        cmd_tx
            .send(SupervisorMsg::Input {
                text: "first".into(),
                triggering_event_id: None,
                delivery_attempt_id: Some("oc-first".into()),
            })
            .unwrap();

        // Three probes span more than one retry interval with the listener
        // missing; each echo was lost.
        stub.wait_for_probes(3).await;
        let mut early = Vec::new();
        while let Ok(signal) = signals.try_recv() {
            if let Signal::AgentStateChanged { new_state, .. } = signal {
                early.push(new_state);
            }
        }
        assert!(
            !early.contains(&AgentState::Idle),
            "Idle announced before the listener was proven: {early:?}"
        );
        assert_eq!(
            stub.prompts(),
            0,
            "input dispatched before the listener was proven"
        );
        assert!(stub.probe_titles().iter().all(|t| t == STUB_TITLE));

        stub.install_listener();

        // The queued input starts the first turn right away, so the seed
        // Idle stays off the wire.
        assert_eq!(
            next_state(&mut signals).await,
            (AgentState::Working(None), Some("oc-first".to_string()))
        );
        assert_eq!(
            next_state(&mut signals).await,
            (AgentState::Idle, None),
            "the prompt's closing Idle reached the protocol"
        );
        assert_eq!(stub.prompts(), 1);
        let record = status_rx.borrow().clone();
        assert_eq!(record.state, AgentState::Idle);
        assert_eq!(record.turn_epoch, None);

        cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(STUB_HANG_GUARD, run)
            .await
            .expect("run returns after Stop")
            .unwrap();
    }

    /// A Stop that lands before the listener is proven has no turn to wait
    /// for: it skips the graceful idle wait. That wait is set past the hang
    /// guard, so a run that waited would never return in time.
    #[tokio::test]
    async fn stop_before_listener_ready_skips_the_idle_wait() {
        let (stub, base) = OpencodeStub::start().await;
        let (ctx, cmd_tx, _signals, _scratch) = stub_run_ctx(&base);
        let timings = ProtocolTimings {
            graceful_idle_wait: STUB_HANG_GUARD * 60,
            ..ProtocolTimings::default()
        };
        let run =
            tokio::spawn(async move { OpenCodeHttpProtocol.run_with_timings(ctx, timings).await });
        stub.wait_for_probes(1).await;

        cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(STUB_HANG_GUARD, run)
            .await
            .expect("Stop before readiness skips the idle wait")
            .unwrap();
    }
    fn summary_info(session: &str, id: &str, failed: bool) -> serde_json::Value {
        serde_json::json!({"id":id,"sessionID":session,"role":"assistant","mode":"compaction","summary":true,"finish":if failed {"error"} else {"stop"},"error":if failed {serde_json::json!({"name":"ContextOverflowError"})} else {serde_json::Value::Null},"tokens":{"input":100,"output":0,"total":100}})
    }

    /// A protocol run against the stub with its listener installed, past the
    /// initial Idle.
    struct ReadyStub {
        stub: OpencodeStub,
        commands: mpsc::UnboundedSender<SupervisorMsg>,
        signals: broadcast::Receiver<Signal>,
        status: watch::Receiver<AgentRecord>,
        run: tokio::task::JoinHandle<()>,
        failed: Arc<AtomicBool>,
        failure: Arc<Mutex<Option<crate::types::AgentError>>>,
        incarnation: uuid::Uuid,
        _scratch: tempfile::TempDir,
    }

    async fn ready_compaction_stub(timings: ProtocolTimings) -> ReadyStub {
        let (stub, base) = OpencodeStub::start().await;
        let mut ready = spawn_stub_run(stub, &base, "test/model", None, timings);
        assert_eq!(next_state(&mut ready.signals).await.0, AgentState::Idle);
        ready
    }

    /// A protocol run against `stub` with its listener installed, resuming
    /// `resume` when set. Returns at once: nothing has been awaited yet.
    fn spawn_stub_run(
        stub: OpencodeStub,
        base: &str,
        spawn_model: &str,
        resume: Option<&str>,
        timings: ProtocolTimings,
    ) -> ReadyStub {
        stub.install_listener();
        let (mut ctx, commands, signals, scratch) = stub_run_ctx(base);
        ctx.spawn_model = spawn_model.into();
        ctx.resume_session_id = resume.map(String::from);
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let failed = ctx.protocol_failed.clone();
        let failure = ctx.protocol_failure.clone();
        let status = ctx.status_tx.subscribe();
        let run =
            tokio::spawn(async move { OpenCodeHttpProtocol.run_with_timings(ctx, timings).await });
        ReadyStub {
            stub,
            commands,
            signals,
            status,
            run,
            failed,
            failure,
            incarnation,
            _scratch: scratch,
        }
    }

    /// History of a runtime that died mid-compaction: a finished turn, the
    /// compaction request recorded with `model`, and its unfinished summary.
    fn dangling_compaction_history(model: serde_json::Value) -> Vec<serde_json::Value> {
        vec![
            serde_json::json!({"info":{"id":"u-1","sessionID":STUB_SESSION,"role":"user"},"parts":[{"id":"u-1-text","type":"text","text":"hi"}]}),
            serde_json::json!({"info":{"id":"a-1","sessionID":STUB_SESSION,"role":"assistant","finish":"stop","time":{"completed":1}},"parts":[{"id":"a-1-text","type":"text","text":"hello"}]}),
            serde_json::json!({"info":{"id":"c-1","sessionID":STUB_SESSION,"role":"user","model":model},"parts":[{"id":"c-1-part","type":"compaction","auto":true}]}),
            serde_json::json!({"info":{"id":"s-1","sessionID":STUB_SESSION,"role":"assistant","mode":"compaction","summary":true,"finish":null},"parts":[{"id":"s-1-text","type":"text","text":"conversation so f"}]}),
        ]
    }

    /// Resume `STUB_SESSION` over `history` with `spawn_model`, after
    /// `configure` set up the stub, and queue one input. A run that fails
    /// closed exits without admitting it.
    async fn resume_with_input(
        history: Vec<serde_json::Value>,
        spawn_model: &str,
        configure: impl FnOnce(&OpencodeStub),
        timings: ProtocolTimings,
    ) -> ReadyStub {
        let (stub, base) = OpencodeStub::start().await;
        *stub.inner.history.lock().unwrap() = history;
        configure(&stub);
        let ready = spawn_stub_run(stub, &base, spawn_model, Some(STUB_SESSION), timings);
        queued_input(&ready.commands);
        ready
    }

    /// The run ended on its own with a protocol failure and sent no prompt.
    async fn assert_failed_closed(ready: ReadyStub, message: &str) {
        let stub = ready.stub.clone();
        join_run(ready.run).await;
        assert!(ready.failed.load(Ordering::Acquire));
        let failure = ready
            .failure
            .lock()
            .unwrap()
            .clone()
            .expect("a recorded failure");
        assert!(
            failure
                .message
                .as_deref()
                .is_some_and(|m| m.contains(message)),
            "{failure:?}"
        );
        assert_eq!(stub.prompts(), 0);
    }

    fn queued_input(commands: &mpsc::UnboundedSender<SupervisorMsg>) {
        queue_input(commands, "after-summary");
    }

    fn queue_input(commands: &mpsc::UnboundedSender<SupervisorMsg>, delivery_id: &str) {
        commands
            .send(SupervisorMsg::Input {
                text: format!("input {delivery_id}"),
                triggering_event_id: None,
                delivery_attempt_id: Some(delivery_id.into()),
            })
            .unwrap();
    }

    /// Wait until the protocol has admitted `delivery_id`. Admission is
    /// recorded inside the loop iteration that handles the `Input`, so an
    /// event published after this returns is handled in a later iteration.
    async fn wait_admitted(status: &mut watch::Receiver<AgentRecord>, delivery_id: &str) {
        tokio::time::timeout(
            STUB_HANG_GUARD,
            status.wait_for(|record| {
                record
                    .pending_delivery_ids
                    .iter()
                    .any(|id| id == delivery_id)
            }),
        )
        .await
        .expect("the protocol admitted the input")
        .unwrap();
    }

    async fn compact(
        commands: &mpsc::UnboundedSender<SupervisorMsg>,
    ) -> Result<CompactResult, String> {
        let (reply, result) = oneshot::channel();
        commands.send(SupervisorMsg::Compact { reply }).unwrap();
        tokio::time::timeout(STUB_HANG_GUARD, result)
            .await
            .expect("Compact replied before the hang guard")
            .expect("Compact reply sender kept")
    }

    async fn join_run(run: tokio::task::JoinHandle<()>) {
        tokio::time::timeout(STUB_HANG_GUARD, run)
            .await
            .expect("run returned before the hang guard")
            .unwrap();
    }

    async fn stop_stub(ready: ReadyStub) {
        ready
            .commands
            .send(SupervisorMsg::Stop { reason: None })
            .unwrap();
        join_run(ready.run).await;
    }

    #[tokio::test]
    async fn new_input_recovers_a_provider_error_followed_by_idle() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        ready.stub.publish(&serde_json::json!({"payload":{"type":"session.error","properties":{"sessionID":STUB_SESSION,"error":{"name":"ProviderAuthError","data":{"message":"bad key"}}}}}).to_string());
        ready.stub.status("idle");
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Errored(_)
        ));
        queued_input(&ready.commands);
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Working(_)
        ));
        assert_eq!(next_state(&mut ready.signals).await.0, AgentState::Idle);
        assert_eq!(ready.stub.prompts(), 1);
        stop_stub(ready).await;
    }

    /// A busy provider holding `delivery_id`, whose `prompt_async` fails, at
    /// the turn end that tries to dispatch it the first time.
    async fn held_input_failing_dispatch(delivery_id: &str) -> ReadyStub {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        ready.stub.inner.fail_prompts.store(true, Ordering::SeqCst);
        ready.stub.status("busy");
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Working(_)
        ));
        queue_input(&ready.commands, delivery_id);
        wait_admitted(&mut ready.status, delivery_id).await;
        ready.stub.status("idle");
        ready.stub.wait_for_prompts(1).await;
        ready
    }

    fn heartbeat(stub: &OpencodeStub) {
        stub.publish(
            &serde_json::json!({"payload":{"type":"server.heartbeat","properties":{}}}).to_string(),
        );
    }

    /// The turn-end Idle waits for the held input; cancelling that input
    /// publishes it with no further provider event.
    #[tokio::test]
    async fn cancelling_the_held_input_publishes_the_withheld_idle() {
        let mut ready = held_input_failing_dispatch("held").await;
        assert!(
            ready.signals.try_recv().is_err(),
            "nothing goes out while the input is held"
        );
        ready
            .commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "held".into(),
                spawn_incarnation_id: ready.incarnation,
            })
            .unwrap();
        assert_eq!(next_state(&mut ready.signals).await.0, AgentState::Idle);
        assert_eq!(ready.stub.prompts(), 1);
        stop_stub(ready).await;
    }

    /// A cancellation of the held input and the send that replaces it arrive
    /// together. The send waits in the retained commands while the
    /// cancellation runs; the withheld Idle waits for it too, and its turn
    /// follows the busy turn directly.
    #[tokio::test]
    async fn cancel_and_replace_keeps_the_idle_withheld_for_the_replacement() {
        let mut ready = held_input_failing_dispatch("held").await;
        ready.stub.inner.fail_prompts.store(false, Ordering::SeqCst);
        ready
            .commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "held".into(),
                spawn_incarnation_id: ready.incarnation,
            })
            .unwrap();
        queue_input(&ready.commands, "replacement");
        assert_eq!(
            next_state(&mut ready.signals).await,
            (AgentState::Working(None), Some("replacement".to_string()))
        );
        stop_stub(ready).await;
    }

    #[test]
    fn a_buffered_send_is_held_even_under_the_auth_hold() {
        let held = || {
            VecDeque::from([(
                "text".to_string(),
                None::<String>,
                Some("queued".to_string()),
            )])
        };
        let send = || {
            VecDeque::from([SupervisorMsg::Input {
                text: "text".into(),
                triggering_event_id: None,
                delivery_attempt_id: None,
            }])
        };
        let open = AuthHold { held: false };
        let closed = AuthHold { held: true };
        assert!(!holds_next_turn(&VecDeque::new(), &VecDeque::new(), &open));
        assert!(holds_next_turn(&held(), &VecDeque::new(), &open));
        assert!(!holds_next_turn(&held(), &VecDeque::new(), &closed));
        assert!(holds_next_turn(&VecDeque::new(), &send(), &closed));
        let stop = VecDeque::from([SupervisorMsg::Stop { reason: None }]);
        assert!(!holds_next_turn(&VecDeque::new(), &stop, &open));
    }

    /// The final failed dispatch drops the held input, and the same loop
    /// iteration publishes the withheld Idle behind the drop.
    #[tokio::test]
    async fn exhausted_dispatch_retries_publish_the_withheld_idle() {
        let mut ready = held_input_failing_dispatch("doomed").await;
        for attempt in 2..=MAX_DISPATCH_RETRIES as usize {
            heartbeat(&ready.stub);
            ready.stub.wait_for_prompts(attempt).await;
        }
        let mut dropped = false;
        let state = tokio::time::timeout(STUB_HANG_GUARD, async {
            loop {
                match ready.signals.recv().await.expect("signal channel open") {
                    Signal::InputDeliveryDropped {
                        delivery_attempt_ids,
                        ..
                    } => {
                        assert_eq!(delivery_attempt_ids, vec!["doomed".to_string()]);
                        dropped = true;
                    }
                    Signal::AgentStateChanged { new_state, .. } => return new_state,
                    _ => {}
                }
            }
        })
        .await
        .expect("a state before the hang guard");
        assert_eq!(state, AgentState::Idle);
        assert!(dropped, "the Idle follows the drop");
        assert_eq!(ready.stub.prompts(), MAX_DISPATCH_RETRIES as usize);
        stop_stub(ready).await;
    }

    /// The startup barrier opening after a provider error latched leaves the
    /// error on the wire.
    #[tokio::test]
    async fn startup_barrier_opening_over_a_latched_error_publishes_no_idle() {
        use crate::adapter::mcp_readiness::{StartupBarrier, ToolsServed};
        let (stub, base) = OpencodeStub::start().await;
        let (mut ctx, commands, mut signals, _scratch) = stub_run_ctx(&base);
        let (tx, rx) = tokio::sync::watch::channel(ToolsServed::default());
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, protocol_now()));
        let run = tokio::spawn(async move { OpenCodeHttpProtocol.run(ctx).await });
        stub.wait_for_probes(1).await;
        stub.install_listener();
        stub.wait_for_probes(2).await;
        stub.sse_barrier().await;
        stub.publish(&serde_json::json!({"payload":{"type":"session.error","properties":{"sessionID":STUB_SESSION,"error":{"name":"UnknownError","data":{"message":"provider exploded"}}}}}).to_string());
        stub.status("idle");
        stub.sse_barrier().await;
        assert!(matches!(
            next_state(&mut signals).await.0,
            AgentState::Errored(_)
        ));
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        stub.sse_barrier().await;
        heartbeat(&stub);
        stub.sse_barrier().await;
        while let Ok(signal) = signals.try_recv() {
            assert!(
                !matches!(
                    signal,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                ),
                "an Idle replaced the latched error"
            );
        }
        commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
        join_run(run).await;
    }

    #[test]
    fn withhold_idle_removes_only_idle_state_signals() {
        let state = |new_state: AgentState| {
            Action::Signal(Signal::AgentStateChanged {
                agent_id: crate::types::AgentId::new("a"),
                execution_generation: None,
                spawn_incarnation_id: None,
                turn_epoch: None,
                started_delivery_id: None,
                new_state,
                rss_bytes: None,
                cpu_percent: None,
                resource_refresh: None,
            })
        };
        let mut actions = vec![
            state(AgentState::Working(None)),
            Action::PermissionReply {
                request_id: "p".into(),
            },
        ];
        assert!(!withhold_idle(&mut actions));
        assert_eq!(actions.len(), 2);
        actions.push(state(AgentState::Idle));
        assert!(withhold_idle(&mut actions));
        assert_eq!(actions.len(), 2);
        assert!(!actions.iter().any(|action| matches!(
            action,
            Action::Signal(Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            })
        )));
    }

    /// Input sent while a turn runs waits in the adapter FIFO. Interrupting
    /// that turn does not discard it: the abort's Idle dispatches it as the
    /// next turn, under its own delivery id.
    #[tokio::test]
    async fn input_queued_before_an_interrupt_runs_as_the_next_turn() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        ready.stub.status("busy");
        ready.stub.sse_barrier().await;
        queue_input(&ready.commands, "behind-abort");
        wait_admitted(&mut ready.status, "behind-abort").await;
        ready.stub.sse_barrier().await;
        assert_eq!(ready.stub.prompts(), 0, "a busy provider holds the input");

        let (reply, result) = oneshot::channel();
        ready
            .commands
            .send(SupervisorMsg::Interrupt {
                expected_spawn_incarnation_id: None,
                expected_turn_epoch: None,
                reply,
            })
            .unwrap();
        assert_eq!(
            tokio::time::timeout(STUB_HANG_GUARD, result)
                .await
                .expect("Interrupt replied before the hang guard")
                .expect("Interrupt reply sender kept"),
            Ok(crate::engine::agent_supervisor::InterruptResult::Applied)
        );
        ready.stub.wait_for_prompts(1).await;
        let started = loop {
            match next_state(&mut ready.signals).await {
                (AgentState::Working(_), Some(id)) => break id,
                (AgentState::Idle, _) => panic!("an Idle went out ahead of the held input's turn"),
                _ => {}
            }
        };
        assert_eq!(started, "behind-abort");
        assert_eq!(ready.stub.prompts(), 1);
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn queued_compaction_holds_input_until_a_new_primary_summary_completes() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        let stub = ready.stub.clone();
        stub.inner
            .history
            .lock()
            .unwrap()
            .push(serde_json::json!({"info":summary_info(STUB_SESSION,"old-summary",false)}));
        stub.summary(STUB_SESSION, "old-live-summary", false);
        stub.status("busy");
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Working(_)
        ));
        assert!(matches!(
            compact(&ready.commands).await.unwrap(),
            CompactResult::Queued
        ));
        queued_input(&ready.commands);
        stub.status("idle");
        stub.wait_for_summaries(1).await;
        // An accepted HTTP request does not prove that the summary finished.
        stub.status("idle");
        stub.publish(
            &serde_json::json!({"payload":{"type":"server.heartbeat","properties":{}}}).to_string(),
        );
        stub.publish(&serde_json::json!({"payload":{"type":"session.compacted","properties":{"sessionID":STUB_SESSION}}}).to_string());
        stub.summary(STUB_SESSION, "old-summary", false);
        stub.summary(STUB_SESSION, "old-live-summary", false);
        stub.summary("child-session", "child-summary", false);
        stub.sse_barrier().await;
        // The first history read is the flight's baseline. The flight sends
        // the next one only from a poll that set that baseline and still
        // found no terminal summary outside it, after the barrier put every
        // ID above into the flight.
        stub.wait_until("a history poll after the baseline", |stub| {
            stub.inner.history_reads.load(Ordering::SeqCst) >= 2
        })
        .await;
        assert_eq!(stub.prompts(), 0);
        assert!(matches!(
            compact(&ready.commands).await.unwrap(),
            CompactResult::Queued
        ));
        stub.summary(STUB_SESSION, "new-summary", false);
        stub.summary(STUB_SESSION, "new-summary", false);
        stub.wait_for_prompts(1).await;
        // A flight armed by the duplicate summary or the Queued Compact never
        // completes here and would hold the next input. The barrier puts any
        // such flight in place before that input is queued.
        stub.sse_barrier().await;
        queue_input(&ready.commands, "second-input");
        stub.wait_for_prompts(2).await;
        assert_eq!(stub.inner.summaries.load(Ordering::SeqCst), 1);
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn history_reconciles_a_missed_summary_completion() {
        let ready = ready_compaction_stub(ProtocolTimings::default()).await;
        assert!(matches!(
            compact(&ready.commands).await.unwrap(),
            CompactResult::Applied
        ));
        queued_input(&ready.commands);
        ready
            .stub
            .inner
            .history
            .lock()
            .unwrap()
            .push(serde_json::json!({"info":summary_info(STUB_SESSION,"missed-summary",false)}));
        ready.stub.wait_for_prompts(1).await;
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn failed_summary_without_session_error_resolves_the_barrier() {
        let ready = ready_compaction_stub(ProtocolTimings::default()).await;
        compact(&ready.commands).await.unwrap();
        queued_input(&ready.commands);
        ready.stub.summary(STUB_SESSION, "failed-summary", true);
        ready.stub.wait_for_prompts(1).await;
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn summarize_http_failure_returns_an_error_and_allows_input() {
        let ready = ready_compaction_stub(ProtocolTimings::default()).await;
        ready.stub.inner.fail_summary.store(true, Ordering::SeqCst);
        assert!(compact(&ready.commands).await.unwrap_err().contains("503"));
        queued_input(&ready.commands);
        ready.stub.wait_for_prompts(1).await;
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn exhausted_sse_reconnects_fail_the_protocol_with_a_live_provider() {
        let ready = ready_compaction_stub(ProtocolTimings::default()).await;
        ready.stub.inner.fail_events.store(true, Ordering::SeqCst);
        ready.stub.inner.sse.lock().unwrap().take();
        join_run(ready.run).await;
        assert!(ready.failed.load(Ordering::Acquire));
    }

    /// Raw HTTP/1.1 stand-in for one compaction request. It answers the
    /// baseline `GET .../message` with `[]` and closes the connection once
    /// `POST .../summarize` arrives: the request was sent, its outcome is
    /// unknown. The receiver fires on that summarize; the returned log holds
    /// every other request line.
    async fn summarize_drop_server() -> (String, oneshot::Receiver<()>, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = oneshot::channel();
        let summarized = Arc::new(Mutex::new(Some(tx)));
        let unexpected = Arc::new(Mutex::new(Vec::new()));
        let log = unexpected.clone();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let summarized = summarized.clone();
                let unexpected = unexpected.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    loop {
                        let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                            let mut chunk = [0u8; 4096];
                            match sock.read(&mut chunk).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                            }
                            continue;
                        };
                        let head = String::from_utf8_lossy(&buf[..end]).to_string();
                        buf.drain(..end + 4);
                        let line = head.lines().next().unwrap_or("").to_string();
                        if line.starts_with("POST ") && line.contains("/summarize") {
                            if let Some(tx) = summarized.lock().unwrap().take() {
                                let _ = tx.send(());
                            }
                            return;
                        }
                        if !(line.starts_with("GET ") && line.contains("/message")) {
                            unexpected.lock().unwrap().push(line);
                        }
                        if sock
                            .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n[]")
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                });
            }
        });
        (base, rx, log)
    }

    #[tokio::test]
    async fn summarize_transport_failure_keeps_the_outcome_unknown() {
        let (base, summarized, unexpected) = summarize_drop_server().await;
        let client = Client::new();
        let model = split_model("test/model").unwrap();
        let (reply, result) = oneshot::channel();
        let clients = CompactionClients {
            history: client.clone(),
            summarize: client.clone(),
        };
        let mut flight = CompactionFlight::start(
            &clients,
            &base,
            "/tmp",
            STUB_SESSION,
            &model,
            Some(reply),
            STUB_HANG_GUARD * 60,
        );
        tokio::time::timeout(STUB_HANG_GUARD, summarized)
            .await
            .expect("summarize reached the server")
            .unwrap();
        // The protocol polls a flight on its 100ms compaction tick.
        tokio::time::timeout(STUB_HANG_GUARD, async {
            while !flight.completed() {
                flight.poll(&client, &base, "/tmp", STUB_SESSION).await;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the flight resolved the dropped summarize");
        assert!(flight.request_outcome_unknown);
        assert!(result.await.unwrap().is_err());
        assert!(unexpected.lock().unwrap().is_empty(), "{unexpected:?}");
    }

    /// The deadline is set past the hang guard, so it cannot expire while
    /// the summarize request and the input admission run on the wall clock.
    /// With both proven, paused time expires it. No stub round trip is
    /// needed after that, and the stub publishes no terminal summary, so only
    /// the deadline can end the flight.
    #[tokio::test]
    async fn compaction_timeout_fails_closed_without_dispatching_input() {
        let compaction_timeout = STUB_HANG_GUARD * 60;
        let mut ready = ready_compaction_stub(ProtocolTimings {
            compaction_timeout,
            ..ProtocolTimings::default()
        })
        .await;
        assert!(matches!(
            compact(&ready.commands).await.unwrap(),
            CompactResult::Applied
        ));
        queued_input(&ready.commands);
        wait_admitted(&mut ready.status, "after-summary").await;
        ready.stub.sse_barrier().await;
        assert_eq!(ready.stub.prompts(), 0);
        assert!(!ready.failed.load(Ordering::Acquire));

        tokio::time::pause();
        tokio::time::advance(compaction_timeout).await;
        join_run(ready.run).await;
        assert!(ready.failed.load(Ordering::Acquire));
        assert_eq!(ready.stub.prompts(), 0);
    }

    /// opencode answers `/summarize` only once the summary is written, which
    /// can take longer than the REST read timeout. A response that arrives
    /// inside the compaction deadline completes the flight. Frozen time
    /// crosses `HTTP_READ_TIMEOUT` while the response is held. Every step
    /// starts with an `sse_barrier`, whose frame also keeps the SSE stream
    /// inside its idle bound. The flight is polled only on the 100ms
    /// compaction tick, so after the release time moves one tick per
    /// barrier until the Compact reply arrives.
    #[tokio::test]
    async fn slow_summarize_response_inside_the_compaction_deadline_completes() {
        crate::test_clock::frozen(async {
            let mut ready = ready_compaction_stub(ProtocolTimings {
                compaction_timeout: STUB_HANG_GUARD * 60,
                ..ProtocolTimings::default()
            })
            .await;
            let stub = ready.stub.clone();
            stub.inner.hold_summary.store(true, Ordering::SeqCst);
            let (reply, mut result) = oneshot::channel();
            ready
                .commands
                .send(SupervisorMsg::Compact { reply })
                .unwrap();
            stub.wait_for_summaries(1).await;
            queued_input(&ready.commands);
            wait_admitted(&mut ready.status, "after-summary").await;
            let step = HEARTBEAT_GAP_DEFAULT / 2;
            let mut waited = Duration::ZERO;
            while waited <= crate::http_timeouts::HTTP_READ_TIMEOUT {
                stub.sse_barrier().await;
                tokio::time::advance(step).await;
                waited += step;
            }
            stub.inner.hold_summary.store(false, Ordering::SeqCst);
            stub.inner.changed.notify_waiters();
            let applied = loop {
                stub.sse_barrier().await;
                match result.try_recv() {
                    Ok(applied) => break applied,
                    Err(oneshot::error::TryRecvError::Empty) => {
                        tokio::time::advance(Duration::from_millis(100)).await;
                    }
                    Err(closed) => panic!("Compact reply dropped: {closed:?}"),
                }
            };
            assert!(matches!(applied, Ok(CompactResult::Applied)), "{applied:?}");
            assert_eq!(stub.prompts(), 0);
            stub.summary(STUB_SESSION, "slow-summary", false);
            stub.wait_for_prompts(1).await;
            assert!(!ready.failed.load(Ordering::Acquire));
            stop_stub(ready).await;
        })
        .await;
    }

    /// A runtime that died mid-compaction leaves opencode owing that
    /// compaction; the next prompt would get the summary as its answer. The
    /// resume supersedes it with one summarize on the recorded model and
    /// holds input until the new summary finishes.
    #[tokio::test]
    async fn resume_supersedes_a_pending_compaction_before_any_input() {
        let mut ready = resume_with_input(
            dangling_compaction_history(serde_json::json!({"providerID":"zai","modelID":"glm"})),
            "test/model",
            |_| {},
            ProtocolTimings::default(),
        )
        .await;
        let stub = ready.stub.clone();
        wait_admitted(&mut ready.status, "after-summary").await;
        stub.wait_for_summaries(1).await;
        stub.sse_barrier().await;
        assert_eq!(stub.prompts(), 0);
        assert_eq!(
            stub.inner.summary_bodies.lock().unwrap().as_slice(),
            &[serde_json::json!({"providerID":"zai","modelID":"glm"})]
        );
        stub.summary(STUB_SESSION, "recovery-summary", false);
        stub.wait_for_prompts(1).await;
        assert_eq!(stub.inner.summaries.load(Ordering::SeqCst), 1);
        assert!(!ready.failed.load(Ordering::Acquire));
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn resume_without_a_pending_compaction_dispatches_input() {
        let mut history =
            dangling_compaction_history(serde_json::json!({"providerID":"zai","modelID":"glm"}));
        history.push(serde_json::json!({"info":summary_info(STUB_SESSION,"s-2",false)}));
        let ready =
            resume_with_input(history, "test/model", |_| {}, ProtocolTimings::default()).await;
        ready.stub.wait_for_prompts(1).await;
        assert_eq!(ready.stub.inner.summaries.load(Ordering::SeqCst), 0);
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn resume_recovery_falls_back_to_the_spawn_model() {
        let ready = resume_with_input(
            dangling_compaction_history(serde_json::Value::Null),
            "test/model",
            |_| {},
            ProtocolTimings::default(),
        )
        .await;
        ready.stub.wait_for_summaries(1).await;
        assert_eq!(
            ready.stub.inner.summary_bodies.lock().unwrap().as_slice(),
            &[serde_json::json!({"providerID":"test","modelID":"model"})]
        );
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn resume_recovery_without_a_qualified_model_fails_closed() {
        let ready = resume_with_input(
            dangling_compaction_history(serde_json::Value::Null),
            "default",
            |_| {},
            ProtocolTimings::default(),
        )
        .await;
        let stub = ready.stub.clone();
        assert_failed_closed(ready, "pending compaction has no provider-qualified model").await;
        assert_eq!(stub.inner.summaries.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn resume_history_read_failure_fails_closed() {
        let ready = resume_with_input(
            dangling_compaction_history(serde_json::Value::Null),
            "test/model",
            |stub| stub.inner.fail_history.store(true, Ordering::SeqCst),
            ProtocolTimings::default(),
        )
        .await;
        assert_failed_closed(ready, "cannot read session history").await;
    }

    #[tokio::test]
    async fn resume_recovery_rejected_summarize_fails_closed() {
        let ready = resume_with_input(
            dangling_compaction_history(serde_json::json!({"providerID":"zai","modelID":"glm"})),
            "test/model",
            |stub| stub.inner.fail_summary.store(true, Ordering::SeqCst),
            ProtocolTimings::default(),
        )
        .await;
        assert_failed_closed(ready, "503").await;
    }

    /// An accepted summarize whose summary then finishes with an error, and
    /// no `session.error`, still fails the recovery: delivered live, or found
    /// only by the flight's history polling.
    #[tokio::test]
    async fn resume_recovery_failed_summary_fails_closed() {
        for live in [true, false] {
            let ready = resume_with_input(
                dangling_compaction_history(
                    serde_json::json!({"providerID":"zai","modelID":"glm"}),
                ),
                "test/model",
                |_| {},
                ProtocolTimings::default(),
            )
            .await;
            let stub = ready.stub.clone();
            stub.wait_for_summaries(1).await;
            if live {
                stub.summary(STUB_SESSION, "failed-recovery", true);
            } else {
                stub.inner.history.lock().unwrap().push(
                    serde_json::json!({"info":summary_info(STUB_SESSION,"failed-recovery",true)}),
                );
            }
            join_run(ready.run).await;
            assert!(ready.failed.load(Ordering::Acquire), "live: {live}");
            assert!(ready.failure.lock().unwrap().is_some(), "live: {live}");
            assert_eq!(stub.prompts(), 0, "live: {live}");
        }
    }

    /// The baseline history read is an ordinary REST call: one that stalls
    /// fails the flight at the REST timeout, with a known outcome, so the
    /// held input goes out. It must not wait out the summarize deadline.
    #[tokio::test]
    async fn stalled_baseline_history_read_releases_an_ordinary_flight() {
        crate::test_clock::frozen(async {
            let mut ready = ready_compaction_stub(ProtocolTimings {
                compaction_timeout: STUB_HANG_GUARD * 60,
                ..ProtocolTimings::default()
            })
            .await;
            let stub = ready.stub.clone();
            stub.inner.hold_history.store(true, Ordering::SeqCst);
            let (reply, mut result) = oneshot::channel();
            ready
                .commands
                .send(SupervisorMsg::Compact { reply })
                .unwrap();
            stub.wait_until("the baseline history read", |stub| {
                stub.inner.history_reads.load(Ordering::SeqCst) >= 1
            })
            .await;
            queued_input(&ready.commands);
            wait_admitted(&mut ready.status, "after-summary").await;
            // The flight is polled on its 100ms tick.
            let step = Duration::from_millis(100);
            let bound = crate::http_timeouts::HTTP_READ_TIMEOUT + Duration::from_secs(1);
            let mut waited = Duration::ZERO;
            loop {
                stub.sse_barrier().await;
                if stub.prompts() > 0 {
                    break;
                }
                assert!(waited <= bound, "the held input outlived the REST timeout");
                tokio::time::advance(step).await;
                waited += step;
            }
            let reply = result.try_recv().expect("Compact replied");
            assert!(
                reply
                    .as_ref()
                    .is_err_and(|error| error.contains("list_messages")),
                "{reply:?}"
            );
            assert_eq!(stub.inner.summaries.load(Ordering::SeqCst), 0);
            assert!(!ready.failed.load(Ordering::Acquire));
            stub.inner.hold_history.store(false, Ordering::SeqCst);
            stub.inner.changed.notify_waiters();
            stop_stub(ready).await;
        })
        .await;
    }

    /// A quota retry latched during a recovery summarize is what the agent
    /// reports when the recovery then runs out of time, not a generic
    /// timeout: the control plane waits out a quota window but not an
    /// `Unknown`. The summarize client shares that deadline, so either
    /// failure path may end the run.
    #[tokio::test]
    async fn recovery_deadline_reports_a_latched_quota_error() {
        crate::test_clock::frozen(async {
            let compaction_timeout = Duration::from_secs(10);
            let ready = resume_with_input(
                dangling_compaction_history(
                    serde_json::json!({"providerID":"zai","modelID":"glm"}),
                ),
                "test/model",
                |stub| stub.inner.hold_summary.store(true, Ordering::SeqCst),
                ProtocolTimings {
                    compaction_timeout,
                    ..ProtocolTimings::default()
                },
            )
            .await;
            let stub = ready.stub.clone();
            stub.wait_for_summaries(1).await;
            stub.publish(&serde_json::json!({"payload":{"type":"session.status","properties":{"sessionID":STUB_SESSION,"status":{"type":"retry","attempt":1,"message":"Usage limit reached","action":{"reason":"usage_limit","label":"Wait","message":"Usage limit reached"}}}}}).to_string());
            stub.sse_barrier().await;
            tokio::time::advance(compaction_timeout + Duration::from_secs(1)).await;
            join_run(ready.run).await;
            let failure = ready.failure.lock().unwrap().clone().expect("a recorded failure");
            assert!(
                matches!(failure.kind, crate::types::AgentErrorKind::QuotaExceeded(_)),
                "{failure:?}"
            );
            assert_eq!(stub.prompts(), 0);
        })
        .await;
    }

    /// Drop the event stream with the listener uninstalled and wait for the
    /// reconnect: what is published until `install_listener` is lost.
    async fn reconnect_without_listener(stub: &OpencodeStub) {
        stub.sse_barrier().await;
        stub.inner.listener_installed.store(false, Ordering::SeqCst);
        stub.inner.sse.lock().unwrap().take();
        stub.wait_until("a resumed event stream", |stub| {
            stub.inner.connections.load(Ordering::SeqCst) >= 2
        })
        .await;
    }

    /// The catch-up reads (`limit=` message pages) the stub has served.
    fn catch_up_reads(stub: &OpencodeStub) -> Vec<String> {
        let requests = stub.inner.message_requests.lock().unwrap();
        requests
            .iter()
            .filter(|(_, query)| query.starts_with("limit="))
            .map(|(session, _)| session.clone())
            .collect()
    }

    fn text_frame(session: &str, message: &str, text: &str) -> String {
        serde_json::json!({"payload":{"type":"message.part.updated","properties":{"sessionID":session,"part":{"id":format!("{message}-text"),"sessionID":session,"messageID":message,"type":"text","text":text}}}}).to_string()
    }

    fn delta_frame(session: &str, message: &str, delta: &str) -> String {
        serde_json::json!({"payload":{"type":"message.part.delta","properties":{"sessionID":session,"messageID":message,"partID":format!("{message}-text"),"field":"text","delta":delta}}}).to_string()
    }

    fn finish_frame(session: &str, message: &str) -> String {
        serde_json::json!({"payload":{"type":"message.updated","properties":{"sessionID":session,"info":{"id":message,"sessionID":session,"role":"assistant","finish":"stop"}}}}).to_string()
    }

    /// An in-flight assistant message as `GET .../message` lists it.
    fn unfinished_reply(session: &str, message: &str) -> serde_json::Value {
        serde_json::json!({"info":{"id":message,"sessionID":session,"role":"assistant","finish":null},"parts":[{"id":format!("{message}-text"),"sessionID":session,"messageID":message,"type":"text","text":""}]})
    }

    /// opencode does not replay what it published while a reconnected stream
    /// had no listener. Here the assistant message is announced in that gap:
    /// the protocol reads it back once the new listener is proven, before the
    /// live events that follow, or the reply's text has no message to join.
    #[tokio::test]
    async fn reconnect_reads_back_announcements_missed_while_disconnected() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        let stub = ready.stub.clone();
        reconnect_without_listener(&stub).await;
        *stub.inner.history.lock().unwrap() = vec![unfinished_reply(STUB_SESSION, "a-1")];
        stub.install_listener();
        stub.publish(&delta_frame(STUB_SESSION, "a-1", "Hello"));
        stub.publish(&text_frame(STUB_SESSION, "a-1", "Hello"));
        stub.publish(&finish_frame(STUB_SESSION, "a-1"));
        let mut deltas = String::new();
        let text = tokio::time::timeout(STUB_HANG_GUARD, async {
            loop {
                match ready.signals.recv().await.expect("signal channel open") {
                    Signal::AgentResponseDelta { delta, .. } => deltas.push_str(&delta),
                    Signal::AgentMessage { text, .. } => return text,
                    _ => {}
                }
            }
        })
        .await
        .expect("the reply reached the wire");
        assert_eq!(text, "Hello");
        assert_eq!(deltas, "Hello");
        assert_eq!(catch_up_reads(&stub), [STUB_SESSION]);
        let requests = stub.inner.message_requests.lock().unwrap().clone();
        assert!(
            requests
                .iter()
                .any(|(_, query)| query
                    .starts_with(&format!("limit={RECONNECT_CATCH_UP_MESSAGES}&"))),
            "{requests:?}"
        );
        stop_stub(ready).await;
    }

    /// A subagent registered before the gap: the catch-up reads the child
    /// session too, so a reply announced in the gap reaches the subagent
    /// result instead of an empty one. The child session is reused
    /// (`task_id`), so it also lists an earlier invocation's finished answer
    /// this run never saw. Whether or not the new prompt is stored by the
    /// time of the read (the task part is published first), the earlier
    /// answer must not stand in for the new reply.
    #[tokio::test]
    async fn reconnect_reads_back_a_subagent_reply_missed_while_disconnected() {
        let child_message = |id: &str,
                             role: &str,
                             finish: Option<&str>,
                             created: i64,
                             text: &str| {
            let parts = if text.is_empty() && role == "user" {
                serde_json::json!([])
            } else {
                serde_json::json!([{"id":format!("{id}-text"),"sessionID":"child-1","messageID":id,"type":"text","text":text}])
            };
            serde_json::json!({"info":{"id":id,"sessionID":"child-1","role":role,"finish":finish,"time":{"created":created}},"parts":parts})
        };
        let earlier = vec![
            child_message("c-0-prompt", "user", None, 500, ""),
            child_message("c-0", "assistant", Some("stop"), 600, "Old answer"),
        ];
        let mut stored = earlier.clone();
        stored.extend([
            child_message("c-1-prompt", "user", None, 1100, ""),
            child_message("c-1", "assistant", None, 1200, ""),
        ]);
        for (history, announced_live) in [(stored, false), (earlier, true)] {
            let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
            let stub = ready.stub.clone();
            stub.publish(&serde_json::json!({"payload":{"type":"message.part.updated","properties":{"sessionID":STUB_SESSION,"part":{"id":"task-1","sessionID":STUB_SESSION,"messageID":"a-1","type":"tool","tool":"task","state":{"status":"running","input":{"subagent_type":"general","prompt":"look","description":"Look"},"metadata":{"sessionId":"child-1"},"time":{"start":1000}}}}}}).to_string());
            reconnect_without_listener(&stub).await;
            stub.inner
                .child_histories
                .lock()
                .unwrap()
                .insert("child-1".into(), history);
            stub.install_listener();
            if announced_live {
                stub.publish(&serde_json::json!({"payload":{"type":"message.updated","properties":{"sessionID":"child-1","info":child_message("c-1", "assistant", None, 1200, "")["info"]}}}).to_string());
            }
            stub.publish(&text_frame("child-1", "c-1", "Found it"));
            stub.publish(&finish_frame("child-1", "c-1"));
            let response = tokio::time::timeout(STUB_HANG_GUARD, async {
                loop {
                    if let Signal::SubagentMessage { response, .. } =
                        ready.signals.recv().await.expect("signal channel open")
                    {
                        return response;
                    }
                }
            })
            .await
            .expect("the subagent result reached the wire");
            assert_eq!(
                response.as_deref(),
                Some("Found it"),
                "announced live: {announced_live}"
            );
            assert_eq!(catch_up_reads(&stub), [STUB_SESSION, "child-1"]);
            stop_stub(ready).await;
        }
    }

    /// The marker goes out once per reconnected stream, right before the
    /// first event that proves its listener: `server.connected` precedes the
    /// listener, so a read triggered by it could miss what follows.
    #[test]
    fn stream_resumed_precedes_the_first_proving_event() {
        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel();
        let mut resumed = true;
        let parse = |frame: &str| opencode_sse::parse_frame(&format!("data: {frame}")).unwrap();
        for frame in [
            r#"{"payload":{"type":"server.connected","properties":{}}}"#,
            r#"{"payload":{"type":"server.heartbeat","properties":{}}}"#,
            r#"{"payload":{"type":"server.heartbeat","properties":{}}}"#,
        ] {
            assert!(forward_stream_event(&mut resumed, &ev_tx, parse(frame)));
        }
        let mut forwarded = Vec::new();
        while let Ok(event) = ev_rx.try_recv() {
            forwarded.push(format!("{event:?}"));
        }
        assert_eq!(
            forwarded,
            [
                r#"Other("server.connected")"#,
                "StreamResumed",
                "ServerHeartbeat",
                "ServerHeartbeat",
            ]
        );
    }

    #[tokio::test]
    async fn stop_cancels_waiting_and_hung_http_compactions() {
        for hung in [false, true] {
            let ready = ready_compaction_stub(ProtocolTimings::default()).await;
            let stub = ready.stub.clone();
            stub.inner.hang_summary.store(hung, Ordering::SeqCst);
            let (reply, _result) = oneshot::channel();
            ready
                .commands
                .send(SupervisorMsg::Compact { reply })
                .unwrap();
            stub.wait_for_summaries(1).await;
            queued_input(&ready.commands);
            stop_stub(ready).await;
            assert_eq!(stub.prompts(), 0);
        }
    }

    #[tokio::test]
    async fn session_error_resolves_compaction_and_preserves_error_until_input() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        compact(&ready.commands).await.unwrap();
        ready.stub.publish(&serde_json::json!({"payload":{"type":"message.updated","properties":{"info":{"id":"pending-summary","sessionID":STUB_SESSION,"role":"assistant","summary":true,"mode":"compaction"}}}}).to_string());
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Working(_)
        ));
        ready.stub.publish(&serde_json::json!({"payload":{"type":"session.error","properties":{"sessionID":STUB_SESSION,"error":{"name":"ProviderAuthError","data":{"message":"bad key"}}}}}).to_string());
        ready.stub.status("idle");
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Errored(_)
        ));
        queued_input(&ready.commands);
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Working(_)
        ));
        assert_eq!(next_state(&mut ready.signals).await.0, AgentState::Idle);
        assert_eq!(ready.stub.prompts(), 1);
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn automatic_summary_uses_the_completion_barrier_once_per_count() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        let stub = ready.stub.clone();
        stub.publish(&serde_json::json!({"payload":{"type":"message.updated","properties":{"info":{"id":"ordinary","sessionID":STUB_SESSION,"role":"assistant","finish":"stop","tokens":{"input":300000,"total":300000}}}}}).to_string());
        stub.wait_for_summaries(1).await;
        queued_input(&ready.commands);
        wait_admitted(&mut ready.status, "after-summary").await;
        stub.sse_barrier().await;
        assert_eq!(stub.prompts(), 0);
        stub.summary(STUB_SESSION, "automatic-summary", false);
        stub.wait_for_prompts(1).await;
        stub.summary(STUB_SESSION, "automatic-summary", false);
        stub.status("idle");
        // A second automatic flight never completes here and would hold the
        // next input. The barrier puts any such flight in place first.
        stub.sse_barrier().await;
        queue_input(&ready.commands, "second-input");
        stub.wait_for_prompts(2).await;
        assert_eq!(stub.inner.summaries.load(Ordering::SeqCst), 1);
        stop_stub(ready).await;
    }

    /// A turn that crosses the threshold and ends on a provider error keeps
    /// that error on the wire: no summarize replaces it with compacting, and
    /// the next input is not held behind one. The summarize goes out at the
    /// end of the next turn.
    #[tokio::test]
    async fn automatic_compaction_waits_while_a_provider_error_is_latched() {
        let mut ready = ready_compaction_stub(ProtocolTimings::default()).await;
        let stub = ready.stub.clone();
        stub.status("busy");
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Working(_)
        ));
        stub.publish(&serde_json::json!({"payload":{"type":"message.updated","properties":{"info":{"id":"ordinary","sessionID":STUB_SESSION,"role":"assistant","finish":"stop","tokens":{"input":300000,"total":300000}}}}}).to_string());
        stub.publish(&serde_json::json!({"payload":{"type":"session.error","properties":{"sessionID":STUB_SESSION,"error":{"name":"UnknownError","data":{"message":"provider exploded"}}}}}).to_string());
        stub.status("idle");
        assert!(matches!(
            next_state(&mut ready.signals).await.0,
            AgentState::Errored(_)
        ));
        stub.sse_barrier().await;
        // A flight started at that idle would hold this input until a
        // summary that never comes.
        queued_input(&ready.commands);
        stub.wait_for_prompts(1).await;
        stub.wait_for_summaries(1).await;
        stop_stub(ready).await;
    }

    #[tokio::test]
    async fn startup_catalog_retains_idle_seed_and_wakes_without_sse() {
        use crate::adapter::mcp_readiness::{StartupBarrier, ToolsServed};
        let (stub, base) = OpencodeStub::start().await;
        let (mut ctx, commands, mut signals, _scratch) = stub_run_ctx(&base);
        let (tx, rx) = tokio::sync::watch::channel(ToolsServed::default());
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, protocol_now()));
        let run = tokio::spawn(async move { OpenCodeHttpProtocol.run(ctx).await });
        stub.wait_for_probes(1).await;
        stub.install_listener();
        stub.wait_for_probes(2).await;
        stub.sse_barrier().await;
        while let Ok(s) = signals.try_recv() {
            assert!(!matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            ));
        }
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        assert_eq!(next_state(&mut signals).await.0, AgentState::Idle);
        commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(STUB_HANG_GUARD, run)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn startup_catalog_holds_input_allows_cancel_and_wakes_dispatch() {
        use crate::adapter::mcp_readiness::{StartupBarrier, ToolsServed};
        let (stub, base) = OpencodeStub::start().await;
        let (mut ctx, commands, mut signals, _scratch) = stub_run_ctx(&base);
        let incarnation = uuid::Uuid::new_v4();
        ctx.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        let (tx, rx) = tokio::sync::watch::channel(ToolsServed::default());
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, protocol_now()));
        let run = tokio::spawn(async move { OpenCodeHttpProtocol.run(ctx).await });
        for id in ["cancelled", "held"] {
            commands
                .send(SupervisorMsg::Input {
                    text: id.into(),
                    triggering_event_id: None,
                    delivery_attempt_id: Some(id.into()),
                })
                .unwrap();
        }
        commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "cancelled".into(),
                spawn_incarnation_id: incarnation,
            })
            .unwrap();
        stub.wait_for_probes(1).await;
        stub.install_listener();
        stub.wait_for_probes(2).await;
        stub.sse_barrier().await;
        assert_eq!(stub.prompts(), 0);
        while let Ok(s) = signals.try_recv() {
            assert!(!matches!(s, Signal::InputSent { .. }));
        }
        tx.send_replace(ToolsServed {
            generation: 1,
            served: true,
        });
        stub.wait_for_prompts(1).await;
        stub.sse_barrier().await;
        assert_eq!(stub.prompts(), 1);
        commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(STUB_HANG_GUARD, run)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn startup_catalog_timeout_is_network_and_stop_does_not_wait_for_catalog() {
        use crate::adapter::mcp_readiness::{StartupBarrier, ToolsServed};
        for stop in [false, true] {
            let (_stub, base) = OpencodeStub::start().await;
            let (mut ctx, commands, _signals, _scratch) = stub_run_ctx(&base);
            let (_tx, rx) = tokio::sync::watch::channel(ToolsServed::default());
            let mut barrier = StartupBarrier::new(rx, protocol_now());
            if !stop {
                barrier.budget = Duration::ZERO;
            }
            ctx.mcp_readiness = Some(barrier);
            let failure = ctx.protocol_failure.clone();
            if stop {
                commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
            }
            tokio::time::timeout(STUB_HANG_GUARD, OpenCodeHttpProtocol.run(ctx))
                .await
                .unwrap();
            let failure = failure.lock().unwrap().clone();
            if stop {
                assert!(failure.is_none());
            } else {
                let failure = failure.unwrap();
                assert_eq!(failure.kind, crate::types::AgentErrorKind::Network);
                assert_eq!(failure.provider_code.as_deref(), Some("mcp_unavailable"));
            }
        }
    }

    #[tokio::test]
    async fn startup_snapshot_idle_is_cleared_and_republished_on_catalog_generation() {
        use crate::adapter::mcp_readiness::{StartupBarrier, ToolsServed};
        let (stub, base) = OpencodeStub::start().await;
        let (mut ctx, commands, mut signals, _scratch) = stub_run_ctx(&base);
        let mut status = ctx.status_tx.subscribe();
        let (evidence, rx) = tokio::sync::watch::channel(ToolsServed {
            generation: 1,
            served: true,
        });
        ctx.mcp_readiness = Some(StartupBarrier::new(rx, protocol_now()));
        let run = tokio::spawn(async move { OpenCodeHttpProtocol.run(ctx).await });
        stub.wait_for_probes(1).await;
        stub.install_listener();
        assert_eq!(next_state(&mut signals).await.0, AgentState::Idle);
        assert_eq!(status.borrow().state, AgentState::Idle);
        evidence.send_replace(ToolsServed {
            generation: 2,
            served: false,
        });
        tokio::time::timeout(STUB_HANG_GUARD, async {
            loop {
                if status.borrow().state == AgentState::Starting {
                    break;
                }
                status.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        evidence.send_replace(ToolsServed {
            generation: 2,
            served: true,
        });
        assert_eq!(next_state(&mut signals).await.0, AgentState::Idle);
        assert_eq!(status.borrow().state, AgentState::Idle);
        commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(STUB_HANG_GUARD, run)
            .await
            .unwrap()
            .unwrap();
    }
}
