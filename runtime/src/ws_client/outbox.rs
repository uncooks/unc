use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use rustix::fs::{self as unix_fs, AtFlags, Dir, FileType, Mode, OFlags, RenameFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

use crate::types::{ProjectionStreamClass, Signal, StampedSignal, StateStreamOrder};
use crate::wire::{self, SignalEnvelope};

/// Serialize only after free-text fields and embedded envelopes are sanitized.
fn redacted_value<T: Serialize + ?Sized>(record: &T) -> serde_json::Result<serde_json::Value> {
    let mut value = serde_json::to_value(record)?;
    crate::redaction::redact_content_json(&mut value);
    if let Some(serde_json::Value::String(json)) = value.get_mut("envelopeJson") {
        let mut envelope: serde_json::Value = serde_json::from_str(json)?;
        crate::redaction::redact_content_json(&mut envelope);
        *json = serde_json::to_string(&envelope)?;
    }
    Ok(value)
}

fn redacted_to_vec<T: Serialize + ?Sized>(record: &T) -> serde_json::Result<Vec<u8>> {
    serde_json::to_vec(&redacted_value(record)?)
}

fn redacted_to_string<T: Serialize + ?Sized>(record: &T) -> serde_json::Result<String> {
    serde_json::to_string(&redacted_value(record)?)
}

const OUTBOX_ROOT: &str = "runtime-signal-outbox-v6";
const META_FILE: &str = "meta.json";
const INVALID_CONVERSATION_COPY_PREFIX: &str = ".unc-invalid-conversation-copy-";
const CONVERSATION_COPY_PREFIX: &str = "metadata.conversation-copy.v1.";
const MAX_CONVERSATION_COPY_BYTES: u64 = 64 * 1024 * 1024;

use crate::engine::agent_sessions::{
    ConversationRecords, LegacyClaim, Provider as ConversationProvider,
};

const ENTRY_SUFFIX: &str = ".json";
const QUARANTINE_DIR: &str = "quarantine";
const MAX_ENTRIES: usize = 16_384;
const MAX_RETAINED_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
// The largest `PresentFile` artifact, base64-encoded, plus 1 MiB of envelope
// fits one entry.
const _: () =
    assert!(crate::engine::MAX_PRESENT_FILE_BYTES.div_ceil(3) * 4 + 1024 * 1024 <= MAX_ENTRY_BYTES);
const MAX_META_BYTES: u64 = 64 * 1024;
const MAX_QUARANTINE_ENTRIES: usize = 32;
const MAX_QUARANTINE_BYTES: u64 = 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const PRIVATE_DIR: Mode = Mode::from_raw_mode(0o700);
const PRIVATE_FILE: Mode = Mode::from_raw_mode(0o600);

mod retention;
mod session;
pub(crate) use retention::{ArchivedCheckoutLocation, RetainedItem, SessionLocator};
pub(crate) use session::{
    ReviewProof, SessionExecution, SessionExecutionKey, SessionPurgeReceipt, SessionPurgeTargets,
    SessionRepo,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OutboxMeta {
    stream_epoch: Uuid,
    state_sequence_high_water: u64,
    head: u64,
    next: u64,
    #[serde(default)]
    legacy_conversations_captured: bool,
}

/// A control-plane `signalReject` for one retained entry: the refusal can
/// never change for these bytes, so the entry leaves the FIFO into quarantine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SignalRejection {
    pub code: String,
    pub reason: String,
}

/// One rejected entry of a release batch.
#[derive(Debug, Clone)]
pub(crate) struct RejectedSignal {
    pub signal_id: Uuid,
    pub ordinal: u64,
    pub rejection: SignalRejection,
}

#[derive(Debug, Clone)]
pub(crate) struct PendingSignal {
    pub ordinal: u64,
    pub signal_id: Uuid,
    pub json: String,
    pub agent_exit: Option<(String, Option<u64>, Option<Uuid>)>,
    /// The agent the entry belongs to, `None` for runtime-wide signals.
    pub agent_id: Option<String>,
}

/// The share of the delivery window an outbox entry counts against.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum DeliveryKey {
    Task(String),
    /// An agent with no registered task: only a backlog written before the
    /// runtime received task ids, until the agent's next SpawnAgent.
    Agent(String),
    Runtime,
}

pub(crate) fn delivery_key(tasks: &HashMap<String, String>, agent: Option<&str>) -> DeliveryKey {
    match agent {
        None => DeliveryKey::Runtime,
        Some(agent) => tasks.get(agent).map_or_else(
            || DeliveryKey::Agent(agent.to_owned()),
            |task| DeliveryKey::Task(task.clone()),
        ),
    }
}

/// One fair fetch: the entries in pick order, and where undelivered entries
/// may remain.
#[derive(Debug, Default)]
pub(crate) struct PendingWindow {
    pub entries: Vec<PendingSignal>,
    /// Lowest ordinal of each agent that is neither in the window nor in
    /// `entries`, counting its exit reservations.
    pub agent_frontiers: HashMap<String, u64>,
    /// Lower bound for every agent missing from `agent_frontiers`: nothing
    /// of theirs below it is undelivered.
    pub default_frontier: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ExitedAgentPhase {
    Owned,
    Prepared,
    PublishedPendingAck,
    AckObserved,
    ServicesCleaned,
    Retained,
    Deleted,
}

impl ExitedAgentPhase {
    /// Whether the control plane has acknowledged the record's signal.
    pub(crate) fn is_acknowledged(self) -> bool {
        matches!(
            self,
            Self::AckObserved | Self::ServicesCleaned | Self::Retained | Self::Deleted
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ExitedAgentTerminalKind {
    AgentExited,
    SpawnFailed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ExitedAgentDisposition {
    Pending,
    Cleaned,
    Retained,
    /// Worktree only: a later execution of the agent holds or recreated the
    /// recorded path, so this record removed nothing and has no tree left to
    /// own. Terminal, like `Cleaned`.
    ReplacementOwned,
}

impl ExitedAgentDisposition {
    /// Whether the worktree half needs no further work and lets an
    /// acknowledged record with cleaned services be deleted.
    pub(crate) fn worktree_settled(self) -> bool {
        matches!(self, Self::Cleaned | Self::ReplacementOwned)
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DurableRelativePath {
    pub relative: String,
    pub root_device: u64,
    pub root_inode: u64,
    pub target_device: u64,
    pub target_inode: u64,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DurableLiveSessionFacts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub codex_rollout: Option<DurableRelativePath>,
}

/// Durable ownership for one process execution after its runtime handle has
/// reached a terminal outcome. Paths are descriptor-root relative. In
/// particular, HTTP adapter addresses never enter this record because they
/// identify a server that died with the process.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExitedAgentRecord {
    pub version: u8,
    pub agent_id: String,
    pub execution_generation: Option<u64>,
    pub spawn_incarnation_id: Option<Uuid>,
    pub terminal_kind: ExitedAgentTerminalKind,
    pub phase: ExitedAgentPhase,
    pub signal_id: Option<Uuid>,
    pub stream_epoch: Option<Uuid>,
    pub state_sequence: Option<u64>,
    pub ordinal: Option<u64>,
    pub envelope_json: Option<String>,
    /// False dominates every later update for this execution.
    pub keep_worktree: bool,
    pub service_disposition: ExitedAgentDisposition,
    pub worktree_disposition: ExitedAgentDisposition,
    pub worktree: Option<DurableRelativePath>,
    pub bare_repo: Option<DurableRelativePath>,
    pub runtime_private: Option<DurableRelativePath>,
    pub agent_dir: Option<DurableRelativePath>,
    pub live_session_facts: DurableLiveSessionFacts,
    /// Exact keys of older records of this agent that this record replaced
    /// when it reached AckObserved, newest last. A Stop for one of them is
    /// answered from this record's paths.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub superseded: Vec<SupersededExecution>,
    /// A reservation samples paths for diagnostics only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review_reservation: bool,
    /// Both sampled inodes match the installed Git handle at retirement.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub installed_checkout: bool,
    /// Exact Git unlink and prune completed; artifact retirement can still be pending.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub physical_cleanup_complete: bool,
}

/// Generation and incarnation of a superseded execution of the same agent.
pub(crate) type SupersededExecution = (Option<u64>, Option<Uuid>);

/// Record version that may carry `superseded`. Records without it are written
/// as version 2.
pub(crate) const EXITED_AGENT_SUPERSEDING_VERSION: u8 = 3;

/// Most superseded keys one record keeps; the oldest are dropped first.
pub(crate) const MAX_SUPERSEDED_KEYS: usize = 64;

/// Creation-to-fsync choke point shared by every engine producer.
///
/// Capacity is deliberately enforced here, before identity/order allocation.
/// Blocking filesystem work is serialized on a dedicated disk-writer thread. A full store
/// suspends producers asynchronously until an ACK frees space, so reconnect and
/// ACK draining remain schedulable even on a current-thread runtime. The limits
/// remain above the 8,193-record lossless gate; oversize records fail closed
/// without changing the FIFO.
pub(crate) struct DurableSignalStore {
    #[cfg(test)]
    outbox: Arc<Mutex<DurableSignalOutbox>>,
    writer: DiskWriter,
    #[cfg(feature = "test-support")]
    pub(super) persist_gate: Option<Arc<super::OutboxPersistGate>>,
    /// Reports each completed `pending_window` (entry count) and holds its
    /// result until the receiver releases it.
    #[cfg(test)]
    pub(super) fetch_hook: std::sync::OnceLock<mpsc::UnboundedSender<(usize, oneshot::Sender<()>)>>,
    capacity_tx: watch::Sender<u64>,
    persisted_tx: watch::Sender<u64>,
    /// The FIFO head: every ordinal below it has been acknowledged by the
    /// control plane. The disk writer republishes it after every job, so every
    /// path that drops entries (ACK, recovery skips, exited-envelope removal)
    /// wakes `wait_acked_through` without each one having to remember to.
    acked_tx: watch::Sender<u64>,
    export_producers: Arc<Mutex<HashMap<String, (Uuid, std::time::Instant)>>>,
    agent_tasks: AgentTasks,
    /// Receives the ordinal of every signal this store commits, so telemetry
    /// is ordered after the durable signals of its execution.
    telemetry: std::sync::OnceLock<Arc<super::TelemetryBuffer>>,
}

// All durable operations share this bounded FIFO. The worker is independent
// of the application blocking executor, so git jobs cannot occupy its thread.
type DiskJob = Box<dyn FnOnce(&mut DurableSignalOutbox) + Send>;

/// Appends are typed so the writer can group consecutive ones into one
/// directory fsync. Every other operation stays an opaque job.
enum DiskRequest {
    Job(DiskJob),
    Append(Box<AppendRequest>),
}

/// Most appends one group commit takes. It matches the queue depth, so one
/// batch drains every append that queued behind a slow fsync.
const MAX_APPEND_BATCH: usize = 64;

struct AppendRequest {
    signal: Signal,
    emitted_at: u64,
    stream_class: ProjectionStreamClass,
    estimate: u64,
    span: tracing::Span,
    #[cfg(feature = "test-support")]
    gate: Option<Arc<super::OutboxPersistGate>>,
    /// `Ok(None)` means the outbox was full when the writer reached it.
    reply: oneshot::Sender<io::Result<Option<PersistedSignal>>>,
}

/// A durable signal and the FIFO ordinal it was written at.
#[derive(Debug, Clone)]
pub(crate) struct PersistedSignal {
    pub stamped: StampedSignal,
    pub ordinal: u64,
}

/// Exact execution identity of one exited-agent record.
pub(crate) type ExitedAgentKey = (String, Option<u64>, Option<Uuid>);

/// One FIFO entry an ACK batch removed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct AckedSignal {
    pub signal_id: Uuid,
    pub ordinal: u64,
    /// Older retained records of the same agent that this exit's record
    /// replaced and deleted. Empty unless the entry is an exit signal.
    pub superseded: Vec<ExitedAgentKey>,
}

fn exited_agent_key(record: &ExitedAgentRecord) -> ExitedAgentKey {
    (
        record.agent_id.clone(),
        record.execution_generation,
        record.spawn_incarnation_id,
    )
}

#[derive(Clone)]
struct DiskWriter {
    tx: mpsc::Sender<DiskRequest>,
    mutations: watch::Sender<u64>,
}

#[cfg(test)]
type WriterState = Arc<Mutex<DurableSignalOutbox>>;
#[cfg(not(test))]
type WriterState = DurableSignalOutbox;

#[cfg(test)]
thread_local! {
    /// Directory listings made on this thread. Each store has its own writer
    /// thread, so a job reading it sees only that store's listings.
    static DIRECTORY_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Full exited-record collection copies made on this thread.
    static EXITED_COLLECTION_COPIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl DiskWriter {
    fn new(
        outbox: WriterState,
        acked_tx: watch::Sender<u64>,
        persisted_tx: watch::Sender<u64>,
        #[cfg(feature = "test-support")] guard: Option<Arc<dyn Send + Sync>>,
    ) -> io::Result<Self> {
        let (tx, mut rx) = mpsc::channel::<DiskRequest>(64);
        let (mutations, _) = watch::channel(0);
        let mutation_tx = mutations.clone();
        std::thread::Builder::new()
            .name("outbox-writer".into())
            .spawn(move || {
                #[cfg(feature = "test-support")]
                let _guard = guard;
                #[cfg(not(test))]
                let mut outbox = outbox;
                let publish_head = |head: u64| {
                    acked_tx.send_if_modified(|current| {
                        let changed = *current != head;
                        *current = head;
                        changed
                    });
                };
                let mut deferred = None;
                loop {
                    let request = match deferred.take() {
                        Some(request) => request,
                        None => match rx.blocking_recv() {
                            Some(request) => request,
                            None => break,
                        },
                    };
                    #[cfg(test)]
                    if let Ok(mut state) = outbox.lock() {
                        deferred = serve_disk_request(&mut state, request, &mut rx, &persisted_tx);
                        publish_head(state.meta.head);
                        mutation_tx.send_if_modified(|current| {
                            let changed = *current != state.mutation_generation;
                            *current = state.mutation_generation;
                            changed
                        });
                    }
                    #[cfg(not(test))]
                    {
                        deferred = serve_disk_request(&mut outbox, request, &mut rx, &persisted_tx);
                        publish_head(outbox.meta.head);
                        mutation_tx.send_if_modified(|current| {
                            let changed = *current != outbox.mutation_generation;
                            *current = outbox.mutation_generation;
                            changed
                        });
                    }
                }
            })?;
        Ok(Self { tx, mutations })
    }

    async fn run<T: Send + 'static>(
        &self,
        job: impl FnOnce(&mut DurableSignalOutbox) -> T + Send + 'static,
    ) -> Result<T, oneshot::error::RecvError> {
        self.request(job).await
    }

    fn request<T: Send + 'static>(
        &self,
        job: impl FnOnce(&mut DurableSignalOutbox) -> T + Send + 'static,
    ) -> impl std::future::Future<Output = Result<T, oneshot::error::RecvError>> + Send + 'static
    {
        let (tx, rx) = oneshot::channel();
        let span = tracing::Span::current();
        let request = DiskRequest::Job(Box::new(move |outbox| {
            let _entered = span.enter();
            let _ = tx.send(job(outbox));
        }));
        let submitted = self.submit(request);
        async move {
            submitted.await;
            rx.await
        }
    }

    /// Queue one request now if there is room. Otherwise the returned future
    /// owns it until the queue accepts it.
    fn submit(
        &self,
        request: DiskRequest,
    ) -> impl std::future::Future<Output = ()> + Send + 'static {
        let pending = match self.tx.try_send(request) {
            Ok(()) => None,
            Err(mpsc::error::TrySendError::Full(request)) => Some(request),
            Err(mpsc::error::TrySendError::Closed(_)) => None,
        };
        let writer = self.tx.clone();
        async move {
            if let Some(request) = pending {
                let _ = writer.send(request).await;
            }
        }
    }
}

/// Serve one request. Consecutive queued appends join one group commit; the
/// first non-append request behind them is returned to run next.
fn serve_disk_request(
    outbox: &mut DurableSignalOutbox,
    request: DiskRequest,
    rx: &mut mpsc::Receiver<DiskRequest>,
    persisted_tx: &watch::Sender<u64>,
) -> Option<DiskRequest> {
    match request {
        DiskRequest::Job(job) => {
            job(outbox);
            None
        }
        DiskRequest::Append(first) => {
            let mut batch = vec![*first];
            let mut deferred = None;
            while batch.len() < MAX_APPEND_BATCH {
                match rx.try_recv() {
                    Ok(DiskRequest::Append(next)) => batch.push(*next),
                    Ok(other) => {
                        deferred = Some(other);
                        break;
                    }
                    Err(_) => break,
                }
            }
            outbox.append_batch(batch, persisted_tx);
            deferred
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum ExportCleanupPhase {
    Planned,
    Building,
    Uploading,
    CleanupPending,
    Sweeping,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportCleanupRecord {
    version: u8,
    export_id: String,
    phase: ExportCleanupPhase,
    owner_token: Uuid,
    lease_expires_ms: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct ExportCleanupClaim {
    pub export_id: String,
    pub owner_token: Uuid,
}

fn unix_time_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

const EXPORT_LEASE_MS: u64 = 5 * 60 * 1000;
const MAX_EXPORT_LEASE_HORIZON_MS: u64 = EXPORT_LEASE_MS * 2;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SpawnCleanupRecord {
    pub version: u8,
    pub agent_id: String,
    pub execution_generation: Option<u64>,
    pub spawn_incarnation_id: Option<Uuid>,
    pub worktree_relative: String,
    pub bare_relative: Option<String>,
    #[serde(default)]
    pub recovered_from_corrupt_payload: bool,
    pub root_device: u64,
    pub root_inode: u64,
    pub workspace_device: u64,
    pub workspace_inode: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum WorktreeCleanupPhase {
    Pending,
    WorktreeRemoved,
    Completed,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorktreeCleanupRecord {
    pub version: u8,
    pub agent_id: String,
    pub execution_generation: u64,
    pub spawn_incarnation_id: Uuid,
    pub worktree_relative: String,
    pub agent_scratch: bool,
    pub agent_root: DurableRelativePath,
    pub runtime_root: DurableRelativePath,
    pub root_device: u64,
    pub root_inode: u64,
    pub workspace_device: u64,
    pub workspace_inode: u64,
    /// Fingerprint of the verified endpoint key and immutable store owner.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_fingerprint: Option<[u8; 32]>,
    pub phase: WorktreeCleanupPhase,
}

const EXPORT_CLEANUP_PREFIX: &str = "metadata.export-cleanup.";
const EXPORT_CLEANUP_SUFFIX: &str = ".json";
const MAX_EXPORT_CLEANUP_BYTES: u64 = 512;
const SPAWN_CLEANUP_PREFIX: &str = "metadata.spawn-cleanup.v1.";
const SPAWN_CLEANUP_SUFFIX: &str = ".json";
const MAX_SPAWN_CLEANUP_BYTES: u64 = 4096;
const WORKTREE_CLEANUP_PREFIX: &str = "metadata.worktree-cleanup.v1.";
const WORKTREE_CLEANUP_SUFFIX: &str = ".json";
const MAX_WORKTREE_CLEANUP_BYTES: u64 = 4096;
const EXITED_AGENT_PREFIX: &str = "metadata.exited-agent.v1.";
const EXITED_AGENT_SUFFIX: &str = ".json";
const MAX_EXITED_AGENT_BYTES: u64 = 64 * 1024;
const AGENT_TASK_PREFIX: &str = "metadata.agent-task.v1.";
const AGENT_TASK_SUFFIX: &str = ".json";
const MAX_AGENT_TASK_BYTES: u64 = 1024;
const MAX_TASK_ID_BYTES: usize = 256;
const CODEX_METADATA_DIR: &str = "session-readiness-v1";
const CODEX_CANDIDATE_PREFIX: &str = "candidate.";
const CODEX_MARKER_PREFIX: &str = "materialized.";
const CODEX_METADATA_SUFFIX: &str = ".json";
const MAX_CODEX_METADATA_BYTES: u64 = 64 * 1024;
/// Codex home for a test build, relative to the test's own workdir. Tests run
/// on machines that also run a runtime, whose live Codex home holds the
/// readiness records that runtime is reading.
#[cfg(test)]
const TEST_CODEX_HOME: &str = "codex-home";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum CodexPublicationPhase {
    Prepared,
    PublishedPendingAck,
    AckObserved,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodexSessionCandidate {
    version: u8,
    pub agent_id: String,
    pub execution_generation: u64,
    pub session_id: String,
    pub origin_spawn_incarnation_id: Uuid,
    pub rollout_relative: String,
    pub replaces_session_id: Option<String>,
    phase: CodexPublicationPhase,
    signal_id: Uuid,
    ordinal: u64,
    envelope_json: String,
    /// Set before the materialization marker is removed. This is the durable
    /// proof that a later incarnation must never treat the session as missing.
    pub materialized: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CodexMaterializationMarker {
    version: u8,
    agent_id: String,
    execution_generation: u64,
    session_id: String,
    origin_spawn_incarnation_id: Uuid,
    rollout_relative: String,
    phase: CodexPublicationPhase,
    signal_id: Uuid,
    ordinal: u64,
    envelope_json: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum CodexCandidateReadiness {
    NotFound,
    Materialized,
    Invalid,
}

fn validate_export_cleanup_record(
    record: &ExportCleanupRecord,
    id: &str,
    now_ms: u64,
) -> io::Result<()> {
    if record.version != 1
        || record.export_id != id
        || record.owner_token.is_nil()
        || record.lease_expires_ms > MAX_SAFE_INTEGER
    {
        return Err(redacted_error("export cleanup metadata is malformed"));
    }
    // A timestamp outside the one-renewal horizon is never trusted as a live
    // lease. On reopen there are no surviving producers, so the record is
    // recoverable regardless of its persisted wall-clock value.
    let _plausible_wall_lease =
        record.lease_expires_ms <= now_ms.saturating_add(MAX_EXPORT_LEASE_HORIZON_MS);
    Ok(())
}

fn hex_encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' {
            encoded.push(byte as char);
        } else {
            encoded.push('~');
            encoded.push_str(&format!("{byte:02x}"));
        }
    }
    encoded
}

fn hex_decode(value: &str) -> Option<String> {
    if value.is_empty() {
        return None;
    }
    let raw = value.as_bytes();
    let mut bytes = Vec::with_capacity(raw.len());
    let mut index = 0;
    while index < raw.len() {
        if raw[index] == b'~' {
            if index + 2 >= raw.len() {
                return None;
            }
            bytes.push(
                u8::from_str_radix(std::str::from_utf8(&raw[index + 1..index + 3]).ok()?, 16)
                    .ok()?,
            );
            index += 3;
        } else if raw[index].is_ascii_alphanumeric() || raw[index] == b'-' || raw[index] == b'_' {
            bytes.push(raw[index]);
            index += 1;
        } else {
            return None;
        }
    }
    String::from_utf8(bytes).ok()
}

/// Agent id → owning task. The writer keys fetch fairness by it and the
/// session window keys its byte accounting by it, both reading the current
/// mapping each time, so a registration takes effect for both at once.
pub(crate) type AgentTasks = Arc<RwLock<HashMap<String, String>>>;

/// The persisted form of one `AgentTasks` entry, so a backlog recovered after
/// a restart keeps its task key before the agent is spawned again.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentTaskRecord {
    version: u8,
    agent_id: String,
    task_id: String,
}

/// `None` when the agent id cannot form a file name: the mapping then lives
/// in memory only.
fn agent_task_name(agent_id: &str) -> Option<String> {
    let name = format!(
        "{AGENT_TASK_PREFIX}{}{AGENT_TASK_SUFFIX}",
        hex_encode(agent_id)
    );
    (!agent_id.is_empty() && name.len() <= 240).then_some(name)
}

fn agent_task_agent_from_name(name: &str) -> Option<String> {
    hex_decode(
        name.strip_prefix(AGENT_TASK_PREFIX)?
            .strip_suffix(AGENT_TASK_SUFFIX)?,
    )
}

fn valid_task_id(task_id: &str) -> bool {
    !task_id.is_empty() && task_id.len() <= MAX_TASK_ID_BYTES
}

pub(crate) fn read_agent_tasks(
    map: &AgentTasks,
) -> std::sync::RwLockReadGuard<'_, HashMap<String, String>> {
    map.read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn spawn_cleanup_name(record: &SpawnCleanupRecord) -> io::Result<String> {
    if !valid_spawn_cleanup_record(record) {
        return Err(redacted_error("invalid spawn cleanup identity"));
    }
    let generation = record
        .execution_generation
        .map_or_else(|| "n".into(), |v| v.to_string());
    let incarnation = record
        .spawn_incarnation_id
        .map_or_else(|| "n".into(), |v| v.simple().to_string());
    let bare = record
        .bare_relative
        .as_deref()
        .map_or_else(|| "n".into(), hex_encode);
    let name = format!(
        "{SPAWN_CLEANUP_PREFIX}{}.{}.{}.{}.{}.{}.{}.{}.{}{SPAWN_CLEANUP_SUFFIX}",
        hex_encode(&record.agent_id),
        generation,
        incarnation,
        hex_encode(&record.worktree_relative),
        bare,
        record.root_device,
        record.root_inode,
        record.workspace_device,
        record.workspace_inode
    );
    if name.len() > 240 {
        return Err(redacted_error(
            "spawn cleanup identity exceeds filename limit",
        ));
    }
    Ok(name)
}

fn spawn_cleanup_from_name(name: &str) -> Option<SpawnCleanupRecord> {
    let body = name
        .strip_prefix(SPAWN_CLEANUP_PREFIX)?
        .strip_suffix(SPAWN_CLEANUP_SUFFIX)?;
    let mut parts = body.split('.');
    let agent_id = hex_decode(parts.next()?)?;
    let generation = match parts.next()? {
        "n" => None,
        value => Some(value.parse().ok()?),
    };
    let incarnation = match parts.next()? {
        "n" => None,
        value => Some(Uuid::parse_str(value).ok()?),
    };
    let worktree_relative = hex_decode(parts.next()?)?;
    let bare_relative = match parts.next()? {
        "n" => None,
        value => Some(hex_decode(value)?),
    };
    let root_device = parts.next()?.parse().ok()?;
    let root_inode = parts.next()?.parse().ok()?;
    let workspace_device = parts.next()?.parse().ok()?;
    let workspace_inode = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let record = SpawnCleanupRecord {
        version: 2,
        agent_id,
        execution_generation: generation,
        spawn_incarnation_id: incarnation,
        worktree_relative,
        bare_relative,
        recovered_from_corrupt_payload: true,
        root_device,
        root_inode,
        workspace_device,
        workspace_inode,
    };
    valid_spawn_cleanup_record(&record).then_some(record)
}

fn valid_spawn_cleanup_record(record: &SpawnCleanupRecord) -> bool {
    let relative = Path::new(&record.worktree_relative);
    let relative_valid = !relative.is_absolute()
        && relative.components().count() == 2
        && relative
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)));
    let bare_valid = record.bare_relative.as_ref().is_none_or(|bare| {
        let path = Path::new(bare);
        !path.is_absolute()
            && path.components().count() == 1
            && path
                .components()
                .all(|component| matches!(component, std::path::Component::Normal(_)))
    });
    let mut components = relative.components();
    let bucket = components.next().and_then(|c| c.as_os_str().to_str());
    let leaf = components.next().and_then(|c| c.as_os_str().to_str());
    let identity_valid = match (&record.bare_relative, bucket, leaf) {
        (None, Some(id), Some("scratch")) => id == record.agent_id,
        (Some(bare), Some(bucket), Some(id)) => {
            bare.strip_suffix(".git") == Some(bucket) && id == record.agent_id
        }
        _ => false,
    };
    record.version == 2
        && !record.agent_id.is_empty()
        && relative_valid
        && bare_valid
        && identity_valid
        && ((record.workspace_device == 0 && record.workspace_inode == 0)
            || (record.workspace_device != 0 && record.workspace_inode != 0))
}

fn worktree_cleanup_name(record: &WorktreeCleanupRecord) -> io::Result<String> {
    if !valid_worktree_cleanup_record(record) {
        return Err(redacted_error("invalid worktree cleanup identity"));
    }
    let name = format!(
        "{WORKTREE_CLEANUP_PREFIX}{}.{}.{}.{}.{}.{}.{}.{}{WORKTREE_CLEANUP_SUFFIX}",
        hex_encode(&record.agent_id),
        record.execution_generation,
        record.spawn_incarnation_id.simple(),
        hex_encode(&record.worktree_relative),
        record.root_device,
        record.root_inode,
        record.workspace_device,
        record.workspace_inode,
    );
    if name.len() > 240 {
        return Err(redacted_error(
            "worktree cleanup identity exceeds filename limit",
        ));
    }
    Ok(name)
}

fn valid_worktree_cleanup_record(record: &WorktreeCleanupRecord) -> bool {
    let relative = Path::new(&record.worktree_relative);
    let mut components = relative.components();
    let first = components.next();
    let leaf = components.next().and_then(|part| part.as_os_str().to_str());
    (match record.version {
        2 => record.repo_fingerprint.is_none(),
        3 => record.repo_fingerprint.is_some() && !record.agent_scratch,
        _ => false,
    }) && !record.agent_id.is_empty()
        && valid_relative_path(&record.agent_root, 1)
        && valid_relative_path(&record.runtime_root, 1)
        && record.agent_root.relative == record.agent_id
        && record.runtime_root.relative == record.agent_id
        && record.root_device != 0
        && record.root_inode != 0
        && ((record.workspace_device != 0 && record.workspace_inode != 0)
            || (record.version == 3 && record.workspace_device == 0 && record.workspace_inode == 0))
        && !relative.is_absolute()
        && first.is_some_and(|part| matches!(part, std::path::Component::Normal(_)))
        && (if record.agent_scratch {
            first.is_some_and(|part| part.as_os_str() == record.agent_id.as_str())
                && leaf == Some("scratch")
        } else {
            leaf == Some(record.agent_id.as_str())
        })
        && components.next().is_none()
}

fn exited_agent_name(record: &ExitedAgentRecord) -> io::Result<String> {
    if !matches!(record.version, 2 | EXITED_AGENT_SUPERSEDING_VERSION) || record.agent_id.is_empty()
    {
        return Err(redacted_error("invalid exited agent identity"));
    }
    let generation = record
        .execution_generation
        .map_or_else(|| "n".into(), |value| value.to_string());
    let incarnation = record
        .spawn_incarnation_id
        .map_or_else(|| "n".into(), |value| value.simple().to_string());
    let name = format!(
        "{EXITED_AGENT_PREFIX}{}.{}.{}{EXITED_AGENT_SUFFIX}",
        hex_encode(&record.agent_id),
        generation,
        incarnation
    );
    if name.len() > 240 {
        return Err(redacted_error(
            "exited agent identity exceeds filename limit",
        ));
    }
    Ok(name)
}

fn exited_agent_identity_from_name(name: &str) -> Option<(String, Option<u64>, Option<Uuid>)> {
    let body = name
        .strip_prefix(EXITED_AGENT_PREFIX)?
        .strip_suffix(EXITED_AGENT_SUFFIX)?;
    let mut parts = body.split('.');
    let agent_id = hex_decode(parts.next()?)?;
    let execution_generation = match parts.next()? {
        "n" => None,
        value => Some(value.parse().ok()?),
    };
    let spawn_incarnation_id = match parts.next()? {
        "n" => None,
        value => Some(Uuid::parse_str(value).ok()?),
    };
    parts
        .next()
        .is_none()
        .then_some((agent_id, execution_generation, spawn_incarnation_id))
}

fn valid_relative_path(path: &DurableRelativePath, max_components: usize) -> bool {
    let relative = Path::new(&path.relative);
    let count = relative.components().count();
    !relative.is_absolute()
        && count > 0
        && count <= max_components
        && relative
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
        && path.root_device != 0
        && path.root_inode != 0
        && ((path.target_device == 0 && path.target_inode == 0)
            || (path.target_device != 0 && path.target_inode != 0))
}

/// Add `older` and the sets they carried to `successor.superseded`, oldest
/// first, keeping the newest `MAX_SUPERSEDED_KEYS`.
fn absorb_superseded(successor: &mut ExitedAgentRecord, older: &[ExitedAgentRecord]) {
    if older.is_empty() {
        return;
    }
    let mut keys = Vec::new();
    for record in older {
        keys.extend(record.superseded.iter().copied());
        keys.push((record.execution_generation, record.spawn_incarnation_id));
    }
    keys.extend(successor.superseded.iter().copied());
    let own = (
        successor.execution_generation,
        successor.spawn_incarnation_id,
    );
    let mut seen = HashSet::new();
    let mut newest_first = keys
        .into_iter()
        .rev()
        .filter(|key| *key != own && seen.insert(*key))
        .take(MAX_SUPERSEDED_KEYS)
        .collect::<Vec<_>>();
    newest_first.reverse();
    successor.superseded = newest_first;
    successor.version = EXITED_AGENT_SUPERSEDING_VERSION;
}

fn valid_exited_agent_record(record: &ExitedAgentRecord) -> bool {
    if !matches!(record.version, 2 | EXITED_AGENT_SUPERSEDING_VERSION)
        || (record.version == 2 && !record.superseded.is_empty())
        || record.superseded.len() > MAX_SUPERSEDED_KEYS
        || record.agent_id.is_empty()
        || record.agent_dir.is_none()
        || record.runtime_private.is_none()
        || record
            .worktree
            .as_ref()
            .is_some_and(|path| !valid_relative_path(path, 2))
        || record
            .bare_repo
            .as_ref()
            .is_some_and(|path| !valid_relative_path(path, 1))
        || record
            .runtime_private
            .as_ref()
            .is_some_and(|path| !valid_relative_path(path, 1))
        || record
            .agent_dir
            .as_ref()
            .is_some_and(|path| !valid_relative_path(path, 1))
        || record
            .live_session_facts
            .codex_rollout
            .as_ref()
            .is_some_and(|path| !valid_relative_path(path, 16))
    {
        return false;
    }
    if record.worktree.as_ref().is_some_and(|path| {
        Path::new(&path.relative)
            .file_name()
            .and_then(OsStr::to_str)
            != Some(if record.bare_repo.is_some() {
                record.agent_id.as_str()
            } else {
                "scratch"
            })
    }) || record
        .runtime_private
        .as_ref()
        .is_some_and(|path| path.relative != record.agent_id)
        || record
            .agent_dir
            .as_ref()
            .is_some_and(|path| path.relative != record.agent_id)
    {
        return false;
    }
    if let (Some(worktree), Some(bare)) = (&record.worktree, &record.bare_repo) {
        let bucket = Path::new(&worktree.relative)
            .components()
            .next()
            .and_then(|component| component.as_os_str().to_str());
        if bare.relative.strip_suffix(".git") != bucket {
            return false;
        }
    }

    let empty_stamp = record.signal_id.is_none()
        && record.stream_epoch.is_none()
        && record.state_sequence.is_none()
        && record.ordinal.is_none()
        && record.envelope_json.is_none();
    if record.phase == ExitedAgentPhase::Owned && empty_stamp {
        return true;
    }
    let (Some(signal_id), Some(stream_epoch), Some(state_sequence), Some(ordinal)) = (
        record.signal_id,
        record.stream_epoch,
        record.state_sequence,
        record.ordinal,
    ) else {
        return false;
    };
    if signal_id.is_nil()
        || stream_epoch.is_nil()
        || state_sequence == 0
        || state_sequence > MAX_SAFE_INTEGER
        || ordinal >= MAX_SAFE_INTEGER
    {
        return false;
    }
    let Some(json) = record.envelope_json.as_deref() else {
        // Compacted: the CP acknowledged the signal, so only its identity is
        // kept.
        return record.phase.is_acknowledged();
    };
    let Ok(envelope) = decode_persisted_envelope(json).map(|(_, envelope)| envelope) else {
        return false;
    };
    if wire::validate_signal_envelope(&envelope).is_err() || envelope.signal_id != signal_id {
        return false;
    }
    match (&record.terminal_kind, &envelope.signal) {
        (
            ExitedAgentTerminalKind::AgentExited,
            wire::WireSignal::AgentExited {
                stream_epoch: found_epoch,
                state_sequence: found_sequence,
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            },
        )
        | (
            ExitedAgentTerminalKind::SpawnFailed,
            wire::WireSignal::SpawnFailed {
                stream_epoch: found_epoch,
                state_sequence: found_sequence,
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                ..
            },
        ) => {
            *found_epoch == stream_epoch
                && *found_sequence == state_sequence
                && agent_id == &record.agent_id
                && *execution_generation == record.execution_generation
                && spawn_incarnation_id
                    .as_deref()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    == record.spawn_incarnation_id
        }
        _ => false,
    }
}

fn codex_record_digest(agent_id: &str, generation: u64, session_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(agent_id.as_bytes());
    hasher.update([0]);
    hasher.update(generation.to_be_bytes());
    hasher.update([0]);
    hasher.update(session_id.as_bytes());
    crate::wire::lowercase_hex(&hasher.finalize())
}

fn codex_candidate_name(agent_id: &str, generation: u64, session_id: &str) -> String {
    format!(
        "{CODEX_CANDIDATE_PREFIX}{}{CODEX_METADATA_SUFFIX}",
        codex_record_digest(agent_id, generation, session_id)
    )
}

fn codex_marker_name(agent_id: &str, generation: u64, session_id: &str) -> String {
    format!(
        "{CODEX_MARKER_PREFIX}{}{CODEX_METADATA_SUFFIX}",
        codex_record_digest(agent_id, generation, session_id)
    )
}

#[cfg(test)]
fn v36_fixture() -> serde_json::Value {
    serde_json::from_str(include_str!(
        "../../tests/fixtures/persisted_signals_v36.json"
    ))
    .unwrap()
}

#[cfg(test)]
pub(super) fn seed_v36_outbox(
    workdir: &Path,
    runtime_id: &str,
    codex_home: &Path,
) -> Vec<serde_json::Value> {
    let fixture = v36_fixture();
    let outbox = workdir.join(".unc").join(OUTBOX_ROOT).join(runtime_id);
    fs::create_dir_all(&outbox).unwrap();
    fs::write(outbox.join(META_FILE), fixture["meta"].to_string()).unwrap();

    let mut expected = fixture["entries"].as_array().unwrap().clone();
    for frame in &expected {
        assert_eq!(frame["v"], 36);
        let ordinal = frame["ordinal"].as_u64().unwrap();
        fs::write(outbox.join(entry_name(ordinal)), frame.to_string()).unwrap();
    }

    let readiness = codex_home.join(".unc").join(CODEX_METADATA_DIR);
    fs::create_dir_all(&readiness).unwrap();
    for candidate in fixture["codexCandidates"].as_array().unwrap() {
        let name = codex_candidate_name(
            candidate["agentId"].as_str().unwrap(),
            candidate["executionGeneration"].as_u64().unwrap(),
            candidate["sessionId"].as_str().unwrap(),
        );
        fs::write(readiness.join(name), candidate.to_string()).unwrap();
        let embedded = candidate["envelopeJson"].as_str().unwrap();
        let frame: serde_json::Value = serde_json::from_str(embedded).unwrap();
        assert_eq!(frame["v"], 36);
        let ordinal = frame["ordinal"].as_u64().unwrap();
        if candidate["phase"] == "prepared" {
            assert!(!outbox.join(entry_name(ordinal)).exists());
            expected.push(frame);
        } else {
            assert_eq!(
                fs::read_to_string(outbox.join(entry_name(ordinal))).unwrap(),
                embedded
            );
        }
    }
    expected
}

fn valid_codex_relative(path: &str) -> bool {
    let path = Path::new(path);
    !path.is_absolute()
        && path.components().count() > 0
        && path.components().count() <= 16
        && path
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
}

fn valid_codex_candidate(record: &CodexSessionCandidate) -> bool {
    if record.version != 1
        || record.agent_id.is_empty()
        || record.session_id.is_empty()
        || record.origin_spawn_incarnation_id.is_nil()
        || record.signal_id.is_nil()
        || record.ordinal >= MAX_SAFE_INTEGER
        || !valid_codex_relative(&record.rollout_relative)
    {
        return false;
    }
    let Ok((_, envelope)) = decode_persisted_envelope(&record.envelope_json) else {
        return false;
    };
    wire::validate_signal_envelope(&envelope).is_ok()
        && envelope.signal_id == record.signal_id
        && matches!(
            envelope.signal,
            wire::WireSignal::SessionStarted {
                ref agent_id,
                execution_generation: Some(generation),
                ref spawn_incarnation_id,
                ref session_id,
                replaces_session_id: ref replaces,
                ..
            } if agent_id == &record.agent_id
                && generation == record.execution_generation
                && spawn_incarnation_id.as_deref() == Some(record.origin_spawn_incarnation_id.to_string().as_str())
                && session_id == &record.session_id
                && replaces == &record.replaces_session_id
        )
}

fn valid_codex_marker(record: &CodexMaterializationMarker) -> bool {
    if record.version != 1
        || record.agent_id.is_empty()
        || record.session_id.is_empty()
        || record.origin_spawn_incarnation_id.is_nil()
        || record.signal_id.is_nil()
        || record.ordinal >= MAX_SAFE_INTEGER
        || !valid_codex_relative(&record.rollout_relative)
    {
        return false;
    }
    let Ok((_, envelope)) = decode_persisted_envelope(&record.envelope_json) else {
        return false;
    };
    wire::validate_signal_envelope(&envelope).is_ok()
        && envelope.signal_id == record.signal_id
        && matches!(
            envelope.signal,
            wire::WireSignal::SessionResumable {
                ref agent_id,
                execution_generation: Some(generation),
                ref spawn_incarnation_id,
                ref session_id,
            } if agent_id == &record.agent_id
                && generation == record.execution_generation
                && spawn_incarnation_id.as_deref() == Some(record.origin_spawn_incarnation_id.to_string().as_str())
                && session_id == &record.session_id
        )
}

impl DurableSignalStore {
    /// Report every later commit's ordinal to `buffer`. The first call wins.
    pub(crate) fn attach_telemetry(&self, buffer: Arc<super::TelemetryBuffer>) {
        let _ = self.telemetry.set(buffer);
    }

    fn record_committed(&self, execution: ExitedAgentKey, ordinal: u64) {
        if let Some(buffer) = self.telemetry.get() {
            buffer.record_ordinal(execution, ordinal);
        }
    }

    pub(crate) async fn publish_codex_candidate(
        &self,
        signal: Signal,
        rollout_relative: String,
    ) -> io::Result<CodexSessionCandidate> {
        self.publish_codex_candidate_emission(signal.into(), rollout_relative)
            .await
    }

    pub(crate) async fn publish_codex_candidate_emission(
        &self,
        emission: crate::types::SignalEmission,
        rollout_relative: String,
    ) -> io::Result<CodexSessionCandidate> {
        let persisted_tx = self.persisted_tx.clone();
        let candidate = self
            .writer
            .run(move |outbox| {
                let candidate = outbox.publish_codex_candidate(emission, rollout_relative)?;
                persisted_tx.send_replace(outbox.meta.next);
                Ok::<_, io::Error>(candidate)
            })
            .await
            .map_err(|_| redacted_error("codex candidate persistence task failed"))??;
        self.record_committed(
            (
                candidate.agent_id.clone(),
                Some(candidate.execution_generation),
                Some(candidate.origin_spawn_incarnation_id),
            ),
            candidate.ordinal,
        );
        Ok(candidate)
    }

    pub(crate) async fn codex_candidate(
        &self,
        agent_id: String,
        execution_generation: u64,
        session_id: String,
    ) -> io::Result<Option<CodexSessionCandidate>> {
        self.writer
            .run(move |outbox| outbox.codex_candidate(&agent_id, execution_generation, &session_id))
            .await
            .map_err(|_| redacted_error("codex candidate read task failed"))?
    }

    /// Delete the agent's ACKed, materialized Codex candidates of
    /// generations older than its newest known one: the larger of
    /// `newest_generation` and its newest exited record. Returns how many
    /// were deleted.
    pub(crate) async fn prune_codex_candidates(
        &self,
        agent_id: String,
        newest_generation: u64,
    ) -> io::Result<usize> {
        self.writer
            .run(move |outbox| outbox.prune_codex_candidates(&agent_id, newest_generation))
            .await
            .map_err(|_| redacted_error("codex candidate prune task failed"))?
    }

    pub(crate) async fn codex_candidates(
        &self,
        agent_id: String,
        execution_generation: u64,
    ) -> io::Result<Vec<CodexSessionCandidate>> {
        self.writer
            .run(move |outbox| {
                Ok::<_, io::Error>(outbox.codex.candidates_of(&agent_id, execution_generation))
            })
            .await
            .map_err(|_| redacted_error("codex candidate scan task failed"))?
    }

    #[allow(dead_code)]
    pub(crate) async fn promote_codex_candidate(
        &self,
        candidate: CodexSessionCandidate,
    ) -> io::Result<bool> {
        self.promote_codex_candidate_at(candidate, crate::types::emission_time_ms())
            .await
    }

    pub(crate) async fn promote_codex_candidate_at(
        &self,
        candidate: CodexSessionCandidate,
        emitted_at: u64,
    ) -> io::Result<bool> {
        let persisted_tx = self.persisted_tx.clone();
        let execution = (
            candidate.agent_id.clone(),
            Some(candidate.execution_generation),
            Some(candidate.origin_spawn_incarnation_id),
        );
        let (promoted, committed) = self
            .writer
            .run(move |outbox| {
                let promotion = outbox.promote_codex_candidate(&candidate, emitted_at)?;
                if promotion.1.is_some() {
                    persisted_tx.send_replace(outbox.meta.next);
                }
                Ok::<_, io::Error>(promotion)
            })
            .await
            .map_err(|_| redacted_error("codex readiness persistence task failed"))??;
        if let Some(ordinal) = committed {
            self.record_committed(execution, ordinal);
        }
        Ok(promoted)
    }

    pub(crate) async fn codex_candidate_readiness(
        &self,
        candidate: CodexSessionCandidate,
        codex_root: crate::safe_remove::PinnedRoot,
    ) -> CodexCandidateReadiness {
        if candidate.materialized {
            return CodexCandidateReadiness::Materialized;
        }
        let marker = self
            .writer
            .run({
                let candidate = candidate.clone();
                move |outbox| outbox.codex_marker_exists(&candidate)
            })
            .await;
        match marker {
            Ok(Ok(true)) => return CodexCandidateReadiness::Materialized,
            Ok(Ok(false)) => {}
            _ => return CodexCandidateReadiness::Invalid,
        }
        let relative = PathBuf::from(candidate.rollout_relative);
        match crate::blocking::run_short_blocking(move || codex_root.open_regular(&relative)).await
        {
            Ok(Ok(_)) => CodexCandidateReadiness::Materialized,
            Ok(Err(error)) if error.kind() == io::ErrorKind::NotFound => {
                CodexCandidateReadiness::NotFound
            }
            _ => CodexCandidateReadiness::Invalid,
        }
    }

    /// Runtime installation is a boot boundary. No producer task from the
    /// previous process can still own an export lease, even when tests reuse
    /// the same store handle to model reopening.
    pub(crate) fn abandon_export_producers_on_boot(&self) -> io::Result<()> {
        self.export_producers
            .lock()
            .map_err(|_| redacted_error("export producer lock poisoned"))?
            .clear();
        Ok(())
    }

    pub(crate) async fn renew_export_cleanup(
        &self,
        export_id: &str,
        owner_token: Uuid,
    ) -> io::Result<bool> {
        let producers = self.export_producers.clone();
        let export_id = export_id.to_owned();
        self.writer
            .run(move |outbox| {
                let renewed = outbox.renew_export_cleanup(&export_id, owner_token)?;
                if renewed {
                    producers
                        .lock()
                        .map_err(|_| redacted_error("export producer lock poisoned"))?
                        .insert(
                            export_id,
                            (
                                owner_token,
                                std::time::Instant::now()
                                    + std::time::Duration::from_millis(EXPORT_LEASE_MS),
                            ),
                        );
                }
                Ok(renewed)
            })
            .await
            .map_err(|_| redacted_error("export cleanup lease renewal task failed"))?
    }

    pub(crate) async fn advance_export_cleanup(
        &self,
        export_id: &str,
        owner_token: Uuid,
        phase: &str,
    ) -> io::Result<bool> {
        let export_id = export_id.to_owned();
        let phase = phase.to_owned();
        self.writer
            .run(move |outbox| outbox.advance_export_cleanup(&export_id, owner_token, &phase))
            .await
            .map_err(|_| redacted_error("export cleanup phase persistence task failed"))?
    }

    pub(crate) async fn upsert_spawn_cleanup(&self, record: SpawnCleanupRecord) -> io::Result<()> {
        self.writer
            .run(move |outbox| outbox.upsert_spawn_cleanup(&record))
            .await
            .map_err(|_| redacted_error("spawn cleanup upsert task failed"))?
    }

    pub(crate) async fn delete_spawn_cleanup(&self, record: SpawnCleanupRecord) -> io::Result<()> {
        self.writer
            .run(move |outbox| outbox.delete_spawn_cleanup(&record))
            .await
            .map_err(|_| redacted_error("spawn cleanup delete task failed"))?
    }

    #[cfg(test)]
    pub(crate) async fn replace_spawn_cleanups(
        &self,
        records: Vec<SpawnCleanupRecord>,
    ) -> io::Result<()> {
        self.writer
            .run(move |outbox| outbox.replace_spawn_cleanups(&records))
            .await
            .map_err(|_| redacted_error("spawn cleanup persistence task failed"))?
    }

    pub(crate) async fn pending_spawn_cleanups(&self) -> io::Result<Vec<SpawnCleanupRecord>> {
        self.writer
            .run(move |outbox| outbox.pending_spawn_cleanups())
            .await
            .map_err(|_| redacted_error("spawn cleanup recovery task failed"))?
    }

    pub(crate) async fn upsert_worktree_cleanup(
        &self,
        record: WorktreeCleanupRecord,
    ) -> io::Result<()> {
        self.writer
            .run(move |outbox| outbox.upsert_worktree_cleanup(&record))
            .await
            .map_err(|_| redacted_error("worktree cleanup upsert task failed"))?
    }

    /// Delete `Completed` worktree cleanup records last written before
    /// `cutoff`, returning the records removed. See
    /// [`DurableSignalOutbox::prune_completed_worktree_cleanups`].
    pub(crate) async fn prune_completed_worktree_cleanups(
        &self,
        cutoff: std::time::SystemTime,
    ) -> io::Result<Vec<WorktreeCleanupRecord>> {
        self.writer
            .run(move |outbox| outbox.prune_completed_worktree_cleanups(cutoff))
            .await
            .map_err(|_| redacted_error("worktree cleanup prune task failed"))?
    }

    pub(crate) async fn pending_worktree_cleanups(&self) -> io::Result<Vec<WorktreeCleanupRecord>> {
        self.writer
            .run(move |outbox| outbox.pending_worktree_cleanups())
            .await
            .map_err(|_| redacted_error("worktree cleanup recovery task failed"))?
    }

    #[allow(dead_code)]
    pub(crate) async fn prepare_exited_agent(
        &self,
        record: ExitedAgentRecord,
        signal: impl Into<crate::types::SignalEmission>,
    ) -> io::Result<ExitedAgentRecord> {
        let signal = signal.into();
        self.writer
            .run(move |outbox| outbox.prepare_exited_agent(record, signal))
            .await
            .map_err(|_| redacted_error("exited agent preparation task failed"))?
    }

    #[allow(dead_code)]
    pub(crate) async fn publish_exited_agent(
        &self,
        record: &ExitedAgentRecord,
    ) -> io::Result<ExitedAgentRecord> {
        let record = record.clone();
        let persisted_tx = self.persisted_tx.clone();
        let published = self
            .writer
            .run(move |outbox| {
                let published = outbox.publish_exited_agent(&record)?;
                persisted_tx.send_replace(outbox.meta.next);
                Ok::<_, io::Error>(published)
            })
            .await
            .map_err(|_| redacted_error("exited agent publication task failed"))??;
        if let Some(ordinal) = published.ordinal {
            self.record_committed(exited_agent_key(&published), ordinal);
        }
        Ok(published)
    }

    pub(crate) async fn pending_exited_agents(&self) -> io::Result<Vec<ExitedAgentRecord>> {
        self.writer
            .run(move |outbox| outbox.pending_exited_agents())
            .await
            .map_err(|_| redacted_error("exited agent recovery task failed"))
    }

    pub(crate) async fn update_exited_agent(
        &self,
        record: ExitedAgentRecord,
    ) -> io::Result<ExitedAgentRecord> {
        self.writer
            .run(move |outbox| outbox.update_exited_agent(record))
            .await
            .map_err(|_| redacted_error("exited agent update task failed"))?
    }

    pub(crate) async fn persist_export_cleanup(&self, export_id: &str) -> io::Result<Uuid> {
        let export_id = export_id.to_owned();
        let producers = self.export_producers.clone();
        self.writer
            .run(move |outbox| {
                let token = outbox.persist_export_cleanup(&export_id)?;
                producers
                    .lock()
                    .map_err(|_| redacted_error("export producer lock poisoned"))?
                    .insert(
                        export_id,
                        (
                            token,
                            std::time::Instant::now()
                                + std::time::Duration::from_millis(EXPORT_LEASE_MS),
                        ),
                    );
                Ok(token)
            })
            .await
            .map_err(|_| redacted_error("export cleanup persistence task failed"))?
    }

    pub(crate) async fn complete_export_cleanup(
        &self,
        export_id: &str,
        owner_token: Uuid,
    ) -> io::Result<bool> {
        let export_id = export_id.to_owned();
        let producers = self.export_producers.clone();
        self.writer
            .run(move |outbox| {
                let completed = outbox.complete_export_cleanup(&export_id, owner_token)?;
                if completed {
                    producers
                        .lock()
                        .map_err(|_| redacted_error("export producer lock poisoned"))?
                        .remove(export_id.as_str());
                }
                Ok(completed)
            })
            .await
            .map_err(|_| redacted_error("export cleanup completion task failed"))?
    }

    pub(crate) async fn claim_export_cleanups(
        &self,
        now_ms: u64,
    ) -> io::Result<Vec<ExportCleanupClaim>> {
        let producers = self.export_producers.clone();
        self.writer
            .run(move |outbox| {
                let active = producers
                    .lock()
                    .map_err(|_| redacted_error("export producer lock poisoned"))?
                    .iter()
                    .filter(|(_, (_, until))| *until > std::time::Instant::now())
                    .map(|(id, (token, _))| (id.clone(), *token))
                    .collect::<HashMap<_, _>>();
                outbox.claim_export_cleanups(now_ms, &active)
            })
            .await
            .map_err(|_| redacted_error("export cleanup claim task failed"))?
    }

    #[cfg(test)]
    pub(crate) async fn pending_export_cleanups(&self) -> io::Result<Vec<String>> {
        self.writer
            .run(move |outbox| outbox.pending_export_cleanups())
            .await
            .map_err(|_| redacted_error("export cleanup recovery task failed"))?
    }
    /// Open and recover the durable outbox without occupying an async worker.
    ///
    /// Recovery deliberately lives inside the blocking closure: canonical path
    /// checks, descriptor-relative directory traversal, record validation,
    /// quarantine cleanup, and the final metadata fsync can all take meaningful
    /// time for a full retained outbox.
    ///
    /// The Codex home is passed in rather than resolved here: it is the live
    /// agent store, named once at the binary entry point and threaded down. A
    /// test that reached `$CODEX_HOME`/`$HOME` through this path would rewrite
    /// the readiness records a runtime on the same host is reading — see the
    /// test-only `open` below.
    pub(crate) async fn open_with_codex_home(
        workdir: &Path,
        runtime_id: &str,
        codex_home: PathBuf,
    ) -> io::Result<Self> {
        Self::open_with_codex_home_and_executor(
            workdir,
            runtime_id,
            codex_home,
            crate::blocking::short_executor().clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .await
    }

    pub(crate) async fn open_with_codex_home_and_executor(
        workdir: &Path,
        runtime_id: &str,
        codex_home: PathBuf,
        executor: crate::blocking::BlockingExecutor,
        #[cfg(feature = "test-support")] guard: Option<Arc<dyn Send + Sync>>,
    ) -> io::Result<Self> {
        Self::open_for_runtime(
            workdir,
            runtime_id,
            codex_home,
            None,
            executor,
            #[cfg(feature = "test-support")]
            guard,
        )
        .await
    }

    pub(crate) async fn open_for_runtime(
        workdir: &Path,
        runtime_id: &str,
        codex_home: PathBuf,
        records: Option<ConversationRecords>,
        executor: crate::blocking::BlockingExecutor,
        #[cfg(feature = "test-support")] guard: Option<Arc<dyn Send + Sync>>,
    ) -> io::Result<Self> {
        Self::open_with_recovery_gate(
            workdir,
            runtime_id,
            codex_home,
            records,
            executor,
            #[cfg(feature = "test-support")]
            guard,
            #[cfg(test)]
            None,
        )
        .await
    }

    pub(crate) async fn retry_conversation_import(
        &self,
        records: ConversationRecords,
    ) -> io::Result<()> {
        self.writer
            .run(move |outbox| outbox.import_conversations(&records, Vec::new(), false))
            .await
            .map_err(|_| redacted_error("conversation recovery task failed"))?
    }

    async fn open_with_recovery_gate(
        workdir: &Path,
        runtime_id: &str,
        codex_home: PathBuf,
        records: Option<ConversationRecords>,
        executor: crate::blocking::BlockingExecutor,
        #[cfg(feature = "test-support")] guard: Option<Arc<dyn Send + Sync>>,
        #[cfg(test)] recovery_gate: Option<Arc<crate::blocking::DelayGate>>,
    ) -> io::Result<Self> {
        let workdir = workdir.to_path_buf();
        let runtime_id = runtime_id.to_owned();
        #[cfg(feature = "test-support")]
        let recovery_guard = guard.clone();
        let outbox = executor
            .run(move || {
                // The accepted job retains fixture storage through cancellation.
                #[cfg(feature = "test-support")]
                let _guard = recovery_guard;
                DurableSignalOutbox::open_with_recovery_gate(
                    &workdir,
                    &runtime_id,
                    codex_home,
                    records.as_ref(),
                    #[cfg(test)]
                    recovery_gate,
                )
            })
            .await
            .map_err(|_| redacted_error("durable signal outbox recovery failed"))??;
        let (persisted_tx, _) = watch::channel(outbox.meta.next);
        let agent_tasks = outbox.agent_tasks.clone();
        let (capacity_tx, _) = watch::channel(0);
        let (acked_tx, _) = watch::channel(outbox.meta.head);
        #[cfg(test)]
        let outbox = Arc::new(Mutex::new(outbox));
        #[cfg(test)]
        let writer = DiskWriter::new(
            outbox.clone(),
            acked_tx.clone(),
            persisted_tx.clone(),
            #[cfg(feature = "test-support")]
            guard,
        )?;
        #[cfg(not(test))]
        let writer = DiskWriter::new(
            outbox,
            acked_tx.clone(),
            persisted_tx.clone(),
            #[cfg(feature = "test-support")]
            guard,
        )?;
        Ok(Self {
            #[cfg(test)]
            outbox,
            writer,
            #[cfg(feature = "test-support")]
            persist_gate: None,
            #[cfg(test)]
            fetch_hook: std::sync::OnceLock::new(),
            capacity_tx,
            persisted_tx,
            acked_tx,
            export_producers: Arc::new(Mutex::new(HashMap::new())),
            agent_tasks,
            telemetry: std::sync::OnceLock::new(),
        })
    }

    /// Record the task `agent_id` belongs to, durably, before the agent emits
    /// anything. An agent never changes task, so a repeat is answered from
    /// memory.
    pub(crate) async fn register_agent_task(
        &self,
        agent_id: &str,
        task_id: &str,
    ) -> io::Result<()> {
        if !valid_task_id(task_id) {
            return Err(redacted_error("invalid agent task id"));
        }
        if read_agent_tasks(&self.agent_tasks)
            .get(agent_id)
            .is_some_and(|known| known == task_id)
        {
            return Ok(());
        }
        let (agent_id, task_id) = (agent_id.to_owned(), task_id.to_owned());
        self.writer
            .run(move |outbox| outbox.register_agent_task(agent_id, task_id))
            .await
            .map_err(|_| redacted_error("durable signal outbox writer failed"))?
    }

    pub(crate) fn agent_has_task(&self, agent_id: &str, task_id: &str) -> bool {
        read_agent_tasks(&self.agent_tasks)
            .get(agent_id)
            .is_some_and(|known| known == task_id)
    }

    /// The live agent → task mapping shared with the writer.
    pub(crate) fn agent_tasks(&self) -> AgentTasks {
        self.agent_tasks.clone()
    }

    /// Test-only convenience: the Codex home sits inside the caller's workdir,
    /// which is a tempdir in every test. `cargo test` runs inside a runtime
    /// pod, where the process HOME is the live agent store, so a test build
    /// resolves no Codex home from the environment at all.
    #[cfg(test)]
    pub(crate) async fn open(workdir: &Path, runtime_id: &str) -> io::Result<Self> {
        let codex_home = workdir.join(TEST_CODEX_HOME);
        Self::open_with_codex_home(workdir, runtime_id, codex_home).await
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<u64> {
        self.persisted_tx.subscribe()
    }

    /// The ordinal the next appended signal will get. Every signal persisted
    /// so far sits below it.
    pub(crate) fn persisted_next(&self) -> u64 {
        *self.persisted_tx.borrow()
    }

    /// Resolve once every entry below `ordinal` has been acknowledged by the
    /// control plane, which sends `signalAck` only after the handler's
    /// transaction committed. Never resolves while the socket is down; callers
    /// bound it with a timeout.
    pub(crate) async fn wait_acked_through(&self, ordinal: u64) {
        let mut acked = self.acked_tx.subscribe();
        let _ = acked.wait_for(|head| *head >= ordinal).await;
    }

    pub(crate) async fn wait_agent_acked_below(
        &self,
        agent: &str,
        barrier: u64,
        observed: impl FnOnce(FlushWaitSnapshot) + Send + 'static,
    ) -> io::Result<()> {
        let mut mutations = self.writer.mutations.subscribe();
        let agent = agent.to_owned();
        let initial_agent = agent.clone();
        let mut done = self
            .writer
            .run(move |outbox| {
                let done = outbox.agent_acked_below(&initial_agent, barrier);
                let snapshot = outbox.flush_wait_snapshot(
                    &initial_agent,
                    barrier,
                    crate::types::emission_time_ms(),
                );
                // The writer owns the snapshot even if the waiter is cancelled
                // before polling this query's reply.
                observed(snapshot);
                done
            })
            .await
            .map_err(|_| redacted_error("agent ACK query failed"))?;
        while !done {
            mutations
                .changed()
                .await
                .map_err(|_| redacted_error("agent ACK notifier closed"))?;
            let agent = agent.clone();
            done = self
                .writer
                .run(move |outbox| outbox.agent_acked_below(&agent, barrier))
                .await
                .map_err(|_| redacted_error("agent ACK query failed"))?;
        }
        Ok(())
    }

    pub(crate) async fn delivery_stats(&self) -> io::Result<OutboxDeliveryStats> {
        self.writer
            .run(|outbox| outbox.delivery_stats(crate::types::emission_time_ms()))
            .await
            .map_err(|_| redacted_error("outbox delivery stats query failed"))
    }

    pub(crate) async fn persist(&self, signal: Signal) -> io::Result<StampedSignal> {
        self.persist_emission(signal.into()).await
    }

    /// Attempt one durable append without waiting for ACKs to free retention
    /// capacity. The writer still owns admission and fsync.
    pub(crate) async fn persist_if_capacity(
        &self,
        signal: Signal,
    ) -> io::Result<Option<StampedSignal>> {
        self.persist_emission_if_capacity(signal.into(), None).await
    }

    /// Cancel only admission when the producer stops. The accepted append
    /// still owns its FIFO turn and publishes its fsync result.
    pub(crate) async fn persist_emission_if_capacity(
        &self,
        emission: crate::types::SignalEmission,
        stop: Option<&tokio_util::sync::CancellationToken>,
    ) -> io::Result<Option<StampedSignal>> {
        Ok(self
            .persist_emission_with_capacity(emission, false, stop)
            .await?
            .map(|persisted| persisted.stamped))
    }

    /// Persist one signal and return the FIFO ordinal it was written at.
    #[cfg_attr(not(test), allow(dead_code))]
    /// Consecutive persists that queue behind each other share one directory
    /// fsync on the writer.
    pub(crate) async fn persist_with_ordinal(&self, signal: Signal) -> io::Result<PersistedSignal> {
        self.persist_emission_with_ordinal(signal.into()).await
    }

    pub(crate) async fn persist_emission(
        &self,
        emission: crate::types::SignalEmission,
    ) -> io::Result<StampedSignal> {
        Ok(self.persist_emission_with_ordinal(emission).await?.stamped)
    }

    pub(crate) async fn persist_until_removal(
        &self,
        emission: crate::types::SignalEmission,
        removal: &tokio_util::sync::CancellationToken,
    ) -> io::Result<bool> {
        Ok(self
            .persist_emission_with_capacity(emission, true, Some(removal))
            .await?
            .is_some())
    }

    async fn persist_emission_with_ordinal(
        &self,
        emission: crate::types::SignalEmission,
    ) -> io::Result<PersistedSignal> {
        self.persist_emission_with_capacity(emission, true, None)
            .await?
            .ok_or_else(|| redacted_error("durable signal outbox capacity exhausted"))
    }

    async fn persist_emission_with_capacity(
        &self,
        emission: crate::types::SignalEmission,
        wait_for_capacity: bool,
        stop: Option<&tokio_util::sync::CancellationToken>,
    ) -> io::Result<Option<PersistedSignal>> {
        let crate::types::SignalEmission { signal, emitted_at } = emission;
        if matches!(signal, Signal::AdapterCatalogUpdated { .. }) {
            return Err(redacted_error("catalog updates are non-durable"));
        }
        // Serialize once with placeholder identity/order to compute a
        // conservative record size without allocating either while blocked.
        let stream_class = signal.projection_stream_class();
        let estimate_order = match stream_class {
            ProjectionStreamClass::OrderedState => Some(StateStreamOrder {
                stream_epoch: Uuid::nil(),
                state_sequence: MAX_SAFE_INTEGER,
            }),
            ProjectionStreamClass::SignalIdOnly => None,
        };
        let estimate = redacted_to_vec(
            &wire::signal_to_wire(&signal, estimate_order)
                .into_envelope(Uuid::nil())
                .with_delivery_metadata(emitted_at, Some(MAX_SAFE_INTEGER)),
        )
        .map_err(|_| redacted_error("durable signal serialization failed"))?
        .len() as u64;
        if estimate > MAX_ENTRY_BYTES || estimate > MAX_RETAINED_BYTES {
            return Err(redacted_error("durable signal exceeds outbox record limit"));
        }

        let mut capacity_rx = self.capacity_tx.subscribe();
        loop {
            let (reply, persisted) = oneshot::channel();
            let request = DiskRequest::Append(Box::new(AppendRequest {
                signal: signal.clone(),
                emitted_at,
                stream_class,
                estimate,
                span: tracing::Span::current(),
                #[cfg(feature = "test-support")]
                gate: self.persist_gate.clone(),
                reply,
            }));
            match stop.filter(|_| !wait_for_capacity) {
                Some(stop) => tokio::select! {
                    biased;
                    _ = stop.cancelled() => return Ok(None),
                    _ = self.writer.tx.send(request) => {}
                },
                None => self.writer.submit(request).await,
            }
            let persisted = persisted
                .await
                .map_err(|_| redacted_error("durable signal outbox writer failed"))??;
            if let Some(persisted) = persisted {
                if let Some(buffer) = self.telemetry.get() {
                    buffer.record_durable(&persisted.stamped.signal, persisted.ordinal);
                }
                return Ok(Some(persisted));
            }
            if !wait_for_capacity {
                return Ok(None);
            }

            // A watch generation makes the capacity wait cancellation-safe and
            // closes the check-to-wait race without occupying a Tokio worker.
            let capacity = capacity_rx.changed();
            match stop {
                Some(stop) => tokio::select! {
                    biased;
                    _ = stop.cancelled() => return Ok(None),
                    result = capacity => result,
                },
                None => capacity.await,
            }
            .map_err(|_| redacted_error("durable signal capacity notifier closed"))?;
        }
    }

    /// FIFO boundary after all writer requests accepted before this call.
    pub(crate) async fn publication_barrier(&self) -> io::Result<u64> {
        self.writer
            .run(|outbox| outbox.meta.next)
            .await
            .map_err(|_| redacted_error("durable signal publication barrier failed"))
    }

    pub(crate) async fn stream_barrier(&self) -> io::Result<(Uuid, u64)> {
        self.writer
            .run(move |outbox| Ok((outbox.stream_epoch(), outbox.high_water())))
            .await
            .map_err(|_| redacted_error("durable signal outbox reader failed"))?
    }

    #[cfg(test)]
    pub(crate) async fn pending(&self) -> io::Result<Option<PendingSignal>> {
        Ok(self.pending_after(None, 1).await?.pop())
    }

    /// Up to `max` FIFO entries after `after` (from the head when `None`), in
    /// ordinal order. Stops before the lowest ordinal an Owned/Prepared exit
    /// reservation holds, so no entry overtakes an unpublished terminal fact.
    #[cfg(test)]
    pub(crate) async fn pending_after(
        &self,
        after: Option<u64>,
        max: usize,
    ) -> io::Result<Vec<PendingSignal>> {
        let capacity_tx = self.capacity_tx.clone();
        self.writer
            .run(move |outbox| {
                let before = outbox.entry_count;
                let pending = outbox.pending_after(after, max);
                if outbox.entry_count < before {
                    capacity_tx.send_modify(|generation| {
                        *generation = generation.wrapping_add(1);
                    });
                }
                pending
            })
            .await
            .map_err(|_| redacted_error("durable signal outbox reader failed"))?
    }

    /// One fair fetch past the session window, see
    /// `DurableSignalOutbox::pending_window`.
    pub(crate) async fn pending_window(
        &self,
        in_window: Vec<(u64, Option<String>)>,
        room: usize,
        share: usize,
    ) -> io::Result<PendingWindow> {
        let capacity_tx = self.capacity_tx.clone();
        let result = self
            .writer
            .run(move |outbox| {
                let before = outbox.entry_count;
                let pending = outbox.pending_window(&in_window, room, share);
                if outbox.entry_count < before {
                    capacity_tx.send_modify(|generation| {
                        *generation = generation.wrapping_add(1);
                    });
                }
                pending
            })
            .await
            .map_err(|_| redacted_error("durable signal outbox reader failed"))?;
        #[cfg(test)]
        if let Some(hook) = self.fetch_hook.get() {
            let fetched = result.as_ref().map_or(0, |window| window.entries.len());
            let (release, released) = oneshot::channel();
            if hook.send((fetched, release)).is_ok() {
                let _ = released.await;
            }
        }
        result
    }

    #[cfg(test)]
    pub(crate) async fn acknowledge(
        &self,
        pending: &PendingSignal,
        signal_id: Uuid,
    ) -> io::Result<bool> {
        self.acknowledge_with_completion(pending, signal_id, || {})
            .await
    }

    #[cfg(test)]
    /// The writer owns the completion once it accepts the ACK request.
    /// Completion runs after durable ACK progress even if its caller disconnects.
    pub(crate) fn acknowledge_with_completion(
        &self,
        pending: &PendingSignal,
        signal_id: Uuid,
        completion: impl FnOnce() + Send + 'static,
    ) -> impl std::future::Future<Output = io::Result<bool>> + Send + 'static {
        let capacity_tx = self.capacity_tx.clone();
        let pending = pending.clone();
        let request = self.writer.request(move |outbox| {
            let acknowledged = outbox.acknowledge(&pending, signal_id)?;
            if acknowledged {
                capacity_tx.send_modify(|generation| {
                    *generation = generation.wrapping_add(1);
                });
                completion();
            }
            Ok::<_, io::Error>(acknowledged)
        });
        async move {
            request
                .await
                .map_err(|_| redacted_error("durable signal outbox writer failed"))?
        }
    }

    /// Acknowledge any set of `(signal_id, ordinal)` pairs in one writer job:
    /// matching entries are removed wherever they sit in the FIFO, unknown or
    /// already-removed pairs are ignored. The writer owns `completion` once it
    /// accepts the request and calls it with the entries it removed, after
    /// they are durable, even if the caller stopped waiting. A failed batch
    /// calls it with an empty slice.
    pub(crate) fn acknowledge_batch(
        &self,
        acks: Vec<(Uuid, u64)>,
        completion: impl FnOnce(&[AckedSignal]) + Send + 'static,
    ) -> impl std::future::Future<Output = io::Result<Vec<AckedSignal>>> + Send + 'static {
        self.release_batch(acks, Vec::new(), completion)
    }

    /// `acknowledge_batch` where some of the released pairs were rejected by
    /// the control plane. A rejected entry leaves the FIFO exactly like an
    /// acknowledged one, but its file moves into quarantine with a reason
    /// sidecar instead of being unlinked. Every pair in `rejected` must also
    /// be in `acks`.
    pub(crate) fn release_batch(
        &self,
        acks: Vec<(Uuid, u64)>,
        rejected: Vec<RejectedSignal>,
        completion: impl FnOnce(&[AckedSignal]) + Send + 'static,
    ) -> impl std::future::Future<Output = io::Result<Vec<AckedSignal>>> + Send + 'static {
        let capacity_tx = self.capacity_tx.clone();
        let request = self.writer.request(move |outbox| {
            let acknowledged = outbox.release_batch(&acks, &rejected);
            match &acknowledged {
                Ok(removed) => {
                    if !removed.is_empty() {
                        capacity_tx.send_modify(|generation| {
                            *generation = generation.wrapping_add(1);
                        });
                    }
                    completion(removed);
                }
                Err(_) => completion(&[]),
            }
            acknowledged
        });
        async move {
            request
                .await
                .map_err(|_| redacted_error("durable signal outbox writer failed"))?
        }
    }

    /// The exited-agent record of one exact execution, from the writer's
    /// in-memory index.
    pub(crate) async fn exited_agent(
        &self,
        key: ExitedAgentKey,
    ) -> io::Result<Option<ExitedAgentRecord>> {
        self.writer
            .run(move |outbox| outbox.exited.records.get(&key).cloned())
            .await
            .map_err(|_| redacted_error("exited agent lookup task failed"))
    }

    /// The record whose `superseded` set holds this exact key, if any.
    pub(crate) async fn superseding_exited_agent(
        &self,
        key: ExitedAgentKey,
    ) -> io::Result<Option<ExitedAgentRecord>> {
        self.writer
            .run(move |outbox| outbox.exited.superseding(&key).cloned())
            .await
            .map_err(|_| redacted_error("exited agent lookup task failed"))
    }

    /// Directory listings and full exited-record copies the writer thread has
    /// made since this store opened.
    #[cfg(test)]
    pub(crate) async fn writer_scan_counters_for_test(&self) -> (usize, usize) {
        self.writer
            .run(|_| {
                (
                    DIRECTORY_SCANS.with(std::cell::Cell::get),
                    EXITED_COLLECTION_COPIES.with(std::cell::Cell::get),
                )
            })
            .await
            .unwrap()
    }

    #[cfg(test)]
    pub(crate) async fn pause_writer_for_test(&self, gate: Arc<crate::blocking::DelayGate>) {
        self.writer.run(move |_| gate.wait()).await.unwrap();
    }

    #[cfg(test)]
    pub(crate) fn queued_requests_for_test(&self) -> usize {
        self.writer.tx.max_capacity() - self.writer.tx.capacity()
    }

    #[cfg(test)]
    pub(crate) fn pending_count(&self) -> io::Result<usize> {
        Ok(self.lock()?.entry_count)
    }

    #[cfg(test)]
    pub(crate) fn force_count_quota_full(&self) -> io::Result<()> {
        self.lock()?.entry_count = MAX_ENTRIES;
        Ok(())
    }

    #[cfg(test)]
    fn lock(&self) -> io::Result<std::sync::MutexGuard<'_, DurableSignalOutbox>> {
        self.outbox
            .lock()
            .map_err(|_| redacted_error("durable signal outbox lock poisoned"))
    }
}

/// A disk-backed, private FIFO. All file operations are relative to held
/// directory descriptors, so replacing a path component after open cannot
/// redirect reads/writes. Regular files are opened with `O_NOFOLLOW`.
#[derive(Debug)]
pub(super) struct DurableSignalOutbox {
    dir: OwnedFd,
    quarantine: OwnedFd,
    meta: OutboxMeta,
    entry_count: usize,
    retained_bytes: u64,
    quarantine_state: QuarantineState,
    entries: BTreeMap<u64, EntryInfo>,
    /// Retained entries and Owned/Prepared exit reservations by agent.
    pending_by_agent: HashMap<String, BTreeSet<u64>>,
    /// Retained entries of no agent. Boxed, like `exited`, so the outbox
    /// itself stays a few descriptors and counters.
    #[allow(clippy::box_collection)]
    agentless: Box<BTreeSet<u64>>,
    mutation_generation: u64,
    /// Every exited-agent record on disk. Built at open; every write and
    /// unlink of a record goes through it. Boxed, like `codex`, so the
    /// outbox itself stays a few descriptors and counters.
    exited: Box<ExitedIndex>,
    /// Every Codex candidate and marker on disk, maintained the same way.
    codex: Box<CodexIndex>,
    codex_home: OwnedFd,
    conversations: Option<ConversationRecords>,
    conversation_copies: BTreeSet<String>,
    logged_bad_copies: BTreeSet<String>,
    #[cfg(test)]
    fail_conversation_copy_read: bool,
    agent_tasks: AgentTasks,
    #[cfg(test)]
    fail_after_codex_candidate_fsync: bool,
    #[cfg(test)]
    fail_after_codex_marker_fsync: bool,
    /// Fail the group commit when it writes the entry at this batch position.
    #[cfg(test)]
    fail_append_write_at: Option<usize>,
    /// Fail the group commit's directory fsync.
    #[cfg(test)]
    fail_append_dir_sync: bool,
    #[cfg(test)]
    pending_lookup_budget: Option<usize>,
    #[cfg(test)]
    pending_lookups: usize,
}

#[derive(Clone, Debug)]
struct EntryInfo {
    bytes: u64,
    signal_id: Uuid,
    agent_id: Option<String>,
    emitted_at: Option<u64>,
}

impl EntryInfo {
    fn from_json(bytes: u64, signal_id: Uuid, json: &str) -> Self {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Probe {
            emitted_at: Option<u64>,
            signal: AgentProbe,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct AgentProbe {
            agent_id: Option<String>,
        }
        let probe: Probe = serde_json::from_str(json).expect("validated durable envelope");
        Self {
            bytes,
            signal_id,
            agent_id: probe.signal.agent_id,
            emitted_at: probe.emitted_at,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct OutboxDeliveryStats {
    pub next: u64,
    pub head: u64,
    pub entry_count: usize,
    pub oldest_unacked_age_ms: Option<u64>,
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct FlushWaitSnapshot {
    pub head: u64,
    pub barrier: u64,
    pub pending_below_barrier: usize,
    pub own_pending: usize,
    pub other_pending: usize,
    pub other_agents: usize,
    pub exit_blockers: usize,
    pub oldest_pending_age_ms: Option<u64>,
}

#[derive(Debug, Default)]
struct ExitedIndex {
    retained: BTreeMap<String, ExitedAgentKey>,
    sidecars: retention::Sidecars,
    records: HashMap<ExitedAgentKey, ExitedAgentRecord>,
    by_agent: HashMap<String, BTreeSet<ExitedAgentKey>>,
    /// Ordinals stamped into Owned/Prepared records. No entry at or above the
    /// lowest one is delivered before that record publishes.
    reserved: BTreeSet<u64>,
    /// PublishedPendingAck records by the signal their ACK carries.
    pending_ack: HashMap<(Uuid, u64), ExitedAgentKey>,
}

impl ExitedIndex {
    fn reserved_ordinal(record: &ExitedAgentRecord) -> Option<u64> {
        matches!(
            record.phase,
            ExitedAgentPhase::Owned | ExitedAgentPhase::Prepared
        )
        .then_some(record.ordinal)
        .flatten()
    }

    fn pending_ack_signal(record: &ExitedAgentRecord) -> Option<(Uuid, u64)> {
        (record.phase == ExitedAgentPhase::PublishedPendingAck)
            .then_some(record.signal_id.zip(record.ordinal))
            .flatten()
    }

    fn insert(&mut self, record: ExitedAgentRecord) {
        let key = exited_agent_key(&record);
        self.remove(&key);
        if retention::eligible(&record) {
            self.retained
                .insert(format!("w:{}", record.signal_id.unwrap()), key.clone());
        }
        if let Some(ordinal) = Self::reserved_ordinal(&record) {
            self.reserved.insert(ordinal);
        }
        if let Some(signal) = Self::pending_ack_signal(&record) {
            self.pending_ack.insert(signal, key.clone());
        }
        self.by_agent
            .entry(key.0.clone())
            .or_default()
            .insert(key.clone());
        self.records.insert(key, record);
    }

    fn remove(&mut self, key: &ExitedAgentKey) -> Option<ExitedAgentRecord> {
        let record = self.records.remove(key)?;
        if retention::eligible(&record) {
            self.retained
                .remove(&format!("w:{}", record.signal_id.unwrap()));
        }
        if let Some(ordinal) = Self::reserved_ordinal(&record) {
            self.reserved.remove(&ordinal);
        }
        if let Some(signal) = Self::pending_ack_signal(&record) {
            if self.pending_ack.get(&signal) == Some(key) {
                self.pending_ack.remove(&signal);
            }
        }
        if let Some(keys) = self.by_agent.get_mut(&key.0) {
            keys.remove(key);
            if keys.is_empty() {
                self.by_agent.remove(&key.0);
            }
        }
        Some(record)
    }

    fn superseding(&self, key: &ExitedAgentKey) -> Option<&ExitedAgentRecord> {
        let execution = (key.1, key.2);
        self.by_agent
            .get(&key.0)
            .into_iter()
            .flatten()
            .filter_map(|candidate| self.records.get(candidate))
            .find(|record| record.superseded.contains(&execution))
    }

    fn min_reserved(&self) -> Option<u64> {
        self.reserved.first().copied()
    }

    fn max_ordinal(&self) -> Option<u64> {
        self.records
            .values()
            .filter_map(|record| record.ordinal)
            .max()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum CodexRecordName {
    Candidate(String),
    Marker(String),
}

#[derive(Debug, Default)]
struct CodexIndex {
    candidates: HashMap<String, CodexSessionCandidate>,
    markers: HashMap<String, CodexMaterializationMarker>,
    /// Candidates and markers by the signal their ACK carries.
    by_signal: HashMap<(Uuid, u64), CodexRecordName>,
    /// Candidate names per (agent, execution generation).
    by_generation: BTreeMap<(String, u64), BTreeSet<String>>,
}

impl CodexIndex {
    fn insert_candidate(&mut self, record: CodexSessionCandidate) {
        let name = codex_candidate_name(
            &record.agent_id,
            record.execution_generation,
            &record.session_id,
        );
        self.remove_candidate(&name);
        self.by_signal.insert(
            (record.signal_id, record.ordinal),
            CodexRecordName::Candidate(name.clone()),
        );
        self.by_generation
            .entry((record.agent_id.clone(), record.execution_generation))
            .or_default()
            .insert(name.clone());
        self.candidates.insert(name, record);
    }

    fn remove_candidate(&mut self, name: &str) -> Option<CodexSessionCandidate> {
        let record = self.candidates.remove(name)?;
        let signal = (record.signal_id, record.ordinal);
        if self.by_signal.get(&signal) == Some(&CodexRecordName::Candidate(name.to_owned())) {
            self.by_signal.remove(&signal);
        }
        let generation = (record.agent_id.clone(), record.execution_generation);
        if let Some(names) = self.by_generation.get_mut(&generation) {
            names.remove(name);
            if names.is_empty() {
                self.by_generation.remove(&generation);
            }
        }
        Some(record)
    }

    fn insert_marker(&mut self, record: CodexMaterializationMarker) {
        let name = codex_marker_name(
            &record.agent_id,
            record.execution_generation,
            &record.session_id,
        );
        self.remove_marker(&name);
        self.by_signal.insert(
            (record.signal_id, record.ordinal),
            CodexRecordName::Marker(name.clone()),
        );
        self.markers.insert(name, record);
    }

    fn remove_marker(&mut self, name: &str) -> Option<CodexMaterializationMarker> {
        let record = self.markers.remove(name)?;
        let signal = (record.signal_id, record.ordinal);
        if self.by_signal.get(&signal) == Some(&CodexRecordName::Marker(name.to_owned())) {
            self.by_signal.remove(&signal);
        }
        Some(record)
    }

    fn candidates_of(&self, agent_id: &str, generation: u64) -> Vec<CodexSessionCandidate> {
        self.by_generation
            .get(&(agent_id.to_owned(), generation))
            .into_iter()
            .flatten()
            .filter_map(|name| self.candidates.get(name).cloned())
            .collect()
    }

    /// Names of the agent's candidates below `generation`.
    fn candidates_before(&self, agent_id: &str, generation: u64) -> Vec<String> {
        self.by_generation
            .range((agent_id.to_owned(), 0)..(agent_id.to_owned(), generation))
            .flat_map(|(_, names)| names.iter().cloned())
            .collect()
    }

    fn max_ordinal(&self) -> Option<u64> {
        self.candidates
            .values()
            .map(|record| record.ordinal)
            .chain(self.markers.values().map(|record| record.ordinal))
            .max()
    }
}

impl DurableSignalOutbox {
    fn codex_metadata_dir(&self, create: bool) -> io::Result<Option<OwnedFd>> {
        let unc = match unix_fs::openat(
            &self.codex_home,
            ".unc",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(dir) => dir,
            Err(rustix::io::Errno::NOENT) if !create => return Ok(None),
            Err(rustix::io::Errno::NOENT) => {
                ensure_private_directory(&self.codex_home, OsStr::new(".unc"))?
            }
            Err(error) => return Err(os_error(error)),
        };
        let readiness = match unix_fs::openat(
            &unc,
            CODEX_METADATA_DIR,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(dir) => dir,
            Err(rustix::io::Errno::NOENT) if !create => return Ok(None),
            Err(rustix::io::Errno::NOENT) => {
                ensure_private_directory(&unc, OsStr::new(CODEX_METADATA_DIR))?
            }
            Err(error) => return Err(os_error(error)),
        };
        Ok(Some(readiness))
    }

    fn read_codex_candidate(dir: &OwnedFd, name: &str) -> io::Result<CodexSessionCandidate> {
        let (bytes, _) = read_regular_file(dir, name, MAX_CODEX_METADATA_BYTES)?;
        let mut record: CodexSessionCandidate = serde_json::from_slice(&bytes)
            .map_err(|_| redacted_error("codex session candidate is malformed"))?;
        if !valid_codex_candidate(&record) {
            return Err(redacted_error("codex session candidate is malformed"));
        }
        if upgrade_codex_envelope_json(&mut record.envelope_json)? {
            let bytes = redacted_to_vec(&record)
                .map_err(|_| redacted_error("codex session candidate serialization failed"))?;
            write_atomic(dir, name, &bytes, true)?;
            sync_dir(dir)?;
        }
        Ok(record)
    }

    fn write_codex_candidate(dir: &OwnedFd, record: &CodexSessionCandidate) -> io::Result<()> {
        if !valid_codex_candidate(record) {
            return Err(redacted_error("invalid codex session candidate"));
        }
        let name = codex_candidate_name(
            &record.agent_id,
            record.execution_generation,
            &record.session_id,
        );
        let bytes = redacted_to_vec(record)
            .map_err(|_| redacted_error("codex session candidate serialization failed"))?;
        write_atomic(dir, &name, &bytes, true)?;
        sync_dir(dir)
    }

    fn read_codex_marker(dir: &OwnedFd, name: &str) -> io::Result<CodexMaterializationMarker> {
        let (bytes, _) = read_regular_file(dir, name, MAX_CODEX_METADATA_BYTES)?;
        let mut record: CodexMaterializationMarker = serde_json::from_slice(&bytes)
            .map_err(|_| redacted_error("codex materialization marker is malformed"))?;
        if !valid_codex_marker(&record) {
            return Err(redacted_error("codex materialization marker is malformed"));
        }
        if upgrade_codex_envelope_json(&mut record.envelope_json)? {
            let bytes = redacted_to_vec(&record)
                .map_err(|_| redacted_error("codex materialization marker serialization failed"))?;
            write_atomic(dir, name, &bytes, true)?;
            sync_dir(dir)?;
        }
        Ok(record)
    }

    fn write_codex_marker(dir: &OwnedFd, record: &CodexMaterializationMarker) -> io::Result<()> {
        if !valid_codex_marker(record) {
            return Err(redacted_error("invalid codex materialization marker"));
        }
        let name = codex_marker_name(
            &record.agent_id,
            record.execution_generation,
            &record.session_id,
        );
        let bytes = redacted_to_vec(record)
            .map_err(|_| redacted_error("codex materialization marker serialization failed"))?;
        write_atomic(dir, &name, &bytes, true)?;
        sync_dir(dir)
    }

    /// Write a candidate and record it in the index.
    fn prune_codex_candidates(
        &mut self,
        agent_id: &str,
        newest_generation: u64,
    ) -> io::Result<usize> {
        let newest = self
            .exited
            .by_agent
            .get(agent_id)
            .into_iter()
            .flatten()
            .filter_map(|(_, generation, _)| *generation)
            .fold(newest_generation, u64::max);
        let stale = self
            .codex
            .candidates_before(agent_id, newest)
            .into_iter()
            .filter(|name| {
                self.codex.candidates.get(name).is_some_and(|candidate| {
                    candidate.phase == CodexPublicationPhase::AckObserved && candidate.materialized
                })
            })
            .collect::<Vec<_>>();
        if stale.is_empty() {
            return Ok(0);
        }
        let Some(dir) = self.codex_metadata_dir(false)? else {
            return Ok(0);
        };
        for name in &stale {
            match unlink_name(&dir, name) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            self.codex.remove_candidate(name);
        }
        sync_dir(&dir)?;
        Ok(stale.len())
    }

    fn retire_removed_agent_codex_records(&mut self, agent: &str) -> io::Result<()> {
        let Some(dir) = self.codex_metadata_dir(false)? else {
            return Ok(());
        };
        let candidates: Vec<_> = self
            .codex
            .candidates
            .iter()
            .filter(|(_, c)| c.agent_id == agent)
            .map(|(name, c)| (name.clone(), c.clone()))
            .collect();
        let markers: Vec<_> = self
            .codex
            .markers
            .iter()
            .filter(|(_, m)| m.agent_id == agent)
            .map(|(name, m)| (name.clone(), m.clone()))
            .collect();
        for (name, candidate) in candidates {
            self.repair_codex_candidate(&dir, candidate)?;
            match unlink_name(&dir, &name) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            self.codex.remove_candidate(&name);
        }
        for (name, marker) in markers {
            self.repair_codex_marker(&dir, marker)?;
            match unlink_name(&dir, &name) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            self.codex.remove_marker(&name);
        }
        sync_dir(&dir)
    }

    fn store_codex_candidate(
        &mut self,
        dir: &OwnedFd,
        record: &CodexSessionCandidate,
    ) -> io::Result<()> {
        Self::write_codex_candidate(dir, record)?;
        self.codex.insert_candidate(record.clone());
        Ok(())
    }

    /// Write a marker and record it in the index.
    fn store_codex_marker(
        &mut self,
        dir: &OwnedFd,
        record: &CodexMaterializationMarker,
    ) -> io::Result<()> {
        Self::write_codex_marker(dir, record)?;
        self.codex.insert_marker(record.clone());
        Ok(())
    }

    fn reserve_signal(
        &mut self,
        signal: &Signal,
        emitted_at: u64,
    ) -> io::Result<(Uuid, u64, String)> {
        let signal_id = Uuid::new_v4();
        let ordinal = self.meta.next;
        if ordinal >= MAX_SAFE_INTEGER {
            return Err(redacted_error("durable signal outbox ordinal exhausted"));
        }
        let envelope = wire::signal_to_wire(signal, None)
            .into_envelope(signal_id)
            .with_delivery_metadata(emitted_at, Some(ordinal));
        let json = redacted_to_string(&envelope)
            .map_err(|_| redacted_error("durable signal serialization failed"))?;
        if json.len() as u64 > MAX_ENTRY_BYTES || !self.has_capacity_for(json.len() as u64) {
            return Err(redacted_error("durable signal outbox capacity exhausted"));
        }
        Ok((signal_id, ordinal, json))
    }

    fn commit_reserved_signal(
        &mut self,
        ordinal: u64,
        signal_id: Uuid,
        json: &str,
    ) -> io::Result<()> {
        self.meta.next = self.meta.next.max(ordinal.saturating_add(1));
        let name = entry_name(ordinal);
        match read_regular_file(&self.dir, &name, MAX_ENTRY_BYTES) {
            Ok((bytes, _)) if bytes == json.as_bytes() => {}
            Ok(_) => return Err(redacted_error("durable FIFO slot is occupied")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                write_atomic(&self.dir, &name, json.as_bytes(), false)?;
                sync_dir(&self.dir)?;
            }
            Err(error) => return Err(error),
        }
        self.insert_entry(
            ordinal,
            EntryInfo::from_json(json.len() as u64, signal_id, json),
        );
        self.meta.head = self.compute_head();
        self.persist_meta()
    }

    fn publish_codex_candidate(
        &mut self,
        emission: crate::types::SignalEmission,
        rollout_relative: String,
    ) -> io::Result<CodexSessionCandidate> {
        let crate::types::SignalEmission { signal, emitted_at } = emission;
        let Signal::SessionStarted {
            ref agent_id,
            execution_generation: Some(execution_generation),
            spawn_incarnation_id: Some(origin_spawn_incarnation_id),
            ref session_id,
            ref replaces_session_id,
            resumable: false,
        } = signal
        else {
            return Err(redacted_error(
                "codex candidate requires provisional SessionStarted",
            ));
        };
        if !valid_codex_relative(&rollout_relative) {
            return Err(redacted_error(
                "codex rollout path is outside the default home",
            ));
        }
        let dir = self
            .codex_metadata_dir(true)?
            .ok_or_else(|| redacted_error("codex metadata directory is unavailable"))?;
        let name = codex_candidate_name(&agent_id.0, execution_generation, session_id);
        if let Some(candidate) = self.codex.candidates.get(&name).cloned() {
            if candidate.agent_id != agent_id.0
                || candidate.execution_generation != execution_generation
                || candidate.session_id != *session_id
                || candidate.rollout_relative != rollout_relative
                || replaces_session_id.as_ref().is_some_and(|replacement| {
                    candidate.replaces_session_id.as_ref() != Some(replacement)
                })
            {
                return Err(redacted_error("codex session candidate identity changed"));
            }
            self.repair_codex_candidate(&dir, candidate.clone())?;
            return Ok(candidate);
        }
        let (signal_id, ordinal, envelope_json) = self.reserve_signal(&signal, emitted_at)?;
        let mut candidate = CodexSessionCandidate {
            version: 1,
            agent_id: agent_id.0.clone(),
            execution_generation,
            session_id: session_id.clone(),
            origin_spawn_incarnation_id,
            rollout_relative,
            replaces_session_id: replaces_session_id.clone(),
            phase: CodexPublicationPhase::Prepared,
            signal_id,
            ordinal,
            envelope_json,
            materialized: false,
        };
        self.store_codex_candidate(&dir, &candidate)?;
        #[cfg(test)]
        if self.fail_after_codex_candidate_fsync {
            return Err(redacted_error("injected crash after candidate fsync"));
        }
        self.commit_reserved_signal(ordinal, signal_id, &candidate.envelope_json)?;
        candidate.phase = CodexPublicationPhase::PublishedPendingAck;
        self.store_codex_candidate(&dir, &candidate)?;
        Ok(candidate)
    }

    fn codex_candidate(
        &self,
        agent_id: &str,
        execution_generation: u64,
        session_id: &str,
    ) -> io::Result<Option<CodexSessionCandidate>> {
        let name = codex_candidate_name(agent_id, execution_generation, session_id);
        Ok(self.codex.candidates.get(&name).cloned())
    }

    fn codex_marker_exists(&self, candidate: &CodexSessionCandidate) -> io::Result<bool> {
        let name = codex_marker_name(
            &candidate.agent_id,
            candidate.execution_generation,
            &candidate.session_id,
        );
        Ok(self.codex.markers.get(&name).is_some_and(|marker| {
            marker.agent_id == candidate.agent_id
                && marker.execution_generation == candidate.execution_generation
                && marker.session_id == candidate.session_id
                && marker.rollout_relative == candidate.rollout_relative
        }))
    }

    /// Returns whether a new SessionResumable was published, and the ordinal
    /// of the SessionResumable entry committed by this call, new or repaired.
    fn promote_codex_candidate(
        &mut self,
        expected: &CodexSessionCandidate,
        emitted_at: u64,
    ) -> io::Result<(bool, Option<u64>)> {
        let dir = self
            .codex_metadata_dir(true)?
            .ok_or_else(|| redacted_error("codex metadata directory is unavailable"))?;
        let candidate = self
            .codex_candidate(
                &expected.agent_id,
                expected.execution_generation,
                &expected.session_id,
            )?
            .ok_or_else(|| redacted_error("codex session candidate is missing"))?;
        if let Some(records) = &self.conversations {
            records.codex_resumable(&candidate.agent_id, &candidate.session_id)?;
        }
        if candidate.materialized {
            return Ok((false, None));
        }
        let name = codex_marker_name(
            &candidate.agent_id,
            candidate.execution_generation,
            &candidate.session_id,
        );
        if let Some(marker) = self.codex.markers.get(&name).cloned() {
            let committed =
                (marker.phase != CodexPublicationPhase::AckObserved).then_some(marker.ordinal);
            self.repair_codex_marker(&dir, marker)?;
            return Ok((false, committed));
        }
        let signal = Signal::SessionResumable {
            agent_id: crate::types::AgentId(candidate.agent_id.clone()),
            execution_generation: Some(candidate.execution_generation),
            spawn_incarnation_id: Some(candidate.origin_spawn_incarnation_id),
            session_id: candidate.session_id.clone(),
        };
        let (signal_id, ordinal, envelope_json) = self.reserve_signal(&signal, emitted_at)?;
        let mut marker = CodexMaterializationMarker {
            version: 1,
            agent_id: candidate.agent_id,
            execution_generation: candidate.execution_generation,
            session_id: candidate.session_id,
            origin_spawn_incarnation_id: candidate.origin_spawn_incarnation_id,
            rollout_relative: candidate.rollout_relative,
            phase: CodexPublicationPhase::Prepared,
            signal_id,
            ordinal,
            envelope_json,
        };
        self.store_codex_marker(&dir, &marker)?;
        #[cfg(test)]
        if self.fail_after_codex_marker_fsync {
            return Err(redacted_error("injected crash after marker fsync"));
        }
        self.commit_reserved_signal(ordinal, signal_id, &marker.envelope_json)?;
        marker.phase = CodexPublicationPhase::PublishedPendingAck;
        self.store_codex_marker(&dir, &marker)?;
        Ok((true, Some(ordinal)))
    }

    fn repair_codex_candidate(
        &mut self,
        dir: &OwnedFd,
        mut candidate: CodexSessionCandidate,
    ) -> io::Result<()> {
        if candidate.phase != CodexPublicationPhase::AckObserved {
            self.commit_reserved_signal(
                candidate.ordinal,
                candidate.signal_id,
                &candidate.envelope_json,
            )?;
            if candidate.phase == CodexPublicationPhase::Prepared {
                candidate.phase = CodexPublicationPhase::PublishedPendingAck;
                self.store_codex_candidate(dir, &candidate)?;
            }
        }
        Ok(())
    }

    fn repair_codex_marker(
        &mut self,
        dir: &OwnedFd,
        mut marker: CodexMaterializationMarker,
    ) -> io::Result<()> {
        if marker.phase != CodexPublicationPhase::AckObserved {
            self.commit_reserved_signal(marker.ordinal, marker.signal_id, &marker.envelope_json)?;
            if marker.phase == CodexPublicationPhase::Prepared {
                marker.phase = CodexPublicationPhase::PublishedPendingAck;
                self.store_codex_marker(dir, &marker)?;
            }
        }
        Ok(())
    }

    /// Open-time load of the Codex readiness directory into the index. This
    /// is the only listing of that directory. Records that do not validate
    /// are moved to the directory's own quarantine (it may sit on another
    /// filesystem than the outbox), so one bad file never blocks startup:
    ///
    /// - a malformed candidate loses only its readiness proof;
    /// - a malformed marker leaves its candidate, and readiness falls back to
    ///   the rollout file (a resent SessionResumable is idempotent);
    /// - a valid marker without its candidate is unlinked once ACKed, and
    ///   otherwise keeps its committed entry.
    fn load_codex_index(&mut self) -> io::Result<()> {
        let Some(dir) = self.codex_metadata_dir(false)? else {
            return Ok(());
        };
        let quarantine = ensure_private_directory(&dir, OsStr::new(QUARANTINE_DIR))?;
        let mut diagnostics = RecoveryDiagnostics::default();
        let mut state = bound_existing_quarantine(&quarantine, &mut diagnostics)?;
        Self::recover_codex_partials(&dir, &quarantine, &mut state, &mut diagnostics)?;
        let mut names = Vec::new();
        visit_directory_names(&dir, |name| {
            names.push(name);
            Ok(())
        })?;
        let mut markers = Vec::new();
        for name in names {
            let Some(name_str) = name.to_str() else {
                quarantine_name(&dir, &quarantine, &name, &mut state, &mut diagnostics)?;
                continue;
            };
            if name_str.starts_with(CODEX_CANDIDATE_PREFIX) {
                match Self::read_codex_candidate(&dir, name_str) {
                    Ok(record)
                        if codex_candidate_name(
                            &record.agent_id,
                            record.execution_generation,
                            &record.session_id,
                        ) == name_str =>
                    {
                        self.codex.insert_candidate(record);
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Ok(_) | Err(_) => {
                        quarantine_name(&dir, &quarantine, &name, &mut state, &mut diagnostics)?
                    }
                }
            } else if name_str.starts_with(CODEX_MARKER_PREFIX) {
                match Self::read_codex_marker(&dir, name_str) {
                    Ok(record)
                        if codex_marker_name(
                            &record.agent_id,
                            record.execution_generation,
                            &record.session_id,
                        ) == name_str =>
                    {
                        markers.push(record);
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Ok(_) | Err(_) => {
                        quarantine_name(&dir, &quarantine, &name, &mut state, &mut diagnostics)?
                    }
                }
            }
        }
        for marker in markers {
            let candidate = codex_candidate_name(
                &marker.agent_id,
                marker.execution_generation,
                &marker.session_id,
            );
            if marker.phase == CodexPublicationPhase::AckObserved
                && !self.codex.candidates.contains_key(&candidate)
            {
                let name = codex_marker_name(
                    &marker.agent_id,
                    marker.execution_generation,
                    &marker.session_id,
                );
                match unlink_name(&dir, &name) {
                    Ok(()) => sync_dir(&dir)?,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                diagnostics.discarded = diagnostics.discarded.saturating_add(1);
                continue;
            }
            self.codex.insert_marker(marker);
        }
        if diagnostics.any() {
            tracing::warn!(
                recovered = diagnostics.recovered,
                quarantined = diagnostics.quarantined,
                discarded = diagnostics.discarded,
                evicted = diagnostics.evicted,
                "codex readiness recovery set aside unusable records"
            );
        }
        Ok(())
    }

    fn repair_codex_publications(&mut self) -> io::Result<()> {
        if self.codex.candidates.is_empty() && self.codex.markers.is_empty() {
            return Ok(());
        }
        let dir = self
            .codex_metadata_dir(false)?
            .ok_or_else(|| redacted_error("codex metadata directory is unavailable"))?;
        let candidates = self.codex.candidates.values().cloned().collect::<Vec<_>>();
        let markers = self.codex.markers.values().cloned().collect::<Vec<_>>();
        for candidate in candidates {
            self.repair_codex_candidate(&dir, candidate)?;
        }
        for marker in markers {
            self.repair_codex_marker(&dir, marker)?;
        }
        Ok(())
    }

    /// Finish or set aside interrupted atomic writes. A partial that does not
    /// decode, or that disagrees with a finished record of the same identity,
    /// is quarantined.
    fn recover_codex_partials(
        dir: &OwnedFd,
        quarantine: &OwnedFd,
        state: &mut QuarantineState,
        diagnostics: &mut RecoveryDiagnostics,
    ) -> io::Result<()> {
        let mut names = Vec::new();
        visit_directory_names(dir, |name| {
            if name.as_bytes().starts_with(b".partial-") {
                names.push(name);
            }
            Ok(())
        })?;
        for partial in names {
            let Some(partial_str) = partial.to_str() else {
                quarantine_name(dir, quarantine, &partial, state, diagnostics)?;
                continue;
            };
            let bytes = match read_regular_file(dir, partial_str, MAX_CODEX_METADATA_BYTES) {
                Ok((bytes, _)) => bytes,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(_) => {
                    quarantine_name(dir, quarantine, &partial, state, diagnostics)?;
                    continue;
                }
            };
            let final_name = if let Ok(candidate) =
                serde_json::from_slice::<CodexSessionCandidate>(&bytes)
            {
                valid_codex_candidate(&candidate).then(|| {
                    codex_candidate_name(
                        &candidate.agent_id,
                        candidate.execution_generation,
                        &candidate.session_id,
                    )
                })
            } else if let Ok(marker) = serde_json::from_slice::<CodexMaterializationMarker>(&bytes)
            {
                valid_codex_marker(&marker).then(|| {
                    codex_marker_name(
                        &marker.agent_id,
                        marker.execution_generation,
                        &marker.session_id,
                    )
                })
            } else {
                None
            };
            let Some(final_name) = final_name else {
                quarantine_name(dir, quarantine, &partial, state, diagnostics)?;
                continue;
            };
            match read_regular_file(dir, &final_name, MAX_CODEX_METADATA_BYTES) {
                Ok((existing, _)) if existing == bytes => {}
                Ok(_) => {
                    quarantine_name(dir, quarantine, &partial, state, diagnostics)?;
                    continue;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    write_atomic(dir, &final_name, &bytes, false)?;
                    diagnostics.recovered = diagnostics.recovered.saturating_add(1);
                }
                Err(_) => {
                    quarantine_name(dir, quarantine, &partial, state, diagnostics)?;
                    continue;
                }
            }
            unlink_name(dir, &partial)?;
            sync_dir(dir)?;
        }
        Ok(())
    }

    fn exited_record(&self, record: &ExitedAgentRecord) -> io::Result<ExitedAgentRecord> {
        exited_agent_name(record)?;
        self.exited
            .records
            .get(&exited_agent_key(record))
            .cloned()
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))
    }

    /// Write one record (file fsync, no directory fsync) and index it.
    fn stage_exited_agent(&mut self, record: &ExitedAgentRecord) -> io::Result<()> {
        if !valid_exited_agent_record(record) {
            return Err(redacted_error("invalid exited agent metadata"));
        }
        let name = exited_agent_name(record)?;
        let bytes = redacted_to_vec(record)
            .map_err(|_| redacted_error("exited agent serialization failed"))?;
        if bytes.len() as u64 > MAX_EXITED_AGENT_BYTES {
            return Err(redacted_error("exited agent metadata exceeds size limit"));
        }
        write_atomic(&self.dir, &name, &bytes, true)?;
        let previous = self
            .exited
            .records
            .get(&exited_agent_key(record))
            .and_then(ExitedIndex::reserved_ordinal);
        self.exited.insert(record.clone());
        if let Some(ordinal) = previous {
            self.forget_pending_ordinal(&record.agent_id, ordinal);
        }
        if let Some(ordinal) = ExitedIndex::reserved_ordinal(record) {
            self.pending_by_agent
                .entry(record.agent_id.clone())
                .or_default()
                .insert(ordinal);
        }
        self.mutation_generation = self.mutation_generation.wrapping_add(1);
        Ok(())
    }

    fn write_exited_agent(&mut self, record: &ExitedAgentRecord) -> io::Result<()> {
        self.stage_exited_agent(record)?;
        sync_dir(&self.dir)
    }

    /// Unlink one record and drop it from the index.
    fn delete_exited_agent(&mut self, record: &ExitedAgentRecord) -> io::Result<()> {
        self.preserve_deleted_session(record)?;
        let name = exited_agent_name(record)?;
        match unlink_name(&self.dir, &name) {
            Ok(()) => sync_dir(&self.dir)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        self.exited.remove(&exited_agent_key(record));
        if let Some(ordinal) = record.ordinal {
            self.forget_pending_ordinal(&record.agent_id, ordinal);
        }
        self.mutation_generation = self.mutation_generation.wrapping_add(1);
        self.forget_cleanup(record.signal_id)
    }

    fn admit_discard(&self, record: &ExitedAgentRecord) -> io::Result<()> {
        if record.bare_repo.is_none() && !record.review_reservation {
            return Ok(());
        }
        match self.exited.sidecars.session_journal.review_for_cleanup(
            &record.agent_id,
            record.execution_generation,
            record.spawn_incarnation_id,
        )? {
            Some(proof)
                if record.worktree.as_ref() != Some(&proof.workspace)
                    || !record.bare_repo.as_ref().is_some_and(|bare| {
                        bare == &proof.bare
                            || (bare.target_inode == 0
                                && Some(proof.execution.key.generation)
                                    == record.execution_generation
                                && Some(proof.execution.key.incarnation)
                                    == record.spawn_incarnation_id
                                && bare
                                    == &DurableRelativePath {
                                        target_device: 0,
                                        target_inode: 0,
                                        ..proof.bare.clone()
                                    })
                    }) =>
            {
                Err(redacted_error("review checkout cleanup identity changed"))
            }
            None if record.review_reservation => {
                Err(redacted_error("review reservation lacks checkout proof"))
            }
            _ => Ok(()),
        }
    }

    #[allow(dead_code)]
    fn prepare_exited_agent(
        &mut self,
        mut record: ExitedAgentRecord,
        emission: crate::types::SignalEmission,
    ) -> io::Result<ExitedAgentRecord> {
        let crate::types::SignalEmission { signal, emitted_at } = emission;
        // Publish the terminal even on refusal. The explicit Stop will
        // receive the same refusal on conversion without a Pending fence.
        if !record.keep_worktree && self.admit_discard(&record).is_err() {
            record.keep_worktree = true;
            record.worktree_disposition = ExitedAgentDisposition::Retained;
        }
        if let Ok(mut existing) = self.exited_record(&record) {
            if existing.terminal_kind != record.terminal_kind {
                return Err(redacted_error("exited agent terminal identity changed"));
            }
            let keep = existing.keep_worktree
                && (record.keep_worktree || self.admit_discard(&existing).is_err());
            if existing.keep_worktree != keep {
                existing.keep_worktree = keep;
                existing.worktree_disposition = ExitedAgentDisposition::Pending;
                self.write_exited_agent(&existing)?;
            }
            return Ok(existing);
        }
        if record.phase != ExitedAgentPhase::Owned || !valid_exited_agent_record(&record) {
            return Err(redacted_error("invalid owned exited agent metadata"));
        }
        match (&record.terminal_kind, &signal) {
            (ExitedAgentTerminalKind::AgentExited, Signal::AgentExited { .. })
            | (ExitedAgentTerminalKind::SpawnFailed, Signal::SpawnFailed { .. }) => {}
            _ => return Err(redacted_error("exited agent terminal kind mismatch")),
        }

        let state_sequence = self
            .meta
            .state_sequence_high_water
            .checked_add(1)
            .filter(|value| *value <= MAX_SAFE_INTEGER)
            .ok_or_else(|| redacted_error("runtime state sequence exhausted"))?;
        let ordinal = self.meta.next;
        if ordinal >= MAX_SAFE_INTEGER {
            return Err(redacted_error("durable signal outbox ordinal exhausted"));
        }
        let signal_id = Uuid::new_v4();
        let stream_epoch = self.meta.stream_epoch;
        let envelope = wire::signal_to_wire(
            &signal,
            Some(StateStreamOrder {
                stream_epoch,
                state_sequence,
            }),
        )
        .into_envelope(signal_id)
        .with_delivery_metadata(emitted_at, Some(ordinal));
        let envelope_json = redacted_to_string(&envelope)
            .map_err(|_| redacted_error("exited agent envelope serialization failed"))?;
        // An exact terminal releases local execution ownership even when
        // ordinary signals have no capacity. Its durable record is limited
        // to one terminal per execution and still subject to the size cap.
        if envelope_json.len() as u64 > MAX_ENTRY_BYTES {
            return Err(redacted_error("exited agent envelope exceeds record limit"));
        }
        record.signal_id = Some(signal_id);
        record.stream_epoch = Some(stream_epoch);
        record.state_sequence = Some(state_sequence);
        record.ordinal = Some(ordinal);
        record.envelope_json = Some(envelope_json);
        // The first fsync already contains the final signal identity and
        // payload. Startup can therefore finish an Owned cut without
        // allocating either value again.
        self.write_exited_agent(&record)?;

        // Reserve the signal's exact FIFO slot and state order.
        self.meta.next = ordinal + 1;
        self.meta.state_sequence_high_water = state_sequence;
        self.meta.head = self.compute_head();
        self.persist_meta()?;
        record.phase = ExitedAgentPhase::Prepared;
        self.write_exited_agent(&record)?;
        Ok(record)
    }

    #[allow(dead_code)]
    fn publish_exited_agent(
        &mut self,
        expected: &ExitedAgentRecord,
    ) -> io::Result<ExitedAgentRecord> {
        let mut record = self.exited_record(expected)?;
        if record.signal_id != expected.signal_id
            || record.ordinal != expected.ordinal
            || (record.envelope_json.is_some() && record.envelope_json != expected.envelope_json)
        {
            return Err(redacted_error("exited agent publication identity changed"));
        }
        if record.phase == ExitedAgentPhase::Prepared {
            self.install_exited_envelope(&record)?;
            record.phase = ExitedAgentPhase::PublishedPendingAck;
            self.write_exited_agent(&record)?;
        }
        Ok(record)
    }

    fn install_exited_envelope(&mut self, record: &ExitedAgentRecord) -> io::Result<()> {
        let ordinal = record
            .ordinal
            .ok_or_else(|| redacted_error("exited agent ordinal missing"))?;
        let signal_id = record
            .signal_id
            .ok_or_else(|| redacted_error("exited agent signal id missing"))?;
        let json = record
            .envelope_json
            .as_deref()
            .ok_or_else(|| redacted_error("exited agent envelope missing"))?;
        let name = entry_name(ordinal);
        match read_regular_file(&self.dir, &name, MAX_ENTRY_BYTES) {
            Ok((bytes, _)) if bytes == json.as_bytes() => {}
            Ok(_) => return Err(redacted_error("exited agent FIFO slot is occupied")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                write_atomic(&self.dir, &name, json.as_bytes(), false)?;
                sync_dir(&self.dir)?;
            }
            Err(error) => return Err(error),
        }
        self.insert_entry(
            ordinal,
            EntryInfo::from_json(json.len() as u64, signal_id, json),
        );
        self.meta.next = self.meta.next.max(ordinal.saturating_add(1));
        self.meta.state_sequence_high_water = self
            .meta
            .state_sequence_high_water
            .max(record.state_sequence.unwrap_or(0));
        self.meta.head = self.compute_head();
        self.persist_meta()
    }

    fn pending_exited_agents(&self) -> Vec<ExitedAgentRecord> {
        #[cfg(test)]
        EXITED_COLLECTION_COPIES.with(|copies| copies.set(copies.get() + 1));
        self.exited.records.values().cloned().collect()
    }

    fn update_exited_agent(
        &mut self,
        requested: ExitedAgentRecord,
    ) -> io::Result<ExitedAgentRecord> {
        let mut current = self.exited_record(&requested)?;
        if current.signal_id != requested.signal_id
            || current.ordinal != requested.ordinal
            || current.terminal_kind != requested.terminal_kind
        {
            return Err(redacted_error("exited agent update identity changed"));
        }
        // A Pending discard fences every subsequent spawn. Check the key
        // in the same writer turn so a stale Stop cannot strand that fence.
        if current.keep_worktree
            && !requested.keep_worktree
            && requested.worktree_disposition == ExitedAgentDisposition::Pending
        {
            self.admit_discard(&current)?;
        }
        current.physical_cleanup_complete |= requested.physical_cleanup_complete;
        current.keep_worktree &= requested.keep_worktree;
        if !current.keep_worktree
            && current.worktree_disposition == ExitedAgentDisposition::Retained
        {
            current.worktree_disposition = ExitedAgentDisposition::Pending;
        }
        if current.service_disposition == ExitedAgentDisposition::Pending {
            current.service_disposition = requested.service_disposition;
        }
        if current.worktree_disposition == ExitedAgentDisposition::Pending
            && (current.keep_worktree
                || requested.worktree_disposition != ExitedAgentDisposition::Retained)
        {
            current.worktree_disposition = requested.worktree_disposition;
        }
        if current.service_disposition != ExitedAgentDisposition::Pending
            && matches!(
                current.phase,
                ExitedAgentPhase::AckObserved
                    | ExitedAgentPhase::ServicesCleaned
                    | ExitedAgentPhase::Retained
            )
        {
            current.phase = if current.service_disposition == ExitedAgentDisposition::Cleaned {
                ExitedAgentPhase::ServicesCleaned
            } else {
                ExitedAgentPhase::Retained
            };
        }
        if current.phase.is_acknowledged()
            && current.service_disposition == ExitedAgentDisposition::Cleaned
        {
            // The CP has the signal and no service remains; only the identity
            // and the paths are needed from here on.
            current.envelope_json = None;
        }
        self.write_exited_agent(&current)?;
        if current.service_disposition != ExitedAgentDisposition::Pending
            && current.worktree_disposition.worktree_settled()
            && matches!(
                current.phase,
                ExitedAgentPhase::ServicesCleaned | ExitedAgentPhase::Retained
            )
        {
            current.phase = ExitedAgentPhase::Deleted;
            self.write_exited_agent(&current)?;
            self.delete_exited_agent(&current)?;
        }
        Ok(current)
    }

    fn upsert_spawn_cleanup(&self, record: &SpawnCleanupRecord) -> io::Result<()> {
        let name = spawn_cleanup_name(record)?;
        let bytes = redacted_to_vec(record)
            .map_err(|_| redacted_error("spawn cleanup serialization failed"))?;
        write_atomic(&self.dir, &name, &bytes, true)?;
        sync_dir(&self.dir)
    }

    fn delete_spawn_cleanup(&self, record: &SpawnCleanupRecord) -> io::Result<()> {
        let name = spawn_cleanup_name(record)?;
        match unlink_name(&self.dir, &name) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        sync_dir(&self.dir)
    }

    #[cfg(test)]
    fn replace_spawn_cleanups(&self, records: &[SpawnCleanupRecord]) -> io::Result<()> {
        let mut retained = std::collections::HashSet::new();
        for record in records {
            let name = spawn_cleanup_name(record)?;
            let bytes = redacted_to_vec(record)
                .map_err(|_| redacted_error("spawn cleanup serialization failed"))?;
            if bytes.len() as u64 > MAX_SPAWN_CLEANUP_BYTES {
                return Err(redacted_error("spawn cleanup metadata exceeds size limit"));
            }
            write_atomic(&self.dir, &name, &bytes, true)?;
            retained.insert(name);
        }
        visit_directory_names(&self.dir, |name| {
            let Some(name) = name.to_str() else {
                return Ok(());
            };
            if name.starts_with(SPAWN_CLEANUP_PREFIX) && !retained.contains(name) {
                unlink_name(&self.dir, name)?;
            }
            Ok(())
        })?;
        sync_dir(&self.dir)
    }

    fn pending_spawn_cleanups(&self) -> io::Result<Vec<SpawnCleanupRecord>> {
        let mut records = Vec::new();
        visit_directory_names(&self.dir, |name| {
            let Some(name) = name.to_str() else {
                return Ok(());
            };
            let Some(identity) = spawn_cleanup_from_name(name) else {
                return Ok(());
            };
            let payload = read_regular_file(&self.dir, name, MAX_SPAWN_CLEANUP_BYTES)
                .ok()
                .and_then(|(bytes, _)| serde_json::from_slice::<SpawnCleanupRecord>(&bytes).ok());
            let record = payload
                .filter(|record| {
                    valid_spawn_cleanup_record(record)
                        && record.agent_id == identity.agent_id
                        && record.execution_generation == identity.execution_generation
                        && record.spawn_incarnation_id == identity.spawn_incarnation_id
                        && record.worktree_relative == identity.worktree_relative
                        && record.bare_relative == identity.bare_relative
                        && record.root_device == identity.root_device
                        && record.root_inode == identity.root_inode
                        && record.workspace_device == identity.workspace_device
                        && record.workspace_inode == identity.workspace_inode
                })
                .unwrap_or(identity);
            records.push(record);
            Ok(())
        })?;
        Ok(records)
    }

    fn upsert_worktree_cleanup(&self, record: &WorktreeCleanupRecord) -> io::Result<()> {
        let name = worktree_cleanup_name(record)?;
        let bytes = redacted_to_vec(record)
            .map_err(|_| redacted_error("worktree cleanup serialization failed"))?;
        if bytes.len() as u64 > MAX_WORKTREE_CLEANUP_BYTES {
            return Err(redacted_error(
                "worktree cleanup metadata exceeds size limit",
            ));
        }
        write_atomic(&self.dir, &name, &bytes, true)?;
        sync_dir(&self.dir)
    }

    /// A `Completed` record exists only so that a replay of its exact command
    /// succeeds without deleting anything. The control plane stops replaying
    /// long before `cutoff` (its runtime effects re-check the agent row before
    /// every dispatch and give up within a day), so older records are deleted.
    /// Every phase change rewrites the file, so its mtime is the completion
    /// time. Records in any other phase are evidence for unfinished work and
    /// are kept whatever their age.
    #[allow(clippy::unnecessary_cast)] // `st_mtime` is `time_t`, not `i64`, off Linux.
    fn prune_completed_worktree_cleanups(
        &self,
        cutoff: std::time::SystemTime,
    ) -> io::Result<Vec<WorktreeCleanupRecord>> {
        let cutoff = cutoff
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_secs() as i64)
            .unwrap_or(0);
        let mut expired = Vec::new();
        for record in self.pending_worktree_cleanups()? {
            if record.phase != WorktreeCleanupPhase::Completed {
                continue;
            }
            let name = worktree_cleanup_name(&record)?;
            let written = match unix_fs::statat(&self.dir, name.as_str(), AtFlags::SYMLINK_NOFOLLOW)
            {
                Ok(stat) => stat.st_mtime as i64,
                Err(rustix::io::Errno::NOENT) => continue,
                Err(error) => return Err(os_error(error)),
            };
            if written >= cutoff {
                continue;
            }
            match unlink_name(&self.dir, &name) {
                Ok(()) => expired.push(record),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if !expired.is_empty() {
            sync_dir(&self.dir)?;
        }
        Ok(expired)
    }

    fn pending_worktree_cleanups(&self) -> io::Result<Vec<WorktreeCleanupRecord>> {
        let mut records = Vec::new();
        visit_directory_names(&self.dir, |name| {
            let Some(name) = name.to_str() else {
                return Ok(());
            };
            if !name.starts_with(WORKTREE_CLEANUP_PREFIX)
                || !name.ends_with(WORKTREE_CLEANUP_SUFFIX)
            {
                return Ok(());
            }
            let Some(record) = read_regular_file(&self.dir, name, MAX_WORKTREE_CLEANUP_BYTES)
                .ok()
                .and_then(|(bytes, _)| serde_json::from_slice::<WorktreeCleanupRecord>(&bytes).ok())
                .filter(valid_worktree_cleanup_record)
                .filter(|record| {
                    worktree_cleanup_name(record).is_ok_and(|expected| expected == name)
                })
            else {
                return Ok(());
            };
            records.push(record);
            Ok(())
        })?;
        Ok(records)
    }

    fn export_cleanup_name(export_id: &str) -> io::Result<String> {
        if export_id.is_empty()
            || !export_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err(redacted_error("invalid export cleanup identity"));
        }
        Ok(format!(
            "{EXPORT_CLEANUP_PREFIX}{export_id}{EXPORT_CLEANUP_SUFFIX}"
        ))
    }

    fn persist_export_cleanup(&self, export_id: &str) -> io::Result<Uuid> {
        let name = Self::export_cleanup_name(export_id)?;
        let owner_token = Uuid::new_v4();
        let bytes = redacted_to_vec(&ExportCleanupRecord {
            version: 1,
            export_id: export_id.to_owned(),
            phase: ExportCleanupPhase::Planned,
            owner_token,
            lease_expires_ms: unix_time_ms().saturating_add(EXPORT_LEASE_MS),
        })
        .map_err(|_| redacted_error("export cleanup serialization failed"))?;
        write_atomic(&self.dir, &name, &bytes, true)?;
        sync_dir(&self.dir)?;
        Ok(owner_token)
    }

    fn advance_export_cleanup(
        &self,
        export_id: &str,
        owner_token: Uuid,
        phase: &str,
    ) -> io::Result<bool> {
        let name = Self::export_cleanup_name(export_id)?;
        let (bytes, _) = read_regular_file(&self.dir, &name, MAX_EXPORT_CLEANUP_BYTES)?;
        let mut record: ExportCleanupRecord = serde_json::from_slice(&bytes)
            .map_err(|_| redacted_error("export cleanup metadata is malformed"))?;
        if record.owner_token != owner_token {
            return Ok(false);
        }
        record.phase = match phase {
            "building" => ExportCleanupPhase::Building,
            "uploading" => ExportCleanupPhase::Uploading,
            "cleaning" | "cleanup-pending" => ExportCleanupPhase::CleanupPending,
            _ => return Err(redacted_error("invalid export cleanup phase")),
        };
        record.lease_expires_ms = unix_time_ms().saturating_add(EXPORT_LEASE_MS);
        let bytes = redacted_to_vec(&record)
            .map_err(|_| redacted_error("export cleanup serialization failed"))?;
        write_atomic(&self.dir, &name, &bytes, true)?;
        sync_dir(&self.dir)?;
        Ok(true)
    }

    fn renew_export_cleanup(&self, export_id: &str, owner_token: Uuid) -> io::Result<bool> {
        let name = Self::export_cleanup_name(export_id)?;
        let (bytes, _) = read_regular_file(&self.dir, &name, MAX_EXPORT_CLEANUP_BYTES)?;
        let mut record: ExportCleanupRecord = serde_json::from_slice(&bytes)
            .map_err(|_| redacted_error("export cleanup metadata is malformed"))?;
        if record.owner_token != owner_token {
            return Ok(false);
        }
        record.lease_expires_ms = unix_time_ms().saturating_add(EXPORT_LEASE_MS);
        let bytes = redacted_to_vec(&record)
            .map_err(|_| redacted_error("export cleanup serialization failed"))?;
        write_atomic(&self.dir, &name, &bytes, true)?;
        sync_dir(&self.dir)?;
        Ok(true)
    }

    fn complete_export_cleanup(&self, export_id: &str, owner_token: Uuid) -> io::Result<bool> {
        let name = Self::export_cleanup_name(export_id)?;
        let (bytes, _) = match read_regular_file(&self.dir, &name, MAX_EXPORT_CLEANUP_BYTES) {
            Ok(value) => value,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        let record: ExportCleanupRecord = serde_json::from_slice(&bytes)
            .map_err(|_| redacted_error("export cleanup metadata is malformed"))?;
        if record.owner_token != owner_token {
            return Ok(false);
        }
        match unlink_name(&self.dir, &name) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        sync_dir(&self.dir)?;
        Ok(true)
    }

    fn claim_export_cleanups(
        &self,
        now_ms: u64,
        active: &HashMap<String, Uuid>,
    ) -> io::Result<Vec<ExportCleanupClaim>> {
        let mut claims = Vec::new();
        visit_directory_names(&self.dir, |name| {
            let name = name.to_string_lossy();
            let Some(id) = export_cleanup_id_from_name(&name) else {
                return Ok(());
            };
            let (bytes, _) = read_regular_file(&self.dir, &name, MAX_EXPORT_CLEANUP_BYTES)?;
            let mut record: ExportCleanupRecord = serde_json::from_slice(&bytes)
                .map_err(|_| redacted_error("export cleanup metadata is malformed"))?;
            validate_export_cleanup_record(&record, id, now_ms)?;
            if active.get(id) == Some(&record.owner_token) {
                return Ok(());
            }
            let owner_token = Uuid::new_v4();
            record.owner_token = owner_token;
            record.phase = ExportCleanupPhase::Sweeping;
            record.lease_expires_ms = now_ms.saturating_add(EXPORT_LEASE_MS);
            let bytes = redacted_to_vec(&record)
                .map_err(|_| redacted_error("export cleanup serialization failed"))?;
            write_atomic(&self.dir, &name, &bytes, true)?;
            claims.push(ExportCleanupClaim {
                export_id: id.to_owned(),
                owner_token,
            });
            Ok(())
        })?;
        sync_dir(&self.dir)?;
        Ok(claims)
    }

    #[cfg(test)]
    fn pending_export_cleanups(&self) -> io::Result<Vec<String>> {
        let mut pending = Vec::new();
        visit_directory_names(&self.dir, |name| {
            let name = name.to_string_lossy();
            if let Some(id) = export_cleanup_id_from_name(&name) {
                let (bytes, _) = read_regular_file(&self.dir, &name, MAX_EXPORT_CLEANUP_BYTES)?;
                let record: ExportCleanupRecord = serde_json::from_slice(&bytes)
                    .map_err(|_| redacted_error("export cleanup metadata is malformed"))?;
                if record.version != 1 || record.export_id != id || record.owner_token.is_nil() {
                    return Err(redacted_error("export cleanup metadata is malformed"));
                }
                pending.push(id.to_owned());
            }
            Ok(())
        })?;
        Ok(pending)
    }
    /// Test-only: see `DurableSignalStore::open`. The Codex home is derived
    /// from the caller's tempdir workdir, never from the environment.
    #[cfg(test)]
    pub fn open(workdir: &Path, runtime_id: &str) -> io::Result<Self> {
        Self::open_with_codex_home(workdir, runtime_id, workdir.join(TEST_CODEX_HOME))
    }

    #[cfg(test)]
    fn open_with_codex_home(
        workdir: &Path,
        runtime_id: &str,
        codex_home: PathBuf,
    ) -> io::Result<Self> {
        Self::open_with_recovery_gate(
            workdir,
            runtime_id,
            codex_home,
            None,
            #[cfg(test)]
            None,
        )
    }

    fn open_with_recovery_gate(
        workdir: &Path,
        runtime_id: &str,
        codex_home: PathBuf,
        conversations: Option<&ConversationRecords>,
        #[cfg(test)] recovery_gate: Option<Arc<crate::blocking::DelayGate>>,
    ) -> io::Result<Self> {
        validate_runtime_id(runtime_id)?;
        fs::create_dir_all(&codex_home)
            .map_err(|_| redacted_error("default Codex home is unavailable"))?;
        let codex_home = fs::canonicalize(codex_home)
            .map_err(|_| redacted_error("default Codex home is unavailable"))?;
        let codex_home = open_directory(&codex_home)?;
        let canonical_workdir = fs::canonicalize(workdir)
            .map_err(|_| redacted_error("durable signal work directory is unavailable"))?;
        let workdir_fd = open_directory(&canonical_workdir)?;
        let unc_fd = ensure_private_directory(&workdir_fd, OsStr::new(".unc"))?;
        let root_fd = ensure_private_directory(&unc_fd, OsStr::new(OUTBOX_ROOT))?;
        let dir = ensure_private_directory(&root_fd, OsStr::new(runtime_id))?;
        let quarantine = ensure_private_directory(&dir, OsStr::new(QUARANTINE_DIR))?;

        // Defense in depth and an explicit containment invariant for operators:
        // descriptor-relative traversal above is authoritative, while this
        // canonical check catches unexpected mount/path topology at startup.
        let expected_path = canonical_workdir
            .join(".unc")
            .join(OUTBOX_ROOT)
            .join(runtime_id);
        let canonical_dir = fs::canonicalize(&expected_path)
            .map_err(|_| redacted_error("durable signal directory is unavailable"))?;
        if !canonical_dir.starts_with(&canonical_workdir) || canonical_dir != expected_path {
            return Err(redacted_error(
                "durable signal directory failed containment validation",
            ));
        }

        let mut recovery = RecoveryDiagnostics::default();
        let mut quarantine_state = bound_existing_quarantine(&quarantine, &mut recovery)?;
        let mut meta = match read_meta(&dir) {
            Ok(Some(meta)) if valid_meta(&meta) => meta,
            Ok(None) => fresh_meta(),
            Ok(Some(_)) | Err(_) => {
                quarantine_name(
                    &dir,
                    &quarantine,
                    META_FILE,
                    &mut quarantine_state,
                    &mut recovery,
                )?;
                fresh_meta()
            }
        };

        let mut min_ordinal = None;
        let mut max_ordinal = None;
        let mut recovered_high_water = meta.state_sequence_high_water;
        let mut entry_count = 0usize;
        let mut retained_bytes = 0u64;
        let mut entries = BTreeMap::new();
        // Telemetry travels in memory only. Never replay those kinds from
        // the durable FIFO, even if their envelopes are otherwise valid.
        let mut telemetry_unlinked = false;
        let mut exited_records = Vec::new();
        let mut conversation_claims = Vec::new();
        let mut conversation_copies = BTreeSet::new();
        let mut sidecars = retention::Sidecars::default();
        let mut agent_tasks = HashMap::new();

        visit_directory_names(&dir, |name| {
            let Some(name_str) = name.to_str() else {
                quarantine_name(
                    &dir,
                    &quarantine,
                    &name,
                    &mut quarantine_state,
                    &mut recovery,
                )?;
                return Ok(());
            };
            if sidecars.load(&dir, name_str)? {
                return Ok(());
            }
            if name_str.starts_with(INVALID_CONVERSATION_COPY_PREFIX) {
                return Ok(());
            }
            if name_str.starts_with(CONVERSATION_COPY_PREFIX) && name_str.ends_with(".json") {
                conversation_copies.insert(name_str.to_owned());
                return Ok(());
            }
            if matches!(name_str, META_FILE | QUARANTINE_DIR) {
                return Ok(());
            }
            if name_str.starts_with(SPAWN_CLEANUP_PREFIX) {
                let Some(identity) = spawn_cleanup_from_name(name_str) else {
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?;
                    return Ok(());
                };
                let valid = read_regular_file(&dir, name_str, MAX_SPAWN_CLEANUP_BYTES)
                    .ok()
                    .and_then(|(bytes, _)| {
                        serde_json::from_slice::<SpawnCleanupRecord>(&bytes).ok()
                    })
                    .is_some_and(|record| {
                        valid_spawn_cleanup_record(&record)
                            && record.agent_id == identity.agent_id
                            && record.execution_generation == identity.execution_generation
                            && record.spawn_incarnation_id == identity.spawn_incarnation_id
                            && record.worktree_relative == identity.worktree_relative
                            && record.bare_relative == identity.bare_relative
                            && record.root_device == identity.root_device
                            && record.root_inode == identity.root_inode
                            && record.workspace_device == identity.workspace_device
                            && record.workspace_inode == identity.workspace_inode
                    });
                if !valid {
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?;
                    let bytes = redacted_to_vec(&identity).map_err(|_| {
                        redacted_error("spawn cleanup recovery serialization failed")
                    })?;
                    write_atomic(&dir, name_str, &bytes, true)?;
                }
                return Ok(());
            }
            if name_str.starts_with(WORKTREE_CLEANUP_PREFIX) {
                let record = read_regular_file(&dir, name_str, MAX_WORKTREE_CLEANUP_BYTES)
                    .ok()
                    .and_then(|(bytes, _)| {
                        serde_json::from_slice::<WorktreeCleanupRecord>(&bytes).ok()
                    })
                    .filter(valid_worktree_cleanup_record)
                    .filter(|record| {
                        worktree_cleanup_name(record).is_ok_and(|expected| expected == name_str)
                    });
                if record.is_none() {
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?;
                }
                return Ok(());
            }
            if name_str.starts_with(EXITED_AGENT_PREFIX) {
                let Some((agent_id, execution_generation, spawn_incarnation_id)) =
                    exited_agent_identity_from_name(name_str)
                else {
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?;
                    return Ok(());
                };
                let mut unsupported = false;
                let recovered = read_regular_file(&dir, name_str, MAX_EXITED_AGENT_BYTES)
                    .ok()
                    .and_then(|(bytes, _)| serde_json::from_slice::<ExitedAgentRecord>(&bytes).ok())
                    .filter(|record| {
                        record.agent_id == agent_id
                            && record.execution_generation == execution_generation
                            && record.spawn_incarnation_id == spawn_incarnation_id
                    })
                    .and_then(|mut record| {
                        let compacted = match record
                            .envelope_json
                            .as_deref()
                            .map(decode_persisted_envelope)
                        {
                            None | Some(Ok((false, _))) => None,
                            Some(Ok((true, envelope))) => {
                                record.envelope_json = Some(redacted_to_string(&envelope).ok()?);
                                Some(false)
                            }
                            // The control plane has this signal, so the
                            // record needs only its identity and paths,
                            // not an envelope this build cannot read.
                            Some(Err(_)) if record.phase.is_acknowledged() => {
                                record.envelope_json = None;
                                Some(true)
                            }
                            Some(Err(error)) => {
                                unsupported = is_unsupported_version(&error);
                                return None;
                            }
                        };
                        if !valid_exited_agent_record(&record) {
                            return None;
                        }
                        let rewrite = match compacted {
                            Some(compacted) => {
                                let bytes = redacted_to_vec(&record)
                                    .ok()
                                    .filter(|bytes| bytes.len() as u64 <= MAX_EXITED_AGENT_BYTES)?;
                                Some((bytes, compacted))
                            }
                            None => None,
                        };
                        Some((record, rewrite))
                    });
                if let Some((record, rewrite)) = recovered {
                    if let Some((bytes, compacted)) = rewrite {
                        write_atomic(&dir, name_str, &bytes, true)?;
                        sync_dir(&dir)?;
                        if compacted {
                            recovery.compacted = recovery.compacted.saturating_add(1);
                        }
                    }
                    exited_records.push(record);
                } else {
                    if unsupported {
                        recovery.unsupported_version =
                            recovery.unsupported_version.saturating_add(1);
                    }
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?;
                }
                return Ok(());
            }
            if name_str.starts_with(AGENT_TASK_PREFIX) {
                let record = agent_task_agent_from_name(name_str).and_then(|agent_id| {
                    read_regular_file(&dir, name_str, MAX_AGENT_TASK_BYTES)
                        .ok()
                        .and_then(|(bytes, _)| {
                            serde_json::from_slice::<AgentTaskRecord>(&bytes).ok()
                        })
                        .filter(|record| {
                            record.version == 1
                                && record.agent_id == agent_id
                                && valid_task_id(&record.task_id)
                        })
                });
                match record {
                    Some(record) => {
                        agent_tasks.insert(record.agent_id, record.task_id);
                    }
                    None => quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?,
                }
                return Ok(());
            }
            if let Some(id) = export_cleanup_id_from_name(name_str) {
                let valid = read_regular_file(&dir, name_str, MAX_EXPORT_CLEANUP_BYTES)
                    .ok()
                    .and_then(|(bytes, _)| {
                        serde_json::from_slice::<ExportCleanupRecord>(&bytes).ok()
                    })
                    .is_some_and(|record| {
                        record.version == 1
                            && record.export_id == id
                            && !record.owner_token.is_nil()
                            && record.lease_expires_ms <= MAX_SAFE_INTEGER
                    });
                if !valid {
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?;
                    let bytes = redacted_to_vec(&ExportCleanupRecord {
                        version: 1,
                        export_id: id.to_owned(),
                        phase: ExportCleanupPhase::CleanupPending,
                        owner_token: Uuid::new_v4(),
                        lease_expires_ms: 0,
                    })
                    .map_err(|_| redacted_error("export cleanup recovery serialization failed"))?;
                    write_atomic(&dir, name_str, &bytes, true)?;
                }
                return Ok(());
            }
            let Some(ordinal) = ordinal_from_name(name_str) else {
                quarantine_name(
                    &dir,
                    &quarantine,
                    &name,
                    &mut quarantine_state,
                    &mut recovery,
                )?;
                return Ok(());
            };
            if ordinal >= MAX_SAFE_INTEGER {
                quarantine_name(
                    &dir,
                    &quarantine,
                    &name,
                    &mut quarantine_state,
                    &mut recovery,
                )?;
                return Ok(());
            }
            match read_valid_envelope(&dir, name_str, MAX_ENTRY_BYTES) {
                Ok(ReadEnvelope(_, envelope, _))
                    if matches!(
                        envelope.signal,
                        wire::WireSignal::ContextLength { .. }
                            | wire::WireSignal::TokenUsage { .. }
                            | wire::WireSignal::AgentResponseDelta { .. }
                    ) =>
                {
                    unlink_name(&dir, &name)?;
                    telemetry_unlinked = true;
                }
                Ok(ReadEnvelope(json, envelope, bytes)) => {
                    if conversations.is_some() && !meta.legacy_conversations_captured {
                        if let Some(claim) = legacy_signal_claim(&envelope.signal, ordinal) {
                            conversation_claims.push(claim);
                        }
                    }
                    entry_count = entry_count.saturating_add(1);
                    #[cfg(test)]
                    if entry_count == 1 {
                        if let Some(gate) = recovery_gate.as_ref() {
                            gate.wait();
                        }
                    }
                    retained_bytes = retained_bytes.saturating_add(bytes);
                    entries.insert(
                        ordinal,
                        EntryInfo::from_json(bytes, envelope.signal_id, &json),
                    );
                    min_ordinal = Some(min_ordinal.map_or(ordinal, |v: u64| v.min(ordinal)));
                    max_ordinal = Some(max_ordinal.map_or(ordinal, |v: u64| v.max(ordinal)));
                    if let Some(sequence) = envelope.signal.state_sequence() {
                        if sequence >= recovered_high_water {
                            recovered_high_water = sequence;
                            if let Some(epoch) = envelope.signal.stream_epoch() {
                                meta.stream_epoch = epoch;
                            }
                        }
                    }
                }
                Err(error) => {
                    if is_unsupported_version(&error) {
                        recovery.unsupported_version =
                            recovery.unsupported_version.saturating_add(1);
                    }
                    quarantine_name(
                        &dir,
                        &quarantine,
                        &name,
                        &mut quarantine_state,
                        &mut recovery,
                    )?
                }
            }
            Ok(())
        })?;

        if telemetry_unlinked {
            sync_dir(&dir)?;
        }

        if let Some(max) = max_ordinal {
            meta.next =
                meta.next
                    .max(max.checked_add(1).ok_or_else(|| {
                        redacted_error("durable signal outbox ordinal exhausted")
                    })?);
            meta.head = min_ordinal.expect("maximum ordinal implies minimum ordinal");
            meta.state_sequence_high_water = recovered_high_water;
        } else if let Some(record) = exited_records
            .iter()
            .filter(|record| record.ordinal.is_some())
            .max_by_key(|record| record.ordinal)
        {
            // Retained tombstones can predate the last acked frame by a long
            // stretch, so they only ever raise the persisted meta. Rolling the
            // high-water back would make the control plane read every frame
            // this process emits as a replay of facts it already holds.
            let tombstone_high_water = exited_records
                .iter()
                .filter_map(|record| record.state_sequence)
                .max()
                .unwrap_or(0);
            if tombstone_high_water >= meta.state_sequence_high_water {
                meta.stream_epoch = record.stream_epoch.expect("validated stamped record");
                meta.state_sequence_high_water = tombstone_high_water;
            }
            let tombstone_next = exited_records
                .iter()
                .filter_map(|record| record.ordinal)
                .max()
                .and_then(|ordinal| ordinal.checked_add(1))
                .ok_or_else(|| redacted_error("exited agent ordinal exhausted"))?;
            meta.next = meta.next.max(tombstone_next);
            meta.head = exited_records
                .iter()
                .filter_map(|record| record.ordinal)
                .min()
                .unwrap_or(meta.next);
        } else {
            meta = fresh_meta();
        }

        let mut exited = Box::<ExitedIndex>::default();
        exited.sidecars = sidecars;
        for record in exited_records.iter().cloned() {
            exited.insert(record);
        }
        let mut outbox = Self {
            dir,
            quarantine,
            meta,
            entry_count,
            retained_bytes,
            quarantine_state,
            entries,
            pending_by_agent: HashMap::new(),
            agentless: Box::default(),
            mutation_generation: 0,
            exited,
            codex: Box::default(),
            codex_home,
            conversations: conversations.cloned(),
            conversation_copies,
            logged_bad_copies: BTreeSet::new(),
            #[cfg(test)]
            fail_conversation_copy_read: false,
            agent_tasks: Arc::new(RwLock::new(agent_tasks)),
            #[cfg(test)]
            fail_after_codex_candidate_fsync: false,
            #[cfg(test)]
            fail_after_codex_marker_fsync: false,
            #[cfg(test)]
            fail_append_write_at: None,
            #[cfg(test)]
            fail_append_dir_sync: false,
            #[cfg(test)]
            pending_lookup_budget: None,
            #[cfg(test)]
            pending_lookups: 0,
        };
        for (&ordinal, entry) in &outbox.entries {
            match &entry.agent_id {
                Some(agent) => {
                    outbox
                        .pending_by_agent
                        .entry(agent.clone())
                        .or_default()
                        .insert(ordinal);
                }
                None => {
                    outbox.agentless.insert(ordinal);
                }
            }
        }
        for record in outbox.exited.records.values() {
            if let Some(ordinal) = ExitedIndex::reserved_ordinal(record) {
                outbox
                    .pending_by_agent
                    .entry(record.agent_id.clone())
                    .or_default()
                    .insert(ordinal);
            }
        }
        outbox.load_codex_index()?;
        if let Some(records) = conversations {
            let capture = !outbox.meta.legacy_conversations_captured;
            if capture {
                outbox.collect_conversations(&exited_records, &mut conversation_claims);
            }
            outbox.import_conversations(records, conversation_claims, true)?;
            if capture {
                // Every source is now in the journal or in a synced retry copy.
                // Do not mine pending delivery envelopes again after a removal
                // gives up the conversations they describe.
                outbox.meta.legacy_conversations_captured = true;
                outbox.persist_meta()?;
            }
        }
        // An ACKed record keeps its ordinal after its entry is gone. A later
        // append must never reuse it: repair would unlink the new entry as
        // that record's envelope.
        let retained_next = outbox
            .exited
            .max_ordinal()
            .into_iter()
            .chain(outbox.codex.max_ordinal())
            .max()
            .map(|ordinal| {
                ordinal
                    .checked_add(1)
                    .ok_or_else(|| redacted_error("durable signal outbox ordinal exhausted"))
            })
            .transpose()?;
        if let Some(retained_next) = retained_next {
            outbox.meta.next = outbox.meta.next.max(retained_next);
        }
        outbox.meta.head = outbox.compute_head();
        outbox.repair_exited_agents(exited_records)?;
        outbox.repair_cleanup_sidecars()?;
        outbox.repair_superseded()?;
        outbox.repair_codex_publications()?;
        // After publication repair, so an entry it installs keeps its task key.
        outbox.prune_agent_tasks()?;
        outbox.meta.head = outbox.compute_head();
        outbox.persist_meta()?;
        recovery.log();
        Ok(outbox)
    }

    fn collect_conversations(&self, exits: &[ExitedAgentRecord], claims: &mut Vec<LegacyClaim>) {
        claims.extend(self.exited.sidecars.sessions.values().filter_map(|record| {
            Some(LegacyClaim {
                agent_id: record.agent_id.clone(),
                id: record.session_id.clone()?,
                provider: None,
                generation: record.generation,
                ordinal: record.ordinal,
                resumable: true,
                replaces: None,
                current: true,
            })
        }));
        claims.extend(exits.iter().filter_map(|record| {
            Some(LegacyClaim {
                agent_id: record.agent_id.clone(),
                id: record.live_session_facts.session_id.clone()?,
                provider: None,
                generation: record.execution_generation.unwrap_or_default(),
                ordinal: record.ordinal.unwrap_or_default(),
                resumable: false,
                replaces: None,
                current: record.terminal_kind == ExitedAgentTerminalKind::AgentExited,
            })
        }));
        claims.extend(self.codex.candidates.values().map(|record| LegacyClaim {
            agent_id: record.agent_id.clone(),
            id: record.session_id.clone(),
            provider: Some(ConversationProvider::Codex),
            generation: record.execution_generation,
            ordinal: record.ordinal,
            resumable: record.materialized,
            replaces: record.replaces_session_id.clone(),
            current: true,
        }));
        claims.extend(self.codex.markers.values().map(|record| LegacyClaim {
            agent_id: record.agent_id.clone(),
            id: record.session_id.clone(),
            provider: Some(ConversationProvider::Codex),
            generation: record.execution_generation,
            ordinal: record.ordinal,
            resumable: true,
            replaces: None,
            current: false,
        }));
    }

    fn import_conversations(
        &mut self,
        records: &ConversationRecords,
        mut claims: Vec<LegacyClaim>,
        during_recovery: bool,
    ) -> io::Result<()> {
        let fresh = during_recovery.then(|| claims.clone());
        let mut staged = Vec::new();
        let mut retry = None;
        let mut invalid_copies = Vec::new();
        for name in &self.conversation_copies {
            match self.read_conversation_copy(name) {
                Ok(pending) => {
                    claims.extend(pending);
                    staged.push(name.clone());
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => staged.push(name.clone()),
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    invalid_copies.push(name.clone());
                    if self.logged_bad_copies.insert(name.clone()) {
                        tracing::error!(file = %name, %error, "set aside invalid conversation recovery claims");
                    }
                }
                Err(error) => {
                    if self.logged_bad_copies.insert(name.clone()) {
                        tracing::error!(file = %name, %error, "cannot read staged conversation recovery claims");
                    }
                    retry = Some(error);
                }
            }
        }
        for name in invalid_copies {
            let target = format!("{INVALID_CONVERSATION_COPY_PREFIX}{}", Uuid::new_v4());
            match unix_fs::renameat(&self.dir, name.as_str(), &self.dir, target.as_str())
                .map_err(os_error)
                .and_then(|_| sync_dir(&self.dir))
            {
                Ok(()) => {
                    self.conversation_copies.remove(&name);
                }
                Err(error) => retry = Some(error),
            }
        }
        claims.sort_by(|a, b| {
            (
                &a.agent_id,
                a.generation,
                a.ordinal,
                &a.id,
                a.provider,
                a.current,
                a.resumable,
                &a.replaces,
            )
                .cmp(&(
                    &b.agent_id,
                    b.generation,
                    b.ordinal,
                    &b.id,
                    b.provider,
                    b.current,
                    b.resumable,
                    &b.replaces,
                ))
        });
        claims.dedup_by(|a, b| a == b);
        match records.import_legacy_chunk(&claims, retry.is_none()) {
            Ok(()) => {
                if !staged.is_empty() {
                    for name in staged {
                        match unlink_name(&self.dir, &name) {
                            Ok(()) => {}
                            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                            Err(error) => return Err(error),
                        }
                        self.conversation_copies.remove(&name);
                    }
                    sync_dir(&self.dir)?;
                }
            }
            Err(error) => match fresh {
                Some(fresh) => {
                    // Repair can retire the source records. Preserve fresh facts
                    // in bounded segments before allowing recovery to proceed.
                    self.stage_conversations(&fresh)?;
                    tracing::warn!(%error, "conversation recovery pending");
                }
                None => return Err(error),
            },
        }
        if let Some(error) = retry {
            if !during_recovery {
                return Err(error);
            }
        }
        Ok(())
    }

    fn read_conversation_copy(&self, name: &str) -> io::Result<Vec<LegacyClaim>> {
        #[cfg(test)]
        if self.fail_conversation_copy_read {
            return Err(io::Error::from_raw_os_error(libc::EMFILE));
        }
        let stat = unix_fs::statat(&self.dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
        if !FileType::from_raw_mode(stat.st_mode).is_file()
            || stat.st_nlink != 1
            || stat.st_size < 0
            || stat.st_size as u64 > MAX_CONVERSATION_COPY_BYTES
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid staged conversation file",
            ));
        }
        let (bytes, _) = read_regular_file(&self.dir, name, MAX_CONVERSATION_COPY_BYTES)?;
        serde_json::from_slice(&bytes).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid staged conversation claims",
            )
        })
    }

    fn stage_conversations(&mut self, claims: &[LegacyClaim]) -> io::Result<()> {
        let mut segment = vec![b'['];
        for claim in claims {
            let bytes = serde_json::to_vec(claim)?;
            if segment.len() as u64 + bytes.len() as u64 + 2 > MAX_CONVERSATION_COPY_BYTES
                && segment.len() > 1
            {
                self.write_conversation_copy(&mut segment)?;
            }
            if segment.len() > 1 {
                segment.push(b',');
            }
            segment.extend(bytes);
        }
        if segment.len() > 1 {
            self.write_conversation_copy(&mut segment)?;
        }
        Ok(())
    }

    fn write_conversation_copy(&mut self, segment: &mut Vec<u8>) -> io::Result<()> {
        segment.push(b']');
        let name = format!("{CONVERSATION_COPY_PREFIX}{}.json", Uuid::new_v4());
        write_atomic(&self.dir, &name, segment, false)?;
        sync_dir(&self.dir)?;
        self.conversation_copies.insert(name);
        segment.truncate(1);
        Ok(())
    }

    fn register_agent_task(&mut self, agent_id: String, task_id: String) -> io::Result<()> {
        if read_agent_tasks(&self.agent_tasks)
            .get(&agent_id)
            .is_some_and(|known| *known == task_id)
        {
            return Ok(());
        }
        if let Some(name) = agent_task_name(&agent_id) {
            let bytes = serde_json::to_vec(&AgentTaskRecord {
                version: 1,
                agent_id: agent_id.clone(),
                task_id: task_id.clone(),
            })
            .map_err(|_| redacted_error("agent task serialization failed"))?;
            write_atomic(&self.dir, &name, &bytes, true)?;
            sync_dir(&self.dir)?;
        }
        self.agent_tasks
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(agent_id, task_id);
        Ok(())
    }

    /// Drop mappings of agents with nothing retained: no entry, no exit
    /// reservation, no exited record. A respawn registers the agent again.
    fn prune_agent_tasks(&mut self) -> io::Result<()> {
        let stale: Vec<String> = read_agent_tasks(&self.agent_tasks)
            .keys()
            .filter(|agent| {
                !self.pending_by_agent.contains_key(*agent)
                    && !self.exited.by_agent.contains_key(*agent)
            })
            .cloned()
            .collect();
        if stale.is_empty() {
            return Ok(());
        }
        for agent in &stale {
            if let Some(name) = agent_task_name(agent) {
                match unlink_name(&self.dir, &name) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
            }
        }
        sync_dir(&self.dir)?;
        let mut tasks = self
            .agent_tasks
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for agent in stale {
            tasks.remove(&agent);
        }
        Ok(())
    }

    pub fn stream_epoch(&self) -> Uuid {
        self.meta.stream_epoch
    }

    pub fn high_water(&self) -> u64 {
        self.meta.state_sequence_high_water
    }

    fn has_capacity_for(&self, estimated_bytes: u64) -> bool {
        self.entry_count < MAX_ENTRIES
            && self
                .retained_bytes
                .checked_add(estimated_bytes)
                .is_some_and(|total| total <= MAX_RETAINED_BYTES)
    }

    fn repair_exited_agents(&mut self, records: Vec<ExitedAgentRecord>) -> io::Result<()> {
        for mut record in records {
            match record.phase {
                ExitedAgentPhase::Owned if record.signal_id.is_some() => {
                    self.meta.next = self
                        .meta
                        .next
                        .max(record.ordinal.unwrap_or(0).saturating_add(1));
                    self.meta.state_sequence_high_water = self
                        .meta
                        .state_sequence_high_water
                        .max(record.state_sequence.unwrap_or(0));
                    self.persist_meta()?;
                    record.phase = ExitedAgentPhase::Prepared;
                    self.write_exited_agent(&record)?;
                    self.install_exited_envelope(&record)?;
                    record.phase = ExitedAgentPhase::PublishedPendingAck;
                    self.write_exited_agent(&record)?;
                }
                ExitedAgentPhase::Owned => {}
                ExitedAgentPhase::Prepared => {
                    self.install_exited_envelope(&record)?;
                    record.phase = ExitedAgentPhase::PublishedPendingAck;
                    self.write_exited_agent(&record)?;
                }
                ExitedAgentPhase::PublishedPendingAck => {
                    self.install_exited_envelope(&record)?;
                }
                ExitedAgentPhase::AckObserved
                | ExitedAgentPhase::ServicesCleaned
                | ExitedAgentPhase::Retained => {
                    self.remove_exited_envelope(&record)?;
                }
                ExitedAgentPhase::Deleted => {
                    self.remove_exited_envelope(&record)?;
                    self.delete_exited_agent(&record)?;
                }
            }
        }
        Ok(())
    }

    /// Remove an ACKed record's envelope from the FIFO. The slot is unlinked
    /// only while it still holds that record's signal, so an entry appended
    /// later at a reused ordinal survives.
    fn remove_exited_envelope(&mut self, record: &ExitedAgentRecord) -> io::Result<()> {
        let (Some(ordinal), Some(signal_id)) = (record.ordinal, record.signal_id) else {
            return Ok(());
        };
        if self
            .entries
            .get(&ordinal)
            .is_some_and(|entry| entry.signal_id == signal_id)
        {
            self.remove_entries(&[ordinal])?;
        }
        Ok(())
    }

    fn insert_entry(&mut self, ordinal: u64, entry: EntryInfo) {
        self.forget_entry(ordinal);
        self.entry_count += 1;
        self.retained_bytes = self.retained_bytes.saturating_add(entry.bytes);
        match &entry.agent_id {
            Some(agent) => {
                self.pending_by_agent
                    .entry(agent.clone())
                    .or_default()
                    .insert(ordinal);
            }
            None => {
                self.agentless.insert(ordinal);
            }
        }
        self.entries.insert(ordinal, entry);
        self.mutation_generation = self.mutation_generation.wrapping_add(1);
    }

    fn forget_pending_ordinal(&mut self, agent: &str, ordinal: u64) {
        if self.entries.contains_key(&ordinal) || self.exited.reserved.contains(&ordinal) {
            return;
        }
        if let Some(entries) = self.pending_by_agent.get_mut(agent) {
            entries.remove(&ordinal);
            if entries.is_empty() {
                self.pending_by_agent.remove(agent);
            }
        }
    }

    fn forget_entry(&mut self, ordinal: u64) {
        if let Some(entry) = self.entries.remove(&ordinal) {
            self.entry_count = self.entry_count.saturating_sub(1);
            self.retained_bytes = self.retained_bytes.saturating_sub(entry.bytes);
            match &entry.agent_id {
                Some(agent) => self.forget_pending_ordinal(agent, ordinal),
                None => {
                    self.agentless.remove(&ordinal);
                }
            }
            self.mutation_generation = self.mutation_generation.wrapping_add(1);
        }
    }

    fn agent_acked_below(&self, agent: &str, barrier: u64) -> bool {
        self.pending_by_agent
            .get(agent)
            .and_then(|entries| entries.first())
            .is_none_or(|ordinal| *ordinal >= barrier)
    }

    fn delivery_stats(&self, now: u64) -> OutboxDeliveryStats {
        OutboxDeliveryStats {
            next: self.meta.next,
            head: self.meta.head,
            entry_count: self.entry_count,
            oldest_unacked_age_ms: self
                .entries
                .values()
                .filter_map(|entry| entry.emitted_at)
                .min()
                .map(|time| now.saturating_sub(time)),
        }
    }

    fn flush_wait_snapshot(&self, agent: &str, barrier: u64, now: u64) -> FlushWaitSnapshot {
        let entries = self
            .entries
            .range(..barrier)
            .map(|(_, entry)| entry)
            .collect::<Vec<_>>();
        let own_pending = entries
            .iter()
            .filter(|entry| entry.agent_id.as_deref() == Some(agent))
            .count();
        let other_agents = entries
            .iter()
            .filter_map(|entry| entry.agent_id.as_deref())
            .filter(|id| *id != agent)
            .collect::<BTreeSet<_>>()
            .len();
        FlushWaitSnapshot {
            head: self.meta.head,
            barrier,
            pending_below_barrier: entries.len(),
            own_pending,
            other_pending: entries.len() - own_pending,
            other_agents,
            exit_blockers: self
                .exited
                .reserved
                .range(..barrier)
                .filter(|ordinal| !self.entries.contains_key(ordinal))
                .count(),
            oldest_pending_age_ms: entries
                .iter()
                .filter_map(|entry| entry.emitted_at)
                .min()
                .map(|time| now.saturating_sub(time)),
        }
    }

    /// Every ordinal below the head is acknowledged: the head is the lowest
    /// FIFO entry or Owned/Prepared reservation, or `next` when neither exists.
    fn compute_head(&self) -> u64 {
        self.entries
            .first_key_value()
            .map(|(&ordinal, _)| ordinal)
            .into_iter()
            .chain(self.exited.min_reserved())
            .min()
            .unwrap_or(self.meta.next)
    }

    /// Remove FIFO entries. Metadata goes first, so `next` and the state
    /// high-water they carried stay durable after the entries are gone; then
    /// the unlinks share one directory fsync.
    fn remove_entries(&mut self, ordinals: &[u64]) -> io::Result<()> {
        self.remove_entries_quarantining(ordinals, &[])
    }

    /// Persist the shrunk FIFO, then unlink each entry, except a rejected one,
    /// which moves into quarantine with its reason sidecar unless the pair
    /// exceeds the quota of an empty quarantine.
    fn remove_entries_quarantining(
        &mut self,
        ordinals: &[u64],
        rejected: &[RejectedSignal],
    ) -> io::Result<()> {
        for &ordinal in ordinals {
            self.forget_entry(ordinal);
        }
        self.meta.head = self.compute_head();
        self.persist_meta()?;
        let mut quarantined = false;
        for &ordinal in ordinals {
            let name = entry_name(ordinal);
            if let Some(rejected) = rejected.iter().find(|rejected| rejected.ordinal == ordinal) {
                if self.quarantine_rejected_entry(&name, rejected)? {
                    quarantined = true;
                    continue;
                }
            }
            match unlink_name(&self.dir, &name) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if quarantined {
            sync_dir(&self.quarantine)?;
        }
        sync_dir(&self.dir)
    }

    /// Move one rejected entry to `quarantine/rejected-<signalId>-<ordinal>.json`
    /// next to a `.reason.json` sidecar, evicting the oldest quarantined
    /// evidence when the quota is full. Returns `false` when the entry is gone
    /// or the pair exceeds the quota of an empty quarantine; the caller then
    /// unlinks it. The control plane recorded the full envelope before it
    /// rejected, so a dropped local copy loses no evidence.
    fn quarantine_rejected_entry(
        &mut self,
        name: &str,
        rejected: &RejectedSignal,
    ) -> io::Result<bool> {
        let Some(size) = hardened_regular_size(&self.dir, name)? else {
            return Ok(false);
        };
        let base = rejected_quarantine_base(rejected.signal_id, rejected.ordinal);
        let sidecar = serde_json::to_vec(&serde_json::json!({
            "signalId": rejected.signal_id,
            "ordinal": rejected.ordinal,
            "code": rejected.rejection.code,
            "reason": rejected.rejection.reason,
            "rejectedAt": chrono::Utc::now().to_rfc3339(),
        }))
        .map_err(io::Error::other)?;
        let room = make_quarantine_room(
            &self.quarantine,
            &mut self.quarantine_state,
            2,
            size.saturating_add(sidecar.len() as u64),
        )?;
        let Some(evicted) = room else {
            tracing::error!(
                signal_id = %rejected.signal_id,
                ordinal = rejected.ordinal,
                code = %rejected.rejection.code,
                "rejected signal exceeds the quarantine quota; local copy dropped, the control plane retains the envelope"
            );
            return Ok(false);
        };
        write_atomic(
            &self.quarantine,
            &format!("{base}{REJECTED_REASON_SUFFIX}"),
            sidecar.as_slice(),
            true,
        )?;
        unix_fs::renameat(
            &self.dir,
            name,
            &self.quarantine,
            format!("{base}{ENTRY_SUFFIX}").as_str(),
        )
        .map_err(os_error)?;
        self.quarantine_state.count += 2;
        self.quarantine_state.bytes += size + sidecar.len() as u64;
        tracing::error!(
            signal_id = %rejected.signal_id,
            ordinal = rejected.ordinal,
            code = %rejected.rejection.code,
            evicted,
            "rejected signal moved to the outbox quarantine"
        );
        Ok(true)
    }

    /// Group commit. Every entry is written to a temp file first, then all of
    /// them are fsynced, renamed into place, and covered by one directory
    /// fsync. Metadata is not written; recovery rebuilds `next` and the state
    /// high-water from the entries themselves. On any failure every file of
    /// the batch is unlinked and every request fails. Their ordinals and state
    /// sequences are left as a gap and never handed out again.
    fn append_batch(&mut self, requests: Vec<AppendRequest>, persisted_tx: &watch::Sender<u64>) {
        let mut next = self.meta.next;
        let mut high_water = self.meta.state_sequence_high_water;
        let mut entry_count = self.entry_count;
        let mut retained_bytes = self.retained_bytes;
        let mut staged = Vec::<StagedAppend>::new();
        let mut failure = None;
        let mut requests = requests.into_iter();
        for request in requests.by_ref() {
            let entered = request.span.enter();
            #[cfg(feature = "test-support")]
            if let Some(gate) = request.gate.as_ref() {
                gate.wait_if_armed();
            }
            let has_capacity = entry_count < MAX_ENTRIES
                && retained_bytes
                    .checked_add(request.estimate)
                    .is_some_and(|total| total <= MAX_RETAINED_BYTES);
            if !has_capacity {
                drop(entered);
                let _ = request.reply.send(Ok(None));
                continue;
            }
            let outcome = self.stage_append(
                &request,
                next,
                high_water,
                entry_count,
                retained_bytes,
                staged.len(),
            );
            drop(entered);
            match outcome {
                Ok((persisted, entry, partial)) => {
                    next = persisted.ordinal + 1;
                    if let Some(order) = persisted.stamped.state_order {
                        high_water = order.state_sequence;
                    }
                    entry_count += 1;
                    retained_bytes += entry.bytes;
                    staged.push(StagedAppend {
                        reply: request.reply,
                        persisted,
                        entry,
                        partial: Some(partial),
                        renamed: false,
                    });
                }
                Err(AppendFailure::Request(error)) => {
                    let _ = request.reply.send(Err(error));
                }
                Err(AppendFailure::Disk(error)) => {
                    failure = Some(error);
                    let _ = request
                        .reply
                        .send(Err(redacted_error("durable signal outbox append failed")));
                    break;
                }
            }
        }
        for request in requests {
            let _ = request
                .reply
                .send(Err(redacted_error("durable signal outbox append failed")));
        }
        if failure.is_none() && !staged.is_empty() {
            failure = self.commit_staged_appends(&mut staged).err();
        }
        // The batch's ordinals and sequences are spent whether it commits or
        // not: a rolled-back entry that a crash resurrects can never collide.
        self.meta.next = next;
        self.meta.state_sequence_high_water = high_water;
        if let Some(error) = failure {
            tracing::error!(%error, entries = staged.len(), "durable signal append batch failed");
            let rolled_back = staged.iter().try_for_each(|append| {
                let name = match (append.renamed, append.partial.as_ref()) {
                    (true, _) => entry_name(append.persisted.ordinal),
                    (false, Some(partial)) => partial.temp_name.clone(),
                    (false, None) => return Ok(()),
                };
                match unlink_name(&self.dir, name) {
                    Ok(()) => Ok(()),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                    Err(error) => Err(error),
                }
            });
            if let Err(error) = rolled_back.and_then(|()| sync_dir(&self.dir)) {
                // The FIFO now holds entries no caller was told about, and
                // memory no longer matches disk. Restart so open-time recovery
                // rebuilds both from what is actually durable.
                tracing::error!(%error, "durable signal append rollback failed; exiting");
                crate::telemetry::exit(70);
            }
            for append in staged {
                let _ = append
                    .reply
                    .send(Err(redacted_error("durable signal outbox append failed")));
            }
            return;
        }
        for append in &staged {
            self.insert_entry(append.persisted.ordinal, append.entry.clone());
        }
        self.meta.head = self.compute_head();
        if !staged.is_empty() {
            persisted_tx.send_replace(self.meta.next);
        }
        for append in staged {
            let _ = append.reply.send(Ok(Some(append.persisted)));
        }
    }

    /// fsync every staged temp file, rename each into its FIFO slot, then
    /// fsync the directory once.
    fn commit_staged_appends(&mut self, staged: &mut [StagedAppend]) -> io::Result<()> {
        let files: Vec<&File> = staged
            .iter()
            .filter_map(|append| append.partial.as_ref().map(|partial| &partial.file))
            .collect();
        sync_files(&files)?;
        for append in staged.iter_mut() {
            if let Some(partial) = append.partial.take() {
                // A failed rename already removed the temp file.
                partial.finish(&self.dir, &entry_name(append.persisted.ordinal), false)?;
                append.renamed = true;
            }
        }
        #[cfg(test)]
        if self.fail_append_dir_sync {
            return Err(redacted_error("injected append directory fsync failure"));
        }
        sync_dir(&self.dir)
    }

    /// Stamp one entry of a group commit and write it to an unsynced temp
    /// file. Outbox state is not touched.
    fn stage_append(
        &mut self,
        request: &AppendRequest,
        ordinal: u64,
        high_water: u64,
        entry_count: usize,
        retained_bytes: u64,
        #[allow(unused_variables)] position: usize,
    ) -> Result<(PersistedSignal, EntryInfo, PartialFile), AppendFailure> {
        let state_order = match request.stream_class {
            ProjectionStreamClass::OrderedState => Some(StateStreamOrder {
                stream_epoch: self.meta.stream_epoch,
                state_sequence: high_water
                    .checked_add(1)
                    .filter(|value| *value <= MAX_SAFE_INTEGER)
                    .ok_or_else(|| {
                        AppendFailure::Request(redacted_error(
                            "runtime state sequence exhausted JavaScript safe-integer range",
                        ))
                    })?,
            }),
            ProjectionStreamClass::SignalIdOnly => None,
        };
        if ordinal >= MAX_SAFE_INTEGER {
            return Err(AppendFailure::Request(redacted_error(
                "durable signal outbox ordinal exhausted",
            )));
        }
        let stamped = StampedSignal {
            signal_id: Uuid::new_v4(),
            state_order,
            signal: request.signal.clone(),
        };
        let json = redacted_to_vec(
            &wire::signal_to_wire(&stamped.signal, stamped.state_order)
                .into_envelope(stamped.signal_id)
                .with_delivery_metadata(request.emitted_at, Some(ordinal)),
        )
        .map_err(|_| {
            AppendFailure::Request(redacted_error("durable signal serialization failed"))
        })?;
        let bytes = json.len() as u64;
        if bytes > MAX_ENTRY_BYTES
            || entry_count >= MAX_ENTRIES
            || retained_bytes
                .checked_add(bytes)
                .is_none_or(|total| total > MAX_RETAINED_BYTES)
        {
            return Err(AppendFailure::Request(redacted_error(
                "durable signal outbox capacity exhausted",
            )));
        }
        #[cfg(test)]
        if self.fail_append_write_at == Some(position) {
            return Err(AppendFailure::Disk(redacted_error(
                "injected append write failure",
            )));
        }
        let partial = PartialFile::create(&self.dir, &json).map_err(AppendFailure::Disk)?;
        let signal_id = stamped.signal_id;
        Ok((
            PersistedSignal { ordinal, stamped },
            EntryInfo::from_json(
                bytes,
                signal_id,
                std::str::from_utf8(&json).expect("serialized JSON"),
            ),
            partial,
        ))
    }

    /// Single unbatched append, for tests that build FIFOs directly.
    #[cfg(test)]
    pub fn append(&mut self, stamped: &StampedSignal) -> io::Result<()> {
        let wire_signal = wire::signal_to_wire(&stamped.signal, stamped.state_order);
        let envelope = wire_signal.into_envelope(stamped.signal_id);
        let json = redacted_to_vec(&envelope)
            .map_err(|_| redacted_error("durable signal serialization failed"))?;
        let bytes = json.len() as u64;
        if bytes > MAX_ENTRY_BYTES || !self.has_capacity_for(bytes) {
            return Err(redacted_error("durable signal outbox capacity exhausted"));
        }
        let ordinal = self.meta.next;
        if ordinal >= MAX_SAFE_INTEGER {
            return Err(redacted_error("durable signal outbox ordinal exhausted"));
        }
        write_atomic(&self.dir, &entry_name(ordinal), &json, false)?;
        sync_dir(&self.dir)?;
        if let Some(order) = stamped.state_order {
            self.meta.state_sequence_high_water = order.state_sequence;
        }
        self.meta.next = ordinal + 1;
        self.insert_entry(
            ordinal,
            EntryInfo::from_json(
                bytes,
                stamped.signal_id,
                std::str::from_utf8(&json).expect("serialized JSON"),
            ),
        );
        self.meta.head = self.compute_head();
        Ok(())
    }

    #[cfg(test)]
    pub fn pending(&mut self) -> io::Result<Option<PendingSignal>> {
        Ok(self.pending_after(None, 1)?.pop())
    }

    #[cfg(test)]
    fn count_pending_lookup(&mut self) {
        self.pending_lookups += 1;
        if let Some(budget) = self.pending_lookup_budget {
            assert!(
                self.pending_lookups <= budget,
                "pending traversal exceeded {budget} candidate lookups"
            );
        }
    }

    /// Read the retained entry at `ordinal`. `None` when it is gone: a
    /// vanished entry is forgotten and a corrupt one quarantined; either way
    /// metadata is persisted before the FIFO shrinks.
    fn read_pending(
        &mut self,
        ordinal: u64,
        recovery: &mut RecoveryDiagnostics,
    ) -> io::Result<Option<PendingSignal>> {
        let Some(entry) = self.entries.get(&ordinal) else {
            return Ok(None);
        };
        let expected_signal = entry.signal_id;
        let agent_id = entry.agent_id.clone();
        let name = entry_name(ordinal);
        match read_valid_envelope(&self.dir, &name, MAX_ENTRY_BYTES) {
            Ok(ReadEnvelope(json, envelope, _)) if envelope.signal_id == expected_signal => {
                Ok(Some(PendingSignal {
                    ordinal,
                    signal_id: envelope.signal_id,
                    json,
                    agent_exit: pending_agent_exit(&envelope.signal),
                    agent_id,
                }))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.forget_entry(ordinal);
                self.meta.head = self.compute_head();
                self.persist_meta()?;
                Ok(None)
            }
            Ok(_) | Err(_) => {
                self.forget_entry(ordinal);
                self.meta.head = self.compute_head();
                self.persist_meta()?;
                quarantine_name(
                    &self.dir,
                    &self.quarantine,
                    &name,
                    &mut self.quarantine_state,
                    recovery,
                )?;
                Ok(None)
            }
        }
    }

    /// Read up to `max` entries after `after` without listing the directory.
    #[cfg(test)]
    pub fn pending_after(
        &mut self,
        after: Option<u64>,
        max: usize,
    ) -> io::Result<Vec<PendingSignal>> {
        let mut recovery = RecoveryDiagnostics::default();
        let reserved = self.exited.min_reserved();
        let mut found = Vec::new();
        let mut cursor = after.map_or(0, |ordinal| ordinal.saturating_add(1));
        let mut dropped = false;
        while found.len() < max {
            #[cfg(test)]
            self.count_pending_lookup();
            let Some((&ordinal, _)) = self.entries.range(cursor..).next() else {
                break;
            };
            if reserved.is_some_and(|reserved| reserved < ordinal) {
                break;
            }
            cursor = ordinal.saturating_add(1);
            match self.read_pending(ordinal, &mut recovery)? {
                Some(pending) => found.push(pending),
                None => dropped = true,
            }
        }
        if dropped {
            self.meta.head = self.compute_head();
            recovery.log();
        }
        Ok(found)
    }

    /// Lowest retained entry of `members` (agents, `None` for agent-less
    /// entries) at or below `stop` that is neither excluded nor taken.
    fn next_unfetched(
        &self,
        members: &[Option<String>],
        excluded: &HashSet<u64>,
        taken: &HashSet<u64>,
        stop: Option<u64>,
    ) -> Option<u64> {
        members
            .iter()
            .filter_map(|member| {
                let ordinals = match member {
                    Some(agent) => self.pending_by_agent.get(agent)?,
                    None => &*self.agentless,
                };
                ordinals
                    .range(..=stop.unwrap_or(u64::MAX))
                    .find(|ordinal| {
                        self.entries.contains_key(ordinal)
                            && !excluded.contains(ordinal)
                            && !taken.contains(ordinal)
                    })
                    .copied()
            })
            .min()
    }

    /// Fetch up to `room` entries not in `in_window` (ordinal, agent), at
    /// most `share` in the window per delivery key. Each pick goes to the
    /// key with the fewest entries in the window, ties to the lowest next
    /// ordinal, and takes that key's lowest unfetched ordinal, so entries of
    /// one key are fetched in ordinal order. Nothing above the lowest
    /// Owned/Prepared exit reservation is fetched.
    pub fn pending_window(
        &mut self,
        in_window: &[(u64, Option<String>)],
        room: usize,
        share: usize,
    ) -> io::Result<PendingWindow> {
        let mapping = self.agent_tasks.clone();
        let tasks = read_agent_tasks(&mapping);
        let excluded: HashSet<u64> = in_window.iter().map(|(ordinal, _)| *ordinal).collect();
        let mut counts: HashMap<DeliveryKey, usize> = HashMap::new();
        for (_, agent) in in_window {
            *counts
                .entry(delivery_key(&tasks, agent.as_deref()))
                .or_default() += 1;
        }
        let stop = self.exited.min_reserved();
        let mut members: HashMap<DeliveryKey, Vec<Option<String>>> = HashMap::new();
        for agent in self.pending_by_agent.keys() {
            members
                .entry(delivery_key(&tasks, Some(agent)))
                .or_default()
                .push(Some(agent.clone()));
        }
        if !self.agentless.is_empty() {
            members.entry(DeliveryKey::Runtime).or_default().push(None);
        }
        let mut taken = HashSet::new();
        let mut keys: Vec<(DeliveryKey, Vec<Option<String>>, Option<u64>)> = members
            .into_iter()
            .map(|(key, members)| {
                let head = self.next_unfetched(&members, &excluded, &taken, stop);
                (key, members, head)
            })
            .collect();
        let mut recovery = RecoveryDiagnostics::default();
        let mut found = Vec::new();
        let mut dropped = false;
        while found.len() < room {
            let pick = keys
                .iter()
                .enumerate()
                .filter_map(|(index, (key, _, head))| {
                    let count = counts.get(key).copied().unwrap_or(0);
                    head.filter(|_| count < share)
                        .map(|head| ((count, head), index))
                })
                .min()
                .map(|(_, index)| index);
            let Some(index) = pick else {
                break;
            };
            let ordinal = keys[index].2.expect("picked key has a head");
            taken.insert(ordinal);
            #[cfg(test)]
            self.count_pending_lookup();
            match self.read_pending(ordinal, &mut recovery)? {
                Some(pending) => {
                    found.push(pending);
                    *counts.entry(keys[index].0.clone()).or_default() += 1;
                }
                None => dropped = true,
            }
            keys[index].2 = self.next_unfetched(&keys[index].1, &excluded, &taken, stop);
        }
        drop(tasks);
        if dropped {
            self.meta.head = self.compute_head();
            recovery.log();
        }
        let agent_frontiers = self
            .pending_by_agent
            .iter()
            .filter_map(|(agent, ordinals)| {
                ordinals
                    .iter()
                    .find(|ordinal| !excluded.contains(ordinal) && !taken.contains(ordinal))
                    .map(|ordinal| (agent.clone(), *ordinal))
            })
            .collect();
        let default_frontier = stop.map_or(self.meta.next, |stop| stop.min(self.meta.next));
        Ok(PendingWindow {
            entries: found,
            agent_frontiers,
            default_frontier,
        })
    }

    #[cfg(test)]
    pub fn acknowledge(&mut self, pending: &PendingSignal, signal_id: Uuid) -> io::Result<bool> {
        if self.entries.first_key_value().map(|(&ordinal, _)| ordinal) != Some(pending.ordinal)
            || pending.signal_id != signal_id
        {
            return Ok(false);
        }
        Ok(!self
            .acknowledge_batch(&[(signal_id, pending.ordinal)])?
            .is_empty())
    }

    /// Remove every acknowledged entry that is still in the FIFO. Exited and
    /// Codex records matched through the index are fsynced as ACK-observed
    /// before any entry is unlinked. An exit record that reaches AckObserved
    /// supersedes older retained records of its agent: it is fsynced with
    /// their keys first, and they are unlinked after.
    #[cfg(test)]
    fn acknowledge_batch(&mut self, acks: &[(Uuid, u64)]) -> io::Result<Vec<AckedSignal>> {
        self.release_batch(acks, &[])
    }

    fn release_batch(
        &mut self,
        acks: &[(Uuid, u64)],
        rejected: &[RejectedSignal],
    ) -> io::Result<Vec<AckedSignal>> {
        let mut matched = Vec::new();
        for &(signal_id, ordinal) in acks {
            if self
                .entries
                .get(&ordinal)
                .is_some_and(|entry| entry.signal_id == signal_id)
                && !matched.contains(&(signal_id, ordinal))
            {
                matched.push((signal_id, ordinal));
            }
        }
        if matched.is_empty() {
            return Ok(Vec::new());
        }
        let mut staged_exit = false;
        let mut acked = Vec::with_capacity(matched.len());
        let mut replaced = Vec::new();
        for &(signal_id, ordinal) in &matched {
            let mut superseded = Vec::new();
            if let Some(older) = self.observe_exited_ack(signal_id, ordinal)? {
                staged_exit = true;
                superseded = older.iter().map(exited_agent_key).collect();
                replaced.extend(older);
            }
            self.observe_codex_ack(signal_id, ordinal)?;
            acked.push(AckedSignal {
                signal_id,
                ordinal,
                superseded,
            });
        }
        if staged_exit {
            sync_dir(&self.dir)?;
        }
        // The successors are durable with their superseded sets; the
        // directory fsync in `remove_entries` covers these unlinks.
        for record in &replaced {
            self.unlink_exited_agent(record)?;
        }
        let ordinals = matched
            .iter()
            .map(|&(_, ordinal)| ordinal)
            .collect::<Vec<_>>();
        let rejected = rejected
            .iter()
            .filter(|rejected| matched.contains(&(rejected.signal_id, rejected.ordinal)))
            .cloned()
            .collect::<Vec<_>>();
        self.remove_entries_quarantining(&ordinals, &rejected)?;
        Ok(acked)
    }

    fn observe_codex_ack(&mut self, signal_id: Uuid, ordinal: u64) -> io::Result<()> {
        let Some(found) = self.codex.by_signal.get(&(signal_id, ordinal)).cloned() else {
            return Ok(());
        };
        let dir = self
            .codex_metadata_dir(false)?
            .ok_or_else(|| redacted_error("codex metadata directory is unavailable"))?;
        match found {
            CodexRecordName::Candidate(name) => {
                if let Some(mut candidate) = self.codex.candidates.get(&name).cloned() {
                    candidate.phase = CodexPublicationPhase::AckObserved;
                    self.store_codex_candidate(&dir, &candidate)?;
                }
            }
            CodexRecordName::Marker(marker_name) => {
                let Some(mut marker) = self.codex.markers.get(&marker_name).cloned() else {
                    return Ok(());
                };
                let candidate_name = codex_candidate_name(
                    &marker.agent_id,
                    marker.execution_generation,
                    &marker.session_id,
                );
                match self.codex.candidates.get(&candidate_name).cloned() {
                    Some(mut candidate)
                        if candidate.rollout_relative == marker.rollout_relative =>
                    {
                        candidate.materialized = true;
                        self.store_codex_candidate(&dir, &candidate)?;
                        marker.phase = CodexPublicationPhase::AckObserved;
                        self.store_codex_marker(&dir, &marker)?;
                    }
                    // Without a matching candidate the marker proves nothing;
                    // readiness falls back to the rollout file.
                    _ => tracing::warn!("codex materialization marker has no matching candidate"),
                }
                match unlink_name(&dir, &marker_name) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                sync_dir(&dir)?;
                self.codex.remove_marker(&marker_name);
            }
        }
        Ok(())
    }

    /// Stage a PublishedPendingAck record matching this ACK as AckObserved,
    /// with the keys of the older records it supersedes. Returns those older
    /// records when a record was written; the caller fsyncs the directory and
    /// then unlinks them.
    fn observe_exited_ack(
        &mut self,
        signal_id: Uuid,
        ordinal: u64,
    ) -> io::Result<Option<Vec<ExitedAgentRecord>>> {
        let Some(key) = self.exited.pending_ack.get(&(signal_id, ordinal)).cloned() else {
            return Ok(None);
        };
        let Some(mut record) = self.exited.records.get(&key).cloned() else {
            return Ok(None);
        };
        record.phase = ExitedAgentPhase::AckObserved;
        if record.service_disposition == ExitedAgentDisposition::Cleaned {
            // Acknowledged with no service left, as in `update_exited_agent`:
            // only the identity and the paths are needed from here on.
            record.envelope_json = None;
        }
        let older = self.supersedable_by(&record);
        if !older.is_empty() {
            self.preserve_review_facts(&record.agent_id)?;
        }
        absorb_superseded(&mut record, &older);
        self.stage_exited_agent(&record)?;
        Ok(Some(older))
    }

    /// Older records of `successor`'s agent that it may replace: services
    /// cleaned, worktree kept and retained at the same path, root and nonzero
    /// target identity, ordered by (generation, ordinal). A tree recreated at
    /// the same path has a new inode and is never matched.
    fn supersedable_by(&self, successor: &ExitedAgentRecord) -> Vec<ExitedAgentRecord> {
        let Some(worktree) = successor
            .worktree
            .as_ref()
            .filter(|path| path.target_device != 0 && path.target_inode != 0)
        else {
            return Vec::new();
        };
        let order = (successor.execution_generation, successor.ordinal);
        let successor_key = exited_agent_key(successor);
        let mut older = self
            .exited
            .by_agent
            .get(&successor.agent_id)
            .into_iter()
            .flatten()
            .filter(|key| **key != successor_key)
            .filter_map(|key| self.exited.records.get(key))
            .filter(|record| {
                record.ordinal.is_some()
                    && (record.execution_generation, record.ordinal) < order
                    && record.phase.is_acknowledged()
                    && record.phase != ExitedAgentPhase::Deleted
                    && record.service_disposition == ExitedAgentDisposition::Cleaned
                    && record.keep_worktree
                    && record.worktree_disposition == ExitedAgentDisposition::Retained
                    && record.worktree.as_ref() == Some(worktree)
                    // A failed attempt can share the inode, but retention
                    // still needs the exact owner's address after ACK.
                    && !self.exited.sidecars.session_journal.owns_review(record)
                    && !(record.installed_checkout && successor.review_reservation
                        && !self.exited.sidecars.session_journal.has_review(&record.agent_id))
                    // A prelaunch cancellation can name the same inode without
                    // ever corroborating the preflight-era checkout.
                    && !(record.bare_repo.as_ref().is_some_and(|b| b.target_inode == 0)
                        && successor.bare_repo.as_ref().is_some_and(|b| b.target_inode != 0)
                        && !self.exited.sidecars.session_journal.has_review(&record.agent_id))
            })
            .cloned()
            .collect::<Vec<_>>();
        older.sort_by_key(|record| (record.execution_generation, record.ordinal));
        older
    }

    /// Unlink one record without a directory fsync and drop it from the
    /// index.
    fn unlink_exited_agent(&mut self, record: &ExitedAgentRecord) -> io::Result<()> {
        match unlink_name(&self.dir, exited_agent_name(record)?) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        self.exited.remove(&exited_agent_key(record));
        if let Some(ordinal) = record.ordinal {
            self.forget_pending_ordinal(&record.agent_id, ordinal);
        }
        self.mutation_generation = self.mutation_generation.wrapping_add(1);
        Ok(())
    }

    /// Finish superseding left undone by a crash, oldest successor first.
    fn repair_superseded(&mut self) -> io::Result<()> {
        let mut successors = self
            .exited
            .records
            .values()
            .filter(|record| {
                record.phase.is_acknowledged() && record.phase != ExitedAgentPhase::Deleted
            })
            .map(|record| {
                (
                    record.execution_generation,
                    record.ordinal,
                    exited_agent_key(record),
                )
            })
            .collect::<Vec<_>>();
        successors.sort();
        for (_, _, key) in successors {
            let Some(mut record) = self.exited.records.get(&key).cloned() else {
                continue;
            };
            let older = self.supersedable_by(&record);
            if older.is_empty() {
                continue;
            }
            self.preserve_review_facts(&record.agent_id)?;
            absorb_superseded(&mut record, &older);
            self.write_exited_agent(&record)?;
            for old in &older {
                self.unlink_exited_agent(old)?;
            }
            sync_dir(&self.dir)?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        self.entry_count
    }

    fn persist_meta(&self) -> io::Result<()> {
        let bytes = redacted_to_vec(&self.meta)
            .map_err(|_| redacted_error("durable signal metadata serialization failed"))?;
        write_atomic(&self.dir, META_FILE, &bytes, true)?;
        sync_dir(&self.dir)
    }
}

struct StagedAppend {
    reply: oneshot::Sender<io::Result<Option<PersistedSignal>>>,
    persisted: PersistedSignal,
    entry: EntryInfo,
    /// The unsynced temp file, until it is renamed into its FIFO slot.
    partial: Option<PartialFile>,
    renamed: bool,
}

enum AppendFailure {
    /// This request alone is rejected; nothing reached disk.
    Request(io::Error),
    /// The filesystem failed; the whole batch rolls back.
    Disk(io::Error),
}

fn pending_agent_exit(signal: &wire::WireSignal) -> Option<ExitedAgentKey> {
    match signal {
        wire::WireSignal::AgentExited {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            ..
        }
        | wire::WireSignal::SpawnFailed {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            ..
        } => Some((
            agent_id.clone(),
            *execution_generation,
            spawn_incarnation_id
                .as_deref()
                .and_then(|value| Uuid::parse_str(value).ok()),
        )),
        _ => None,
    }
}

fn fresh_meta() -> OutboxMeta {
    OutboxMeta {
        stream_epoch: Uuid::new_v4(),
        state_sequence_high_water: 0,
        head: 0,
        next: 0,
        legacy_conversations_captured: false,
    }
}

fn valid_meta(meta: &OutboxMeta) -> bool {
    meta.head <= meta.next
        && meta.next <= MAX_SAFE_INTEGER
        && meta.state_sequence_high_water <= MAX_SAFE_INTEGER
}

fn validate_runtime_id(runtime_id: &str) -> io::Result<()> {
    let bytes = runtime_id.as_bytes();
    let valid = bytes.len() == 26
        && matches!(bytes.first(), Some(b'0'..=b'7'))
        && bytes.iter().all(|byte| {
            matches!(byte, b'0'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'T' | b'V'..=b'Z')
        });
    if valid {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid runtime identifier",
        ))
    }
}

fn open_directory(path: &Path) -> io::Result<OwnedFd> {
    unix_fs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(os_error)
}

fn ensure_private_directory(parent: &OwnedFd, name: &OsStr) -> io::Result<OwnedFd> {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let fd = match unix_fs::openat(parent, name, flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(error) if error == rustix::io::Errno::NOENT => {
            match unix_fs::mkdirat(parent, name, PRIVATE_DIR) {
                Ok(()) => sync_dir(parent)?,
                Err(error) if error == rustix::io::Errno::EXIST => {}
                Err(error) => return Err(os_error(error)),
            }
            unix_fs::openat(parent, name, flags, Mode::empty()).map_err(os_error)?
        }
        Err(error) => return Err(os_error(error)),
    };
    unix_fs::fchmod(&fd, PRIVATE_DIR).map_err(os_error)?;
    Ok(fd)
}

fn legacy_signal_claim(signal: &wire::WireSignal, ordinal: u64) -> Option<LegacyClaim> {
    match signal {
        wire::WireSignal::SessionStarted {
            agent_id,
            execution_generation,
            session_id,
            resumable,
            replaces_session_id,
            ..
        } => Some(LegacyClaim {
            agent_id: agent_id.clone(),
            id: session_id.clone(),
            provider: None,
            generation: execution_generation.unwrap_or_default(),
            ordinal,
            resumable: *resumable,
            replaces: replaces_session_id.clone(),
            current: true,
        }),
        wire::WireSignal::SessionResumable {
            agent_id,
            execution_generation,
            session_id,
            ..
        } => Some(LegacyClaim {
            agent_id: agent_id.clone(),
            id: session_id.clone(),
            provider: None,
            generation: execution_generation.unwrap_or_default(),
            ordinal,
            resumable: true,
            replaces: None,
            current: false,
        }),
        _ => None,
    }
}

fn read_meta(dir: &OwnedFd) -> io::Result<Option<OutboxMeta>> {
    match read_regular_file(dir, META_FILE, MAX_META_BYTES) {
        Ok((bytes, _)) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| redacted_error("durable signal metadata is malformed")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// A validated durable envelope and its retained byte cost.
struct ReadEnvelope(String, Box<SignalEnvelope>, u64);

fn read_valid_envelope(dir: &OwnedFd, name: &str, limit: u64) -> io::Result<ReadEnvelope> {
    let (bytes, size) = read_regular_file(dir, name, limit)?;
    let mut json = String::from_utf8(bytes)
        .map_err(|_| redacted_error("durable signal record is malformed"))?;
    let (upgraded, decoded) = decode_persisted_envelope(&json)?;
    let sanitized = redacted_to_string(&decoded)
        .map_err(|_| redacted_error("durable signal redaction failed"))?;
    let decoded: SignalEnvelope = serde_json::from_str(&sanitized)
        .map_err(|_| redacted_error("durable signal redaction failed"))?;
    if upgraded || sanitized != json {
        json = redacted_to_string(&decoded)
            .map_err(|_| redacted_error("durable signal upgrade serialization failed"))?;
        if json.len() as u64 > limit {
            return Err(redacted_error(
                "upgraded durable signal record exceeds limit",
            ));
        }
        // The old entry remains authoritative until this rename and directory
        // fsync complete. A crash therefore leaves either a supported historic
        // record or its current replacement at the same FIFO ordinal.
        write_atomic(dir, name, json.as_bytes(), true)?;
        sync_dir(dir)?;
    }
    let envelope: SignalEnvelope = decoded;
    wire::validate_signal_envelope(&envelope)
        .map_err(|_| redacted_error("durable signal record is malformed"))?;
    let upgraded_size = envelope_size(&envelope)?;
    Ok(ReadEnvelope(
        json,
        Box::new(envelope),
        size.max(upgraded_size),
    ))
}

/// Only the immediately preceding wire protocol and the live protocol are
/// accepted from disk. A bump must preserve the preceding decoder.
const PERSISTED_SIGNAL_VERSIONS: &[u8] = &[36, wire::PROTOCOL_VERSION];

const _: () = assert!(
    PERSISTED_SIGNAL_VERSIONS.len() == 2
        && PERSISTED_SIGNAL_VERSIONS[0] + 1 == wire::PROTOCOL_VERSION
        && PERSISTED_SIGNAL_VERSIONS[1] == wire::PROTOCOL_VERSION,
    "persisted signal versions must cover the preceding and current protocol",
);

fn decode_persisted_envelope(json: &str) -> io::Result<(bool, SignalEnvelope)> {
    let version = serde_json::from_str::<PersistedEnvelopeVersion>(json)
        .map_err(|_| redacted_error("durable signal record is malformed"))?
        .v;
    if !PERSISTED_SIGNAL_VERSIONS.contains(&version) {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "durable signal protocol version is unsupported",
        ));
    }
    if version == wire::PROTOCOL_VERSION {
        return serde_json::from_str(json)
            .map(|envelope| (false, envelope))
            .map_err(|_| redacted_error("durable signal record is malformed"));
    }
    serde_json::from_str::<LiftedSignalEnvelope>(json)
        .map_err(|_| redacted_error("durable lifted signal record is malformed"))?
        .lift(version)
        .map(|envelope| (true, envelope))
}

#[derive(Deserialize)]
struct PersistedEnvelopeVersion {
    v: u8,
}

/// A persisted version whose signals the current schema already reads, so the
/// migration is the envelope-version lift alone. Parsing through a type of its
/// own keeps serde from accepting an unknown historic format as current data.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LiftedSignalEnvelope {
    v: u8,
    #[serde(default)]
    emitted_at: Option<u64>,
    #[serde(default)]
    ordinal: Option<u64>,
    kind: String,
    signal_id: Uuid,
    signal: wire::WireSignal,
}

impl LiftedSignalEnvelope {
    fn lift(self, version: u8) -> io::Result<SignalEnvelope> {
        if self.v != version
            || version >= wire::PROTOCOL_VERSION
            || !PERSISTED_SIGNAL_VERSIONS.contains(&version)
            || self.kind != "signal"
            || self.signal_id.is_nil()
        {
            return Err(redacted_error("durable lifted signal record is malformed"));
        }
        Ok(SignalEnvelope {
            emitted_at: self.emitted_at,
            ordinal: self.ordinal,
            v: wire::PROTOCOL_VERSION,
            kind: self.kind,
            signal_id: self.signal_id,
            signal: self.signal,
        })
    }
}

fn upgrade_codex_envelope_json(json: &mut String) -> io::Result<bool> {
    let (upgraded, envelope) = decode_persisted_envelope(json)?;
    if upgraded {
        *json = redacted_to_string(&envelope)
            .map_err(|_| redacted_error("codex envelope upgrade serialization failed"))?;
    }
    Ok(upgraded)
}

fn envelope_size(envelope: &SignalEnvelope) -> io::Result<u64> {
    redacted_to_vec(envelope)
        .map(|bytes| bytes.len() as u64)
        .map_err(|_| redacted_error("durable signal serialization failed"))
}

fn read_regular_file(dir: &OwnedFd, name: &str, limit: u64) -> io::Result<(Vec<u8>, u64)> {
    // Classify before open so a hostile FIFO cannot block the runtime during
    // recovery. O_NONBLOCK closes the remaining stat/open replacement race.
    let initial = unix_fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
    if !FileType::from_raw_mode(initial.st_mode).is_file()
        || initial.st_size < 0
        || initial.st_nlink != 1
    {
        return Err(redacted_error(
            "durable signal record is not a regular file",
        ));
    }
    let fd = unix_fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(os_error)?;
    let stat = unix_fs::fstat(&fd).map_err(os_error)?;
    if !FileType::from_raw_mode(stat.st_mode).is_file() || stat.st_size < 0 || stat.st_nlink != 1 {
        return Err(redacted_error(
            "durable signal record is not a regular file",
        ));
    }
    let size = stat.st_size as u64;
    if size > limit {
        return Err(redacted_error(
            "durable signal record exceeds recovery limit",
        ));
    }
    unix_fs::fchmod(&fd, PRIVATE_FILE).map_err(os_error)?;
    let file = File::from(fd);
    let mut bytes = Vec::with_capacity(size.min(limit) as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != size || bytes.len() as u64 > limit {
        return Err(redacted_error("durable signal record changed during read"));
    }
    Ok((bytes, size))
}

fn write_atomic(dir: &OwnedFd, final_name: &str, bytes: &[u8], replace: bool) -> io::Result<()> {
    let partial = PartialFile::create(dir, bytes)?;
    if let Err(error) = sync_file(&partial.file) {
        let _ = unlink_name(dir, &partial.temp_name);
        return Err(error);
    }
    partial.finish(dir, final_name, replace)
}

/// A private temp file whose bytes are written but not yet fsynced.
struct PartialFile {
    temp_name: String,
    file: File,
}

impl PartialFile {
    fn create(dir: &OwnedFd, bytes: &[u8]) -> io::Result<Self> {
        let temp_name = format!(".partial-{}", Uuid::new_v4().simple());
        let fd = unix_fs::openat(
            dir,
            temp_name.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            PRIVATE_FILE,
        )
        .map_err(os_error)?;
        let mut file = File::from(fd);
        if let Err(error) = unix_fs::fchmod(&file, PRIVATE_FILE)
            .map_err(os_error)
            .and_then(|()| file.write_all(bytes))
        {
            let _ = unlink_name(dir, &temp_name);
            return Err(error);
        }
        Ok(Self { temp_name, file })
    }

    /// Rename the (already fsynced) temp file to `final_name`.
    fn finish(self, dir: &OwnedFd, final_name: &str, replace: bool) -> io::Result<()> {
        drop(self.file);
        let renamed = if replace {
            unix_fs::renameat(dir, self.temp_name.as_str(), dir, final_name)
        } else {
            unix_fs::renameat_with(
                dir,
                self.temp_name.as_str(),
                dir,
                final_name,
                RenameFlags::NOREPLACE,
            )
        };
        if let Err(error) = renamed {
            let _ = unlink_name(dir, &self.temp_name);
            return Err(os_error(error));
        }
        harden_regular_file(dir, final_name)
    }
}

fn visit_directory_names(
    dir: &OwnedFd,
    mut visit: impl FnMut(OsString) -> io::Result<()>,
) -> io::Result<()> {
    #[cfg(test)]
    DIRECTORY_SCANS.with(|scans| scans.set(scans.get() + 1));
    let mut reader = Dir::read_from(dir).map_err(os_error)?;
    while let Some(entry) = reader.read() {
        let entry = entry.map_err(os_error)?;
        let name = entry.file_name().to_bytes();
        if name == b"." || name == b".." {
            continue;
        }
        visit(OsStr::from_bytes(name).to_owned())?;
    }
    Ok(())
}

fn ordinal_from_name(name: &str) -> Option<u64> {
    let digits = name.strip_suffix(ENTRY_SUFFIX)?;
    if digits.len() != 20 || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn export_cleanup_id_from_name(name: &str) -> Option<&str> {
    let id = name
        .strip_prefix(EXPORT_CLEANUP_PREFIX)?
        .strip_suffix(EXPORT_CLEANUP_SUFFIX)?;
    (!id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'))
    .then_some(id)
}

fn entry_name(ordinal: u64) -> String {
    format!("{ordinal:020}{ENTRY_SUFFIX}")
}

const REJECTED_REASON_SUFFIX: &str = ".reason.json";

/// Quarantine name stem of a control-plane-rejected entry. The envelope keeps
/// `ENTRY_SUFFIX`; its sidecar adds `REJECTED_REASON_SUFFIX`.
fn rejected_quarantine_base(signal_id: Uuid, ordinal: u64) -> String {
    format!("rejected-{signal_id}-{ordinal:020}")
}

#[derive(Default)]
struct RecoveryDiagnostics {
    recovered: usize,
    quarantined: usize,
    discarded: usize,
    /// Acknowledged exit records kept without an envelope this build cannot read.
    compacted: usize,
    /// Records set aside because their envelope's protocol is outside
    /// `PERSISTED_SIGNAL_VERSIONS`.
    unsupported_version: usize,
    /// Older quarantine files removed to make room.
    evicted: usize,
}

impl RecoveryDiagnostics {
    fn any(&self) -> bool {
        self.recovered != 0
            || self.quarantined != 0
            || self.discarded != 0
            || self.compacted != 0
            || self.unsupported_version != 0
            || self.evicted != 0
    }

    fn log(&self) {
        if self.any() {
            tracing::warn!(
                recovered = self.recovered,
                quarantined = self.quarantined,
                discarded = self.discarded,
                compacted = self.compacted,
                unsupported_version = self.unsupported_version,
                evicted = self.evicted,
                "durable signal outbox recovered corrupt records"
            );
        }
    }
}

/// Files and bytes held by one quarantine directory.
#[derive(Debug, Default)]
struct QuarantineState {
    count: usize,
    bytes: u64,
}

impl QuarantineState {
    fn fits(&self, entries: usize, bytes: u64) -> bool {
        self.count
            .checked_add(entries)
            .is_some_and(|count| count <= MAX_QUARANTINE_ENTRIES)
            && self
                .bytes
                .checked_add(bytes)
                .is_some_and(|total| total <= MAX_QUARANTINE_BYTES)
    }
}

/// Files of one piece of quarantined evidence: a corrupt record alone, or a
/// rejected envelope with its reason sidecar. Its age is its newest mtime.
struct QuarantineGroup {
    age: (i64, i64),
    key: Vec<u8>,
    names: Vec<OsString>,
    bytes: u64,
}

fn quarantine_group_key(name: &[u8]) -> &[u8] {
    name.strip_suffix(REJECTED_REASON_SUFFIX.as_bytes())
        .or_else(|| name.strip_suffix(ENTRY_SUFFIX.as_bytes()))
        .unwrap_or(name)
}

/// Make room for `entries` new files of `bytes` in total by evicting the
/// oldest evidence groups first. The quota is recounted from the directory,
/// and anything other than a singly linked regular file is removed
/// uncounted. Returns the number of files evicted, or `None`, evicting
/// nothing, when the new files exceed the quota even of an empty quarantine.
fn make_quarantine_room(
    quarantine: &OwnedFd,
    state: &mut QuarantineState,
    entries: usize,
    bytes: u64,
) -> io::Result<Option<usize>> {
    if !QuarantineState::default().fits(entries, bytes) {
        return Ok(None);
    }
    if state.fits(entries, bytes) {
        return Ok(Some(0));
    }
    let mut groups: HashMap<Vec<u8>, QuarantineGroup> = HashMap::new();
    let mut counted = QuarantineState::default();
    visit_directory_names(quarantine, |name| {
        let stat = match unix_fs::statat(quarantine, &name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(error) if error == rustix::io::Errno::NOENT => return Ok(()),
            Err(error) => return Err(os_error(error)),
        };
        if !FileType::from_raw_mode(stat.st_mode).is_file() || stat.st_nlink != 1 {
            return remove_entry(quarantine, &name);
        }
        let size = stat.st_size.max(0) as u64;
        let age = (stat.st_mtime as i64, stat.st_mtime_nsec as i64);
        let key = quarantine_group_key(name.as_bytes()).to_vec();
        let group = groups
            .entry(key.clone())
            .or_insert_with(|| QuarantineGroup {
                age,
                key,
                names: Vec::new(),
                bytes: 0,
            });
        group.age = group.age.max(age);
        group.bytes = group.bytes.saturating_add(size);
        group.names.push(name);
        counted.count = counted.count.saturating_add(1);
        counted.bytes = counted.bytes.saturating_add(size);
        Ok(())
    })?;
    *state = counted;
    let mut groups = groups.into_values().collect::<Vec<_>>();
    groups.sort_unstable_by(|left, right| (left.age, &left.key).cmp(&(right.age, &right.key)));
    let mut evicted = 0usize;
    for group in groups {
        if state.fits(entries, bytes) {
            break;
        }
        for name in &group.names {
            remove_entry(quarantine, name)?;
        }
        state.count = state.count.saturating_sub(group.names.len());
        state.bytes = state.bytes.saturating_sub(group.bytes);
        evicted = evicted.saturating_add(group.names.len());
    }
    sync_dir(quarantine)?;
    Ok(Some(evicted))
}

/// Move `name` into the quarantine, evicting older evidence when the quota is
/// full. The moved file's mtime is set to now, which is its eviction age. A
/// special, multiply linked, or oversized file is removed instead.
fn quarantine_name<N: AsRef<OsStr>>(
    source: &OwnedFd,
    quarantine: &OwnedFd,
    name: N,
    state: &mut QuarantineState,
    diagnostics: &mut RecoveryDiagnostics,
) -> io::Result<()> {
    let name = name.as_ref();
    let stat = match unix_fs::statat(source, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(error) if error == rustix::io::Errno::NOENT => return Ok(()),
        Err(error) => return Err(os_error(error)),
    };
    let is_regular = FileType::from_raw_mode(stat.st_mode).is_file() && stat.st_nlink == 1;
    let size = stat.st_size.max(0) as u64;
    let room = if is_regular {
        make_quarantine_room(quarantine, state, 1, size)?
    } else {
        None
    };
    if let Some(evicted) = room {
        diagnostics.evicted = diagnostics.evicted.saturating_add(evicted);
        let target = format!("record-{}", Uuid::new_v4().simple());
        match unix_fs::renameat(source, name, quarantine, target.as_str()) {
            Ok(()) => {
                let retained = match hardened_regular_file(quarantine, &target)? {
                    Some((file, retained_size)) if state.fits(1, retained_size) => {
                        file.set_modified(std::time::SystemTime::now())?;
                        Some(retained_size)
                    }
                    Some(_) | None => None,
                };
                if let Some(retained_size) = retained {
                    state.count += 1;
                    state.bytes += retained_size;
                    diagnostics.quarantined = diagnostics.quarantined.saturating_add(1);
                } else {
                    remove_entry(quarantine, &target)?;
                    diagnostics.discarded = diagnostics.discarded.saturating_add(1);
                }
            }
            Err(error) if error == rustix::io::Errno::NOENT => {}
            Err(error) => return Err(os_error(error)),
        }
    } else {
        match remove_entry(source, name) {
            Ok(()) => diagnostics.discarded = diagnostics.discarded.saturating_add(1),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    sync_dir(source)?;
    sync_dir(quarantine)
}

/// Harden every existing quarantine file, remove anything else, and trim the
/// directory to its quota oldest-first.
fn bound_existing_quarantine(
    quarantine: &OwnedFd,
    diagnostics: &mut RecoveryDiagnostics,
) -> io::Result<QuarantineState> {
    let mut state = QuarantineState::default();
    visit_directory_names(quarantine, |name| {
        match hardened_regular_size(quarantine, &name)? {
            Some(size) => {
                state.count = state.count.saturating_add(1);
                state.bytes = state.bytes.saturating_add(size);
            }
            None => remove_entry(quarantine, &name)?,
        }
        Ok(())
    })?;
    if let Some(evicted) = make_quarantine_room(quarantine, &mut state, 0, 0)? {
        diagnostics.evicted = diagnostics.evicted.saturating_add(evicted);
    }
    sync_dir(quarantine)?;
    Ok(state)
}

fn unlink_name<N: AsRef<OsStr>>(dir: &OwnedFd, name: N) -> io::Result<()> {
    unix_fs::unlinkat(dir, name.as_ref(), AtFlags::empty()).map_err(os_error)
}

/// Remove any entry type without following symlinks. Directory children are
/// renamed to one private marker before descent; `..` then returns to that held
/// parent. This keeps descriptor use and Rust stack depth constant even for an
/// attacker-created chain deeper than RLIMIT_NOFILE.
fn remove_entry<N: AsRef<OsStr>>(parent: &OwnedFd, name: N) -> io::Result<()> {
    let root_name = name.as_ref().to_owned();
    let stat = match unix_fs::statat(parent, &root_name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(error) if error == rustix::io::Errno::NOENT => return Ok(()),
        Err(error) => return Err(os_error(error)),
    };
    if !FileType::from_raw_mode(stat.st_mode).is_dir() {
        return unlink_name(parent, &root_name);
    }

    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut current =
        unix_fs::openat(parent, &root_name, flags, Mode::empty()).map_err(os_error)?;
    let marker = OsString::from(format!(".delete-{}", Uuid::new_v4().simple()));
    let mut depth = 0usize;

    loop {
        let Some(child_name) = first_directory_name(&current)? else {
            if depth == 0 {
                drop(current);
                return unix_fs::unlinkat(parent, &root_name, AtFlags::REMOVEDIR).map_err(os_error);
            }
            let up = unix_fs::openat(&current, "..", flags, Mode::empty()).map_err(os_error)?;
            drop(current);
            match unix_fs::unlinkat(&up, &marker, AtFlags::REMOVEDIR) {
                Ok(()) | Err(rustix::io::Errno::NOENT) => {}
                Err(error) => return Err(os_error(error)),
            }
            current = up;
            depth -= 1;
            continue;
        };

        let child_stat = match unix_fs::statat(&current, &child_name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(error) if error == rustix::io::Errno::NOENT => continue,
            Err(error) => return Err(os_error(error)),
        };
        if !FileType::from_raw_mode(child_stat.st_mode).is_dir() {
            match unlink_name(&current, &child_name) {
                Ok(()) => {}
                Err(error)
                    if matches!(
                        error.raw_os_error(),
                        Some(code) if code == rustix::io::Errno::NOENT.raw_os_error()
                            || code == rustix::io::Errno::ISDIR.raw_os_error()
                    ) => {}
                Err(error) => return Err(error),
            }
            continue;
        }

        if child_name != marker {
            match unix_fs::renameat_with(
                &current,
                &child_name,
                &current,
                &marker,
                RenameFlags::NOREPLACE,
            ) {
                Ok(()) => {}
                Err(error)
                    if error == rustix::io::Errno::NOENT || error == rustix::io::Errno::EXIST =>
                {
                    continue;
                }
                Err(error) => return Err(os_error(error)),
            }
        }
        match unix_fs::openat(&current, &marker, flags, Mode::empty()) {
            Ok(child) => {
                current = child;
                depth = depth.saturating_add(1);
            }
            Err(error)
                if error == rustix::io::Errno::NOENT
                    || error == rustix::io::Errno::NOTDIR
                    || error == rustix::io::Errno::LOOP => {}
            Err(error) => return Err(os_error(error)),
        }
    }
}

fn first_directory_name(dir: &OwnedFd) -> io::Result<Option<OsString>> {
    let mut reader = Dir::read_from(dir).map_err(os_error)?;
    while let Some(entry) = reader.read() {
        let entry = entry.map_err(os_error)?;
        let name = entry.file_name().to_bytes();
        if name != b"." && name != b".." {
            return Ok(Some(OsStr::from_bytes(name).to_owned()));
        }
    }
    Ok(None)
}

fn harden_regular_file(dir: &OwnedFd, name: &str) -> io::Result<()> {
    let stat = unix_fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
    if !FileType::from_raw_mode(stat.st_mode).is_file() {
        return Ok(());
    }
    let fd = unix_fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(os_error)?;
    unix_fs::fchmod(&fd, PRIVATE_FILE).map_err(os_error)
}

/// Open, validate, chmod, and revalidate one quarantine file without following
/// links. Returning `None` means the name is absent, special, multiply linked,
/// or was replaced during inspection and must not consume trusted quota.
fn hardened_regular_size<N: AsRef<OsStr>>(dir: &OwnedFd, name: N) -> io::Result<Option<u64>> {
    Ok(hardened_regular_file(dir, name)?.map(|(_, size)| size))
}

/// `hardened_regular_size` that also returns the validated, read-only
/// descriptor of the file.
fn hardened_regular_file<N: AsRef<OsStr>>(
    dir: &OwnedFd,
    name: N,
) -> io::Result<Option<(File, u64)>> {
    let name = name.as_ref();
    let initial = match unix_fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if FileType::from_raw_mode(stat.st_mode).is_file() && stat.st_nlink == 1 => stat,
        Ok(_) => return Ok(None),
        Err(error) if error == rustix::io::Errno::NOENT => return Ok(None),
        Err(error) => return Err(os_error(error)),
    };
    let fd = match unix_fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => fd,
        Err(
            rustix::io::Errno::NOENT
            | rustix::io::Errno::LOOP
            | rustix::io::Errno::ISDIR
            | rustix::io::Errno::NXIO,
        ) => {
            return Ok(None);
        }
        Err(error) => return Err(os_error(error)),
    };
    let opened = unix_fs::fstat(&fd).map_err(os_error)?;
    if !FileType::from_raw_mode(opened.st_mode).is_file()
        || opened.st_nlink != 1
        || opened.st_size < 0
    {
        return Ok(None);
    }
    unix_fs::fchmod(&fd, PRIVATE_FILE).map_err(os_error)?;
    let named = match unix_fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => stat,
        Err(error) if error == rustix::io::Errno::NOENT => return Ok(None),
        Err(error) => return Err(os_error(error)),
    };
    if opened.st_dev != named.st_dev
        || opened.st_ino != named.st_ino
        || initial.st_dev != opened.st_dev
        || initial.st_ino != opened.st_ino
    {
        return Ok(None);
    }
    Ok(Some((File::from(fd), opened.st_size as u64)))
}

/// Most threads one batch fsync uses.
const SYNC_THREADS: usize = 16;

/// Fsync `files` from up to `SYNC_THREADS` threads at once. On ext4,
/// concurrent fsyncs join one journal commit, so a batch costs about one
/// commit instead of one per file.
fn sync_files(files: &[&File]) -> io::Result<()> {
    if files.len() <= 1 {
        return files.iter().try_for_each(|file| sync_file(file));
    }
    let chunk = files.len().div_ceil(SYNC_THREADS);
    std::thread::scope(|scope| {
        let workers: Vec<_> = files
            .chunks(chunk)
            .map(|group| scope.spawn(move || group.iter().try_for_each(|file| sync_file(file))))
            .collect();
        let mut result = Ok(());
        for worker in workers {
            let synced = worker
                .join()
                .unwrap_or_else(|_| Err(redacted_error("durable signal fsync thread panicked")));
            if result.is_ok() {
                result = synced;
            }
        }
        result
    })
}

fn sync_file(file: &File) -> io::Result<()> {
    #[cfg(test)]
    {
        let _ = file;
        Ok(())
    }
    #[cfg(not(test))]
    file.sync_all()
}

fn sync_dir(dir: &OwnedFd) -> io::Result<()> {
    #[cfg(test)]
    {
        let _ = dir;
        Ok(())
    }
    #[cfg(not(test))]
    unix_fs::fsync(dir).map_err(os_error)
}

fn os_error(error: rustix::io::Errno) -> io::Error {
    io::Error::from_raw_os_error(error.raw_os_error())
}

fn redacted_error(message: &'static str) -> io::Error {
    io::Error::other(message)
}

/// The record's envelope is from a protocol outside `PERSISTED_SIGNAL_VERSIONS`,
/// not damaged. An OS error of the same kind does not count.
fn is_unsupported_version(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::Unsupported && error.raw_os_error().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AgentId, ExitReason};
    use futures_util::{SinkExt, StreamExt};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::{symlink, MetadataExt};
    use std::path::PathBuf;
    use std::time::Duration;

    const RUNTIME_ID: &str = "01TEST00000000000000000000";

    #[tokio::test]
    async fn full_removal_keeps_queued_session_signals_without_reimport_after_trash() {
        use crate::engine::RuntimeEngine;
        let work = tempfile::tempdir().unwrap();
        let repos = work.path().join("repos");
        let codex = work.path().join(TEST_CODEX_HOME);
        let agent_id = AgentId::new("41");
        let store = DurableSignalStore::open(work.path(), RUNTIME_ID)
            .await
            .unwrap();
        store
            .publish_codex_candidate(
                codex_started("41", 1, "old-thread"),
                "sessions/old.jsonl".into(),
            )
            .await
            .unwrap();
        store
            .persist(Signal::SessionResumable {
                agent_id: agent_id.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(Uuid::new_v4()),
                session_id: "old-thread".into(),
            })
            .await
            .unwrap();
        let pending = store.pending_window(vec![], 10, 10).await.unwrap();
        assert_eq!(pending.entries.len(), 2);
        drop(store);

        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let store = Arc::new(
            DurableSignalStore::open_for_runtime(
                work.path(),
                RUNTIME_ID,
                codex.clone(),
                engine.conversation_records(),
                crate::blocking::short_executor().clone(),
                #[cfg(feature = "test-support")]
                None,
            )
            .await
            .unwrap(),
        );
        assert!(store.lock().unwrap().meta.legacy_conversations_captured);
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let journal = repos.join("runtime/.sessions/41");
        assert!(fs::read_to_string(&journal).unwrap().contains("old-thread"));
        let result = engine
            .handle_command(crate::types::Command::RemoveAgent { agent_id })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, serde_json::json!({"done": true}));
        assert!(store
            .codex_candidate("41".into(), 1, "old-thread".into())
            .await
            .unwrap()
            .is_none());
        assert!(!journal.exists());
        drop((engine, store));

        let trash = repos.join("runtime/.trash");
        for entry in fs::read_dir(trash).unwrap() {
            fs::remove_dir_all(entry.unwrap().path()).unwrap();
        }
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos));
        let store = DurableSignalStore::open_for_runtime(
            work.path(),
            RUNTIME_ID,
            codex,
            engine.conversation_records(),
            crate::blocking::short_executor().clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .await
        .unwrap();
        let after = store.pending_window(vec![], 10, 10).await.unwrap();
        assert_eq!(
            after
                .entries
                .iter()
                .map(|e| (e.ordinal, e.signal_id))
                .collect::<Vec<_>>(),
            pending
                .entries
                .iter()
                .map(|e| (e.ordinal, e.signal_id))
                .collect::<Vec<_>>()
        );
        assert!(!journal.exists());
    }

    #[tokio::test]
    async fn legacy_conversation_recovery_is_idempotent_before_the_capture_marker() {
        let work = tempfile::tempdir().unwrap();
        let runtime = work.path().join("runtime");
        let open_records = || {
            ConversationRecords::new(crate::safe_remove::PinnedRoot::admit(&runtime, true).unwrap())
        };
        let seed = DurableSignalStore::open(work.path(), RUNTIME_ID)
            .await
            .unwrap();
        seed.persist(codex_started("41", 1, "captured-thread"))
            .await
            .unwrap();
        drop(seed);
        let open = |records: &ConversationRecords| {
            DurableSignalOutbox::open_with_recovery_gate(
                work.path(),
                RUNTIME_ID,
                work.path().join(TEST_CODEX_HOME),
                Some(records),
                None,
            )
            .unwrap()
        };
        let mut outbox = open(&open_records());
        let journal = runtime.join(".sessions/41");
        let prior = fs::read(&journal).unwrap();
        assert!(outbox.meta.legacy_conversations_captured);
        outbox.meta.legacy_conversations_captured = false;
        outbox.persist_meta().unwrap();
        drop(outbox);

        let recovered = open(&open_records());
        assert!(recovered.meta.legacy_conversations_captured);
        assert_eq!(fs::read(journal).unwrap(), prior);
    }

    #[tokio::test]
    async fn removal_waits_for_staged_legacy_retry_after_the_capture_marker() {
        use crate::engine::RuntimeEngine;
        use crate::types::Command;
        let work = tempfile::tempdir().unwrap();
        let repos = work.path().join("repos");
        let codex = work.path().join(TEST_CODEX_HOME);
        let engine = RuntimeEngine::new().with_repos_dir(Some(repos.clone()));
        let blocked = repos.join("runtime/.sessions");
        fs::write(&blocked, "cannot open journal directory").unwrap();
        let seed = DurableSignalStore::open(work.path(), RUNTIME_ID)
            .await
            .unwrap();
        seed.persist(codex_started("41", 1, "staged-thread"))
            .await
            .unwrap();
        drop(seed);
        let store = Arc::new(
            DurableSignalStore::open_for_runtime(
                work.path(),
                RUNTIME_ID,
                codex.clone(),
                engine.conversation_records(),
                crate::blocking::short_executor().clone(),
                #[cfg(feature = "test-support")]
                None,
            )
            .await
            .unwrap(),
        );
        assert!(store.lock().unwrap().meta.legacy_conversations_captured);
        assert_eq!(store.lock().unwrap().conversation_copies.len(), 1);
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let remove = Command::RemoveCheckout {
            agent_id: AgentId::new("41"),
        };
        let busy = engine
            .handle_command(remove.clone())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(busy, serde_json::json!({"done": false, "retrySoon": true}));
        drop((engine, store));
        fs::remove_file(&blocked).unwrap();

        let engine = RuntimeEngine::new().with_repos_dir(Some(repos));
        let store = Arc::new(
            DurableSignalStore::open_for_runtime(
                work.path(),
                RUNTIME_ID,
                codex,
                engine.conversation_records(),
                crate::blocking::short_executor().clone(),
                #[cfg(feature = "test-support")]
                None,
            )
            .await
            .unwrap(),
        );
        assert!(store.lock().unwrap().conversation_copies.is_empty());
        assert!(fs::read_to_string(blocked.join("41"))
            .unwrap()
            .contains("staged-thread"));
        engine.install_durable_signal_store(store).await.unwrap();
        let result = engine.handle_command(remove).await.unwrap().unwrap();
        assert_eq!(result["done"], true);
        assert_eq!(result["session"]["id"], "staged-thread");
    }

    #[tokio::test]
    async fn legacy_conversation_recovery_copies_every_source_before_outbox_repair() {
        let work = tempfile::tempdir().unwrap();
        let runtime = work.path().join("runtime");
        let records = ConversationRecords::new(
            crate::safe_remove::PinnedRoot::admit(&runtime, true).unwrap(),
        );
        let codex = work.path().join(TEST_CODEX_HOME);
        let mut outbox = DurableSignalOutbox::open(work.path(), RUNTIME_ID).unwrap();
        let locator = retention::Sidecar::Session(retention::SessionLocator {
            agent_id: "41".into(),
            revision: Uuid::new_v4(),
            generation: 1,
            ordinal: 1,
            git: false,
            cwd: None,
            rollout: None,
            session_id: Some("locator".into()),
            execution: None,
            archived_checkout: None,
        });
        write_atomic(
            &outbox.dir,
            &format!("metadata.retention.v1.session.{}.json", hex_encode("41")),
            &serde_json::to_vec(&locator).unwrap(),
            false,
        )
        .unwrap();
        let mut exit = owned_exited_record("42", Uuid::new_v4());
        exit.live_session_facts.session_id = Some("exit".into());
        outbox.write_exited_agent(&exit).unwrap();
        let store = store_for(outbox);
        let marker = candidate_with_marker(&store, "43").await;
        let marker_path = codex_dir(&codex).join(codex_marker_name(
            &marker.agent_id,
            marker.execution_generation,
            &marker.session_id,
        ));
        let saved_marker = fs::read(&marker_path).unwrap();
        let marker_pending = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&marker_pending, marker_pending.signal_id)
            .await
            .unwrap();
        fs::remove_file(codex_dir(&codex).join(codex_candidate_name(
            &marker.agent_id,
            marker.execution_generation,
            &marker.session_id,
        )))
        .unwrap();
        let candidate = store
            .publish_codex_candidate(
                codex_started("44", 3, "cached-candidate"),
                "sessions/rollout.jsonl".into(),
            )
            .await
            .unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap();
        store
            .persist(codex_started("45", 2, "pending-start"))
            .await
            .unwrap();
        store
            .persist(Signal::SessionResumable {
                agent_id: AgentId::new("46"),
                execution_generation: Some(6),
                spawn_incarnation_id: Some(Uuid::new_v4()),
                session_id: "pending-resumable".into(),
            })
            .await
            .unwrap();
        drop(store);
        // Keep only an unfinished marker for this conversation, without its
        // candidate or a queued SessionResumable to supply the same fact.
        fs::write(marker_path, saved_marker).unwrap();

        let outbox = DurableSignalOutbox::open_with_recovery_gate(
            work.path(),
            RUNTIME_ID,
            codex,
            Some(&records),
            None,
        )
        .unwrap();
        let journal = |agent: &str| {
            fs::read_to_string(runtime.join(".sessions").join(agent))
                .unwrap_or_else(|error| panic!("missing evidence for {agent}: {error}"))
        };
        for (agent, id, provider, resumable) in [
            ("41", "locator", "null", true),
            ("42", "exit", "null", false),
            ("43", "session", "\"codex\"", true),
            ("44", "cached-candidate", "\"codex\"", false),
            ("45", "pending-start", "null", false),
            ("46", "pending-resumable", "null", true),
        ] {
            let text = journal(agent);
            assert!(
                text.contains(&format!("\"id\":\"{id}\"")),
                "{agent}: {text}"
            );
            assert!(
                text.contains(&format!("\"provider\":{provider}")),
                "{agent}: {text}"
            );
            assert!(
                text.contains(&format!("\"resumable\":{resumable}")),
                "{agent}: {text}"
            );
        }
        let store = store_for(outbox);
        assert!(store.promote_codex_candidate(candidate).await.unwrap());
        assert!(journal("44").contains("\"resumable\":true"));
    }

    #[test]
    fn legacy_conversations_survive_failed_copy_and_retry_with_or_without_restart() {
        for restart in [false, true] {
            let work = tempfile::tempdir().unwrap();
            let runtime = work.path().join("runtime");
            fs::create_dir(&runtime).unwrap();
            let blocked = runtime.join(".sessions");
            fs::write(&blocked, b"not a directory").unwrap();
            let open_records = || {
                ConversationRecords::new(
                    crate::safe_remove::PinnedRoot::admit(&runtime, false).unwrap(),
                )
            };
            let mut outbox = DurableSignalOutbox::open(work.path(), RUNTIME_ID).unwrap();
            let claim = LegacyClaim {
                agent_id: "41".into(),
                id: "survives-repair".into(),
                provider: Some(ConversationProvider::Codex),
                generation: 1,
                ordinal: 4,
                resumable: true,
                replaces: None,
                current: true,
            };
            let mut records = open_records();
            outbox
                .import_conversations(&records, vec![claim], true)
                .unwrap();
            assert_eq!(outbox.conversation_copies.len(), 1);
            fs::remove_file(&blocked).unwrap();
            if restart {
                drop(outbox);
                records = open_records();
                outbox = DurableSignalOutbox::open_with_recovery_gate(
                    work.path(),
                    RUNTIME_ID,
                    work.path().join(TEST_CODEX_HOME),
                    Some(&records),
                    None,
                )
                .unwrap();
            } else {
                outbox
                    .import_conversations(&records, Vec::new(), false)
                    .unwrap();
            }
            assert!(outbox.conversation_copies.is_empty());
            assert!(fs::read_to_string(blocked.join("41"))
                .unwrap()
                .contains("survives-repair"));
        }
    }

    #[test]
    fn unreadable_legacy_copy_does_not_prevent_outbox_open() {
        let work = tempfile::tempdir().unwrap();
        let root = crate::safe_remove::PinnedRoot::admit(work.path(), false).unwrap();
        let records = ConversationRecords::new(root);
        let name = format!("{CONVERSATION_COPY_PREFIX}fixture.json");
        let outbox = DurableSignalOutbox::open(work.path(), RUNTIME_ID).unwrap();
        write_atomic(&outbox.dir, &name, b"not json", false).unwrap();
        drop(outbox);
        let mut outbox = DurableSignalOutbox::open_with_recovery_gate(
            work.path(),
            RUNTIME_ID,
            work.path().join(TEST_CODEX_HOME),
            Some(&records),
            None,
        )
        .unwrap();
        assert!(outbox.conversation_copies.is_empty());
        assert!(outbox.logged_bad_copies.contains(&name));

        outbox
            .stage_conversations(&[LegacyClaim {
                agent_id: "41".into(),
                id: "kept-after-retry".into(),
                provider: None,
                generation: 1,
                ordinal: 1,
                resumable: true,
                replaces: None,
                current: true,
            }])
            .unwrap();
        outbox.fail_conversation_copy_read = true;
        assert!(outbox
            .import_conversations(&records, Vec::new(), false)
            .is_err());
        assert_eq!(outbox.conversation_copies.len(), 1);
        outbox.fail_conversation_copy_read = false;
        outbox
            .import_conversations(&records, Vec::new(), false)
            .unwrap();
        assert!(outbox.conversation_copies.is_empty());
        assert!(fs::read_to_string(work.path().join(".sessions/41"))
            .unwrap()
            .contains("kept-after-retry"));
    }

    #[tokio::test]
    async fn redaction_outbox_persists_clean_content_and_replays_it_after_restart() {
        let secret = "OUTBOX_OPENED_SECRET_1202\n\"\\";
        crate::redaction::register(secret.as_bytes()).unwrap();
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let signal = Signal::SpawnFailed {
            failed_repo_url: None,
            agent_id: AgentId::new("1"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(Uuid::new_v4()),
            error: secret.into(),
            error_class: None,
        };
        store.persist(signal).await.unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        let value: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(value["signal"]["error"], "[redacted]");
        let entry = outbox_path(root.path()).join(entry_name(pending.ordinal));
        let disk: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&entry).unwrap()).unwrap();
        assert_eq!(disk["signal"]["error"], "[redacted]");
        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(
            reopened.pending().await.unwrap().unwrap().signal_id,
            pending.signal_id
        );
        let replay: serde_json::Value =
            serde_json::from_str(&reopened.pending().await.unwrap().unwrap().json).unwrap();
        assert_eq!(replay["signal"]["error"], "[redacted]");
    }

    #[test]
    fn redaction_outbox_embedded_candidate_envelope_preserves_metadata() {
        let secret = "OUTBOX_EMBEDDED_SECRET_1202";
        crate::redaction::register(secret.as_bytes()).unwrap();
        let envelope = serde_json::json!({"v":wire::PROTOCOL_VERSION,"kind":"signal", "signalId":Uuid::new_v4(),
            "signal":{"type":"AuthFailed","adapterType":"codex","error":secret}});
        let value =
            serde_json::json!({"version":1,"agentId":secret,"envelopeJson":envelope.to_string()});
        let clean: serde_json::Value =
            serde_json::from_slice(&redacted_to_vec(&value).unwrap()).unwrap();
        assert_eq!(clean["agentId"], secret);
        let embedded: serde_json::Value =
            serde_json::from_str(clean["envelopeJson"].as_str().unwrap()).unwrap();
        assert_eq!(embedded["signal"]["error"], "[redacted]");
        assert_eq!(embedded["signal"]["adapterType"], "codex");
    }

    /// Candidate file names on disk embed this digest, so its encoding must
    /// stay byte-identical. Expected value is `sha256(b"agent-1\0" ++
    /// 7u64.to_be_bytes() ++ b"\0sess-1")`, computed with `sha256sum`.
    #[test]
    fn codex_record_digest_is_the_lowercase_sha256_hex_of_its_fields() {
        assert_eq!(
            codex_record_digest("agent-1", 7, "sess-1"),
            "5dafdb01d7943d18ec2352d4e537ee2950dff79c780e456ffadd8afd346c18ba"
        );
    }

    fn exited(id: &str) -> Signal {
        Signal::AgentExited {
            agent_id: AgentId::new(id),
            execution_generation: Some(0),
            spawn_incarnation_id: Some(Uuid::nil()),
            exit_code: Some(0),
            signal: None,
            exit_reason: ExitReason::Stopped,
        }
    }

    fn outbox_path(root: &Path) -> PathBuf {
        root.join(".unc").join(OUTBOX_ROOT).join(RUNTIME_ID)
    }

    fn store_for(outbox: DurableSignalOutbox) -> DurableSignalStore {
        let (persisted_tx, _) = watch::channel(outbox.meta.next);
        let agent_tasks = outbox.agent_tasks.clone();
        let (capacity_tx, _) = watch::channel(0);
        let (acked_tx, _) = watch::channel(outbox.meta.head);
        let outbox = Arc::new(Mutex::new(outbox));
        let writer = DiskWriter::new(
            outbox.clone(),
            acked_tx.clone(),
            persisted_tx.clone(),
            #[cfg(feature = "test-support")]
            None,
        )
        .unwrap();
        DurableSignalStore {
            outbox,
            writer,
            #[cfg(feature = "test-support")]
            persist_gate: None,
            #[cfg(test)]
            fetch_hook: std::sync::OnceLock::new(),
            capacity_tx,
            persisted_tx,
            acked_tx,
            export_producers: Arc::new(Mutex::new(HashMap::new())),
            agent_tasks,
            telemetry: std::sync::OnceLock::new(),
        }
    }

    fn persisted_fixture_version(envelope: &mut serde_json::Value, version: u8) {
        envelope["v"] = version.into();
    }

    fn rewrite_embedded_envelope_version(path: &Path, version: u8) {
        let mut record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let envelope_json = record["envelopeJson"].as_str().unwrap();
        let mut envelope: serde_json::Value = serde_json::from_str(envelope_json).unwrap();
        persisted_fixture_version(&mut envelope, version);
        record["envelopeJson"] = serde_json::Value::String(envelope.to_string());
        std::fs::write(path, serde_json::to_vec(&record).unwrap()).unwrap();
    }

    fn embedded_envelope(path: &Path) -> serde_json::Value {
        let record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        serde_json::from_str(record["envelopeJson"].as_str().unwrap()).unwrap()
    }

    /// Set the mtime of `path` to `seconds` after the epoch.
    fn set_age(path: &Path, seconds: u64) {
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(seconds))
            .unwrap();
    }

    /// The single outbox recovery warning captured in `logs`.
    fn recovery_line(logs: &crate::test_logs::CapturedLogs) -> String {
        let lines = logs.lines("durable signal outbox recovered corrupt records");
        assert_eq!(lines.len(), 1, "{lines:?}");
        lines[0].clone()
    }

    fn logged_count(line: &str, field: &str) -> usize {
        line.split_whitespace()
            .find_map(|part| part.strip_prefix(field)?.strip_prefix('=')?.parse().ok())
            .unwrap_or_else(|| panic!("{field} missing from {line}"))
    }

    fn quarantine_names(quarantine: &Path) -> BTreeSet<String> {
        fs::read_dir(quarantine)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    fn owned_exited_record(agent_id: &str, incarnation: Uuid) -> ExitedAgentRecord {
        ExitedAgentRecord {
            version: 2,
            agent_id: agent_id.to_owned(),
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
            worktree: Some(DurableRelativePath {
                relative: format!("repo/{agent_id}"),
                root_device: 1,
                root_inode: 2,
                target_device: 3,
                target_inode: 4,
            }),
            bare_repo: Some(DurableRelativePath {
                relative: "repo.git".into(),
                root_device: 5,
                root_inode: 6,
                target_device: 0,
                target_inode: 0,
            }),
            runtime_private: Some(DurableRelativePath {
                relative: agent_id.to_owned(),
                root_device: 7,
                root_inode: 8,
                target_device: 0,
                target_inode: 0,
            }),
            agent_dir: Some(DurableRelativePath {
                relative: agent_id.to_owned(),
                root_device: 9,
                root_inode: 10,
                target_device: 0,
                target_inode: 0,
            }),
            live_session_facts: DurableLiveSessionFacts {
                session_id: None,
                codex_rollout: Some(DurableRelativePath {
                    relative: "sessions/2026/rollout.jsonl".into(),
                    root_device: 11,
                    root_inode: 12,
                    target_device: 0,
                    target_inode: 0,
                }),
            },
            review_reservation: false,
            physical_cleanup_complete: false,
            installed_checkout: false,
            superseded: Vec::new(),
        }
    }

    fn exact_exit(agent_id: &str, incarnation: Uuid) -> Signal {
        Signal::AgentExited {
            agent_id: AgentId::new(agent_id),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(incarnation),
            exit_code: Some(23),
            signal: Some("SIGTERM".into()),
            exit_reason: ExitReason::Error,
        }
    }

    #[tokio::test]
    async fn removal_terminal_above_quota_reopens_and_stays_after_ordinary_signals() {
        let root = tempfile::tempdir().unwrap();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        let dir = outbox_path(root.path());
        let signal = Signal::AuthFailed {
            adapter_type: "codex".into(),
            error: "test".into(),
        };
        for ordinal in 0..MAX_ENTRIES as u64 {
            let frame = wire::signal_to_wire(&signal, None)
                .into_envelope(Uuid::from_u128(ordinal as u128 + 1))
                .with_delivery_metadata(0, Some(ordinal));
            fs::write(
                dir.join(entry_name(ordinal)),
                redacted_to_vec(&frame).unwrap(),
            )
            .unwrap();
        }
        let terminal_id = {
            let mut outbox = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
            assert_eq!(outbox.pending_count(), MAX_ENTRIES);
            let incarnation = Uuid::new_v4();
            let prepared = outbox
                .prepare_exited_agent(
                    owned_exited_record("retired", incarnation),
                    exact_exit("retired", incarnation).into(),
                )
                .unwrap();
            outbox
                .publish_exited_agent(&prepared)
                .unwrap()
                .signal_id
                .unwrap()
        };
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(store.pending_count().unwrap(), MAX_ENTRIES + 1);
        assert!(store.persist_if_capacity(signal).await.unwrap().is_none());
        let pending = store.pending_after(None, MAX_ENTRIES + 1).await.unwrap();
        assert_eq!(pending.len(), MAX_ENTRIES + 1);
        for (ordinal, next) in pending.iter().enumerate() {
            assert_eq!(next.ordinal, ordinal as u64);
            if ordinal < MAX_ENTRIES {
                assert_eq!(next.signal_id, Uuid::from_u128(ordinal as u128 + 1));
            } else {
                assert_eq!(next.signal_id, terminal_id);
            }
        }
    }

    #[tokio::test]
    async fn exited_agent_prepared_recovery_reuses_terminal_identity_and_order() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("retired", incarnation),
                exact_exit("retired", incarnation),
            )
            .await
            .unwrap();
        assert_eq!(prepared.phase, ExitedAgentPhase::Prepared);
        assert!(store.pending().await.unwrap().is_none());
        let identity = (
            prepared.signal_id,
            prepared.stream_epoch,
            prepared.state_sequence,
            prepared.ordinal,
        );
        drop(store);

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let recovered = reopened
            .pending_exited_agents()
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(recovered.phase, ExitedAgentPhase::PublishedPendingAck);
        assert_eq!(
            (
                recovered.signal_id,
                recovered.stream_epoch,
                recovered.state_sequence,
                recovered.ordinal,
            ),
            identity
        );
        assert_eq!(recovered.worktree, prepared.worktree);
        assert_eq!(recovered.bare_repo, prepared.bare_repo);
        assert_eq!(recovered.live_session_facts, prepared.live_session_facts);
        let pending = reopened.pending().await.unwrap().unwrap();
        assert_eq!(Some(pending.signal_id), identity.0);
    }

    #[tokio::test]
    async fn prepared_exit_reservation_blocks_later_signal_delivery() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("ordered", incarnation),
                exact_exit("ordered", incarnation),
            )
            .await
            .unwrap();
        store
            .persist(Signal::AuthRequired {
                adapter_type: "codex".into(),
                url: None,
                needs_code: false,
                code: None,
            })
            .await
            .unwrap();
        assert!(store.pending().await.unwrap().is_none());
        store.publish_exited_agent(&prepared).await.unwrap();
        let exit = store.pending().await.unwrap().unwrap();
        assert_eq!(Some(exit.signal_id), prepared.signal_id);
        store.acknowledge(&exit, exit.signal_id).await.unwrap();
        assert!(store.pending().await.unwrap().is_some());
    }

    #[tokio::test]
    async fn exited_agent_ack_is_durable_before_fifo_removal() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("acked", incarnation),
                exact_exit("acked", incarnation),
            )
            .await
            .unwrap();
        store.publish_exited_agent(&prepared).await.unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap());
        drop(store);

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert!(reopened.pending().await.unwrap().is_none());
        let recovered = reopened
            .pending_exited_agents()
            .await
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(recovered.phase, ExitedAgentPhase::AckObserved);
        assert_eq!(recovered.signal_id, Some(pending.signal_id));
    }

    #[tokio::test]
    async fn exited_agent_recovery_finishes_owned_published_and_ack_cuts() {
        for cut in [
            ExitedAgentPhase::Owned,
            ExitedAgentPhase::Prepared,
            ExitedAgentPhase::AckObserved,
        ] {
            let root = tempfile::tempdir().unwrap();
            let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap();
            let incarnation = Uuid::new_v4();
            let prepared = store
                .prepare_exited_agent(
                    owned_exited_record("cuts", incarnation),
                    exact_exit("cuts", incarnation),
                )
                .await
                .unwrap();
            let mut cut_record = if cut == ExitedAgentPhase::AckObserved {
                store.publish_exited_agent(&prepared).await.unwrap()
            } else {
                prepared
            };
            cut_record.phase = cut;
            store
                .lock()
                .unwrap()
                .write_exited_agent(&cut_record)
                .unwrap();
            drop(store);

            let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap();
            let record = reopened
                .pending_exited_agents()
                .await
                .unwrap()
                .pop()
                .unwrap();
            if cut == ExitedAgentPhase::AckObserved {
                assert!(reopened.pending().await.unwrap().is_none());
                assert_eq!(record.phase, ExitedAgentPhase::AckObserved);
            } else {
                let pending = reopened.pending().await.unwrap().unwrap();
                assert_eq!(Some(pending.signal_id), record.signal_id);
                assert_eq!(record.phase, ExitedAgentPhase::PublishedPendingAck);
            }
        }
    }

    #[tokio::test]
    async fn exited_agent_cleanup_intent_is_false_dominant() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("intent", incarnation),
                exact_exit("intent", incarnation),
            )
            .await
            .unwrap();
        let mut delete = prepared.clone();
        delete.keep_worktree = false;
        delete.worktree_disposition = ExitedAgentDisposition::Pending;
        let delete = store.update_exited_agent(delete).await.unwrap();
        assert!(!delete.keep_worktree);
        let mut stale_keep = delete.clone();
        stale_keep.keep_worktree = true;
        stale_keep.worktree_disposition = ExitedAgentDisposition::Retained;
        let merged = store.update_exited_agent(stale_keep).await.unwrap();
        assert!(!merged.keep_worktree);
        assert_eq!(merged.worktree_disposition, ExitedAgentDisposition::Pending);
    }

    #[test]
    fn exited_agent_record_rejects_absolute_recovery_paths() {
        let mut record = owned_exited_record("unsafe", Uuid::new_v4());
        record
            .live_session_facts
            .codex_rollout
            .as_mut()
            .unwrap()
            .relative = "/tmp/stale-rollout.jsonl".into();
        assert!(!valid_exited_agent_record(&record));
        record.live_session_facts.codex_rollout = None;
        record.worktree.as_mut().unwrap().relative = "../replacement".into();
        assert!(!valid_exited_agent_record(&record));
    }

    #[tokio::test]
    async fn export_cleanup_metadata_survives_reopen() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let token = store.persist_export_cleanup("export-1").await.unwrap();
        drop(store);

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(
            reopened.pending_export_cleanups().await.unwrap(),
            vec!["export-1"]
        );
        assert!(reopened
            .complete_export_cleanup("export-1", token)
            .await
            .unwrap());
        assert!(reopened.pending_export_cleanups().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn malformed_export_cleanup_metadata_is_quarantined_on_reopen() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        drop(store);
        let name = DurableSignalOutbox::export_cleanup_name("bad").unwrap();
        fs::write(outbox_path(root.path()).join(name), b"{not-json").unwrap();

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(
            reopened.pending_export_cleanups().await.unwrap(),
            vec!["bad"]
        );
        assert_eq!(
            fs::read_dir(outbox_path(root.path()).join(QUARANTINE_DIR))
                .unwrap()
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn export_cleanup_reopen_ignores_untrusted_future_clock_and_quarantines_bad_phase() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let token = store.persist_export_cleanup("future").await.unwrap();
        drop(store);
        let name = DurableSignalOutbox::export_cleanup_name("future").unwrap();
        let path = outbox_path(root.path()).join(&name);
        let mut record: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        record["leaseExpiresMs"] = serde_json::json!(MAX_SAFE_INTEGER);
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let claims = reopened.claim_export_cleanups(0).await.unwrap();
        assert_eq!(
            claims.len(),
            1,
            "no producer survives reopen, regardless of wall-clock lease"
        );
        assert_ne!(claims[0].owner_token, token);

        drop(reopened);
        record["phase"] = serde_json::json!("invented");
        fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        let recovered = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(
            recovered.pending_export_cleanups().await.unwrap(),
            vec!["future"]
        );
        assert!(
            fs::read_dir(outbox_path(root.path()).join(QUARANTINE_DIR))
                .unwrap()
                .count()
                >= 1
        );
    }

    #[tokio::test]
    async fn concurrent_sweep_preserves_accepted_export_producer() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let paused = store.writer.request({
            let gate = gate.clone();
            move |_| gate.wait()
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        let mut persist = Box::pin(store.persist_export_cleanup("live"));
        assert!(futures_util::poll!(persist.as_mut()).is_pending());
        let mut sweep = Box::pin(store.claim_export_cleanups(0));
        assert!(futures_util::poll!(sweep.as_mut()).is_pending());
        // An accepted writer request owns its lease registration even when its
        // caller disappears before receiving the persistence result.
        drop(persist);
        gate.release();
        paused.await.unwrap();
        assert!(sweep.await.unwrap().is_empty());
        assert_eq!(store.pending_export_cleanups().await.unwrap(), vec!["live"]);
        store.abandon_export_producers_on_boot().unwrap();
        assert_eq!(store.claim_export_cleanups(0).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn export_cleanup_lease_fences_sweeper_and_stale_producer() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let token_a = store.persist_export_cleanup("export-a").await.unwrap();
        let token_b = store.persist_export_cleanup("export-b").await.unwrap();
        assert!(store
            .advance_export_cleanup("export-a", token_a, "uploading")
            .await
            .unwrap());
        assert!(
            store.claim_export_cleanups(0).await.unwrap().is_empty(),
            "live A and B leases must survive a periodic sweep"
        );
        drop(store);
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();

        let claims = store
            .claim_export_cleanups(u64::MAX - EXPORT_LEASE_MS)
            .await
            .unwrap();
        assert_eq!(claims.len(), 2);
        let claim_a = claims
            .iter()
            .find(|claim| claim.export_id == "export-a")
            .unwrap();
        assert!(!store
            .advance_export_cleanup("export-a", token_a, "cleaning")
            .await
            .unwrap());
        assert!(!store
            .complete_export_cleanup("export-a", token_a)
            .await
            .unwrap());
        assert!(store
            .complete_export_cleanup("export-a", claim_a.owner_token)
            .await
            .unwrap());
        let claim_b = claims
            .iter()
            .find(|claim| claim.export_id == "export-b")
            .unwrap();
        assert!(!store
            .complete_export_cleanup("export-b", token_b)
            .await
            .unwrap());
        assert!(store
            .complete_export_cleanup("export-b", claim_b.owner_token)
            .await
            .unwrap());
        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert!(reopened.pending_export_cleanups().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn spawn_cleanup_metadata_survives_reopen() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        store
            .replace_spawn_cleanups(vec![SpawnCleanupRecord {
                version: 2,
                agent_id: "agent-1".into(),
                execution_generation: Some(9),
                spawn_incarnation_id: Some(incarnation),
                worktree_relative: "repo/agent-1".into(),
                bare_relative: Some("repo.git".into()),
                recovered_from_corrupt_payload: false,
                root_device: 1,
                root_inode: 2,
                workspace_device: 3,
                workspace_inode: 4,
            }])
            .await
            .unwrap();
        drop(store);

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let records = reopened.pending_spawn_cleanups().await.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].spawn_incarnation_id, Some(incarnation));
        assert_eq!(
            (records[0].workspace_device, records[0].workspace_inode),
            (3, 4)
        );
        reopened.replace_spawn_cleanups(Vec::new()).await.unwrap();
        assert!(reopened.pending_spawn_cleanups().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn path_invalid_spawn_cleanup_payload_is_quarantined_without_losing_identity() {
        let root = tempfile::tempdir().unwrap();
        drop(
            DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap(),
        );
        let identity = SpawnCleanupRecord {
            version: 2,
            agent_id: "bad".into(),
            execution_generation: Some(1),
            spawn_incarnation_id: None,
            worktree_relative: "repo/bad".into(),
            bare_relative: Some("repo.git".into()),
            recovered_from_corrupt_payload: false,
            root_device: 1,
            root_inode: 2,
            workspace_device: 3,
            workspace_inode: 4,
        };
        let name = spawn_cleanup_name(&identity).unwrap();
        fs::write(outbox_path(root.path()).join(name), br#"{"version":2,"agentId":"bad","executionGeneration":1,"spawnIncarnationId":null,"worktreeRelative":"../escape","bareRelative":null,"recoveredFromCorruptPayload":false}"#).unwrap();
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let recovered = reopened.pending_spawn_cleanups().await.unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].worktree_relative, "repo/bad");
        assert!(recovered[0].recovered_from_corrupt_payload);
        assert_eq!(
            fs::read_dir(outbox_path(root.path()).join(QUARANTINE_DIR))
                .unwrap()
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn workspace_identity_mismatch_is_quarantined_and_recovers_filename_identity() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let identity = SpawnCleanupRecord {
            version: 2,
            agent_id: "agent-identity".into(),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(Uuid::new_v4()),
            worktree_relative: "repo/agent-identity".into(),
            bare_relative: Some("repo.git".into()),
            recovered_from_corrupt_payload: false,
            root_device: 11,
            root_inode: 12,
            workspace_device: 13,
            workspace_inode: 14,
        };
        store.upsert_spawn_cleanup(identity.clone()).await.unwrap();
        drop(store);

        let name = spawn_cleanup_name(&identity).unwrap();
        let mut forged = identity.clone();
        forged.workspace_device = 91;
        forged.workspace_inode = 92;
        fs::write(
            outbox_path(root.path()).join(&name),
            serde_json::to_vec(&forged).unwrap(),
        )
        .unwrap();

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let recovered = reopened.pending_spawn_cleanups().await.unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].workspace_device, 13);
        assert_eq!(recovered[0].workspace_inode, 14);
        assert!(recovered[0].recovered_from_corrupt_payload);
        assert_eq!(
            fs::read_dir(outbox_path(root.path()).join(QUARANTINE_DIR))
                .unwrap()
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn spawn_cleanup_delete_cannot_erase_concurrent_upsert() {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap(),
        );
        let record = |agent: &str, generation| SpawnCleanupRecord {
            version: 2,
            agent_id: agent.into(),
            execution_generation: Some(generation),
            spawn_incarnation_id: None,
            worktree_relative: format!("{agent}/scratch"),
            bare_relative: None,
            recovered_from_corrupt_payload: false,
            root_device: 1,
            root_inode: 2,
            workspace_device: 3,
            workspace_inode: 4,
        };
        let a = record("agent-a", 1);
        let b = record("agent-b", 2);
        store.upsert_spawn_cleanup(a.clone()).await.unwrap();
        let (deleted, inserted) = tokio::join!(
            store.delete_spawn_cleanup(a),
            store.upsert_spawn_cleanup(b.clone())
        );
        deleted.unwrap();
        inserted.unwrap();
        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(reopened.pending_spawn_cleanups().await.unwrap(), vec![b]);
    }

    #[tokio::test]
    async fn forged_structurally_invalid_spawn_cleanup_filename_is_quarantined() {
        let root = tempfile::tempdir().unwrap();
        drop(
            DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap(),
        );
        let name = format!(
            "{SPAWN_CLEANUP_PREFIX}agent-a.1.n.{}.n.1.2{SPAWN_CLEANUP_SUFFIX}",
            hex_encode("different-agent/scratch")
        );
        fs::write(outbox_path(root.path()).join(name), b"{truncated").unwrap();
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert!(reopened.pending_spawn_cleanups().await.unwrap().is_empty());
        assert_eq!(
            fs::read_dir(outbox_path(root.path()).join(QUARANTINE_DIR))
                .unwrap()
                .count(),
            1
        );
    }

    fn historical_heartbeat(version: u8) -> serde_json::Value {
        serde_json::json!({
            "v": version, "kind": "signal", "signalId": Uuid::new_v4(),
            "signal": { "type": "HeartbeatTimeout", "agentId": "old-idle",
                "executionGeneration": 1, "spawnIncarnationId": Uuid::from_u128(42),
                "lastActivity": "2026-01-01T00:00:00Z" }
        })
    }

    #[test]
    fn live_protocol_rejects_retired_heartbeat_discriminator() {
        let old = historical_heartbeat(wire::PROTOCOL_VERSION);
        assert!(serde_json::from_value::<SignalEnvelope>(old.clone()).is_err());
    }

    #[test]
    fn open_unlinks_telemetry_entries_before_delivery() {
        let root = tempfile::tempdir().unwrap();
        let incarnation = Some(Uuid::new_v4());
        let agent_id = AgentId::new("telemetry-at-open");
        let telemetry = [
            Signal::ContextLength {
                agent_id: agent_id.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: incarnation,
                turn_epoch: Some(1),
                tokens_used: 10,
                tokens_max: 100,
                compactions: None,
            },
            Signal::TokenUsage {
                agent_id: agent_id.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: incarnation,
                usage: crate::types::TokenUsage::default(),
            },
            Signal::AgentResponseDelta {
                agent_id: agent_id.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: incarnation,
                turn_epoch: Some(1),
                response_id: 1,
                delta: "partial".into(),
            },
        ];
        let mut outbox = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        for signal in telemetry.iter().cloned() {
            outbox
                .append(&StampedSignal {
                    signal_id: Uuid::new_v4(),
                    state_order: None,
                    signal,
                })
                .unwrap();
        }
        let durable_id = Uuid::new_v4();
        outbox
            .append(&StampedSignal {
                signal_id: durable_id,
                state_order: None,
                signal: Signal::AuthComplete {
                    adapter_type: "codex".into(),
                },
            })
            .unwrap();
        drop(outbox);

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        let pending = reopened.pending_after(None, 64).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].signal_id, durable_id);
        assert_eq!(reopened.entry_count, 1);
        assert!(outbox_path(root.path()).join(entry_name(3)).exists());
        for ordinal in 0..3 {
            assert!(
                !outbox_path(root.path()).join(entry_name(ordinal)).exists(),
                "telemetry entry {ordinal} is unlinked",
            );
        }
    }

    #[test]
    fn pending_agent_exit_retains_exact_execution_identity_after_reopen() {
        let root = tempfile::tempdir().unwrap();
        let incarnation = Uuid::new_v4();
        let signal = Signal::AgentExited {
            agent_id: AgentId::new("same-generation"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(incarnation),
            exit_code: Some(0),
            signal: None,
            exit_reason: ExitReason::Stopped,
        };
        let mut outbox = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        outbox
            .append(&StampedSignal {
                signal_id: Uuid::new_v4(),
                state_order: Some(StateStreamOrder {
                    stream_epoch: outbox.stream_epoch(),
                    state_sequence: 1,
                }),
                signal,
            })
            .unwrap();
        drop(outbox);

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        let pending = reopened.pending().unwrap().unwrap();
        assert_eq!(
            pending.agent_exit,
            Some(("same-generation".to_owned(), Some(7), Some(incarnation)))
        );
    }

    #[tokio::test]
    async fn retained_tombstone_never_lowers_persisted_high_water_on_reopen() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("retired", incarnation),
                exact_exit("retired", incarnation),
            )
            .await
            .unwrap();
        store.publish_exited_agent(&prepared).await.unwrap();
        let exit = store.pending().await.unwrap().unwrap();
        store.acknowledge(&exit, exit.signal_id).await.unwrap();
        for _ in 0..3 {
            store.persist(exited("later")).await.unwrap();
            let pending = store.pending().await.unwrap().unwrap();
            store
                .acknowledge(&pending, pending.signal_id)
                .await
                .unwrap();
        }
        assert!(store.pending().await.unwrap().is_none());
        let barrier = store.stream_barrier().await.unwrap();
        assert!(barrier.1 > prepared.state_sequence.unwrap());
        drop(store);

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        assert_eq!(reopened.stream_barrier().await.unwrap(), barrier);
    }

    #[test]
    fn rejects_traversal_absolute_separator_and_unicode_runtime_ids_without_leaking_them() {
        let root = tempfile::tempdir().unwrap();
        for bad in ["../escape", "/tmp/escape", "a/b", "a\\b", "运行时", ".", ""] {
            let error = DurableSignalOutbox::open(root.path(), bad).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
            if !bad.is_empty() {
                assert!(!error.to_string().contains(bad));
            }
        }
        assert!(!root.path().join("escape").exists());
    }

    #[test]
    fn rejects_symlinked_outbox_components() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), root.path().join(".unc")).unwrap();
        let error = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap_err();
        let os_error = error.raw_os_error();
        assert!(
            os_error == Some(rustix::io::Errno::LOOP.raw_os_error())
                || os_error == Some(rustix::io::Errno::NOTDIR.raw_os_error())
        );
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn creates_private_directories_and_files() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        store.persist(exited("a")).await.unwrap();
        let dir = outbox_path(root.path());
        for path in [
            root.path().join(".unc"),
            dir.parent().unwrap().to_owned(),
            dir.clone(),
            dir.join(QUARANTINE_DIR),
        ] {
            assert_eq!(fs::metadata(path).unwrap().mode() & 0o777, 0o700);
        }
        let entry = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .find(|entry| ordinal_from_name(entry.file_name().to_string_lossy().as_ref()).is_some())
            .unwrap();
        assert_eq!(entry.metadata().unwrap().mode() & 0o777, 0o600);
        assert_eq!(
            fs::metadata(dir.join(META_FILE)).unwrap().mode() & 0o777,
            0o600
        );
    }

    #[tokio::test]
    async fn symlinked_entry_is_quarantined_without_following_target() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("secret");
        fs::write(&target, b"do-not-read").unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        store.persist(exited("valid")).await.unwrap();
        drop(store);
        let dir = outbox_path(root.path());
        fs::remove_file(dir.join(entry_name(0))).unwrap();
        symlink(&target, dir.join(entry_name(0))).unwrap();
        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        assert!(reopened.pending().unwrap().is_none());
        assert_eq!(fs::read(&target).unwrap(), b"do-not-read");
    }

    #[tokio::test]
    async fn malformed_meta_head_partial_and_entry_recover_later_fifo() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        store.persist(exited("zero")).await.unwrap();
        store.persist(exited("one")).await.unwrap();
        store.persist(exited("two")).await.unwrap();
        drop(store);
        let dir = outbox_path(root.path());
        fs::write(dir.join(META_FILE), b"{bad meta").unwrap();
        fs::write(dir.join(entry_name(1)), b"{bad entry").unwrap();
        fs::write(dir.join(".partial-corrupt"), b"partial").unwrap();

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        let zero = reopened.pending().unwrap().unwrap();
        assert!(zero.json.contains("zero"));
        reopened.acknowledge(&zero, zero.signal_id).unwrap();
        let two = reopened.pending().unwrap().unwrap();
        assert!(two.json.contains("two"));
        reopened.acknowledge(&two, two.signal_id).unwrap();
        assert!(reopened.pending().unwrap().is_none());
        for entry in fs::read_dir(dir.join(QUARANTINE_DIR))
            .unwrap()
            .filter_map(Result::ok)
        {
            if entry.file_type().unwrap().is_file() {
                assert_eq!(entry.metadata().unwrap().mode() & 0o777, 0o600);
            }
        }
    }

    #[tokio::test]
    async fn post_open_corrupt_head_is_quarantined_and_next_fifo_entry_is_returned() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        store.persist(exited("corrupted-after-open")).await.unwrap();
        let expected = store.persist(exited("still-valid")).await.unwrap();
        fs::write(outbox_path(root.path()).join(entry_name(0)), b"not json").unwrap();

        let pending = store.pending().await.unwrap().unwrap();
        assert_eq!(pending.signal_id, expected.signal_id);
        assert!(pending.json.contains("still-valid"));
        assert!(store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap());
        assert!(store.pending().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn invalid_head_metadata_is_rebuilt_from_valid_entries() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let stamped = store.persist(exited("retained")).await.unwrap();
        drop(store);
        let dir = outbox_path(root.path());
        let mut meta: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join(META_FILE)).unwrap()).unwrap();
        meta["head"] = 99.into();
        fs::write(dir.join(META_FILE), serde_json::to_vec(&meta).unwrap()).unwrap();

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        let pending = reopened.pending().unwrap().unwrap();
        assert_eq!(pending.signal_id, stamped.signal_id);
    }

    #[test]
    fn quarantine_is_bounded_by_count_and_bytes() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        drop(store);
        let dir = outbox_path(root.path());
        let quarantine = dir.join(QUARANTINE_DIR);
        // A full quarantine, then more corrupt records than it holds and more
        // special entries than it holds, so every counter must pass the quota.
        for index in 0..MAX_QUARANTINE_ENTRIES {
            let path = quarantine.join(format!("existing-{index:02}"));
            fs::write(&path, b"x").unwrap();
            set_age(&path, 1 + index as u64);
        }
        let corrupt = MAX_QUARANTINE_ENTRIES + 8;
        let special = MAX_QUARANTINE_ENTRIES + 1;
        for ordinal in 0..corrupt {
            fs::write(dir.join(entry_name(ordinal as u64)), b"bad").unwrap();
        }
        for ordinal in corrupt..corrupt + special {
            fs::create_dir(dir.join(entry_name(ordinal as u64))).unwrap();
        }
        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        let _ = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        drop(guard);
        let line = recovery_line(&logs);
        assert_eq!(logged_count(&line, "quarantined"), corrupt);
        assert_eq!(logged_count(&line, "evicted"), corrupt);
        assert_eq!(logged_count(&line, "discarded"), special);
        assert!(quarantine_names(&quarantine)
            .iter()
            .all(|name| name.starts_with("record-")));
        let files: Vec<_> = fs::read_dir(quarantine)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(files.len() <= MAX_QUARANTINE_ENTRIES);
        let bytes: u64 = files
            .iter()
            .map(|entry| entry.metadata().unwrap().size())
            .sum();
        assert!(bytes <= MAX_QUARANTINE_BYTES);
    }

    #[test]
    fn full_quarantine_evicts_the_oldest_evidence_first() {
        let root = tempfile::tempdir().unwrap();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        let dir = outbox_path(root.path());
        let quarantine = dir.join(QUARANTINE_DIR);
        // The oldest group is a rejected envelope and its reason, aged by the
        // newer of the two.
        let base = rejected_quarantine_base(Uuid::new_v4(), 3);
        let rejected = quarantine.join(format!("{base}{ENTRY_SUFFIX}"));
        let reason = quarantine.join(format!("{base}{REJECTED_REASON_SUFFIX}"));
        fs::write(&rejected, b"rejected").unwrap();
        set_age(&rejected, 1);
        fs::write(&reason, b"{}").unwrap();
        set_age(&reason, 2);
        for index in 0..MAX_QUARANTINE_ENTRIES - 2 {
            let path = quarantine.join(format!("existing-{index:02}"));
            fs::write(&path, b"x").unwrap();
            set_age(&path, 10 + index as u64);
        }
        for ordinal in 0..3 {
            fs::write(dir.join(entry_name(ordinal)), b"bad").unwrap();
        }

        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        drop(guard);

        // Three new records: the pair goes first, then the oldest single file.
        let names = quarantine_names(&quarantine);
        assert_eq!(names.len(), MAX_QUARANTINE_ENTRIES);
        assert!(!rejected.exists() && !reason.exists());
        assert!(!names.contains("existing-00"));
        let kept = (1..MAX_QUARANTINE_ENTRIES - 2)
            .map(|index| format!("existing-{index:02}"))
            .collect::<BTreeSet<_>>();
        assert!(kept.is_subset(&names));
        assert_eq!(
            names
                .iter()
                .filter(|name| name.starts_with("record-"))
                .count(),
            3
        );
        let line = recovery_line(&logs);
        assert_eq!(logged_count(&line, "quarantined"), 3);
        assert_eq!(logged_count(&line, "evicted"), 3);
        assert_eq!(logged_count(&line, "discarded"), 0);
    }

    #[test]
    fn quarantine_byte_quota_evicts_the_oldest_and_never_admits_an_oversized_record() {
        let root = tempfile::tempdir().unwrap();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        let dir = outbox_path(root.path());
        let quarantine = dir.join(QUARANTINE_DIR);
        let third = MAX_QUARANTINE_BYTES as usize * 2 / 5;
        let old = quarantine.join("old");
        let mid = quarantine.join("mid");
        fs::write(&old, vec![b'o'; third]).unwrap();
        set_age(&old, 1);
        fs::write(&mid, vec![b'm'; third]).unwrap();
        set_age(&mid, 2);
        // Two files are far below the count limit; only bytes force eviction.
        fs::write(dir.join(entry_name(0)), vec![b'n'; third]).unwrap();
        fs::write(
            dir.join(entry_name(1)),
            vec![b'x'; MAX_QUARANTINE_BYTES as usize + 1],
        )
        .unwrap();

        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        drop(guard);

        assert!(!old.exists());
        assert_eq!(fs::read(&mid).unwrap(), vec![b'm'; third]);
        let records = quarantine_names(&quarantine)
            .into_iter()
            .filter(|name| name.starts_with("record-"))
            .collect::<Vec<_>>();
        assert_eq!(records.len(), 1);
        assert_eq!(
            fs::read(quarantine.join(&records[0])).unwrap(),
            vec![b'n'; third]
        );
        assert!(!dir.join(entry_name(1)).exists());
        let line = recovery_line(&logs);
        assert_eq!(logged_count(&line, "quarantined"), 1);
        assert_eq!(logged_count(&line, "evicted"), 1);
        assert_eq!(logged_count(&line, "discarded"), 1);
    }

    #[test]
    fn reopen_trims_an_over_cap_quarantine_oldest_first() {
        let root = tempfile::tempdir().unwrap();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        let quarantine = outbox_path(root.path()).join(QUARANTINE_DIR);
        let total = MAX_QUARANTINE_ENTRIES + 8;
        // Names sort opposite to age, so name order cannot pass for age order.
        for index in 0..total {
            let path = quarantine.join(format!("existing-{index:02}"));
            fs::write(&path, b"x").unwrap();
            set_age(&path, 1_000 - index as u64);
        }

        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        drop(guard);

        let expected = (0..MAX_QUARANTINE_ENTRIES)
            .map(|index| format!("existing-{index:02}"))
            .collect::<BTreeSet<_>>();
        assert_eq!(quarantine_names(&quarantine), expected);
        let line = recovery_line(&logs);
        assert_eq!(logged_count(&line, "evicted"), 8);
        assert_eq!(logged_count(&line, "quarantined"), 0);
    }

    #[tokio::test]
    async fn rejected_entry_moves_to_quarantine_with_reason_and_is_not_replayed() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        for _ in 0..3 {
            store.persist(auth_signal()).await.unwrap();
        }
        let pending = store
            .pending_window(Vec::new(), 3, 3)
            .await
            .unwrap()
            .entries;
        assert_eq!(pending.len(), 3);
        let rejection = SignalRejection {
            code: "receipt_identity_conflict".into(),
            reason: "signalId was reused with a different canonical envelope identity".into(),
        };
        let released = store
            .release_batch(
                pending
                    .iter()
                    .take(2)
                    .map(|entry| (entry.signal_id, entry.ordinal))
                    .collect(),
                vec![RejectedSignal {
                    signal_id: pending[1].signal_id,
                    ordinal: pending[1].ordinal,
                    rejection: rejection.clone(),
                }],
                |_| {},
            )
            .await
            .unwrap();
        assert_eq!(released.len(), 2);

        let dir = outbox_path(root.path());
        let quarantine = dir.join(QUARANTINE_DIR);
        let base = rejected_quarantine_base(pending[1].signal_id, pending[1].ordinal);
        let envelope = quarantine.join(format!("{base}{ENTRY_SUFFIX}"));
        let sidecar = quarantine.join(format!("{base}{REJECTED_REASON_SUFFIX}"));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&envelope).unwrap())
                .unwrap(),
            serde_json::from_str::<serde_json::Value>(&pending[1].json).unwrap(),
            "the quarantined file is the rejected envelope"
        );
        let reason: serde_json::Value =
            serde_json::from_slice(&fs::read(&sidecar).unwrap()).unwrap();
        assert_eq!(reason["signalId"], pending[1].signal_id.to_string());
        assert_eq!(reason["ordinal"], pending[1].ordinal);
        assert_eq!(reason["code"], rejection.code);
        assert_eq!(reason["reason"], rejection.reason);
        assert!(reason["rejectedAt"].is_string());
        for file in [&envelope, &sidecar] {
            assert_eq!(
                fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(
            fs::read_dir(&quarantine).unwrap().count(),
            2,
            "the acknowledged entry is unlinked, not quarantined"
        );
        assert!(!dir.join(entry_name(pending[0].ordinal)).exists());
        assert!(!dir.join(entry_name(pending[1].ordinal)).exists());

        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let after = reopened
            .pending_window(Vec::new(), 8, 8)
            .await
            .unwrap()
            .entries;
        assert_eq!(
            after
                .iter()
                .map(|entry| entry.signal_id)
                .collect::<Vec<_>>(),
            vec![pending[2].signal_id],
            "only the entry behind the rejected one remains"
        );
        assert!(
            envelope.exists() && sidecar.exists(),
            "reopen keeps both files"
        );
    }

    #[tokio::test]
    async fn rejected_entry_evicts_the_oldest_record_when_quarantine_is_full() {
        let root = tempfile::tempdir().unwrap();
        drop(DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap());
        let dir = outbox_path(root.path());
        for ordinal in 0..(MAX_QUARANTINE_ENTRIES as u64 - 1) {
            fs::write(dir.join(entry_name(ordinal)), b"bad").unwrap();
        }
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let quarantine = dir.join(QUARANTINE_DIR);
        assert_eq!(
            fs::read_dir(&quarantine).unwrap().count(),
            MAX_QUARANTINE_ENTRIES - 1
        );
        store.persist(auth_signal()).await.unwrap();
        store.persist(auth_signal()).await.unwrap();
        let pending = store
            .pending_window(Vec::new(), 2, 2)
            .await
            .unwrap()
            .entries;
        let released = store
            .release_batch(
                vec![(pending[0].signal_id, pending[0].ordinal)],
                vec![RejectedSignal {
                    signal_id: pending[0].signal_id,
                    ordinal: pending[0].ordinal,
                    rejection: SignalRejection {
                        code: "lifecycle_duplicate".into(),
                        reason: String::new(),
                    },
                }],
                |_| {},
            )
            .await
            .unwrap();
        assert_eq!(released.len(), 1, "a full quarantine never blocks the FIFO");
        assert!(!dir.join(entry_name(pending[0].ordinal)).exists());
        // The pair needs two slots; the oldest corrupt record made room.
        let base = rejected_quarantine_base(pending[0].signal_id, pending[0].ordinal);
        let names = quarantine_names(&quarantine);
        assert_eq!(names.len(), MAX_QUARANTINE_ENTRIES);
        assert!(names.contains(&format!("{base}{ENTRY_SUFFIX}")));
        assert!(names.contains(&format!("{base}{REJECTED_REASON_SUFFIX}")));
        assert_eq!(
            names
                .iter()
                .filter(|name| name.starts_with("record-"))
                .count(),
            MAX_QUARANTINE_ENTRIES - 2
        );
        let after = store
            .pending_window(Vec::new(), 8, 8)
            .await
            .unwrap()
            .entries;
        assert_eq!(
            after
                .iter()
                .map(|entry| entry.signal_id)
                .collect::<Vec<_>>(),
            vec![pending[1].signal_id]
        );
    }

    #[tokio::test]
    async fn sparse_attacker_ordinal_replays_in_retained_entry_time() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        store.persist(exited("zero")).await.unwrap();
        drop(store);

        let dir = outbox_path(root.path());
        let attacker_ordinal = 9_000_000_000_000_000u64;
        fs::copy(
            dir.join(entry_name(0)),
            dir.join(entry_name(attacker_ordinal)),
        )
        .unwrap();

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        let zero = reopened.pending().unwrap().unwrap();
        assert_eq!(zero.ordinal, 0);
        reopened.acknowledge(&zero, zero.signal_id).unwrap();

        reopened.pending_lookup_budget = Some(1);
        reopened.pending_lookups = 0;
        let sparse = reopened.pending().unwrap().unwrap();
        assert_eq!(sparse.ordinal, attacker_ordinal);
        assert_eq!(reopened.pending_lookups, 1);
        reopened.acknowledge(&sparse, sparse.signal_id).unwrap();
        reopened.pending_lookups = 0;
        assert!(reopened.pending().unwrap().is_none());
        assert_eq!(reopened.pending_lookups, 1, "empty lookup is counted");
    }

    #[tokio::test]
    async fn hostile_tree_special_entries_and_full_quarantine_do_not_block_replay() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let expected = store.persist(exited("later-valid")).await.unwrap();
        drop(store);

        let dir = outbox_path(root.path());
        fs::rename(dir.join(entry_name(0)), dir.join(entry_name(1))).unwrap();
        let hostile = dir.join(entry_name(0));
        fs::create_dir(&hostile).unwrap();
        fs::create_dir(hostile.join("nested")).unwrap();
        fs::write(
            hostile.join("nested").join("large"),
            vec![b'x'; MAX_QUARANTINE_BYTES as usize + 1],
        )
        .unwrap();
        fs::write(
            hostile
                .join("nested")
                .join(OsString::from_vec(vec![0xff, b'x'])),
            b"invalid-utf8-name",
        )
        .unwrap();
        let outside = root.path().join("outside");
        fs::write(&outside, b"preserved").unwrap();
        symlink(&outside, hostile.join("nested").join("link")).unwrap();
        let outside_hardlink = root.path().join("outside-hardlink");
        fs::write(&outside_hardlink, b"also-preserved").unwrap();
        fs::hard_link(&outside_hardlink, dir.join(entry_name(3))).unwrap();

        let quarantine = dir.join(QUARANTINE_DIR);
        let existing_tree = quarantine.join("hostile-tree");
        fs::create_dir(&existing_tree).unwrap();
        fs::create_dir(existing_tree.join("nested")).unwrap();
        fs::write(
            existing_tree.join("nested").join("large"),
            vec![b'y'; MAX_QUARANTINE_BYTES as usize + 1],
        )
        .unwrap();
        let existing_link = quarantine.join("hostile-link");
        symlink(&outside, &existing_link).unwrap();
        let invalid_root_name = OsString::from_vec(vec![0xfe, b'r']);
        fs::write(dir.join(&invalid_root_name), b"bounded").unwrap();
        for index in 0..MAX_QUARANTINE_ENTRIES {
            fs::write(quarantine.join(format!("existing-{index}")), b"x").unwrap();
        }
        let dir_fd = open_directory(&dir).unwrap();
        // `rustix` exposes `mkfifoat` only where the platform has it, and Apple
        // is not one. The surrounding assertions still hold there — an entry
        // never created is an entry the scan must not retain — so the FIFO case
        // is simply not covered on macOS, and is on the Linux target we ship.
        #[cfg(not(target_vendor = "apple"))]
        unix_fs::mkfifoat(&dir_fd, entry_name(2), PRIVATE_FILE).unwrap();
        drop(dir_fd);

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        assert!(!hostile.exists());
        assert!(!existing_tree.exists());
        assert!(!existing_link.exists());
        assert!(!dir.join(&invalid_root_name).exists());
        assert!(!dir.join(entry_name(2)).exists());
        assert!(!dir.join(entry_name(3)).exists());
        assert_eq!(fs::read(&outside).unwrap(), b"preserved");
        assert_eq!(fs::read(&outside_hardlink).unwrap(), b"also-preserved");
        let quarantine_entries: Vec<_> = fs::read_dir(&quarantine)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(quarantine_entries.len() <= MAX_QUARANTINE_ENTRIES);
        assert!(
            quarantine_entries
                .iter()
                .map(|entry| entry.metadata().unwrap().size())
                .sum::<u64>()
                <= MAX_QUARANTINE_BYTES
        );

        let pending = reopened.pending().unwrap().unwrap();
        assert_eq!(pending.signal_id, expected.signal_id);
    }

    #[tokio::test]
    async fn deeply_nested_hostile_tree_cleanup_uses_constant_descriptor_depth() {
        const CHILD_ENV: &str = "UNC_OUTBOX_DEEP_CLEANUP_CHILD";
        const FD_LIMIT: u64 = 32;
        const TREE_DEPTH: usize = 64;

        if std::env::var_os(CHILD_ENV).is_none() {
            // Pinned roots are close-on-exec, so these must not reach the
            // child and eat its descriptor budget, even when the test runs alone.
            let pinned_dir = tempfile::tempdir().unwrap();
            let _pinned_roots: Vec<_> = (0..FD_LIMIT)
                .map(|_| crate::safe_remove::PinnedRoot::admit(pinned_dir.path(), false).unwrap())
                .collect();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "ws_client::outbox::tests::deeply_nested_hostile_tree_cleanup_uses_constant_descriptor_depth",
                ])
                .env(CHILD_ENV, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "isolated deep cleanup test failed\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let limits = rustix::process::getrlimit(rustix::process::Resource::Nofile);
        assert!(limits.maximum.is_none_or(|maximum| maximum >= FD_LIMIT));
        rustix::process::setrlimit(
            rustix::process::Resource::Nofile,
            rustix::process::Rlimit {
                current: Some(FD_LIMIT),
                maximum: limits.maximum,
            },
        )
        .unwrap();
        assert!(TREE_DEPTH as u64 > FD_LIMIT);

        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let expected = store.persist(exited("after-deep-tree")).await.unwrap();
        drop(store);

        let dir = outbox_path(root.path());
        fs::rename(dir.join(entry_name(0)), dir.join(entry_name(1))).unwrap();
        let hostile = dir.join(entry_name(0));
        fs::create_dir(&hostile).unwrap();
        let mut current = open_directory(&hostile).unwrap();
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        for _ in 0..TREE_DEPTH {
            unix_fs::mkdirat(&current, "d", PRIVATE_DIR).unwrap();
            current = unix_fs::openat(&current, "d", flags, Mode::empty()).unwrap();
        }
        let outside = root.path().join("outside");
        fs::write(&outside, b"preserved").unwrap();
        unix_fs::symlinkat(&outside, &current, "outside-link").unwrap();
        drop(current);

        let mut reopened = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        assert!(!hostile.exists());
        assert_eq!(fs::read(&outside).unwrap(), b"preserved");
        let pending = reopened.pending().unwrap().unwrap();
        assert_eq!(pending.signal_id, expected.signal_id);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn full_recovery_keeps_timer_shutdown_and_websocket_responsive() {
        const RETAINED: u64 = 8_193;

        let root = tempfile::tempdir().unwrap();
        let initial = DurableSignalOutbox::open(root.path(), RUNTIME_ID).unwrap();
        let stream_epoch = initial.stream_epoch();
        drop(initial);
        let dir = outbox_path(root.path());

        // Recover real retained records alongside hostile filesystem entries.
        let stable_signal_id = Uuid::new_v4();
        let mut record = serde_json::to_vec(
            &wire::signal_to_wire(
                &exited("retained"),
                Some(StateStreamOrder {
                    stream_epoch,
                    state_sequence: 1,
                }),
            )
            .into_envelope(stable_signal_id),
        )
        .unwrap();
        record.resize(16 * 1024, b' ');
        for ordinal in 0..RETAINED {
            fs::write(dir.join(entry_name(ordinal)), &record).unwrap();
        }

        // Exercise the hostile recovery paths in the same scan. None may be
        // followed, retained as a pending record, or allowed to redirect I/O.
        fs::write(dir.join(META_FILE), b"{ hostile meta").unwrap();
        fs::write(dir.join(entry_name(RETAINED)), b"{ hostile record").unwrap();
        fs::create_dir(dir.join(entry_name(RETAINED + 1))).unwrap();
        let outside = root.path().join("outside");
        fs::write(&outside, b"preserved").unwrap();
        symlink(&outside, dir.join(entry_name(RETAINED + 2))).unwrap();
        let dir_fd = open_directory(&dir).unwrap();
        // Not available on Apple; see the note in the recovery test above.
        #[cfg(not(target_vendor = "apple"))]
        unix_fs::mkfifoat(&dir_fd, entry_name(RETAINED + 3), PRIVATE_FILE).unwrap();
        drop(dir_fd);
        fs::write(dir.join(".partial-hostile"), b"not an envelope").unwrap();

        // Keep an already-established WebSocket on the sole async worker. The
        // outbox being opened below is intentionally unrelated: its recovery
        // must not prevent timers, socket I/O, or shutdown delivery elsewhere
        // in WsClient's runtime from making bounded progress.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accept = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(tcp).await.unwrap()
        });
        let (mut client_ws, _) =
            tokio_tungstenite::connect_async(format!("ws://{address}").as_str())
                .await
                .unwrap();
        let mut server_ws = accept.await.unwrap();

        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let watchdog = std::thread::spawn({
            let gate = gate.clone();
            move || {
                let progressed_while_held = done_rx.recv_timeout(Duration::from_secs(60)).is_ok();
                gate.release();
                progressed_while_held
            }
        });
        let root_path = root.path().to_path_buf();
        let opening = tokio::spawn({
            let gate = gate.clone();
            async move {
                DurableSignalStore::open_with_recovery_gate(
                    &root_path,
                    RUNTIME_ID,
                    root_path.join(TEST_CODEX_HOME),
                    None,
                    crate::blocking::BlockingExecutor::new(1),
                    #[cfg(feature = "test-support")]
                    None,
                    Some(gate),
                )
                .await
            }
        });
        gate.wait_for_entries(1).await;
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let activity = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            shutdown_tx.send_replace(true);
            server_ws
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    "responsive".into(),
                ))
                .await
                .unwrap();
        });
        tokio::time::timeout(Duration::from_secs(60), shutdown_rx.changed())
            .await
            .expect("shutdown delivery was blocked by outbox recovery")
            .unwrap();
        assert!(*shutdown_rx.borrow());
        let message = tokio::time::timeout(Duration::from_secs(60), client_ws.next())
            .await
            .expect("WebSocket I/O was blocked by outbox recovery")
            .unwrap()
            .unwrap();
        assert_eq!(message.into_text().unwrap(), "responsive");
        done_tx.send(()).ok();
        let progressed_while_held = watchdog.join().unwrap();
        activity.await.unwrap();
        let store = tokio::time::timeout(Duration::from_secs(60), opening)
            .await
            .expect("outbox recovery did not complete")
            .unwrap()
            .unwrap();
        assert!(
            progressed_while_held,
            "timer, shutdown and socket probes required recovery gate release"
        );
        assert_eq!(store.pending_count().unwrap(), RETAINED as usize);
        let pending = store.pending().await.unwrap().unwrap();
        assert_eq!(pending.ordinal, 0);
        assert_eq!(pending.signal_id, stable_signal_id);
        assert_eq!(fs::read(outside).unwrap(), b"preserved");
    }

    #[cfg(feature = "test-support")]
    #[tokio::test]
    async fn writer_retains_fixture_storage_until_accepted_jobs_drain() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct Guard(Arc<AtomicBool>);
        impl Drop for Guard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let root = tempfile::tempdir().unwrap();
        let dropped = Arc::new(AtomicBool::new(false));
        let guard = Arc::new(Guard(dropped.clone()));
        let store = DurableSignalStore::open_with_codex_home_and_executor(
            root.path(),
            RUNTIME_ID,
            root.path().join("codex-home"),
            crate::blocking::BlockingExecutor::new(1),
            Some(guard.clone()),
        )
        .await
        .unwrap();
        drop(guard);
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let writer = store.writer.clone();
        let request = writer.request({
            let gate = gate.clone();
            move |_| gate.wait()
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        drop(request);
        drop(store);
        drop(writer);
        assert!(!dropped.load(Ordering::SeqCst));
        gate.release();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !dropped.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("writer retained its drained fixture guard");
    }

    #[tokio::test]
    async fn accepted_writer_request_finishes_after_caller_cancellation() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let completed = Arc::new(AtomicBool::new(false));
        let caller = tokio::spawn({
            let writer = store.writer.clone();
            let gate = gate.clone();
            let completed = completed.clone();
            async move {
                writer
                    .run(move |_| {
                        gate.wait();
                        completed.store(true, Ordering::SeqCst);
                    })
                    .await
            }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        caller.abort();
        let _ = caller.await;
        gate.release();
        // The next FIFO request observes completion even though its predecessor's
        // result receiver has gone away.
        assert!(store
            .writer
            .run(move |_| completed.load(Ordering::SeqCst))
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn stopped_capacity_optional_append_is_canceled_before_writer_admission() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let paused = store.writer.request({
            let gate = gate.clone();
            move |_| gate.wait()
        });
        gate.wait_for_entries(1).await;
        for _ in 0..store.writer.tx.max_capacity() {
            assert!(store
                .writer
                .tx
                .try_send(DiskRequest::Job(Box::new(|_| {})))
                .is_ok());
        }

        let stop = tokio_util::sync::CancellationToken::new();
        let mut append =
            Box::pin(store.persist_emission_if_capacity(exited("stopped").into(), Some(&stop)));
        assert!(futures_util::poll!(append.as_mut()).is_pending());
        stop.cancel();
        assert!(append.await.unwrap().is_none());
        drop(release);
        paused.await.unwrap();
        assert_eq!(store.publication_barrier().await.unwrap(), 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn current_thread_count_quota_allows_reconnect_drain_to_unblock_producer() {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap(),
        );
        {
            let mut outbox = store.lock().unwrap();
            outbox.entry_count = MAX_ENTRIES - 1;
        }
        store.persist(exited("release")).await.unwrap();
        let producer = {
            let store = store.clone();
            tokio::spawn(async move { store.persist(exited("blocked")).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!producer.is_finished());
        let release = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&release, release.signal_id)
            .await
            .unwrap());
        let blocked = tokio::time::timeout(Duration::from_secs(1), producer)
            .await
            .expect("producer did not resume after ACK")
            .unwrap()
            .unwrap();
        assert_eq!(
            store.pending().await.unwrap().unwrap().signal_id,
            blocked.signal_id
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn saturated_multi_worker_byte_quota_unblocks_after_ack_drain() {
        let root = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(root.path(), RUNTIME_ID)
                .await
                .unwrap(),
        );
        store.persist(exited("release")).await.unwrap();
        {
            let mut outbox = store.lock().unwrap();
            let release_bytes = outbox.retained_bytes;
            outbox.retained_bytes = MAX_RETAINED_BYTES - release_bytes / 2;
        }
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let mut first_producer = {
            let store = store.clone();
            let barrier = barrier.clone();
            tokio::spawn(async move {
                barrier.wait();
                store.persist(exited("byte-blocked-one")).await
            })
        };
        let mut second_producer = {
            let store = store.clone();
            let barrier = barrier.clone();
            tokio::spawn(async move {
                barrier.wait();
                store.persist(exited("byte-blocked-two")).await
            })
        };
        barrier.wait();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!first_producer.is_finished());
        assert!(!second_producer.is_finished());

        let ack_task = {
            let store = store.clone();
            tokio::spawn(async move {
                let release = store.pending().await?.unwrap();
                store.acknowledge(&release, release.signal_id).await
            })
        };
        assert!(tokio::time::timeout(Duration::from_secs(1), ack_task)
            .await
            .expect("ACK task was starved by saturated producers")
            .unwrap()
            .unwrap());

        let first_was_one = tokio::select! {
            result = &mut first_producer => {
                result.unwrap().unwrap();
                true
            }
            result = &mut second_producer => {
                result.unwrap().unwrap();
                false
            }
        };
        let resumed = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&resumed, resumed.signal_id)
            .await
            .unwrap());
        let remaining = if first_was_one {
            second_producer
        } else {
            first_producer
        };
        tokio::time::timeout(Duration::from_secs(1), remaining)
            .await
            .expect("second producer did not resume after draining the first")
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn oversize_record_fails_closed_without_allocating_identity_or_entry() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let signal = Signal::SessionStarted {
            agent_id: AgentId::new("a"),
            execution_generation: Some(0),
            spawn_incarnation_id: Some(Uuid::nil()),
            session_id: "x".repeat(MAX_ENTRY_BYTES as usize + 1),
            resumable: true,
            replaces_session_id: None,
        };
        let error = store.persist(signal).await.unwrap_err();
        assert_eq!(
            error.to_string(),
            "durable signal exceeds outbox record limit"
        );
        assert_eq!(store.pending_count().unwrap(), 0);
    }

    #[tokio::test]
    async fn reopen_upgrades_previous_outbox_entry_without_changing_identity_or_payload() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let stamped = store.persist(exited("previous-protocol")).await.unwrap();
        let entry = outbox_path(root.path()).join(entry_name(0));
        let original: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&entry).unwrap()).unwrap();
        let mut legacy = original.clone();
        persisted_fixture_version(&mut legacy, wire::PROTOCOL_VERSION - 1);
        std::fs::write(&entry, serde_json::to_vec(&legacy).unwrap()).unwrap();
        drop(store);

        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let pending = reopened.pending().await.unwrap().unwrap();
        let upgraded: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(pending.signal_id, stamped.signal_id);
        assert_eq!(pending.ordinal, 0);
        assert_eq!(upgraded["v"], wire::PROTOCOL_VERSION);
        assert_eq!(upgraded["signalId"], original["signalId"]);
        assert_eq!(upgraded["signal"], original["signal"]);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(entry).unwrap()).unwrap(),
            upgraded
        );
    }

    #[tokio::test]
    async fn reopen_upgrades_historic_codex_candidate_and_repairs_exact_signal() {
        // One record the running build cannot decode fails the whole outbox
        // open, so every version the table claims has to survive a reopen.
        for &version in PERSISTED_SIGNAL_VERSIONS {
            if version == wire::PROTOCOL_VERSION {
                continue;
            }
            let work = tempfile::tempdir().unwrap();
            let codex = tempfile::tempdir().unwrap();
            let store = DurableSignalStore::open_with_codex_home(
                work.path(),
                RUNTIME_ID,
                codex.path().to_path_buf(),
            )
            .await
            .unwrap();
            let candidate = store
                .publish_codex_candidate(
                    Signal::SessionStarted {
                        agent_id: AgentId::new("historic-candidate"),
                        execution_generation: Some(u64::from(version)),
                        spawn_incarnation_id: Some(Uuid::new_v4()),
                        session_id: "historic-session".into(),
                        resumable: false,
                        replaces_session_id: Some("prior-session".into()),
                    },
                    "sessions/historic.jsonl".into(),
                )
                .await
                .unwrap();
            let candidate_path =
                codex
                    .path()
                    .join(".unc")
                    .join(CODEX_METADATA_DIR)
                    .join(codex_candidate_name(
                        "historic-candidate",
                        u64::from(version),
                        "historic-session",
                    ));
            rewrite_embedded_envelope_version(&candidate_path, version);
            std::fs::remove_file(outbox_path(work.path()).join(entry_name(candidate.ordinal)))
                .unwrap();
            drop(store);

            let reopened = DurableSignalStore::open_with_codex_home(
                work.path(),
                RUNTIME_ID,
                codex.path().to_path_buf(),
            )
            .await
            .unwrap();
            let pending = reopened.pending().await.unwrap().unwrap();
            let repaired: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
            assert_eq!(pending.signal_id, candidate.signal_id);
            assert_eq!(pending.ordinal, candidate.ordinal);
            assert_eq!(repaired["v"], wire::PROTOCOL_VERSION);
            assert_eq!(repaired["signal"]["type"], "SessionStarted");
            assert_eq!(repaired["signal"]["sessionId"], "historic-session");
            assert_eq!(
                embedded_envelope(&candidate_path)["v"],
                wire::PROTOCOL_VERSION
            );
        }
    }

    #[tokio::test]
    async fn reopen_upgrades_previous_codex_marker_and_repairs_exact_signal() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .await
        .unwrap();
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new("previous-marker"),
                    execution_generation: Some(9),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    session_id: "previous-marker-session".into(),
                    resumable: false,
                    replaces_session_id: None,
                },
                "sessions/previous-marker.jsonl".into(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap();
        assert!(store
            .promote_codex_candidate(candidate.clone())
            .await
            .unwrap());
        let resumable = store.pending().await.unwrap().unwrap();
        let marker_path =
            codex
                .path()
                .join(".unc")
                .join(CODEX_METADATA_DIR)
                .join(codex_marker_name(
                    "previous-marker",
                    9,
                    "previous-marker-session",
                ));
        rewrite_embedded_envelope_version(&marker_path, wire::PROTOCOL_VERSION - 1);
        std::fs::remove_file(outbox_path(work.path()).join(entry_name(resumable.ordinal))).unwrap();
        drop(store);

        let reopened = DurableSignalStore::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .await
        .unwrap();
        let pending = reopened.pending().await.unwrap().unwrap();
        let repaired: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(pending.signal_id, resumable.signal_id);
        assert_eq!(pending.ordinal, resumable.ordinal);
        assert_eq!(repaired["v"], wire::PROTOCOL_VERSION);
        assert_eq!(repaired["signal"]["type"], "SessionResumable");
        assert_eq!(embedded_envelope(&marker_path)["v"], wire::PROTOCOL_VERSION);
    }

    #[test]
    fn previous_protocol_fixture_lifts_without_changing_signal_or_delivery_metadata() {
        let fixture = v36_fixture();
        for mut previous in fixture["entries"].as_array().unwrap().iter().cloned() {
            assert_eq!(previous["v"], 36);
            let (lifted, envelope) = decode_persisted_envelope(&previous.to_string()).unwrap();
            assert!(lifted);
            wire::validate_signal_envelope(&envelope).unwrap();
            previous["v"] = wire::PROTOCOL_VERSION.into();
            assert_eq!(serde_json::to_value(envelope).unwrap(), previous);
        }
    }

    #[tokio::test]
    async fn reopening_keeps_agent_resource_readings_and_ordered_identity() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        for resource_refresh in [None, Some(true)] {
            store
                .persist(Signal::AgentStateChanged {
                    agent_id: crate::types::AgentId::new("41"),
                    execution_generation: Some(7),
                    new_state: crate::types::AgentState::Idle,
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    turn_epoch: Some(4),
                    started_delivery_id: None,
                    rss_bytes: Some(4096),
                    cpu_percent: Some(101.25),
                    resource_refresh,
                })
                .await
                .unwrap();
        }
        let before = store.pending_after(None, 4).await.unwrap();
        assert_eq!(before.len(), 2);
        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let after = reopened.pending_after(None, 4).await.unwrap();
        assert_eq!(after.len(), before.len());
        for (old, replayed) in before.iter().zip(&after) {
            assert_eq!(replayed.ordinal, old.ordinal);
            assert_eq!(replayed.signal_id, old.signal_id);
            assert_eq!(replayed.json, old.json);
            let value: serde_json::Value = serde_json::from_str(&replayed.json).unwrap();
            assert_eq!(value["signal"]["rssBytes"], 4096);
            assert_eq!(value["signal"]["cpuPercent"], 101.25);
        }
        let marked: serde_json::Value = serde_json::from_str(&after[1].json).unwrap();
        assert_eq!(marked["signal"]["resourceRefresh"], true);
    }

    #[tokio::test]
    async fn reopen_quarantines_unsupported_protocol_and_uncommitted_files() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let stale = store.persist(exited("stale-version")).await.unwrap();
        let current = store.persist(exited("current-version")).await.unwrap();
        drop(store);
        let dir = outbox_path(root.path());
        let stale_path = dir.join(entry_name(0));
        let mut stale_json: serde_json::Value =
            serde_json::from_slice(&fs::read(&stale_path).unwrap()).unwrap();
        persisted_fixture_version(&mut stale_json, wire::PROTOCOL_VERSION - 2);
        fs::write(&stale_path, stale_json.to_string()).unwrap();
        fs::write(
            dir.join("2.tmp"),
            fs::read(dir.join(entry_name(1))).unwrap(),
        )
        .unwrap();
        fs::write(dir.join(".partial-uncommitted"), b"partial").unwrap();
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let pending = reopened.pending_after(None, 10).await.unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].signal_id, current.signal_id);
        assert_ne!(pending[0].signal_id, stale.signal_id);
        assert_eq!(pending[0].ordinal, 1);
        assert_eq!(fs::read_dir(dir.join(QUARANTINE_DIR)).unwrap().count(), 3);
    }

    #[test]
    fn persisted_envelope_upgrade_covers_every_supported_version() {
        let current = serde_json::to_string(
            &wire::signal_to_wire(
                &Signal::AuthRequired {
                    adapter_type: "bounded".into(),
                    url: None,
                    needs_code: false,
                    code: None,
                },
                None,
            )
            .into_envelope(Uuid::new_v4()),
        )
        .unwrap();
        let (upgraded, round_trip) = decode_persisted_envelope(&current).unwrap();
        assert!(!upgraded);
        assert_eq!(serde_json::to_string(&round_trip).unwrap(), current);

        // The table says which versions are readable; this says they are. A
        // version listed but not decodable fails recovery on a live runtime,
        // where the record is the one a previous build left on disk.
        for &version in PERSISTED_SIGNAL_VERSIONS {
            let mut persisted: serde_json::Value = serde_json::from_str(&current).unwrap();
            persisted_fixture_version(&mut persisted, version);
            let (upgraded, envelope) = decode_persisted_envelope(&persisted.to_string()).unwrap();
            assert_eq!(upgraded, version != wire::PROTOCOL_VERSION);
            assert_eq!(envelope.v, wire::PROTOCOL_VERSION);
        }

        let mut outside: serde_json::Value = serde_json::from_str(&current).unwrap();
        persisted_fixture_version(&mut outside, wire::PROTOCOL_VERSION + 1);
        assert!(decode_persisted_envelope(&outside.to_string()).is_err());
        persisted_fixture_version(&mut outside, wire::PROTOCOL_VERSION - 2);
        assert!(decode_persisted_envelope(&outside.to_string()).is_err());

        let mut lifted: serde_json::Value = serde_json::from_str(&current).unwrap();
        persisted_fixture_version(&mut lifted, wire::PROTOCOL_VERSION - 1);
        lifted
            .as_object_mut()
            .unwrap()
            .insert("unexpected".into(), true.into());
        assert!(decode_persisted_envelope(&lifted.to_string()).is_err());
    }

    #[test]
    fn codex_metadata_rejects_future_and_malformed_embedded_envelopes() {
        let incarnation = Uuid::new_v4();
        let candidate_signal_id = Uuid::new_v4();
        let candidate_envelope = wire::signal_to_wire(
            &Signal::SessionStarted {
                agent_id: AgentId::new("bounded-candidate"),
                execution_generation: Some(4),
                spawn_incarnation_id: Some(incarnation),
                session_id: "bounded-session".into(),
                resumable: false,
                replaces_session_id: None,
            },
            None,
        )
        .into_envelope(candidate_signal_id);
        let mut candidate = CodexSessionCandidate {
            version: 1,
            agent_id: "bounded-candidate".into(),
            execution_generation: 4,
            session_id: "bounded-session".into(),
            origin_spawn_incarnation_id: incarnation,
            rollout_relative: "sessions/bounded.jsonl".into(),
            replaces_session_id: None,
            phase: CodexPublicationPhase::Prepared,
            signal_id: candidate_signal_id,
            ordinal: 0,
            envelope_json: serde_json::to_string(&candidate_envelope).unwrap(),
            materialized: false,
        };
        assert!(valid_codex_candidate(&candidate));
        let current_envelope_json = candidate.envelope_json.clone();
        for &version in PERSISTED_SIGNAL_VERSIONS {
            let mut persisted: serde_json::Value =
                serde_json::from_str(&current_envelope_json).unwrap();
            persisted_fixture_version(&mut persisted, version);
            candidate.envelope_json = persisted.to_string();
            assert!(valid_codex_candidate(&candidate));
        }
        let mut outside: serde_json::Value = serde_json::from_str(&current_envelope_json).unwrap();
        persisted_fixture_version(&mut outside, wire::PROTOCOL_VERSION + 1);
        candidate.envelope_json = outside.to_string();
        assert!(!valid_codex_candidate(&candidate));

        let marker_signal_id = Uuid::new_v4();
        let marker_envelope = wire::signal_to_wire(
            &Signal::SessionResumable {
                agent_id: AgentId::new("bounded-candidate"),
                execution_generation: Some(4),
                spawn_incarnation_id: Some(incarnation),
                session_id: "bounded-session".into(),
            },
            None,
        )
        .into_envelope(marker_signal_id);
        let mut marker = CodexMaterializationMarker {
            version: 1,
            agent_id: "bounded-candidate".into(),
            execution_generation: 4,
            session_id: "bounded-session".into(),
            origin_spawn_incarnation_id: incarnation,
            rollout_relative: "sessions/bounded.jsonl".into(),
            phase: CodexPublicationPhase::Prepared,
            signal_id: marker_signal_id,
            ordinal: 1,
            envelope_json: serde_json::to_string(&marker_envelope).unwrap(),
        };
        assert!(valid_codex_marker(&marker));
        let mut malformed: serde_json::Value = serde_json::from_str(&marker.envelope_json).unwrap();
        persisted_fixture_version(&mut malformed, wire::PROTOCOL_VERSION - 1);
        malformed["unexpected"] = true.into();
        marker.envelope_json = malformed.to_string();
        assert!(!valid_codex_marker(&marker));
    }

    async fn assert_candidate_fsync_precedes_session_started(replaces_session_id: Option<String>) {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let mut outbox = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        outbox.fail_after_codex_candidate_fsync = true;
        let store = store_for(outbox);
        let incarnation = Uuid::new_v4();
        let result = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new("ordered-candidate"),
                    execution_generation: Some(11),
                    spawn_incarnation_id: Some(incarnation),
                    session_id: "ordered-session".into(),
                    resumable: false,
                    replaces_session_id: replaces_session_id.clone(),
                },
                "sessions/ordered.jsonl".into(),
            )
            .await;
        assert!(result.is_err());
        assert!(store.pending().await.unwrap().is_none());

        let candidate_path =
            codex
                .path()
                .join(".unc")
                .join(CODEX_METADATA_DIR)
                .join(codex_candidate_name(
                    "ordered-candidate",
                    11,
                    "ordered-session",
                ));
        let candidate: CodexSessionCandidate =
            serde_json::from_slice(&std::fs::read(candidate_path).unwrap()).unwrap();
        assert_eq!(candidate.phase, CodexPublicationPhase::Prepared);
        assert_eq!(candidate.replaces_session_id, replaces_session_id);
        drop(store);

        let reopened = store_for(
            DurableSignalOutbox::open_with_codex_home(
                work.path(),
                RUNTIME_ID,
                codex.path().to_path_buf(),
            )
            .unwrap(),
        );
        let pending = reopened.pending().await.unwrap().unwrap();
        assert_eq!(pending.signal_id, candidate.signal_id);
        assert_eq!(pending.ordinal, candidate.ordinal);
    }

    #[tokio::test]
    async fn candidate_fsync_precedes_initial_session_started() {
        assert_candidate_fsync_precedes_session_started(None).await;
    }

    #[tokio::test]
    async fn candidate_fsync_precedes_replacement_session_started() {
        assert_candidate_fsync_precedes_session_started(Some("missing-session".to_owned())).await;
    }

    #[tokio::test]
    async fn marker_fsync_precedes_session_resumable_outbox_entry() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let outbox = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        let store = store_for(outbox);
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new("ordered-marker"),
                    execution_generation: Some(12),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    session_id: "ordered-marker-session".into(),
                    resumable: false,
                    replaces_session_id: None,
                },
                "sessions/ordered-marker.jsonl".into(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap();
        store.lock().unwrap().fail_after_codex_marker_fsync = true;

        assert!(store
            .promote_codex_candidate(candidate.clone())
            .await
            .is_err());
        assert!(store.pending().await.unwrap().is_none());
        drop(store);

        let reopened = store_for(
            DurableSignalOutbox::open_with_codex_home(
                work.path(),
                RUNTIME_ID,
                codex.path().to_path_buf(),
            )
            .unwrap(),
        );
        let pending = reopened.pending().await.unwrap().unwrap();
        let json: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(json["signal"]["type"], "SessionResumable");
        assert_eq!(json["signalId"], pending.signal_id.to_string());
    }

    /// A test build resolves its Codex home inside its own workdir, never from
    /// `$CODEX_HOME`/`$HOME`. Tests run on machines that also run a runtime,
    /// and that runtime's live home holds the readiness records it is reading:
    /// rewriting them — a protocol bump under test rewrites every record it
    /// opens — leaves the runtime unable to read its own candidates, and it
    /// drops the control-plane socket on every reconnect.
    #[tokio::test]
    async fn default_open_confines_codex_records_to_the_workdir() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new("confined-agent"),
                    execution_generation: Some(3),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    session_id: "confined-session".into(),
                    resumable: false,
                    replaces_session_id: None,
                },
                "sessions/rollout-confined.jsonl".to_owned(),
            )
            .await
            .unwrap();

        let written = root
            .path()
            .join(TEST_CODEX_HOME)
            .join(".unc")
            .join(CODEX_METADATA_DIR)
            .join(codex_candidate_name(
                &candidate.agent_id,
                candidate.execution_generation,
                &candidate.session_id,
            ));
        assert!(
            written.is_file(),
            "candidate must land under the test's own workdir, not a home resolved from the environment"
        );
    }

    #[tokio::test]
    async fn codex_candidate_promotes_without_a_tailer_and_repairs_marker_on_restart() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let relative = PathBuf::from("sessions/2026/09/03/rollout-session.jsonl");
        let outbox = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        let store = store_for(outbox);
        let incarnation = Uuid::new_v4();
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new("candidate-agent"),
                    execution_generation: Some(9),
                    spawn_incarnation_id: Some(incarnation),
                    session_id: "session-cross-incarnation".into(),
                    resumable: false,
                    replaces_session_id: Some("missing-session".into()),
                },
                relative.to_str().unwrap().to_owned(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        let started_json: serde_json::Value = serde_json::from_str(&started.json).unwrap();
        assert_eq!(started_json["signal"]["type"], "SessionStarted");
        assert_eq!(started_json["signal"]["resumable"], false);
        assert_eq!(
            started_json["signal"]["replacesSessionId"],
            "missing-session"
        );
        store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap();

        let pinned = crate::safe_remove::PinnedRoot::admit(codex.path(), false).unwrap();
        assert_eq!(
            store
                .codex_candidate_readiness(candidate.clone(), pinned.clone())
                .await,
            CodexCandidateReadiness::NotFound
        );
        std::fs::create_dir_all(codex.path().join(relative.parent().unwrap())).unwrap();
        symlink(
            codex.path().join("missing-target"),
            codex.path().join(&relative),
        )
        .unwrap();
        assert_eq!(
            store
                .codex_candidate_readiness(candidate.clone(), pinned.clone())
                .await,
            CodexCandidateReadiness::Invalid
        );
        std::fs::remove_file(codex.path().join(&relative)).unwrap();
        std::fs::create_dir(codex.path().join(&relative)).unwrap();
        assert_eq!(
            store
                .codex_candidate_readiness(candidate.clone(), pinned.clone())
                .await,
            CodexCandidateReadiness::Invalid
        );
        std::fs::remove_dir(codex.path().join(&relative)).unwrap();
        std::fs::write(codex.path().join(&relative), b"{}\n").unwrap();
        assert_eq!(
            store
                .codex_candidate_readiness(candidate.clone(), pinned)
                .await,
            CodexCandidateReadiness::Materialized
        );
        assert!(store
            .promote_codex_candidate(candidate.clone())
            .await
            .unwrap());
        assert!(!store
            .promote_codex_candidate(candidate.clone())
            .await
            .unwrap());
        let marker_before_crash = store.pending().await.unwrap().unwrap();
        std::fs::remove_file(
            outbox_path(work.path()).join(entry_name(marker_before_crash.ordinal)),
        )
        .unwrap();
        drop(store);

        let reopened = store_for(
            DurableSignalOutbox::open_with_codex_home(
                work.path(),
                RUNTIME_ID,
                codex.path().to_path_buf(),
            )
            .unwrap(),
        );
        let resumable = reopened.pending().await.unwrap().unwrap();
        let resumable_json: serde_json::Value = serde_json::from_str(&resumable.json).unwrap();
        assert_eq!(resumable_json["signal"]["type"], "SessionResumable");
        assert_eq!(resumable_json["signalId"], resumable.signal_id.to_string());
        reopened
            .acknowledge(&resumable, resumable.signal_id)
            .await
            .unwrap();
        assert!(reopened.pending().await.unwrap().is_none());
        let retained = reopened
            .codex_candidate(
                "candidate-agent".into(),
                9,
                "session-cross-incarnation".into(),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(retained.materialized);
        assert_eq!(retained.origin_spawn_incarnation_id, incarnation);
    }

    #[tokio::test]
    async fn codex_candidate_partial_before_first_fsync_repairs_exact_signal() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let outbox = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        let store = store_for(outbox);
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new("partial-agent"),
                    execution_generation: Some(3),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    session_id: "partial-session".into(),
                    resumable: false,
                    replaces_session_id: None,
                },
                "sessions/partial.jsonl".into(),
            )
            .await
            .unwrap();
        let original_signal_id = candidate.signal_id;
        let original_ordinal = candidate.ordinal;
        drop(store);

        let metadata_dir = codex.path().join(".unc").join(CODEX_METADATA_DIR);
        let final_name = codex_candidate_name("partial-agent", 3, "partial-session");
        let mut prepared = candidate;
        prepared.phase = CodexPublicationPhase::Prepared;
        std::fs::remove_file(metadata_dir.join(final_name)).unwrap();
        std::fs::write(
            metadata_dir.join(".partial-crash-cut"),
            serde_json::to_vec(&prepared).unwrap(),
        )
        .unwrap();
        std::fs::remove_file(outbox_path(work.path()).join(entry_name(original_ordinal))).unwrap();

        let reopened = store_for(
            DurableSignalOutbox::open_with_codex_home(
                work.path(),
                RUNTIME_ID,
                codex.path().to_path_buf(),
            )
            .unwrap(),
        );
        let pending = reopened.pending().await.unwrap().unwrap();
        assert_eq!(pending.ordinal, original_ordinal);
        assert_eq!(pending.signal_id, original_signal_id);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&pending.json).unwrap()["signal"]["type"],
            "SessionStarted"
        );
    }

    fn auth_signal() -> Signal {
        Signal::AuthRequired {
            adapter_type: "codex".into(),
            url: None,
            needs_code: false,
            code: None,
        }
    }

    fn reopen_store(work: &Path, codex: &Path) -> DurableSignalStore {
        store_for(
            DurableSignalOutbox::open_with_codex_home(work, RUNTIME_ID, codex.to_path_buf())
                .unwrap(),
        )
    }

    fn codex_started(agent: &str, generation: u64, session: &str) -> Signal {
        Signal::SessionStarted {
            agent_id: AgentId::new(agent),
            execution_generation: Some(generation),
            spawn_incarnation_id: Some(Uuid::new_v4()),
            session_id: session.into(),
            resumable: false,
            replaces_session_id: None,
        }
    }

    /// Publish, ACK and retain one exit, leaving a ServicesCleaned record with
    /// a kept worktree on disk.
    async fn retain_exit(store: &DurableSignalStore, agent: &str) -> ExitedAgentRecord {
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record(agent, incarnation),
                exact_exit(agent, incarnation),
            )
            .await
            .unwrap();
        let published = store.publish_exited_agent(&prepared).await.unwrap();
        let removed = store
            .acknowledge_batch(
                vec![(published.signal_id.unwrap(), published.ordinal.unwrap())],
                |_| {},
            )
            .await
            .unwrap();
        assert_eq!(removed.len(), 1);
        let mut cleaned = published.clone();
        cleaned.service_disposition = ExitedAgentDisposition::Cleaned;
        cleaned.worktree_disposition = ExitedAgentDisposition::Retained;
        store.update_exited_agent(cleaned).await.unwrap()
    }

    async fn wait_until(mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }

    /// Hold the writer so later requests queue behind it.
    async fn hold_writer(store: &DurableSignalStore) -> Arc<crate::blocking::DelayGate> {
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let held = gate.clone();
        drop(tokio::spawn(store.writer.request(move |_| held.wait())));
        let entered = gate.clone();
        wait_until(|| entered.entered() == 1).await;
        gate
    }

    fn on_disk_meta(work: &Path) -> OutboxMeta {
        serde_json::from_slice(&std::fs::read(outbox_path(work).join(META_FILE)).unwrap()).unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn post_open_delivery_and_lookups_list_no_directories() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        for index in 0..1_000 {
            retain_exit(&store, &format!("retained-{index:04}")).await;
            store
                .publish_codex_candidate(
                    codex_started(&format!("codex-{index:04}"), 1, &format!("session-{index}")),
                    format!("sessions/rollout-{index}.jsonl"),
                )
                .await
                .unwrap();
        }
        let started = store.pending_after(None, 2_000).await.unwrap();
        assert_eq!(started.len(), 1_000);
        store
            .acknowledge_batch(
                started
                    .iter()
                    .map(|pending| (pending.signal_id, pending.ordinal))
                    .collect(),
                |_| {},
            )
            .await
            .unwrap();
        drop(store);

        let store = reopen_store(work.path(), codex.path());
        assert_eq!(store.writer_scan_counters_for_test().await, (0, 0));

        for _ in 0..5 {
            store.persist(auth_signal()).await.unwrap();
        }
        let window = store.pending_after(None, 64).await.unwrap();
        assert_eq!(window.len(), 5);
        let acked = window
            .iter()
            .map(|pending| (pending.signal_id, pending.ordinal))
            .collect::<Vec<_>>();
        assert_eq!(
            store
                .acknowledge_batch(acked.clone(), |_| {})
                .await
                .unwrap()
                .iter()
                .map(|acked| (acked.signal_id, acked.ordinal))
                .collect::<Vec<_>>(),
            acked
        );

        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("fresh-exit", incarnation),
                exact_exit("fresh-exit", incarnation),
            )
            .await
            .unwrap();
        store.publish_exited_agent(&prepared).await.unwrap();
        let exit = store.pending().await.unwrap().unwrap();
        assert!(store.acknowledge(&exit, exit.signal_id).await.unwrap());
        let key = ("fresh-exit".to_owned(), Some(7), Some(incarnation));
        let found = store.exited_agent(key).await.unwrap().unwrap();
        assert_eq!(found.phase, ExitedAgentPhase::AckObserved);
        assert!(store
            .exited_agent(("retained-0500".to_owned(), Some(7), Some(Uuid::new_v4())))
            .await
            .unwrap()
            .is_none());

        let candidate = store
            .codex_candidate("codex-0500".into(), 1, "session-500".into())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            store
                .codex_candidates("codex-0500".into(), 1)
                .await
                .unwrap()
                .len(),
            1
        );
        let pinned = crate::safe_remove::PinnedRoot::admit(codex.path(), false).unwrap();
        assert_eq!(
            store
                .codex_candidate_readiness(candidate.clone(), pinned)
                .await,
            CodexCandidateReadiness::NotFound
        );
        assert!(store.promote_codex_candidate(candidate).await.unwrap());
        let resumable = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&resumable, resumable.signal_id)
            .await
            .unwrap());
        assert!(
            store
                .codex_candidate("codex-0500".into(), 1, "session-500".into())
                .await
                .unwrap()
                .unwrap()
                .materialized
        );

        assert_eq!(store.writer_scan_counters_for_test().await, (0, 0));
    }

    #[tokio::test]
    async fn malformed_exited_record_after_open_does_not_stall_delivery() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let retained = retain_exit(&store, "corrupted-later").await;
        std::fs::write(
            outbox_path(work.path()).join(exited_agent_name(&retained).unwrap()),
            b"{not json",
        )
        .unwrap();
        store.persist(auth_signal()).await.unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap());
        assert!(store.pending().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn reopen_keeps_next_above_an_acked_retained_exit() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let lower = store.persist_with_ordinal(auth_signal()).await.unwrap();
        assert_eq!(lower.ordinal, 0);
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("higher", incarnation),
                exact_exit("higher", incarnation),
            )
            .await
            .unwrap();
        let published = store.publish_exited_agent(&prepared).await.unwrap();
        assert_eq!(published.ordinal, Some(1));
        // The exit is ACKed out of FIFO order; the lower entry stays unacked.
        store
            .acknowledge_batch(vec![(published.signal_id.unwrap(), 1)], |_| {})
            .await
            .unwrap();
        drop(store);
        // A torn or lost meta.json leaves only the entries and records.
        std::fs::remove_file(outbox_path(work.path()).join(META_FILE)).unwrap();

        let store = reopen_store(work.path(), codex.path());
        let appended = store.persist_with_ordinal(auth_signal()).await.unwrap();
        assert_eq!(appended.ordinal, 2);
        drop(store);

        let store = reopen_store(work.path(), codex.path());
        let window = store.pending_after(None, 64).await.unwrap();
        assert_eq!(
            window
                .iter()
                .map(|pending| (pending.ordinal, pending.signal_id))
                .collect::<Vec<_>>(),
            vec![
                (0, lower.stamped.signal_id),
                (2, appended.stamped.signal_id)
            ]
        );
    }

    #[tokio::test]
    async fn exit_repair_never_unlinks_another_signal_at_its_ordinal() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let retained = retain_exit(&store, "reused-slot").await;
        drop(store);
        // A foreign entry at the retained exit's ordinal: repair must keep it.
        let foreign = StampedSignal {
            signal_id: Uuid::new_v4(),
            state_order: None,
            signal: auth_signal(),
        };
        let json = serde_json::to_vec(
            &wire::signal_to_wire(&foreign.signal, None).into_envelope(foreign.signal_id),
        )
        .unwrap();
        std::fs::write(
            outbox_path(work.path()).join(entry_name(retained.ordinal.unwrap())),
            json,
        )
        .unwrap();
        let store = reopen_store(work.path(), codex.path());
        let pending = store.pending().await.unwrap().unwrap();
        assert_eq!(pending.signal_id, foreign.signal_id);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn queued_appends_share_one_commit_without_metadata_writes() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = Arc::new(reopen_store(work.path(), codex.path()));
        let before = on_disk_meta(work.path());
        let gate = hold_writer(&store).await;
        let tasks = (0..3)
            .map(|_| {
                let store = store.clone();
                tokio::spawn(async move { store.persist_with_ordinal(exited("batched")).await })
            })
            .collect::<Vec<_>>();
        let queued = store.clone();
        wait_until(|| queued.queued_requests_for_test() == 3).await;
        gate.release();
        let mut persisted = Vec::new();
        for task in tasks {
            persisted.push(task.await.unwrap().unwrap());
        }
        persisted.sort_by_key(|persisted| persisted.ordinal);
        assert_eq!(
            persisted
                .iter()
                .map(|persisted| persisted.ordinal)
                .collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        let sequences = persisted
            .iter()
            .map(|persisted| persisted.stamped.state_order.unwrap().state_sequence)
            .collect::<Vec<_>>();
        assert_eq!(sequences, vec![1, 2, 3]);
        assert_eq!(store.persisted_next(), 3);
        let after = on_disk_meta(work.path());
        assert_eq!(
            (after.next, after.state_sequence_high_water),
            (before.next, 0)
        );
        drop(store);

        // Recovery rebuilds next and the high-water from the entries alone.
        let reopened = reopen_store(work.path(), codex.path());
        let next = reopened
            .persist_with_ordinal(exited("after"))
            .await
            .unwrap();
        assert_eq!(next.ordinal, 3);
        assert_eq!(next.stamped.state_order.unwrap().state_sequence, 4);
        assert_eq!(
            next.stamped.state_order.unwrap().stream_epoch,
            persisted[0].stamped.state_order.unwrap().stream_epoch
        );
    }

    async fn assert_failed_batch_rolls_back(
        fail: impl FnOnce(&mut DurableSignalOutbox),
        next_ordinal: u64,
    ) {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = Arc::new(reopen_store(work.path(), codex.path()));
        fail(&mut store.lock().unwrap());
        let gate = hold_writer(&store).await;
        let tasks = (0..3)
            .map(|_| {
                let store = store.clone();
                tokio::spawn(async move { store.persist_with_ordinal(exited("rolled-back")).await })
            })
            .collect::<Vec<_>>();
        let queued = store.clone();
        wait_until(|| queued.queued_requests_for_test() == 3).await;
        gate.release();
        for task in tasks {
            assert!(task.await.unwrap().is_err());
        }
        assert_eq!(store.pending_count().unwrap(), 0);
        for ordinal in 0..3 {
            assert!(!outbox_path(work.path()).join(entry_name(ordinal)).exists());
        }
        {
            let mut outbox = store.lock().unwrap();
            outbox.fail_append_write_at = None;
            outbox.fail_append_dir_sync = false;
        }
        // Ordinals and sequences of written entries are never handed out again.
        let next = store.persist_with_ordinal(exited("after")).await.unwrap();
        assert_eq!(next.ordinal, next_ordinal);
        assert_eq!(
            next.stamped.state_order.unwrap().state_sequence,
            next_ordinal + 1
        );
        assert_eq!(
            store.pending().await.unwrap().unwrap().ordinal,
            next_ordinal
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_entry_write_rolls_back_the_whole_append_batch() {
        // The third write fails after two entries reached disk.
        assert_failed_batch_rolls_back(|outbox| outbox.fail_append_write_at = Some(2), 2).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_directory_fsync_rolls_back_the_whole_append_batch() {
        assert_failed_batch_rolls_back(|outbox| outbox.fail_append_dir_sync = true, 3).await;
    }

    #[tokio::test]
    async fn agent_ack_wait_wakes_without_global_head_advance_and_rebuilds_after_restart() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        store
            .persist(codex_started("other", 7, "other-session"))
            .await
            .unwrap();
        store
            .persist(codex_started("own", 7, "own-session"))
            .await
            .unwrap();
        let barrier = store.publication_barrier().await.unwrap();
        drop(store);
        let store = Arc::new(reopen_store(work.path(), codex.path()));
        let (observed, snapshot) = oneshot::channel();
        let wait = tokio::spawn({
            let store = store.clone();
            async move {
                store
                    .wait_agent_acked_below("own", barrier, |value| {
                        let _ = observed.send(value);
                    })
                    .await
            }
        });
        let snapshot = snapshot.await.unwrap();
        assert_eq!(
            (
                snapshot.head,
                snapshot.barrier,
                snapshot.own_pending,
                snapshot.other_pending,
                snapshot.other_agents
            ),
            (0, 2, 1, 1, 1)
        );
        assert!(!wait.is_finished());
        let entries = store.pending_after(None, 64).await.unwrap();
        store
            .acknowledge_batch(vec![(entries[1].signal_id, entries[1].ordinal)], |_| {})
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), wait)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(25), store.wait_acked_through(barrier))
                .await
                .is_err()
        );
        assert_eq!(store.delivery_stats().await.unwrap().head, 0);
    }

    #[tokio::test]
    async fn agent_ack_wait_includes_exit_reservations_and_ignores_later_entries() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = Arc::new(reopen_store(work.path(), codex.path()));
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("own", incarnation),
                exact_exit("own", incarnation),
            )
            .await
            .unwrap();
        let barrier = store.publication_barrier().await.unwrap();
        let (observed, snapshot) = oneshot::channel();
        let wait = tokio::spawn({
            let store = store.clone();
            async move {
                store
                    .wait_agent_acked_below("own", barrier, |value| {
                        let _ = observed.send(value);
                    })
                    .await
            }
        });
        let snapshot = snapshot.await.unwrap();
        assert_eq!(snapshot.exit_blockers, 1);
        assert_eq!(snapshot.pending_below_barrier, 0);
        assert!(!wait.is_finished());
        store.publish_exited_agent(&prepared).await.unwrap();
        let entry = store.pending_after(None, 1).await.unwrap().remove(0);
        store
            .persist(codex_started("own", 8, "later-session"))
            .await
            .unwrap();
        store
            .acknowledge_batch(vec![(entry.signal_id, entry.ordinal)], |_| {})
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), wait)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(store.pending_after(None, 64).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn outbox_delivery_stats_count_sparse_entries_and_compute_maximum_age() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        for (index, time) in [3000, 1000, 2000].into_iter().enumerate() {
            store
                .persist_emission(crate::types::SignalEmission {
                    signal: codex_started(&format!("a{index}"), 7, "session"),
                    emitted_at: time,
                })
                .await
                .unwrap();
        }
        store
            .writer
            .run(|outbox| {
                let stats = outbox.delivery_stats(5000);
                assert_eq!(
                    (stats.entry_count, stats.oldest_unacked_age_ms,),
                    (3, Some(4000))
                );
                assert_eq!(outbox.delivery_stats(0).oldest_unacked_age_ms, Some(0));
            })
            .await
            .unwrap();
        let entries = store.pending_after(None, 64).await.unwrap();
        store
            .acknowledge_batch(vec![(entries[1].signal_id, entries[1].ordinal)], |_| {})
            .await
            .unwrap();
        store
            .writer
            .run(|outbox| {
                let stats = outbox.delivery_stats(5000);
                assert_eq!(
                    (
                        stats.next - stats.head,
                        stats.entry_count,
                        stats.oldest_unacked_age_ms
                    ),
                    (3, 2, Some(3000))
                );
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn delivery_metadata_survives_replay_and_restart_for_every_allocation_path() {
        use crate::types::SignalEmission;
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        store
            .persist_emission(SignalEmission {
                signal: auth_signal(),
                emitted_at: 1000,
            })
            .await
            .unwrap();
        let candidate = store
            .publish_codex_candidate_emission(
                SignalEmission {
                    signal: codex_started("metadata-codex", 7, "metadata-session"),
                    emitted_at: 2000,
                },
                "sessions/metadata.jsonl".into(),
            )
            .await
            .unwrap();
        assert!(store
            .promote_codex_candidate_at(candidate, 3000)
            .await
            .unwrap());
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("metadata-exit", incarnation),
                SignalEmission {
                    signal: exact_exit("metadata-exit", incarnation),
                    emitted_at: 4000,
                },
            )
            .await
            .unwrap();
        store.publish_exited_agent(&prepared).await.unwrap();
        let first = store.pending_after(None, 64).await.unwrap();
        assert_eq!(first.len(), 4);
        for (index, entry) in first.iter().enumerate() {
            let envelope: SignalEnvelope = serde_json::from_str(&entry.json).unwrap();
            assert_eq!(envelope.emitted_at, Some((index as u64 + 1) * 1000));
            assert_eq!(envelope.ordinal, Some(entry.ordinal));
        }
        let replay = store.pending_after(None, 64).await.unwrap();
        assert_eq!(
            first.iter().map(|e| &e.json).collect::<Vec<_>>(),
            replay.iter().map(|e| &e.json).collect::<Vec<_>>()
        );
        drop(store);
        let reopened = reopen_store(work.path(), codex.path());
        let replay = reopened.pending_after(None, 64).await.unwrap();
        assert_eq!(
            first.iter().map(|e| &e.json).collect::<Vec<_>>(),
            replay.iter().map(|e| &e.json).collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn acknowledge_batch_removes_any_ordinal_and_keeps_prefix_head() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        for _ in 0..3 {
            store.persist(auth_signal()).await.unwrap();
        }
        let window = store.pending_after(None, 64).await.unwrap();
        assert_eq!(store.pending_after(Some(0), 1).await.unwrap()[0].ordinal, 1);
        let middle = (window[1].signal_id, window[1].ordinal);
        let (completed_tx, completed_rx) = oneshot::channel();
        let removed = store
            .acknowledge_batch(vec![middle, middle, (Uuid::new_v4(), 0)], move |removed| {
                let _ = completed_tx.send(removed.to_vec());
            })
            .await
            .unwrap();
        let middle_acked = AckedSignal {
            signal_id: middle.0,
            ordinal: middle.1,
            superseded: Vec::new(),
        };
        assert_eq!(removed, vec![middle_acked.clone()]);
        assert_eq!(completed_rx.await.unwrap(), vec![middle_acked]);
        // Ordinal 0 is still unacked, so nothing past it counts as acked.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), store.wait_acked_through(1))
                .await
                .is_err()
        );
        assert!(store
            .acknowledge_batch(vec![middle], |_| {})
            .await
            .unwrap()
            .is_empty());
        store
            .acknowledge_batch(vec![(window[0].signal_id, 0)], |_| {})
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), store.wait_acked_through(2))
            .await
            .unwrap();
        assert_eq!(
            store
                .pending_after(None, 64)
                .await
                .unwrap()
                .iter()
                .map(|pending| pending.ordinal)
                .collect::<Vec<_>>(),
            vec![2]
        );
    }

    #[tokio::test]
    async fn pending_after_stops_before_a_prepared_exit_reservation() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        store.persist(auth_signal()).await.unwrap();
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("reserved", incarnation),
                exact_exit("reserved", incarnation),
            )
            .await
            .unwrap();
        store.persist(auth_signal()).await.unwrap();
        let window = store.pending_after(None, 64).await.unwrap();
        assert_eq!(
            window
                .iter()
                .map(|pending| pending.ordinal)
                .collect::<Vec<_>>(),
            vec![0]
        );
        store
            .acknowledge_batch(vec![(window[0].signal_id, 0)], |_| {})
            .await
            .unwrap();
        // The reservation holds the head below the later entry.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), store.wait_acked_through(2))
                .await
                .is_err()
        );
        store.publish_exited_agent(&prepared).await.unwrap();
        assert_eq!(
            store
                .pending_after(None, 64)
                .await
                .unwrap()
                .iter()
                .map(|pending| pending.ordinal)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
    }

    #[tokio::test]
    async fn ack_batch_cut_after_metadata_recovers_without_sequence_reuse() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("cut", incarnation),
                exact_exit("cut", incarnation),
            )
            .await
            .unwrap();
        store.publish_exited_agent(&prepared).await.unwrap();
        let fact = store.persist_with_ordinal(exited("fact")).await.unwrap();
        let epoch = fact.stamped.state_order.unwrap().stream_epoch;
        let high_water = fact.stamped.state_order.unwrap().state_sequence;
        let window = store.pending_after(None, 64).await.unwrap();
        store
            .acknowledge_batch(
                window
                    .iter()
                    .map(|pending| (pending.signal_id, pending.ordinal))
                    .collect(),
                |_| {},
            )
            .await
            .unwrap();
        drop(store);

        // "No entries, exited records present": recovery reads metadata and
        // the retained record.
        let store = reopen_store(work.path(), codex.path());
        let next = store.persist_with_ordinal(exited("next")).await.unwrap();
        assert_eq!(next.ordinal, 2);
        let order = next.stamped.state_order.unwrap();
        assert_eq!(
            (order.stream_epoch, order.state_sequence),
            (epoch, high_water + 1)
        );
        drop(store);

        // Cut between the metadata write and the unlinks: the ACKed entries
        // come back. The exit's envelope is dropped by repair, the fact is
        // redelivered, and no sequence is reused.
        let work_cut = tempfile::tempdir().unwrap();
        let store = reopen_store(work_cut.path(), codex.path());
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_exited_record("cut", incarnation),
                exact_exit("cut", incarnation),
            )
            .await
            .unwrap();
        store.publish_exited_agent(&prepared).await.unwrap();
        let fact = store.persist_with_ordinal(exited("fact")).await.unwrap();
        let window = store.pending_after(None, 64).await.unwrap();
        let saved_cut = window
            .iter()
            .map(|pending| (pending.ordinal, pending.json.clone()))
            .collect::<Vec<_>>();
        store
            .acknowledge_batch(
                window
                    .iter()
                    .map(|pending| (pending.signal_id, pending.ordinal))
                    .collect(),
                |_| {},
            )
            .await
            .unwrap();
        drop(store);
        for (ordinal, json) in &saved_cut {
            std::fs::write(
                outbox_path(work_cut.path()).join(entry_name(*ordinal)),
                json,
            )
            .unwrap();
        }
        let store = reopen_store(work_cut.path(), codex.path());
        let redelivered = store.pending_after(None, 64).await.unwrap();
        assert_eq!(
            redelivered
                .iter()
                .map(|pending| pending.signal_id)
                .collect::<Vec<_>>(),
            vec![fact.stamped.signal_id]
        );
        let next = store.persist_with_ordinal(exited("next")).await.unwrap();
        assert_eq!(next.ordinal, 2);
        assert_eq!(
            next.stamped.state_order.unwrap().state_sequence,
            fact.stamped.state_order.unwrap().state_sequence + 1
        );
    }

    fn codex_dir(codex: &Path) -> PathBuf {
        codex.join(".unc").join(CODEX_METADATA_DIR)
    }

    fn codex_quarantined(codex: &Path) -> usize {
        std::fs::read_dir(codex_dir(codex).join(QUARANTINE_DIR))
            .unwrap()
            .count()
    }

    /// One ACKed candidate and one PublishedPendingAck marker for it.
    async fn candidate_with_marker(
        store: &DurableSignalStore,
        agent: &str,
    ) -> CodexSessionCandidate {
        let candidate = store
            .publish_codex_candidate(
                codex_started(agent, 3, "session"),
                "sessions/rollout.jsonl".into(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap();
        assert!(store
            .promote_codex_candidate(candidate.clone())
            .await
            .unwrap());
        candidate
    }

    #[tokio::test]
    async fn malformed_codex_candidate_is_quarantined_at_open() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let candidate = store
            .publish_codex_candidate(
                codex_started("broken-candidate", 3, "session"),
                "sessions/rollout.jsonl".into(),
            )
            .await
            .unwrap();
        drop(store);
        let name = codex_candidate_name(&candidate.agent_id, 3, &candidate.session_id);
        std::fs::write(codex_dir(codex.path()).join(&name), b"{broken").unwrap();

        let store = reopen_store(work.path(), codex.path());
        assert!(!codex_dir(codex.path()).join(&name).exists());
        assert_eq!(codex_quarantined(codex.path()), 1);
        assert!(store
            .codex_candidate(candidate.agent_id.clone(), 3, candidate.session_id.clone())
            .await
            .unwrap()
            .is_none());
        // Its committed SessionStarted entry still delivers and ACKs.
        let started = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn malformed_codex_marker_is_quarantined_and_candidate_kept() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let candidate = candidate_with_marker(&store, "broken-marker").await;
        drop(store);
        let marker = codex_marker_name(&candidate.agent_id, 3, &candidate.session_id);
        std::fs::write(codex_dir(codex.path()).join(&marker), b"[]").unwrap();

        let store = reopen_store(work.path(), codex.path());
        assert!(!codex_dir(codex.path()).join(&marker).exists());
        assert_eq!(codex_quarantined(codex.path()), 1);
        let kept = store
            .codex_candidate(candidate.agent_id.clone(), 3, candidate.session_id.clone())
            .await
            .unwrap()
            .unwrap();
        assert!(!kept.materialized);
        let resumable = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&resumable, resumable.signal_id)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn marker_without_candidate_never_fails_open_or_ack() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let candidate = candidate_with_marker(&store, "orphan-marker").await;
        drop(store);
        let dir = codex_dir(codex.path());
        let marker = codex_marker_name(&candidate.agent_id, 3, &candidate.session_id);
        std::fs::remove_file(dir.join(codex_candidate_name(
            &candidate.agent_id,
            3,
            &candidate.session_id,
        )))
        .unwrap();

        // Unacked: the marker keeps its committed entry; its ACK unlinks it.
        let store = reopen_store(work.path(), codex.path());
        assert!(dir.join(&marker).exists());
        let resumable = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&resumable, resumable.signal_id)
            .await
            .unwrap());
        assert!(!dir.join(&marker).exists());
        drop(store);

        // ACK-observed: open unlinks it.
        let store = reopen_store(work.path(), codex.path());
        let second = candidate_with_marker(&store, "acked-orphan").await;
        let resumable = store.pending().await.unwrap().unwrap();
        drop(store);
        let marker = codex_marker_name(&second.agent_id, 3, &second.session_id);
        let mut record: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join(&marker)).unwrap()).unwrap();
        record["phase"] = "ack-observed".into();
        std::fs::write(dir.join(&marker), serde_json::to_vec(&record).unwrap()).unwrap();
        std::fs::remove_file(dir.join(codex_candidate_name(
            &second.agent_id,
            3,
            &second.session_id,
        )))
        .unwrap();
        std::fs::remove_file(outbox_path(work.path()).join(entry_name(resumable.ordinal))).unwrap();
        let store = reopen_store(work.path(), codex.path());
        assert!(!dir.join(&marker).exists());
        assert!(store.pending().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn malformed_codex_partials_and_names_are_quarantined_at_open() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let candidate = store
            .publish_codex_candidate(
                codex_started("partials", 3, "session"),
                "sessions/rollout.jsonl".into(),
            )
            .await
            .unwrap();
        drop(store);
        let dir = codex_dir(codex.path());
        std::fs::write(dir.join(".partial-garbage"), b"{garbage").unwrap();
        // A decodable partial that disagrees with the finished record.
        let mut conflicting = candidate.clone();
        conflicting.materialized = true;
        std::fs::write(
            dir.join(".partial-conflict"),
            serde_json::to_vec(&conflicting).unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir.join(OsString::from_vec(b"candidate.\xff.json".to_vec())),
            b"{}",
        )
        .unwrap();

        let store = reopen_store(work.path(), codex.path());
        assert_eq!(codex_quarantined(codex.path()), 3);
        assert!(store
            .codex_candidate(candidate.agent_id.clone(), 3, candidate.session_id.clone())
            .await
            .unwrap()
            .is_some());
    }

    /// Publish and ACK one exit of `agent` at `generation` whose kept worktree
    /// has `target_inode`. Returns the record after the ACK and what the ACK
    /// reported.
    async fn ack_execution(
        store: &DurableSignalStore,
        agent: &str,
        generation: u64,
        target_inode: u64,
    ) -> (ExitedAgentRecord, AckedSignal) {
        let published = publish_execution(store, agent, generation, target_inode).await;
        ack_published(store, &published).await
    }

    async fn ack_published(
        store: &DurableSignalStore,
        published: &ExitedAgentRecord,
    ) -> (ExitedAgentRecord, AckedSignal) {
        let mut acked = store
            .acknowledge_batch(
                vec![(published.signal_id.unwrap(), published.ordinal.unwrap())],
                |_| {},
            )
            .await
            .unwrap();
        assert_eq!(acked.len(), 1);
        let record = store
            .exited_agent(exited_agent_key(published))
            .await
            .unwrap()
            .unwrap();
        (record, acked.remove(0))
    }

    /// Prepare and publish one exit of `agent` at `generation` whose kept
    /// worktree has `target_inode`, leaving it PublishedPendingAck.
    async fn publish_execution(
        store: &DurableSignalStore,
        agent: &str,
        generation: u64,
        target_inode: u64,
    ) -> ExitedAgentRecord {
        let incarnation = Uuid::new_v4();
        let mut owned = owned_exited_record(agent, incarnation);
        owned.execution_generation = Some(generation);
        let worktree = owned.worktree.as_mut().unwrap();
        worktree.target_inode = target_inode;
        if target_inode == 0 {
            worktree.target_device = 0;
        }
        let Signal::AgentExited {
            agent_id,
            spawn_incarnation_id,
            exit_code,
            signal,
            exit_reason,
            ..
        } = exact_exit(agent, incarnation)
        else {
            unreachable!()
        };
        let exit = Signal::AgentExited {
            agent_id,
            execution_generation: Some(generation),
            spawn_incarnation_id,
            exit_code,
            signal,
            exit_reason,
        };
        let prepared = store.prepare_exited_agent(owned, exit).await.unwrap();
        store.publish_exited_agent(&prepared).await.unwrap()
    }

    /// `ack_execution` followed by service cleanup, leaving a compacted
    /// retained record.
    async fn retain_execution(
        store: &DurableSignalStore,
        agent: &str,
        generation: u64,
        target_inode: u64,
    ) -> (ExitedAgentRecord, AckedSignal) {
        let (record, acked) = ack_execution(store, agent, generation, target_inode).await;
        let mut cleaned = record;
        cleaned.service_disposition = ExitedAgentDisposition::Cleaned;
        (store.update_exited_agent(cleaned).await.unwrap(), acked)
    }

    fn execution(record: &ExitedAgentRecord) -> SupersededExecution {
        (record.execution_generation, record.spawn_incarnation_id)
    }

    #[tokio::test]
    async fn retained_record_is_compacted_and_accepted_everywhere() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let (acked, _) = ack_execution(&store, "compact", 7, 4).await;
        assert!(acked.envelope_json.is_some());
        let (retained, _) = retain_execution(&store, "compact-cleaned", 7, 4).await;
        assert_eq!(retained.phase, ExitedAgentPhase::ServicesCleaned);
        assert!(retained.envelope_json.is_none());
        assert!(retained.signal_id.is_some() && retained.ordinal.is_some());
        assert!(retained.stream_epoch.is_some() && retained.state_sequence.is_some());
        assert!(retained.live_session_facts.codex_rollout.is_some());
        assert!(valid_exited_agent_record(&retained));

        // A compacted record without its identity is still rejected.
        let mut broken = retained.clone();
        broken.state_sequence = None;
        assert!(!valid_exited_agent_record(&broken));
        // So is an unacknowledged one without its envelope.
        let mut unacked = acked.clone();
        unacked.phase = ExitedAgentPhase::PublishedPendingAck;
        unacked.envelope_json = None;
        assert!(!valid_exited_agent_record(&unacked));

        // An update carrying the old envelope still matches the record.
        let mut stale = retained.clone();
        stale.envelope_json = acked.envelope_json.clone();
        assert_eq!(store.update_exited_agent(stale).await.unwrap(), retained);
        // The prepare idempotent path returns the compacted record.
        let incarnation = retained.spawn_incarnation_id.unwrap();
        let mut owned = owned_exited_record("compact-cleaned", incarnation);
        owned.keep_worktree = false;
        let downgraded = store
            .prepare_exited_agent(owned, exact_exit("compact-cleaned", incarnation))
            .await
            .unwrap();
        assert!(!downgraded.keep_worktree);
        assert!(downgraded.envelope_json.is_none());
        drop(store);

        let store = reopen_store(work.path(), codex.path());
        let reopened = store
            .exited_agent(exited_agent_key(&retained))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reopened, downgraded);
        assert!(store.pending().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn acknowledged_exit_with_an_unsupported_envelope_is_compacted_on_reopen() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        retain_execution(&store, "old-proto", 7, 4).await;
        // Services still pending, so the ACK keeps the envelope; the record
        // also carries the superseded key of generation 7.
        let (acked, _) = ack_execution(&store, "old-proto", 8, 4).await;
        assert_eq!(acked.phase, ExitedAgentPhase::AckObserved);
        assert!(acked.envelope_json.is_some());
        assert_eq!(acked.superseded.len(), 1);
        let next = store.outbox.lock().unwrap().meta.next;
        drop(store);
        let dir = outbox_path(work.path());
        let path = dir.join(exited_agent_name(&acked).unwrap());
        rewrite_embedded_envelope_version(&path, wire::PROTOCOL_VERSION - 2);

        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        let mut reopened = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        drop(guard);

        let mut expected = acked.clone();
        expected.envelope_json = None;
        assert_eq!(
            reopened.exited.records.get(&exited_agent_key(&acked)),
            Some(&expected)
        );
        assert_eq!(reopened.meta.next, next);
        assert!(reopened.pending().unwrap().is_none());
        assert!(quarantine_names(&dir.join(QUARANTINE_DIR)).is_empty());
        let line = recovery_line(&logs);
        assert_eq!(logged_count(&line, "compacted"), 1);
        assert_eq!(logged_count(&line, "quarantined"), 0);
        assert_eq!(logged_count(&line, "discarded"), 0);
        assert_eq!(logged_count(&line, "unsupported_version"), 0);
        let compacted = fs::read(&path).unwrap();
        drop(reopened);

        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        let reopened = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        drop(guard);
        assert_eq!(fs::read(&path).unwrap(), compacted);
        assert_eq!(
            reopened.exited.records.get(&exited_agent_key(&acked)),
            Some(&expected)
        );
        assert!(logs
            .lines("durable signal outbox recovered corrupt records")
            .is_empty());
    }

    #[tokio::test]
    async fn exit_acknowledged_after_services_were_cleaned_is_compacted_at_ack() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let published = publish_execution(&store, "cleaned-first", 7, 4).await;
        let mut cleaned = published.clone();
        cleaned.service_disposition = ExitedAgentDisposition::Cleaned;
        let cleaned = store.update_exited_agent(cleaned).await.unwrap();
        assert_eq!(cleaned.phase, ExitedAgentPhase::PublishedPendingAck);
        assert!(cleaned.envelope_json.is_some());

        let (acked, _) = ack_published(&store, &published).await;
        assert_eq!(acked.phase, ExitedAgentPhase::AckObserved);
        assert!(acked.envelope_json.is_none());
        assert_eq!(acked.signal_id, published.signal_id);
        assert_eq!(acked.ordinal, published.ordinal);
        assert!(valid_exited_agent_record(&acked));
        drop(store);

        let store = reopen_store(work.path(), codex.path());
        assert_eq!(
            store
                .exited_agent(exited_agent_key(&acked))
                .await
                .unwrap()
                .unwrap(),
            acked
        );
    }

    #[tokio::test]
    async fn unacknowledged_exit_and_entry_of_an_unsupported_protocol_are_quarantined() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let published = publish_execution(&store, "old-pending", 7, 4).await;
        drop(store);
        let dir = outbox_path(work.path());
        rewrite_embedded_envelope_version(
            &dir.join(exited_agent_name(&published).unwrap()),
            wire::PROTOCOL_VERSION - 2,
        );
        let entry = dir.join(entry_name(published.ordinal.unwrap()));
        let mut envelope: serde_json::Value =
            serde_json::from_slice(&fs::read(&entry).unwrap()).unwrap();
        persisted_fixture_version(&mut envelope, wire::PROTOCOL_VERSION - 2);
        fs::write(&entry, envelope.to_string()).unwrap();
        let error = decode_persisted_envelope(&envelope.to_string()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Unsupported);
        assert!(is_unsupported_version(&error));

        let (logs, guard) = crate::test_logs::CapturedLogs::start();
        let mut reopened = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        drop(guard);

        assert!(!reopened
            .exited
            .records
            .contains_key(&exited_agent_key(&published)));
        assert!(reopened.pending().unwrap().is_none());
        assert_eq!(quarantine_names(&dir.join(QUARANTINE_DIR)).len(), 2);
        let line = recovery_line(&logs);
        assert_eq!(logged_count(&line, "unsupported_version"), 2);
        assert_eq!(logged_count(&line, "quarantined"), 2);
        assert_eq!(logged_count(&line, "compacted"), 0);
    }

    #[tokio::test]
    async fn ack_supersedes_older_retained_records_of_the_same_tree() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let (first, acked) = retain_execution(&store, "succ", 7, 4).await;
        assert!(acked.superseded.is_empty());
        // A newer generation at the same path with a new inode is a
        // recreated tree and supersedes nothing.
        let (recreated, acked) = retain_execution(&store, "succ", 8, 40).await;
        assert!(acked.superseded.is_empty());
        assert!(recreated.superseded.is_empty());
        // The successor's own services may still be pending.
        let (pending_services, acked) = ack_execution(&store, "succ", 9, 40).await;
        assert_eq!(acked.superseded, vec![exited_agent_key(&recreated)]);
        assert_eq!(pending_services.superseded, vec![execution(&recreated)]);
        assert_eq!(pending_services.version, EXITED_AGENT_SUPERSEDING_VERSION);
        assert!(pending_services.envelope_json.is_some());
        // Pending services on the older record block superseding.
        let (blocked, acked) = ack_execution(&store, "succ", 10, 40).await;
        assert!(acked.superseded.is_empty());
        assert!(blocked.superseded.is_empty());
        let mut cleaned = pending_services.clone();
        cleaned.service_disposition = ExitedAgentDisposition::Cleaned;
        let cleaned = store.update_exited_agent(cleaned).await.unwrap();
        let mut cleaned_blocked = blocked.clone();
        cleaned_blocked.service_disposition = ExitedAgentDisposition::Cleaned;
        store.update_exited_agent(cleaned_blocked).await.unwrap();
        let (successor, acked) = ack_execution(&store, "succ", 11, 40).await;
        assert_eq!(
            acked.superseded,
            vec![exited_agent_key(&cleaned), exited_agent_key(&blocked)]
        );
        // The deleted records' sets are inherited, oldest first.
        assert_eq!(
            successor.superseded,
            vec![
                execution(&recreated),
                execution(&cleaned),
                execution(&blocked)
            ]
        );
        for gone in [&recreated, &cleaned, &blocked] {
            assert!(store
                .exited_agent(exited_agent_key(gone))
                .await
                .unwrap()
                .is_none());
            assert_eq!(
                store
                    .superseding_exited_agent(exited_agent_key(gone))
                    .await
                    .unwrap(),
                Some(successor.clone())
            );
        }
        assert!(store
            .exited_agent(exited_agent_key(&first))
            .await
            .unwrap()
            .is_some());
        assert!(store
            .superseding_exited_agent(exited_agent_key(&first))
            .await
            .unwrap()
            .is_none());

        // Records without a target identity never supersede.
        retain_execution(&store, "legacy", 7, 0).await;
        let (_, acked) = retain_execution(&store, "legacy", 8, 0).await;
        assert!(acked.superseded.is_empty());
        assert_eq!(store.pending_exited_agents().await.unwrap().len(), 4);
    }

    #[tokio::test]
    async fn superseding_orders_by_generation_then_ordinal() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        // A later ordinal of an older generation is still older.
        let (newer_generation, _) = retain_execution(&store, "order", 9, 4).await;
        let (older_generation, acked) = retain_execution(&store, "order", 8, 4).await;
        assert!(acked.superseded.is_empty());
        assert!(older_generation.ordinal > newer_generation.ordinal);
        let (_, acked) = ack_execution(&store, "order", 10, 4).await;
        assert_eq!(
            acked.superseded,
            vec![
                exited_agent_key(&older_generation),
                exited_agent_key(&newer_generation)
            ]
        );
    }

    #[tokio::test]
    async fn superseded_sets_are_inherited_and_capped() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let mut retained = Vec::new();
        for generation in 1..=(MAX_SUPERSEDED_KEYS as u64 + 2) {
            retained.push(retain_execution(&store, "cap", generation, 4).await.0);
        }
        let newest = retained.last().unwrap();
        assert_eq!(newest.superseded.len(), MAX_SUPERSEDED_KEYS);
        let expected = retained[1..retained.len() - 1]
            .iter()
            .map(execution)
            .collect::<Vec<_>>();
        assert_eq!(newest.superseded, expected);
        // The oldest key was evicted by the cap.
        assert!(store
            .superseding_exited_agent(exited_agent_key(&retained[0]))
            .await
            .unwrap()
            .is_none());
        assert!(store
            .exited_agent(exited_agent_key(&retained[0]))
            .await
            .unwrap()
            .is_none());
        assert_eq!(store.pending_exited_agents().await.unwrap().len(), 1);
        drop(store);
        let store = reopen_store(work.path(), codex.path());
        assert_eq!(
            store
                .exited_agent(exited_agent_key(newest))
                .await
                .unwrap()
                .as_ref(),
            Some(newest)
        );
    }

    #[tokio::test]
    async fn open_finishes_superseding_after_a_crash() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        let (older, _) = retain_execution(&store, "crash", 7, 4).await;
        let older_name = exited_agent_name(&older).unwrap();
        let older_bytes = std::fs::read(outbox_path(work.path()).join(&older_name)).unwrap();
        let (successor, acked) = ack_execution(&store, "crash", 8, 4).await;
        assert_eq!(acked.superseded, vec![exited_agent_key(&older)]);
        drop(store);
        // The crash hit after the successor's fsync and before the unlink.
        std::fs::write(outbox_path(work.path()).join(&older_name), older_bytes).unwrap();

        let store = reopen_store(work.path(), codex.path());
        assert!(!outbox_path(work.path()).join(&older_name).exists());
        assert!(store
            .exited_agent(exited_agent_key(&older))
            .await
            .unwrap()
            .is_none());
        assert_eq!(
            store
                .exited_agent(exited_agent_key(&successor))
                .await
                .unwrap()
                .unwrap()
                .superseded,
            vec![execution(&older)]
        );

        // A successor whose set was never written supersedes at open too.
        drop(store);
        let mut unwritten = successor.clone();
        unwritten.superseded.clear();
        unwritten.version = 2;
        std::fs::write(
            outbox_path(work.path()).join(exited_agent_name(&unwritten).unwrap()),
            serde_json::to_vec(&unwritten).unwrap(),
        )
        .unwrap();
        std::fs::write(
            outbox_path(work.path()).join(&older_name),
            serde_json::to_vec(&older).unwrap(),
        )
        .unwrap();
        let store = reopen_store(work.path(), codex.path());
        assert!(!outbox_path(work.path()).join(&older_name).exists());
        assert_eq!(
            store
                .superseding_exited_agent(exited_agent_key(&older))
                .await
                .unwrap()
                .map(|record| exited_agent_key(&record)),
            Some(exited_agent_key(&successor))
        );
    }

    #[tokio::test]
    async fn version_two_record_with_superseded_keys_is_rejected() {
        let mut record = owned_exited_record("versioned", Uuid::new_v4());
        assert!(valid_exited_agent_record(&record));
        record.superseded.push((Some(1), Some(Uuid::new_v4())));
        assert!(!valid_exited_agent_record(&record));
        record.version = EXITED_AGENT_SUPERSEDING_VERSION;
        assert!(valid_exited_agent_record(&record));
        record.superseded = vec![(Some(1), None); MAX_SUPERSEDED_KEYS + 1];
        assert!(!valid_exited_agent_record(&record));
    }

    /// One materialized, ACKed candidate of `agent` at `generation`.
    async fn materialized_candidate(
        store: &DurableSignalStore,
        agent: &str,
        generation: u64,
    ) -> CodexSessionCandidate {
        let candidate = store
            .publish_codex_candidate(
                codex_started(agent, generation, &format!("session-{generation}")),
                format!("sessions/rollout-{generation}.jsonl"),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap());
        assert!(store
            .promote_codex_candidate(candidate.clone())
            .await
            .unwrap());
        let marker = store.pending().await.unwrap().unwrap();
        assert!(store.acknowledge(&marker, marker.signal_id).await.unwrap());
        let candidate = store
            .codex_candidate(agent.into(), generation, candidate.session_id.clone())
            .await
            .unwrap()
            .unwrap();
        assert!(candidate.materialized);
        candidate
    }

    #[tokio::test]
    async fn codex_candidates_of_older_generations_are_pruned() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        materialized_candidate(&store, "pruned", 1).await;
        materialized_candidate(&store, "pruned", 2).await;
        // Unmaterialized candidates of old generations stay.
        store
            .publish_codex_candidate(
                codex_started("pruned", 1, "unmaterialized"),
                "sessions/unmaterialized.jsonl".into(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        assert!(store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap());
        materialized_candidate(&store, "other", 1).await;

        // Nothing is older than the newest generation it knows.
        assert_eq!(
            store
                .prune_codex_candidates("pruned".into(), 1)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            store
                .prune_codex_candidates("pruned".into(), 2)
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            store
                .codex_candidates("pruned".into(), 1)
                .await
                .unwrap()
                .iter()
                .map(|candidate| candidate.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["unmaterialized"]
        );
        assert_eq!(
            store
                .codex_candidates("pruned".into(), 2)
                .await
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store
                .codex_candidates("other".into(), 1)
                .await
                .unwrap()
                .len(),
            1
        );
        // An exited record of a newer generation counts as newer.
        retain_execution(&store, "pruned", 3, 4).await;
        assert_eq!(
            store
                .prune_codex_candidates("pruned".into(), 0)
                .await
                .unwrap(),
            1
        );
        assert!(store
            .codex_candidates("pruned".into(), 2)
            .await
            .unwrap()
            .is_empty());
        drop(store);
        let store = reopen_store(work.path(), codex.path());
        assert!(store
            .codex_candidates("pruned".into(), 2)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .codex_candidates("pruned".into(), 1)
                .await
                .unwrap()
                .len(),
            1
        );
    }
    #[tokio::test]
    async fn reopen_lifts_a_previous_classified_push_failure_to_the_current_version() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let stamped = store
            .persist(Signal::GitPushFinished {
                push_id: "previous-push".into(),
                branch: "main".into(),
                head_sha: None,
                attempted_head_sha: None,
                error: Some("unauthorized".into()),
                error_class: Some(crate::types::ErrorClass::AuthRejected),
                merge_conflict: false,
            })
            .await
            .unwrap();
        let entry = outbox_path(root.path()).join(entry_name(0));
        let mut queued: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&entry).unwrap()).unwrap();
        persisted_fixture_version(&mut queued, wire::PROTOCOL_VERSION - 1);
        assert_eq!(queued["v"], wire::PROTOCOL_VERSION - 1);
        std::fs::write(&entry, serde_json::to_vec(&queued).unwrap()).unwrap();
        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let pending = reopened.pending().await.unwrap().unwrap();
        assert_eq!(pending.signal_id, stamped.signal_id);
        let envelope: SignalEnvelope = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(envelope.v, wire::PROTOCOL_VERSION);
        match envelope.signal {
            wire::WireSignal::GitPushFinished {
                push_id,
                error_class,
                ..
            } => {
                assert_eq!(push_id, "previous-push");
                assert_eq!(error_class, Some(crate::types::ErrorClass::AuthRejected));
            }
            other => panic!("unexpected signal {other:?}"),
        }
    }

    #[tokio::test]
    async fn reopen_retains_spawn_failed_repository_attribution() {
        let root = tempfile::tempdir().unwrap();
        let store = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let incarnation = Uuid::new_v4();
        let mut record = owned_exited_record("repo-auth-failure", incarnation);
        record.terminal_kind = ExitedAgentTerminalKind::SpawnFailed;
        let prepared = store
            .prepare_exited_agent(
                record,
                Signal::SpawnFailed {
                    failed_repo_url: Some("https://github.com/o/r".into()),
                    agent_id: AgentId::new("repo-auth-failure"),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(incarnation),
                    error: "expired".into(),
                    error_class: Some(crate::types::ErrorClass::AuthRejected),
                },
            )
            .await
            .unwrap();
        drop(store);
        let reopened = DurableSignalStore::open(root.path(), RUNTIME_ID)
            .await
            .unwrap();
        let pending = reopened.pending().await.unwrap().unwrap();
        assert_eq!(Some(pending.signal_id), prepared.signal_id);
        let envelope: SignalEnvelope = serde_json::from_str(&pending.json).unwrap();
        assert!(
            matches!(envelope.signal,wire::WireSignal::SpawnFailed {failed_repo_url:Some(ref url),error_class:Some(crate::types::ErrorClass::AuthRejected),..} if url == "https://github.com/o/r")
        );
    }

    fn tasks_of(store: &DurableSignalStore) -> HashMap<String, String> {
        read_agent_tasks(&store.agent_tasks()).clone()
    }

    #[tokio::test]
    async fn agent_task_mapping_survives_reopen_and_is_pruned_once_nothing_is_retained() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        store.register_agent_task("a", "task-1").await.unwrap();
        store.register_agent_task("idle", "task-2").await.unwrap();
        // A repeat is answered from memory and changes nothing.
        store.register_agent_task("a", "task-1").await.unwrap();
        assert!(store.register_agent_task("a", "").await.is_err());
        let pending = store.persist(exited("a")).await.unwrap();
        drop(store);

        // "a" still has an entry; "idle" has nothing retained.
        let reopened = reopen_store(work.path(), codex.path());
        assert_eq!(
            tasks_of(&reopened),
            HashMap::from([("a".to_string(), "task-1".to_string())])
        );
        assert!(!outbox_path(work.path())
            .join(agent_task_name("idle").unwrap())
            .exists());

        let entry = reopened.pending().await.unwrap().unwrap();
        assert_eq!(entry.signal_id, pending.signal_id);
        reopened.acknowledge(&entry, entry.signal_id).await.unwrap();
        drop(reopened);
        // Nothing of "a" is retained any more.
        let after_ack = reopen_store(work.path(), codex.path());
        assert!(tasks_of(&after_ack).is_empty());
    }

    #[tokio::test]
    async fn agent_task_mapping_survives_codex_publication_repair_at_open() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let mut outbox = DurableSignalOutbox::open_with_codex_home(
            work.path(),
            RUNTIME_ID,
            codex.path().to_path_buf(),
        )
        .unwrap();
        outbox
            .register_agent_task("crash-cut".into(), "task-9".into())
            .unwrap();
        outbox.fail_after_codex_candidate_fsync = true;
        let store = store_for(outbox);
        assert!(store
            .publish_codex_candidate(
                codex_started("crash-cut", 3, "s"),
                "sessions/s.jsonl".into()
            )
            .await
            .is_err());
        assert!(store.pending().await.unwrap().is_none());
        drop(store);

        // Open sees the mapping before any entry of the agent exists; the
        // candidate repair installs the entry, and the prune runs after it.
        let reopened = reopen_store(work.path(), codex.path());
        assert!(reopened.pending().await.unwrap().is_some());
        assert_eq!(
            tasks_of(&reopened).get("crash-cut").map(String::as_str),
            Some("task-9")
        );
    }

    #[test]
    fn malformed_agent_task_records_are_quarantined_at_open() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        drop(
            DurableSignalOutbox::open_with_codex_home(work.path(), RUNTIME_ID, codex.path().into())
                .unwrap(),
        );
        let dir = outbox_path(work.path());
        std::fs::write(
            dir.join(agent_task_name("x").unwrap()),
            br#"{"version":1,"agentId":"other","taskId":"t"}"#,
        )
        .unwrap();
        let outbox =
            DurableSignalOutbox::open_with_codex_home(work.path(), RUNTIME_ID, codex.path().into())
                .unwrap();
        assert!(read_agent_tasks(&outbox.agent_tasks).is_empty());
        assert!(!dir.join(agent_task_name("x").unwrap()).exists());
    }

    fn agent_message(agent: &str) -> Signal {
        Signal::AgentMessage {
            agent_id: AgentId::new(agent),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::nil()),
            turn_epoch: Some(1),
            response_id: 1,
            text: "m".into(),
            usage: None,
        }
    }

    fn agents_of(window: &[PendingSignal]) -> Vec<&str> {
        window
            .iter()
            .map(|pending| pending.agent_id.as_deref().unwrap_or("-"))
            .collect()
    }

    fn in_window_of(window: &[PendingSignal]) -> Vec<(u64, Option<String>)> {
        window
            .iter()
            .map(|pending| (pending.ordinal, pending.agent_id.clone()))
            .collect()
    }

    #[tokio::test]
    async fn fair_window_caps_each_key_and_round_robins_in_per_key_ordinal_order() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        store.register_agent_task("a", "t1").await.unwrap();
        store.register_agent_task("a2", "t1").await.unwrap();
        store.register_agent_task("b", "t2").await.unwrap();
        // Ordinals 0..40: t1's backlog, alternating between its two agents.
        for index in 0..40 {
            let agent = if index % 2 == 0 { "a" } else { "a2" };
            store.persist(agent_message(agent)).await.unwrap();
        }
        // 40..43 t2, 43..45 agent-less, 45..65 an agent with no task (a
        // pre-upgrade backlog), 65..85 another one.
        for _ in 0..3 {
            store.persist(agent_message("b")).await.unwrap();
        }
        for _ in 0..2 {
            store.persist(auth_signal()).await.unwrap();
        }
        for _ in 0..20 {
            store.persist(agent_message("old")).await.unwrap();
        }
        for _ in 0..20 {
            store.persist(agent_message("old2")).await.unwrap();
        }

        let first = store.pending_window(Vec::new(), 64, 16).await.unwrap();
        // Every key gets its first pick before any key gets a second.
        assert_eq!(
            agents_of(&first.entries[..5]),
            ["a", "b", "-", "old", "old2"]
        );
        let count = |agents: &[&str]| {
            first
                .entries
                .iter()
                .filter(|pending| agents.contains(&pending.agent_id.as_deref().unwrap_or("-")))
                .count()
        };
        assert_eq!(count(&["a", "a2"]), 16);
        assert_eq!(count(&["b"]), 3);
        assert_eq!(count(&["-"]), 2);
        assert_eq!(count(&["old"]), 16);
        assert_eq!(count(&["old2"]), 16);
        assert_eq!(first.entries.len(), 53);
        // Within a key, across its agents, in ordinal order.
        let t1: Vec<u64> = first
            .entries
            .iter()
            .filter(|pending| matches!(pending.agent_id.as_deref(), Some("a" | "a2")))
            .map(|pending| pending.ordinal)
            .collect();
        assert_eq!(t1, (0..16).collect::<Vec<_>>());
        assert_eq!(first.agent_frontiers.get("a"), Some(&16));
        assert_eq!(first.agent_frontiers.get("a2"), Some(&17));
        assert_eq!(first.agent_frontiers.get("old"), Some(&61));
        assert!(!first.agent_frontiers.contains_key("b"));
        assert_eq!(first.default_frontier, 85);

        // The window is full per key: nothing more until entries leave it.
        let in_window = in_window_of(&first.entries);
        let again = store
            .pending_window(in_window.clone(), 11, 16)
            .await
            .unwrap();
        assert!(again.entries.is_empty());
        assert_eq!(again.agent_frontiers.get("a"), Some(&16));

        // Four of t1's in-flight entries are acknowledged and leave: t1 gets
        // four more, from where it stopped, and nothing in the window is
        // fetched again.
        let acks = first.entries[..]
            .iter()
            .filter(|pending| pending.ordinal < 4)
            .map(|pending| (pending.signal_id, pending.ordinal))
            .collect();
        assert_eq!(
            store.acknowledge_batch(acks, |_| {}).await.unwrap().len(),
            4
        );
        let remaining: Vec<_> = in_window
            .into_iter()
            .filter(|(ordinal, _)| !(0..4).contains(ordinal))
            .collect();
        let refill = store.pending_window(remaining, 11, 16).await.unwrap();
        assert_eq!(
            refill
                .entries
                .iter()
                .map(|pending| pending.ordinal)
                .collect::<Vec<_>>(),
            vec![16, 17, 18, 19]
        );
    }

    #[tokio::test]
    async fn registration_charges_an_agents_in_window_entries_to_its_task() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        // A full share of x's backlog is in the window under its fallback key.
        for _ in 0..16 {
            store.persist(agent_message("x")).await.unwrap();
        }
        let first = store.pending_window(Vec::new(), 64, 16).await.unwrap();
        assert_eq!(first.entries.len(), 16);
        let in_window = in_window_of(&first.entries);

        // Registration moves those 16 slots to t1: neither x's next entry nor
        // its task peer's is fetched, while another key still is.
        store.register_agent_task("x", "t1").await.unwrap();
        store.register_agent_task("z", "t1").await.unwrap();
        store.persist(agent_message("z")).await.unwrap();
        store.persist(agent_message("x")).await.unwrap();
        store.persist(auth_signal()).await.unwrap();
        let blocked = store
            .pending_window(in_window.clone(), 48, 16)
            .await
            .unwrap();
        assert_eq!(
            blocked
                .entries
                .iter()
                .map(|pending| pending.ordinal)
                .collect::<Vec<_>>(),
            vec![18]
        );

        // One t1 slot is released: exactly one t1 entry follows, in order.
        let acks = vec![(first.entries[0].signal_id, first.entries[0].ordinal)];
        store.acknowledge_batch(acks, |_| {}).await.unwrap();
        let mut remaining: Vec<_> = in_window.into_iter().skip(1).collect();
        remaining.push((18, None));
        let refill = store.pending_window(remaining, 48, 16).await.unwrap();
        assert_eq!(
            refill
                .entries
                .iter()
                .map(|pending| pending.ordinal)
                .collect::<Vec<_>>(),
            vec![16]
        );
    }

    #[tokio::test]
    async fn fair_window_stops_every_key_before_an_exit_reservation() {
        let work = tempfile::tempdir().unwrap();
        let codex = tempfile::tempdir().unwrap();
        let store = reopen_store(work.path(), codex.path());
        store.register_agent_task("a", "t1").await.unwrap();
        store.register_agent_task("b", "t2").await.unwrap();
        store.persist(agent_message("a")).await.unwrap();
        let incarnation = Uuid::new_v4();
        let _prepared = store
            .prepare_exited_agent(
                owned_exited_record("reserved", incarnation),
                exact_exit("reserved", incarnation),
            )
            .await
            .unwrap();
        store.persist(agent_message("b")).await.unwrap();
        store.persist(agent_message("a")).await.unwrap();
        let window = store.pending_window(Vec::new(), 64, 16).await.unwrap();
        assert_eq!(agents_of(&window.entries), ["a"]);
        assert_eq!(window.agent_frontiers.get("reserved"), Some(&1));
        assert_eq!(window.agent_frontiers.get("b"), Some(&2));
        assert_eq!(window.default_frontier, 1);
    }
}
