//! WebSocket client connecting the runtime to the control plane.
//!
//! Handles handshake, signal forwarding, command dispatch, and automatic
//! reconnection with exponential backoff.

#[cfg(test)]
mod catalog_update_tests;
pub mod config;
mod delivery;
#[cfg(test)]
mod delivery_tests;
#[cfg(test)]
mod drain_tests;
mod lanes;
mod outbox;
mod outbox_bench;
mod resources;
mod telemetry;

use crate::kbs::{
    attester::SoftwareAttester,
    bootstrap::{self, Admission, AdmissionMode, ConnectTarget, FetchError},
    client::{ControlPlaneKbs, HandshakeAck, KbsClient},
    key_store::AccountKeyStore,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::ws_timeouts::send_bounded;

use futures_util::{FutureExt, SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, mpsc, watch, Notify};
use tokio_tungstenite::tungstenite;
use tracing::Instrument as _;
use uuid::Uuid;

/// Bounded aggregate diagnostics, called only by the dedicated session timer.
fn log_delivery_stats(
    runtime_id: &str,
    stats: outbox::OutboxDeliveryStats,
    window: (usize, usize),
    acks_since_last: usize,
    elapsed: Duration,
) {
    if stats.entry_count == 0 && acks_since_last == 0 {
        return;
    }
    let (window_entries, window_bytes) = window;
    tracing::info!(
        runtime_id,
        next = stats.next,
        head = stats.head,
        entry_count = stats.entry_count,
        oldest_unacked_age_ms = stats.oldest_unacked_age_ms,
        window_entries,
        window_bytes,
        acks_since_last,
        ack_rate_per_s = acks_since_last as f64 / elapsed.as_secs_f64().max(f64::EPSILON),
        "outbox delivery stats"
    );
}

pub use config::{StdioMcpLaunchers, WsClientConfig};
pub(crate) use outbox::read_agent_tasks;
pub(crate) use outbox::{CodexCandidateReadiness, CodexSessionCandidate, FlushWaitSnapshot};
#[doc(hidden)]
pub use outbox_bench::{run_outbox_bench, OutboxBenchReport};
pub(crate) use telemetry::{is_telemetry, TelemetryBuffer};

#[cfg(test)]
use crate::adapter::AdapterCatalog;
use crate::engine::RuntimeEngine;
use crate::mcp_proxy::{local_proxy_url, McpProxy, McpProxyConfig};
use crate::types::{AgentId, Command, PreviewService, Signal, StampedSignal};
#[cfg(test)]
use crate::types::{ProjectionStreamClass, StateStreamOrder};
use crate::wire::{
    self, Capacity, CommandAckMessage, ControlPlaneMessage, SignalAckMessage, SignalRejectMessage,
    WireCommand, WireMcpServerEntry, WireSignal, RUNTIME_ALREADY_CONNECTED_CLOSE_CODE,
};
use delivery::{
    AckRequest, DeliveryWindow, PermitRequest, DELIVERY_TASK_SHARE, DELIVERY_WINDOW,
    DELIVERY_WINDOW_BYTES,
};
#[cfg(test)]
pub(crate) use outbox::MAX_SUPERSEDED_KEYS;
pub(crate) use outbox::{
    ArchivedCheckoutLocation, DurableLiveSessionFacts, DurableRelativePath, DurableSignalStore,
    ExitedAgentDisposition, ExitedAgentKey, ExitedAgentPhase, ExitedAgentRecord,
    ExitedAgentTerminalKind, RetainedItem, ReviewProof, SessionExecution, SessionExecutionKey,
    SessionLocator, SessionPurgeReceipt, SessionPurgeTargets, SessionRepo, SpawnCleanupRecord,
    WorktreeCleanupPhase, WorktreeCleanupRecord,
};

/// How long `begin_shutdown` waits for a live session to write its draining
/// notice. The write is one frame on an open socket; a socket that cannot take
/// it within this bound is about to fail and reconnect anyway.
const DRAINING_ANNOUNCE_TIMEOUT: Duration = Duration::from_secs(1);

const REVOKED_DRAIN_LIMIT: Duration = Duration::from_secs(5 * 60);

/// Host-dependent support for opencode credential operations.
pub const OPENCODE_AUTH_CAPABILITY: &str = "opencode-auth-v1";
const GUARDED_FEEDBACK_CAPABILITY: &str = "guarded_feedback_v1";
pub const GITLAB_SCOPED_CI_V5: &str = "gitlab-ci-proof-v5";
pub const GITLAB_SCOPED_CI: &str = "gitlab-ci-proof-v6";
pub const GITLAB_CI_PROOF: &str = "gitlab-ci-proof-v2";
pub const SETTINGS_BRANCH_PROOF_CAPABILITY: &str = "settings-branch-proof-v1";
pub const REPOSITORY_EDITOR_READS_CAPABILITY: &str = "repository-editor-reads-v1";
pub const REPOSITORY_BOUND_READS_CAPABILITY: &str = "repository-bound-reads-v1";
pub const PINNED_MERGE_CAPABILITY: &str = "pinned-merge-v1";
pub const PINNED_LINEAGE_CAPABILITY: &str = "pinned-lineage-v1";
pub const PINNED_PUBLICATION_CAPABILITY: &str = "pinned-publication-v1";
pub const REPOSITORY_BOUND_HOOKS_CAPABILITY: &str = "repository-bound-hooks-v1";
pub const REPOSITORY_BOUND_BRANCHES_CAPABILITY: &str = "repository-bound-branches-v1";
pub const PINNED_START_BRANCH_CHECK_CAPABILITY: &str = "pinned-start-branch-check-v1";
/// A flagged `branch_rules` also reads GitHub's classic protection inventory
/// and answers `branchPolicy`.
pub const GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY: &str = "github-branch-policy-evidence-v1";
pub const TOOLCHAINS_CAPABILITY: &str = "toolchains-v1";
/// `SpawnAgent.continueInput` is honoured. A runtime without it ignores the
/// field, so the control plane never sends it there.
pub const SPAWN_CONTINUE_INPUT_CAPABILITY: &str = "spawn-continue-input-v1";
/// The runtime answers `PruneBranches`. Advertised only with a repos dir.
pub const PRUNE_BRANCHES_CAPABILITY: &str = "prune_branches_v1";

/// Capabilities that need bare clones under a repos dir.
fn repos_dir_capabilities(repos_dir: Option<&std::path::Path>) -> Vec<String> {
    repos_dir
        .into_iter()
        .flat_map(|_| {
            [
                "retained_metadata_v1".to_owned(),
                PRUNE_BRANCHES_CAPABILITY.to_owned(),
            ]
        })
        .collect()
}

/// Per-client persist delay injection for socket starvation regressions.
#[cfg(feature = "test-support")]
#[derive(Default)]
pub struct OutboxPersistGate {
    armed: AtomicBool,
    pub delay: crate::blocking::DelayGate,
}
#[cfg(feature = "test-support")]
impl OutboxPersistGate {
    pub fn arm(&self) {
        self.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    pub(super) fn wait_if_armed(&self) {
        if self.armed.swap(false, std::sync::atomic::Ordering::SeqCst) {
            self.delay.wait();
        }
    }
}

/// Fatal startup failures. Session/network failures remain on the reconnect path.
#[derive(Debug, thiserror::Error)]
pub enum WsClientError {
    #[error("key broker refused runtime credentials")]
    Unauthorized,
    #[error("{0}")]
    Admission(#[source] FetchError),
    #[error("{0}")]
    AttestationConfig(String),
    #[error("failed to open durable runtime signal outbox: {0}")]
    OutboxOpen(#[source] std::io::Error),
    #[error("failed to recover durable runtime cleanup metadata: {0}")]
    CleanupRecovery(#[source] std::io::Error),
    #[error("failed to schedule acknowledged exit cleanup: {0}")]
    CleanupSchedule(#[source] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrainOutcome {
    Complete,
    PublicationTimeout,
    AckTimeout,
    NotReady,
}

#[derive(Default)]
struct CatalogUpdates {
    dirty: AtomicBool,
    notify: Notify,
}
impl CatalogUpdates {
    fn mark(&self) {
        self.dirty.store(true, Ordering::Release);
        self.notify.notify_one();
    }
    async fn changed(&self) {
        loop {
            let notified = self.notify.notified();
            if self.dirty.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }
}

/// WebSocket client that maintains a persistent connection to the control plane.
#[derive(Clone)]
pub struct WsClient {
    store: crate::kbs::bootstrap::StoreReport,
    stdio_mcp_available: bool,
    toolchains_available: bool,
    admission: Arc<tokio::sync::Mutex<Option<Arc<Admission>>>>,
    readmit: Arc<AtomicBool>,
    config: WsClientConfig,
    /// Minted once per client and sent on every Handshake. Reconnects of one
    /// runtime process share it, which is how the control plane tells this
    /// process apart from another one configured with the same runtime id.
    instance_id: Uuid,
    engine: Arc<RuntimeEngine>,
    shutdown: watch::Receiver<bool>,
    export_cleanup_started: Arc<AtomicBool>,
    /// Unsent telemetry. Outlives each WebSocket session.
    telemetry: Arc<TelemetryBuffer>,
    catalog_updates: Arc<CatalogUpdates>,
    resources: Arc<resources::Resources>,
    command_shutdown: watch::Sender<bool>,
    revoked: watch::Sender<bool>,
    revocation_interrupt: watch::Sender<bool>,
    /// True once a live session told the control plane that this process is
    /// draining, either through `Handshake.draining` or `RuntimeDraining`.
    /// `begin_shutdown` waits on it so the notice precedes every shutdown
    /// terminal signal on that session.
    draining_announced: watch::Sender<bool>,
    /// Every running command handler holds a read guard; shutdown takes the
    /// write guard to wait for all of them.
    command_gate: Arc<tokio::sync::RwLock<()>>,
    completed_commands: Arc<std::sync::Mutex<CommandResultCache>>,
    removal_slots: Arc<tokio::sync::Semaphore>,
    #[cfg(feature = "test-support")]
    persist_gate: Option<Arc<OutboxPersistGate>>,
    #[cfg(feature = "test-support")]
    boot_executor: Option<crate::blocking::BlockingExecutor>,
    #[cfg(feature = "test-support")]
    boot_guard: Option<Arc<dyn Send + Sync>>,
    #[cfg(test)]
    codex_home_override: Option<std::path::PathBuf>,
    #[cfg(test)]
    delivery_window_bytes_override: Option<usize>,
}

/// Capacity is a process-start snapshot. Reconnects reuse the first result.
async fn cached_capacity() -> Option<Capacity> {
    static CAPACITY: tokio::sync::OnceCell<Option<Capacity>> = tokio::sync::OnceCell::const_new();
    *CAPACITY
        .get_or_init(|| async {
            crate::blocking::run_short_blocking(detect_capacity)
                .await
                .ok()
                .flatten()
        })
        .await
}

/// Detects CPU cores and total RAM advertised on `Handshake` as display-only
/// host telemetry. Never panics — any detection failure yields `None`, which
/// is omitted from the wire payload.
fn detect_capacity() -> Option<Capacity> {
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .ok()?;

    // Best-effort: total RAM comes from /proc/meminfo on Linux and the
    // `hw.memsize` sysctl on macOS. A detection failure yields 0 rather than
    // failing the whole handshake — cpu_cores alone is still useful to the
    // control plane's concurrency calculation.
    let total_ram_bytes = read_total_ram_bytes().unwrap_or(0);

    Some(Capacity {
        cpu_cores,
        total_ram_bytes,
    })
}

/// Total RAM in bytes from the `hw.memsize` sysctl. `None` when the call fails.
#[cfg(target_os = "macos")]
fn read_total_ram_bytes() -> Option<u64> {
    let mut bytes: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    // SAFETY: the name is NUL-terminated, and `bytes`/`len` describe a
    // writable u64, which is the type `hw.memsize` returns.
    let rc = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut bytes as *mut u64).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    (rc == 0 && len == std::mem::size_of::<u64>()).then_some(bytes)
}

/// Parses total RAM in bytes from `/proc/meminfo`'s `MemTotal:` line, e.g.
/// `MemTotal:      16333764 kB`. Returns `None` on any I/O or parse failure
/// (including hosts where the file doesn't exist).
#[cfg(not(target_os = "macos"))]
fn read_total_ram_bytes() -> Option<u64> {
    let meminfo = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = meminfo.lines().find(|l| l.starts_with("MemTotal:"))?;
    let kb_str = line
        .strip_prefix("MemTotal:")?
        .trim()
        .strip_suffix("kB")?
        .trim();
    let kb: u64 = kb_str.parse().ok()?;
    Some(kb.saturating_mul(1024))
}

// ── Per-session tunnel registry ───────────────────────────────────────────────

/// Tracks `run_tunnel` task handles for the duration of one WS session.
/// All tunnels are aborted when the session ends or shutdown is requested.
struct TunnelMap {
    tasks: HashMap<String, tokio::task::JoinHandle<()>>,
    closed: bool,
}

impl TunnelMap {
    fn new() -> Self {
        Self {
            tasks: HashMap::new(),
            closed: false,
        }
    }

    /// Spawn (or replace) a tunnel task for `tunnel_id`.
    fn start(&mut self, tunnel_id: String, handle: tokio::task::JoinHandle<()>) {
        if self.closed {
            handle.abort();
            return;
        }
        if let Some(old) = self.tasks.insert(tunnel_id, handle) {
            old.abort();
        }
    }

    /// Abort the task for `tunnel_id` (no-op if not found).
    fn stop(&mut self, tunnel_id: &str) {
        if let Some(handle) = self.tasks.remove(tunnel_id) {
            handle.abort();
        }
    }

    /// Abort every active tunnel task.
    fn abort_all(&mut self) {
        for (_, handle) in self.tasks.drain() {
            handle.abort();
        }
    }

    fn close(&mut self) {
        self.closed = true;
        self.abort_all();
    }
}

impl Drop for TunnelMap {
    fn drop(&mut self) {
        self.abort_all();
    }
}

const SESSION_WORK_CAPACITY: usize = 32;
const COMMAND_RESULT_CACHE_CAPACITY: usize = 4_096;
const COMMAND_RESULT_CACHE_BYTE_CAPACITY: usize = 64 * 1024 * 1024;

enum SessionWork {
    Command {
        text: String,
        opened: Option<Box<ControlPlaneMessage>>,
        ack_tx: mpsc::Sender<CommandAckMessage>,
        tunnels: Arc<std::sync::Mutex<TunnelMap>>,
        removal_permit: Option<tokio::sync::OwnedSemaphorePermit>,
        /// When the socket reader admitted it. The time until it starts is
        /// its wait behind earlier work on the same lanes.
        admitted_at: std::time::Instant,
    },
    TeardownAgentServices {
        agent_id: String,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<Uuid>,
        /// Older records the acknowledged exit's record superseded.
        superseded: Vec<ExitedAgentKey>,
    },
}

/// Dropping a Tokio JoinHandle detaches it. The reconnect loop owns and aborts
/// exactly one ordered worker when the whole client stops; aborting it also
/// aborts the lane jobs it runs. Individual command jobs carry the ACK channel
/// for the session that admitted them.
struct SessionWorkerTask(tokio::task::JoinHandle<()>);

enum Reservation {
    New,
    Waiting,
    Cached(CommandAckMessage),
}
impl std::fmt::Debug for SessionWork {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Command { .. } => "SessionWork::Command(<redacted>)",
            Self::TeardownAgentServices { .. } => "SessionWork::TeardownAgentServices",
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AckCacheDisposition {
    Store,
    DoNotStore,
}

struct CommandOutcome {
    ack: CommandAckMessage,
    cache: AckCacheDisposition,
}

impl From<CommandAckMessage> for CommandOutcome {
    fn from(ack: CommandAckMessage) -> Self {
        Self {
            ack,
            cache: AckCacheDisposition::Store,
        }
    }
}

struct CompletedCommand {
    fingerprint: [u8; 32],
    ack: CommandAckMessage,
    serialized_bytes: usize,
}

/// Process-lifetime replay protection for commands admitted by any WebSocket
/// session. An identical retry has the same payload and so the same lanes; the
/// ordered worker starts it only after the first execution has installed its
/// result.
/// Tunnel commands are deliberately excluded: their effects belong to the
/// admitting socket and must be recreated by a replacement session.
struct CommandResultCache {
    entries: HashMap<String, CompletedCommand>,
    inflight: HashMap<String, ([u8; 32], Vec<mpsc::Sender<CommandAckMessage>>)>,
    order: VecDeque<String>,
    serialized_bytes: usize,
    count_capacity: usize,
    byte_capacity: usize,
}

impl CommandResultCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            inflight: HashMap::new(),
            order: VecDeque::new(),
            serialized_bytes: 0,
            count_capacity: COMMAND_RESULT_CACHE_CAPACITY,
            byte_capacity: COMMAND_RESULT_CACHE_BYTE_CAPACITY,
        }
    }

    #[cfg(test)]
    fn with_limits(count_capacity: usize, byte_capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            inflight: HashMap::new(),
            order: VecDeque::new(),
            serialized_bytes: 0,
            count_capacity,
            byte_capacity,
        }
    }

    fn reserve(
        &mut self,
        command_id: &str,
        fingerprint: &[u8; 32],
        waiter: &mpsc::Sender<CommandAckMessage>,
    ) -> Reservation {
        if let Some(ack) = self.get(command_id, fingerprint) {
            return Reservation::Cached(ack);
        }
        if let Some((admitted, waiters)) = self.inflight.get_mut(command_id) {
            if admitted != fingerprint {
                return Reservation::Cached(CommandAckMessage::rejected(
                    command_id.to_string(),
                    "commandId was already used for a different command".into(),
                ));
            }
            waiters.retain(|sender| !sender.is_closed());
            if !waiters.iter().any(|sender| sender.same_channel(waiter)) {
                waiters.push(waiter.clone());
            }
            return Reservation::Waiting;
        }
        self.inflight
            .insert(command_id.into(), (*fingerprint, vec![waiter.clone()]));
        Reservation::New
    }
    fn cancel(&mut self, command_id: &str) {
        self.inflight.remove(command_id);
    }
    fn get(&self, command_id: &str, fingerprint: &[u8; 32]) -> Option<CommandAckMessage> {
        self.entries.get(command_id).map(|completed| {
            if completed.fingerprint == *fingerprint {
                completed.ack.clone()
            } else {
                CommandAckMessage::rejected(
                    command_id.to_owned(),
                    "commandId was already used for a different command".to_owned(),
                )
            }
        })
    }

    fn insert(&mut self, command_id: String, fingerprint: [u8; 32], ack: CommandAckMessage) {
        if self.entries.contains_key(&command_id) {
            return;
        }
        let Ok(serialized_bytes) = serde_json::to_vec(&ack).map(|bytes| bytes.len()) else {
            return;
        };
        if serialized_bytes > self.byte_capacity {
            return;
        }
        while self.entries.len() >= self.count_capacity
            || self.serialized_bytes.saturating_add(serialized_bytes) > self.byte_capacity
        {
            if let Some(evicted) = self.order.pop_front() {
                if let Some(completed) = self.entries.remove(&evicted) {
                    self.serialized_bytes = self
                        .serialized_bytes
                        .saturating_sub(completed.serialized_bytes);
                }
            } else {
                break;
            }
        }
        self.serialized_bytes += serialized_bytes;
        self.order.push_back(command_id.clone());
        self.entries.insert(
            command_id,
            CompletedCommand {
                fingerprint,
                ack,
                serialized_bytes,
            },
        );
    }
}

impl Drop for SessionWorkerTask {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Ends a session's side state on every exit path: closes its tunnels and
/// clears the engine's control-plane connection flag.
struct SessionEndGuard {
    tunnels: Arc<std::sync::Mutex<TunnelMap>>,
    engine: Arc<RuntimeEngine>,
}

impl SessionEndGuard {
    /// Mark the engine connected for as long as the guard lives.
    fn start(tunnels: Arc<std::sync::Mutex<TunnelMap>>, engine: Arc<RuntimeEngine>) -> Self {
        engine.set_control_plane_connected(true);
        Self { tunnels, engine }
    }
}

impl Drop for SessionEndGuard {
    fn drop(&mut self) {
        self.engine.set_control_plane_connected(false);
        self.tunnels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .close();
    }
}

impl WsClient {
    pub fn new(
        config: WsClientConfig,
        engine: Arc<RuntimeEngine>,
        shutdown: watch::Receiver<bool>,
    ) -> Self {
        engine.set_upstream_transport(config.upstream_transport.clone());
        if let Err(error) = engine.signal_sender().snapshots.configure(
            &config.workdir,
            &config.url,
            &config.runtime_id,
            config.api_key.clone(),
            engine.max_agent_file_bytes.clone(),
        ) {
            tracing::error!(%error, "snapshot storage unavailable");
        }
        let stdio_mcp_available = stdio_mcp_available(
            config.allow_stdio_mcp,
            &config.stdio_mcp_launchers,
            &crate::sandbox::agent("stdio-capability-probe"),
        );
        let toolchains_available = engine.toolchains().is_some();
        let instance_id = engine
            .toolchains()
            .map_or_else(Uuid::new_v4, crate::toolchain::ToolchainState::instance_id);
        Self {
            store: Default::default(),
            stdio_mcp_available,
            toolchains_available,
            admission: Arc::new(tokio::sync::Mutex::new(None)),
            readmit: Arc::new(AtomicBool::new(false)),
            config,
            instance_id,
            engine,
            shutdown,
            export_cleanup_started: Arc::new(AtomicBool::new(false)),
            telemetry: Arc::new(TelemetryBuffer::new()),
            catalog_updates: Arc::new(CatalogUpdates::default()),
            resources: Arc::new(resources::Resources::default()),
            command_shutdown: watch::channel(false).0,
            revoked: watch::channel(false).0,
            revocation_interrupt: watch::channel(false).0,
            draining_announced: watch::channel(false).0,
            command_gate: Arc::new(tokio::sync::RwLock::new(())),
            completed_commands: Arc::new(std::sync::Mutex::new(CommandResultCache::new())),
            removal_slots: Arc::new(tokio::sync::Semaphore::new(
                crate::engine::agent_removal::MAX_AGENT_REMOVALS,
            )),
            #[cfg(feature = "test-support")]
            persist_gate: None,
            #[cfg(feature = "test-support")]
            boot_executor: None,
            #[cfg(feature = "test-support")]
            boot_guard: None,
            #[cfg(test)]
            codex_home_override: None,
            #[cfg(test)]
            delivery_window_bytes_override: None,
        }
    }

    pub fn with_store(mut self, store: crate::kbs::bootstrap::StoreReport) -> Self {
        self.store = store;
        self
    }

    /// Install the root init's admission without making a second key-release request.
    pub async fn install_admission(&self, admission: Admission) {
        *self.admission.lock().await = Some(Arc::new(admission));
    }

    async fn current_admission(&self) -> Result<Arc<Admission>, FetchError> {
        let mut held = self.admission.lock().await;
        let refresh = self.readmit.load(Ordering::Acquire);
        if let Some(admission) = &*held {
            if !refresh && !admission.expires_soon() {
                return Ok(admission.clone());
            }
        }
        let target = ConnectTarget::new(
            self.config.url.as_str(),
            self.config.runtime_id.clone(),
            self.config.kbs_url.clone(),
        )
        .map_err(|_| FetchError::Fatal)?;
        let fresh = match held.as_ref().map(|a| &a.mode) {
            Some(AdmissionMode::Trustee(identity)) => {
                crate::kbs::trustee::fetch(&target, &self.config.api_key, identity)
                    .await
                    .map_err(|error| match error {
                        FetchError::Unauthorized => FetchError::Unauthorized,
                        _ => FetchError::Retry { retry_after: None },
                    })?
            }
            _ => bootstrap::fetch_admission(&target, &self.config.api_key).await?,
        };
        let admission = Arc::new(fresh);
        *held = Some(admission.clone());
        self.readmit.store(false, Ordering::Release);
        Ok(admission)
    }

    fn trustee_refresh(
        &self,
        admission: &Admission,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<crate::kbs::SecretString, FetchError>> + Send>,
    > {
        let AdmissionMode::Trustee(identity) = &admission.mode else {
            return Box::pin(std::future::pending());
        };
        let identity = identity.clone();
        let api_key = self.config.api_key.clone();
        let target = ConnectTarget::new(
            self.config.url.as_str(),
            self.config.runtime_id.clone(),
            self.config.kbs_url.clone(),
        );
        let exp = admission.expires_at().unwrap_or(0);
        Box::pin(async move {
            let target = target.map_err(|_| FetchError::Fatal)?;
            tokio::time::sleep(Duration::from_secs(
                exp.saturating_sub(crate::types::emission_time_ms() / 1000 + 60),
            ))
            .await;
            let mut delay = 1;
            loop {
                match crate::kbs::trustee::refresh(&target, &api_key, &identity).await {
                    Ok(token) => return Ok(token),
                    Err(FetchError::Unauthorized) => return Err(FetchError::Unauthorized),
                    Err(_) => {
                        if crate::types::emission_time_ms() / 1000 >= exp {
                            return Err(FetchError::Trustee);
                        }
                        tokio::time::sleep(Duration::from_secs(delay)).await;
                        delay = (delay * 2).min(30);
                    }
                }
            }
        })
    }

    #[cfg(feature = "test-support")]
    pub fn with_persist_gate(mut self, gate: Arc<OutboxPersistGate>) -> Self {
        self.persist_gate = Some(gate);
        self
    }

    #[cfg(feature = "test-support")]
    #[doc(hidden)]
    pub fn with_boot_executor(
        mut self,
        executor: Option<crate::blocking::BlockingExecutor>,
    ) -> Self {
        self.boot_executor = executor;
        self
    }

    #[cfg(feature = "test-support")]
    #[doc(hidden)]
    pub fn with_boot_guard<T: Send + Sync + 'static>(mut self, guard: Arc<T>) -> Self {
        self.boot_guard = Some(guard);
        self
    }

    #[cfg(test)]
    fn with_codex_home_override(mut self, codex_home: std::path::PathBuf) -> Self {
        self.codex_home_override = Some(codex_home);
        self
    }

    #[cfg(test)]
    fn with_delivery_window_bytes(mut self, byte_cap: usize) -> Self {
        self.delivery_window_bytes_override = Some(byte_cap);
        self
    }

    /// Notify the live socket to send the current shared catalog.
    pub fn mark_catalog_dirty(&self) {
        self.catalog_updates.mark();
    }

    /// Stop command admission and sampling before agent shutdown.
    /// Wait for every command already executing to leave its handler.
    pub async fn begin_shutdown(&self) {
        self.command_shutdown.send_replace(true);
        // The live session writes the draining notice before any shutdown
        // terminal signal can exist. Without a session there is nobody to tell:
        // the next session's Handshake carries `draining` instead.
        if self.engine.control_plane_connected() {
            let mut announced = self.draining_announced.subscribe();
            if tokio::time::timeout(DRAINING_ANNOUNCE_TIMEOUT, announced.wait_for(|sent| *sent))
                .await
                .is_err()
            {
                tracing::warn!("shutdown: draining notice was not written before the deadline");
            }
        }
        self.engine.cancel_repo_preparations();
        self.resources.stop();
        let _command = self.command_gate.write().await;
    }

    pub fn access_revoked(&self) -> bool {
        *self.revoked.borrow()
    }

    /// A process stop signal takes priority over revoked-access draining.
    pub fn interrupt_revocation(&self) {
        self.revocation_interrupt.send_replace(true);
    }

    async fn finish_revoked(
        &self,
        worker: &mut SessionWorkerTask,
        trash: Option<&mut crate::engine::agent_trash::TrashTask>,
    ) {
        self.engine.freeze_agent_launches();
        self.engine.cancel_repo_preparations();
        self.revoked.send_replace(true);
        self.resources.stop();

        let mut interrupt = self.revocation_interrupt.subscribe();
        let mut shutdown = self.shutdown.clone();
        let deadline = tokio::time::Instant::now() + REVOKED_DRAIN_LIMIT;
        let drain = async {
            if let Err(error) = (&mut worker.0).await {
                tracing::warn!(%error, "revoked command worker ended abnormally");
            }
            if let Some(trash) = trash {
                trash.finish().await;
            }
        };
        let interrupted = tokio::select! {
            biased;
            _ = interrupt.wait_for(|requested| *requested) => true,
            _ = shutdown.wait_for(|requested| *requested) => true,
            _ = tokio::time::sleep_until(deadline) => true,
            () = drain => false,
        };
        if interrupted {
            // Admission reserves a slot before enqueuing, so this includes
            // received removals in the receiver, lane queues, or running.
            let removals = crate::engine::agent_removal::MAX_AGENT_REMOVALS
                .saturating_sub(self.removal_slots.available_permits());
            let counts = self
                .engine
                .conversation_records()
                .and_then(|records| records.trash_counts());
            tracing::warn!(
                removals,
                open_trash = ?counts.map(|(open, _)| open),
                total_trash = ?counts.map(|(_, total)| total),
                "revoked access drain interrupted; leaving pending removals and trash"
            );
        }
    }

    /// Producers must be quiesced before requesting a bounded publication/ACK drain.
    pub async fn drain(&self, timeout: Duration) -> DrainOutcome {
        self.engine.signal_sender().snapshots.pause_uploads();
        let sender = self.engine.signal_sender();
        let Some(store) = sender.durable_store() else {
            return DrainOutcome::NotReady;
        };
        let deadline = tokio::time::Instant::now() + timeout;
        match tokio::time::timeout_at(deadline, sender.flush_publishers()).await {
            Ok(true) => {}
            _ => return DrainOutcome::PublicationTimeout,
        }
        let through = store.persisted_next();
        match tokio::time::timeout_at(deadline, store.wait_acked_through(through)).await {
            Ok(()) => DrainOutcome::Complete,
            Err(_) => DrainOutcome::AckTimeout,
        }
    }

    /// Run until shutdown, reconnecting with backoff after session failures.
    /// Durable storage startup failures return to the process owner.
    pub async fn run(&self) -> Result<(), WsClientError> {
        crate::kbs::client::validate_endpoint(&self.config.url, self.config.kbs_url.as_ref())
            .map_err(WsClientError::AttestationConfig)?;
        self.engine.recover_startup_checkouts().await;
        let mut backoff = Backoff::new();

        #[cfg(test)]
        let codex_home = self
            .codex_home_override
            .clone()
            .unwrap_or_else(|| self.config.codex_home.clone());
        #[cfg(not(test))]
        let codex_home = self.config.codex_home.clone();

        let records = self.engine.conversation_records();
        let executor = crate::blocking::short_executor().clone();
        #[cfg(feature = "test-support")]
        let executor = self.boot_executor.clone().unwrap_or(executor);
        let recovered = DurableSignalStore::open_for_runtime(
            &self.config.workdir,
            &self.config.runtime_id,
            codex_home,
            records.clone(),
            executor,
            #[cfg(feature = "test-support")]
            self.boot_guard.clone(),
        )
        .await;
        let durable = match recovered {
            Ok(store) => {
                #[cfg(feature = "test-support")]
                let mut store = store;
                #[cfg(feature = "test-support")]
                {
                    store.persist_gate = self.persist_gate.clone();
                }
                Arc::new(store)
            }
            Err(error) => {
                return Err(WsClientError::OutboxOpen(error));
            }
        };
        let _conversation_recovery = records.map(|records| {
            const CONVERSATION_RETRY: Duration = Duration::from_secs(60);
            let durable = durable.clone();
            SessionWorkerTask(tokio::spawn(async move {
                while let Err(error) = durable.retry_conversation_import(records.clone()).await {
                    tracing::warn!(%error, "conversation recovery pending");
                    tokio::time::sleep(CONVERSATION_RETRY).await;
                }
            }))
        });
        if let Err(error) = self
            .engine
            .install_durable_signal_store_deferred_cleanup(durable.clone())
            .await
        {
            return Err(WsClientError::CleanupRecovery(error));
        }
        self.engine.install_telemetry_buffer(self.telemetry.clone());
        let _sampler = self.resources.start(self.config.repos_dir.clone());
        let mut persisted_rx = durable.subscribe();
        let mut sig_rx = self.engine.subscribe_signals();
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = self.clone();
        let mut worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));

        let _recovered_cleanup =
            match Self::enqueue_recovered_service_cleanup(&durable, &work_tx).await {
                Ok(producer) => producer,
                Err(error) => {
                    return Err(WsClientError::CleanupSchedule(error));
                }
            };

        let mut trash = self.engine.start_agent_trash();
        loop {
            tracing::info!(url = %self.config.url, "connecting to control plane");

            let mut session_started = None;
            let session = self
                .connect_and_run_session(
                    &mut sig_rx,
                    &mut persisted_rx,
                    &durable,
                    &work_tx,
                    &mut session_started,
                )
                .await;
            let retry_after = session
                .as_ref()
                .err()
                .and_then(|e| e.downcast_ref::<FetchError>())
                .and_then(|e| {
                    if let FetchError::Retry { retry_after } = e {
                        *retry_after
                    } else {
                        None
                    }
                });
            match session {
                Ok(()) => {
                    tracing::info!("WebSocket session ended cleanly");
                }
                Err(e) if e.is::<FetchError>() => {
                    match *e.downcast::<FetchError>().expect("checked admission error") {
                        FetchError::Unauthorized => {
                            self.finish_revoked(&mut worker, trash.as_mut()).await;
                            return Err(WsClientError::Unauthorized);
                        }
                        error @ (FetchError::Fatal | FetchError::UnexpectedStatus { .. }) => {
                            return Err(WsClientError::Admission(error));
                        }
                        error => tracing::warn!("WebSocket session error: {error}"),
                    }
                }
                Err(e) if e.is::<RuntimeAlreadyConnected>() => {
                    // Another runtime process holds this runtime id. Retry
                    // until that process disconnects or its lease lapses.
                    tracing::error!(
                        runtime_id = %self.config.runtime_id,
                        instance_id = %self.instance_id,
                        "{e}"
                    );
                }
                Err(e) => {
                    tracing::warn!("WebSocket session error: {e}");
                }
            }

            if is_shutdown(&self.shutdown) {
                tracing::info!("shutdown requested, stopping WS client");
                break;
            }

            // A clean close alone is not evidence of a healthy session:
            // startup can succeed locally while the server rejects the snapshot.
            if session_started.is_some_and(|start| start.elapsed() >= MIN_HEALTHY_SESSION_DURATION)
            {
                backoff.reset();
            }
            let delay = backoff.next().max(retry_after.unwrap_or_default());
            tracing::info!(?delay, "reconnecting after backoff");
            let mut shutdown = self.shutdown.clone();
            // Durable producers fsync directly into the outbox even while the
            // socket is absent. Drain only the best-effort observer ring here;
            // it is never part of replay correctness.
            let sleep = tokio::time::sleep(delay);
            tokio::pin!(sleep);
            let mut stop = false;
            // Disables the recv arm once the broadcast is closed so a permanently
            // ready `Closed` result can't busy-spin the select until the timer.
            let mut sig_closed = false;
            loop {
                tokio::select! {
                    _ = &mut sleep => break,
                    _ = shutdown.changed() => {
                        if is_shutdown(&shutdown) {
                            tracing::info!("shutdown during backoff, stopping WS client");
                            stop = true;
                            break;
                        }
                    }
                    sig = sig_rx.recv(), if !sig_closed => {
                        match sig {
                            // Durable lifecycle side effects run only after the
                            // retained envelope is ACKed. Awaiting them here
                            // could consume outbox capacity and stop reconnect.
                            Ok(_) => {}
                            Err(broadcast::error::RecvError::Lagged(n)) => {
                                tracing::warn!(n, "signal broadcast lagged during backoff");
                            }
                            Err(broadcast::error::RecvError::Closed) => {
                                // Engine dropped the sender — nothing more will
                                // ever arrive; stop polling it and wait out the
                                // backoff (still honoring shutdown).
                                sig_closed = true;
                            }
                        }
                    }
                }
            }
            if stop {
                break;
            }
        }
        Ok(())
    }

    async fn connect_and_run_session(
        &self,
        sig_rx: &mut broadcast::Receiver<Signal>,
        persisted_rx: &mut watch::Receiver<u64>,
        durable: &Arc<DurableSignalStore>,
        work_tx: &mpsc::Sender<SessionWork>,
        session_started: &mut Option<tokio::time::Instant>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let mut admission_shutdown = self.shutdown.clone();
        let mut admission = tokio::select! {
            result = self.current_admission() => result?,
            _ = admission_shutdown.changed() => return Ok(()),
        };
        // [ws-liveness-debug] Time the TCP+HTTP upgrade so a 408/timeout on
        // reconnect can be attributed: a large connect_ms before failure means
        // the upgrade request itself was slow to complete (runtime slow to send
        // it / network), not the app actively rejecting.
        let connect_start = tokio::time::Instant::now();
        let connect = tokio::time::timeout(
            self.config.connect_timeout,
            tokio_tungstenite::connect_async(self.config.url.as_str()),
        )
        .await;
        let (ws_stream, _response) = match connect {
            Ok(Ok(v)) => {
                tracing::info!(
                    connect_ms = connect_start.elapsed().as_millis() as u64,
                    "[ws-liveness-debug] control-plane WS upgrade completed"
                );
                v
            }
            Ok(Err(e)) => {
                tracing::warn!(
                    connect_ms = connect_start.elapsed().as_millis() as u64,
                    error = %e,
                    "[ws-liveness-debug] control-plane WS upgrade failed"
                );
                return Err(e.into());
            }
            Err(_) => {
                let e = format!(
                    "control-plane WS connect timed out after {:?}",
                    self.config.connect_timeout
                );
                tracing::warn!(
                    connect_ms = connect_start.elapsed().as_millis() as u64,
                    error = %e,
                    "[ws-liveness-debug] control-plane WS upgrade failed"
                );
                return Err(e.into());
            }
        };
        let (mut sink, mut stream) = ws_stream.split();
        let connection_id = Uuid::new_v4();

        // --- Handshake ---
        // Subscribe before sampling Handshake.draining so shutdown during
        // admission remains observable after the PoP exchange.
        let mut stopping = self.command_shutdown.subscribe();
        let broker = match &admission.mode {
            AdmissionMode::Local { keypair: key, .. } => Some(ControlPlaneKbs::from_private_key(
                key.private.clone(),
                Box::new(SoftwareAttester::new(self.config.api_key.clone())),
            )?),
            AdmissionMode::Trustee(_) => None,
        };
        let credential = match &admission.mode {
            AdmissionMode::Local { .. } => crate::kbs::client::HandshakeAdmission::Local {
                admission_token: admission.token.clone(),
                runtime_public_key: broker.as_ref().expect("local broker").runtime_public_key(),
            },
            AdmissionMode::Trustee(identity) => crate::kbs::client::HandshakeAdmission::Trustee {
                admission_token: admission.token.clone(),
                tee_public_key: identity.public_key()?,
            },
        };
        let handshake = WireSignal::Handshake {
            store: self.store.clone(),
            connection_id,
            runtime_id: self.config.runtime_id.clone(),
            admission: credential,
            version: self.config.version.clone(),
            available_adapters: self.config.adapter_catalog.entries(),
            capabilities: repos_dir_capabilities(self.config.repos_dir.as_deref())
                .into_iter()
                .chain([
                    GUARDED_FEEDBACK_CAPABILITY.to_owned(),
                    SPAWN_CONTINUE_INPUT_CAPABILITY.to_owned(),
                    REPOSITORY_BOUND_READS_CAPABILITY.to_owned(),
                    PINNED_PUBLICATION_CAPABILITY.to_owned(),
                    PINNED_MERGE_CAPABILITY.to_owned(),
                    PINNED_LINEAGE_CAPABILITY.to_owned(),
                    REPOSITORY_BOUND_HOOKS_CAPABILITY.to_owned(),
                    REPOSITORY_EDITOR_READS_CAPABILITY.to_owned(),
                    "pinned_push_v1".to_owned(),
                    GITLAB_CI_PROOF.to_owned(),
                    GITLAB_SCOPED_CI_V5.to_owned(),
                    GITLAB_SCOPED_CI.to_owned(),
                    SETTINGS_BRANCH_PROOF_CAPABILITY.to_owned(),
                    REPOSITORY_BOUND_BRANCHES_CAPABILITY.to_owned(),
                    PINNED_START_BRANCH_CHECK_CAPABILITY.to_owned(),
                    GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY.to_owned(),
                    "branch-rule-credentials-v1".to_owned(),
                ])
                .chain(
                    self.config
                        .supports_opencode_auth
                        .then(|| OPENCODE_AUTH_CAPABILITY.to_string()),
                )
                .chain(
                    self.stdio_mcp_available
                        .then(|| MCP_STDIO_CAPABILITY.to_string()),
                )
                .chain(
                    self.toolchains_available
                        .then(|| TOOLCHAINS_CAPABILITY.to_string()),
                )
                .collect(),
            capacity: cached_capacity().await,
            instance_id: Some(self.instance_id),
            draining: *stopping.borrow_and_update(),
        };
        let mut draining_announced =
            matches!(&handshake, WireSignal::Handshake { draining: true, .. });
        // Handshake and ActiveAgents are fresh logical snapshots for each WS
        // session, so each receives a fresh signal identity on reconnect.
        let handshake_json = serde_json::to_string(
            &handshake
                .into_envelope(Uuid::new_v4())
                .with_delivery_metadata(crate::types::emission_time_ms(), None),
        )?;
        send_bounded(
            &mut sink,
            tungstenite::Message::Text(handshake_json.into()),
            "control-plane Handshake send",
        )
        .await?;

        // Socket authority is connection-local; admitted keys remain process-owned.
        let mut admitting_shutdown = self.shutdown.clone();
        tokio::time::timeout(Duration::from_secs(30),async {
            loop {
                tokio::select! {
                    _=admitting_shutdown.changed()=>return Err::<(),Box<dyn std::error::Error+Send+Sync>>("shutdown during admission".into()),
                    frame=stream.next()=>match frame {
                        Some(Ok(tungstenite::Message::Text(text)))=> {
                            let ack:HandshakeAck=serde_json::from_str(&text).map_err(|_|"invalid handshake acknowledgement")?;
                            if ack.max_agent_file_bytes == 0 { return Err("invalid agent file cap".into()); }
                            self.engine.max_agent_file_bytes.store(ack.max_agent_file_bytes, std::sync::atomic::Ordering::Release);
                            let proof=match &admission.mode {
                                AdmissionMode::Local {..}=>broker.as_ref().expect("local broker").accept_ack(connection_id,ack,admission.token.clone())?,
                                AdmissionMode::Trustee(identity)=>crate::kbs::client::trustee_proof(connection_id,ack,admission.token.clone(),&identity.key()?)?,
                            };
                            if let Some(state) = self.engine.toolchains() {
                                state.mark_admitted();
                            }
                            self.engine.signal_sender().snapshots.start();
                            let json=serde_json::to_string(&proof)?;
                            send_bounded(&mut sink, tungstenite::Message::Text(json.into()), "control-plane admission proof send").await?;
                            return Ok(());
                        }
                        Some(Ok(tungstenite::Message::Ping(payload)))=>send_bounded(&mut sink, tungstenite::Message::Pong(payload), "control-plane admission Pong send").await?,
                        Some(Ok(tungstenite::Message::Pong(_)))=>{},
                        Some(Ok(tungstenite::Message::Close(Some(frame)))) if u16::from(frame.code)==4001=>{self.readmit.store(true,Ordering::Release);return Err("readmission required".into());},
                        Some(Ok(tungstenite::Message::Close(Some(frame)))) if u16::from(frame.code)==RUNTIME_ALREADY_CONNECTED_CLOSE_CODE=>return Err(Box::new(RuntimeAlreadyConnected{reason:frame.reason.to_string()})),
                        Some(Ok(tungstenite::Message::Close(_)))|None=>return Err("closed during admission".into()),
                        Some(Err(error))=>return Err(error.into()),
                        _=>return Err("invalid admission frame".into()),
                    }
                }
            }
        }).await.map_err(|_|"handshake acknowledgement timeout")??;
        drop(broker);

        // --- ActiveAgents ---
        let records = self.engine.active_agents().await;
        let agents: Vec<_> = records.iter().map(wire::agent_record_to_snapshot).collect();
        let (stream_epoch, state_sequence_high_water) = durable.stream_barrier().await?;
        let snapshot_digest =
            wire::active_agents_snapshot_digest(&agents, stream_epoch, state_sequence_high_water);
        let active = WireSignal::ActiveAgents {
            connection_id,
            stream_epoch,
            state_sequence_high_water,
            snapshot_digest,
            agents,
        };
        let active_json = serde_json::to_string(
            &active
                .into_envelope(Uuid::new_v4())
                .with_delivery_metadata(crate::types::emission_time_ms(), None),
        )?;
        send_bounded(
            &mut sink,
            tungstenite::Message::Text(active_json.into()),
            "control-plane ActiveAgents send",
        )
        .await?;
        self.engine.signal_sender().advance_connection_epoch();
        *session_started = Some(tokio::time::Instant::now());
        if draining_announced {
            self.draining_announced.send_replace(true);
        } else if *stopping.borrow_and_update() {
            self.send_runtime_draining(&mut sink).await?;
            draining_announced = true;
        }

        tracing::info!(
            runtime_id = %self.config.runtime_id,
            active_agents = records.len(),
            "connected to control plane"
        );

        // Start the first sweep after both startup snapshots are sent. Its
        // metadata claims and recursive deletes run independently of the socket.
        if !self.export_cleanup_started.swap(true, Ordering::AcqRel) {
            if let Some(cleanup_root) = self.engine.export_cleanup_root() {
                let cleanup_store = durable.clone();
                let capture_engine = self.engine.clone();
                let mut cleanup_shutdown = self.shutdown.clone();
                tokio::spawn(async move {
                    let mut interval = tokio::time::interval(Duration::from_secs(60));
                    loop {
                        tokio::select! {
                            _ = interval.tick() => {
                                crate::engine::session_export::sweep_pending_export_cleanups(
                                    &cleanup_store,
                                    &cleanup_root,
                                ).await;
                                capture_engine.sweep_fork_captures().await;
                            }
                            changed = cleanup_shutdown.changed() => {
                                if changed.is_err() || *cleanup_shutdown.borrow() { break; }
                            }
                        }
                    }
                });
            }
        }

        // --- Session loop ---
        let mut shutdown = self.shutdown.clone();

        // Commands and post-ACK lifecycle work share one bounded worker that
        // keeps per-agent order (see `lanes`).
        // Nothing that can emit a durable signal is awaited by this socket
        // reader, so SignalAck/Close/Ping/Pong admission remains live even when
        // the outbox is full.
        let (ack_tx, mut ack_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        // Keep the receive branch pending even if the worker exits unexpectedly;
        // otherwise a closed receiver would be immediately-ready on every loop.
        let _ack_sender_guard = ack_tx.clone();
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let _session_end = SessionEndGuard::start(tunnels.clone(), self.engine.clone());
        // Up to DELIVERY_WINDOW durable entries, and DELIVERY_WINDOW_BYTES of
        // them, are on the wire unacknowledged.
        // The window is per session: a reconnect resends the FIFO from its head.
        // Newly emitted signals keep spilling to disk while the window is full.
        let telemetry = self.telemetry.clone();
        #[cfg(test)]
        let byte_cap = self
            .delivery_window_bytes_override
            .unwrap_or(DELIVERY_WINDOW_BYTES);
        #[cfg(not(test))]
        let byte_cap = DELIVERY_WINDOW_BYTES;
        let mut delivery = DeliveryWindow::new(byte_cap, durable.agent_tasks());
        let mut pending_request = Some(Box::pin(durable.pending_window(
            Vec::new(),
            DELIVERY_WINDOW,
            DELIVERY_TASK_SHARE,
        )));
        let mut pending_wakeup = false;
        let mut ack_request: Option<AckRequest> = None;
        let mut permit_request: Option<PermitRequest> = None;
        // Dedicated aggregate diagnostics while connected. No offline samples.
        // Disk queries have their own select arm so a slow writer cannot stop ACK admission.
        let stats_period = Duration::from_secs(30);
        let mut stats_timer =
            tokio::time::interval_at(tokio::time::Instant::now() + stats_period, stats_period);
        stats_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut stats_request: Option<
            std::pin::Pin<
                Box<
                    dyn std::future::Future<Output = std::io::Result<outbox::OutboxDeliveryStats>>
                        + Send
                        + '_,
                >,
            >,
        > = None;
        let mut acks_since_last = 0usize;
        let mut stats_started = tokio::time::Instant::now();

        let mut refresh_request = self.trustee_refresh(&admission);
        let mut pending_refresh: Option<crate::kbs::SecretString> = None;
        let mut trustee_admission_pending = matches!(admission.mode, AdmissionMode::Trustee(_));

        let toolchains = self.engine.toolchains();
        let mut toolchain_changes =
            toolchains.map(crate::toolchain::ToolchainState::status_changes);
        let mut toolchain_proven = false;
        let mut sent_toolchain_signals = HashSet::new();

        // --- Liveness ping ---
        // Actively detect a silently half-open connection (LB / NAT idle
        // timeout, network partition, CP vanished without a TCP FIN). Without
        // this the select below could park on `stream.next()` forever with no
        // signal to send, so `connect_and_run_session` would never return and
        // the reconnect backoff in `run()` would never fire. First tick is
        // delayed one full interval so we don't ping the instant we connect.
        let mut ping_timer = tokio::time::interval_at(
            tokio::time::Instant::now() + self.config.ping_interval,
            self.config.ping_interval,
        );
        ping_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // True once a ping has been sent and not yet answered by any inbound
        // frame. A tick that finds this still set means the peer went a full
        // interval without a single byte back → treat the connection as dead.
        let mut awaiting_pong = false;

        // [ws-liveness-debug] Instants for diagnosing liveness-ping timeouts:
        // when we last received ANY inbound frame, and when we last sent a ping.
        let mut last_inbound = tokio::time::Instant::now();
        let mut ping_sent_at = tokio::time::Instant::now();

        loop {
            let redaction_deadline = delivery
                .redaction_deadline()
                .unwrap_or_else(|| std::time::Instant::now() + Duration::from_secs(86_400));
            tokio::select! {
                refreshed = &mut refresh_request => {
                    let token=refreshed?;
                    let bytes=serde_json::to_string(&crate::kbs::client::TokenRefresh{v:wire::PROTOCOL_VERSION,kind:"tokenRefresh",admission_token:token.clone()})?;
                    send_bounded(&mut sink, tungstenite::Message::Text(bytes.into()), "control-plane token refresh send").await?;
                    pending_refresh=Some(token);
                    refresh_request=Box::pin(std::future::pending());
                }
                _ = async {
                    if matches!(admission.mode,AdmissionMode::Trustee(_)) {
                        let seconds=admission.expires_at().unwrap_or(0).saturating_sub(crate::types::emission_time_ms()/1000);
                        tokio::time::sleep(Duration::from_secs(seconds)).await;
                    } else { std::future::pending::<()>().await; }
                } => {
                    self.readmit.store(true,Ordering::Release);
                    return Err("Trustee token expired".into());
                }

                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(redaction_deadline)) => {
                    delivery.flush_masked_telemetry(&mut sink).await?;
                }

                // Forward engine signals to the control plane.
                sig_result = sig_rx.recv() => {
                    match sig_result {
                        Ok(signal) => {
                            if matches!(signal, Signal::PtyOutput { .. }) {
                                let stamped = StampedSignal {
                                    signal_id: Uuid::new_v4(),
                                    state_order: None,
                                    signal,
                                };
                                if let Err(error) = self.forward_signal(&mut sink, &stamped).await {
                                // PTY output is deliberately ephemeral. Never
                                // let it enter or displace the durable outbox.
                                    return Err(error.into());
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            tracing::warn!(n, "signal broadcast lagged, dropped signals");
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            tracing::info!("signal broadcast closed");
                            break;
                        }
                    }
                }

                // Coalesced wakeup for newly fsynced durable entries. Missing
                // a counter value is harmless: the on-disk FIFO is drained by
                // ACK, not by notification count.
                changed = persisted_rx.changed() => {
                    if changed.is_ok() {
                        pending_wakeup = true;
                        if pending_request.is_none() && delivery.has_room() {
                            pending_wakeup = false;
                            pending_request = Some(Box::pin(
                                durable.pending_window(
                                delivery.in_window(),
                                delivery.room(),
                                DELIVERY_TASK_SHARE,
                            ),
                            ));
                        }
                    }
                }

                // Terminal shutdown began while this session is live. Sent
                // before `begin_shutdown` lets agent shutdown produce terminal
                // signals, which it waits for.
                changed = stopping.changed(), if !draining_announced => {
                    if changed.is_ok() && *stopping.borrow_and_update() {
                        self.send_runtime_draining(&mut sink).await?;
                        draining_announced = true;
                    }
                }

                _ = async {
                    if let Some(changes) = toolchain_changes.as_mut() {
                        let _ = changes.changed().await;
                    }
                }, if toolchain_proven => {
                    if let Some(state) = toolchains {
                        send_toolchain_status(&mut sink, state, &mut sent_toolchain_signals).await?;
                    }
                }

                // Catalog notifications carry no snapshot and never wait for outbox ACKs.
                _ = self.catalog_updates.changed() => {
                    self.send_catalog_update(&mut sink).await?;
                }

                // Telemetry follows the durable entries it was emitted after.
                _ = telemetry.notified() => {
                    delivery
                        .flush(&mut sink, &telemetry)
                        .await?;
                }

                result = async {
                    match pending_request.as_mut() {
                        Some(request) => request.await,
                        None => std::future::pending().await,
                    }
                } => {
                    pending_request = None;
                    let window = result?;
                    let fetched = window.entries.len();
                    delivery.extend(window);
                    delivery
                        .flush(&mut sink, &telemetry)
                        .await?;
                    if (pending_wakeup || fetched > 0) && delivery.has_room() {
                        pending_wakeup = false;
                        pending_request = Some(Box::pin(
                            durable.pending_window(
                                delivery.in_window(),
                                delivery.room(),
                                DELIVERY_TASK_SHARE,
                            ),
                        ));
                    }
                }

                result = async {
                    match ack_request.as_mut() {
                        Some(request) => request.await,
                        None => std::future::pending().await,
                    }
                } => {
                    acks_since_last += result?.len();
                    delivery.complete_batch();
                    // Freed bytes may admit entries the byte cap held back.
                    delivery
                        .flush(&mut sink, &telemetry)
                        .await?;
                    if let Some(head) = delivery.acknowledged_below() {
                        telemetry.prune_acknowledged(head);
                    }
                    ack_request = delivery.submit_batch(durable);
                    if pending_request.is_some() {
                        // The fetch in flight counted the released entries:
                        // fetch again once it completes, even if it comes
                        // back empty.
                        pending_wakeup = true;
                    } else if delivery.has_room() {
                        pending_wakeup = false;
                        pending_request = Some(Box::pin(
                            durable.pending_window(
                                delivery.in_window(),
                                delivery.room(),
                                DELIVERY_TASK_SHARE,
                            ),
                        ));
                    }
                }

                // A teardown permit freed up for an ACKed exit that was waiting.
                result = async {
                    match permit_request.as_mut() {
                        Some(request) => request.await,
                        None => std::future::pending().await,
                    }
                } => {
                    let permit = result.map_err(|_| {
                        std::io::Error::other("session work queue closed")
                    })?;
                    delivery.grant_permit(permit);
                    permit_request = delivery.permit_request(work_tx);
                    if ack_request.is_none() {
                        ack_request = delivery.submit_batch(durable);
                    }
                }

                // Receive commands from the control plane.
                ws_msg = stream.next() => {
                    // Any inbound frame — command, Pong, Ping, Binary, even a
                    // Close — proves the peer is alive, so clear the liveness
                    // flag. The control plane's `ws` server auto-pongs our
                    // pings, which satisfies this even when it is otherwise idle.
                    // [ws-liveness-debug] When this frame is the pong that clears
                    // a pending ping, log its round-trip time.
                    if awaiting_pong {
                        tracing::info!(
                            pong_rtt_ms = ping_sent_at.elapsed().as_millis() as u64,
                            "[ws-liveness-debug] inbound frame cleared awaiting_pong"
                        );
                    }
                    last_inbound = tokio::time::Instant::now();
                    awaiting_pong = false;
                    if trustee_admission_pending && matches!(&ws_msg,Some(Ok(tungstenite::Message::Text(_)|tungstenite::Message::Ping(_)|tungstenite::Message::Pong(_)))) {
                        tracing::info!("trustee admission established");
                        trustee_admission_pending=false;
                    }
                    match ws_msg {
                        Some(Ok(tungstenite::Message::Text(ref text))) => {
                            tracing::info!(len = text.len(), "inbound command");
                            if let Some(release) = parse_signal_release(text)? {
                                let id = match &release {
                                    SignalRelease::Ack(id) | SignalRelease::Reject(id, _) => *id,
                                };
                                if sent_toolchain_signals.contains(&id) {
                                    if let Some(state) = toolchains {
                                        if state.release_status(id) && matches!(release, SignalRelease::Reject(..)) {
                                            tracing::warn!(signal_id = %id, "control plane rejected toolchain install status");
                                        }
                                    }
                                    continue;
                                }
                                match release {
                                    SignalRelease::Ack(signal_id) => {
                                        delivery.observe_ack(signal_id, work_tx)?;
                                    }
                                    SignalRelease::Reject(signal_id, rejection) => {
                                        delivery.observe_reject(signal_id, rejection, work_tx)?;
                                    }
                                }
                                if permit_request.is_none() {
                                    permit_request = delivery.permit_request(work_tx);
                                }
                                if ack_request.is_none() {
                                    ack_request = delivery.submit_batch(durable);
                                }
                            } else if serde_json::from_str::<serde_json::Value>(text).ok().is_some_and(|v|v["kind"]=="tokenRefreshAck") {
                                let ack:crate::kbs::client::TokenRefreshAck=serde_json::from_str(text).map_err(|_|"invalid token refresh acknowledgement")?;
                                let token=pending_refresh.take().ok_or("unexpected token refresh acknowledgement")?;
                                let mut fresh=(*admission).clone(); fresh.token=token;
                                if ack.v!=wire::PROTOCOL_VERSION || ack.kind!="tokenRefreshAck" || Some(ack.exp)!=fresh.expires_at() || ack.exp<=crate::types::emission_time_ms()/1000 {return Err("invalid refresh expiry".into());}
                                admission=Arc::new(fresh);
                                *self.admission.lock().await=Some(admission.clone());
                                refresh_request=self.trustee_refresh(&admission);
                                tracing::info!("token refresh acknowledged");
                            } else if !*self.command_shutdown.borrow() {
                                let configure = self.admit_command(&admission.account_id, text, &admission.account_keys, &ack_tx, &tunnels, work_tx)?;
                                if configure && !toolchain_proven {
                                    if let Some(state) = toolchains {
                                        toolchain_proven = true;
                                        send_toolchain_status(&mut sink, state, &mut sent_toolchain_signals).await?;
                                    }
                                }
                            }
                        }
                        Some(Ok(tungstenite::Message::Close(Some(ref frame)))) if u16::from(frame.code) == 4001 => {
                            self.readmit.store(true,Ordering::Release);
                            return Err("readmission required".into());
                        }
                        Some(Ok(tungstenite::Message::Close(Some(ref frame))))
                            if u16::from(frame.code) == RUNTIME_ALREADY_CONNECTED_CLOSE_CODE =>
                        {
                            return Err(Box::new(RuntimeAlreadyConnected {
                                reason: frame.reason.to_string(),
                            }));
                        }
                        Some(Ok(tungstenite::Message::Close(_))) | None => {
                            tracing::info!(runtime_id = %self.config.runtime_id, "disconnected from control plane");
                            break;
                        }
                        Some(Ok(tungstenite::Message::Ping(payload))) => {
                            send_bounded(&mut sink, tungstenite::Message::Pong(payload), "control-plane Pong send").await?;
                        }
                        Some(Ok(_)) => {
                            // Pong/Binary — no dispatch needed. Inbound Pongs
                            // only reset `awaiting_pong`, done above for every
                            // frame.
                        }
                        Some(Err(e)) => {
                            tracing::warn!("WebSocket read error: {e}");
                            break;
                        }
                    }
                }

                // The ordered worker never owns the socket sink; completed
                // command ACKs return here in per-lane admission order.
                Some(ack) = ack_rx.recv() => {
                    let mut ack_value = serde_json::to_value(&ack)?;
                    crate::redaction_policy::redact_command_ack(
                        crate::redaction::global(),
                        &mut ack_value,
                        ack.content_policy,
                    );
                    let ack_json = serde_json::to_string(&ack_value)?;
                    if let Err(e) = send_bounded(&mut sink, tungstenite::Message::Text(ack_json.into()), "control-plane command ACK send").await {
                        return Err(e.into());
                    }
                }

                _ = stats_timer.tick(), if stats_request.is_none() => {
                    stats_request = Some(Box::pin(durable.delivery_stats()));
                }
                result = async {
                    match stats_request.as_mut() {
                        Some(request) => request.await,
                        None => std::future::pending().await,
                    }
                } => {
                    stats_request = None;
                    if let Ok(stats) = result {
                        log_delivery_stats(&self.config.runtime_id, stats, delivery.occupancy(), acks_since_last, stats_started.elapsed());
                        acks_since_last = 0;
                        stats_started = tokio::time::Instant::now();
                    }
                }

                // Liveness ping — detect a silently dead connection.
                _ = ping_timer.tick() => {
                    if awaiting_pong {
                        // The previous ping went a full interval without any
                        // inbound frame in reply: the connection is dead. Abort
                        // session-local tunnels and surface an error so the
                        // outer loop reconnects with backoff.
                        // [ws-liveness-debug] Report how long we went without any
                        // inbound frame and since the unanswered ping was sent.
                        tracing::warn!(
                            since_inbound_ms = last_inbound.elapsed().as_millis() as u64,
                            since_ping_sent_ms = ping_sent_at.elapsed().as_millis() as u64,
                            "liveness ping unanswered; treating connection as dead"
                        );
                        return Err("liveness ping timeout".into());
                    }
                    // [ws-liveness-debug] Time the ping write itself: a slow send
                    // here means our TX is backpressured (the app/network is not
                    // reading), so even the ping never leaves — distinct from a
                    // ping that leaves but is never answered.
                    let ping_send_start = tokio::time::Instant::now();
                    if let Err(e) = send_bounded(&mut sink, tungstenite::Message::Ping(self.resources.payload().to_vec().into()), "control-plane Ping send").await {
                        // Socket is already gone — reconnect.
                        return Err(e.into());
                    }
                    let ping_send_ms = ping_send_start.elapsed().as_millis() as u64;
                    ping_sent_at = tokio::time::Instant::now();
                    awaiting_pong = true;
                    tracing::info!(
                        ping_send_ms,
                        since_inbound_ms = last_inbound.elapsed().as_millis() as u64,
                        "[ws-liveness-debug] liveness ping sent"
                    );
                }

                // Shutdown.
                _ = shutdown.changed() => {
                    if is_shutdown(&shutdown) {
                        tracing::info!("shutdown during session");
                        let _ = send_bounded(&mut sink, tungstenite::Message::Close(None), "control-plane Close send").await;
                        break;
                    }
                }
            }
        }

        Ok(())
    }

    /// Non-durable, like `ActiveAgents`: it describes this session only.
    async fn send_runtime_draining<S>(&self, sink: &mut S) -> Result<(), tungstenite::Error>
    where
        S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
    {
        let json = serde_json::to_string(
            &WireSignal::RuntimeDraining {}
                .into_envelope(Uuid::new_v4())
                .with_delivery_metadata(crate::types::emission_time_ms(), None),
        )
        .expect("draining notice serializes");
        send_bounded(
            sink,
            tungstenite::Message::Text(json.into()),
            "control-plane RuntimeDraining send",
        )
        .await?;
        tracing::info!("shutdown: told the control plane this runtime is draining");
        self.draining_announced.send_replace(true);
        Ok(())
    }

    async fn send_catalog_update<S>(&self, sink: &mut S) -> Result<(), tungstenite::Error>
    where
        S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
    {
        // Consume before sending so a concurrent swap remains dirty.
        if !self.catalog_updates.dirty.swap(false, Ordering::AcqRel) {
            return Ok(());
        }
        let signal = WireSignal::AdapterCatalogUpdated {
            adapters: self.config.adapter_catalog.entries(),
        };
        let mut value = serde_json::to_value(
            signal
                .into_envelope(Uuid::new_v4())
                .with_delivery_metadata(crate::types::emission_time_ms(), None),
        )
        .expect("catalog wire fields serialize");
        crate::redaction::redact_content_json(&mut value);
        let json = serde_json::to_string(&value).expect("catalog JSON serializes");
        if let Err(error) = send_bounded(
            sink,
            tungstenite::Message::Text(json.into()),
            "control-plane catalog send",
        )
        .await
        {
            self.mark_catalog_dirty();
            return Err(error);
        }
        Ok(())
    }

    /// Serialize and send an ephemeral PTY signal. Durable signals are already
    /// serialized in the outbox and never pass through this helper.
    async fn forward_signal<S>(
        &self,
        sink: &mut S,
        stamped: &StampedSignal,
    ) -> Result<(), tungstenite::Error>
    where
        S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
    {
        let wire_signal = wire::signal_to_wire(&stamped.signal, stamped.state_order);
        let mut value = match serde_json::to_value(wire_signal.into_envelope(stamped.signal_id)) {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!(signal_type = %stamped.signal.to_log(), "failed to serialize signal: {error}");
                return Ok(());
            }
        };
        crate::redaction::redact_content_json(&mut value);
        for frame in crate::redaction_policy::rechunk_stream_frame(value) {
            let json = serde_json::to_string(&frame).expect("PTY JSON serializes");
            send_bounded(
                sink,
                tungstenite::Message::Text(json.into()),
                "control-plane telemetry send",
            )
            .await?;
        }
        Ok(())
    }

    async fn teardown_agent_services(
        &self,
        agent_id: &str,
        execution_generation: Option<u64>,
        spawn_incarnation_id: Option<Uuid>,
        superseded: Vec<ExitedAgentKey>,
    ) {
        let agent_id = AgentId::new(agent_id);
        match self
            .engine
            .cleanup_exited_agent_services(
                &agent_id,
                execution_generation,
                spawn_incarnation_id,
                superseded,
            )
            .await
        {
            Ok(true) => return,
            Ok(false) => {}
            Err(error) => {
                tracing::error!(%error, agent = %agent_id, "durable exited-agent service cleanup failed");
                return;
            }
        }
        self.engine
            .stop_dev_server_for_agent_execution(
                &agent_id,
                execution_generation,
                spawn_incarnation_id,
            )
            .await;
        self.engine
            .teardown_playwright_for_agent_execution(
                &agent_id,
                execution_generation,
                spawn_incarnation_id,
            )
            .await;
    }

    async fn enqueue_recovered_service_cleanup(
        durable: &DurableSignalStore,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> std::io::Result<SessionWorkerTask> {
        let records = durable.pending_exited_agents().await?;
        let work_tx = work_tx.clone();
        // Recovery admission runs alongside reconnect. A full work queue or
        // outbox must leave the socket free to connect and drain retained signals.
        Ok(SessionWorkerTask(tokio::spawn(async move {
            for record in records {
                if record.phase == ExitedAgentPhase::AckObserved
                    && record.service_disposition == ExitedAgentDisposition::Pending
                    && work_tx
                        .send(SessionWork::TeardownAgentServices {
                            agent_id: record.agent_id,
                            execution_generation: record.execution_generation,
                            spawn_incarnation_id: record.spawn_incarnation_id,
                            superseded: Vec::new(),
                        })
                        .await
                        .is_err()
                {
                    break;
                }
            }
        })))
    }

    fn admit_command(
        &self,
        admitted_account_id: &str,
        text: &str,
        keys: &AccountKeyStore,
        ack_tx: &mpsc::Sender<CommandAckMessage>,
        tunnels: &Arc<std::sync::Mutex<TunnelMap>>,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        let send_ack = |ack| {
            ack_tx
                .try_send(ack)
                .map_err(|_| "command ACK queue full".into())
        };
        let is_configure = |msg: &ControlPlaneMessage| {
            matches!(&msg.command, wire::WireCommand::ConfigureToolchains(_))
        };
        let replay_is_configure = || {
            self.toolchains_available
                && serde_json::from_str::<ControlPlaneMessage>(text)
                    .is_ok_and(|msg| is_configure(&msg))
        };
        let value: serde_json::Value =
            serde_json::from_str(text).map_err(|_| "invalid command envelope")?;
        // A different protocol can carry a completely different payload.
        // Refuse it by envelope version before decoding today's WireCommand,
        // reserving a replay slot, or opening any secrets.
        if value.get("kind").and_then(|v| v.as_str()) == Some("command") {
            if let (Some(id), Some(version)) = (
                value.get("commandId").and_then(|v| v.as_str()),
                value
                    .get("v")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u8::try_from(v).ok()),
            ) {
                if let Err(error) = wire::validate_protocol_version(version) {
                    return send_ack(CommandAckMessage::rejected(id.to_owned(), error))
                        .map(|()| false);
                }
            }
        }
        let identity = command_replay_identity_from_value(&value);
        drop(value);
        if let Some((id, fingerprint)) = &identity {
            let reservation = self
                .completed_commands
                .lock()
                .expect("command cache poisoned")
                .reserve(id, fingerprint, ack_tx);
            match reservation {
                Reservation::Cached(ack) => return send_ack(ack).map(|()| replay_is_configure()),
                Reservation::Waiting => return Ok(replay_is_configure()),
                Reservation::New => {}
            }
        }
        let parsed = (|| {
            let mut msg: ControlPlaneMessage =
                serde_json::from_str(text).map_err(|_| "invalid command".to_string())?;
            wire::validate_protocol_compatibility(&msg)?;
            refuse_unavailable_stdio_mcp(&msg.command, self.stdio_mcp_available)?;
            if let wire::WireCommand::RewrapAccountSecrets { account_id, .. } = &msg.command {
                if account_id != admitted_account_id {
                    return Err("target_unavailable".into());
                }
            }
            msg.command.open_secrets(keys)?;
            Ok::<_, String>(msg)
        })();
        let msg = match parsed {
            Ok(msg) => msg,
            Err(error) => {
                if let Some((id, _)) = identity {
                    self.completed_commands
                        .lock()
                        .expect("command cache poisoned")
                        .cancel(&id);
                    return send_ack(CommandAckMessage::rejected(id, error)).map(|()| false);
                }
                return Err("invalid command envelope".into());
            }
        };
        let configure = is_configure(&msg);
        let removal = match &msg.command {
            WireCommand::RemoveCheckout(request) | WireCommand::RemoveAgent(request) => {
                Some(AgentId::new(request.agent_id()))
            }
            _ => None,
        };
        let busy = || {
            self.completed_commands
                .lock()
                .expect("command cache poisoned")
                .cancel(&msg.command_id);
            send_ack(CommandAckMessage::accepted_with_result(
                msg.command_id.clone(),
                crate::engine::agent_removal::busy_answer(),
            ))
            .map(|()| false)
        };
        let removal_permit = if let Some(agent) = removal.as_ref() {
            if self.engine.removal_would_interrupt_read(agent) {
                return busy();
            }
            match self.removal_slots.clone().try_acquire_owned() {
                Ok(permit) => Some(permit),
                Err(_) => return busy(),
            }
        } else {
            None
        };
        let slot = match work_tx.try_reserve() {
            Ok(slot) => slot,
            Err(_) if removal.is_some() => return busy(),
            Err(error) => {
                if let Some((id, _)) = identity {
                    self.completed_commands
                        .lock()
                        .expect("command cache poisoned")
                        .cancel(&id);
                }
                return Err(std::io::Error::other(format!(
                    "session work queue unavailable: {error}"
                ))
                .into());
            }
        };
        slot.send(SessionWork::Command {
            text: text.to_string(),
            opened: Some(Box::new(msg)),
            ack_tx: ack_tx.clone(),
            tunnels: tunnels.clone(),
            removal_permit,
            admitted_at: std::time::Instant::now(),
        });
        Ok(configure)
    }

    /// Run admitted work with per-agent ordering. Items that share a lane run
    /// in admission order; items on disjoint lanes run concurrently. At most
    /// `SESSION_WORK_CAPACITY` items are running or waiting here; past that the
    /// worker stops draining `work_rx`, so admission saturates and ends the
    /// session.
    async fn run_session_worker(self, mut work_rx: mpsc::Receiver<SessionWork>) {
        let mut lanes = lanes::LaneScheduler::new();
        let mut running = tokio::task::JoinSet::new();
        let mut running_lanes = HashMap::new();
        let mut open = true;
        let mut revoked = self.revoked.subscribe();
        let mut draining = false;
        loop {
            if !draining && *revoked.borrow() {
                draining = true;
                work_rx.close();
                lanes.retain(session_work_is_removal);
            }
            for (keys, work) in lanes.take_ready() {
                let client = self.clone();
                let job = running.spawn(async move { client.run_session_work(work).await });
                running_lanes.insert(job.id(), keys);
            }
            let admitted = lanes.waiting_len() + running.len();
            if !open && admitted == 0 {
                break;
            }
            tokio::select! {
                biased;
                _ = revoked.wait_for(|revoked| *revoked), if !draining => {}
                work = work_rx.recv(), if open && admitted < SESSION_WORK_CAPACITY => match work {
                    Some(work) if !draining || session_work_is_removal(&work) => {
                        let keys = session_work_lane_keys(&work);
                        lanes.push(keys, work);
                    }
                    Some(_) => {}
                    None => open = false,
                },
                Some(done) = running.join_next_with_id(), if !running.is_empty() => {
                    let id = match done {
                        Ok((id, ())) => id,
                        Err(error) => {
                            tracing::error!(%error, "ordered session work ended abnormally");
                            error.id()
                        }
                    };
                    if let Some(keys) = running_lanes.remove(&id) {
                        lanes.release(&keys);
                    }
                }
            }
        }
    }

    async fn run_session_work(self, work: SessionWork) {
        match work {
            SessionWork::Command {
                text,
                opened,
                ack_tx,
                tunnels,
                removal_permit: _removal_permit,
                admitted_at,
            } => {
                let lane_wait = admitted_at.elapsed();
                let replay_identity = command_replay_identity(&text);
                let purge = opened.as_ref().is_some_and(|msg| {
                    matches!(&msg.command, WireCommand::PurgeAgentSession { .. })
                });
                if let Some((command_id, fingerprint)) = replay_identity.as_ref() {
                    let cached = {
                        self.completed_commands
                            .lock()
                            .expect("command cache poisoned")
                            .get(command_id, fingerprint)
                    };
                    if let Some(ack) = cached {
                        self.deliver_command_ack(&ack_tx, ack).await;
                        return;
                    }
                }
                let outcome = self
                    .handle_command_message(&text, opened, &tunnels, lane_wait)
                    .await;
                if let Some(CommandOutcome { ack, cache }) = outcome {
                    let mut recipients = vec![ack_tx.clone()];
                    if let Some((command_id, fingerprint)) = replay_identity {
                        let waiters = {
                            let mut completed = self
                                .completed_commands
                                .lock()
                                .expect("command cache poisoned");
                            let waiters = completed
                                .inflight
                                .remove(&command_id)
                                .map(|(_, waiters)| waiters)
                                .unwrap_or_default();
                            // Busy proves admission had no side effects. A stable command id
                            // must be eligible for admission after cleanup completes.
                            if cache == AckCacheDisposition::Store
                                && ack.error_code.as_deref()
                                    != Some("workspace_cleanup_in_progress")
                                && !(purge && !ack.accepted)
                            {
                                completed.insert(command_id, fingerprint, ack.clone());
                            }
                            waiters
                        };
                        if !waiters.is_empty() {
                            recipients = waiters;
                        }
                    }
                    for recipient in recipients {
                        self.deliver_command_ack(&recipient, ack.clone()).await;
                    }
                }
            }
            SessionWork::TeardownAgentServices {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                superseded,
            } => {
                let mut revoked = self.revoked.subscribe();
                tokio::select! {
                    biased;
                    _ = revoked.wait_for(|revoked| *revoked) => {}
                    () = self.teardown_agent_services(
                        &agent_id, execution_generation, spawn_incarnation_id, superseded,
                    ) => {}
                }
            }
        }
    }

    async fn deliver_command_ack(
        &self,
        tx: &mpsc::Sender<CommandAckMessage>,
        ack: CommandAckMessage,
    ) {
        let mut revoked = self.revoked.subscribe();
        tokio::select! {
            biased;
            _ = revoked.wait_for(|revoked| *revoked) => {}
            _ = tx.send(ack) => {}
        }
    }

    async fn handle_command_message(
        &self,
        text: &str,
        opened: Option<Box<ControlPlaneMessage>>,
        tunnels: &Arc<std::sync::Mutex<TunnelMap>>,
        lane_wait: Duration,
    ) -> Option<CommandOutcome> {
        let msg = match opened {
            Some(msg) => *msg,
            None => serde_json::from_str(text).ok()?,
        };
        let policy = crate::redaction_policy::command_ack_policy(&msg.command);
        let removal = is_removal_command(&msg.command);
        let _command = self.command_gate.read().await;
        let mut stopping = self.command_shutdown.subscribe();
        let mut revoked = self.revoked.subscribe();
        tokio::select! {
            biased;
            // A cancelled handler may have dispatched work before its next
            // await. Leave its result ambiguous rather than sending a rejection.
            _ = stopping.wait_for(|stop| *stop) => None,
            _ = revoked.wait_for(|revoked| *revoked), if !removal => None,
            result = self.handle_admitted_command_message(msg, tunnels, lane_wait) => {
                let mut outcome = result;
                outcome.ack.content_policy = policy;
                Some(outcome)
            },
        }
    }

    async fn handle_admitted_command_message(
        &self,
        msg: ControlPlaneMessage,
        tunnels: &Arc<std::sync::Mutex<TunnelMap>>,
        lane_wait: Duration,
    ) -> CommandOutcome {
        let command_id = msg.command_id.clone();
        if let Err(error) = wire::validate_protocol_compatibility(&msg) {
            return CommandAckMessage::rejected(command_id, error).into();
        }

        // Before dispatching SpawnAgent, start MCP proxy if configured and
        // register it in the engine (so it survives WS reconnects).
        let command = match self.maybe_start_mcp_proxy(msg.command).await {
            Ok(command) => command,
            Err(error) => return CommandAckMessage::rejected(command_id, error).into(),
        };

        match wire::wire_command_to_command(command) {
            Ok(cmd) => {
                // ── Tunnel commands: handled here, never forwarded to engine ──
                match cmd {
                    Command::StartPreviewTunnel {
                        ref agent_id,
                        ref tunnel_id,
                        ref token,
                        service,
                    } => {
                        let ack = match self.resolve_tunnel_port(agent_id, service, tunnel_id).await
                        {
                            Ok(port) => {
                                // Resolve the tunnel URL from the runtime's own
                                // control-plane connection base, not from a
                                // (possibly CDN-fronted) absolute URL.
                                let tunnel_url = crate::preview_tunnel::build_tunnel_url(
                                    &self.config.url,
                                    tunnel_id,
                                    token,
                                );
                                // Origin rewrite is only needed for Next.js dev
                                // servers; skip it for the playwright dashboard.
                                let rewrite_origin = matches!(service, PreviewService::DevServer);
                                // Host rewrite is only needed for the playwright
                                // dashboard (Host-allowlist / DNS-rebind guard);
                                // the Next.js dev server accepts the forwarded Host.
                                let rewrite_host = matches!(service, PreviewService::Playwright);
                                let handle = tokio::spawn(crate::preview_tunnel::run_tunnel(
                                    port,
                                    tunnel_url,
                                    token.clone(),
                                    rewrite_origin,
                                    rewrite_host,
                                ));
                                tunnels
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                                    .start(tunnel_id.clone(), handle);
                                tracing::info!(
                                    %agent_id,
                                    %tunnel_id,
                                    port,
                                    ?service,
                                    "preview tunnel started"
                                );
                                CommandAckMessage::accepted(command_id)
                            }
                            Err(msg) => {
                                tracing::warn!(%msg);
                                CommandAckMessage::rejected(command_id, msg)
                            }
                        };
                        return ack.into();
                    }
                    Command::StopPreviewTunnel {
                        ref agent_id,
                        ref tunnel_id,
                        service,
                        expected_execution_generation,
                    } => {
                        if !self
                            .engine
                            .agent_generation_matches(agent_id, expected_execution_generation)
                            .await
                        {
                            let ack = CommandAckMessage::rejected(
                                command_id,
                                format!("execution generation mismatch for agent {agent_id}"),
                            );
                            return ack.into();
                        }
                        tunnels
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .stop(tunnel_id);
                        // For playwright tunnels also kill the dashboard process.
                        if matches!(service, PreviewService::Playwright) {
                            self.engine
                                .stop_playwright_dashboard_for_agent(agent_id)
                                .await;
                        }
                        tracing::info!(%tunnel_id, ?service, "preview tunnel stopped");
                        return CommandAckMessage::accepted(command_id).into();
                    }
                    _ => {}
                }

                let classify_git_read = matches!(
                    &cmd,
                    Command::FetchRepo { .. } | Command::RefreshWorktree { .. }
                );
                let agent_removal = matches!(
                    &cmd,
                    Command::RemoveCheckout { .. } | Command::RemoveAgent { .. }
                );
                let cmd_span = command_span(&cmd, &command_id, lane_wait);
                if lane_wait >= crate::timing::SLOW_OP {
                    tracing::warn!(
                        command_id = %command_id,
                        kind = cmd.kind(),
                        agent_id = cmd.agent_id().unwrap_or_default(),
                        lane_wait_ms = crate::timing::ms(lane_wait),
                        "command waited for its lane"
                    );
                }
                tracing::info!(command = %cmd.to_log(), "dispatching command on its ordered lane");
                let result = AssertUnwindSafe(
                    self.engine
                        .handle_command_with_id(cmd, Some(&command_id))
                        .instrument(cmd_span),
                )
                .catch_unwind()
                .await;
                // The stop may still publish its exit after this wait expires.
                // Deliver the rejection to current waiters, but admit a later replay.
                let cache = if matches!(
                    &result,
                    Ok(Err(
                        crate::types::RuntimeError::StopTerminalPublicationTimedOut(_)
                    ))
                ) || (agent_removal
                    && !matches!(&result, Ok(Ok(Some(body))) if body["done"].as_bool() == Some(true)))
                {
                    AckCacheDisposition::DoNotStore
                } else {
                    AckCacheDisposition::Store
                };
                let ack = match result {
                    Ok(Ok(None)) => {
                        tracing::info!(command_id = %command_id, "command accepted");
                        CommandAckMessage::accepted(command_id)
                    }
                    Ok(Ok(Some(r))) => {
                        tracing::info!(command_id = %command_id, "command accepted with result");
                        CommandAckMessage::accepted_with_result(command_id, r)
                    }
                    Ok(Err(ref e)) if agent_removal => {
                        tracing::error!(%command_id, error = %e, "agent removal failed");
                        CommandAckMessage::accepted_with_result(
                            command_id,
                            crate::engine::agent_removal::failed_answer(),
                        )
                    }
                    Ok(Err(ref e)) => {
                        tracing::warn!(command_id = %command_id, error = %e, "command rejected");
                        let mut ack = CommandAckMessage::rejected(command_id, e.to_string());
                        if let Some(code) = e.error_code() {
                            ack.error_code = Some(code.into());
                        }
                        if classify_git_read
                            || matches!(e, crate::types::RuntimeError::WorktreeGitFailed { .. })
                        {
                            ack.error_class = Some(e.error_class());
                        }
                        ack
                    }
                    Err(_) if agent_removal => {
                        tracing::error!(%command_id, "agent removal panicked");
                        CommandAckMessage::accepted_with_result(
                            command_id,
                            crate::engine::agent_removal::failed_answer(),
                        )
                    }
                    Err(_) => {
                        tracing::error!(command_id = %command_id, "command handler panicked");
                        CommandAckMessage::rejected(
                            command_id,
                            "command handler panicked".to_string(),
                        )
                    }
                };
                CommandOutcome { ack, cache }
            }
            Err(e) => CommandAckMessage::rejected(command_id, e).into(),
        }
    }

    /// Resolve the loopback port for a preview tunnel, lazily spawning the
    /// playwright dashboard if needed.
    ///
    /// - `DevServer` → look up `dev_server_port`; error if absent.
    /// - `Playwright` → return existing dashboard port if present; otherwise
    ///   spawn `playwright-cli show` (requires the agent to have a
    ///   `playwright_cache_dir`), register the handle, return the new port.
    async fn resolve_tunnel_port(
        &self,
        agent_id: &AgentId,
        service: PreviewService,
        tunnel_id: &str,
    ) -> Result<u16, String> {
        match service {
            PreviewService::DevServer => {
                self.engine.dev_server_port(agent_id).await.ok_or_else(|| {
                    format!(
                        "StartPreviewTunnel({tunnel_id}): no running dev server for agent \
                         {agent_id}"
                    )
                })
            }
            PreviewService::Playwright => {
                // Return existing dashboard port if already spawned.
                if let Some(port) = self.engine.playwright_dashboard_port(agent_id).await {
                    return Ok(port);
                }
                // Lazily spawn a new dashboard.
                let cache_dir = self
                    .engine
                    .playwright_cache_dir(agent_id)
                    .await
                    .ok_or_else(|| {
                        format!(
                            "StartPreviewTunnel({tunnel_id}): agent {agent_id} has no \
                             playwright_cache_dir (playwright not configured for this agent)"
                        )
                    })?;
                tracing::info!(
                    %agent_id,
                    %tunnel_id,
                    "spawning playwright dashboard"
                );
                let handle = crate::dev_server::start_playwright_dashboard(agent_id, &cache_dir)
                    .await
                    .map_err(|e| {
                        format!(
                            "StartPreviewTunnel({tunnel_id}): dashboard spawn failed for \
                                 agent {agent_id}: {e}"
                        )
                    })?;
                let port = handle.port;
                self.engine
                    .register_playwright_dashboard(agent_id.clone(), handle)
                    .await;
                Ok(port)
            }
        }
    }

    /// If the command is `SpawnAgent` and the MCP URL is configured, extract the
    /// session token from env, start an MCP proxy, and rewrite the MCP config to
    /// point to the local proxy. The proxy is registered in the engine (not a
    /// session-local map) so it survives WS reconnects and stays alive until the
    /// agent reaches a terminal lifecycle point.
    async fn maybe_start_mcp_proxy(&self, command: WireCommand) -> Result<WireCommand, String> {
        let upstream_origin = self
            .config
            .mcp_url
            .as_ref()
            .map(|url| url.origin().ascii_serialization());
        Ok(match command {
            WireCommand::SpawnAgent {
                agent_id,
                task_id,
                execution_generation,
                adapter_type,
                mut config,
                mut mcp_config,
                git_config,
                linked_repos,
                initial_prompt,
                session_id,
                session_resume_policy,
                fork_from,
                project_slug,
                files,
                spawn_incarnation_id,
                continue_input,
            } => {
                let token = config.env.remove("UNC_MCP_SESSION_TOKEN");
                if !mcp_config.servers.is_empty() || token.is_some() {
                    let upstream_origin = upstream_origin
                        .or_else(|| {
                            mcp_config.servers.get("unc").and_then(|entry| {
                                crate::kbs::envelope::canonical_origin(&entry.http()?.url).ok()
                            })
                        })
                        .unwrap_or_default();
                    let token = token.unwrap_or_default();
                    if mcp_config.servers.contains_key("unc")
                        && (upstream_origin.is_empty() || token.is_empty())
                    {
                        return Err("unc MCP requires a session token and valid URL".into());
                    }
                    let servers = mcp_config
                        .servers
                        .iter()
                        .filter(|(alias, _)| alias.as_str() != "unc")
                        .map(|(alias, entry)| Ok((alias.clone(), entry.clone().into_upstream()?)))
                        .collect::<Result<HashMap<_, _>, String>>()?;
                    let direct = match (execution_generation, spawn_incarnation_id.as_deref()) {
                        (generation, Some(incarnation)) => {
                            Some(crate::mcp_proxy::DirectMcpConfig {
                                execution_generation: generation,
                                spawn_incarnation_id: uuid::Uuid::parse_str(incarnation)
                                    .map_err(|_| "invalid MCP spawn incarnation")?,
                                revision: mcp_config.mcp_config_revision,
                                servers,
                                signals: self.engine.signal_sender(),
                                stdio_launchers: self.config.stdio_mcp_launchers.clone(),
                                transport: self.config.upstream_transport.clone(),
                            })
                        }
                        _ if servers.is_empty() => None,
                        _ => return Err("custom MCP requires execution identity".into()),
                    };
                    let engine = self.engine.clone();
                    let root_agent_id = AgentId::new(&agent_id);
                    let (agent_root, created_agent_root, private_root) =
                        crate::blocking::run_blocking(move || {
                            let (root, created) =
                                engine.pin_agent_root_for_spawn(&root_agent_id)?;
                            let private = engine.pin_runtime_root_for_proxy(&root_agent_id)?;
                            Ok::<_, crate::types::RuntimeError>((root, created, private))
                        })
                        .await
                        .map_err(|error| error.to_string())?
                        .map_err(|error| error.to_string())?;
                    match McpProxy::start(McpProxyConfig {
                        direct,
                        upstream_origin,
                        session_token: token.to_string(),
                        agent_id: AgentId(agent_id.clone()),
                        materialization: Some(
                            crate::materialization::MaterializationContext::new(
                                crate::materialization::Execution {
                                    agent_id: agent_id.parse().map_err(|_| {
                                        "materialization requires numeric agent id".to_string()
                                    })?,
                                    execution_generation,
                                    spawn_incarnation_id: spawn_incarnation_id
                                        .as_deref()
                                        .map(uuid::Uuid::parse_str)
                                        .transpose()
                                        .map_err(|e| format!("invalid spawn incarnation: {e}"))?
                                        .unwrap_or_else(uuid::Uuid::nil),
                                },
                                agent_root.clone(),
                                private_root.0,
                            )
                            .with_created_private_root(private_root.1),
                        ),
                        agent_root: Some(agent_root),
                        created_agent_root,
                        repository_flush: Some(repository_flush_hook(
                            Arc::downgrade(&self.engine),
                            AgentId::new(&agent_id),
                        )),
                    })
                    .await
                    {
                        Ok(proxy) => {
                            let local_base = format!("http://127.0.0.1:{}", proxy.port);
                            let headers = proxy.agent_facing_headers();
                            tracing::info!(
                                agent_id = %agent_id,
                                port = proxy.port,
                                "MCP proxy started"
                            );
                            for entry in mcp_config.servers.values_mut() {
                                if !route_entry_through_proxy(entry, &local_base, &headers) {
                                    proxy.shutdown().await;
                                    return Err("invalid MCP proxy route".into());
                                }
                            }
                            // Expose the same proxy to shell-native helpers
                            // spawned inside the agent's Bash loop.
                            config
                                .env
                                .insert("UNC_MCP_PROXY_URL".to_string(), local_base.into());
                            config.env.insert(
                                crate::mcp_proxy::PROXY_TOKEN_ENV.to_string(),
                                proxy.agent_token().to_string().into(),
                            );
                            // Register into the engine so the proxy survives WS
                            // reconnects and is torn down at agent lifecycle points.
                            self.engine
                                .register_mcp_proxy(AgentId::new(&agent_id), proxy)
                                .await;
                        }
                        Err(error)
                            if error.get_ref().is_some_and(|inner| {
                                inner.is::<crate::redaction::RedactionCapacityExceeded>()
                            }) =>
                        {
                            return Err(crate::redaction::CAPACITY_ERROR_CODE.into());
                        }
                        Err(_) => return Err("failed to start MCP proxy".into()),
                    }
                }
                WireCommand::SpawnAgent {
                    agent_id,
                    task_id,
                    execution_generation,
                    adapter_type,
                    config,
                    mcp_config,
                    git_config,
                    linked_repos,
                    initial_prompt,
                    session_id,
                    session_resume_policy,
                    fork_from,
                    project_slug,
                    files,
                    spawn_incarnation_id,
                    continue_input,
                }
            }
            other => other,
        })
    }
}

/// The proxy's `submit_result` flush for `agent_id`. Holds the engine weakly so
/// a live proxy does not keep it alive. The proxy bounds the wait, so the
/// engine call gets the same bound.
///
/// Resolves `true` only when the control-plane session was up both before and
/// after the flush and the flush itself was acknowledged. An acknowledged
/// flush alone proves nothing about the socket: with an already-acked outbox
/// and an unchanged worktree it resolves at once while disconnected. A gone
/// engine resolves `false`, since nothing can vouch for the socket then.
fn repository_flush_hook(
    engine: std::sync::Weak<RuntimeEngine>,
    agent_id: AgentId,
) -> crate::mcp_proxy::RepositoryFlush {
    Arc::new(move || {
        let engine = engine.clone();
        let agent_id = agent_id.clone();
        Box::pin(async move {
            let Some(engine) = engine.upgrade() else {
                return false;
            };
            if !engine.control_plane_connected() {
                return false;
            }
            let flushed = engine
                .flush_repository_signals(&agent_id, crate::mcp_proxy::REPOSITORY_FLUSH_TIMEOUT)
                .await;
            flushed && engine.control_plane_connected()
        })
    })
}

const MCP_STDIO_CAPABILITY: &str = "mcp-stdio-v1";

fn stdio_mcp_available(
    flag: bool,
    launchers: &StdioMcpLaunchers,
    sandbox: &crate::sandbox::Restriction,
) -> bool {
    flag && matches!(sandbox, crate::sandbox::Restriction::Ruleset(_))
        && [launchers.npx.as_ref(), launchers.uvx.as_ref()]
            .into_iter()
            .flatten()
            .any(|path| path.is_absolute())
}

/// Admission uses the same startup snapshot as every handshake.
fn refuse_unavailable_stdio_mcp(command: &WireCommand, available: bool) -> Result<(), String> {
    let servers = match command {
        WireCommand::SpawnAgent { mcp_config, .. } => &mcp_config.servers,
        WireCommand::UpdateMcpServers { servers, .. } => servers,
        _ => return Ok(()),
    };
    if !available && servers.values().any(WireMcpServerEntry::is_stdio) {
        return Err("stdio MCP transport is unavailable".into());
    }
    Ok(())
}

/// Point one MCP server entry at the local proxy: the URL keeps its path and
/// query, and the headers become the proxy's own bearer (the proxy injects the
/// real one, see [`McpProxy::agent_facing_headers`]). Returns `false` and
/// leaves the entry untouched when its URL does not parse.
fn route_entry_through_proxy(
    entry: &mut WireMcpServerEntry,
    local_base: &str,
    headers: &HashMap<String, String>,
) -> bool {
    let rewritten = match &*entry {
        WireMcpServerEntry::Stdio(stdio) => {
            format!("{local_base}/upstream/{}", stdio.integration_id)
        }
        WireMcpServerEntry::Http(http) => {
            if let Some(id) = &http.integration_id {
                format!("{local_base}/upstream/{id}")
            } else {
                let Ok(url) = url::Url::parse(&http.url) else {
                    return false;
                };
                if url.path() != "/mcp" {
                    return false;
                }
                let Some(url) = local_proxy_url(&http.url, local_base) else {
                    return false;
                };
                url
            }
        }
    };
    *entry = WireMcpServerEntry::Http(Box::new(crate::wire::WireMcpHttpServerEntry {
        url: rewritten,
        integration_id: None,
        auth: None,
        headers: Some(headers.clone()),
    }));
    true
}

/// Check shutdown flag without holding the guard across an await.
fn is_shutdown(rx: &watch::Receiver<bool>) -> bool {
    *rx.borrow()
}

async fn send_toolchain_status<S>(
    sink: &mut S,
    state: &crate::toolchain::ToolchainState,
    sent: &mut HashSet<Uuid>,
) -> Result<(), tungstenite::Error>
where
    S: futures_util::Sink<tungstenite::Message, Error = tungstenite::Error> + Unpin,
{
    for frame in state.status_frames() {
        if sent.insert(frame.id) {
            send_bounded(
                sink,
                tungstenite::Message::Text(frame.json.as_ref().into()),
                "toolchain install status send",
            )
            .await?;
        }
    }
    Ok(())
}

/// How the control plane released one durable signal.
#[derive(Debug, PartialEq, Eq)]
enum SignalRelease {
    Ack(Uuid),
    Reject(Uuid, outbox::SignalRejection),
}

/// Classify `signalAck` / `signalReject` frames before command admission.
fn parse_signal_release(
    text: &str,
) -> Result<Option<SignalRelease>, Box<dyn std::error::Error + Send + Sync>> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Ok(None);
    };
    match value.get("kind").and_then(serde_json::Value::as_str) {
        Some("signalAck") => {
            let ack: SignalAckMessage = serde_json::from_value(value)?;
            ack.validate().map_err(std::io::Error::other)?;
            Ok(Some(SignalRelease::Ack(ack.signal_id)))
        }
        Some("signalReject") => {
            let reject: SignalRejectMessage = serde_json::from_value(value)?;
            reject.validate().map_err(std::io::Error::other)?;
            Ok(Some(SignalRelease::Reject(
                reject.signal_id,
                outbox::SignalRejection {
                    code: reject.code,
                    reason: reject.reason,
                },
            )))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
fn try_enqueue_session_work(
    tx: &mpsc::Sender<SessionWork>,
    work: SessionWork,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    tx.try_send(work).map_err(|error| {
        std::io::Error::other(format!("session work queue unavailable: {error}"))
    })?;
    Ok(())
}

fn is_removal_command(command: &WireCommand) -> bool {
    matches!(
        command,
        WireCommand::RemoveAgent(_) | WireCommand::RemoveCheckout(_)
    )
}

fn session_work_is_removal(work: &SessionWork) -> bool {
    match work {
        SessionWork::Command {
            opened: Some(message),
            ..
        } => is_removal_command(&message.command),
        SessionWork::Command { text, .. } => serde_json::from_str::<ControlPlaneMessage>(text)
            .is_ok_and(|message| is_removal_command(&message.command)),
        SessionWork::TeardownAgentServices { .. } => false,
    }
}

/// Lanes a work item occupies in the ordered worker.
fn session_work_lane_keys(work: &SessionWork) -> Vec<lanes::LaneKey> {
    match work {
        SessionWork::Command { text, opened, .. } => match opened {
            Some(message) => lanes::command_lane_keys(&message.command),
            None => serde_json::from_str::<ControlPlaneMessage>(text)
                .map(|message| lanes::command_lane_keys(&message.command))
                .unwrap_or_else(|_| vec![lanes::LaneKey::Global]),
        },
        SessionWork::TeardownAgentServices { agent_id, .. } => {
            vec![lanes::LaneKey::Agent(agent_id.clone())]
        }
    }
}

/// Return a stable semantic fingerprint for replay-safe ordered engine work.
/// `serde_json::Map` canonicalizes object key order, so harmless formatting or
/// field-order changes on an otherwise identical retry still hit the cache.
fn command_replay_identity(text: &str) -> Option<(String, [u8; 32])> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    command_replay_identity_from_value(&value)
}

fn command_replay_identity_from_value(value: &serde_json::Value) -> Option<(String, [u8; 32])> {
    if value.get("kind")?.as_str()? != "command" {
        return None;
    }
    let command_id = value.get("commandId")?.as_str()?.to_owned();
    let command_type = value.get("command")?.get("type")?.as_str()?;
    if matches!(command_type, "StartPreviewTunnel" | "StopPreviewTunnel") {
        return None;
    }
    let canonical = serde_json::to_vec(value).ok()?;
    let fingerprint = Sha256::digest(canonical).into();
    Some((command_id, fingerprint))
}

/// Build the tracing span that wraps a command's engine handling so every log
/// it emits carries `command_id`, the command `kind`, and (when the command
/// targets them) `agent_id` / `task_id`. `runtime_id` is already supplied by
/// the enclosing runtime span.
/// `lane_wait` is how long the command waited behind earlier work on its
/// per-agent lanes before it started.
fn command_span(cmd: &Command, command_id: &str, lane_wait: Duration) -> tracing::Span {
    let span = tracing::info_span!(
        "command",
        kind = cmd.kind(),
        command_id = %command_id,
        lane_wait_ms = crate::timing::ms(lane_wait),
        agent_id = tracing::field::Empty,
        task_id = tracing::field::Empty,
    );
    if let Some(agent_id) = cmd.agent_id() {
        span.record("agent_id", agent_id);
    }
    if let Some(task_id) = cmd.task_id() {
        span.record("task_id", task_id);
    }
    span
}

#[cfg(test)]
const MAX_JAVASCRIPT_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[cfg(test)]
#[derive(Debug)]
struct StateStreamSequencer {
    stream_epoch: Uuid,
    high_water: u64,
}

#[cfg(test)]
impl StateStreamSequencer {
    #[cfg(test)]
    fn new() -> Self {
        Self {
            stream_epoch: Uuid::new_v4(),
            high_water: 0,
        }
    }

    #[cfg(test)]
    fn with_epoch(stream_epoch: Uuid) -> Self {
        Self {
            stream_epoch,
            high_water: 0,
        }
    }

    /// Mint both stable receipt identity and (for projection state only) the
    /// process stream order at the single process-lifetime receiver choke point.
    fn stamp(&mut self, signal: Signal) -> StampedSignal {
        let state_order = match signal.projection_stream_class() {
            ProjectionStreamClass::OrderedState => {
                self.high_water = self
                    .high_water
                    .checked_add(1)
                    .filter(|value| *value <= MAX_JAVASCRIPT_SAFE_INTEGER)
                    .expect("runtime state sequence exhausted JavaScript safe-integer range");
                Some(StateStreamOrder {
                    stream_epoch: self.stream_epoch,
                    state_sequence: self.high_water,
                })
            }
            ProjectionStreamClass::SignalIdOnly => None,
        };
        StampedSignal {
            signal_id: Uuid::new_v4(),
            state_order,
            signal,
        }
    }
}

/// Default interval between application-level WebSocket liveness pings.
///
/// The runtime otherwise only notices a dead control-plane connection when a
/// *send* fails or the peer sends a `Close` — a silently half-open connection
/// (LB / NAT idle timeout, network partition, CP host vanished without a TCP
/// FIN) would park the session loop on `stream.next()` forever with no
/// reconnect. Pinging on this interval detects such a peer within up to
/// `2 × DEFAULT_PING_INTERVAL` and doubles as a keepalive under the ~60s idle
/// timeouts common to proxies / load balancers.
pub const DEFAULT_PING_INTERVAL: Duration = Duration::from_secs(30);

/// Default bound on one control-plane connect attempt (TCP connect plus HTTP
/// upgrade).
///
/// While the app restarts, a SYN sent to the old pod address can be dropped
/// with no RST. The kernel then retries the SYN for 60 to 130 seconds before
/// failing the connect, and the runtime stays offline that long even after
/// the new pod is Ready. A healthy upgrade completes in milliseconds, so this
/// bound only cuts off attempts that are already lost and hands them to the
/// reconnect backoff.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Whether a signal belongs to the durable lane. Catalog snapshots and PTY
/// output use dedicated live-socket paths.
#[cfg(test)]
fn is_durable(signal: &Signal) -> bool {
    !matches!(
        signal,
        Signal::PtyOutput { .. } | Signal::AdapterCatalogUpdated { .. }
    ) && !is_telemetry(signal)
}

// ---------------------------------------------------------------------------
// Exponential backoff
// ---------------------------------------------------------------------------

/// Minimum lifetime after sending the startup snapshots before a disconnect
/// earns a fresh reconnect backoff.
const MIN_HEALTHY_SESSION_DURATION: Duration = Duration::from_secs(30);

/// The control plane refused this session because another runtime process
/// already holds the runtime id (close code
/// [`RUNTIME_ALREADY_CONNECTED_CLOSE_CODE`]).
#[derive(Debug)]
pub struct RuntimeAlreadyConnected {
    pub reason: String,
}

impl std::fmt::Display for RuntimeAlreadyConnected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "control plane refused the connection: another runtime process with this runtime id is connected ({})",
            self.reason
        )
    }
}

impl std::error::Error for RuntimeAlreadyConnected {}

struct Backoff {
    current: Duration,
    max: Duration,
}

impl Backoff {
    fn new() -> Self {
        Self {
            current: Duration::from_secs(1),
            max: Duration::from_secs(30),
        }
    }

    /// Equal jitter: a uniform delay in `[d/2, d]`, where `d` doubles from 1s
    /// to 30s. A fleet that loses the control plane together spreads its
    /// reconnects instead of retrying in lockstep against admission caps.
    fn next(&mut self) -> Duration {
        let d = self.current;
        self.current = (self.current * 2).min(self.max);
        let half = d / 2;
        let spread_ms = u64::try_from(half.as_millis()).unwrap_or(u64::MAX);
        half + Duration::from_millis(fastrand::u64(0..=spread_ms))
    }

    fn reset(&mut self) {
        self.current = Duration::from_secs(1);
    }
}

#[cfg(test)]
pub(crate) use tests::review_ack_peer;

#[cfg(test)]
mod tests {
    #[allow(dead_code)]
    mod test_kbs {
        include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/support/kbs.rs"));
    }
    use super::outbox::DurableSignalOutbox;
    use super::*;
    use crate::types::{AgentId, ExitReason};

    #[test]
    fn backoff_jitters_within_half_to_full_step_and_caps_at_30s() {
        let mut backoff = Backoff::new();
        for _ in 0..200 {
            backoff.reset();
            let mut step = Duration::from_secs(1);
            for _ in 0..8 {
                let delay = backoff.next();
                assert!(
                    delay >= step / 2 && delay <= step,
                    "{delay:?} outside {step:?}"
                );
                step = (step * 2).min(Duration::from_secs(30));
            }
        }
        let delays: std::collections::HashSet<_> = (0..50)
            .map(|_| {
                backoff.reset();
                backoff.next()
            })
            .collect();
        assert!(delays.len() > 1, "backoff delays are not jittered");
    }

    #[tokio::test]
    async fn reconnect_backoff_requires_a_healthy_session() {
        use tungstenite::Message;

        let root = tempfile::tempdir().unwrap();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let client = WsClient::new(
            WsClientConfig {
                url: format!("ws://{}/ws/runtime", listener.local_addr().unwrap())
                    .parse()
                    .unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: root.path().to_path_buf(),
                repos_dir: None,
                codex_home: root.path().join("codex-home"),
                ping_interval: Duration::from_secs(300),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            Arc::new(RuntimeEngine::new()),
            shutdown_rx,
        );

        // Prepare process-owned admission with a running clock. All subsequent
        // connections exercise only WebSocket admission and session retries.
        tokio::time::timeout(Duration::from_secs(60), async {
            tokio::select! {
                result = client.current_admission() => { result.unwrap(); }
                _ = async {
                    loop {
                        let (stream, _) = listener.accept().await.unwrap();
                        assert!(broker.route(stream).await.is_none());
                    }
                } => unreachable!(),
            }
        })
        .await
        .unwrap();

        async fn read_signal<S>(socket: &mut S, expected: &str)
        where
            S: futures_util::Stream<Item = Result<Message, tungstenite::Error>> + Unpin,
        {
            let Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                panic!("expected {expected}");
            };
            let value: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(value["signal"]["type"], expected);
        }

        // The trace is emitted immediately before registering the retry sleep.
        async fn retry_delay(logs: &CapturedLogs, attempt: usize) -> Duration {
            let line = loop {
                if let Some(line) = logs.lines("reconnecting after backoff").get(attempt) {
                    break line.clone();
                }
                tokio::task::yield_now().await;
            };
            let value = line
                .split_whitespace()
                .find_map(|field| field.strip_prefix("delay="))
                .unwrap();
            if let Some(ms) = value.strip_suffix("ms") {
                Duration::from_secs_f64(ms.parse::<f64>().unwrap() / 1000.0)
            } else {
                Duration::from_secs_f64(value.strip_suffix('s').unwrap().parse().unwrap())
            }
        }

        #[derive(Clone, Copy)]
        enum Exit {
            Immediate,
            AdmissionTimeout,
            HealthyClose,
            HealthyError,
        }

        crate::test_clock::frozen(async {
            let (logs, _capture) = CapturedLogs::start();
            let mut run = Box::pin(tokio::task::unconstrained(client.run()));
            use Exit::*;
            for (attempt, (exit, step_secs)) in [
                (Immediate, 1),
                (Immediate, 2),
                (Immediate, 4),
                (AdmissionTimeout, 8),
                (Immediate, 16),
                (Immediate, 30),
                (Immediate, 30),
                (HealthyClose, 1),
                (Immediate, 2),
                (Immediate, 4),
                (HealthyError, 1),
                (Immediate, 2),
            ]
            .into_iter()
            .enumerate()
            {
                let delay = tokio::select! {
                    biased;
                    result = &mut run => panic!("runtime stopped on attempt {attempt}: {result:?}"),
                    delay = async {
                        let (stream, _) = listener.accept().await.unwrap();
                        if matches!(exit, AdmissionTimeout) {
                            // Accept the upgrade but withhold the HandshakeAck.
                            // A Pong proves the admission timeout is armed.
                            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                            read_signal(&mut socket, "Handshake").await;
                            socket.send(Message::Ping(vec![7].into())).await.unwrap();
                            assert_eq!(socket.next().await.unwrap().unwrap(), Message::Pong(vec![7].into()));
                            tokio::time::advance(Duration::from_secs(31)).await;
                            let delay = retry_delay(&logs, attempt).await;
                            assert_eq!(logs.lines("handshake acknowledgement timeout").len(), 1);
                            delay
                        } else {
                            let mut socket = test_kbs::accept(stream, broker.clone()).await.unwrap();
                            read_signal(&mut socket, "Handshake").await;
                            read_signal(&mut socket, "ActiveAgents").await;
                            if matches!(exit, HealthyClose | HealthyError) {
                                // Prove the runtime reached its session loop
                                // before advancing the health threshold.
                                socket.send(Message::Ping(vec![7].into())).await.unwrap();
                                assert_eq!(socket.next().await.unwrap().unwrap(), Message::Pong(vec![7].into()));
                                tokio::time::advance(MIN_HEALTHY_SESSION_DURATION).await;
                            }
                            let frame = matches!(exit, HealthyError).then(|| tungstenite::protocol::CloseFrame {
                                code: tungstenite::protocol::frame::coding::CloseCode::from(RUNTIME_ALREADY_CONNECTED_CLOSE_CODE),
                                reason: "runtime already connected".into(),
                            });
                            socket.close(frame).await.unwrap();
                            let delay = retry_delay(&logs, attempt).await;
                            if matches!(exit, HealthyError) {
                                assert_eq!(logs.lines("another runtime process with this runtime id is connected").len(), 1);
                            }
                            delay
                        }
                    } => delay,
                };
                let step = Duration::from_secs(step_secs);
                assert!(
                    (step / 2..=step).contains(&delay),
                    "attempt {attempt}: {delay:?} outside jitter range for {step:?}"
                );

                if attempt == 11 {
                    // Shutdown during the retry wait must still be immediate.
                    shutdown_tx.send(true).unwrap();
                    run.await.unwrap();
                    return;
                }
                // The clock remains stationary during real socket I/O. Drive
                // the retry timer to just before its deadline, then past it.
                tokio::time::advance(delay - Duration::from_millis(1)).await;
                assert!(futures_util::poll!(run.as_mut()).is_pending());
                assert_eq!(logs.lines("connecting to control plane").len(), attempt + 1);
                tokio::time::advance(Duration::from_millis(2)).await;
            }
            unreachable!();
        })
        .await;
    }

    fn stamp(signal: Signal) -> StampedSignal {
        StateStreamSequencer::with_epoch(Uuid::from_u128(0xfeed)).stamp(signal)
    }

    fn pty(id: &str) -> Signal {
        Signal::PtyOutput {
            agent_id: AgentId::new(id),
            execution_generation: None,
            spawn_incarnation_id: None,
            data: "x".to_string(),
        }
    }

    fn exited(id: &str) -> Signal {
        Signal::AgentExited {
            agent_id: AgentId::new(id),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::from_u128(0xabc)),
            exit_code: Some(0),
            signal: None,
            exit_reason: ExitReason::Stopped,
        }
    }

    fn failed(id: &str) -> Signal {
        Signal::SpawnFailed {
            failed_repo_url: None,
            error_class: Some(crate::types::ErrorClass::Permanent),
            agent_id: AgentId::new(id),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::from_u128(0xabc)),
            error: "failed".into(),
        }
    }

    fn spawned(id: &str) -> Signal {
        Signal::AgentSpawned {
            checked_out_head_sha: None,
            agent_id: AgentId::new(id),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::from_u128(0xabc)),
            turn_epoch: None,
            pid: 42,
            worktree_name: None,
            worktree_path: None,
        }
    }

    fn state_changed(id: &str) -> Signal {
        Signal::AgentStateChanged {
            agent_id: AgentId::new(id),
            execution_generation: Some(1),
            new_state: crate::types::AgentState::Idle,
            spawn_incarnation_id: Some(Uuid::from_u128(0xabc)),
            turn_epoch: None,
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        }
    }

    fn input_sent(id: &str) -> Signal {
        Signal::InputSent {
            agent_id: AgentId::new(id),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::from_u128(0xabc)),
            turn_epoch: Some(1),
            text: "hello".into(),
            timestamp: std::time::SystemTime::UNIX_EPOCH,
            triggering_event_id: None,
        }
    }

    #[test]
    fn sequencer_orders_every_projection_variant_and_skips_non_state_signals() {
        let epoch = Uuid::from_u128(0x371);
        let mut sequencer = StateStreamSequencer::with_epoch(epoch);
        let signals = [spawned("a"), failed("a"), state_changed("a"), exited("a")];

        for (index, signal) in signals.into_iter().enumerate() {
            let stamped = sequencer.stamp(signal);
            assert_eq!(
                stamped.state_order,
                Some(StateStreamOrder {
                    stream_epoch: epoch,
                    state_sequence: index as u64 + 1,
                })
            );
        }

        let non_state = sequencer.stamp(pty("a"));
        assert_eq!(non_state.state_order, None);
        assert_eq!(sequencer.high_water, 4);
    }

    #[test]
    fn a_fresh_runtime_process_mints_a_new_stream_epoch() {
        let first = StateStreamSequencer::new();
        let second = StateStreamSequencer::new();
        assert_ne!(first.stream_epoch, second.stream_epoch);
        assert_eq!(first.high_water, 0);
        assert_eq!(second.high_water, 0);
    }

    #[test]
    fn mixed_durable_replay_only_orders_projection_state() {
        let epoch = Uuid::from_u128(0x371);
        let mut sequencer = StateStreamSequencer::with_epoch(epoch);
        let entries = [
            sequencer.stamp(failed("a")),
            sequencer.stamp(input_sent("a")),
            sequencer.stamp(exited("a")),
        ];
        let orders: Vec<_> = entries.iter().map(|entry| entry.state_order).collect();
        assert_eq!(orders[0].unwrap().state_sequence, 1);
        assert_eq!(orders[1], None);
        assert_eq!(orders[2].unwrap().state_sequence, 2);
        assert_eq!(sequencer.high_water, 2);
    }

    #[tokio::test]
    async fn toolchain_status_replays_only_to_proven_sessions_without_disk_outbox() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let hook = root.path().join("hook");
        std::fs::write(
            &hook,
            "#!/bin/sh\ncase \"$1\" in phases) echo configure install;; configure) exec cat >/dev/null;; install) exit 0;; *) exit 4;; esac\n",
        ).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(crate::toolchain::probe(&hook).await);
        let state = crate::toolchain::ToolchainState::with_home(hook, root.path().to_path_buf());
        let engine = Arc::new(
            RuntimeEngine::new()
                .with_repos_dir(Some(root.path().join("repos")))
                .with_toolchains(Some(state.clone())),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let broker = test_kbs::FakeKbs::default();
        let (_shutdown, shutdown_rx) = watch::channel(false);
        let runtime_id = "01TEST00000000000000000000";
        let durable = Arc::new(
            DurableSignalStore::open(root.path(), runtime_id)
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
                runtime_id: runtime_id.into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: root.path().to_path_buf(),
                repos_dir: None,
                codex_home: root.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine,
            shutdown_rx,
        );
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let _worker = SessionWorkerTask(tokio::spawn(client.clone().run_session_worker(work_rx)));
        let run_session = || {
            let client = client.clone();
            let durable = durable.clone();
            let work_tx = work_tx.clone();
            tokio::spawn(async move {
                let mut signals = client.engine.subscribe_signals();
                let mut persisted = durable.subscribe();
                client
                    .connect_and_run_session(
                        &mut signals,
                        &mut persisted,
                        &durable,
                        &work_tx,
                        &mut None,
                    )
                    .await
                    .unwrap();
            })
        };
        async fn read(socket: &mut test_kbs::AdmittedSocket) -> serde_json::Value {
            let tungstenite::Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                panic!("expected text");
            };
            serde_json::from_str(&text).unwrap()
        }
        let command: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/commands/configure-toolchains.json"
        ))
        .unwrap();
        let command = command["command"].to_string();
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut original = Vec::new();
            for replacement in [false, true] {
                let session = run_session();
                let mut socket = test_kbs::accept_from(&listener, &broker).await;
                let handshake = read(&mut socket).await;
                assert!(handshake["signal"]["capabilities"].as_array().unwrap().iter().any(|cap| cap == TOOLCHAINS_CAPABILITY));
                assert_eq!(handshake["signal"]["instanceId"], state.instance_id().to_string());
                assert_eq!(read(&mut socket).await["signal"]["type"], "ActiveAgents");
                socket.send(tungstenite::Message::Ping(b"before-configure".as_slice().into())).await.unwrap();
                assert_eq!(socket.next().await.unwrap().unwrap(), tungstenite::Message::Pong(b"before-configure".as_slice().into()));

                let writer_gate = Arc::new(crate::blocking::DelayGate::default());
                let _release_writer = crate::blocking::ReleaseGateOnDrop(writer_gate.clone());
                let paused_writer = if !replacement {
                    let task = tokio::spawn({
                        let durable = durable.clone();
                        let gate = writer_gate.clone();
                        async move { durable.pause_writer_for_test(gate).await }
                    });
                    while writer_gate.entered() == 0 {
                        tokio::task::yield_now().await;
                    }
                    Some(task)
                } else {
                    None
                };

                socket.send(tungstenite::Message::Text(command.as_str().into())).await.unwrap();
                let mut frames = Vec::new();
                let mut ack = None;
                while frames.len() != 2 || ack.is_none() {
                    let frame = read(&mut socket).await;
                    if frame["kind"] == "commandAck" {
                        assert!(ack.is_none());
                        ack = Some(frame["result"].clone());
                    } else {
                        assert_eq!(frame["kind"], "signal");
                        assert!(frame.get("ordinal").is_none());
                        frames.push(frame);
                    }
                }
                let ack = ack.unwrap();
                assert_eq!(frames[0]["signal"]["type"], "ToolchainsInstallStarted");
                assert_eq!(frames[1]["signal"]["type"], "ToolchainsInstallFinished");
                assert_eq!(ack["outcome"], "applied");
                assert_eq!(ack["installRunId"], frames[0]["signal"]["installRunId"]);
                assert_eq!(ack["installRunId"], frames[1]["signal"]["installRunId"]);
                if replacement {
                    assert_eq!(frames, original, "same-id replay preserves the original ack and envelopes");
                    for release in [
                        serde_json::json!({
                            "v": wire::PROTOCOL_VERSION, "kind": "signalAck", "signalId": frames[0]["signalId"],
                        }),
                        serde_json::json!({
                            "v": wire::PROTOCOL_VERSION, "kind": "signalReject", "signalId": frames[1]["signalId"],
                            "code": "receipt_conflict", "reason": "fixture rejection",
                        }),
                    ] {
                        socket.send(tungstenite::Message::Text(release.to_string().into())).await.unwrap();
                    }
                    socket.send(tungstenite::Message::Ping(b"after-ack".as_slice().into())).await.unwrap();
                    assert_eq!(socket.next().await.unwrap().unwrap(), tungstenite::Message::Pong(b"after-ack".as_slice().into()));
                    assert!(state.status_frames().is_empty());
                } else {
                    original = frames;
                }
                if let Some(paused_writer) = paused_writer {
                    writer_gate.release();
                    paused_writer.await.unwrap();
                }
                socket.send(tungstenite::Message::Close(None)).await.unwrap();
                session.await.unwrap();
            }
            assert!(durable.pending().await.unwrap().is_none());
        }).await.unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn startup_replays_every_protocol_36_outbox_record() {
        const RUNTIME_ID: &str = "01TEST00000000000000000000";
        let workdir = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let expected = outbox::seed_v36_outbox(workdir.path(), RUNTIME_ID, codex_home.path());
        assert_eq!(expected.len(), 5);
        let readiness = codex_home.path().join(".unc/session-readiness-v1");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let address = listener.local_addr().unwrap();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let server = tokio::spawn(async move {
            let mut socket = test_kbs::accept_from(&listener, &broker).await;
            let tungstenite::Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                panic!("expected handshake text frame");
            };
            let handshake: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(handshake["v"], crate::wire::PROTOCOL_VERSION);
            assert_eq!(handshake["signal"]["type"], "Handshake");
            assert_eq!(
                handshake["signal"]["capabilities"],
                serde_json::json!([
                    "guarded_feedback_v1",
                    SPAWN_CONTINUE_INPUT_CAPABILITY,
                    REPOSITORY_BOUND_READS_CAPABILITY,
                    PINNED_PUBLICATION_CAPABILITY,
                    PINNED_MERGE_CAPABILITY,
                    PINNED_LINEAGE_CAPABILITY,
                    REPOSITORY_BOUND_HOOKS_CAPABILITY,
                    REPOSITORY_EDITOR_READS_CAPABILITY,
                    "pinned_push_v1",
                    GITLAB_CI_PROOF,
                    GITLAB_SCOPED_CI_V5,
                    GITLAB_SCOPED_CI,
                    SETTINGS_BRANCH_PROOF_CAPABILITY,
                    REPOSITORY_BOUND_BRANCHES_CAPABILITY,
                    PINNED_START_BRANCH_CHECK_CAPABILITY,
                    GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
                    "branch-rule-credentials-v1"
                ])
            );
            let tungstenite::Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                panic!("expected active agents text frame");
            };
            let active: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(active["signal"]["type"], "ActiveAgents");

            let mut pending = expected
                .into_iter()
                .map(|mut frame| {
                    frame["v"] = wire::PROTOCOL_VERSION.into();
                    (frame["signalId"].as_str().unwrap().to_owned(), frame)
                })
                .collect::<HashMap<_, _>>();
            while !pending.is_empty() {
                let tungstenite::Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                    panic!("expected durable signal");
                };
                let received: serde_json::Value = serde_json::from_str(&text).unwrap();
                let id = received["signalId"].as_str().unwrap();
                let original = pending.remove(id).expect("each fixture is replayed once");
                assert_eq!(received, original);
            }
            socket
                .send(tungstenite::Message::Ping(
                    b"outbox-complete".as_slice().into(),
                ))
                .await
                .unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap(),
                tungstenite::Message::Pong(b"outbox-complete".as_slice().into())
            );
            shutdown_tx.send_replace(true);
            socket
                .send(tungstenite::Message::Close(None))
                .await
                .unwrap();
        });

        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://{address}/ws/runtime")).unwrap(),
                runtime_id: RUNTIME_ID.into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: None,
                codex_home: workdir.path().join("configured-codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            Arc::new(RuntimeEngine::new()),
            shutdown_rx,
        )
        .with_codex_home_override(codex_home.path().to_path_buf());
        tokio::time::timeout(Duration::from_secs(5), client.run())
            .await
            .expect("client did not reach handshake")
            .expect("client startup failed");
        server.await.unwrap();

        let mut candidate_count = 0;
        for entry in std::fs::read_dir(readiness).unwrap() {
            let path = entry.unwrap().path();
            if !path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("candidate.")
            {
                continue;
            }
            let candidate: serde_json::Value =
                serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            let envelope: serde_json::Value =
                serde_json::from_str(candidate["envelopeJson"].as_str().unwrap()).unwrap();
            assert_eq!(envelope["v"], wire::PROTOCOL_VERSION);
            assert_eq!(candidate["phase"], "published-pending-ack");
            candidate_count += 1;
        }
        assert_eq!(candidate_count, 2);
    }

    /// A proxied entry carries the proxy's own bearer and never the control
    /// plane's token. Without a configured `Authorization`, one Claude CLI's
    /// 401/403 writes the needs-auth cache every Claude CLI on the runtime
    /// shares.
    #[test]
    fn proxied_entry_carries_the_proxy_bearer() {
        let proxy_headers = HashMap::from([(
            "Authorization".to_string(),
            "Bearer proxy-token".to_string(),
        )]);
        let mut entry = WireMcpServerEntry::Http(Box::new(crate::wire::WireMcpHttpServerEntry {
            integration_id: None,
            auth: None,
            url: "https://unc.example.com/mcp".to_string(),
            headers: Some(HashMap::from([(
                "Authorization".to_string(),
                "Bearer control-plane-jwt".to_string(),
            )])),
        }));
        assert!(route_entry_through_proxy(
            &mut entry,
            "http://127.0.0.1:54321",
            &proxy_headers
        ));
        assert_eq!(entry.http().unwrap().url, "http://127.0.0.1:54321/mcp");
        assert_eq!(entry.http().unwrap().headers, Some(proxy_headers.clone()));

        let mut custom = WireMcpServerEntry::Http(Box::new(crate::wire::WireMcpHttpServerEntry {
            integration_id: Some("srv_abc123".into()),
            auth: None,
            url: "https://upstream.example.com/api".to_string(),
            headers: None,
        }));
        assert!(route_entry_through_proxy(
            &mut custom,
            "http://127.0.0.1:54321",
            &proxy_headers
        ));
        assert_eq!(custom.http().unwrap().headers, Some(proxy_headers));
    }

    #[test]
    fn stdio_capability_requires_opt_in_enforced_landlock_and_a_launcher() {
        use crate::sandbox::{Layout, Restriction, Sandbox};
        let launchers = StdioMcpLaunchers {
            npx: Some("/usr/bin/npx".into()),
            uvx: None,
        };
        assert!(!stdio_mcp_available(true, &launchers, &Restriction::None));
        assert!(!stdio_mcp_available(true, &launchers, &Restriction::Failed));
        let root = tempfile::tempdir().unwrap();
        let sandbox = Sandbox::new(
            Layout::prepare(&root.path().join("repos"), &root.path().join("home")).unwrap(),
        );
        let enforced = sandbox.agent("42");
        if !matches!(enforced, Restriction::Ruleset(_)) {
            return;
        }
        assert!(stdio_mcp_available(true, &launchers, &enforced));
        assert!(!stdio_mcp_available(false, &launchers, &enforced));
        assert!(!stdio_mcp_available(
            true,
            &StdioMcpLaunchers::default(),
            &enforced
        ));
        assert!(!stdio_mcp_available(
            true,
            &StdioMcpLaunchers {
                npx: Some("relative/npx".into()),
                uvx: None
            },
            &enforced
        ));
        assert!(stdio_mcp_available(
            true,
            &StdioMcpLaunchers {
                npx: None,
                uvx: Some("/usr/bin/uvx".into())
            },
            &enforced
        ));
    }

    #[test]
    fn stdio_projection_hides_launch_configuration_and_admission_is_gated() {
        let value = serde_json::json!({"type":"UpdateMcpServers","agentId":"1","executionGeneration":1,
            "spawnIncarnationId":"11111111-1111-4111-8111-111111111111","mcpConfigRevision":1,
            "servers":{"custom":{"transport":"stdio","integrationId":"id","command":"npx",
                "package":"@scope/pkg@1.2.3","args":["--flag"],"env":{}}}});
        let command: WireCommand = serde_json::from_value(value).unwrap();
        assert_eq!(
            refuse_unavailable_stdio_mcp(&command, false).unwrap_err(),
            "stdio MCP transport is unavailable"
        );
        assert!(refuse_unavailable_stdio_mcp(&command, true).is_ok());
        let WireCommand::UpdateMcpServers { mut servers, .. } = command else {
            panic!()
        };
        let entry = servers.get_mut("custom").unwrap();
        assert!(route_entry_through_proxy(
            entry,
            "http://127.0.0.1:1234",
            &HashMap::from([("Authorization".into(), "Bearer proxy".into())])
        ));
        let http = entry.http().unwrap();
        assert_eq!(http.url, "http://127.0.0.1:1234/upstream/id");
        assert!(http.auth.is_none());
        assert!(http.integration_id.is_none());
        assert_eq!(
            http.headers.as_ref().unwrap()["Authorization"],
            "Bearer proxy"
        );
    }

    #[test]
    fn unparseable_entry_is_left_unchanged() {
        let mut entry = WireMcpServerEntry::Http(Box::new(crate::wire::WireMcpHttpServerEntry {
            integration_id: None,
            auth: None,
            url: "not a url".to_string(),
            headers: None,
        }));
        assert!(!route_entry_through_proxy(
            &mut entry,
            "http://127.0.0.1:1",
            &HashMap::new()
        ));
        assert_eq!(entry.http().unwrap().url, "not a url");
        assert_eq!(entry.http().unwrap().headers, None);
    }

    #[tokio::test]
    async fn direct_mcp_spawn_accepts_zero_and_positive_generations_and_hides_headers() {
        for generation in [0, 3] {
            let workdir = tempfile::tempdir().unwrap();
            let (_shutdown_tx, shutdown_rx) = watch::channel(false);
            let engine =
                Arc::new(RuntimeEngine::new().with_repos_dir(Some(workdir.path().to_path_buf())));
            let client = WsClient::new(
                WsClientConfig {
                    url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                    runtime_id: "01TEST00000000000000000000".into(),
                    api_key: "test-api-key".into(),
                    attestation_mode: Default::default(),
                    kbs_url: None,
                    version: "test".into(),
                    adapter_catalog: Arc::new(AdapterCatalog::empty()),
                    supports_opencode_auth: false,
                    mcp_url: None,
                    allow_stdio_mcp: false,
                    stdio_mcp_launchers: Default::default(),
                    upstream_transport: Default::default(),
                    workdir: workdir.path().to_path_buf(),
                    repos_dir: Some(workdir.path().to_path_buf()),
                    codex_home: workdir.path().join("codex-home"),
                    ping_interval: Duration::from_secs(60),
                    connect_timeout: DEFAULT_CONNECT_TIMEOUT,
                },
                engine.clone(),
                shutdown_rx,
            );
            let mut wrapped = serde_json::json!({"command":{
                "type":"SpawnAgent", "taskId": "1","agentId":"7","executionGeneration":generation,"spawnIncarnationId":uuid::Uuid::new_v4().to_string(),
                "adapterType":"mock","config":{"model":"mock","extraArgs":[],"env":{},"sealedEnv":{},"guardrailPolicy":{"commandPrefixes":[]},"inactivityIdleSecs":0,"autoCompactTokens":300000},
                "mcpConfig":{"mcpConfigRevision":1,"servers":{"custom":{"integrationId":"integration-1","url":"https://upstream.example/api?key=bound","auth":{"bearer":"provider-secret","headers":{"X-Key":"static-secret"}}}}},
                "projectSlug":"test","files":[]
            }});
            test_kbs::seal_command(&mut wrapped);
            let mut command: WireCommand =
                serde_json::from_value(wrapped["command"].clone()).unwrap();
            let mut keys = AccountKeyStore::default();
            keys.insert(test_kbs::KID.into(), test_kbs::account_private())
                .unwrap();
            command.open_secrets(&keys).unwrap();
            let command = client.maybe_start_mcp_proxy(command).await.unwrap();
            let WireCommand::SpawnAgent {
                config, mcp_config, ..
            } = command
            else {
                panic!()
            };
            let entry = &mcp_config.servers["custom"];
            assert!(entry
                .http()
                .unwrap()
                .url
                .ends_with("/upstream/integration-1"));
            assert!(entry.http().unwrap().url.starts_with("http://127.0.0.1:"));
            assert!(entry.http().unwrap().integration_id.is_none());
            assert!(entry.http().unwrap().auth.is_none());
            assert!(!format!("{:?}", entry.http().unwrap().headers).contains("provider-secret"));
            assert!(!format!("{:?}", entry.http().unwrap().headers).contains("static-secret"));
            assert!(config.env.contains_key("UNC_MCP_PROXY_URL"));
            assert!(engine.mcp_proxy_port(&AgentId::new("7")).await.is_some());
            engine.stop_mcp_proxy_for_agent(&AgentId::new("7")).await;
        }
    }

    #[test]
    fn branch_pruning_is_advertised_only_with_a_repos_dir() {
        assert!(repos_dir_capabilities(None).is_empty());
        assert_eq!(
            repos_dir_capabilities(Some(std::path::Path::new("/repos"))),
            ["retained_metadata_v1", PRUNE_BRANCHES_CAPABILITY]
        );
    }

    #[test]
    fn signal_ack_is_classified_without_entering_command_worker() {
        let id = Uuid::new_v4();
        let text = serde_json::json!({
            "kind": "signalAck",
            "v": crate::wire::PROTOCOL_VERSION,
            "signalId": id,
        })
        .to_string();
        assert_eq!(
            parse_signal_release(&text).unwrap(),
            Some(SignalRelease::Ack(id))
        );
        assert_eq!(
            parse_signal_release(r#"{"kind":"authenticateCLI","commandId":"c"}"#).unwrap(),
            None
        );
    }

    #[test]
    fn signal_reject_is_classified_and_validated() {
        let id = Uuid::new_v4();
        let reject = |code: &str, reason: &str| {
            serde_json::json!({
                "kind": "signalReject",
                "v": crate::wire::PROTOCOL_VERSION,
                "signalId": id,
                "code": code,
                "reason": reason,
            })
            .to_string()
        };
        assert_eq!(
            parse_signal_release(&reject("receipt_identity_conflict", "hash differs")).unwrap(),
            Some(SignalRelease::Reject(
                id,
                outbox::SignalRejection {
                    code: "receipt_identity_conflict".into(),
                    reason: "hash differs".into(),
                }
            ))
        );
        assert!(parse_signal_release(&reject("", "no code")).is_err());
        assert!(parse_signal_release(&reject(&"c".repeat(65), "")).is_err());
        assert!(parse_signal_release(&reject("code", &"r".repeat(1025))).is_err());
        let wrong_version = serde_json::json!({
            "kind": "signalReject",
            "v": crate::wire::PROTOCOL_VERSION.wrapping_add(1),
            "signalId": id,
            "code": "code",
            "reason": "",
        })
        .to_string();
        assert!(parse_signal_release(&wrong_version).is_err());
    }

    #[tokio::test]
    async fn session_work_queue_is_bounded_and_fifo() {
        let (tx, mut rx) = mpsc::channel(2);
        let (ack_tx, _) = mpsc::channel(1);
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let command = |text: &str| SessionWork::Command {
            text: text.into(),
            opened: None,
            ack_tx: ack_tx.clone(),
            tunnels: tunnels.clone(),
            admitted_at: std::time::Instant::now(),
            removal_permit: None,
        };
        try_enqueue_session_work(&tx, command("first")).unwrap();
        try_enqueue_session_work(&tx, command("second")).unwrap();
        assert!(try_enqueue_session_work(&tx, command("third")).is_err());
        for expected in ["first", "second"] {
            let Some(SessionWork::Command { text: actual, .. }) = rx.recv().await else {
                panic!("missing queued command");
            };
            assert_eq!(actual, expected);
        }
    }

    #[tokio::test]
    async fn workspace_cleanup_busy_ack_is_not_cached_and_retry_keeps_command_id() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let workdir = tempfile::tempdir().unwrap();
        let engine =
            Arc::new(RuntimeEngine::new().with_repos_dir(Some(workdir.path().to_path_buf())));
        let store = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let execution_key = crate::ws_client::SessionExecutionKey {
            agent_id: "busy-agent".into(),
            task_id: "1".into(),
            generation: 1,
            incarnation,
        };
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: Some(workdir.path().to_path_buf()),
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );

        let (ack_tx, mut ack_rx) = mpsc::channel(8);
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let text = serde_json::json!({
            "v": crate::wire::PROTOCOL_VERSION, "kind": "command", "commandId": "busy-retry",
            "command": {"type": "PurgeAgentSession", "agentId": "busy-agent", "repoUrl": null,
                "taskId": "1", "expectedExecutionGeneration": 1, "expectedSpawnIncarnationId": incarnation}
        })
        .to_string();
        let run = |text: String| SessionWork::Command {
            opened: Some(Box::new(serde_json::from_str(&text).unwrap())),
            text,
            ack_tx: ack_tx.clone(),
            tunnels: tunnels.clone(),
            admitted_at: std::time::Instant::now(),
            removal_permit: None,
        };
        let lease =
            engine.hold_workspace_removal_for_test(crate::types::AgentId::new("busy-agent"));
        let (id, fingerprint) = command_replay_identity(&text).unwrap();
        let (duplicate_tx, mut duplicate_rx) = mpsc::channel(1);
        {
            let mut cache = client.completed_commands.lock().unwrap();
            assert!(matches!(
                cache.reserve(&id, &fingerprint, &ack_tx),
                Reservation::New
            ));
            assert!(matches!(
                cache.reserve(&id, &fingerprint, &duplicate_tx),
                Reservation::Waiting
            ));
        }
        client.clone().run_session_work(run(text.clone())).await;
        let busy = ack_rx.recv().await.unwrap();
        assert!(!busy.accepted);
        assert_eq!(
            busy.error_code.as_deref(),
            Some("workspace_cleanup_in_progress")
        );
        assert_eq!(
            duplicate_rx.recv().await.unwrap().error_code,
            busy.error_code
        );
        assert!(client.completed_commands.lock().unwrap().entries.is_empty());
        assert!(client
            .completed_commands
            .lock()
            .unwrap()
            .inflight
            .is_empty());
        drop(lease);
        client.clone().run_session_work(run(text.clone())).await;
        assert!(
            !ack_rx.recv().await.unwrap().accepted,
            "missing proof is retryable"
        );
        assert!(client.completed_commands.lock().unwrap().entries.is_empty());
        store
            .begin_session_execution(execution_key.clone())
            .await
            .unwrap();
        let cwd = workdir
            .path()
            .canonicalize()
            .unwrap()
            .join("agents/busy-agent/scratch");
        store
            .record_session_execution(crate::ws_client::SessionExecution {
                key: execution_key,
                cwd: Some(cwd.to_str().unwrap().into()),
                repo: None,
            })
            .await
            .unwrap();
        client.clone().run_session_work(run(text.clone())).await;
        assert!(ack_rx.recv().await.unwrap().accepted);
        let artifact = workdir.path().join("agents/busy-agent/retained");
        std::fs::create_dir_all(artifact.parent().unwrap()).unwrap();
        std::fs::write(&artifact, "replacement").unwrap();
        client.clone().run_session_work(run(text)).await;
        assert!(ack_rx.recv().await.unwrap().accepted);
        assert!(
            artifact.exists(),
            "accepted ACK replay must not purge replacement artifacts"
        );
        let permanent = serde_json::json!({
            "v": crate::wire::PROTOCOL_VERSION, "kind": "command", "commandId": "permanent",
            "command": {"type": "StopAgent", "agentId": "absent", "expectedExecutionGeneration": 1,
                "expectedSpawnIncarnationId": "00000000-0000-0000-0000-000000000001"}
        })
        .to_string();
        client
            .clone()
            .run_session_work(run(permanent.clone()))
            .await;
        assert!(!ack_rx.recv().await.unwrap().accepted);
        assert!(client
            .completed_commands
            .lock()
            .unwrap()
            .entries
            .contains_key("permanent"));
        client.clone().run_session_work(run(permanent)).await;
        assert!(!ack_rx.recv().await.unwrap().accepted);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn export_session_command_ack_is_prompt_in_session_worker() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let workdir = tempfile::tempdir().unwrap();
        let cwd = workdir
            .path()
            .canonicalize()
            .unwrap()
            .join("agents/42/scratch");
        std::fs::create_dir_all(&cwd).unwrap();
        let engine =
            Arc::new(RuntimeEngine::new().with_repos_dir(Some(workdir.path().to_path_buf())));
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: Some(workdir.path().to_path_buf()),
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine,
            shutdown_rx,
        );
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));
        let (ack_tx, mut ack_rx) = mpsc::channel(1);
        try_enqueue_session_work(
            &work_tx,
            SessionWork::Command {
                text: serde_json::json!({
                    "v": crate::wire::PROTOCOL_VERSION,
                    "kind": "command",
                    "commandId": "export-off-loop",
                    "command": {
                        "type": "ExportAgentSession",
                        "agentId": "42",
                        "adapter": "claude",
                        "sessionId": null,
                        "repoUrl": null,
                        "worktreePath": cwd.to_str().unwrap(),
                        "exportId": "01JEXPORTOFFLOOP",
                        "eventsUrl": "http://127.0.0.1:1/events",
                        "uploadUrl": "http://127.0.0.1:1/upload",
                        "manifest": "{}"
                    }
                })
                .to_string(),
                opened: None,
                ack_tx,
                tunnels: Arc::new(std::sync::Mutex::new(TunnelMap::new())),
                admitted_at: std::time::Instant::now(),
                removal_permit: None,
            },
        )
        .unwrap();

        let ack = tokio::time::timeout(Duration::from_secs(1), ack_rx.recv())
            .await
            .expect("ExportAgentSession blocked the session worker")
            .expect("session worker ended without an export ACK");
        assert_eq!(ack.command_id, "export-off-loop");
        assert!(ack.accepted, "export command was rejected: {:?}", ack.error);
    }

    fn stop_test_client(workdir: &std::path::Path, engine: Arc<RuntimeEngine>) -> WsClient {
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.to_path_buf(),
                repos_dir: None,
                codex_home: workdir.join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine,
            shutdown_rx,
        )
    }

    #[tokio::test]
    async fn agent_data_commands_return_the_expected_result() {
        let workdir = tempfile::tempdir().unwrap();
        let client = stop_test_client(workdir.path(), Arc::new(RuntimeEngine::new()));
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let (ack_tx, mut ack_rx) = mpsc::channel(1);
        for kind in ["RemoveCheckout", "RemoveAgent", "ListAgentIds"] {
            let listing = kind == "ListAgentIds";
            let command = if listing {
                serde_json::json!({"type": kind, "after": null})
            } else {
                serde_json::json!({"type": kind, "agentId": 1})
            };
            let text = serde_json::json!({
                "v": wire::PROTOCOL_VERSION, "kind": "command", "commandId": kind, "command": command,
            }).to_string();
            for _ in 0..2 {
                client
                    .clone()
                    .run_session_work(SessionWork::Command {
                        opened: Some(Box::new(serde_json::from_str(&text).unwrap())),
                        text: text.clone(),
                        ack_tx: ack_tx.clone(),
                        tunnels: tunnels.clone(),
                        admitted_at: std::time::Instant::now(),
                        removal_permit: None,
                    })
                    .await;
                let ack = ack_rx.try_recv().unwrap();
                if listing {
                    assert!(ack.accepted, "{ack:?}");
                    assert_eq!(
                        ack.result.unwrap(),
                        serde_json::json!({"ids": [], "next": null})
                    );
                } else {
                    assert!(ack.accepted);
                    assert_eq!(ack.result.unwrap(), serde_json::json!({ "done": true }));
                    let cache = client.completed_commands.lock().unwrap();
                    assert!(cache.entries.contains_key(kind));
                }
            }
        }
    }

    #[tokio::test]
    async fn removal_finishes_after_its_ack_receiver_disconnects() {
        let workdir = tempfile::tempdir().unwrap();
        let client = stop_test_client(workdir.path(), Arc::new(RuntimeEngine::new()));
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let keys = AccountKeyStore::default();
        let (old_tx, old_rx) = mpsc::channel(1);
        let (work_tx, mut work_rx) = mpsc::channel(1);
        let text = serde_json::json!({
            "v": wire::PROTOCOL_VERSION, "kind": "command",
            "commandId": "remove-after-disconnect",
            "command": {"type": "RemoveCheckout", "agentId": 15},
        })
        .to_string();
        client
            .admit_command("account", &text, &keys, &old_tx, &tunnels, &work_tx)
            .unwrap();
        let work = work_rx.recv().await.unwrap();
        drop(old_rx);
        client.clone().run_session_work(work).await;
        let (new_tx, mut new_rx) = mpsc::channel(1);
        client
            .admit_command("account", &text, &keys, &new_tx, &tunnels, &work_tx)
            .unwrap();
        let ack = new_rx.try_recv().unwrap();
        assert!(ack.accepted);
        assert_eq!(ack.result.unwrap(), serde_json::json!({"done": true}));
        assert!(
            work_rx.try_recv().is_err(),
            "only this completed command's exact replay is cached"
        );
    }

    #[tokio::test]
    async fn revoked_access_finishes_running_and_queued_removals_with_full_outbox_without_starting_agent(
    ) {
        let workdir = tempfile::tempdir().unwrap();
        let repos = workdir.path().join("repos");
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(repos.clone())));
        let mut client = stop_test_client(workdir.path(), engine.clone());
        let (_shutdown, shutdown) = watch::channel(false);
        client.shutdown = shutdown;
        let durable = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        engine
            .conversation_records()
            .unwrap()
            .import_legacy(&[])
            .unwrap();
        durable.persist(exited("retained")).await.unwrap();
        durable.force_count_quota_full().unwrap();
        let private = repos.join("agents/15");
        std::fs::create_dir(&private).unwrap();
        std::fs::write(private.join("output"), "data").unwrap();
        let mut trash = engine.start_agent_trash().unwrap();
        let removing = AgentId::new("15");
        let (stop, release_stop) = engine
            .install_held_stop_agent_for_test(removing, 1, Uuid::new_v4())
            .await;
        let launch = Arc::new(crate::blocking::DelayGate::default());
        let release_launch = crate::blocking::ReleaseGateOnDrop(launch.clone());
        engine.hold_launch_for_test(launch.clone());
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let mut worker =
            SessionWorkerTask(tokio::spawn(client.clone().run_session_worker(work_rx)));
        let (ack_tx, _ack_rx) = mpsc::channel(1);
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let enqueue = |id: &str, command: serde_json::Value| {
            let text = serde_json::json!({
                "v": wire::PROTOCOL_VERSION, "kind": "command",
                "commandId": id, "command": command
            })
            .to_string();
            client
                .admit_command(
                    "account",
                    &text,
                    &AccountKeyStore::default(),
                    &ack_tx,
                    &tunnels,
                    &work_tx,
                )
                .unwrap();
        };
        let spawn_incarnation = Uuid::new_v4();
        let earlier = AgentId::new("99");
        enqueue(
            "previous-launch",
            serde_json::json!({
                "type": "SpawnAgent", "taskId": "1", "agentId": "99",
                "adapterType": "mock", "executionGeneration": 1, "spawnIncarnationId": spawn_incarnation,
                "projectSlug": "test", "mcpConfig": {"servers": {}, "mcpConfigRevision": 1}, "files": [],
                "config": {"model": "mock", "env": {}, "sealedEnv": {}, "extraArgs": [],
                    "guardrailPolicy": {"commandPrefixes": []}, "inactivityIdleSecs": 3600,
                    "autoCompactTokens": 300000}
            }),
        );
        tokio::time::timeout(Duration::from_secs(5), launch.wait_for_entries(1))
            .await
            .unwrap();
        let (_unchanged, mut completed) = engine
            .guard_spawn_for_test(&earlier, 1, spawn_incarnation)
            .await;
        enqueue(
            "running",
            serde_json::json!({"type": "RemoveCheckout", "agentId": 15}),
        );
        tokio::time::timeout(Duration::from_secs(5), stop)
            .await
            .unwrap()
            .unwrap();
        enqueue(
            "unrelated",
            serde_json::json!({"type": "WorktreeStatus", "agentId": "15"}),
        );
        enqueue(
            "waiting",
            serde_json::json!({"type": "RemoveCheckout", "agentId": 15}),
        );
        let copy = client.clone();
        let drain =
            tokio::spawn(async move { copy.finish_revoked(&mut worker, Some(&mut trash)).await });
        client
            .revoked
            .subscribe()
            .wait_for(|revoked| *revoked)
            .await
            .unwrap();
        assert!(!drain.is_finished());
        drop(release_launch);
        release_stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), drain)
            .await
            .unwrap()
            .unwrap();
        {
            let cache = client.completed_commands.lock().unwrap();
            assert!(!cache.entries.contains_key("unrelated"));
            for id in ["running", "waiting"] {
                let entry = cache
                    .entries
                    .get(id)
                    .unwrap_or_else(|| panic!("accepted removal {id} must finish"));
                assert_eq!(entry.ack.result, Some(serde_json::json!({"done": true})));
            }
        }
        assert!(!private.exists());
        assert_eq!(
            std::fs::read_dir(repos.join("runtime/.trash"))
                .unwrap()
                .count(),
            0
        );
        let retained = durable
            .pending()
            .await
            .unwrap()
            .expect("drain did not await signal ACK");
        durable
            .acknowledge(&retained, retained.signal_id)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), completed.wait_for(|done| *done))
            .await
            .unwrap()
            .unwrap();
        assert!(engine.status_note(&earlier).await.is_none());
    }

    #[tokio::test]
    async fn removals_cannot_fill_command_admission() {
        let workdir = tempfile::tempdir().unwrap();
        let engine =
            Arc::new(RuntimeEngine::new().with_repos_dir(Some(workdir.path().join("repos"))));
        let client = stop_test_client(workdir.path(), engine.clone());
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let (ack_tx, mut ack_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let (work_tx, mut work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let limit = crate::engine::agent_removal::MAX_AGENT_REMOVALS;
        let admit = |agent: usize| {
            let text = serde_json::json!({
                "v": wire::PROTOCOL_VERSION, "kind": "command",
                "commandId": format!("remove-{agent}"),
                "command": {"type": "RemoveAgent", "agentId": agent},
            })
            .to_string();
            client
                .admit_command(
                    "account",
                    &text,
                    &AccountKeyStore::default(),
                    &ack_tx,
                    &tunnels,
                    &work_tx,
                )
                .unwrap()
        };
        for agent in 1..=limit + 1 {
            admit(agent);
        }
        let busy = ack_rx.try_recv().unwrap();
        assert!(busy.accepted);
        assert_eq!(
            busy.result.unwrap(),
            serde_json::json!({ "done": false, "retrySoon": true })
        );
        assert_eq!(work_tx.capacity(), SESSION_WORK_CAPACITY - limit);
        let launch = serde_json::json!({
            "v": wire::PROTOCOL_VERSION, "kind": "command", "commandId": "unrelated-launch",
            "command": {
                "type": "SpawnAgent", "taskId": "1", "agentId": "999",
                "adapterType": "mock", "executionGeneration": 1,
                "spawnIncarnationId": Uuid::new_v4(),
                "projectSlug": "test", "mcpConfig": {"servers": {}, "mcpConfigRevision": 1}, "files": [],
                "config": {"model": "mock", "env": {}, "sealedEnv": {}, "extraArgs": [],
                    "guardrailPolicy": {"commandPrefixes": []}, "inactivityIdleSecs": 3600,
                    "autoCompactTokens": 300000}
            }
        })
        .to_string();
        client
            .admit_command(
                "account",
                &launch,
                &AccountKeyStore::default(),
                &ack_tx,
                &tunnels,
                &work_tx,
            )
            .unwrap();
        let mut removals: Vec<_> = (0..limit).map(|_| work_rx.try_recv().unwrap()).collect();
        client
            .clone()
            .run_session_work(work_rx.try_recv().unwrap())
            .await;
        assert!(ack_rx.try_recv().unwrap().accepted);
        assert!(engine.active_agents().await.iter().any(|a| a.id.0 == "999"));
        assert!(removals.pop().is_some());
        admit(limit + 1);
        assert_eq!(work_tx.capacity(), SESSION_WORK_CAPACITY - 1);
        assert!(ack_rx.try_recv().is_err());
        drop(removals);
        engine.stop_all_agents().await;
    }

    /// A graceful stop that waits for a busy provider delays only its own
    /// agent's lane. Another agent's WorktreeStatus ACKs meanwhile; the
    /// stopping agent's later status stays behind the stop.
    #[tokio::test(flavor = "current_thread")]
    async fn pending_graceful_stop_does_not_block_other_agent_commands() {
        let workdir = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new());
        let stopping = AgentId::new("stopping-b");
        let incarnation = Uuid::new_v4();
        let (stop_seen, release_stop) = engine
            .install_held_stop_agent_for_test(stopping.clone(), 3, incarnation)
            .await;
        let _flush_rx = engine
            .install_repository_flush_for_test(AgentId::new("status-a"))
            .await;
        let client = stop_test_client(workdir.path(), engine);
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));
        let (ack_tx, mut ack_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let enqueue = |command_id: &str, command: serde_json::Value| {
            try_enqueue_session_work(
                &work_tx,
                SessionWork::Command {
                    text: serde_json::json!({
                        "v": crate::wire::PROTOCOL_VERSION,
                        "kind": "command",
                        "commandId": command_id,
                        "command": command,
                    })
                    .to_string(),
                    opened: None,
                    ack_tx: ack_tx.clone(),
                    tunnels: tunnels.clone(),
                    admitted_at: std::time::Instant::now(),
                    removal_permit: None,
                },
            )
            .unwrap();
        };

        enqueue(
            "stop-b",
            serde_json::json!({
                "type": "StopAgent",
                "agentId": "stopping-b",
                "keepWorktree": true,
                "expectedExecutionGeneration": 3,
                "expectedSpawnIncarnationId": incarnation,
            }),
        );
        tokio::time::timeout(Duration::from_secs(2), stop_seen)
            .await
            .expect("StopAgent did not reach the supervisor")
            .unwrap();
        enqueue(
            "status-b",
            serde_json::json!({ "type": "WorktreeStatus", "agentId": "stopping-b" }),
        );
        enqueue(
            "status-a",
            serde_json::json!({ "type": "WorktreeStatus", "agentId": "status-a" }),
        );

        let status_a = tokio::time::timeout(Duration::from_secs(2), ack_rx.recv())
            .await
            .expect("WorktreeStatus for another agent waited behind a pending stop")
            .unwrap();
        assert_eq!(status_a.command_id, "status-a");
        assert!(status_a.accepted, "status-a rejected: {:?}", status_a.error);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), ack_rx.recv())
                .await
                .is_err(),
            "the stopping agent's lane must stay blocked while its stop waits"
        );

        release_stop.send(()).unwrap();
        let stop = tokio::time::timeout(Duration::from_secs(2), ack_rx.recv())
            .await
            .expect("released stop did not ACK")
            .unwrap();
        assert_eq!(stop.command_id, "stop-b");
        assert!(stop.accepted, "stop rejected: {:?}", stop.error);
        let status_b = tokio::time::timeout(Duration::from_secs(2), ack_rx.recv())
            .await
            .expect("status behind the stop did not ACK")
            .unwrap();
        assert_eq!(status_b.command_id, "status-b");
        assert!(
            !status_b.accepted
                && status_b
                    .error
                    .as_deref()
                    .is_some_and(|error| error.contains("unknown agent")),
            "status-b ran before the stop retired its agent: {status_b:?}"
        );
    }

    struct StopReplay {
        client: WsClient,
        work_tx: mpsc::Sender<SessionWork>,
        text: String,
        _worker: SessionWorkerTask,
    }

    impl StopReplay {
        const AGENT: &str = "stop-replay";

        fn new(workdir: &std::path::Path, engine: Arc<RuntimeEngine>, incarnation: Uuid) -> Self {
            let client = stop_test_client(workdir, engine);
            let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
            let worker =
                SessionWorkerTask(tokio::spawn(client.clone().run_session_worker(work_rx)));
            let text = serde_json::json!({
                "v": crate::wire::PROTOCOL_VERSION,
                "kind": "command",
                "commandId": "stop-replay",
                "command": {
                    "type": "StopAgent",
                    "agentId": Self::AGENT,
                    "keepWorktree": true,
                    "expectedExecutionGeneration": 3,
                    "expectedSpawnIncarnationId": incarnation,
                },
            })
            .to_string();
            Self {
                client,
                work_tx,
                text,
                _worker: worker,
            }
        }

        // Each admission has its own ACK channel, as on separate connections.
        fn admit(&self) -> mpsc::Receiver<CommandAckMessage> {
            let (tx, rx) = mpsc::channel(2);
            self.client
                .admit_command(
                    "account",
                    &self.text,
                    &AccountKeyStore::default(),
                    &tx,
                    &Arc::new(std::sync::Mutex::new(TunnelMap::new())),
                    &self.work_tx,
                )
                .unwrap();
            rx
        }

        fn assert_joined(&self) {
            let cache = self.client.completed_commands.lock().unwrap();
            assert!(cache.entries.is_empty());
            assert_eq!(cache.inflight["stop-replay"].1.len(), 2);
            assert_eq!(self.work_tx.capacity(), SESSION_WORK_CAPACITY);
        }
    }

    async fn stop_replay_ack(rx: &mut mpsc::Receiver<CommandAckMessage>) -> CommandAckMessage {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("StopAgent ACK did not arrive")
            .expect("StopAgent ACK channel closed")
    }

    #[tokio::test]
    async fn stop_replay_joins_a_gated_final_snapshot() {
        let _executors = crate::blocking::isolate_test_executors(2, 1);
        let workdir = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new());
        let incarnation = Uuid::new_v4();
        let replay = StopReplay::new(workdir.path(), engine.clone(), incarnation);
        let wt = workdir.path().join("checkout");
        let repo = git2::Repository::init_opts(
            &wt,
            git2::RepositoryInitOptions::new().initial_head("main"),
        )
        .unwrap();
        let tree = repo
            .find_tree(repo.index().unwrap().write_tree().unwrap())
            .unwrap();
        let sig = git2::Signature::now("Snapshot", "snapshot@example.test").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "Initial", &tree, &[])
            .unwrap();
        std::fs::write(wt.join("dirty"), b"final change").unwrap();

        let snapshots = engine.signal_sender().snapshots;
        snapshots
            .register(
                StopReplay::AGENT,
                Some(3),
                Some(incarnation),
                Some(&wt),
                Some("main"),
                None,
            )
            .unwrap();
        let capture_gate = snapshots.hold_next_build_for_test();
        let (stop_seen, release_stop) = engine
            .install_held_stop_agent_for_test(AgentId::new(StopReplay::AGENT), 3, incarnation)
            .await;
        let mut exits = engine.subscribe_signals();
        let mut first = replay.admit();
        tokio::time::timeout(Duration::from_secs(5), stop_seen)
            .await
            .unwrap()
            .unwrap();
        release_stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), capture_gate.0.wait_for_entries(1))
            .await
            .expect("final snapshot did not reach its build gate");
        let mut second = replay.admit();
        replay.assert_joined();
        assert_eq!(snapshots.final_capture_probe(), (1, false));
        assert!(matches!(
            exits.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ));
        assert!(matches!(
            first.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
        assert!(matches!(
            second.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
        drop(capture_gate);

        let first = stop_replay_ack(&mut first).await;
        let second = stop_replay_ack(&mut second).await;
        assert!(first.accepted, "{first:?}");
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(&second).unwrap()
        );
        assert_eq!(snapshots.final_capture_probe(), (1, false));
        assert_eq!(
            std::fs::read_dir(workdir.path().join(".unc/snapshots/queue"))
                .unwrap()
                .filter(|entry| entry
                    .as_ref()
                    .unwrap()
                    .path()
                    .extension()
                    .is_some_and(|ext| ext == "zip"))
                .count(),
            1,
        );
        assert!(matches!(exits.try_recv().unwrap(), Signal::AgentExited {
            spawn_incarnation_id: Some(found), ..
        } if found == incarnation));
        assert!(engine.active_agents().await.is_empty());

        // A subsequent admission returns the completed result synchronously.
        assert_eq!(
            serde_json::to_value(replay.admit().try_recv().unwrap()).unwrap(),
            serde_json::to_value(first).unwrap(),
        );
    }

    #[tokio::test]
    async fn stop_replay_after_terminal_deadline_is_admitted_again() {
        let _executors = crate::blocking::isolate_test_executors(2, 1);
        let workdir = tempfile::tempdir().unwrap();
        let engine =
            Arc::new(RuntimeEngine::new().with_repos_dir(Some(workdir.path().join("repos"))));
        let durable = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine.install_durable_signal_store(durable).await.unwrap();
        let incarnation = Uuid::new_v4();
        let (stop_seen, release_stop) = engine
            .install_held_stop_agent_for_test(AgentId::new(StopReplay::AGENT), 3, incarnation)
            .await;
        let replay = StopReplay::new(workdir.path(), engine.clone(), incarnation);
        let mut exits = engine.subscribe_signals();
        tokio::time::pause();
        let mut first = replay.admit();
        // On this single-threaded executor the Stop handler subscribes, sends,
        // and arms its timeout before yielding to the supervisor.
        tokio::time::timeout(Duration::from_secs(5), stop_seen)
            .await
            .unwrap()
            .unwrap();
        let mut second = replay.admit();
        replay.assert_joined();
        tokio::time::advance(crate::engine::STOP_AGENT_COMPLETION_TIMEOUT).await;

        let expired = stop_replay_ack(&mut first).await;
        assert!(!expired.accepted);
        assert_eq!(
            expired.error.as_deref(),
            Some("StopAgent stop-replay: terminal publication timed out")
        );
        assert_eq!(expired.error_code, None);
        assert_eq!(expired.error_class, None);
        assert_eq!(
            serde_json::to_value(expired).unwrap(),
            serde_json::to_value(stop_replay_ack(&mut second).await).unwrap(),
        );
        {
            let cache = replay.client.completed_commands.lock().unwrap();
            assert!(cache.inflight.is_empty());
            assert!(cache.entries.is_empty());
        }

        tokio::time::resume();
        release_stop.send(()).unwrap();
        let signal = tokio::time::timeout(Duration::from_secs(5), exits.recv())
            .await
            .expect("released supervisor did not publish its exit")
            .unwrap();
        assert!(matches!(signal, Signal::AgentExited {
            spawn_incarnation_id: Some(found), ..
        } if found == incarnation));
        assert!(engine.active_agents().await.is_empty());

        let mut retry = replay.admit();
        let ack = stop_replay_ack(&mut retry).await;
        assert!(ack.accepted, "{ack:?}");
        assert_eq!(ack.command_id, "stop-replay");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn ordered_worker_survives_obsolete_session_ack_channel() {
        let workdir = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new());
        let durable = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        durable.persist(exited("retained")).await.unwrap();
        durable.force_count_quota_full().unwrap();

        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: None,
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine,
            shutdown_rx,
        );
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let auth_command = |command_id: &str, adapter: &str| {
            serde_json::json!({
                "v": crate::wire::PROTOCOL_VERSION,
                "kind": "command",
                "commandId": command_id,
                "command": { "type": "AuthenticateCLI", "adapterType": adapter }
            })
            .to_string()
        };

        let (old_ack_tx, old_ack_rx) = mpsc::channel(1);
        work_tx
            .send(SessionWork::Command {
                text: auth_command("old-session", "unsupported-one"),
                opened: None,
                ack_tx: old_ack_tx,
                tunnels: tunnels.clone(),
                admitted_at: std::time::Instant::now(),
                removal_permit: None,
            })
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(25)).await;
        drop(old_ack_rx);
        let retained = durable.pending().await.unwrap().unwrap();
        durable
            .acknowledge(&retained, retained.signal_id)
            .await
            .unwrap();
        let first_auth = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(pending) = durable.pending().await.unwrap() {
                    break pending;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("old-session command did not finish after reconnect drain");
        durable
            .acknowledge(&first_auth, first_auth.signal_id)
            .await
            .unwrap();

        // The authoritative replacement retries the same commandId/payload.
        // It receives the recorded result; the engine is not called again, so
        // no second AuthFailed signal enters the durable outbox.
        let (retry_ack_tx, mut retry_ack_rx) = mpsc::channel(1);
        work_tx
            .send(SessionWork::Command {
                text: auth_command("old-session", "unsupported-one"),
                opened: None,
                ack_tx: retry_ack_tx,
                tunnels: tunnels.clone(),
                admitted_at: std::time::Instant::now(),
                removal_permit: None,
            })
            .await
            .unwrap();
        let retry_ack = tokio::time::timeout(Duration::from_secs(2), retry_ack_rx.recv())
            .await
            .expect("replacement retry did not receive cached ACK")
            .unwrap();
        assert_eq!(retry_ack.command_id, "old-session");
        assert!(retry_ack.accepted);
        assert!(durable.pending().await.unwrap().is_none());

        // Reusing the id with a different payload cannot borrow the recorded
        // success and also must not execute the changed command.
        let (collision_ack_tx, mut collision_ack_rx) = mpsc::channel(1);
        work_tx
            .send(SessionWork::Command {
                text: auth_command("old-session", "different-payload"),
                opened: None,
                ack_tx: collision_ack_tx,
                tunnels: tunnels.clone(),
                admitted_at: std::time::Instant::now(),
                removal_permit: None,
            })
            .await
            .unwrap();
        let collision_ack = collision_ack_rx.recv().await.unwrap();
        assert!(!collision_ack.accepted);
        assert!(collision_ack.error.unwrap().contains("different command"));
        assert!(durable.pending().await.unwrap().is_none());

        let (new_ack_tx, mut new_ack_rx) = mpsc::channel(1);
        work_tx
            .send(SessionWork::Command {
                text: auth_command("new-session", "unsupported-two"),
                opened: None,
                ack_tx: new_ack_tx,
                tunnels,
                admitted_at: std::time::Instant::now(),
                removal_permit: None,
            })
            .await
            .unwrap();
        let ack = tokio::time::timeout(Duration::from_secs(2), new_ack_rx.recv())
            .await
            .expect("global command worker stopped with obsolete session")
            .unwrap();
        assert_eq!(ack.command_id, "new-session");
        assert!(ack.accepted);
    }

    fn test_cleanup_relative(root: &std::path::Path) -> DurableRelativePath {
        let root = crate::safe_remove::PinnedRoot::admit(root, false).unwrap();
        let (root_device, root_inode) = root.identity().unwrap();
        DurableRelativePath {
            relative: "ack-disconnect".into(),
            root_device,
            root_inode,
            target_device: 0,
            target_inode: 0,
        }
    }

    async fn wait_exit_services_cleaned(durable: &DurableSignalStore) -> ExitedAgentRecord {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let record = durable
                    .pending_exited_agents()
                    .await
                    .unwrap()
                    .pop()
                    .unwrap();
                if record.service_disposition == ExitedAgentDisposition::Cleaned {
                    return record;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("service cleanup did not reach durable completion")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn deferred_boot_export_cleanup_keeps_snapshots_and_live_exports_available() {
        let limit = 4;
        let _executors = crate::blocking::isolate_test_executors(limit, 4);
        let root = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos")));
        let store = Arc::new(
            DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        store.persist_export_cleanup("old").await.unwrap();
        let cleanup_root = engine.export_cleanup_root().unwrap();
        let residue = cleanup_root.path().join("export-old");
        std::fs::create_dir_all(&residue).unwrap();
        std::fs::write(residue.join("session.zip"), b"retained until cleanup").unwrap();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let mut jobs = Vec::new();
        for _ in 0..limit {
            let gate = gate.clone();
            jobs.push(tokio::spawn(async move {
                crate::blocking::run_blocking(move || gate.wait())
                    .await
                    .unwrap();
            }));
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while gate.entered() < limit {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("export cleanup test did not occupy every isolated git permit");
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let watchdog = std::thread::spawn({
            let gate = gate.clone();
            move || {
                let progressed_while_held = done_rx.recv_timeout(Duration::from_secs(60)).is_ok();
                gate.release();
                progressed_while_held
            }
        });
        engine
            .install_durable_signal_store_deferred_cleanup(store.clone())
            .await
            .unwrap();
        let live_token = store.persist_export_cleanup("live").await.unwrap();
        let sweep = tokio::spawn({
            let store = store.clone();
            async move {
                crate::engine::session_export::sweep_pending_export_cleanups(&store, &cleanup_root)
                    .await;
            }
        });
        assert!(engine.active_agents().await.is_empty());
        assert!(store
            .advance_export_cleanup("live", live_token, "building")
            .await
            .unwrap());
        assert!(residue.exists());
        // These probes complete before the watchdog releases the occupied lane.
        done_tx.send(()).ok();
        assert!(
            watchdog.join().unwrap(),
            "boot metadata and snapshots waited for export deletion"
        );
        for job in jobs {
            job.await.unwrap();
        }
        sweep.await.unwrap();
        assert!(!residue.exists());
        assert_eq!(store.pending_export_cleanups().await.unwrap(), vec!["live"]);
    }

    fn loopback_client(
        root: &std::path::Path,
        port: u16,
        engine: Arc<RuntimeEngine>,
    ) -> (watch::Sender<bool>, WsClient) {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: root.to_path_buf(),
                repos_dir: None,
                codex_home: root.join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );
        (shutdown_tx, client)
    }

    /// Drive the same signal releases and service cleanup as a connected runtime.
    pub(crate) async fn review_ack_peer(
        root: &std::path::Path,
        engine: Arc<RuntimeEngine>,
        durable: Arc<DurableSignalStore>,
    ) -> (impl Sized, Arc<tokio::sync::Mutex<()>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let (shutdown, client) =
            loopback_client(root, listener.local_addr().unwrap().port(), engine);
        let session = SessionWorkerTask(tokio::spawn(async move {
            let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
            let worker =
                SessionWorkerTask(tokio::spawn(client.clone().run_session_worker(work_rx)));
            let mut signals = client.engine.subscribe_signals();
            let mut persisted = durable.subscribe();
            client
                .connect_and_run_session(
                    &mut signals,
                    &mut persisted,
                    &durable,
                    &work_tx,
                    &mut None,
                )
                .await
                .unwrap();
            drop(worker);
        }));
        let mut socket = test_kbs::accept_from(&listener, &broker).await;
        let ack_gate = Arc::new(tokio::sync::Mutex::new(()));
        let send_gate = ack_gate.clone();
        let peer = SessionWorkerTask(tokio::spawn(async move {
            while let Some(frame) = socket.next().await {
                match frame.unwrap() {
                    tungstenite::Message::Text(text) => {
                        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                        if let Some(id) = frame["signalId"].as_str() {
                            let _send = send_gate.lock().await;
                            let ack = serde_json::json!({
                                "v":wire::PROTOCOL_VERSION, "kind":"signalAck", "signalId":id
                            });
                            socket
                                .send(tungstenite::Message::Text(ack.to_string().into()))
                                .await
                                .unwrap();
                        }
                    }
                    tungstenite::Message::Ping(p) => {
                        socket.send(tungstenite::Message::Pong(p)).await.unwrap()
                    }
                    _ => {}
                }
            }
        }));
        ((shutdown, session, peer), ack_gate)
    }

    async fn exit_ack_cleanup_fixture(
        port: u16,
    ) -> (
        (tempfile::TempDir, watch::Sender<bool>),
        Arc<RuntimeEngine>,
        Arc<DurableSignalStore>,
        WsClient,
    ) {
        let root = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos"))));
        let durable = Arc::new(
            DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let incarnation = Uuid::new_v4();
        let record = ExitedAgentRecord {
            version: 2,
            agent_id: "ack-disconnect".into(),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(incarnation),
            terminal_kind: ExitedAgentTerminalKind::AgentExited,
            phase: ExitedAgentPhase::Owned,
            signal_id: None,
            stream_epoch: None,
            state_sequence: None,
            ordinal: None,
            envelope_json: None,
            keep_worktree: true,
            service_disposition: ExitedAgentDisposition::Pending,
            worktree_disposition: ExitedAgentDisposition::Retained,
            worktree: None,
            bare_repo: None,
            runtime_private: Some(test_cleanup_relative(&root.path().join("repos/runtime"))),
            agent_dir: Some(test_cleanup_relative(&root.path().join("repos/agents"))),
            live_session_facts: DurableLiveSessionFacts::default(),
            review_reservation: false,
            physical_cleanup_complete: false,
            installed_checkout: false,
            superseded: Vec::new(),
        };
        let prepared = durable
            .prepare_exited_agent(
                record,
                Signal::AgentExited {
                    agent_id: AgentId::new("ack-disconnect"),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(incarnation),
                    exit_code: Some(0),
                    signal: None,
                    exit_reason: crate::types::ExitReason::Stopped,
                },
            )
            .await
            .unwrap();
        durable.publish_exited_agent(&prepared).await.unwrap();
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        engine
            .install_dev_server_for_test(AgentId::new("ack-disconnect"), Some(7), Some(incarnation))
            .await;
        let (shutdown_tx, client) = loopback_client(root.path(), port, engine.clone());
        ((root, shutdown_tx), engine, durable, client)
    }

    #[tokio::test]
    async fn disconnected_exit_ack_keeps_cleanup_obligation_and_reconnect_does_not_repeat_it() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let (_root, engine, durable, client) =
            exit_ack_cleanup_fixture(listener.local_addr().unwrap().port()).await;
        let mut signals = engine.subscribe_signals();
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await
        }));
        let run_session = || {
            let client = client.clone();
            let durable = durable.clone();
            let work_tx = work_tx.clone();
            tokio::spawn(async move {
                let mut signals = client.engine.subscribe_signals();
                let mut persisted = durable.subscribe();
                client
                    .connect_and_run_session(
                        &mut signals,
                        &mut persisted,
                        &durable,
                        &work_tx,
                        &mut None,
                    )
                    .await
                    .unwrap();
            })
        };
        let first_session = run_session();
        let mut socket = test_kbs::accept_from(&listener, &broker).await;
        let mut exit_id = None;
        for expected in ["Handshake", "ActiveAgents", "AgentExited"] {
            let tungstenite::Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                panic!("expected text");
            };
            let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(frame["signal"]["type"], expected);
            if expected == "AgentExited" {
                exit_id = Some(frame["signalId"].clone());
            }
        }
        let gate = Arc::new(crate::blocking::DelayGate::default());
        struct ReleaseGate(Arc<crate::blocking::DelayGate>);
        impl Drop for ReleaseGate {
            fn drop(&mut self) {
                self.0.release();
            }
        }
        let _release = ReleaseGate(gate.clone());
        let writer_hold = tokio::spawn({
            let durable = durable.clone();
            let gate = gate.clone();
            async move {
                durable.pause_writer_for_test(gate).await;
            }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        socket
            .send(tungstenite::Message::Text(
                serde_json::json!({
                    "v": wire::PROTOCOL_VERSION, "kind": "signalAck", "signalId": exit_id.unwrap(),
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while durable.queued_requests_for_test() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ACK did not enter writer queue");
        socket
            .send(tungstenite::Message::Close(None))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), first_session)
            .await
            .expect("session did not close while ACK was delayed")
            .unwrap();
        gate.release();
        writer_hold.await.unwrap();
        let stopped = tokio::time::timeout(Duration::from_secs(2), signals.recv())
            .await
            .expect("disconnected ACK lost service cleanup")
            .unwrap();
        assert!(matches!(stopped, Signal::DevServerStopped { .. }));
        assert_eq!(
            engine
                .dev_server_port(&AgentId::new("ack-disconnect"))
                .await,
            None
        );
        let record = wait_exit_services_cleaned(&durable).await;
        assert_eq!(record.phase, ExitedAgentPhase::ServicesCleaned);

        let second_session = run_session();
        let mut socket = test_kbs::accept_from(&listener, &broker).await;
        for expected in ["Handshake", "ActiveAgents", "DevServerStopped"] {
            let tungstenite::Message::Text(text) = socket.next().await.unwrap().unwrap() else {
                panic!("expected text");
            };
            let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!(frame["signal"]["type"], expected);
        }
        socket
            .send(tungstenite::Message::Close(None))
            .await
            .unwrap();
        second_session.await.unwrap();
        let _recovery = WsClient::enqueue_recovered_service_cleanup(&durable, &work_tx)
            .await
            .unwrap();
        while let Ok(Ok(signal)) =
            tokio::time::timeout(Duration::from_millis(100), signals.recv()).await
        {
            assert!(
                !matches!(signal, Signal::DevServerStopped { .. }),
                "cleanup ran twice: {signal:?}"
            );
        }
    }

    #[tokio::test]
    async fn startup_schedules_ack_observed_pending_service_cleanup() {
        let (_root, _, durable, mut client) = exit_ack_cleanup_fixture(1).await;
        let exit = durable.pending().await.unwrap().unwrap();
        durable.acknowledge(&exit, exit.signal_id).await.unwrap();
        let durable = Arc::new(
            DurableSignalStore::open(&client.config.workdir, &client.config.runtime_id)
                .await
                .unwrap(),
        );
        let engine = Arc::new(
            RuntimeEngine::new().with_repos_dir(Some(client.config.workdir.join("repos"))),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        let record = durable
            .pending_exited_agents()
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(record.phase, ExitedAgentPhase::AckObserved);
        engine
            .install_dev_server_for_test(
                AgentId::new(&record.agent_id),
                record.execution_generation,
                record.spawn_incarnation_id,
            )
            .await;
        let mut signals = engine.subscribe_signals();
        client.engine = engine;
        let (work_tx, mut work_rx) = mpsc::channel(1);
        work_tx
            .try_send(SessionWork::TeardownAgentServices {
                agent_id: record.agent_id.clone(),
                execution_generation: record.execution_generation,
                spawn_incarnation_id: record.spawn_incarnation_id,
                superseded: Vec::new(),
            })
            .ok()
            .unwrap();
        let _recovery = tokio::time::timeout(
            Duration::from_secs(2),
            WsClient::enqueue_recovered_service_cleanup(&durable, &work_tx),
        )
        .await
        .expect("recovery admission blocked reconnect on a full work queue")
        .unwrap();
        // Remove the synthetic full-queue item; the recovery producer owns the
        // real obligation and admits it once capacity becomes available.
        work_rx.recv().await.unwrap();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            client.run_session_worker(work_rx).await
        }));
        let stopped = tokio::time::timeout(Duration::from_secs(2), signals.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(stopped, Signal::DevServerStopped { .. }));
        let record = wait_exit_services_cleaned(&durable).await;
        assert_eq!(record.service_disposition, ExitedAgentDisposition::Cleaned);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn reconnect_ack_of_full_outbox_exit_preserves_same_generation_replacement_services() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let port = listener.local_addr().unwrap().port();
        let exited_incarnation = Uuid::new_v4();
        let replacement_incarnation = Uuid::new_v4();
        let expected_replacement = replacement_incarnation.to_string();
        let server = tokio::spawn(async move {
            let mut first = test_kbs::accept_from(&listener, &broker).await;
            let mut retained_signal_id = None;
            for expected in ["Handshake", "ActiveAgents", "AgentExited"] {
                let tungstenite::Message::Text(text) = first.next().await.unwrap().unwrap() else {
                    panic!("expected first-session text frame");
                };
                let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                assert_eq!(frame["signal"]["type"], expected);
                if expected == "AgentExited" {
                    assert_eq!(
                        frame["signal"]["spawnIncarnationId"],
                        exited_incarnation.to_string()
                    );
                    retained_signal_id = Some(frame["signalId"].clone());
                }
            }
            first.send(tungstenite::Message::Close(None)).await.unwrap();

            let mut second = test_kbs::accept_from(&listener, &broker).await;
            for expected in ["Handshake", "ActiveAgents", "AgentExited"] {
                let tungstenite::Message::Text(text) = second.next().await.unwrap().unwrap() else {
                    panic!("expected replacement-session text frame");
                };
                let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                assert_eq!(frame["signal"]["type"], expected);
                if expected == "ActiveAgents" {
                    let replacement = frame["signal"]["agents"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|agent| agent["agentId"] == "same-generation")
                        .expect("replacement missing from reconnect snapshot");
                    assert_eq!(replacement["executionGeneration"], 1);
                    assert_eq!(replacement["spawnIncarnationId"], expected_replacement);
                }
            }
            second
                .send(tungstenite::Message::Text(
                    serde_json::json!({
                        "v": crate::wire::PROTOCOL_VERSION,
                        "kind": "signalAck",
                        "signalId": retained_signal_id.unwrap(),
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            second
                .send(tungstenite::Message::Ping(
                    b"teardown-drained".as_slice().into(),
                ))
                .await
                .unwrap();
            loop {
                match second.next().await.unwrap().unwrap() {
                    tungstenite::Message::Pong(payload)
                        if payload.as_ref() == b"teardown-drained" =>
                    {
                        break;
                    }
                    tungstenite::Message::Ping(payload) => {
                        second
                            .send(tungstenite::Message::Pong(payload))
                            .await
                            .unwrap();
                    }
                    other => panic!("unexpected frame while draining exit ACK: {other:?}"),
                }
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            second
                .send(tungstenite::Message::Close(None))
                .await
                .unwrap();
        });

        let workdir = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new());
        let durable = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        durable
            .persist(Signal::AgentExited {
                agent_id: AgentId::new("same-generation"),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(exited_incarnation),
                exit_code: Some(0),
                signal: None,
                exit_reason: ExitReason::Stopped,
            })
            .await
            .unwrap();
        durable.force_count_quota_full().unwrap();

        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: None,
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );
        let mut sig_rx = engine.subscribe_signals();
        let mut persisted_rx = durable.subscribe();
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));

        tokio::time::timeout(
            Duration::from_secs(5),
            client.connect_and_run_session(
                &mut sig_rx,
                &mut persisted_rx,
                &durable,
                &work_tx,
                &mut None,
            ),
        )
        .await
        .expect("first session deadlocked")
        .unwrap();

        let cache = tempfile::tempdir().unwrap();
        let cache_marker = cache.path().join("replacement-playwright");
        std::fs::write(&cache_marker, b"replacement").unwrap();
        let artifacts = tempfile::tempdir().unwrap();
        let artifacts_marker = artifacts.path().join("replacement-artifact");
        std::fs::write(&artifacts_marker, b"replacement").unwrap();
        engine
            .install_playwright_for_test(
                AgentId::new("same-generation"),
                Some(1),
                Some(replacement_incarnation),
                cache.path().to_path_buf(),
                artifacts.path().to_path_buf(),
                12346,
            )
            .await;
        engine
            .install_dev_server_for_test(
                AgentId::new("same-generation"),
                Some(1),
                Some(replacement_incarnation),
            )
            .await;

        tokio::time::timeout(
            Duration::from_secs(5),
            client.connect_and_run_session(
                &mut sig_rx,
                &mut persisted_rx,
                &durable,
                &work_tx,
                &mut None,
            ),
        )
        .await
        .expect("replacement session deadlocked")
        .unwrap();
        server.await.unwrap();

        assert_eq!(durable.pending_count().unwrap(), 16_383);
        assert_eq!(
            engine
                .dev_server_port(&AgentId::new("same-generation"))
                .await,
            Some(1)
        );
        assert_eq!(
            engine
                .playwright_dashboard_port(&AgentId::new("same-generation"))
                .await,
            Some(12346)
        );
        assert!(cache_marker.exists());
        assert!(artifacts_marker.exists());
    }

    fn socket_command_id(qualifier: &str) -> String {
        format!("01ARZ3NDEKTSV4RRFFQ69G5FAV:{qualifier}")
    }

    struct SocketRepo {
        forge: crate::git_transport::test_forge::TestForge,
        binding: crate::repo::RepoBinding,
        layout: crate::repo::RepoLayout,
        access: serde_json::Value,
    }

    impl SocketRepo {
        async fn new(engine: &RuntimeEngine) -> Self {
            use crate::git_transport::test_forge::{seed_repo, ForgeOptions, TestForge, TOKEN};
            let stores = engine.repo_store().unwrap().clone();
            crate::blocking::run_blocking(move || {
                let forge = TestForge::start(ForgeOptions::default());
                let name = "team/repo";
                seed_repo(&forge, name);
                forge.set_repository_identity(1, name);
                let url = forge.url(name);
                let origin = crate::kbs::envelope::canonical_origin(&url).unwrap();
                let owner = crate::types::VerifiedRepoOwner {
                    provider: crate::types::GitProviderKind::Gitlab,
                    forge_origin: origin.clone(),
                    repository_id: "1".into(),
                };
                let binding = crate::engine::repo_binding_for_command(&url, &owner).unwrap();
                let layout = stores.provisional(&binding).unwrap();
                let scheme = crate::types::GitAuthScheme::GitlabPrivateToken;
                let transport = crate::repo::RepoTransport::from_binding(
                    &binding,
                    TOKEN,
                    Some(scheme),
                    None,
                    Some(&forge.ca_path()),
                )
                .unwrap();
                stores
                    .initialize(&layout, &binding, |stage| {
                        transport.clone_into(stage, crate::git_transport::NETWORK_RETRY, None)
                    })
                    .unwrap();
                let token = test_kbs::sealed_for(
                    TOKEN,
                    crate::kbs::envelope::SecretBinding::new("git-token", &origin, ""),
                );
                let access = serde_json::json!({
                    "repoUrl": url, "verifiedOwner": owner, "gitToken": token, "authScheme": scheme
                });
                Self {
                    forge,
                    binding,
                    layout,
                    access,
                }
            })
            .await
            .unwrap()
        }

        fn envelope(&self, id: &str, mut command: serde_json::Value) -> serde_json::Value {
            command
                .as_object_mut()
                .unwrap()
                .extend(self.access.as_object().unwrap().clone());
            serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":socket_command_id(id),"command":command})
        }

        fn message(&self, id: &str, command: serde_json::Value) -> ControlPlaneMessage {
            serde_json::from_value(self.envelope(id, command)).unwrap()
        }

        async fn check_owner_refusals(
            &self,
            client: &WsClient,
            keys: &AccountKeyStore,
            tunnels: &Arc<std::sync::Mutex<TunnelMap>>,
            command: &serde_json::Value,
            error: &str,
        ) {
            let before = self.forge.events().len();
            let mut missing = self.envelope("missing-owner", command.clone());
            missing["command"]
                .as_object_mut()
                .unwrap()
                .remove("verifiedOwner");
            assert!(serde_json::from_value::<ControlPlaneMessage>(missing).is_err());
            let mut wrong = self.envelope("wrong-owner", command.clone());
            wrong["command"]["verifiedOwner"]["repositoryId"] = "2".into();
            let mut message: ControlPlaneMessage = serde_json::from_value(wrong).unwrap();
            message.command.open_secrets(keys).unwrap();
            let ack = client
                .handle_command_message("", Some(Box::new(message)), tunnels, Duration::ZERO)
                .await
                .unwrap()
                .ack;
            assert!(!ack.accepted);
            assert_eq!(ack.error_class, Some(crate::types::ErrorClass::Permanent));
            assert!(ack.error.as_deref().unwrap().contains(error), "{ack:?}");
            // Only the forge's identity lookup may run before the refusal.
            assert!(self.forge.events()[before..].iter().all(|event| matches!(
                event,
                crate::git_transport::test_forge::Event::Probe { .. }
            )));
        }

        fn assert_transport(&self, before: usize, status: u16) {
            use crate::git_transport::test_forge::{Event, Fault};
            let events = self.forge.events();
            let events = &events[before..];
            assert!(matches!(
                events.first(),
                Some(Event::Probe { status: 200, .. })
            ));
            assert!(
                events.iter().any(|e| match e {
                    Event::Fault {
                        fault: Fault::Status(code),
                        ..
                    } => *code == status,
                    Event::Served { status: 200, .. } => status == 200,
                    _ => false,
                }),
                "missing Git response for {status}"
            );
        }

        fn upstream(&self) -> crate::mcp_proxy::public_transport::PublicTransportOptions {
            crate::mcp_proxy::public_transport::PublicTransportOptions {
                allow_private_upstreams: true,
                ca_bundle: Some(self.forge.ca_path()),
            }
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn full_outbox_fork_spawn_reconnect_replays_result_without_duplicate_spawn() {
        // Transcript creation and fork lookup must resolve the same config root.
        let _config_guard = crate::engine::claude_config_guard_for_test();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let port = listener.local_addr().unwrap().port();
        let incarnation = Uuid::new_v4();
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let workdir = tempfile::tempdir().unwrap();
        let repos_dir = workdir.path().join("repos");
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(repos_dir.clone())));
        let repo = SocketRepo::new(&engine).await;
        let source_worktree = repo.layout.worktree_path("901").unwrap();
        crate::worktree::worktree_add_branch(
            &repo.layout.bare_path(),
            &source_worktree,
            "source-branch",
            "HEAD",
            false,
            false,
        )
        .unwrap();
        let run_git = crate::git_transport::test_forge::git;
        run_git(
            &source_worktree,
            &["commit", "--allow-empty", "-m", "Unpublished source work"],
        );
        let source_commit = run_git(&source_worktree, &["rev-parse", "HEAD"]);
        assert_ne!(
            source_commit,
            run_git(&repo.layout.bare_path(), &["rev-parse", "HEAD"])
        );
        let source_session = Uuid::new_v4().to_string();
        let attempt = Uuid::new_v4();
        let spawn_id = socket_command_id("fork-across-reconnect");
        let barrier_id = socket_command_id("after-retry");
        let mut git = repo.access.clone();
        git["worktree"] = serde_json::json!({
            "type":"Branch", "parentBranch":"source-branch", "branch":"destination",
            "localStartPoint":true
        });
        let spawn_command = serde_json::json!({
            "v": crate::wire::PROTOCOL_VERSION,
            "kind": "command",
            "commandId": spawn_id,
            "command": {
                "type": "SpawnAgent", "taskId": "1",
                "agentId": "902",
                "sessionId": Uuid::new_v4(),
                "executionGeneration": 2,
                "spawnIncarnationId": incarnation,
                "adapterType": "claude",
                "config": {
                    "model": "sonnet",
                    "extraArgs": [],
                    "env": {},
                    "sealedEnv": {},
                    "guardrailPolicy": {"commandPrefixes": []},
                    "inactivityIdleSecs": 3600,
                    "autoCompactTokens": 300000
                },
                "mcpConfig": { "servers": {} },
                "projectSlug": "unc",
                "files": [],
                "gitConfig": git,
                "forkFrom": {
                    "sessionId": source_session,
                    "agentId": "901",
                    "attemptId": attempt,
                    "captureId": attempt
                }
            }
        })
        .to_string();
        let transcript =
            crate::adapter::claude_jsonl::jsonl_path_for(&source_worktree, &source_session);
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        let snapshot = format!(
            "{}\n",
            serde_json::json!({
                "type": "user", "sessionId": source_session, "cwd": source_worktree,
                "message": {"role":"user", "content":"Continue the source checkout"}
            })
        );
        std::fs::write(&transcript, &snapshot).unwrap();

        let launch = Arc::new(crate::blocking::DelayGate::default());
        let release = crate::blocking::ReleaseGateOnDrop(launch.clone());
        engine.hold_launch_for_test(launch.clone());
        engine
            .install_verified_agent_for_test(AgentId::new("901"), &repo.binding, "claude")
            .await;
        let durable = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        // Drain two slots so a duplicate publication cannot hide behind quota.
        for adapter in ["quota-head", "quota-tail"] {
            durable
                .persist(Signal::AuthRequired {
                    adapter_type: adapter.into(),
                    url: None,
                    needs_code: false,
                    code: None,
                })
                .await
                .unwrap();
        }
        durable.force_count_quota_full().unwrap();

        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: repo.upstream(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: Some(repos_dir),
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );
        let cache = client.completed_commands.clone();
        let before_capture = durable.publication_barrier().await.unwrap();
        let server_store = durable.clone();
        let server_launch = launch.clone();
        let server_command = spawn_command.clone();
        let server_engine = engine.clone();
        async fn fence_reader(socket: &mut test_kbs::AdmittedSocket) {
            socket
                .send(tungstenite::Message::Ping(
                    b"spawn-reader-live".as_slice().into(),
                ))
                .await
                .unwrap();
            loop {
                match tokio::time::timeout(Duration::from_secs(2), socket.next())
                    .await
                    .expect("socket reader stalled")
                    .unwrap()
                    .unwrap()
                {
                    tungstenite::Message::Pong(payload)
                        if payload.as_ref() == b"spawn-reader-live" =>
                    {
                        break;
                    }
                    tungstenite::Message::Ping(payload) => {
                        socket
                            .send(tungstenite::Message::Pong(payload))
                            .await
                            .unwrap();
                    }
                    other => panic!("unexpected frame before Pong: {other:?}"),
                }
            }
        }

        let server = tokio::spawn(async move {
            let mut first = test_kbs::accept_from(&listener, &broker).await;
            let mut retained_ids = Vec::new();
            for expected in ["Handshake", "ActiveAgents", "AuthRequired", "AuthRequired"] {
                let tungstenite::Message::Text(text) = first.next().await.unwrap().unwrap() else {
                    panic!("expected first-session text frame");
                };
                let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                assert_eq!(frame["signal"]["type"], expected);
                if expected == "AuthRequired" {
                    retained_ids.push(frame["signalId"].clone());
                }
            }
            first
                .send(tungstenite::Message::Text(server_command.clone().into()))
                .await
                .unwrap();
            fence_reader(&mut first).await;
            // The Pong proves the reader took the command, not that the
            // worker has reserved the spawn. Replace the socket only once the
            // reservation is in the reconnect inventory.
            tokio::time::timeout(Duration::from_secs(10), async {
                while !server_engine.active_agents().await.iter().any(|record| {
                    record.id == AgentId::new("902")
                        && record.execution_generation == Some(2)
                        && record.spawn_incarnation_id == Some(incarnation)
                        && record.state == crate::types::AgentState::Starting
                }) {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("fork spawn never reserved agent 902");
            first.send(tungstenite::Message::Close(None)).await.unwrap();

            let (fingerprint, first_waiter) = {
                let cache = cache.lock().unwrap();
                let (original, waiters) = &cache.inflight[&spawn_id];
                assert_eq!(waiters.len(), 1);
                (*original, waiters[0].clone())
            };

            let mut second = test_kbs::accept_from(&listener, &broker).await;
            let mut replayed_ids = Vec::new();
            for expected in ["Handshake", "ActiveAgents", "AuthRequired", "AuthRequired"] {
                let tungstenite::Message::Text(text) = second.next().await.unwrap().unwrap() else {
                    panic!("expected replacement-session text frame");
                };
                let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                assert_eq!(frame["signal"]["type"], expected);
                if expected == "AuthRequired" {
                    replayed_ids.push(frame["signalId"].clone());
                }
                if expected == "ActiveAgents" {
                    assert!(frame["signal"]["agents"].as_array().unwrap().iter().any(
                        |agent| agent["agentId"] == "902"
                            && agent["state"] == "starting"
                            && agent["executionGeneration"] == 2
                            && agent["spawnIncarnationId"] == incarnation.to_string()
                    ));
                }
            }
            assert_eq!(replayed_ids, retained_ids);
            // Keep admission blocked until the retry joins the original command.
            // Engine-level idempotency alone would also yield an accepted ACK.
            second
                .send(tungstenite::Message::Text(server_command.into()))
                .await
                .unwrap();
            fence_reader(&mut second).await;
            {
                let cache = cache.lock().unwrap();
                let (original, waiters) = &cache.inflight[&spawn_id];
                assert_eq!(*original, fingerprint);
                assert_eq!(waiters.len(), 1);
                assert!(first_waiter.is_closed());
                assert!(!waiters[0].same_channel(&first_waiter));
                assert!(!waiters[0].is_closed());
            }
            for signal_id in retained_ids {
                second
                    .send(tungstenite::Message::Text(
                        serde_json::json!({
                            "v": wire::PROTOCOL_VERSION,
                            "kind": "signalAck",
                            "signalId": signal_id,
                        })
                        .to_string()
                        .into(),
                    ))
                    .await
                    .unwrap();
            }

            let mut capture_count = 0;
            let mut ack_count = 0;
            let mut capture_id = None;
            let mut barrier_sent = false;
            loop {
                let message = tokio::time::timeout(Duration::from_secs(3), second.next())
                    .await
                    .expect("replacement did not drain capture/retry")
                    .unwrap()
                    .unwrap();
                match message {
                    tungstenite::Message::Text(text) => {
                        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                        match frame["kind"].as_str() {
                            Some("commandAck") if frame["commandId"] == barrier_id => {
                                assert!(barrier_sent);
                                break;
                            }
                            Some("commandAck") => {
                                assert_eq!(frame["commandId"], spawn_id);
                                assert_eq!(frame["accepted"], true);
                                ack_count += 1;
                            }
                            Some("signal") if frame["signal"]["type"] == "SpawnProgress" => {
                                assert_eq!(frame["signal"]["agentId"], "902");
                                assert_eq!(frame["signal"]["executionGeneration"], 2);
                                assert_eq!(
                                    frame["signal"]["spawnIncarnationId"],
                                    incarnation.to_string()
                                );
                            }
                            Some("signal") => {
                                assert_eq!(frame["signal"]["type"], "ForkContextCaptured");
                                assert_eq!(frame["signal"]["agentId"], "902");
                                assert_eq!(frame["signal"]["attemptId"], attempt.to_string());
                                capture_count += 1;
                                capture_id = Some(frame["signalId"].clone());
                            }
                            other => panic!("unexpected replacement text kind: {other:?}"),
                        }
                    }
                    tungstenite::Message::Ping(payload) => {
                        second
                            .send(tungstenite::Message::Pong(payload))
                            .await
                            .unwrap();
                    }
                    other => panic!("unexpected replacement frame: {other:?}"),
                }
                if !barrier_sent && capture_count > 0 && ack_count > 0 {
                    tokio::time::timeout(
                        Duration::from_secs(10),
                        server_launch.wait_for_entries(1),
                    )
                    .await
                    .expect("fork did not reach launch");
                    // Fence the retry on the destination's ordered command lane.
                    second.send(tungstenite::Message::Text(serde_json::json!({
                        "v":wire::PROTOCOL_VERSION, "kind":"command", "commandId":barrier_id,
                        "command":{"type":"WorktreeStatus", "agentId":"902"}
                    }).to_string().into())).await.unwrap();
                    barrier_sent = true;
                }
            }
            assert_eq!(capture_count, 1);
            assert_eq!(ack_count, 1);
            // Durable publication runs independently of the command ACK lane.
            assert_eq!(
                server_store.publication_barrier().await.unwrap(),
                before_capture + 1
            );
            let pending = server_store.pending().await.unwrap().unwrap();
            assert_eq!(capture_id.unwrap(), pending.signal_id.to_string());
            second.send(tungstenite::Message::Text(serde_json::json!({
                "v": wire::PROTOCOL_VERSION, "kind": "signalAck", "signalId": pending.signal_id,
            }).to_string().into())).await.unwrap();
            second
                .send(tungstenite::Message::Close(None))
                .await
                .unwrap();
        });

        let mut sig_rx = engine.subscribe_signals();
        let mut persisted_rx = durable.subscribe();
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));
        tokio::time::timeout(
            Duration::from_secs(5),
            client.connect_and_run_session(
                &mut sig_rx,
                &mut persisted_rx,
                &durable,
                &work_tx,
                &mut None,
            ),
        )
        .await
        .expect("first session deadlocked")
        .unwrap();
        // Cancel before releasing the pre-CLI gate, including on panic.
        let destination = AgentId::new("902");
        let (cancel, mut completion) = engine
            .guard_spawn_for_test(&destination, 2, incarnation)
            .await;
        tokio::time::timeout(
            Duration::from_secs(15),
            client.connect_and_run_session(
                &mut sig_rx,
                &mut persisted_rx,
                &durable,
                &work_tx,
                &mut None,
            ),
        )
        .await
        .expect("replacement session deadlocked")
        .unwrap();
        server.await.unwrap();
        assert_eq!(launch.entered(), 1);
        let agents = engine.active_agents().await;
        let mut matches = agents.iter().filter(|record| record.id == destination);
        let reserved = matches.next().unwrap();
        assert_eq!(reserved.execution_generation, Some(2));
        assert_eq!(reserved.spawn_incarnation_id, Some(incarnation));
        assert_eq!(reserved.state, crate::types::AgentState::Starting);
        assert!(matches.next().is_none());
        // The pre-launch gate keeps the immutable capture live until cancellation.
        let record = workdir
            .path()
            .join("repos/fork-captures/entries")
            .join(format!("{attempt}.json"));
        let capture: serde_json::Value =
            serde_json::from_slice(&std::fs::read(record).unwrap()).unwrap();
        assert_eq!(capture["capture_id"], attempt.to_string());
        assert_eq!(capture["destination"], "902");
        assert_eq!(capture["source_agent"], "901");
        assert_eq!(capture["source_session"], source_session);
        assert_eq!(capture["snapshot"], snapshot);
        assert_eq!(capture["commit"], source_commit);
        let pin = format!("refs/unc/fork-captures/{attempt}");
        let bare = git2::Repository::open_bare(repo.layout.bare_path()).unwrap();
        assert_eq!(bare.refname_to_id(&pin).unwrap().to_string(), source_commit);
        drop(cancel);
        drop(release);
        tokio::time::timeout(Duration::from_secs(10), completion.wait_for(|done| *done))
            .await
            .expect("fork cancellation did not finish")
            .unwrap();
        assert_eq!(launch.entered(), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn full_outbox_command_does_not_block_signal_ack_ping_or_close() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let broker = test_kbs::FakeKbs::default();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut ws = test_kbs::accept_from(&listener, &broker).await;

            let mut retained_id = None;
            for expected in ["Handshake", "ActiveAgents", "AgentExited"] {
                let tungstenite::Message::Text(text) = ws.next().await.unwrap().unwrap() else {
                    panic!("expected text signal");
                };
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                assert_eq!(value["signal"]["type"], expected);
                if expected == "AgentExited" {
                    retained_id = Some(value["signalId"].as_str().unwrap().to_string());
                }
            }

            ws.send(tungstenite::Message::Text(
                serde_json::json!({
                    "v": crate::wire::PROTOCOL_VERSION,
                    "kind": "command",
                    "commandId": "auth-at-capacity",
                    "command": {
                        "type": "AuthenticateCLI",
                        "adapterType": "unsupported"
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            ws.send(tungstenite::Message::Ping("still-live".as_bytes().into()))
                .await
                .unwrap();
            ws.send(tungstenite::Message::Text(
                serde_json::json!({
                    "v": crate::wire::PROTOCOL_VERSION,
                    "kind": "signalAck",
                    "signalId": retained_id.unwrap(),
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();

            let mut auth_failed = 0;
            let mut dev_server_stopped = 0;
            let mut command_acks = 0;
            let mut saw_pong = false;
            while auth_failed == 0 || dev_server_stopped == 0 || command_acks == 0 || !saw_pong {
                let message = tokio::time::timeout(Duration::from_secs(2), ws.next())
                    .await
                    .expect("socket reader stalled behind outbox capacity")
                    .unwrap()
                    .unwrap();
                match message {
                    tungstenite::Message::Text(text) => {
                        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                        match value["kind"].as_str() {
                            Some("commandAck") => {
                                assert_eq!(value["commandId"], "auth-at-capacity");
                                command_acks += 1;
                            }
                            Some("signal")
                                if matches!(
                                    value["signal"]["type"].as_str(),
                                    Some("AuthFailed" | "DevServerStopped")
                                ) =>
                            {
                                match value["signal"]["type"].as_str() {
                                    Some("AuthFailed") => auth_failed += 1,
                                    Some("DevServerStopped") => dev_server_stopped += 1,
                                    _ => unreachable!(),
                                }
                                ws.send(tungstenite::Message::Text(
                                    serde_json::json!({
                                        "v": crate::wire::PROTOCOL_VERSION,
                                        "kind": "signalAck",
                                        "signalId": value["signalId"],
                                    })
                                    .to_string()
                                    .into(),
                                ))
                                .await
                                .unwrap();
                            }
                            _ => panic!("unexpected text frame: {value}"),
                        }
                    }
                    tungstenite::Message::Pong(payload) => {
                        saw_pong = payload.as_ref() == b"still-live";
                    }
                    tungstenite::Message::Ping(payload) => {
                        ws.send(tungstenite::Message::Pong(payload)).await.unwrap();
                    }
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
            assert_eq!(auth_failed, 1);
            assert_eq!(dev_server_stopped, 1);
            assert_eq!(command_acks, 1);
            ws.send(tungstenite::Message::Close(None)).await.unwrap();
        });

        let workdir = tempfile::tempdir().unwrap();
        let engine = Arc::new(RuntimeEngine::new());
        let durable = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(durable.clone())
            .await
            .unwrap();
        durable.persist(exited("retained")).await.unwrap();
        engine
            .install_dev_server_for_test(
                AgentId::new("retained"),
                Some(1),
                Some(Uuid::from_u128(0xabc)),
            )
            .await;
        durable.force_count_quota_full().unwrap();
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse(&format!("ws://127.0.0.1:{port}/ws/runtime")).unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: None,
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );
        let mut sig_rx = engine.subscribe_signals();
        let mut persisted_rx = durable.subscribe();
        let (work_tx, work_rx) = mpsc::channel(SESSION_WORK_CAPACITY);
        let worker_client = client.clone();
        let _worker = SessionWorkerTask(tokio::spawn(async move {
            worker_client.run_session_worker(work_rx).await;
        }));
        tokio::time::timeout(
            Duration::from_secs(5),
            client.connect_and_run_session(
                &mut sig_rx,
                &mut persisted_rx,
                &durable,
                &work_tx,
                &mut None,
            ),
        )
        .await
        .expect("session deadlocked")
        .unwrap();
        server.await.unwrap();
        durable.stream_barrier().await.unwrap();
        assert_eq!(durable.pending_count().unwrap(), 16_383);
    }

    #[test]
    fn pty_output_is_not_durable_others_are() {
        assert!(!is_durable(&stamp(pty("a")).signal));
        assert!(is_durable(&stamp(exited("a")).signal));
    }

    #[tokio::test]
    async fn durable_outbox_replays_8193_once_in_order_across_restart_with_bounded_memory() {
        const COUNT: usize = 8_193;
        let dir = tempfile::tempdir().unwrap();
        let engine = RuntimeEngine::new();
        let store = Arc::new(
            DurableSignalStore::open(dir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let (epoch, high_water) = store.stream_barrier().await.unwrap();
        assert_eq!(high_water, 0);
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        // Keep one observer registered but deliberately never drain it. More
        // than sixteen complete 512-slot rings are overwritten below; durable
        // correctness must not depend on this receiver keeping up.
        let _lagged_observer = engine.subscribe_signals();
        for index in 0..COUNT {
            engine
                .emit_signal_for_test(exited(&format!("a{index}")))
                .await
                .unwrap();
        }
        assert_eq!(store.pending_count().unwrap(), COUNT);
        assert!(std::mem::size_of::<DurableSignalOutbox>() < 256);
        let first_connection_delivery = store.pending().await.unwrap().expect("first delivery");
        drop(engine);
        drop(store);

        // Simulate a complete runtime process restart. The persisted epoch,
        // signalId values, and FIFO cursor all survive; only one JSON envelope
        // is materialized at a time while ACKs drain the disk spill.
        let mut replay =
            DurableSignalOutbox::open(dir.path(), "01TEST00000000000000000000").unwrap();
        assert_eq!(replay.stream_epoch(), epoch);
        assert_eq!(replay.high_water(), COUNT as u64);
        let first_reconnect_delivery = replay.pending().unwrap().expect("reconnect delivery");
        assert_eq!(
            first_reconnect_delivery.signal_id,
            first_connection_delivery.signal_id
        );
        assert_eq!(
            first_reconnect_delivery.json,
            first_connection_delivery.json
        );
        let mut seen_ids = std::collections::HashSet::with_capacity(COUNT);
        for index in 0..COUNT {
            let pending = replay.pending().unwrap().expect("missing replay entry");
            assert!(seen_ids.insert(pending.signal_id), "duplicate signalId");
            let envelope: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
            assert_eq!(envelope["signalId"], pending.signal_id.to_string());
            assert_eq!(envelope["signal"]["agentId"], format!("a{index}"));
            assert_eq!(envelope["signal"]["streamEpoch"], epoch.to_string());
            assert_eq!(envelope["signal"]["stateSequence"], index + 1);
            assert!(replay.acknowledge(&pending, pending.signal_id).unwrap());
        }
        assert!(replay.pending().unwrap().is_none());
        assert_eq!(replay.pending_count(), 0);
        drop(replay);
        let fresh_process =
            DurableSignalOutbox::open(dir.path(), "01TEST00000000000000000000").unwrap();
        assert_ne!(fresh_process.stream_epoch(), epoch);
        assert_eq!(fresh_process.high_water(), 0);
    }

    #[tokio::test]
    async fn fetch_repo_handler_ack_classifies_only_typed_fetch_rejections() {
        use crate::git_transport::test_forge::{Event, Fault};
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let workdir = tempfile::tempdir().unwrap();
        let root = workdir.path().join("repos");
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(root.clone())));
        let repo = SocketRepo::new(&engine).await;
        let forge = &repo.forge;
        let bare_path = repo.layout.bare_path();
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: repo.upstream(),
                workdir: workdir.path().into(),
                repos_dir: Some(root),
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine,
            shutdown_rx,
        );
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let mut keys = AccountKeyStore::default();
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        let command = serde_json::json!({"type":"FetchRepo","agentId":"1"});
        repo.check_owner_refusals(
            &client,
            &keys,
            &tunnels,
            &command,
            "repository identity or path differs",
        )
        .await;
        for (status, class) in [
            (401, Some(crate::types::ErrorClass::AuthRejected)),
            (404, Some(crate::types::ErrorClass::Permanent)),
            (503, Some(crate::types::ErrorClass::Transient)),
            (200, None),
        ] {
            if status != 200 {
                forge.set_faults([Fault::Status(status); 3]);
            } else {
                forge.set_faults([]);
            }
            let before = forge.events().len();
            let mut message = repo.message(&format!("fetch-{status}"), command.clone());
            message.command.open_secrets(&keys).unwrap();
            let ack = client
                .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
                .await
                .unwrap()
                .ack;
            repo.assert_transport(before, status);
            assert_eq!(ack.error_class, class, "{ack:?}");
            assert_eq!(ack.accepted, status == 200);
            let mut cache = CommandResultCache::new();
            let command_id = ack.command_id.clone();
            cache.insert(command_id.clone(), [7; 32], ack);
            let replay = serde_json::to_value(cache.get(&command_id, &[7; 32]).unwrap()).unwrap();
            assert_eq!(
                replay.get("errorClass"),
                class.map(|c| serde_json::to_value(c).unwrap()).as_ref()
            );
        }
        // A terminal deadline ACK is emitted only after the blocking transport
        // unwinds. A second real fetch proves its repository guard is released.
        forge.set_faults([Fault::Hold]);
        let _release = crate::blocking::ReleaseGateOnDrop(forge.hold_gate.clone());
        for (id, budget_ms, accepted) in [
            // Allow the verified identity probe to finish before the Git request stalls.
            ("bounded-stall", 2_000, false),
            ("bounded-after", 15_000, true),
        ] {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64;
            let before = forge.events().len();
            let mut bounded = command.clone();
            bounded["branch"] = "main".into();
            bounded["deadlineMs"] = (now_ms + budget_ms).into();
            let mut message = repo.message(id, bounded);
            message.command.open_secrets(&keys).unwrap();
            let start = std::time::Instant::now();
            let ack = client
                .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
                .await
                .unwrap()
                .ack;
            assert_eq!(ack.accepted, accepted, "{ack:?}");
            assert!(start.elapsed() < Duration::from_secs(10));
            if accepted {
                repo.assert_transport(before, 200);
            } else {
                assert_eq!(ack.error_class, Some(crate::types::ErrorClass::Transient));
                assert!(ack.error.as_deref().unwrap().contains("deadline elapsed"));
                assert!(matches!(
                    &forge.events()[before..],
                    [
                        Event::Probe { status: 200, .. },
                        ..,
                        Event::Fault {
                            fault: Fault::Hold,
                            ..
                        }
                    ]
                ));
                assert_eq!(forge.hold_gate.entered(), 1);
                forge.hold_gate.release();
                forge.set_faults([]);
            }
        }
        // A failed origin HEAD refresh is distinct from a failed network fetch.
        let origin_head = "refs/remotes/origin/HEAD";
        let bare = git2::Repository::open_bare(&bare_path).unwrap();
        bare.find_reference(origin_head).unwrap().delete().unwrap();
        std::fs::write(bare_path.join(format!("{origin_head}.lock")), "").unwrap();
        let mut message = repo.message("fetch-warning", command);
        message.command.open_secrets(&keys).unwrap();
        let ack = client
            .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
            .await
            .unwrap()
            .ack;
        assert!(ack.accepted, "{ack:?}");
        assert_eq!(
            ack.result.unwrap()["warnings"],
            serde_json::json!([{"substep":"origin_head","cause":"git_command_failed"}])
        );

        let message: ControlPlaneMessage = serde_json::from_value(serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":socket_command_id("other"),"command":{"type":"ListBranchCommits","agentId":"1","repoUrl":"https://github.com/missing/repo","verifiedOwner":{"provider":"github","forgeOrigin":"https://github.com","repositoryId":"1"},"branch":"main","baseBranch":"main"}})).unwrap();
        let ack = client
            .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
            .await
            .unwrap()
            .ack;
        assert!(!ack.accepted);
        assert!(ack.error_class.is_none());
    }

    #[tokio::test]
    async fn worktree_handlers_ack_classifies_typed_rejections() {
        use crate::git_transport::test_forge::Fault;
        use crate::types::{RuntimeFailureCause, RuntimeFailureScope, RuntimeOperation};
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let workdir = tempfile::tempdir().unwrap();
        let root = workdir.path().join("repos");
        let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(root.clone())));
        let repo = SocketRepo::new(&engine).await;
        let forge = &repo.forge;
        let bare_path = repo.layout.bare_path();
        let worktree = repo.layout.worktree_path("1").unwrap();
        crate::worktree::worktree_add_detached(&bare_path, &worktree, "main").unwrap();
        engine
            .install_verified_agent_for_test(AgentId::new("1"), &repo.binding, "test")
            .await;
        let store = Arc::new(
            DurableSignalStore::open(workdir.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let owner = engine.active_agents().await.pop().unwrap();
        let mut signals = engine.signal_sender().subscribe();
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: repo.upstream(),
                workdir: workdir.path().into(),
                repos_dir: Some(root),
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine,
            shutdown_rx,
        );
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        let mut keys = AccountKeyStore::default();
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        let command =
            serde_json::json!({"type":"RefreshWorktree","agentId":"1","defaultBranch":"main"});
        repo.check_owner_refusals(&client, &keys, &tunnels, &command, "Git store does not own")
            .await;
        for (status, class) in [
            (401, Some(crate::types::ErrorClass::AuthRejected)),
            (403, Some(crate::types::ErrorClass::AuthRejected)),
            (404, Some(crate::types::ErrorClass::Permanent)),
            (503, Some(crate::types::ErrorClass::Transient)),
            (200, None),
        ] {
            if status != 200 {
                forge.set_faults([Fault::Status(status); 3]);
            } else {
                forge.set_faults([]);
            }
            let before = forge.events().len();
            let mut message = repo.message(&format!("refresh-{status}"), command.clone());
            message.command.open_secrets(&keys).unwrap();
            let ack = client
                .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
                .await
                .unwrap()
                .ack;
            repo.assert_transport(before, status);
            assert_eq!(ack.error_class, class, "{ack:?}");
            assert_eq!(ack.accepted, status == 200);
            let mut cache = CommandResultCache::new();
            let command_id = ack.command_id.clone();
            cache.insert(command_id.clone(), [7; 32], ack);
            let replay = serde_json::to_value(cache.get(&command_id, &[7; 32]).unwrap()).unwrap();
            assert_eq!(
                replay.get("errorClass"),
                class.map(|c| serde_json::to_value(c).unwrap()).as_ref()
            );
        }
        // Missing agent ownership fails before issuing any fetch.
        let before = forge.events().len();
        let mut unknown = command;
        unknown["agentId"] = "2".into();
        let mut message = repo.message("refresh-unknown", unknown);
        message.command.open_secrets(&keys).unwrap();
        let ack = client
            .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
            .await
            .unwrap()
            .ack;
        assert!(!ack.accepted);
        assert_eq!(ack.error_class, Some(crate::types::ErrorClass::Permanent));
        assert!(ack.error.as_deref().unwrap().contains("unknown agent"));
        assert_eq!(forge.events().len(), before);
        let mut cache = CommandResultCache::new();
        cache.insert(ack.command_id.clone(), [8; 32], ack);
        let replay = serde_json::to_value(
            cache
                .get(&socket_command_id("refresh-unknown"), &[8; 32])
                .unwrap(),
        )
        .unwrap();
        assert_eq!(replay["errorClass"], "permanent");

        // A broken local Git probe has a dedicated class, including on replay.
        let index =
            crate::git_transport::test_forge::git(&worktree, &["rev-parse", "--git-path", "index"]);
        std::fs::write(worktree.join(index), b"invalid index").unwrap();
        for (agent_id, class) in [("1", Some("worktree_git_failed")), ("2", None)] {
            let command_id = socket_command_id(&format!("status-{agent_id}"));
            let message: ControlPlaneMessage = serde_json::from_value(serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":command_id,"command":{"type":"WorktreeStatus","agentId":agent_id}})).unwrap();
            let ack = client
                .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
                .await
                .unwrap()
                .ack;
            assert!(!ack.accepted, "{ack:?}");
            assert_eq!(
                serde_json::to_value(&ack).unwrap()["errorClass"].as_str(),
                class
            );
            cache.insert(command_id.clone(), [9; 32], ack);
            let replay = serde_json::to_value(cache.get(&command_id, &[9; 32]).unwrap()).unwrap();
            assert_eq!(replay["errorClass"].as_str(), class);
        }
        let Signal::RuntimeOperationFailed(failure) =
            tokio::time::timeout(Duration::from_secs(5), signals.recv())
                .await
                .unwrap()
                .unwrap()
        else {
            panic!("expected a durable WorktreeStatus failure");
        };
        assert_eq!(failure.operation, RuntimeOperation::WorktreeStatus);
        assert_eq!(failure.cause, RuntimeFailureCause::GitCommandFailed);
        let RuntimeFailureScope::Execution {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            ..
        } = failure.scope
        else {
            panic!("expected execution scope");
        };
        assert_eq!(agent_id, owner.id);
        assert_eq!(Some(execution_generation), owner.execution_generation);
        assert_eq!(Some(spawn_incarnation_id), owner.spawn_incarnation_id);
        let pending = store.pending().await.unwrap().unwrap();
        let persisted: wire::SignalEnvelope = serde_json::from_str(&pending.json).unwrap();
        let wire::WireSignal::RuntimeOperationFailed(persisted) = persisted.signal else {
            panic!("expected a replayable WorktreeStatus failure");
        };
        assert_eq!(persisted.failure_id, failure.failure_id);
        assert_eq!(store.pending_count().unwrap(), 1);
    }

    #[tokio::test]
    async fn oauth_command_uses_the_configured_public_transport() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server_url = format!("{origin}/api");
        let token_calls = Arc::new(AtomicUsize::new(0));
        let resource = server_url.clone();
        let issuer = origin.clone();
        let metadata_origin = origin.clone();
        let token_counter = token_calls.clone();
        let app = axum::Router::new()
            .route("/.well-known/oauth-protected-resource/api", axum::routing::get(move || {
                let resource = resource.clone(); let issuer = issuer.clone();
                async move { axum::Json(serde_json::json!({"resource":resource,"authorization_servers":[issuer]})) }
            }))
            .route("/.well-known/oauth-authorization-server", axum::routing::get(move || {
                let origin = metadata_origin.clone();
                async move { axum::Json(serde_json::json!({"issuer":origin,"authorization_endpoint":format!("{origin}/authorize"),"token_endpoint":format!("{origin}/token"),"response_types_supported":["code"]})) }
            }))
            .route("/token", axum::routing::post(move |headers: axum::http::HeaderMap, body: String| {
                let counter = token_counter.clone();
                async move {
                    assert_eq!(headers["content-type"], "application/x-www-form-urlencoded");
                    let form: std::collections::HashMap<String,String> = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
                    assert_eq!(form["client_id"], "client&=id");
                    assert_eq!(form["refresh_token"], "old+refresh&=secret");
                    assert_eq!(form["grant_type"], "refresh_token");
                    counter.fetch_add(1, Ordering::SeqCst);
                    axum::Json(serde_json::json!({"access_token":"wire-oauth-refreshed-access-55ea17","token_type":"Bearer"}))
                }
            }));
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let workdir = tempfile::tempdir().unwrap();
        let mut keys = AccountKeyStore::default();
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        for allow_private_upstreams in [false, true] {
            let (_shutdown_tx, shutdown_rx) = watch::channel(false);
            let client = WsClient::new(
                WsClientConfig {
                    url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                    runtime_id: "01TEST00000000000000000000".into(),
                    api_key: "test-api-key".into(),
                    attestation_mode: Default::default(),
                    kbs_url: None,
                    version: "test".into(),
                    adapter_catalog: Arc::new(AdapterCatalog::empty()),
                    supports_opencode_auth: false,
                    mcp_url: None,
                    allow_stdio_mcp: false,
                    stdio_mcp_launchers: Default::default(),
                    upstream_transport:
                        crate::mcp_proxy::public_transport::PublicTransportOptions {
                            allow_private_upstreams,
                            ca_bundle: None,
                        },
                    workdir: workdir.path().to_path_buf(),
                    repos_dir: None,
                    codex_home: workdir.path().join("codex-home"),
                    ping_interval: Duration::from_secs(60),
                    connect_timeout: DEFAULT_CONNECT_TIMEOUT,
                },
                Arc::new(RuntimeEngine::new()),
                shutdown_rx,
            );
            let refresh_token = test_kbs::sealed_for(
                "old+refresh&=secret",
                crate::kbs::envelope::SecretBinding::new("mcp-oauth-refresh", &server_url, ""),
            );
            let mut message: ControlPlaneMessage = serde_json::from_value(serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":"oauth-refresh","command":{"type":"McpOAuthRefresh","integrationId":"integration","serverUrl":server_url,"clientId":"client&=id","refreshToken":refresh_token}})).unwrap();
            message.command.open_secrets(&keys).unwrap();
            let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
            let ack = client
                .handle_command_message("", Some(Box::new(message)), &tunnels, Duration::ZERO)
                .await
                .unwrap()
                .ack;
            assert!(ack.accepted);
            let result = ack.result.unwrap();
            if allow_private_upstreams {
                assert_eq!(result["ok"], true);
                assert!(result["value"]["refreshToken"].is_null());
                let envelope =
                    serde_json::from_value(result["value"]["accessToken"].clone()).unwrap();
                assert_eq!(
                    keys.open(&envelope).unwrap().as_str(),
                    "wire-oauth-refreshed-access-55ea17"
                );
                assert_eq!(token_calls.load(Ordering::SeqCst), 1);
            } else {
                assert_eq!(result["ok"], false);
                assert_eq!(result["error"]["class"], "discovery");
                assert_eq!(token_calls.load(Ordering::SeqCst), 0);
            }
        }
        server.abort();
    }

    #[tokio::test]
    async fn sealed_admission_reserves_before_open_and_survives_key_clear() {
        let workdir = tempfile::tempdir().unwrap();
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: None,
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            Arc::new(RuntimeEngine::new()),
            shutdown_rx,
        );

        let mut keys = AccountKeyStore::default();
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        let text=serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":"sealed-admission","command":{"type":"ProvideAuthInput","adapterType":"codex","input":test_kbs::sealed("admission-secret")}}).to_string();
        let (work_tx, mut work_rx) = mpsc::channel(4);
        let (first_tx, mut first_rx) = mpsc::channel(4);
        let (second_tx, mut second_rx) = mpsc::channel(4);
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        // Binding failures release the reservation without opening or queueing.
        for component in ["purpose", "target", "label", "v1"] {
            let mut bad: serde_json::Value = serde_json::from_str(&text).unwrap();
            let envelope = &mut bad["command"]["input"];
            if component == "v1" {
                envelope["v"] = serde_json::json!(1);
                envelope.as_object_mut().unwrap().remove("bind");
            } else {
                envelope["bind"][component] = serde_json::json!("wrong");
            }
            client
                .admit_command(
                    "account",
                    &bad.to_string(),
                    &keys,
                    &first_tx,
                    &tunnels,
                    &work_tx,
                )
                .unwrap();
            assert_eq!(
                first_rx.recv().await.unwrap().error.as_deref(),
                Some("secret_binding_mismatch")
            );
            assert!(work_rx.try_recv().is_err());
            let cache = client.completed_commands.lock().unwrap();
            assert!(cache.inflight.is_empty());
            assert!(cache.entries.is_empty());
        }
        // A later field hitting the cap rejects the whole command and releases
        // its replay reservation. The already-opened first value stays masked.
        let capped = crate::redaction::Redactor::with_capacity(1, 1024);
        keys.redactor = Some(capped.clone());
        let multi = serde_json::json!({
            "v": wire::PROTOCOL_VERSION, "kind": "command", "commandId": "capped-admission",
            "command": { "type": "OpencodeAuth", "env": {}, "op": {
                "op": "SetApiKey", "provider": "forge",
                "key": test_kbs::sealed_for("first-cap-secret", crate::kbs::envelope::SecretBinding::new("opencode-auth", "forge", "key")),
                "metadata": { "extra": test_kbs::sealed_for("second-cap-secret", crate::kbs::envelope::SecretBinding::new("opencode-auth", "forge", "metadata.extra")) }
            }}
        }).to_string();
        for _ in 0..2 {
            client
                .admit_command("account", &multi, &keys, &first_tx, &tunnels, &work_tx)
                .unwrap();
            let ack = first_rx.recv().await.unwrap();
            assert!(!ack.accepted);
            assert_eq!(
                ack.error_code.as_deref(),
                Some(crate::redaction::CAPACITY_ERROR_CODE)
            );
            assert_eq!(
                ack.error.as_deref(),
                Some(crate::redaction::CAPACITY_ERROR_MESSAGE)
            );
            let json = serde_json::to_value(ack).unwrap();
            assert_eq!(json["errorCode"], "redaction_capacity_exceeded");
            assert!(work_rx.try_recv().is_err());
            let cache = client.completed_commands.lock().unwrap();
            assert!(cache.inflight.is_empty());
            assert!(cache.entries.is_empty());
        }
        assert_eq!(capped.size().needles, 1);
        assert_eq!(
            capped.redact_bytes(b"first-cap-secret"),
            crate::redaction::REDACTED
        );
        assert_eq!(
            capped.redact_bytes(b"second-cap-secret"),
            b"second-cap-secret"
        );
        keys.redactor = Some(crate::redaction::Redactor::default());
        // A missing key fails before queueing and leaves the ID available for retry.
        client
            .admit_command(
                "account",
                &text,
                &AccountKeyStore::default(),
                &first_tx,
                &tunnels,
                &work_tx,
            )
            .unwrap();
        assert_eq!(
            first_rx.recv().await.unwrap().error.as_deref(),
            Some("secret_unavailable")
        );
        assert!(work_rx.try_recv().is_err());
        client
            .admit_command("account", &text, &keys, &first_tx, &tunnels, &work_tx)
            .unwrap();
        // The second socket has no keys. Its identical retry attaches to the admitted work.
        client
            .admit_command(
                "account",
                &text,
                &AccountKeyStore::default(),
                &second_tx,
                &tunnels,
                &work_tx,
            )
            .unwrap();
        let mut changed: serde_json::Value = serde_json::from_str(&text).unwrap();
        changed["command"]["adapterType"] = serde_json::json!("claude");
        client
            .admit_command(
                "account",
                &changed.to_string(),
                &keys,
                &second_tx,
                &tunnels,
                &work_tx,
            )
            .unwrap();
        assert!(!second_rx.recv().await.unwrap().accepted);
        // Disconnect clears session keys while the worker is still blocked.
        keys.clear();
        assert!(keys.is_empty());
        let work = work_rx.recv().await.unwrap();
        assert!(
            work_rx.try_recv().is_err(),
            "identical in-flight duplicate queued twice"
        );
        let SessionWork::Command {
            opened: Some(message),
            ..
        } = work
        else {
            panic!("missing opened command")
        };
        let Command::ProvideAuthInput { input, .. } =
            wire::wire_command_to_command(message.command).unwrap()
        else {
            panic!("wrong command")
        };
        assert_eq!(input, "admission-secret");
        let (id, fingerprint) = command_replay_identity(&text).unwrap();
        let ack = CommandAckMessage::accepted(id.clone());
        {
            let mut cache = client.completed_commands.lock().unwrap();
            assert_eq!(cache.inflight.remove(&id).unwrap().1.len(), 2);
            cache.insert(id, fingerprint, ack);
        }
        client
            .admit_command("account", &text, &keys, &second_tx, &tunnels, &work_tx)
            .unwrap();
        assert!(second_rx.recv().await.unwrap().accepted);
        assert!(
            work_rx.try_recv().is_err(),
            "cached replay attempted to open or queue"
        );
        // Re-sealing retries return identical prepared ciphertext after key removal.
        use crate::kbs::client::KeyStatus;
        let mut keys = AccountKeyStore::default();
        keys.insert_released(
            "account".into(),
            test_kbs::KID.into(),
            KeyStatus::Retiring,
            test_kbs::account_private(),
        )
        .unwrap();
        keys.insert_released(
            "account".into(),
            "new".into(),
            KeyStatus::Active,
            zeroize::Zeroizing::new([43; 32]),
        )
        .unwrap();
        keys.redactor = Some(crate::redaction::Redactor::default());
        let text=serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":"rewrap-replay","command":{"type":"RewrapAccountSecrets","accountId":"account","targetKid":"new","secrets":[{"id":"row","envelope":test_kbs::sealed("rewrap secret")}]}}).to_string();
        client
            .admit_command("foreign", &text, &keys, &first_tx, &tunnels, &work_tx)
            .unwrap();
        assert_eq!(
            first_rx.recv().await.unwrap().error.as_deref(),
            Some("target_unavailable")
        );
        assert!(work_rx.try_recv().is_err());
        client
            .admit_command("account", &text, &keys, &first_tx, &tunnels, &work_tx)
            .unwrap();
        let SessionWork::Command {
            opened: Some(message),
            ..
        } = work_rx.recv().await.unwrap()
        else {
            panic!("missing prepared command")
        };
        let Command::RewrapAccountSecrets { result } =
            wire::wire_command_to_command(message.command).unwrap()
        else {
            panic!("wrong prepared command")
        };
        let (id, fingerprint) = command_replay_identity(&text).unwrap();
        let ack = CommandAckMessage::accepted_with_result(id.clone(), result.clone());
        {
            let mut cache = client.completed_commands.lock().unwrap();
            cache.inflight.remove(&id);
            cache.insert(id, fingerprint, ack);
        }
        keys.clear();
        client
            .admit_command("account", &text, &keys, &second_tx, &tunnels, &work_tx)
            .unwrap();
        assert_eq!(second_rx.recv().await.unwrap().result, Some(result));
        assert!(work_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn push_renewal_cached_ack_replays_after_the_waiter_is_consumed() {
        let workdir = tempfile::tempdir().unwrap();
        let (_shutdown_tx, shutdown_rx) = watch::channel(false);
        let engine = Arc::new(RuntimeEngine::new());
        let client = WsClient::new(
            WsClientConfig {
                url: url::Url::parse("ws://127.0.0.1:1/ws/runtime").unwrap(),
                runtime_id: "01TEST00000000000000000000".into(),
                api_key: "test-api-key".into(),
                attestation_mode: Default::default(),
                kbs_url: None,
                version: "test".into(),
                adapter_catalog: Arc::new(AdapterCatalog::empty()),
                supports_opencode_auth: false,
                mcp_url: None,
                allow_stdio_mcp: false,
                stdio_mcp_launchers: Default::default(),
                upstream_transport: Default::default(),
                workdir: workdir.path().to_path_buf(),
                repos_dir: None,
                codex_home: workdir.path().join("codex-home"),
                ping_interval: Duration::from_secs(60),
                connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            },
            engine.clone(),
            shutdown_rx,
        );
        let mut signals = engine.subscribe_signals();
        let waiting_engine = engine.clone();
        let verified_owner = crate::types::VerifiedRepoOwner {
            provider: crate::types::GitProviderKind::Github,
            forge_origin: "https://github.com".into(),
            repository_id: "42".into(),
        };
        let waiting_owner = verified_owner.clone();
        let waiting = tokio::spawn(async move {
            waiting_engine
                .await_push_credential_for_test(
                    "push",
                    "https://github.com/org/repo.git",
                    &waiting_owner,
                )
                .await
        });
        let Signal::GitPushCredentialRenewalRequested { renewal_id, .. } =
            signals.recv().await.unwrap()
        else {
            panic!("renewal signal")
        };
        let text = serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"command","commandId":"renew-push","command":{
            "type":"RenewGitPushCredential", "pushId":"push", "renewalId":renewal_id,
            "repoUrl":"https://github.com/org/repo.git", "verifiedOwner":verified_owner, "authScheme":"github_token", "credentialExpiresAt":null,
            "gitToken":test_kbs::sealed_for("renewed-token", crate::kbs::envelope::SecretBinding::new("git-token", "https://github.com", "")),
        }}).to_string();
        let mut keys = AccountKeyStore::default();
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        let (work_tx, mut work_rx) = mpsc::channel(4);
        let (ack_tx, mut ack_rx) = mpsc::channel(4);
        let tunnels = Arc::new(std::sync::Mutex::new(TunnelMap::new()));
        client
            .admit_command("account", &text, &keys, &ack_tx, &tunnels, &work_tx)
            .unwrap();
        client
            .clone()
            .run_session_work(work_rx.recv().await.unwrap())
            .await;
        let initial = ack_rx.recv().await.unwrap();
        assert!(initial.accepted, "{:?}", initial.error);
        waiting.await.unwrap().unwrap();
        keys.clear();
        client
            .admit_command("account", &text, &keys, &ack_tx, &tunnels, &work_tx)
            .unwrap();
        let replayed = ack_rx.recv().await.unwrap();
        assert!(replayed.accepted);
        assert_eq!(
            serde_json::to_value(initial).unwrap(),
            serde_json::to_value(replayed).unwrap()
        );
        assert!(work_rx.try_recv().is_err());
        let mut changed: serde_json::Value = serde_json::from_str(&text).unwrap();
        changed["commandId"] = serde_json::json!("fresh-renewal-with-no-waiter");
        keys.insert(test_kbs::KID.into(), test_kbs::account_private())
            .unwrap();
        client
            .admit_command(
                "account",
                &changed.to_string(),
                &keys,
                &ack_tx,
                &tunnels,
                &work_tx,
            )
            .unwrap();
        client.run_session_work(work_rx.recv().await.unwrap()).await;
        let rejected = ack_rx.recv().await.unwrap();
        assert!(!rejected.accepted);
        assert_eq!(
            rejected.error.as_deref(),
            Some("no push awaiting this renewal")
        );
    }

    #[test]
    fn command_result_cache_evicts_by_serialized_bytes_and_skips_oversized_ack() {
        let fingerprint = [7; 32];
        let sample = CommandAckMessage::accepted_with_result(
            "one".to_owned(),
            serde_json::json!({"payload": "abcdefghij"}),
        );
        let one_size = serde_json::to_vec(&sample).unwrap().len();
        let mut cache = CommandResultCache::with_limits(10, one_size * 2 + 4);
        cache.insert("one".to_owned(), fingerprint, sample);
        cache.insert(
            "two".to_owned(),
            fingerprint,
            CommandAckMessage::accepted_with_result(
                "two".to_owned(),
                serde_json::json!({"payload": "abcdefghij"}),
            ),
        );
        cache.insert(
            "three".to_owned(),
            fingerprint,
            CommandAckMessage::accepted_with_result(
                "three".to_owned(),
                serde_json::json!({"payload": "abcdefghij"}),
            ),
        );
        assert!(cache.get("one", &fingerprint).is_none());
        assert!(cache.get("two", &fingerprint).is_some());
        assert!(cache.get("three", &fingerprint).is_some());
        assert!(cache.serialized_bytes <= cache.byte_capacity);

        let mut tiny = CommandResultCache::with_limits(10, 8);
        tiny.insert(
            "huge".to_owned(),
            fingerprint,
            CommandAckMessage::accepted_with_result(
                "huge".to_owned(),
                serde_json::json!({"payload": "too large"}),
            ),
        );
        assert!(tiny.get("huge", &fingerprint).is_none());
        assert_eq!(tiny.serialized_bytes, 0);
    }

    /// The flag follows the session guard: set while it lives, cleared on
    /// every exit, since every exit drops it.
    #[test]
    fn session_guard_marks_the_engine_connected_while_it_lives() {
        let engine = Arc::new(RuntimeEngine::new());
        assert!(!engine.control_plane_connected());
        let guard = SessionEndGuard::start(
            Arc::new(std::sync::Mutex::new(TunnelMap::new())),
            engine.clone(),
        );
        assert!(engine.control_plane_connected());
        drop(guard);
        assert!(!engine.control_plane_connected());
    }

    /// An unknown agent's flush resolves `true` at once, the same as an
    /// already-acked outbox with an unchanged worktree. Only the connection
    /// flag tells a live control plane from a dead socket.
    #[tokio::test]
    async fn repository_flush_hook_refuses_while_disconnected() {
        let engine = Arc::new(RuntimeEngine::new());
        let hook = repository_flush_hook(Arc::downgrade(&engine), AgentId::new("none"));
        assert!(!hook().await, "confirmed with no control-plane session");
        engine.set_control_plane_connected(true);
        assert!(hook().await);
    }

    #[tokio::test]
    async fn repository_flush_hook_refuses_when_the_engine_is_gone() {
        let engine = Arc::new(RuntimeEngine::new());
        engine.set_control_plane_connected(true);
        let hook = repository_flush_hook(Arc::downgrade(&engine), AgentId::new("none"));
        drop(engine);
        assert!(!hook().await);
    }

    #[tokio::test(start_paused = true)]
    async fn repository_flush_hook_refuses_a_flush_that_never_answers() {
        let engine = Arc::new(RuntimeEngine::new());
        engine.set_control_plane_connected(true);
        let id = AgentId::new("silent");
        let _requests = engine.install_repository_flush_for_test(id.clone()).await;
        let hook = repository_flush_hook(Arc::downgrade(&engine), id);
        let started = tokio::time::Instant::now();
        assert!(!hook().await);
        assert_eq!(
            started.elapsed(),
            crate::mcp_proxy::REPOSITORY_FLUSH_TIMEOUT
        );
    }

    use crate::test_logs::CapturedLogs;

    #[test]
    fn delivery_stats_log_has_runtime_counts_age_window_and_rate() {
        let (logs, _capture) = CapturedLogs::start();
        log_delivery_stats(
            "runtime-stats",
            outbox::OutboxDeliveryStats {
                next: 10,
                head: 2,
                entry_count: 3,
                oldest_unacked_age_ms: Some(400),
            },
            (2, 1234),
            60,
            Duration::from_secs(30),
        );
        log_delivery_stats(
            "runtime-stats",
            outbox::OutboxDeliveryStats::default(),
            (0, 0),
            0,
            Duration::from_secs(30),
        );
        let lines = logs.lines("outbox delivery stats");
        assert_eq!(lines.len(), 1);
        for field in [
            "runtime_id=\"runtime-stats\"",
            "next=10",
            "head=2",
            "entry_count=3",
            "oldest_unacked_age_ms=400",
            "window_entries=2",
            "window_bytes=1234",
            "acks_since_last=60",
            "ack_rate_per_s=2",
        ] {
            assert!(lines[0].contains(field), "missing {field}: {}", lines[0]);
        }
    }

    #[tokio::test]
    async fn flush_wait_snapshot_survives_timeout_and_caller_cancellation() {
        let (logs, _capture) = CapturedLogs::start();
        for cancelled in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let store = Arc::new(
                DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
                    .await
                    .unwrap(),
            );
            let engine = Arc::new(RuntimeEngine::new());
            engine
                .install_durable_signal_store(store.clone())
                .await
                .unwrap();
            let id = AgentId::new("waiting-own");
            let mut requests = engine.install_repository_flush_for_test(id.clone()).await;
            for agent in ["waiting-other", "waiting-own"] {
                store
                    .persist(Signal::SessionStarted {
                        agent_id: AgentId::new(agent),
                        execution_generation: Some(7),
                        spawn_incarnation_id: Some(Uuid::new_v4()),
                        session_id: "session".into(),
                        resumable: true,
                        replaces_session_id: None,
                    })
                    .await
                    .unwrap();
            }
            let barrier = store.publication_barrier().await.unwrap();
            let mut flush =
                Box::pin(engine.flush_repository_signals(&id, Duration::from_secs(3600)));
            assert!(futures_util::poll!(flush.as_mut()).is_pending());
            requests.recv().await.unwrap().answer(Some(barrier));
            assert!(futures_util::poll!(flush.as_mut()).is_pending());
            // The writer stores the snapshot before this barrier completes,
            // even when the flush never polls the query's reply.
            store.publication_barrier().await.unwrap();
            if cancelled {
                drop(flush);
            } else {
                tokio::time::pause();
                tokio::time::advance(Duration::from_secs(3601)).await;
                assert!(!flush.await);
                tokio::time::resume();
            }
        }
        let lines = logs.lines("repository flush refused");
        assert_eq!(lines.len(), 2, "{lines:?}");
        for line in &lines {
            for field in [
                "head=0",
                "barrier=2",
                "pending_below_barrier=2",
                "own_pending=1",
                "other_pending=1",
                "other_agents=1",
                "exit_blockers=0",
                "oldest_pending_age_ms=",
            ] {
                assert!(line.contains(field), "missing {field}: {line}");
            }
        }
        assert!(lines[1].contains("cancelled=true"), "{}", lines[1]);
    }

    /// The proxy's deadline fires while the engine still waits for the agents
    /// lock. Dropping the flush there still logs the refusal and its stage.
    #[tokio::test(start_paused = true)]
    async fn proxy_deadline_during_admission_logs_the_refusal() {
        let (logs, _capture) = CapturedLogs::start();
        let engine = Arc::new(RuntimeEngine::new());
        engine.set_control_plane_connected(true);
        let id = AgentId::new("unadmitted");
        let _requests = engine.install_repository_flush_for_test(id.clone()).await;
        let hook = repository_flush_hook(Arc::downgrade(&engine), id);
        let held = engine.lock_agents_for_test().await;
        assert!(
            !crate::mcp_proxy::await_repository_flush(
                &hook,
                crate::mcp_proxy::REPOSITORY_FLUSH_TIMEOUT
            )
            .await
        );
        drop(held);
        let refused = logs.lines("repository flush refused");
        assert_eq!(refused.len(), 1, "{refused:?}");
        assert!(refused[0].contains("stage=\"admission\""), "{}", refused[0]);
        assert!(refused[0].contains("cancelled=true"), "{}", refused[0]);
        assert!(refused[0].contains("agent_id=unadmitted"), "{}", refused[0]);
        assert!(!refused[0].contains("head="), "{}", refused[0]);
    }

    /// An admitted flush the supervisor never answers is refused at the
    /// proxy's deadline with the stage it was waiting in.
    #[tokio::test(start_paused = true)]
    async fn proxy_deadline_on_an_unanswered_flush_logs_the_queue_stage() {
        let (logs, _capture) = CapturedLogs::start();
        let engine = Arc::new(RuntimeEngine::new());
        engine.set_control_plane_connected(true);
        let id = AgentId::new("unanswered");
        let _requests = engine.install_repository_flush_for_test(id.clone()).await;
        let hook = repository_flush_hook(Arc::downgrade(&engine), id);
        assert!(
            !crate::mcp_proxy::await_repository_flush(
                &hook,
                crate::mcp_proxy::REPOSITORY_FLUSH_TIMEOUT
            )
            .await
        );
        let refused = logs.lines("repository flush refused");
        assert_eq!(refused.len(), 1, "{refused:?}");
        assert!(
            refused[0].contains("stage=\"observation_queue\""),
            "{}",
            refused[0]
        );
    }

    /// A confirmed flush logs its split once.
    #[tokio::test]
    async fn a_confirmed_flush_logs_its_split() {
        let (logs, _capture) = CapturedLogs::start();
        let engine = Arc::new(RuntimeEngine::new());
        engine.set_control_plane_connected(true);
        let id = AgentId::new("answered");
        let mut requests = engine.install_repository_flush_for_test(id.clone()).await;
        let hook = repository_flush_hook(Arc::downgrade(&engine), id);
        let (confirmed, ()) = tokio::join!(hook(), async {
            requests.recv().await.expect("flush request").answer(None);
        });
        assert!(confirmed);
        let lines = logs.lines("repository flush confirmed");
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("stage=\"done\""), "{}", lines[0]);
        assert!(logs.lines("repository flush refused").is_empty());
    }

    /// The socket dropping while the flush runs refuses the call, even though
    /// the flush itself answered.
    #[tokio::test]
    async fn repository_flush_hook_refuses_when_the_socket_drops_mid_flush() {
        let engine = Arc::new(RuntimeEngine::new());
        engine.set_control_plane_connected(true);
        let id = AgentId::new("dropping");
        let mut requests = engine.install_repository_flush_for_test(id.clone()).await;
        let hook = repository_flush_hook(Arc::downgrade(&engine), id);
        let call = tokio::spawn(hook());
        let reply = requests.recv().await.expect("flush request");
        engine.set_control_plane_connected(false);
        reply.answer(None);
        assert!(!call.await.unwrap());
    }
}
