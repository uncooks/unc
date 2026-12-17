//! Headless-HTTP supervisor — analogue of `agent_supervisor::run_supervisor`
//! for adapters whose `spawn_mode()` returns `SpawnMode::Http`.
//!
//! Responsibilities (generic, protocol-agnostic):
//!   1. Spawn the child as its own process-group leader (via `setsid`).
//!   2. Stream stdout/stderr; scan for the adapter-declared listen URL.
//!   3. Poll the adapter-declared health path until the server is ready.
//!   4. Start the worktree monitor (commit detection).
//!   5. Hand control to `adapter.http_protocol().run(ctx)` if the adapter
//!      provides one. Otherwise, run an idle wait-for-Stop loop.
//!   6. On Stop / unexpected exit / protocol return, kill the entire process
//!      group with SIGTERM (5s grace) then SIGKILL.
//!
//! Protocol-specific concerns (session creation, SSE consumption, input
//! dispatch, message mapping) belong in `HttpProtocol` implementations, not
//! here. See `runtime/src/adapter/opencode_protocol.rs` for an example.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use regex::Regex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch, Mutex};
use tokio::time::{sleep, timeout};

use crate::adapter::Adapter;
use crate::engine::agent_supervisor::{
    answer_repository_flush, next_repository_flush, validate_interrupt, warn_if_observation_slow,
    InterruptResult, LiveSessionFacts, ObservationPhases, RepositoryFlushReply, SupervisorMsg,
};
use crate::engine::exit_status::exit_code_and_signal;
use crate::engine::SignalSender;
use crate::mcp_proxy::McpProxyClaim;
use crate::types::{
    AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState, DeliveryDisposition,
    DeliveryDispositionEntry, ExitReason, ForkSource, RuntimeFailureCause, RuntimeFailureScope,
    RuntimeOperation, Signal, MAX_DELIVERY_DISPOSITIONS,
};
use crate::worktree::{is_internal_path, monitor::WorktreeMonitor};

/// Context handed from `run_http_supervisor` to the adapter's `HttpProtocol`.
/// All Signal emission, session ownership, and SupervisorMsg consumption
/// happens through this struct after the supervisor has finished the
/// process-lifecycle setup.
pub struct HttpProtocolCtx {
    /// Launch-clock, incarnation-bound unc inventory admission.
    pub mcp_readiness: Option<crate::adapter::mcp_readiness::StartupBarrier>,
    pub agent_id: AgentId,
    pub execution_generation: Option<u64>,
    pub adapter_name: String,
    /// e.g. `http://127.0.0.1:54321` — no trailing slash, no path.
    pub base_url: String,
    /// Spawn-time model identifier (already in `SpawnConfig.model`).
    pub spawn_model: String,
    /// Reasoning-effort level requested at spawn time (`SpawnConfig.effort`),
    /// if any. `None` means no effort was selected — protocols must omit
    /// the effort param/flag entirely rather than pass an empty value, so
    /// the underlying CLI's own default applies.
    pub spawn_effort: Option<String>,
    /// Max context-window tokens for `spawn_model`, looked up from the
    /// per-adapter catalog the engine built at boot. `None` if the model
    /// wasn't in the catalog (unknown model, or discovery failed). The
    /// protocol uses this to emit `Signal::ContextLength`.
    pub context_length: Option<u32>,
    /// Context occupancy that triggers adapter compaction.
    pub auto_compact_tokens: u32,
    /// Worktree absolute path. `None` for non-git agents.
    pub worktree_path: Option<PathBuf>,
    pub working_dir: PathBuf,
    /// Per-agent scratch directory where `configure_mcp` and
    /// `configure_system_context` write their materialised files. Lives for
    /// the agent's lifetime (held as a `TempDir` in `SupervisorHandle`).
    pub scratch_dir: PathBuf,
    /// Resume target. `None` for fresh sessions.
    pub resume_session_id: Option<String>,
    pub session_resume_policy: crate::types::SessionResumePolicy,
    /// Descriptor-pinned default Codex home. Codex uses it to validate rollout
    /// candidates without following an ancestor or leaf symlink.
    pub codex_root: Option<crate::safe_remove::PinnedRoot>,
    pub fork_from: Option<ForkSource>,
    pub cmd_rx: mpsc::UnboundedReceiver<SupervisorMsg>,
    pub signal_tx: SignalSender,
    pub status_tx: watch::Sender<AgentRecord>,
    pub turn_epoch_counter: Arc<AtomicU64>,
    /// Set by a protocol when it returns because its transport failed rather
    /// than because the supervisor asked it to stop.
    pub protocol_failed: Arc<AtomicBool>,
    /// Set when a Stop command is consumed, before provider shutdown I/O.
    pub stop_requested: Arc<AtomicBool>,
    /// The error the supervisor reports for a failed protocol. Empty means
    /// the transport failed, which reports `Network`.
    pub protocol_failure: Arc<std::sync::Mutex<Option<AgentError>>>,
    /// Publish slot for runtime-discovered facts the engine needs while this
    /// agent is alive (see [`LiveSessionFacts`]).
    pub live_facts: Arc<LiveSessionFacts>,
}

impl HttpProtocolCtx {
    /// Remove a published Idle from reconnect snapshots while admission is closed.
    pub fn withhold_mcp_idle(&self) {
        if self
            .mcp_readiness
            .as_ref()
            .is_some_and(|barrier| !barrier.is_open())
        {
            self.status_tx.send_if_modified(|record| {
                if matches!(record.state, AgentState::Idle) {
                    record.state = AgentState::Starting;
                    true
                } else {
                    false
                }
            });
        }
    }

    pub fn mark_protocol_failed(&self) {
        self.protocol_failed.store(true, Ordering::Release);
    }

    /// Fail the protocol with a known cause. A provider that rejects the
    /// persisted session answers the same way on every retry, so it must not
    /// be reported as a connectivity fault.
    pub fn fail_protocol(&self, error: AgentError) {
        *self
            .protocol_failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(error);
        self.mark_protocol_failed();
    }

    /// Allocate an epoch only when a queued top-level provider turn actually
    /// becomes active. Child/subagent notifications never call this method.
    pub fn activate_top_level_turn(&self) -> u64 {
        let epoch = self.turn_epoch_counter.fetch_add(1, Ordering::AcqRel) + 1;
        self.status_tx.send_modify(|record| {
            record.turn_epoch = Some(epoch);
            record.last_turn_epoch = epoch;
        });
        epoch
    }

    pub fn finish_top_level_turn(&self) {
        self.status_tx
            .send_modify(|record| record.turn_epoch = None);
    }

    pub fn validate_interrupt(
        &self,
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
        expected_turn_epoch: Option<u64>,
    ) -> std::result::Result<(), InterruptResult> {
        validate_interrupt(
            &self.status_tx.borrow(),
            expected_spawn_incarnation_id,
            expected_turn_epoch,
        )
    }

    // ------------------------------------------------------------------
    // Delivery-attempt correlation: HTTP
    // adapters have no PTY-side ordering queue of their own — each
    // protocol's own request queue (`pending_inputs`) already fixes
    // dispatch order, tagged per entry — so these mirror straight into
    // `AgentRecord` at accept/resolve time rather than threading through a
    // separate local `VecDeque`. Same bounded ring, same cap, same no-ack
    // idempotency contract as the PTY-side helpers in `agent_supervisor.rs`.
    // ------------------------------------------------------------------

    /// Call when a tagged `SendInput` is accepted into the protocol's own
    /// queue — dispatched immediately or held for later, either way it is
    /// now "pending" from the control plane's point of view. `None` is a
    /// no-op: untagged (non-outbox) inputs never appear here.
    pub fn push_pending_delivery(&self, delivery_attempt_id: Option<String>) {
        if let Some(id) = delivery_attempt_id {
            self.status_tx
                .send_modify(|record| record.pending_delivery_ids.push(id));
        }
    }

    /// Call when the tagged input's turn actually begins (codex:
    /// `turn/started`; opencode: the `prompt_async` success branch). Moves
    /// the id out of `pending_delivery_ids` and records a `Started`
    /// disposition. `None` is a no-op.
    pub fn resolve_delivery_started(&self, delivery_attempt_id: Option<String>) {
        let Some(id) = delivery_attempt_id else {
            return;
        };
        self.status_tx.send_modify(|record| {
            record.pending_delivery_ids.retain(|pending| pending != &id);
            record.delivery_dispositions.push(DeliveryDispositionEntry {
                id,
                disposition: DeliveryDisposition::Started,
            });
            while record.delivery_dispositions.len() > MAX_DELIVERY_DISPOSITIONS {
                record.delivery_dispositions.remove(0);
            }
        });
    }

    /// Read commands queued before dispatch. Retractions apply immediately to
    /// held inputs and earlier buffered sends; other commands retain FIFO order.
    /// Returns whether a held queue head was removed.
    pub async fn drain_pending_cancellations(
        &mut self,
        pending_inputs: &mut VecDeque<(String, Option<String>, Option<String>)>,
        buffered_commands: &mut VecDeque<SupervisorMsg>,
    ) -> bool {
        let mut removed_head = false;
        while let Ok(message) = self.cmd_rx.try_recv() {
            match message {
                SupervisorMsg::CancelQueuedInput {
                    delivery_attempt_id,
                    spawn_incarnation_id,
                } => {
                    removed_head |= self
                        .cancel_buffered_input(
                            pending_inputs,
                            buffered_commands,
                            &delivery_attempt_id,
                            spawn_incarnation_id,
                        )
                        .await;
                }
                stop @ SupervisorMsg::Stop { .. } => {
                    // Keep the command in FIFO order, but don't start a
                    // refresh once the driver has taken Stop from the channel.
                    self.signal_tx.stop_resource_refresh();
                    buffered_commands.push_back(stop);
                }
                message => buffered_commands.push_back(message),
            }
        }
        removed_head
    }

    pub async fn recv_command(
        &mut self,
        buffered_commands: &mut VecDeque<SupervisorMsg>,
    ) -> Option<SupervisorMsg> {
        let message = match buffered_commands.pop_front() {
            Some(message) => Some(message),
            None => self.cmd_rx.recv().await,
        };
        if matches!(message, Some(SupervisorMsg::Stop { .. })) {
            self.note_stop_requested();
        }
        message
    }

    pub(crate) fn note_stop_requested(&self) {
        self.signal_tx.stop_resource_refresh();
        self.stop_requested.store(true, Ordering::Release);
    }

    /// Retract a held input in this spawn. Dispatched inputs are absent from
    /// this queue, even if their delivery proof is still pending.
    /// Returns whether the removed input occupied the head's retry budget.
    pub async fn cancel_pending_input(
        &self,
        pending_inputs: &mut VecDeque<(String, Option<String>, Option<String>)>,
        delivery_attempt_id: &str,
        spawn_incarnation_id: uuid::Uuid,
    ) -> bool {
        self.cancel_buffered_input(
            pending_inputs,
            &mut VecDeque::new(),
            delivery_attempt_id,
            spawn_incarnation_id,
        )
        .await
    }

    pub(crate) async fn cancel_buffered_input(
        &self,
        pending_inputs: &mut VecDeque<(String, Option<String>, Option<String>)>,
        buffered_commands: &mut VecDeque<SupervisorMsg>,
        delivery_attempt_id: &str,
        spawn_incarnation_id: uuid::Uuid,
    ) -> bool {
        if self.status_tx.borrow().spawn_incarnation_id != Some(spawn_incarnation_id) {
            return false;
        }
        let removed_head = pending_inputs
            .front()
            .is_some_and(|(_, _, id)| id.as_deref() == Some(delivery_attempt_id));
        let original_len = pending_inputs.len();
        pending_inputs.retain(|(_, _, id)| id.as_deref() != Some(delivery_attempt_id));
        let buffered_len = buffered_commands.len();
        buffered_commands.retain(|message| !matches!(
            message,
            SupervisorMsg::Input { delivery_attempt_id: Some(id), .. } if id == delivery_attempt_id
        ));
        if pending_inputs.len() != original_len || buffered_commands.len() != buffered_len {
            self.record_delivery_dropped(Some(delivery_attempt_id.to_string()));
            let _ = self
                .signal_tx
                .send(Signal::InputDeliveryDropped {
                    agent_id: self.agent_id.clone(),
                    execution_generation: self.execution_generation,
                    spawn_incarnation_id: Some(spawn_incarnation_id),
                    delivery_attempt_ids: vec![delivery_attempt_id.to_string()],
                })
                .await;
        }
        removed_head
    }

    /// Record a tagged input discarded before dispatch, including deliberate
    /// cancellation and opencode's exhausted retry budget. `None` is a no-op.
    pub fn record_delivery_dropped(&self, delivery_attempt_id: Option<String>) {
        let Some(id) = delivery_attempt_id else {
            return;
        };
        self.status_tx.send_modify(|record| {
            record.pending_delivery_ids.retain(|pending| pending != &id);
            record.delivery_dispositions.push(DeliveryDispositionEntry {
                id,
                disposition: DeliveryDisposition::Dropped,
            });
            while record.delivery_dispositions.len() > MAX_DELIVERY_DISPOSITIONS {
                record.delivery_dispositions.remove(0);
            }
        });
    }
}

/// Maximum time we'll wait for the listen URL to appear in child output.
const LISTEN_URL_DEADLINE: Duration = Duration::from_secs(15);
/// Health probe budget.
const HEALTH_DEADLINE: Duration = Duration::from_secs(15);
const HEALTH_INTERVAL: Duration = Duration::from_millis(200);
const HEALTH_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(1);
/// Grace period after SIGTERM before sending SIGKILL.
const SIGTERM_GRACE: Duration = Duration::from_secs(5);
/// How many recent stderr lines to keep around for crash diagnostics.
const STDERR_TAIL_CAP: usize = 200;

#[allow(clippy::too_many_arguments)]
pub async fn run_http_supervisor(
    agent_id: AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    adapter: Arc<dyn Adapter>,
    mut child: Child,
    pgid: i32,
    spawn_model: String,
    spawn_effort: Option<String>,
    context_length: Option<u32>,
    auto_compact_tokens: u32,
    cmd_rx: mpsc::UnboundedReceiver<SupervisorMsg>,
    signal_tx: SignalSender,
    status_tx: watch::Sender<AgentRecord>,
    heartbeat_idle: Duration,
    worktree_path: Option<PathBuf>,
    // Whether `worktree_path` is a real git worktree — `false` for a repo-less
    // agent's scratch workspace. See the same parameter on
    // `agent_supervisor::run_supervisor`: git must never be shelled out inside
    // a non-repo directory, and "has a branch" is NOT a usable proxy for
    // "git-backed" (detached-HEAD manager worktrees have no branch).
    git_backed: bool,
    worktree_name: Option<String>,
    // The branch this worktree was cut from, without any `origin/` prefix.
    // Same value the PTY supervisor takes: the commit monitor uses it to keep
    // the base branch's own history out of the task's commit list.
    parent_branch: Option<String>,
    checked_out_head_sha: Option<String>,
    working_dir: PathBuf,
    scratch_dir: PathBuf,
    resume_session_id: Option<String>,
    session_resume_policy: crate::types::SessionResumePolicy,
    codex_root: Option<crate::safe_remove::PinnedRoot>,
    fork_from: Option<ForkSource>,
    listen_url_pattern: &'static str,
    health_path: &'static str,
    proxy_claim: McpProxyClaim,
    // See the same parameter on
    // [`agent_supervisor::run_supervisor`](crate::engine::agent_supervisor::run_supervisor):
    // the agent's docker resources are reclaimed wherever its MCP proxy is
    // torn down, which here is every exit path.
    docker_claim: crate::docker::DockerClaim,
    live_facts: Arc<LiveSessionFacts>,
    // The opencode writer-registry record for this process, `None` for every
    // other adapter. Held here rather than in the heartbeat task so it is
    // unlinked only once the process is actually gone: the heartbeat task is
    // aborted before the child is killed.
    writer_guard: Option<crate::adapter::OpencodeWriterGuard>,
    // `submit_result` flush requests. Dropped with no worktree monitor, which
    // the engine reads as "nothing to flush".
    repository_flush: mpsc::UnboundedReceiver<RepositoryFlushReply>,
) {
    let signal_tx = signal_tx.ordered_publisher();
    let resource_refresh_stop = signal_tx.resource_refresh_stop_guard();
    let snapshot_runtime = signal_tx.snapshots.clone();
    let snapshot_context = snapshot_runtime.register(
        &agent_id.0,
        execution_generation,
        spawn_incarnation_id,
        worktree_path.as_deref().filter(|_| git_backed),
        worktree_name.as_deref(),
        parent_branch.as_deref(),
    );
    let pid = child.id().unwrap_or(0);
    if let Some(spawned) = signal_tx.defer_http_review(Signal::AgentSpawned {
        checked_out_head_sha,
        agent_id: agent_id.clone(),
        execution_generation,
        spawn_incarnation_id,
        turn_epoch: Some(crate::engine::signal_identity(&status_tx).1),
        pid,
        worktree_name: worktree_name.clone(),
        worktree_path: worktree_path.clone(),
    }) {
        let _ = signal_tx.send(spawned).await;
    }
    emit_state(
        &signal_tx,
        &status_tx,
        &agent_id,
        execution_generation,
        AgentState::Starting,
    )
    .await;

    // Drain stdout/stderr into a shared listen-URL search + a stderr tail.
    let stderr_tail: Arc<Mutex<VecDeque<String>>> =
        Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_TAIL_CAP)));
    let (url_tx, mut url_rx) = mpsc::unbounded_channel::<String>();

    let stdout = child.stdout.take().expect("child stdout piped");
    let stderr = child.stderr.take().expect("child stderr piped");

    let pattern = match Regex::new(listen_url_pattern) {
        Ok(re) => re,
        Err(e) => {
            signal_tx.stop_resource_refresh();
            tracing::error!(agent = %agent_id, "invalid listen_url_pattern: {e}");
            kill_pgroup_async(pgid).await;
            snapshot_runtime
                .capture_final_snapshot(
                    &agent_id.0,
                    execution_generation,
                    spawn_incarnation_id,
                    worktree_path.as_deref(),
                )
                .await;
            let _ = signal_tx
                .send(Signal::SpawnFailed {
                    failed_repo_url: None,
                    error_class: Some(crate::types::ErrorClass::Permanent),
                    agent_id: agent_id.clone(),
                    execution_generation,
                    spawn_incarnation_id,
                    error: format!("invalid listen_url_pattern: {e}"),
                })
                .await;
            proxy_claim.shutdown().await;
            let _prune = docker_claim.shutdown_and_reap().await;
            return;
        }
    };

    let stream_agent = agent_id.clone();
    let stream_url_tx = url_tx.clone();
    let stream_pattern = pattern.clone();
    let stdout_drainer = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            tracing::debug!(agent = %stream_agent, stream = "stdout", "{}", line);
            if let Some(cap) = stream_pattern.captures(&line) {
                if let Some(m) = cap.get(1) {
                    let _ = stream_url_tx.send(m.as_str().to_string());
                }
            }
        }
    });

    let stream_agent = agent_id.clone();
    let stream_url_tx = url_tx.clone();
    let stream_pattern = pattern;
    let tail = stderr_tail.clone();
    let stderr_drainer = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            tracing::debug!(agent = %stream_agent, stream = "stderr", "{}", line);
            {
                let mut t = tail.lock().await;
                if t.len() == STDERR_TAIL_CAP {
                    t.pop_front();
                }
                t.push_back(line.clone());
            }
            if let Some(cap) = stream_pattern.captures(&line) {
                if let Some(m) = cap.get(1) {
                    let _ = stream_url_tx.send(m.as_str().to_string());
                }
            }
        }
    });
    drop(url_tx);

    // Wait for the listen URL or deadline / child exit, whichever comes first.
    let base_url = tokio::select! {
        biased;
        captured = url_rx.recv() => match captured {
            Some(u) => u,
            None => {
                fail_spawn(&signal_tx, &agent_id, execution_generation, spawn_incarnation_id, fork_from.as_ref(), "child stdio closed before listen URL appeared", pgid).await;
                proxy_claim.shutdown().await;
                let _prune = docker_claim.shutdown_and_reap().await;
                return;
            }
        },
        _ = sleep(LISTEN_URL_DEADLINE) => {
            fail_spawn(&signal_tx, &agent_id, execution_generation, spawn_incarnation_id, fork_from.as_ref(), "listen URL not found before deadline", pgid).await;
            proxy_claim.shutdown().await;
            let _prune = docker_claim.shutdown_and_reap().await;
            return;
        }
        status = child.wait() => {
            let msg = match status {
                Ok(s) => format!("child exited before listen URL: {s}"),
                Err(e) => format!("child wait failed: {e}"),
            };
            fail_spawn(&signal_tx, &agent_id, execution_generation, spawn_incarnation_id, fork_from.as_ref(), &msg, pgid).await;
            proxy_claim.shutdown().await;
            let _prune = docker_claim.shutdown_and_reap().await;
            return;
        }
    };

    tracing::info!(agent = %agent_id, base_url = %base_url, "http supervisor: listen URL captured");
    // Publish it: `ExportAgentSession` reaches opencode's transcript through
    // this URL, and only while the server is still up.
    live_facts.set_http_base_url(&base_url);

    // Health probe.
    let client = match crate::http_timeouts::finite_client(HEALTH_ATTEMPT_TIMEOUT) {
        Ok(client) => client,
        Err(error) => {
            fail_spawn(
                &signal_tx,
                &agent_id,
                execution_generation,
                spawn_incarnation_id,
                fork_from.as_ref(),
                &format!("health probe HTTP client build: {error}"),
                pgid,
            )
            .await;
            proxy_claim.shutdown().await;
            let _prune = docker_claim.shutdown_and_reap().await;
            return;
        }
    };
    let health_url = format!("{}{}", base_url.trim_end_matches('/'), health_path);
    let started = tokio::time::Instant::now();
    let healthy = tokio::time::timeout_at(started + HEALTH_DEADLINE, async { loop {
        match client.get(&health_url).send().await {
            Ok(resp) if resp.status().is_success() => break true,
            Ok(resp) => {
                tracing::debug!(agent = %agent_id, status = %resp.status(), "health probe non-success")
            }
            Err(e) => tracing::debug!(agent = %agent_id, err = %e, "health probe error"),
        }
        sleep(HEALTH_INTERVAL).await;
    } }).await.unwrap_or(false);
    if !healthy {
        fail_spawn(
            &signal_tx,
            &agent_id,
            execution_generation,
            spawn_incarnation_id,
            fork_from.as_ref(),
            "health probe deadline exceeded",
            pgid,
        )
        .await;
        proxy_claim.shutdown().await;
        let _prune = docker_claim.shutdown_and_reap().await;
        return;
    }
    tracing::info!(agent = %agent_id, "http supervisor: health ok");

    // Worktree monitor — runs in both Pty and Http supervisor paths so
    // opencode agents (which delegate the main loop to an HttpProtocol)
    // emit CommitDetected AND WorktreeChanged. Owns its own task;
    // aborted on teardown. This mirrors the inline polling at
    // `agent_supervisor.rs::run_supervisor`'s `git_tick.tick()` arm.
    // `git_backed` first: commit polling happens to be branch-only today, but
    // the non-repo hazard is what makes the check mandatory rather than
    // incidental.
    let mut repository_flush = Some(repository_flush);
    let monitor_task = if git_backed && worktree_name.is_some() {
        let wt_path = worktree_path.clone();
        let base = parent_branch.clone();
        let assigned = worktree_name.clone();
        let opened = crate::blocking::run_blocking(move || {
            let (p, assigned) = wt_path
                .zip(assigned)
                .ok_or_else(|| "worktree monitor has no checkout".to_owned())?;
            WorktreeMonitor::open_on_branch(&p, &assigned, base.as_deref())
                .map(|mon| (p, mon))
                .map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result);
        let opened = match opened {
            Ok(monitor) => Some(monitor),
            Err(error) => {
                signal_tx.report_operation_failure_detached(
                    RuntimeOperation::CommitMonitor,
                    RuntimeFailureScope::execution(
                        &agent_id,
                        execution_generation,
                        spawn_incarnation_id,
                    ),
                    RuntimeFailureCause::GitCommandFailed,
                    error,
                );
                None
            }
        };
        if let (Some((wt_path, mut mon)), Some(flush_rx)) = (opened, repository_flush.take()) {
            mon.attach_snapshots(snapshot_runtime.clone(), snapshot_context);
            let sig = signal_tx.clone();
            let id = agent_id.clone();
            let assigned = worktree_name.clone();
            Some(tokio::spawn(async move {
                run_worktree_monitor(
                    id,
                    execution_generation,
                    spawn_incarnation_id,
                    sig,
                    mon,
                    wt_path,
                    assigned,
                    flush_rx,
                )
                .await;
            }))
        } else {
            None
        }
    } else {
        None
    };
    // No monitor: closing the channel answers every flush request at once.
    drop(repository_flush);

    // Agent inactivity watcher — emits `Signal::AgentInactivityObserved` when
    // `last_activity` (mirrored from `status_tx`) hasn't advanced within
    // `heartbeat_idle`. Mirrors the PTY supervisor at agent_supervisor.rs.
    // Updated by the protocol layer on every SSE event so a Working agent
    // making progress doesn't fire spurious timeouts.
    let heartbeat_task = {
        let sig = signal_tx.clone();
        let id = agent_id.clone();
        let rx = status_tx.subscribe();
        // Only the path: the guard itself stays in this function, so this
        // task's abort cannot unlink a record while opencode is still alive.
        let writer_path = writer_guard.as_ref().map(|g| g.path().to_path_buf());
        tokio::spawn(async move {
            let mut tick =
                tokio::time::interval(std::cmp::min(heartbeat_idle, Duration::from_secs(5)));
            tick.tick().await; // skip immediate first tick
            let mut pending = false;
            let mut ticks: u32 = 0;
            loop {
                tick.tick().await;
                // Refresh the registry heartbeat about once a minute. It is
                // shown to whoever is blocked by this writer and nothing
                // else: death is decided from the pid, so a coarse timestamp
                // costs nothing and a per-tick write would be noise.
                ticks = ticks.wrapping_add(1);
                if ticks.is_multiple_of(12) {
                    if let Some(path) = writer_path.clone() {
                        let _ = crate::blocking::run_blocking(move || {
                            crate::adapter::opencode_auth_registry::touch(&path)
                        })
                        .await;
                    }
                }
                let (last_wall, agent_state) = {
                    let record = rx.borrow();
                    (record.last_activity, record.state.clone())
                };
                let elapsed = std::time::SystemTime::now()
                    .duration_since(last_wall)
                    .unwrap_or(Duration::ZERO);
                if elapsed >= heartbeat_idle {
                    if !pending {
                        let _ = sig
                            .send(Signal::AgentInactivityObserved {
                                agent_id: id.clone(),
                                execution_generation,
                                spawn_incarnation_id,
                                last_activity: last_wall,
                                agent_state,
                            })
                            .await;
                        pending = true;
                    }
                } else {
                    pending = false;
                }
            }
        })
    };

    let terminal_codex_root = codex_root.clone();
    // Either hand off to a protocol or run an idle wait loop.
    let stop_requested = Arc::new(AtomicBool::new(false));
    let mut observed_exit = None;
    let protocol_failed = match adapter.http_protocol() {
        Some(proto) => {
            let protocol_failed = Arc::new(AtomicBool::new(false));
            let protocol_failure = Arc::new(std::sync::Mutex::new(None));
            let ctx = HttpProtocolCtx {
                mcp_readiness: proxy_claim.startup_barrier(),
                agent_id: agent_id.clone(),
                execution_generation,
                adapter_name: adapter.name().to_string(),
                base_url: base_url.clone(),
                spawn_model,
                spawn_effort,
                context_length,
                auto_compact_tokens,
                worktree_path: worktree_path.clone(),
                working_dir,
                scratch_dir,
                resume_session_id,
                session_resume_policy,
                codex_root,
                fork_from,
                cmd_rx,
                signal_tx: signal_tx.clone(),
                status_tx: status_tx.clone(),
                turn_epoch_counter: Arc::new(AtomicU64::new(0)),
                protocol_failed: protocol_failed.clone(),
                stop_requested: stop_requested.clone(),
                protocol_failure: protocol_failure.clone(),
                live_facts: live_facts.clone(),
            };
            let (exit_tx, exit_rx) = tokio::sync::oneshot::channel();
            observed_exit = drive_protocol_until_exit(
                &mut child,
                proto.run_until_exit(ctx, exit_rx),
                exit_tx,
                || signal_tx.stop_resource_refresh(),
            )
            .await;
            if observed_exit.is_none()
                && protocol_failed.load(Ordering::Acquire)
                && !stop_requested.load(Ordering::Acquire)
            {
                emit_protocol_failure(
                    &signal_tx,
                    &status_tx,
                    &agent_id,
                    execution_generation,
                    protocol_failure_error(&protocol_failure),
                )
                .await;
            }
            protocol_failed
        }
        None => {
            idle_wait_loop(
                &agent_id,
                execution_generation,
                &signal_tx,
                &status_tx,
                cmd_rx,
                &mut child,
            )
            .await;
            Arc::new(AtomicBool::new(false))
        }
    };

    drop(resource_refresh_stop);
    // Tear down: stop the monitor, kill the process group, then let the
    // stdio drainer tasks exit on their own when the pipes hit EOF
    // (which happens immediately once the child is reaped). Aborting the
    // drainers can swallow the final unflushed line we want in logs.
    if let Some(task) = monitor_task {
        task.abort();
        let _ = task.await;
    }
    heartbeat_task.abort();
    let _ = heartbeat_task.await;
    let shutdown_outcome = if let Some(status) = observed_exit {
        let (code, signal) = exit_code_and_signal(&status);
        kill_pgroup_async(pgid).await;
        if stop_requested.load(Ordering::Acquire) {
            ShutdownOutcome::Stopped { code, signal }
        } else {
            ShutdownOutcome::Crashed { code, signal }
        }
    } else {
        shutdown_child(pgid, &mut child).await
    };
    let _ = stdout_drainer.await;
    let _ = stderr_drainer.await;
    if adapter.name() == "codex" {
        if let (Some(generation), Some(root)) = (execution_generation, terminal_codex_root) {
            if let Err(error) = signal_tx
                .final_codex_readiness(&agent_id, generation, root)
                .await
            {
                tracing::error!(agent = %agent_id, %error, "codex terminal readiness check failed closed");
            }
        }
    }
    let protocol_failed = protocol_failed.load(Ordering::Acquire);
    let (exit_reason, exit_code, signal_str) = match shutdown_outcome {
        ShutdownOutcome::Crashed { code, signal } => (
            if stop_requested.load(Ordering::Acquire) {
                ExitReason::Stopped
            } else {
                ExitReason::Error
            },
            code,
            signal,
        ),
        _ if protocol_failed && !stop_requested.load(Ordering::Acquire) => {
            (ExitReason::Error, None, None)
        }
        ShutdownOutcome::Stopped { code, signal } => (ExitReason::Stopped, code, signal),
    };
    snapshot_runtime
        .capture_final_snapshot(
            &agent_id.0,
            execution_generation,
            spawn_incarnation_id,
            worktree_path.as_deref(),
        )
        .await;
    // Tear down the MCP proxy before emitting AgentExited.
    proxy_claim.shutdown().await;
    let _prune = docker_claim.shutdown_and_reap().await;
    let _ = signal_tx
        .send(Signal::AgentExited {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            exit_code,
            signal: signal_str,
            exit_reason,
        })
        .await;
}

/// Maximum time for protocol-local signal flushes after child exit.
const PROTOCOL_EXIT_FLUSH_TIMEOUT: Duration = Duration::from_millis(500);

/// Child death wins over a simultaneous protocol failure. Notify the protocol
/// to cancel provider I/O and flush local state, retaining the child's status
/// even if cleanup times out.
async fn drive_protocol_until_exit(
    child: &mut Child,
    protocol: impl std::future::Future<Output = ()>,
    child_exited: tokio::sync::oneshot::Sender<()>,
    stop_resource_refresh: impl FnOnce(),
) -> Option<std::process::ExitStatus> {
    tokio::pin!(protocol);
    tokio::select! {
        biased;
        status = child.wait() => {
            stop_resource_refresh();
            let _ = child_exited.send(());
            if tokio::time::timeout(PROTOCOL_EXIT_FLUSH_TIMEOUT, &mut protocol).await.is_err() {
                tracing::warn!("HTTP protocol local exit flush timed out");
            }
            status.ok()
        },
        () = &mut protocol => {
            stop_resource_refresh();
            child.try_wait().ok().flatten()
        },
    }
}

fn protocol_failure_error(slot: &std::sync::Mutex<Option<AgentError>>) -> AgentError {
    slot.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take()
        .unwrap_or_else(|| AgentError::kind_only(AgentErrorKind::Network))
}

async fn idle_wait_loop(
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    signal_tx: &SignalSender,
    status_tx: &watch::Sender<AgentRecord>,
    mut cmd_rx: mpsc::UnboundedReceiver<SupervisorMsg>,
    child: &mut Child,
) {
    emit_state(
        signal_tx,
        status_tx,
        agent_id,
        execution_generation,
        AgentState::Idle,
    )
    .await;
    loop {
        tokio::select! {
            msg = cmd_rx.recv() => match msg {
                Some(SupervisorMsg::Stop { reason }) => {
                    signal_tx.stop_resource_refresh();
                    tracing::info!(agent = %agent_id, ?reason, "http idle: stop received");
                    break;
                }
                // Dropping the reply channel would surface as "supervisor
                // stopped" — answer explicitly so the operator sees the real
                // reason: this adapter has no protocol driver.
                Some(SupervisorMsg::Compact { reply }) => {
                    let _ = reply.send(Err(
                        "this adapter does not support compaction".to_string()
                    ));
                }
                Some(other) => {
                    tracing::warn!(agent = %agent_id, "http idle: ignoring {other:?}");
                }
                None => {
                    tracing::info!(agent = %agent_id, "http idle: cmd channel closed");
                    break;
                }
            },
            status = child.wait() => {
                match status {
                    Ok(s) => tracing::warn!(agent = %agent_id, code = ?s.code(), "http idle: child exited unexpectedly"),
                    Err(e) => tracing::warn!(agent = %agent_id, err = %e, "http idle: child wait error"),
                }
                break;
            }
        }
    }
}

/// Protocol shutdown publishes distinct provider failures once.
async fn emit_protocol_failure(
    signal_tx: &SignalSender,
    status_tx: &watch::Sender<AgentRecord>,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    error: AgentError,
) {
    let next = AgentState::Errored(error);
    if !status_tx.borrow().state.same_reportable_state(&next) {
        emit_state(signal_tx, status_tx, agent_id, execution_generation, next).await;
    }
}

async fn emit_state(
    signal_tx: &SignalSender,
    status_tx: &watch::Sender<AgentRecord>,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    new_state: AgentState,
) {
    let _ = signal_tx
        .send(Signal::AgentStateChanged {
            agent_id: agent_id.clone(),
            execution_generation,
            new_state: new_state.clone(),
            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
            turn_epoch: Some(crate::engine::signal_identity(status_tx).1),
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        })
        .await;
    status_tx.send_modify(|rec| {
        rec.state = new_state;
        rec.last_activity = std::time::SystemTime::now();
    });
}

async fn fail_spawn(
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    fork_from: Option<&ForkSource>,
    error: &str,
    pgid: i32,
) {
    tracing::error!(agent = %agent_id, "{error}");
    signal_tx.stop_resource_refresh();
    kill_pgroup_async(pgid).await;
    signal_tx
        .snapshots
        .capture_final_snapshot(
            &agent_id.0,
            execution_generation,
            spawn_incarnation_id,
            None,
        )
        .await;
    let _ = signal_tx
        .send(Signal::SpawnFailed {
            failed_repo_url: None,
            error_class: Some(crate::types::ErrorClass::Permanent),
            agent_id: agent_id.clone(),
            execution_generation,
            spawn_incarnation_id,
            error: error.to_string(),
        })
        .await;
    if let Some(fork) = fork_from {
        let _ = signal_tx
            .send(Signal::ForkContextFailed {
                agent_id: agent_id.clone(),
                attempt_id: fork.attempt_id.clone(),
                error: error.to_string(),
            })
            .await;
    }
}

enum ShutdownOutcome {
    /// Process group was reaped after Stop / protocol return.
    Stopped {
        code: Option<i32>,
        signal: Option<String>,
    },
    /// Child exited before we asked it to. Spec §3 ("Force stop / crash"):
    /// emit `AgentExited` with the actual observed `exit_code`/`signal`.
    Crashed {
        code: Option<i32>,
        signal: Option<String>,
    },
}

async fn shutdown_child(pgid: i32, child: &mut Child) -> ShutdownOutcome {
    // opencode is a Node launcher that forks a Bun worker into the same
    // process group (spec §3). The Node launcher exits quickly on SIGTERM
    // but the Bun worker may still be flushing. After we observe the
    // launcher's exit via `child.wait()`, we ALWAYS follow up with
    // `SIGKILL -pgid` so the worker can't outlive the supervisor.
    // Without this sweep, every graceful stop leaks a Bun process.
    //
    // PID-reuse safety: a `kill(-pgid, ...)` call between `child.wait()`
    // reaping the leader and the sweep firing is safe as long as the
    // pgroup still has at least one member. The Linux/macOS kernel keeps
    // the pgroup struct alive — and the pgid integer reserved — while
    // any process is in it. Since the Bun worker is in the group and
    // hasn't been signaled yet, pgid is bound to OUR group at sweep time;
    // it can't be racily reassigned to a brand-new pgroup with the same
    // integer id.

    if let Ok(Some(status)) = child.try_wait() {
        let (code, signal) = exit_code_and_signal(&status);
        let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
        return ShutdownOutcome::Crashed { code, signal };
    }

    // SIGTERM to the whole group.
    if !send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGTERM) {
        // pgroup gone — try the direct child as a fallback then bail.
        let _ = child.start_kill();
        let final_status = crate::dev_server::reap_stopped_child(child, pgid).await;
        let (code, signal) = final_status
            .as_ref()
            .map(exit_code_and_signal)
            .unwrap_or((None, None));
        return ShutdownOutcome::Stopped { code, signal };
    }
    let outcome = match timeout(SIGTERM_GRACE, child.wait()).await {
        Ok(Ok(status)) => {
            let (code, signal) = exit_code_and_signal(&status);
            ShutdownOutcome::Stopped { code, signal }
        }
        Ok(Err(_)) => ShutdownOutcome::Stopped {
            code: None,
            signal: None,
        },
        Err(_) => {
            let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
            let final_status = crate::dev_server::reap_stopped_child(child, pgid).await;
            let (code, signal) = final_status
                .as_ref()
                .map(exit_code_and_signal)
                .unwrap_or((None, Some("SIGKILL".to_string())));
            ShutdownOutcome::Stopped { code, signal }
        }
    };
    // Final sweep: SIGKILL the pgroup so any worker that survived the
    // launcher's graceful exit is reaped. Best-effort; ESRCH (pgroup
    // empty) is fine.
    let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
    outcome
}

pub(crate) fn kill_pgroup(pgid: i32) {
    let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGTERM);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
    });
}

#[cfg(test)]
tokio::task_local! {
    static TEARDOWN_GRACE: std::cell::RefCell<Option<tokio::sync::oneshot::Sender<()>>>;
}

async fn kill_pgroup_async(pgid: i32) {
    let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGTERM);
    // Fatal-path teardown allows a short grace before the final sweep.
    let grace = tokio::time::sleep(Duration::from_millis(200));
    tokio::pin!(grace);
    #[cfg(test)]
    if let Ok(Some(entered)) = TEARDOWN_GRACE.try_with(|slot| slot.borrow_mut().take()) {
        // The barrier observes a registered timer before the test advances it.
        assert!(futures_util::poll!(grace.as_mut()).is_pending());
        let _ = entered.send(());
    }
    grace.await;
    let _ = send_pgroup_signal(pgid, nix::sys::signal::Signal::SIGKILL);
}

fn send_pgroup_signal(pgid: i32, sig: nix::sys::signal::Signal) -> bool {
    use nix::sys::signal::kill;
    use nix::unistd::Pid;
    kill(Pid::from_raw(-pgid), sig).is_ok()
}

/// Whether a send already read off the command channel waits in
/// `buffered_commands`. The session loop admits it next, so it is held input
/// like any queued one.
pub fn buffers_input(buffered_commands: &VecDeque<SupervisorMsg>) -> bool {
    buffered_commands
        .iter()
        .any(|message| matches!(message, SupervisorMsg::Input { .. }))
}

/// Spawn the child as its own process-group leader (via `setsid`), with
/// stdout/stderr piped and stdin null. Returns `(child, pgid)` — `pgid == pid`
/// because the child is the session/group leader. `sandbox` is the agent's
/// Landlock domain.
pub fn spawn_http_child(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &[(String, crate::kbs::SecretString)],
    sandbox: &crate::sandbox::Restriction,
) -> std::io::Result<(Child, i32)> {
    let mut cmd = Command::new(program);
    cmd.env_clear()
        .envs(crate::agent_env::agent_base_env(&[]))
        .env_remove("UNC_AGENT_TMP_DIR")
        .env_remove("UNC_ARTIFACTS_DIR");
    cmd.args(args)
        .current_dir(cwd)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .stdin(std::process::Stdio::null());
    for (k, v) in env {
        cmd.env(k, v);
    }
    // SAFETY: setsid is async-signal-safe and we don't touch the parent's state.
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }
    crate::priority::Tier::Harness.apply_tokio(&mut cmd);
    sandbox.apply_tokio(&mut cmd);
    let child = cmd.spawn()?;
    let pid = child
        .id()
        .ok_or_else(|| std::io::Error::other("spawned child has no pid"))? as i32;
    Ok((child, pid))
}

/// Polling loop for a single worktree: emits `CommitDetected` on new
/// commits and `WorktreeChanged` on dirty/untracked changes. Mirrors the
/// `git_tick.tick()` arm of `agent_supervisor::run_supervisor` so HTTP
/// agents see the same wire vocabulary as PTY agents.
#[allow(clippy::too_many_arguments)]
async fn run_worktree_monitor(
    agent_id: AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    signal_tx: SignalSender,
    mut mon: WorktreeMonitor,
    worktree_path: PathBuf,
    assigned_branch: Option<String>,
    flush_rx: mpsc::UnboundedReceiver<RepositoryFlushReply>,
) {
    // The first observation waits a whole period so the worktree settles
    // first. The PTY path doesn't need this because it shares the tick with
    // other select branches.
    let period = WorktreeMonitor::poll_interval();
    let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut prev_diff_hash: u64 = 0;
    let mut flush_rx = Some(flush_rx);
    // Waiters of an observation whose commit poll failed: that poll reported
    // nothing and kept its cursor, so they wait for the next one.
    let mut carried: Vec<RepositoryFlushReply> = Vec::new();

    loop {
        // A flush request skips the wait for the tick. This loop is
        // sequential, so a request that arrives mid-observation stays queued
        // and forces the next one: an observation that may have read HEAD
        // before the request never answers it.
        let mut waiters = std::mem::take(&mut carried);
        tokio::select! {
            _ = tick.tick() => {}
            request = next_repository_flush(&mut flush_rx) => match request {
                Some(reply) => waiters.push(reply),
                None => {
                    flush_rx = None;
                    carried = waiters;
                    continue;
                }
            },
        }
        if let Some(rx) = flush_rx.as_mut() {
            while let Ok(reply) = rx.try_recv() {
                waiters.push(reply);
            }
        }

        let wt = worktree_path.clone();
        let assigned = assigned_branch.clone();
        for waiter in &waiters {
            waiter.observation_started();
        }
        let job_started = std::time::Instant::now();
        let result = crate::timing::with_overrun_diagnostic(
            "http supervisor git observation",
            &agent_id.0,
            super::agent_supervisor::MONITOR_OBSERVATION_OVERRUN,
            crate::blocking::global_executor().run_timed(move || {
                let mut phases = ObservationPhases::default();
                let started = std::time::Instant::now();
                mon.observe_snapshot();
                phases.snapshot = started.elapsed();
                let commits = mon.poll();
                phases.poll = started.elapsed() - phases.snapshot;
                let observation = if crate::worktree::monitor::is_history_op_in_progress(&wt) {
                    None
                } else {
                    Some(crate::worktree::monitor::observe_dirty_worktree(
                        &wt,
                        assigned.as_deref(),
                        |p| !is_internal_path(p),
                        crate::worktree::monitor::MAX_WORKTREE_CHANGED_FILES,
                    ))
                };
                phases.dirty = started.elapsed() - phases.snapshot - phases.poll;
                (mon, commits, observation, phases)
            }),
        )
        .await;
        for waiter in &waiters {
            waiter.observation_finished();
        }
        let Ok(((returned_mon, commits, observation, phases), timing)) = result else {
            signal_tx.report_operation_failure_detached(
                RuntimeOperation::CommitMonitor,
                RuntimeFailureScope::execution(
                    &agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                ),
                RuntimeFailureCause::Unknown,
                "worktree observation worker failed; commit monitoring stopped",
            );
            break;
        };
        warn_if_observation_slow(
            &agent_id,
            job_started.elapsed(),
            &phases,
            &timing,
            waiters.len(),
        );
        mon = returned_mon;
        // 1. Commit polling.
        // One signal per commit the poll saw, oldest first: a rebase or a fast
        // series moves HEAD by more than one commit between ticks, and
        // reporting only the tip loses the rest.
        let commit_poll_failed = commits.is_err();
        match commits {
            Ok(commits) => {
                for (sha, branch, message, changed_files, patch_id) in commits {
                    let _ = signal_tx
                        .send(Signal::CommitDetected {
                            agent_id: agent_id.clone(),
                            execution_generation,
                            spawn_incarnation_id,
                            observed_at: std::time::SystemTime::now(),
                            sha,
                            branch,
                            message,
                            changed_files,

                            patch_id,
                        })
                        .await;
                }
            }
            Err(e) => {
                tracing::debug!(agent = %agent_id, err = %e, "worktree commit poll error");
            }
        }

        // 2. Uncommitted tracked + untracked files relative to HEAD, plus
        // where the assigned branch ref points. Committed diffs are carried
        // separately by the CommitDetected signal above. Same shared
        // observation the PTY supervisor polls — see `WorktreeObservation`
        // for why the assigned ref is in the fingerprint and `HEAD` is not.
        //
        // Skipped wholesale while a git history-replay operation is in flight
        // (rebase, merge, cherry-pick, revert). This is the other half of the
        // pair with `agent_supervisor.rs::run_supervisor`'s `git_tick` arm.
        // Conflict markers flap the dirty set, and the replay walks HEAD, and
        // with it the assigned ref, commit by commit. Every intermediate state
        // would emit, and each emission invalidates a submitted Result on a ref
        // position the agent never promised, then says nothing at all when the
        // operation lands back where it started. `prev_diff_hash` stays
        // untouched, so the first tick after the op settles compares the final
        // state against the last stable one: one signal if it moved, silence if
        // it did not.
        //
        // Commit polling above carries its own copy of this check, inside
        // `WorktreeMonitor::poll`, where it sits between two HEAD reads. A
        // check out here would leave a window for the marker to appear
        // between the check and the read.
        if commit_poll_failed {
            carried = waiters;
            waiters = Vec::new();
        }
        let Some(observation) = observation else {
            answer_repository_flush(&signal_tx, waiters);
            continue;
        };

        let current_hash = observation.fingerprint();
        if current_hash != prev_diff_hash {
            prev_diff_hash = current_hash;
            let dirty = observation.dirty();
            // Attributed via the per-agent span; deduped by prev_diff_hash.
            if observation.summary_only {
                tracing::info!(
                    files = observation.changed_files.len(),
                    "WorktreeChanged: file list truncated at the count cap"
                );
            }
            let _ = signal_tx
                .send(Signal::WorktreeChanged {
                    agent_id: agent_id.clone(),
                    execution_generation,
                    spawn_incarnation_id,
                    observed_at: std::time::SystemTime::now(),
                    dirty,
                    changed_files: observation.changed_files,
                    summary_only: observation.summary_only,
                    assigned_branch: observation.assigned_branch,
                    assigned_branch_head: observation.assigned_branch_head,
                })
                .await;
        }
        // Every signal this observation produced is queued on `signal_tx`
        // above, so the barrier lands after all of them.
        answer_repository_flush(&signal_tx, waiters);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Signal;

    #[tokio::test]
    async fn agent_env_http_excludes_runtime_secret_and_preserves_allowlist() {
        const NAME: &str = "UNC_TEST_HTTP_HOST_SECRET_1202";
        std::env::set_var(NAME, "host-secret");
        let script = format!("test -z \"${{{NAME}+set}}\" && test -n \"$PATH\" && test -n \"$HOME\" && printf allowlist-present");
        let (child, _) = spawn_http_child(
            "/bin/sh",
            &["-c".into(), script],
            Path::new("/tmp"),
            &[],
            &crate::sandbox::Restriction::None,
        )
        .unwrap();
        std::env::remove_var(NAME);
        let output = child.wait_with_output().await.unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"allowlist-present");
    }

    #[test]
    fn protocol_failure_reports_the_recorded_cause_or_network() {
        let slot = std::sync::Mutex::new(None);
        assert_eq!(protocol_failure_error(&slot).kind, AgentErrorKind::Network);
        *slot.lock().unwrap() = Some(crate::adapter::error_classify::session_rejected(
            "thread/resume rejected complete persisted snapshot for t; reset required",
        ));
        let error = protocol_failure_error(&slot);
        assert_eq!(error.kind, AgentErrorKind::Unknown);
        assert!(error.message.unwrap().contains("reset required"));
    }

    #[tokio::test]
    async fn protocol_exit_does_not_duplicate_an_auth_failure_but_reports_changed_state() {
        let agent_id = AgentId::new("auth-exit");
        let signal_tx = SignalSender::new(16);
        let mut signals = signal_tx.subscribe();
        let (status_tx, _) = watch::channel(AgentRecord {
            id: agent_id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "codex".into(),
            state: AgentState::Starting,
            pid: None,
            worktree_name: None,
            worktree_path: None,
            last_activity: std::time::SystemTime::now(),
        });
        let auth = AgentError {
            kind: AgentErrorKind::AuthFailure,
            provider_code: Some("unauthorized".into()),
            message: Some("sign in".into()),
        };
        emit_state(
            &signal_tx,
            &status_tx,
            &agent_id,
            None,
            AgentState::Errored(auth.clone()),
        )
        .await;
        emit_protocol_failure(&signal_tx, &status_tx, &agent_id, None, auth.clone()).await;
        let mut reworded = auth;
        reworded.message = Some("still not signed in".into());
        emit_protocol_failure(&signal_tx, &status_tx, &agent_id, None, reworded).await;
        assert!(
            matches!(signals.try_recv().unwrap(), Signal::AgentStateChanged { new_state: AgentState::Errored(error), .. } if error.kind == AgentErrorKind::AuthFailure)
        );
        assert!(
            signals.try_recv().is_err(),
            "protocol exit must not duplicate the same failure"
        );
        emit_protocol_failure(
            &signal_tx,
            &status_tx,
            &agent_id,
            None,
            AgentError::kind_only(AgentErrorKind::Network),
        )
        .await;
        assert!(
            matches!(signals.try_recv().unwrap(), Signal::AgentStateChanged { new_state: AgentState::Errored(error), .. } if error.kind == AgentErrorKind::Network)
        );
    }

    struct ServerAbort(tokio::task::AbortHandle);
    impl Drop for ServerAbort {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    #[tokio::test]
    async fn child_exit_wins_a_ready_protocol_and_keeps_status() {
        for script in ["exit 23", "kill -KILL $$"] {
            let mut child = Command::new("/bin/bash")
                .args(["-c", script])
                .spawn()
                .unwrap();
            child.wait().await.unwrap();
            let flushed = AtomicBool::new(false);
            let refresh_stopped = AtomicBool::new(false);
            let (exit_tx, exit_rx) = tokio::sync::oneshot::channel();
            let status = drive_protocol_until_exit(
                &mut child,
                async {
                    exit_rx.await.unwrap();
                    assert!(refresh_stopped.load(Ordering::SeqCst));
                    flushed.store(true, Ordering::SeqCst);
                },
                exit_tx,
                || refresh_stopped.store(true, Ordering::SeqCst),
            )
            .await
            .unwrap();
            assert!(flushed.load(Ordering::SeqCst));
            let (code, signal) = exit_code_and_signal(&status);
            if script == "exit 23" {
                assert_eq!(code, Some(23));
                assert_eq!(signal, None);
            } else {
                assert_eq!(code, None);
                assert_eq!(signal.as_deref(), Some("SIGKILL"));
            }
        }
    }

    #[tokio::test]
    async fn protocol_failure_with_a_live_child_has_no_observed_exit() {
        let mut child = Command::new("/bin/sleep").arg("300").spawn().unwrap();
        let mut refresh_stopped = false;
        assert!(drive_protocol_until_exit(
            &mut child,
            async {},
            tokio::sync::oneshot::channel().0,
            || refresh_stopped = true
        )
        .await
        .is_none());
        assert!(refresh_stopped);
        child.kill().await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn child_exit_flush_timeout_keeps_real_status() {
        let mut child = Command::new("/bin/bash")
            .args(["-c", "exit 23"])
            .spawn()
            .unwrap();
        child.wait().await.unwrap();
        let (exit_tx, exit_rx) = tokio::sync::oneshot::channel();
        let started = tokio::time::Instant::now();
        let status = drive_protocol_until_exit(
            &mut child,
            async {
                exit_rx.await.unwrap();
                std::future::pending::<()>().await;
            },
            exit_tx,
            || {},
        )
        .await
        .unwrap();
        assert_eq!(status.code(), Some(23));
        assert_eq!(started.elapsed(), PROTOCOL_EXIT_FLUSH_TIMEOUT);
    }

    struct StreamLease(
        Arc<std::sync::atomic::AtomicUsize>,
        Arc<tokio::sync::Notify>,
    );
    impl Drop for StreamLease {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
            self.1.notify_one();
        }
    }

    /// The real OpenCode protocol and outer HTTP supervisor run against a
    /// local HTTP/SSE server. A separate shell process owns the exit status.
    async fn supervised_opencode_exit(stop: bool, kill: bool) {
        crate::test_clock::frozen(supervised_opencode_exit_with_clock(stop, kill)).await;
    }

    async fn supervised_opencode_exit_with_clock(stop: bool, kill: bool) {
        use axum::response::sse::{Event, Sse};
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("opencode-command-policy.json"), "[]").unwrap();
        let gate = dir.path().join("exit-gate");
        let streams = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let stream_count = streams.clone();
        let stream_released = Arc::new(tokio::sync::Notify::new());
        let released = stream_released.clone();
        let (event_tx, event_rx) = mpsc::unbounded_channel::<serde_json::Value>();
        event_tx
            .send(json!({"type":"server.heartbeat","properties":{}}))
            .unwrap();
        let event_rx = Arc::new(std::sync::Mutex::new(Some(event_rx)));
        let provider_shutdown_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let abort_calls = provider_shutdown_calls.clone();
        let dispose_calls = provider_shutdown_calls.clone();
        let dispose_gate = gate.clone();
        let routes = Router::new()
            .route("/health", get(|| async { "ok" }))
            .route(
                "/mcp",
                get(|| async { Json(json!({"unc":{"status":"connected"}})) }),
            )
            .route(
                "/session",
                post(|| async { Json(json!({"id":"session-1"})) }),
            )
            .route(
                "/session/session-1/abort",
                post(move || {
                    let calls = abort_calls.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        axum::http::StatusCode::NO_CONTENT
                    }
                }),
            )
            .route(
                "/instance/dispose",
                post(move || {
                    let gate = dispose_gate.clone();
                    let calls = dispose_calls.clone();
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        std::fs::write(gate, "exit").unwrap();
                        // The process exits while the protocol still awaits this response.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        axum::http::StatusCode::NO_CONTENT
                    }
                }),
            )
            .route(
                "/global/event",
                get(move || {
                    let count = stream_count.clone();
                    let released = released.clone();
                    let events = event_rx.lock().unwrap().take().unwrap();
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        Sse::new(futures_util::stream::unfold(
                            (StreamLease(count, released), events),
                            |(lease, mut events)| async move {
                                let event = events.recv().await?;
                                Some((
                                    Ok::<_, std::convert::Infallible>(
                                        Event::default().data(json!({"payload":event}).to_string()),
                                    ),
                                    (lease, events),
                                ))
                            },
                        ))
                        .keep_alive(
                            axum::response::sse::KeepAlive::new()
                                .interval(Duration::from_millis(25)),
                        )
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, routes).await.unwrap();
        });
        let _server_abort = ServerAbort(server.abort_handle());
        let script="printf 'opencode server listening on %s\\n' \"$TEST_URL\"; sleep 300 & while [ ! -f \"$TEST_GATE\" ]; do sleep 0.01; done; if [ \"$TEST_KILL\" = yes ]; then kill -KILL $$; fi; exit 23";
        let (child, pgid) = spawn_http_child(
            "/bin/bash",
            &["-c".into(), script.into()],
            dir.path(),
            &[
                ("TEST_URL".into(), base.into()),
                ("TEST_GATE".into(), gate.display().to_string().into()),
                ("TEST_KILL".into(), if kill { "yes" } else { "no" }.into()),
            ],
            &crate::sandbox::Restriction::None,
        )
        .unwrap();
        let id = AgentId::new("http-exit-test");
        let signal_tx = SignalSender::new(128);
        let mut signals = signal_tx.subscribe();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (status_tx, mut status_rx) = watch::channel(AgentRecord {
            id: id.clone(),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: vec![],
            delivery_dispositions: vec![],
            adapter: "opencode".into(),
            state: AgentState::Starting,
            pid: child.id(),
            worktree_name: None,
            worktree_path: None,
            last_activity: std::time::SystemTime::now(),
        });
        let proxy = McpProxyClaim::capture(
            Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
            id.clone(),
        )
        .await;
        let (grace_tx, grace_rx) = tokio::sync::oneshot::channel();
        let supervisor = tokio::spawn(TEARDOWN_GRACE.scope(
            std::cell::RefCell::new(Some(grace_tx)),
            run_http_supervisor(
                id,
                None,
                None,
                Arc::new(crate::adapter::OpenCodeAdapter),
                child,
                pgid,
                "default".into(),
                None,
                None,
                300_000,
                cmd_rx,
                signal_tx,
                status_tx,
                Duration::from_secs(3600),
                None,
                false,
                None,
                None,
                None,
                dir.path().into(),
                dir.path().into(),
                None,
                crate::types::SessionResumePolicy::Required,
                None,
                None,
                r"opencode server listening on (http://[\d.]+:\d+)",
                "/health",
                proxy,
                crate::docker::DockerClaim::none(),
                Arc::new(LiveSessionFacts::default()),
                None,
                mpsc::unbounded_channel().1,
            ),
        ));
        let mut seen = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let signal = signals.recv().await.unwrap();
                let ready = matches!(
                    signal,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                );
                seen.push(signal);
                if ready {
                    break;
                }
            }
        })
        .await
        .unwrap();
        if stop {
            cmd_tx.send(SupervisorMsg::Stop { reason: None }).unwrap();
        } else {
            // Each event updates status synchronously before the protocol
            // parks again. Feed one at a time so child exit happens with the
            // final delta inside its 250ms window and tokens still throttled.
            for event in [
                json!({"type":"session.status","properties":{"sessionID":"session-1","status":{"type":"busy"}}}),
                json!({"type":"message.part.updated","properties":{"sessionID":"session-1","part":{"id":"task-part","type":"tool","tool":"task","state":{"status":"running","input":{"subagent_type":"explore","description":"inspect"},"metadata":{"sessionId":"child-1"}}}}}),
                json!({"type":"message.updated","properties":{"sessionID":"child-1","info":{"id":"child-msg","sessionID":"child-1","role":"assistant","finish":null}}}),
                json!({"type":"message.part.updated","properties":{"sessionID":"child-1","part":{"id":"child-text","sessionID":"child-1","messageID":"child-msg","type":"text","text":""}}}),
                json!({"type":"message.part.delta","properties":{"sessionID":"child-1","messageID":"child-msg","partID":"child-text","field":"text","delta":"child partial"}}),
                json!({"type":"session.updated","properties":{"info":{"id":"session-1","tokens":{"input":10,"output":1}}}}),
                json!({"type":"session.updated","properties":{"info":{"id":"session-1","tokens":{"input":50,"output":2}}}}),
                json!({"type":"message.updated","properties":{"sessionID":"session-1","info":{"id":"msg-1","sessionID":"session-1","role":"assistant","finish":null}}}),
                json!({"type":"message.part.updated","properties":{"sessionID":"session-1","part":{"id":"msg-1-text","sessionID":"session-1","messageID":"msg-1","type":"text","text":""}}}),
                json!({"type":"message.part.delta","properties":{"sessionID":"session-1","messageID":"msg-1","partID":"msg-1-text","field":"text","delta":"buffered partial"}}),
            ] {
                status_rx.borrow_and_update();
                event_tx.send(event).unwrap();
                tokio::time::timeout(Duration::from_secs(2), status_rx.changed())
                    .await
                    .unwrap()
                    .unwrap();
            }
            while let Ok(signal) = signals.try_recv() {
                seen.push(signal);
            }
            assert!(seen.iter().any(
                |s| matches!(s, Signal::TokenUsage { usage, .. } if usage.input_tokens == 10)
            ));
            assert!(!seen.iter().any(
                |s| matches!(s, Signal::TokenUsage { usage, .. } if usage.input_tokens == 50)
            ));
            assert!(!seen.iter().any(|s| matches!(
                s,
                Signal::AgentResponseDelta { .. } | Signal::SubagentMessage { .. }
            )));
            std::fs::write(&gate, "exit").unwrap();
        }
        grace_rx
            .await
            .expect("process-group teardown reached its grace timer");
        tokio::time::advance(Duration::from_millis(400)).await;
        tokio::time::timeout(Duration::from_secs(10), supervisor)
            .await
            .unwrap()
            .unwrap();
        while let Ok(signal) = signals.try_recv() {
            seen.push(signal);
        }
        assert!(
            !seen.iter().any(|s| matches!(
                s,
                Signal::AgentStateChanged {
                    new_state: AgentState::Errored(_),
                    ..
                }
            )),
            "{seen:?}"
        );
        let exits: Vec<_> = seen
            .iter()
            .filter_map(|s| match s {
                Signal::AgentExited {
                    exit_code,
                    signal,
                    exit_reason,
                    ..
                } => Some((exit_code, signal, exit_reason)),
                _ => None,
            })
            .collect();
        if !stop {
            let exit_at = seen
                .iter()
                .position(|s| matches!(s, Signal::AgentExited { .. }))
                .unwrap();
            let delta_at = seen.iter().position(|s| matches!(s, Signal::AgentResponseDelta { delta, .. } if delta == "buffered partial")).expect("buffered delta flushed");
            let tokens_at = seen.iter().position(|s| matches!(s, Signal::TokenUsage { usage, .. } if usage.input_tokens == 50 && usage.output_tokens == 2)).expect("pending usage flushed");
            let child_at = seen.iter().position(|s| matches!(s, Signal::SubagentMessage { response, .. } if response.as_deref() == Some("child partial"))).expect("pending subagent finalized");
            assert!(
                delta_at < tokens_at && tokens_at < exit_at && child_at < exit_at,
                "{seen:?}"
            );
            assert_eq!(provider_shutdown_calls.load(Ordering::SeqCst), 0);
        }
        assert_eq!(exits.len(), 1);
        assert_eq!(*exits[0].0, if kill { None } else { Some(23) });
        assert_eq!(
            exits[0].1.as_deref(),
            if kill { Some("SIGKILL") } else { None }
        );
        assert_eq!(
            *exits[0].2,
            if stop {
                ExitReason::Stopped
            } else {
                ExitReason::Error
            }
        );
        // Signal delivery completes before the kernel schedules every group member's exit.
        while crate::engine::process_tree::process_group_has_running_members(pgid as u32) {
            tokio::task::yield_now().await;
        }
        assert!(!crate::engine::process_tree::process_group_has_running_members(pgid as u32));
        tokio::time::timeout(Duration::from_secs(2), async {
            while streams.load(Ordering::SeqCst) != 0 {
                stream_released.notified().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn opencode_child_crash_reports_real_code_without_network_error() {
        supervised_opencode_exit(false, false).await;
        supervised_opencode_exit(false, true).await;
    }

    #[tokio::test]
    async fn opencode_child_exit_during_graceful_stop_reports_stopped() {
        supervised_opencode_exit(true, false).await;
    }

    fn git(args: &[&str], cwd: &Path) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// `git` for the invocations that are SUPPOSED to fail: a merge that stops
    /// on a conflict exits non-zero and leaves the operation half-applied,
    /// which is the state under test.
    fn git_may_fail(args: &[&str], cwd: &Path) {
        let _ = std::process::Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(args)
            .output()
            .unwrap();
    }

    /// A `run_worktree_monitor` whose observations the test triggers. Run
    /// it under `test_clock::frozen`: the poll tick never fires, so every
    /// observation is one `observe` asked for.
    fn spawn_observed_monitor(
        wt: &Path,
        branch: &str,
    ) -> (
        tokio::sync::broadcast::Receiver<Signal>,
        mpsc::UnboundedSender<RepositoryFlushReply>,
        tokio::task::JoinHandle<()>,
    ) {
        let signal_tx = SignalSender::new(64);
        let rx = signal_tx.subscribe();
        let (flush, flush_rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(run_worktree_monitor(
            AgentId::new("http-1"),
            Some(3),
            Some(uuid::Uuid::new_v4()),
            signal_tx,
            WorktreeMonitor::open_on_branch(wt, branch, None).unwrap(),
            wt.to_path_buf(),
            Some(branch.to_string()),
            flush_rx,
        ));
        (rx, flush, task)
    }

    /// Run one observation. A flush request skips the tick wait, and its
    /// answer comes after that observation's signals are sent.
    async fn observe(flush: &mpsc::UnboundedSender<RepositoryFlushReply>) {
        let (reply, answer) = tokio::sync::oneshot::channel();
        flush.send(RepositoryFlushReply::new(reply).0).unwrap();
        answer.await.expect("the monitor answers the flush");
    }

    /// `(assigned_branch, assigned_branch_head)` of every `WorktreeChanged`
    /// sent so far and not yet taken.
    fn worktree_changes(
        rx: &mut tokio::sync::broadcast::Receiver<Signal>,
    ) -> Vec<(Option<String>, Option<String>)> {
        let mut changes = Vec::new();
        loop {
            match rx.try_recv() {
                Ok(Signal::WorktreeChanged {
                    assigned_branch,
                    assigned_branch_head,
                    ..
                }) => changes.push((assigned_branch, assigned_branch_head)),
                Ok(_) => continue,
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => return changes,
                // Lagged loses signals and closed means the monitor died;
                // neither can prove what was or was not emitted.
                Err(e) => panic!("signal stream unusable: {e}"),
            }
        }
    }

    fn change(branch: &str, head: &str) -> (Option<String>, Option<String>) {
        (Some(branch.to_string()), Some(head.to_string()))
    }

    /// The HTTP path is a second producer of `WorktreeChanged`, and a Result
    /// frozen under an HTTP agent is invalidated by the same rule. A ref move
    /// that leaves the checkout and the dirty set untouched has to reach the
    /// control plane from here too.
    #[tokio::test]
    async fn worktree_monitor_emits_when_the_assigned_ref_moves() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().to_path_buf();
        git(&["init", "-q"], &wt);
        git(&["config", "user.email", "t@t.c"], &wt);
        git(&["config", "user.name", "t"], &wt);
        git(&["config", "commit.gpgsign", "false"], &wt);
        std::fs::write(wt.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], &wt);
        git(&["commit", "-q", "-m", "c1"], &wt);
        git(&["branch", "unc/t-1/coordinator"], &wt);
        let frozen = git(&["rev-parse", "HEAD"], &wt);
        git(&["checkout", "-q", "-b", "scratch/poke"], &wt);
        std::fs::write(wt.join("b.txt"), "2").unwrap();
        git(&["add", "b.txt"], &wt);
        git(&["commit", "-q", "-m", "c2"], &wt);
        let detour = git(&["rev-parse", "HEAD"], &wt);
        std::fs::write(wt.join("a.txt"), "dirty").unwrap();

        crate::test_clock::frozen(async {
            let branch = "unc/t-1/coordinator";
            let (mut rx, flush, task) = spawn_observed_monitor(&wt, branch);

            observe(&flush).await;
            assert_eq!(worktree_changes(&mut rx), [change(branch, &frozen)]);

            // Nothing about the checkout or the dirty set changes here.
            git(&["branch", "-f", branch, &detour], &wt);

            observe(&flush).await;
            assert_eq!(worktree_changes(&mut rx), [change(branch, &detour)]);

            task.abort();
        })
        .await;
    }

    /// The HTTP monitor answers a flush with an ordinal the commit made before
    /// the request is persisted below.
    #[tokio::test]
    async fn worktree_monitor_flush_answers_after_the_commit_is_persisted() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().to_path_buf();
        git(&["init", "-q", "-b", "unc/t-1/coordinator"], &wt);
        git(&["config", "user.email", "t@t.c"], &wt);
        git(&["config", "user.name", "t"], &wt);
        git(&["config", "commit.gpgsign", "false"], &wt);
        std::fs::write(wt.join("a.txt"), "base\n").unwrap();
        git(&["add", "a.txt"], &wt);
        git(&["commit", "-q", "-m", "base"], &wt);

        let outbox = tempfile::tempdir().unwrap();
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(outbox.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let signal_tx = SignalSender::new(64);
        signal_tx.install_durable_store(store.clone());
        let (flush, flush_rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(run_worktree_monitor(
            AgentId::new("http-flush"),
            Some(3),
            Some(uuid::Uuid::new_v4()),
            signal_tx.ordered_publisher(),
            WorktreeMonitor::open_on_branch(&wt, "unc/t-1/coordinator", None).unwrap(),
            wt.clone(),
            Some("unc/t-1/coordinator".to_string()),
            flush_rx,
        ));
        let request = || {
            let (reply, answer) = tokio::sync::oneshot::channel();
            flush.send(RepositoryFlushReply::new(reply).0).unwrap();
            answer
        };

        request().await.unwrap();
        std::fs::write(wt.join("b.txt"), "b\n").unwrap();
        git(&["add", "b.txt"], &wt);
        git(&["commit", "-q", "-m", "b"], &wt);
        let sha = git(&["rev-parse", "HEAD"], &wt);
        let through = request().await.unwrap().expect("durable store installed");

        let mut found = false;
        while let Some(pending) = store.pending().await.unwrap() {
            if pending.ordinal >= through {
                break;
            }
            found |= pending.json.contains("\"CommitDetected\"") && pending.json.contains(&sha);
            assert!(store
                .acknowledge(&pending, pending.signal_id)
                .await
                .unwrap());
        }
        assert!(
            found,
            "CommitDetected for {sha} is not persisted below {through}"
        );
        task.abort();
    }

    /// A failed commit poll reports nothing and keeps its cursor, so a flush
    /// that rode it waits for the observation that sends the commit.
    #[tokio::test]
    async fn worktree_monitor_flush_after_a_failed_commit_poll_waits_for_the_commit() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().to_path_buf();
        git(&["init", "-q", "-b", "unc/t-1/coordinator"], &wt);
        git(&["config", "user.email", "t@t.c"], &wt);
        git(&["config", "user.name", "t"], &wt);
        git(&["config", "commit.gpgsign", "false"], &wt);
        std::fs::write(wt.join("a.txt"), "base\n").unwrap();
        git(&["add", "a.txt"], &wt);
        git(&["commit", "-q", "-m", "base"], &wt);

        let outbox = tempfile::tempdir().unwrap();
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(outbox.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let signal_tx = SignalSender::new(64);
        signal_tx.install_durable_store(store.clone());
        let faults = Arc::new(AtomicUsize::new(0));
        let mut monitor =
            WorktreeMonitor::open_on_branch(&wt, "unc/t-1/coordinator", None).unwrap();
        monitor.set_poll_faults(Some(faults.clone()));
        let (flush, flush_rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(run_worktree_monitor(
            AgentId::new("http-flush-failed"),
            Some(3),
            Some(uuid::Uuid::new_v4()),
            signal_tx.ordered_publisher(),
            monitor,
            wt.clone(),
            Some("unc/t-1/coordinator".to_string()),
            flush_rx,
        ));
        let request = || {
            let (reply, answer) = tokio::sync::oneshot::channel();
            let (reply, progress) = RepositoryFlushReply::new(reply);
            flush.send(reply).unwrap();
            (answer, progress)
        };

        request().0.await.unwrap();
        faults.store(usize::MAX, Ordering::SeqCst);
        std::fs::write(wt.join("b.txt"), "b\n").unwrap();
        git(&["add", "b.txt"], &wt);
        git(&["commit", "-q", "-m", "b"], &wt);
        let sha = git(&["rev-parse", "HEAD"], &wt);
        let (answer, progress) = request();
        tokio::time::timeout(Duration::from_secs(30), async {
            while progress.observation_finished.get().is_none() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the request rode a failing observation");
        faults.store(0, Ordering::SeqCst);
        // The carried request rides the next observation. A second request
        // starts that observation now instead of on the next tick.
        let _next = request();

        let through = tokio::time::timeout(Duration::from_secs(30), answer)
            .await
            .unwrap()
            .unwrap()
            .expect("durable store installed");
        let mut found = false;
        while let Some(pending) = store.pending().await.unwrap() {
            if pending.ordinal >= through {
                break;
            }
            found |= pending.json.contains("\"CommitDetected\"") && pending.json.contains(&sha);
            assert!(store
                .acknowledge(&pending, pending.signal_id)
                .await
                .unwrap());
        }
        assert!(
            found,
            "CommitDetected for {sha} is not persisted below {through}"
        );
        task.abort();
    }

    /// A rebase or a conflicted merge walks the checkout, and with it the
    /// assigned ref, through every intermediate state. Emitting on those
    /// invalidates a Result the agent froze on a sha the operation will land
    /// back on. The PTY supervisor has always deferred here; so does this one.
    #[tokio::test]
    async fn worktree_monitor_stays_quiet_while_a_history_op_is_in_flight() {
        let dir = tempfile::tempdir().unwrap();
        let wt = dir.path().to_path_buf();
        git(&["init", "-q", "-b", "unc/t-1/coordinator"], &wt);
        git(&["config", "user.email", "t@t.c"], &wt);
        git(&["config", "user.name", "t"], &wt);
        git(&["config", "commit.gpgsign", "false"], &wt);
        std::fs::write(wt.join("a.txt"), "base\n").unwrap();
        git(&["add", "a.txt"], &wt);
        git(&["commit", "-q", "-m", "base"], &wt);

        // A side branch and the assigned branch edit the same line.
        git(&["checkout", "-q", "-b", "side"], &wt);
        std::fs::write(wt.join("a.txt"), "theirs\n").unwrap();
        git(&["commit", "-q", "-am", "side"], &wt);
        git(&["checkout", "-q", "unc/t-1/coordinator"], &wt);
        std::fs::write(wt.join("a.txt"), "ours\n").unwrap();
        git(&["commit", "-q", "-am", "ours"], &wt);
        let before = git(&["rev-parse", "HEAD"], &wt);

        crate::test_clock::frozen(async {
            let branch = "unc/t-1/coordinator";
            let (mut rx, flush, task) = spawn_observed_monitor(&wt, branch);

            // Baseline: clean tree, assigned ref where the merge starts.
            observe(&flush).await;
            assert_eq!(worktree_changes(&mut rx), [change(branch, &before)]);

            // Stops on the conflict: MERGE_HEAD is written and a.txt now holds
            // conflict markers, which on its own moves the dirty fingerprint.
            git_may_fail(&["merge", "--no-edit", "side"], &wt);
            assert!(
                wt.join(".git").join("MERGE_HEAD").exists(),
                "the merge should be stopped mid-operation"
            );
            assert!(
                std::fs::read_to_string(wt.join("a.txt"))
                    .unwrap()
                    .contains("<<<<<<<"),
                "the conflicted file should be dirty relative to HEAD"
            );

            for _ in 0..3 {
                observe(&flush).await;
            }
            assert_eq!(worktree_changes(&mut rx), []);

            // Resolving it finishes the merge and clears MERGE_HEAD.
            std::fs::write(wt.join("a.txt"), "resolved\n").unwrap();
            git(&["add", "a.txt"], &wt);
            git(&["commit", "-q", "--no-edit"], &wt);
            let merged = git(&["rev-parse", "HEAD"], &wt);

            observe(&flush).await;
            assert_eq!(worktree_changes(&mut rx), [change(branch, &merged)]);

            // And exactly once: the settled state must not re-emit every tick.
            for _ in 0..3 {
                observe(&flush).await;
            }
            assert_eq!(worktree_changes(&mut rx), []);

            task.abort();
        })
        .await;
    }
}
