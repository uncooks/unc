use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tracing::Instrument;

use tokio::sync::{broadcast, mpsc, watch};
use uuid::Uuid;

use crate::priority::ResourceSample;
use crate::types::{AgentId, AgentRecord, Signal, SignalEmission};
use crate::ws_client::{DurableSignalStore, TelemetryBuffer};

pub(crate) fn signal_identity(status: &watch::Sender<AgentRecord>) -> (Option<Uuid>, u64) {
    let record = status.borrow();
    (record.spawn_incarnation_id, record.signal_turn_epoch())
}

enum Publication {
    Batch(Vec<SignalEmission>),
    Signal(
        SignalEmission,
        Option<tokio::sync::oneshot::Sender<Result<usize, String>>>,
    ),
    CodexCandidate(
        SignalEmission,
        String,
        tokio::sync::oneshot::Sender<Result<crate::ws_client::CodexSessionCandidate, String>>,
    ),
    CodexPromotion(
        crate::ws_client::CodexSessionCandidate,
        u64,
        tokio::sync::oneshot::Sender<Result<bool, String>>,
    ),
    CodexReadiness(
        crate::types::AgentId,
        u64,
        crate::safe_remove::PinnedRoot,
        tokio::sync::oneshot::Sender<Result<(), String>>,
    ),
    Barrier(tokio::sync::oneshot::Sender<Option<u64>>),
}

#[derive(Clone)]
struct Publisher {
    queue: mpsc::WeakSender<Publication>,
    done: watch::Receiver<bool>,
}

#[derive(Clone)]
struct AgentResourceRoot {
    agent_id: AgentId,
    generation: Option<u64>,
    incarnation: Option<Uuid>,
    pid: u32,
    start_time: u64,
    lookup: fn(u32, u64) -> Option<ResourceSample>,
}

impl AgentResourceRoot {
    fn attach(&self, signal: &mut Signal) -> Option<ResourceSample> {
        let Signal::AgentStateChanged {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            rss_bytes,
            cpu_percent,
            resource_refresh: None,
            ..
        } = signal
        else {
            return None;
        };
        if *agent_id != self.agent_id
            || *execution_generation != self.generation
            || *spawn_incarnation_id != self.incarnation
        {
            return None;
        }
        let sample = (self.lookup)(self.pid, self.start_time)?;
        *rss_bytes = Some(sample.rss_bytes);
        *cpu_percent = sample.cpu_percent;
        Some(sample)
    }
}

#[derive(Clone, Copy, PartialEq)]
struct PersistedResourceSample {
    sample: ResourceSample,
    connection_epoch: u64,
}

struct PublisherResources {
    root: AgentResourceRoot,
    last_persisted: Option<PersistedResourceSample>,
}

impl PublisherResources {
    fn note_persisted(&mut self, reference: PersistedResourceSample) {
        if self.last_persisted != Some(reference) {
            self.last_persisted = Some(reference);
        }
    }
}

pub(super) struct DirectPublication {
    observer_count: usize,
    persisted: bool,
}

/// The engine's single signal creation path.
///
/// Durable signals are serialized and fsynced by the installed store before
/// they are copied to the lossy observer ring. `PtyOutput` bypasses the
/// durable store. `ContextLength`, `TokenUsage`, `AgentResponseDelta` and
/// `RepoFetchDue` and `SpawnProgress` go to
/// the installed telemetry buffer instead of the store, still in per-agent
/// publication order.
#[derive(Clone)]
pub struct SignalSender {
    pub(crate) snapshots: Arc<crate::snapshot::SnapshotRuntime>,
    pub(super) artifact_uploads: Arc<super::artifact_upload::UploadJobs>,
    observers: broadcast::Sender<Signal>,
    durable: Arc<RwLock<Option<Arc<DurableSignalStore>>>>,
    telemetry: Arc<RwLock<Option<Arc<TelemetryBuffer>>>>,
    terminal_capture: Option<mpsc::UnboundedSender<SignalEmission>>,
    ordered: Option<mpsc::Sender<Publication>>,
    publishers: Arc<Mutex<Vec<Publisher>>>,
    resource_root: Option<AgentResourceRoot>,
    connection_epoch: Arc<AtomicU64>,
}

impl SignalSender {
    pub(super) fn with_agent_resource_root(
        mut self,
        agent_id: AgentId,
        generation: Option<u64>,
        incarnation: Option<Uuid>,
        pid: u32,
        start_time: Option<u64>,
    ) -> Self {
        self.resource_root = start_time.map(|start_time| AgentResourceRoot {
            agent_id,
            generation,
            incarnation,
            pid,
            start_time,
            lookup: crate::priority::resource_sample,
        });
        self
    }

    /// A per-agent publisher. Durable emissions wait for capacity only after
    /// 1024 queued signals. Terminal emissions also wait for the accepted queue
    /// to drain. PTY output bypasses disk publication.
    pub(crate) fn ordered_publisher(&self) -> Self {
        let (tx, mut rx) = mpsc::channel::<Publication>(1024);
        let (done, finished) = watch::channel(false);
        {
            let mut publishers = self.publishers.lock().expect("publisher registry poisoned");
            publishers.retain(|publisher| !*publisher.done.borrow());
            publishers.push(Publisher {
                queue: tx.downgrade(),
                done: finished,
            });
        }
        let mut destination = self.clone();
        destination.ordered = None;
        let mut resources = destination
            .resource_root
            .take()
            .map(|root| PublisherResources {
                root,
                last_persisted: None,
            });
        tokio::spawn(
            async move {
                while let Some(publication) = rx.recv().await {
                    match publication {
                        Publication::Batch(signals) => {
                            for signal in signals {
                                if let Err(error) = destination.send_direct(signal).await {
                                    tracing::error!(%error, "shutdown signal publication failed");
                                }
                            }
                        }
                        Publication::Signal(mut emission, done) => {
                            let reference = resources.as_ref().and_then(|state| {
                                let sample = state.root.attach(&mut emission.signal)?;
                                Some(PersistedResourceSample {
                                    sample,
                                    connection_epoch: destination
                                        .connection_epoch
                                        .load(Ordering::Acquire),
                                })
                            });
                            let result = destination.send_direct(emission).await;
                            if result
                                .as_ref()
                                .is_ok_and(|publication| publication.persisted)
                            {
                                if let (Some(state), Some(reference)) = (&mut resources, reference)
                                {
                                    state.note_persisted(reference);
                                }
                            }
                            if let Err(error) = &result {
                                tracing::error!(%error, "ordered signal publication failed");
                            }
                            if let Some(done) = done {
                                let _ =
                                    done.send(result.map(|publication| publication.observer_count));
                            }
                        }
                        Publication::CodexCandidate(signal, relative, reply) => {
                            let _ = reply.send(
                                destination
                                    .send_codex_candidate_direct(signal, relative)
                                    .await,
                            );
                        }
                        Publication::CodexPromotion(candidate, emitted_at, reply) => {
                            let _ = reply.send(
                                destination
                                    .promote_codex_candidate_direct(candidate, emitted_at)
                                    .await,
                            );
                        }
                        Publication::Barrier(reply) => {
                            let _ = reply.send(
                                destination
                                    .durable_store()
                                    .map(|store| store.persisted_next()),
                            );
                        }
                        Publication::CodexReadiness(agent, generation, root, reply) => {
                            let _ = reply.send(
                                destination
                                    .final_codex_readiness_direct(&agent, generation, root)
                                    .await,
                            );
                        }
                    }
                }
                done.send_replace(true);
            }
            .instrument(tracing::Span::current()),
        );
        let mut sender = self.clone();
        sender.ordered = Some(tx);
        sender
    }

    /// Queue one shutdown batch on a fresh ordered publisher. A single queue
    /// entry retains every accepted stop record while the outbox is full.
    pub(crate) async fn send_shutdown_batch(&self, signals: Vec<Signal>) -> Result<(), String> {
        self.enqueue(Publication::Batch(
            signals.into_iter().map(Into::into).collect(),
        ))
        .await
    }

    async fn enqueue(&self, publication: Publication) -> Result<(), String> {
        let queue = self.ordered.as_ref().expect("ordered publisher required");
        match queue.try_send(publication) {
            Ok(()) => Ok(()),
            Err(mpsc::error::TrySendError::Full(item)) => queue
                .send(item)
                .await
                .map_err(|_| "ordered publisher closed".to_owned()),
            Err(mpsc::error::TrySendError::Closed(_)) => Err("ordered publisher closed".into()),
        }
    }

    /// The outbox ordinal every signal this publisher accepted so far sits
    /// below, once all of them are persisted.
    ///
    /// Non-terminal `send` returns as soon as the signal is queued, so this
    /// must run on the SAME ordered publisher that sent the signals: it is
    /// answered in queue order, after their persistence. A direct sender has no
    /// queue and waits for accepted writer jobs before reading the append position.
    /// None means the durable store or publisher barrier is unavailable.
    pub(crate) async fn barrier(&self) -> Option<u64> {
        if self.ordered.is_some() {
            let (reply, result) = tokio::sync::oneshot::channel();
            self.enqueue(Publication::Barrier(reply)).await.ok()?;
            return result.await.ok().flatten();
        }
        let store = self.durable_store()?;
        store.publication_barrier().await.ok()
    }

    /// Flush every per-agent queue, including a closed queue whose worker is
    /// still persisting accepted signals. Call after quiescing producers.
    pub(crate) async fn flush_publishers(&self) -> bool {
        let publishers = {
            let mut registry = self.publishers.lock().expect("publisher registry poisoned");
            registry.retain(|publisher| !*publisher.done.borrow());
            registry.clone()
        };
        for mut publisher in publishers {
            if let Some(queue) = publisher.queue.upgrade() {
                let (reply, result) = tokio::sync::oneshot::channel();
                if queue.send(Publication::Barrier(reply)).await.is_ok() {
                    if result.await.ok().flatten().is_none() {
                        return false;
                    }
                    continue;
                }
            }
            // Dropping the last sender closes admission, but its worker still
            // drains every accepted publication before reporting completion.
            if publisher.done.wait_for(|done| *done).await.is_err() {
                return false;
            }
        }
        self.barrier().await.is_some()
    }

    pub(crate) fn durable_store(&self) -> Option<Arc<DurableSignalStore>> {
        self.durable.read().ok()?.clone()
    }

    pub(crate) async fn send_codex_candidate(
        &self,
        signal: Signal,
        rollout_relative: String,
    ) -> Result<crate::ws_client::CodexSessionCandidate, String> {
        let signal: SignalEmission = signal.into();
        if self.ordered.is_some() {
            let (reply, result) = tokio::sync::oneshot::channel();
            self.enqueue(Publication::CodexCandidate(signal, rollout_relative, reply))
                .await?;
            return result
                .await
                .map_err(|_| "ordered publisher closed".to_owned())?;
        }
        self.send_codex_candidate_direct(signal, rollout_relative)
            .await
    }

    async fn send_codex_candidate_direct(
        &self,
        emission: SignalEmission,
        rollout_relative: String,
    ) -> Result<crate::ws_client::CodexSessionCandidate, String> {
        let signal = &emission.signal;
        signal
            .validate_durable_execution_identity()
            .map_err(str::to_owned)?;
        let durable = self
            .durable_store()
            .ok_or_else(|| "durable signal store is not installed".to_owned())?;
        let candidate = durable
            .publish_codex_candidate_emission(emission, rollout_relative)
            .await
            .map_err(|error| error.to_string())?;
        let started = Signal::SessionStarted {
            agent_id: crate::types::AgentId(candidate.agent_id.clone()),
            execution_generation: Some(candidate.execution_generation),
            spawn_incarnation_id: Some(candidate.origin_spawn_incarnation_id),
            session_id: candidate.session_id.clone(),
            resumable: candidate.materialized,
            replaces_session_id: candidate.replaces_session_id.clone(),
        };
        let _ = self.observers.send(started);
        Ok(candidate)
    }

    pub(crate) async fn promote_codex_candidate(
        &self,
        candidate: crate::ws_client::CodexSessionCandidate,
    ) -> Result<bool, String> {
        let emitted_at = crate::types::emission_time_ms();
        if self.ordered.is_some() {
            let (reply, result) = tokio::sync::oneshot::channel();
            self.enqueue(Publication::CodexPromotion(candidate, emitted_at, reply))
                .await?;
            return result
                .await
                .map_err(|_| "ordered publisher closed".to_owned())?;
        }
        self.promote_codex_candidate_direct(candidate, emitted_at)
            .await
    }

    async fn promote_codex_candidate_direct(
        &self,
        candidate: crate::ws_client::CodexSessionCandidate,
        emitted_at: u64,
    ) -> Result<bool, String> {
        let durable = self
            .durable_store()
            .ok_or_else(|| "durable signal store is not installed".to_owned())?;
        let promoted = durable
            .promote_codex_candidate_at(candidate.clone(), emitted_at)
            .await
            .map_err(|error| error.to_string())?;
        if promoted {
            let _ = self.observers.send(Signal::SessionResumable {
                agent_id: crate::types::AgentId(candidate.agent_id),
                execution_generation: Some(candidate.execution_generation),
                spawn_incarnation_id: Some(candidate.origin_spawn_incarnation_id),
                session_id: candidate.session_id,
            });
        }
        Ok(promoted)
    }

    pub(crate) async fn final_codex_readiness(
        &self,
        agent_id: &crate::types::AgentId,
        execution_generation: u64,
        codex_root: crate::safe_remove::PinnedRoot,
    ) -> Result<(), String> {
        if self.ordered.is_some() {
            let (reply, result) = tokio::sync::oneshot::channel();
            self.enqueue(Publication::CodexReadiness(
                agent_id.clone(),
                execution_generation,
                codex_root,
                reply,
            ))
            .await?;
            return result
                .await
                .map_err(|_| "ordered publisher closed".to_owned())?;
        }
        self.final_codex_readiness_direct(agent_id, execution_generation, codex_root)
            .await
    }

    async fn final_codex_readiness_direct(
        &self,
        agent_id: &crate::types::AgentId,
        execution_generation: u64,
        codex_root: crate::safe_remove::PinnedRoot,
    ) -> Result<(), String> {
        let durable = self
            .durable_store()
            .ok_or_else(|| "durable signal store is not installed".to_owned())?;
        let candidates = durable
            .codex_candidates(agent_id.0.clone(), execution_generation)
            .await
            .map_err(|error| error.to_string())?;
        for candidate in candidates {
            match durable
                .codex_candidate_readiness(candidate.clone(), codex_root.clone())
                .await
            {
                crate::ws_client::CodexCandidateReadiness::Materialized => {
                    self.promote_codex_candidate_direct(
                        candidate,
                        crate::types::emission_time_ms(),
                    )
                    .await?;
                }
                crate::ws_client::CodexCandidateReadiness::NotFound => {}
                crate::ws_client::CodexCandidateReadiness::Invalid => {
                    return Err("codex rollout candidate failed final validation".into());
                }
            }
        }
        Ok(())
    }
    pub(crate) fn new(observer_capacity: usize) -> Self {
        let (observers, _) = broadcast::channel(observer_capacity);
        Self {
            snapshots: Arc::new(crate::snapshot::SnapshotRuntime::default()),
            artifact_uploads: Arc::new(super::artifact_upload::UploadJobs::default()),
            observers,
            durable: Arc::new(RwLock::new(None)),
            telemetry: Arc::new(RwLock::new(None)),
            terminal_capture: None,
            ordered: None,
            publishers: Arc::new(Mutex::new(Vec::new())),
            resource_root: None,
            connection_epoch: Arc::new(AtomicU64::new(0)),
        }
    }

    pub(super) fn install_durable_store(&self, store: Arc<DurableSignalStore>) {
        let mut slot = self
            .durable
            .write()
            .expect("durable signal store lock poisoned");
        assert!(slot.is_none(), "durable signal store installed twice");
        if let Some(buffer) = self.telemetry_buffer() {
            store.attach_telemetry(buffer);
        }
        self.snapshots.install_reporter(&store);
        *slot = Some(store);
    }

    pub(super) fn install_telemetry_buffer(&self, buffer: Arc<TelemetryBuffer>) {
        let mut slot = self
            .telemetry
            .write()
            .expect("telemetry buffer lock poisoned");
        assert!(slot.is_none(), "telemetry buffer installed twice");
        if let Some(store) = self.durable_store() {
            store.attach_telemetry(buffer.clone());
        }
        *slot = Some(buffer);
    }

    fn telemetry_buffer(&self) -> Option<Arc<TelemetryBuffer>> {
        self.telemetry.read().ok()?.clone()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Signal> {
        self.observers.subscribe()
    }

    pub(super) fn capture_terminal(&self) -> (Self, mpsc::UnboundedReceiver<SignalEmission>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut captured = self.clone();
        captured.terminal_capture = Some(tx);
        (captured, rx)
    }

    pub(super) fn broadcast_persisted(&self, signal: Signal) -> usize {
        self.observers.send(signal).unwrap_or(0)
    }

    /// Emit a signal. The return value retains the old broadcast-style shape
    /// because emission sites intentionally treat observers as best effort.
    pub async fn send(&self, signal: Signal) -> Result<usize, String> {
        self.send_emission(signal.into()).await
    }

    pub(crate) async fn report_operation_failure(
        &self,
        failure: crate::types::RuntimeOperationFailure,
    ) {
        tracing::warn!(operation = ?failure.operation, cause = ?failure.cause, error = %failure.error, "runtime operation failed");
        if let Err(error) = self.send(Signal::RuntimeOperationFailed(failure)).await {
            tracing::error!(%error, "runtime operation failure could not be persisted");
        }
    }

    /// Hand a best-effort substep report to a runtime-owned task. No agent
    /// process, repository lock or command handler waits on outbox capacity.
    pub(super) fn report_operation_failure_detached(
        &self,
        operation: crate::types::RuntimeOperation,
        scope: Option<crate::types::RuntimeFailureScope>,
        cause: crate::types::RuntimeFailureCause,
        error: impl std::fmt::Display,
    ) {
        let Some(scope) = scope else {
            let error = crate::types::failure_diagnostic(&error.to_string(), 2048);
            tracing::warn!(?operation, ?cause, %error, "runtime operation failed without an exact owner");
            return;
        };
        let failure = crate::types::RuntimeOperationFailure::new(operation, scope, cause, error);
        let reporter = self.clone();
        tokio::spawn(async move {
            reporter.report_operation_failure(failure).await;
        });
    }

    pub(crate) async fn send_emission(&self, emission: SignalEmission) -> Result<usize, String> {
        let signal = &emission.signal;
        if self.ordered.is_some() && !matches!(signal, Signal::PtyOutput { .. }) {
            let terminal = matches!(
                signal,
                Signal::AgentExited { .. }
                    | Signal::SpawnFailed { .. }
                    | Signal::RuntimeOperationFailed(_)
            );
            let (done, wait) = tokio::sync::oneshot::channel();
            self.enqueue(Publication::Signal(emission, terminal.then_some(done)))
                .await?;
            if terminal {
                return wait
                    .await
                    .map_err(|_| "ordered publisher closed".to_owned())?;
            }
            return Ok(0);
        }
        self.send_direct(emission)
            .await
            .map(|publication| publication.observer_count)
    }

    async fn send_direct(&self, emission: SignalEmission) -> Result<DirectPublication, String> {
        if let Signal::AgentExited {
            agent_id,
            spawn_incarnation_id: Some(incarnation),
            ..
        } = &emission.signal
        {
            self.artifact_uploads
                .cancel_agent(agent_id, *incarnation)
                .await;
        }
        self.publish_direct(emission).await
    }

    // Artifact jobs bypass their owner's ordered queue so a terminal barrier
    // can join them without waiting on a publication behind that barrier.
    pub(super) async fn publish_direct(
        &self,
        emission: SignalEmission,
    ) -> Result<DirectPublication, String> {
        let SignalEmission { signal, emitted_at } = emission;
        if matches!(
            signal,
            Signal::ToolchainsInstallStarted(_) | Signal::ToolchainsInstallFinished(_)
        ) {
            return Err("toolchain status must use the process-memory status queue".into());
        }
        if matches!(signal, Signal::AdapterCatalogUpdated { .. }) {
            return Err("catalog updates must use WsClient::mark_catalog_dirty".into());
        }
        if matches!(
            signal,
            Signal::AgentExited { .. } | Signal::SpawnFailed { .. }
        ) {
            if let Some(capture) = self.terminal_capture.as_ref() {
                capture
                    .send(SignalEmission { signal, emitted_at })
                    .map_err(|_| "terminal signal capture closed".to_owned())?;
                return Ok(DirectPublication {
                    observer_count: 0,
                    persisted: false,
                });
            }
        }
        let mut persisted = false;
        if !matches!(signal, Signal::PtyOutput { .. }) {
            let durable = self
                .durable
                .read()
                .map_err(|_| "durable signal store lock poisoned".to_owned())?
                .clone();
            let telemetry = self.telemetry_buffer();
            if crate::ws_client::is_telemetry(&signal) {
                if durable.is_some() || telemetry.is_some() {
                    signal
                        .validate_durable_execution_identity()
                        .map_err(str::to_owned)?;
                }
                if let Some(telemetry) = telemetry {
                    telemetry.push_emission(SignalEmission {
                        signal: signal.clone(),
                        emitted_at,
                    });
                }
            } else if let Some(durable) = durable {
                signal
                    .validate_durable_execution_identity()
                    .map_err(str::to_owned)?;
                durable.persist_emission(SignalEmission { signal: signal.clone(), emitted_at }).await.map_err(|error| {
                    tracing::error!(%error, signal_type = %signal.to_log(), "durable signal persistence failed");
                    error.to_string()
                })?;
                persisted = true;
            }
        }

        // There may be no diagnostic/harness observer. That is not an emission
        // failure once the durable copy is safely on disk.
        Ok(DirectPublication {
            observer_count: self.observers.send(signal).unwrap_or(0),
            persisted,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ordered_state_enriches_only_the_leader_execution_without_changing_order() {
        let work = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(work.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let incarnation = Uuid::new_v4();
        let agent_id = AgentId::new("41");
        let mut sender = SignalSender::new(8).with_agent_resource_root(
            agent_id.clone(),
            Some(7),
            Some(incarnation),
            42,
            Some(99),
        );
        sender.resource_root.as_mut().unwrap().lookup = |pid, start_time| {
            ((pid, start_time) == (42, 99)).then(|| ResourceSample {
                rss_bytes: 4096,
                cpu_percent: Some(0.0),
                sampled_at: std::time::Instant::now(),
            })
        };
        sender.install_durable_store(store.clone());
        let publisher = sender.ordered_publisher();
        let delivery = Uuid::new_v4().to_string();
        let state = |state_incarnation| Signal::AgentStateChanged {
            agent_id: agent_id.clone(),
            execution_generation: Some(7),
            new_state: crate::types::AgentState::Working(None),
            spawn_incarnation_id: Some(state_incarnation),
            turn_epoch: Some(1),
            started_delivery_id: Some(delivery.clone()),
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        publisher.send(state(Uuid::new_v4())).await.unwrap();
        publisher
            .send_emission(SignalEmission {
                signal: state(incarnation),
                emitted_at: 123,
            })
            .await
            .unwrap();
        publisher
            .send(Signal::AgentExited {
                agent_id,
                execution_generation: Some(7),
                spawn_incarnation_id: Some(incarnation),
                exit_code: Some(0),
                signal: None,
                exit_reason: crate::types::ExitReason::Stopped,
            })
            .await
            .unwrap();
        let pending = store.pending_after(None, 4).await.unwrap();
        assert_eq!(publisher.barrier().await, Some(3));
        assert_eq!(pending.len(), 3);
        let frames: Vec<serde_json::Value> = pending
            .iter()
            .map(|entry| serde_json::from_str(&entry.json).unwrap())
            .collect();
        assert!(frames[0]["signal"].get("rssBytes").is_none());
        assert_eq!(frames[1]["signal"]["rssBytes"], 4096);
        assert_eq!(frames[1]["signal"]["cpuPercent"], 0.0);
        assert_eq!(frames[1]["signal"]["startedDeliveryId"], delivery);
        assert_eq!(frames[1]["emittedAt"], 123);
        assert_eq!(frames[2]["signal"]["type"], "AgentExited");
        for (index, frame) in frames.iter().enumerate() {
            assert_eq!(frame["ordinal"], index);
            assert_eq!(frame["signal"]["stateSequence"], index + 1);
        }
    }

    #[test]
    fn missing_leader_sample_leaves_the_original_state_unchanged() {
        let agent_id = AgentId::new("42");
        let root = AgentResourceRoot {
            agent_id: agent_id.clone(),
            generation: None,
            incarnation: None,
            pid: 7,
            start_time: 11,
            lookup: |_, _| None,
        };
        let mut signal = Signal::AgentStateChanged {
            agent_id,
            execution_generation: None,
            new_state: crate::types::AgentState::Idle,
            spawn_incarnation_id: None,
            turn_epoch: None,
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        };
        assert!(root.attach(&mut signal).is_none());
        assert!(matches!(
            signal,
            Signal::AgentStateChanged {
                rss_bytes: None,
                cpu_percent: None,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn terminal_joins_artifact_job_before_publication() {
        let sender = SignalSender::new(16);
        let mut observer = sender.subscribe();
        let agent = AgentId("upload-terminal".into());
        let incarnation = Uuid::new_v4();
        let job_sender = sender.clone();
        let job_agent = agent.clone();
        sender
            .artifact_uploads
            .register(agent.clone(), incarnation, move |cancel| {
                tokio::spawn(async move {
                    cancel.cancelled().await;
                    job_sender
                        .publish_direct(
                            Signal::AgentArtifactFailed {
                                agent_id: job_agent,
                                execution_generation: Some(1),
                                spawn_incarnation_id: Some(incarnation),
                                present_id: "cancelled".into(),
                                error: "cancelled".into(),
                            }
                            .into(),
                        )
                        .await
                        .unwrap();
                })
            })
            .unwrap();
        sender
            .send(Signal::AgentExited {
                agent_id: agent,
                execution_generation: Some(1),
                spawn_incarnation_id: Some(incarnation),
                exit_code: Some(0),
                signal: None,
                exit_reason: crate::types::ExitReason::Stopped,
            })
            .await
            .unwrap();
        assert!(matches!(
            observer.recv().await.unwrap(),
            Signal::AgentArtifactFailed { .. }
        ));
        assert!(matches!(
            observer.recv().await.unwrap(),
            Signal::AgentExited { .. }
        ));
    }

    #[tokio::test]
    async fn terminal_readiness_promotes_without_a_rollout_tailer() {
        let work = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open_with_codex_home(
                work.path(),
                "01TEST00000000000000000000",
                codex_home.path().to_path_buf(),
            )
            .await
            .unwrap(),
        );
        let sender = SignalSender::new(8);
        sender.install_durable_store(store.clone());
        let suffix = Uuid::new_v4();
        let agent_id = AgentId::new(format!("terminal-readiness-{suffix}"));
        let relative = std::path::PathBuf::from(format!("sessions/terminal-{suffix}.jsonl"));
        let session_id = format!("terminal-session-{suffix}");
        let candidate = store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: agent_id.clone(),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    session_id: session_id.clone(),
                    resumable: false,
                    replaces_session_id: None,
                },
                relative.to_str().unwrap().to_owned(),
            )
            .await
            .unwrap();
        let started = store.pending().await.unwrap().unwrap();
        store
            .acknowledge(&started, started.signal_id)
            .await
            .unwrap();
        std::fs::create_dir_all(codex_home.path().join(relative.parent().unwrap())).unwrap();
        std::fs::write(codex_home.path().join(&relative), b"{}\n").unwrap();

        sender
            .final_codex_readiness(
                &agent_id,
                7,
                crate::safe_remove::PinnedRoot::admit(codex_home.path(), false).unwrap(),
            )
            .await
            .unwrap();
        let pending = store.pending().await.unwrap().unwrap();
        let json: serde_json::Value = serde_json::from_str(&pending.json).unwrap();
        assert_eq!(json["signal"]["type"], "SessionResumable");
        assert_eq!(candidate.session_id, session_id);
    }
    fn commit_signal(sha: &str) -> Signal {
        Signal::CommitDetected {
            agent_id: AgentId::new("barrier"),
            execution_generation: Some(3),
            spawn_incarnation_id: Some(Uuid::nil()),
            observed_at: std::time::SystemTime::now(),
            sha: sha.to_owned(),
            branch: "unc/barrier/coordinator".into(),
            message: "commit".into(),
            changed_files: Vec::new(),

            patch_id: None,
        }
    }

    /// The flush a `submit_result` waits on: a barrier on the publisher that
    /// sent the commit, then the ACK of everything below it. Neither step may
    /// resolve early. A paused disk writer holds the barrier, and an
    /// unacknowledged entry holds the ACK wait.
    #[tokio::test]
    async fn barrier_waits_for_persistence_and_ack_waits_for_the_entry() {
        let work = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(work.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let sender = SignalSender::new(8);
        sender.install_durable_store(store.clone());
        let publisher = sender.ordered_publisher();

        let gate = Arc::new(crate::blocking::DelayGate::default());
        let paused = tokio::spawn({
            let store = store.clone();
            let gate = gate.clone();
            async move { store.pause_writer_for_test(gate).await }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }

        publisher
            .send(commit_signal(&"a".repeat(40)))
            .await
            .unwrap();
        let mut barrier = Box::pin(publisher.barrier());
        for _ in 0..16 {
            assert!(futures_util::poll!(barrier.as_mut()).is_pending());
            tokio::task::yield_now().await;
        }

        gate.release();
        paused.await.unwrap();
        let through = barrier.await.expect("durable store installed");
        let pending = store.pending().await.unwrap().unwrap();
        assert_eq!(through, pending.ordinal + 1);

        let mut acked = Box::pin(store.wait_acked_through(through));
        assert!(futures_util::poll!(acked.as_mut()).is_pending());
        assert!(store
            .acknowledge(&pending, pending.signal_id)
            .await
            .unwrap());
        acked.await;
    }

    #[tokio::test]
    async fn emission_time_precedes_publisher_backlog_and_terminal_capture() {
        let work = tempfile::tempdir().unwrap();
        let store = Arc::new(
            DurableSignalStore::open(work.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let sender = SignalSender::new(8);
        sender.install_durable_store(store.clone());
        let publisher = sender.ordered_publisher();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let paused = tokio::spawn({
            let store = store.clone();
            let gate = gate.clone();
            async move { store.pause_writer_for_test(gate).await }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        publisher
            .send(commit_signal(&"a".repeat(40)))
            .await
            .unwrap();
        publisher
            .send(commit_signal(&"b".repeat(40)))
            .await
            .unwrap();
        let sent_by = crate::types::emission_time_ms();
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        gate.release();
        paused.await.unwrap();
        publisher.barrier().await.unwrap();
        let entries = store.pending_after(None, 64).await.unwrap();
        assert_eq!(entries.len(), 2);
        for entry in entries {
            let envelope: crate::wire::SignalEnvelope = serde_json::from_str(&entry.json).unwrap();
            assert!(envelope.emitted_at.unwrap() <= sent_by);
        }
        let (capturing, mut captured) = sender.capture_terminal();
        capturing
            .send_emission(SignalEmission {
                signal: Signal::AgentExited {
                    agent_id: AgentId::new("captured"),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    exit_code: Some(0),
                    signal: None,
                    exit_reason: crate::types::ExitReason::Stopped,
                },
                emitted_at: 1234,
            })
            .await
            .unwrap();
        assert_eq!(captured.recv().await.unwrap().emitted_at, 1234);
    }

    #[tokio::test]
    async fn barrier_without_a_durable_store_answers_none() {
        let publisher = SignalSender::new(8).ordered_publisher();
        assert_eq!(publisher.barrier().await, None);
    }

    #[tokio::test]
    async fn ordered_publisher_drains_before_terminal_signal() {
        let sender = SignalSender::new(2048);
        let mut observations = sender.subscribe();
        let publisher = sender.ordered_publisher();
        for index in 0..1100 {
            publisher
                .send(Signal::InputSent {
                    agent_id: AgentId::new("ordered"),
                    execution_generation: None,
                    spawn_incarnation_id: None,
                    turn_epoch: None,
                    text: index.to_string(),
                    timestamp: std::time::SystemTime::now(),
                    triggering_event_id: None,
                })
                .await
                .unwrap();
        }
        publisher
            .send(Signal::AgentExited {
                agent_id: AgentId::new("ordered"),
                execution_generation: None,
                spawn_incarnation_id: None,
                exit_code: Some(0),
                signal: None,
                exit_reason: crate::types::ExitReason::Stopped,
            })
            .await
            .unwrap();
        for index in 0..1100 {
            let Signal::InputSent { text, .. } = observations.try_recv().unwrap() else {
                panic!("durable order changed");
            };
            assert_eq!(text, index.to_string());
        }
        assert!(matches!(
            observations.try_recv().unwrap(),
            Signal::AgentExited { .. }
        ));
    }
}
