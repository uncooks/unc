use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tracing::Instrument;

use tokio::sync::{broadcast, mpsc, watch};
use tokio::time::{sleep_until, Instant};
use tokio_util::sync::{CancellationToken, DropGuard};
use uuid::Uuid;

use crate::priority::ResourceSample;
use crate::types::{AgentId, AgentRecord, AgentState, Signal, SignalEmission};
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
    lookup: Arc<dyn Fn(u32, u64) -> Option<ResourceSample> + Send + Sync>,
}

impl AgentResourceRoot {
    fn owns(&self, agent_id: &AgentId, generation: Option<u64>, incarnation: Option<Uuid>) -> bool {
        *agent_id == self.agent_id
            && generation == self.generation
            && incarnation == self.incarnation
    }

    fn sample(&self) -> Option<ResourceSample> {
        (self.lookup)(self.pid, self.start_time)
    }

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
        if !self.owns(agent_id, *execution_generation, *spawn_incarnation_id) {
            return None;
        }
        let sample = self.sample()?;
        *rss_bytes = Some(sample.rss_bytes);
        *cpu_percent = sample.cpu_percent;
        Some(sample)
    }
}

const RESOURCE_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const RESOURCE_REFRESH_DELTA_DENOMINATOR: i128 = 10;
const RESOURCE_REFRESH_RELATIVE_DELTA: f64 = 1.0 / RESOURCE_REFRESH_DELTA_DENOMINATOR as f64;
const RESOURCE_REFRESH_CPU_EPSILON: f64 = 1e-9;

#[derive(Clone, Copy)]
struct PersistedResourceSample {
    sample: ResourceSample,
    connection_epoch: u64,
}

struct PublisherResources {
    root: AgentResourceRoot,
    last_persisted: Option<PersistedResourceSample>,
    last_state: Option<(AgentState, u64)>,
    deadline: Option<Instant>,
    stop: CancellationToken,
}

enum ResourceStatePublication {
    Spawned(u64),
    State(AgentState, u64),
}

fn resource_refresh_needed(
    reference: Option<PersistedResourceSample>,
    sample: ResourceSample,
    connection_epoch: u64,
) -> bool {
    let Some(reference) = reference else {
        return true;
    };
    if sample.sampled_at < reference.sample.sampled_at {
        return false;
    }
    if connection_epoch > reference.connection_epoch {
        return true;
    }
    if sample.sampled_at == reference.sample.sampled_at {
        return false;
    }
    let old_rss = i128::from(reference.sample.rss_bytes);
    let new_rss = i128::from(sample.rss_bytes);
    if (new_rss - old_rss).abs() * RESOURCE_REFRESH_DELTA_DENOMINATOR > old_rss {
        return true;
    }
    match (reference.sample.cpu_percent, sample.cpu_percent) {
        (None, Some(_)) => true,
        (Some(0.0), Some(new)) => new > 0.0,
        (Some(old), Some(new)) => {
            (new - old).abs() - RESOURCE_REFRESH_RELATIVE_DELTA * old
                > RESOURCE_REFRESH_CPU_EPSILON * old.max(1.0)
        }
        (_, None) => false,
    }
}

impl PublisherResources {
    fn state_publication(&self, signal: &Signal) -> Option<ResourceStatePublication> {
        match signal {
            Signal::AgentSpawned {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                pid,
                turn_epoch: Some(turn_epoch),
                ..
            } if self
                .root
                .owns(agent_id, *execution_generation, *spawn_incarnation_id)
                && *pid == self.root.pid
                && execution_generation.is_some()
                && spawn_incarnation_id.is_some() =>
            {
                Some(ResourceStatePublication::Spawned(*turn_epoch))
            }
            Signal::AgentStateChanged {
                agent_id,
                execution_generation,
                spawn_incarnation_id,
                turn_epoch: Some(turn_epoch),
                new_state,
                resource_refresh: None,
                ..
            } if self
                .root
                .owns(agent_id, *execution_generation, *spawn_incarnation_id) =>
            {
                Some(ResourceStatePublication::State(
                    new_state.clone(),
                    *turn_epoch,
                ))
            }
            _ => None,
        }
    }

    fn note_persisted(
        &mut self,
        reference: Option<PersistedResourceSample>,
        publication: Option<ResourceStatePublication>,
    ) {
        if let Some(reference) = reference {
            self.last_persisted = Some(reference);
        }
        match publication {
            Some(ResourceStatePublication::Spawned(turn_epoch)) if !self.stop.is_cancelled() => {
                self.last_state
                    .get_or_insert((AgentState::Starting, turn_epoch));
                self.deadline
                    .get_or_insert_with(|| Instant::now() + RESOURCE_REFRESH_INTERVAL);
            }
            Some(ResourceStatePublication::State(state, turn_epoch)) => {
                self.last_state = Some((state, turn_epoch));
            }
            _ => {}
        }
    }

    async fn next_publication(
        &mut self,
        rx: &mut mpsc::Receiver<Publication>,
        destination: &SignalSender,
    ) -> Option<Publication> {
        loop {
            if rx.is_closed() || self.stop.is_cancelled() {
                self.deadline = None;
            }
            let Some(deadline) = self.deadline else {
                return rx.recv().await;
            };
            if deadline <= Instant::now() {
                self.refresh(destination).await;
                continue;
            }
            let item = tokio::select! {
                item = rx.recv() => item,
                _ = sleep_until(deadline) => continue,
                _ = self.stop.cancelled() => continue,
            };
            // If input and the deadline became ready together, the timer
            // still gets this publication boundary.
            if item.is_some() && !rx.is_closed() && deadline <= Instant::now() {
                self.refresh(destination).await;
            }
            return item;
        }
    }

    async fn refresh(&mut self, destination: &SignalSender) {
        let result = self.try_refresh(destination).await;
        // Rearm even when there's no reading, it changed too little, or the
        // outbox couldn't take it. Teardown can race an accepted append.
        self.deadline =
            (!self.stop.is_cancelled()).then(|| Instant::now() + RESOURCE_REFRESH_INTERVAL);
        if let Err(error) = result {
            tracing::warn!(%error, "agent resource refresh publication failed");
        }
    }

    async fn try_refresh(&mut self, destination: &SignalSender) -> Result<(), String> {
        if self.stop.is_cancelled() {
            return Ok(());
        }
        let Some((state, turn_epoch)) = &self.last_state else {
            return Ok(());
        };
        let Some(sample) = self.root.sample() else {
            return Ok(());
        };
        let connection_epoch = destination.connection_epoch.load(Ordering::Acquire);
        if !resource_refresh_needed(self.last_persisted, sample, connection_epoch) {
            return Ok(());
        }
        let signal = Signal::AgentStateChanged {
            agent_id: self.root.agent_id.clone(),
            execution_generation: self.root.generation,
            spawn_incarnation_id: self.root.incarnation,
            new_state: state.clone(),
            turn_epoch: Some(*turn_epoch),
            started_delivery_id: None,
            resource_refresh: Some(true),
            rss_bytes: Some(sample.rss_bytes),
            cpu_percent: sample.cpu_percent,
        };
        if destination
            .persist_resource_refresh(signal.into(), &self.stop)
            .await?
        {
            self.last_persisted = Some(PersistedResourceSample {
                sample,
                connection_epoch,
            });
        }
        Ok(())
    }
}

pub(super) struct DirectPublication {
    observer_count: usize,
    persisted: bool,
    dropped_for_removal: bool,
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
    conversations: Option<(
        Arc<super::agent_sessions::list::SessionLists>,
        super::agent_sessions::Provider,
        Option<Arc<std::path::PathBuf>>,
    )>,
    pub(super) review_start: Option<Arc<super::review::Start>>,
    pub(crate) snapshots: Arc<crate::snapshot::SnapshotRuntime>,
    pub(super) artifact_uploads: Arc<super::artifact_upload::UploadJobs>,
    observers: broadcast::Sender<Signal>,
    durable: Arc<RwLock<Option<Arc<DurableSignalStore>>>>,
    telemetry: Arc<RwLock<Option<Arc<TelemetryBuffer>>>>,
    removal_capacity: Option<CancellationToken>,
    codex_fork_read: Option<Arc<Mutex<Option<super::agent_removal::SessionUseGuard>>>>,
    terminal_capture: Option<mpsc::UnboundedSender<SignalEmission>>,
    ordered: Option<mpsc::Sender<Publication>>,
    publishers: Arc<Mutex<Vec<Publisher>>>,
    resource_root: Option<AgentResourceRoot>,
    resource_refresh_stop: Option<CancellationToken>,
    connection_epoch: Arc<AtomicU64>,
}

impl SignalSender {
    pub(crate) fn with_removal_capacity(&self, removal: CancellationToken) -> Self {
        let mut sender = self.clone();
        sender.removal_capacity = Some(removal);
        sender
    }

    pub(crate) fn removal_capacity(&self) -> CancellationToken {
        self.removal_capacity.clone().unwrap_or_default()
    }

    pub(super) fn with_codex_fork_read(
        mut self,
        read: Option<super::agent_removal::SessionUseGuard>,
    ) -> Self {
        self.codex_fork_read = read.map(|read| Arc::new(Mutex::new(Some(read))));
        self
    }

    pub(super) fn with_session_lists(
        mut self,
        lists: Option<Arc<super::agent_sessions::list::SessionLists>>,
        provider: Option<super::agent_sessions::Provider>,
        folder: Option<std::path::PathBuf>,
    ) -> Self {
        self.conversations = lists
            .zip(provider)
            .map(|(lists, provider)| (lists, provider, folder.map(Arc::new)));
        self
    }

    pub(crate) async fn record_session_started(
        &self,
        agent: &AgentId,
        id: &str,
        resumable: bool,
        replaces: Option<&str>,
    ) -> Result<(), String> {
        if let Some((lists, provider, folder)) = self.conversations.clone() {
            let (agent, id, replaces) = (agent.clone(), id.to_owned(), replaces.map(str::to_owned));
            crate::blocking::run_short_blocking(move || {
                lists.started(
                    &agent,
                    provider,
                    &id,
                    folder.as_deref().map(|p| p.as_path()),
                    resumable,
                    replaces.as_deref(),
                )
            })
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    pub(crate) async fn record_session_resumable(
        &self,
        agent: &AgentId,
        id: &str,
    ) -> Result<(), String> {
        if let Some((lists, provider, _)) = self.conversations.clone() {
            let (agent, id) = (agent.clone(), id.to_owned());
            crate::blocking::run_short_blocking(move || lists.resumable(&agent, provider, &id))
                .await
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    async fn record_session_signal(&self, signal: &Signal) -> Result<(), String> {
        if let Signal::SessionStarted {
            agent_id,
            session_id,
            resumable,
            replaces_session_id,
            ..
        } = signal
        {
            self.record_session_started(
                agent_id,
                session_id,
                *resumable,
                replaces_session_id.as_deref(),
            )
            .await?;
        }
        Ok(())
    }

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
            lookup: Arc::new(crate::priority::resource_sample),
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
        destination.resource_refresh_stop = None;
        let mut resources = destination
            .resource_root
            .take()
            .map(|root| PublisherResources {
                root,
                last_persisted: None,
                last_state: None,
                deadline: None,
                stop: CancellationToken::new(),
            });
        let resource_refresh_stop = resources.as_ref().map(|state| state.stop.clone());
        tokio::spawn(
            async move {
                let mut dropped_for_removal = 0usize;
                loop {
                    let publication = match &mut resources {
                        Some(state) => state.next_publication(&mut rx, &destination).await,
                        None => rx.recv().await,
                    };
                    let Some(publication) = publication else {
                        break;
                    };
                    match publication {
                        Publication::Batch(signals) => {
                            for signal in signals {
                                if let Err(error) = destination.send_direct(signal).await {
                                    tracing::error!(%error, "shutdown signal publication failed");
                                }
                            }
                        }
                        Publication::Signal(mut emission, done) => {
                            if matches!(
                                emission.signal,
                                Signal::AgentExited { .. } | Signal::SpawnFailed { .. }
                            ) {
                                if let Some(state) = &mut resources {
                                    state.stop.cancel();
                                    state.deadline = None;
                                }
                            }
                            let state_publication = resources
                                .as_ref()
                                .and_then(|state| state.state_publication(&emission.signal));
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
                                if let Some(state) = &mut resources {
                                    state.note_persisted(reference, state_publication);
                                }
                            }
                            match &result {
                                Ok(publication) if publication.dropped_for_removal => {
                                    dropped_for_removal += 1
                                }
                                Err(error) => {
                                    tracing::error!(%error, "ordered signal publication failed")
                                }
                                _ => {}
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
                if dropped_for_removal > 0 {
                    tracing::info!(
                        dropped_for_removal,
                        "agent removal drained signal queue without waiting for outbox space"
                    );
                }
                done.send_replace(true);
            }
            .instrument(tracing::Span::current()),
        );
        let mut sender = self.clone();
        sender.ordered = Some(tx);
        sender.resource_refresh_stop = resource_refresh_stop;
        sender
    }

    pub(super) fn resource_refresh_stop_guard(&self) -> Option<DropGuard> {
        self.resource_refresh_stop
            .clone()
            .map(CancellationToken::drop_guard)
    }

    pub(super) fn stop_resource_refresh(&self) {
        if let Some(stop) = &self.resource_refresh_stop {
            stop.cancel();
        }
    }

    /// Called only after this session has sent its ActiveAgents snapshot.
    pub(crate) fn advance_connection_epoch(&self) {
        self.connection_epoch.fetch_add(1, Ordering::AcqRel);
    }

    async fn persist_resource_refresh(
        &self,
        emission: SignalEmission,
        stop: &CancellationToken,
    ) -> Result<bool, String> {
        let Some(durable) = self.durable_store() else {
            return Ok(false);
        };
        emission
            .signal
            .validate_durable_execution_identity()
            .map_err(str::to_owned)?;
        let accepted = durable
            .persist_emission_if_capacity(emission, Some(stop))
            .await
            .map_err(|error| error.to_string())?;
        if let Some(stamped) = accepted {
            let _ = self.observers.send(stamped.signal);
            return Ok(true);
        }
        Ok(false)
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
        self.record_session_signal(&signal).await?;
        if let Some(read) = &self.codex_fork_read {
            read.lock().unwrap().take();
        }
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
                    self.record_session_resumable(agent_id, &candidate.session_id)
                        .await?;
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
            conversations: None,
            snapshots: Arc::new(crate::snapshot::SnapshotRuntime::default()),
            artifact_uploads: Arc::new(super::artifact_upload::UploadJobs::default()),
            observers,
            durable: Arc::new(RwLock::new(None)),
            telemetry: Arc::new(RwLock::new(None)),
            review_start: None,
            terminal_capture: None,
            codex_fork_read: None,
            removal_capacity: None,
            ordered: None,
            publishers: Arc::new(Mutex::new(Vec::new())),
            resource_root: None,
            resource_refresh_stop: None,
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
        self.record_session_signal(signal).await?;
        if self.ordered.is_some() && !matches!(signal, Signal::PtyOutput { .. }) {
            let ends_execution = matches!(
                signal,
                Signal::AgentExited { .. } | Signal::SpawnFailed { .. }
            );
            if ends_execution {
                self.stop_resource_refresh();
            }
            let terminal = ends_execution || matches!(signal, Signal::RuntimeOperationFailed(_));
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
                    dropped_for_removal: false,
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
                let emission = SignalEmission {
                    signal: signal.clone(),
                    emitted_at,
                };
                let result = if let Some(removal) = &self.removal_capacity {
                    durable.persist_until_removal(emission, removal).await
                } else {
                    durable.persist_emission(emission).await.map(|_| true)
                };
                persisted = result.map_err(|error| {
                    tracing::error!(%error, signal_type = %signal.to_log(), "durable signal persistence failed");
                    error.to_string()
                })?;
                if !persisted {
                    return Ok(DirectPublication {
                        observer_count: 0,
                        persisted: false,
                        dropped_for_removal: true,
                    });
                }
            }
        }

        // There may be no diagnostic/harness observer. That is not an emission
        // failure once the durable copy is safely on disk.
        Ok(DirectPublication {
            observer_count: self.observers.send(signal).unwrap_or(0),
            persisted,
            dropped_for_removal: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ManualClock(tokio::task::JoinHandle<()>);

    impl Drop for ManualClock {
        fn drop(&mut self) {
            self.0.abort();
        }
    }

    struct RefreshHarness {
        publisher: SignalSender,
        store: Arc<DurableSignalStore>,
        reading: Arc<Mutex<Option<ResourceSample>>>,
        incarnation: Uuid,
        _work: tempfile::TempDir,
        _clock: ManualClock,
    }

    impl RefreshHarness {
        async fn new() -> Self {
            // Disk writes run on the outbox thread. Keep paused time from
            // auto-advancing while the test waits for their replies.
            let clock = ManualClock(tokio::spawn(async {
                loop {
                    tokio::task::yield_now().await;
                }
            }));
            let work = tempfile::tempdir().unwrap();
            let store = Arc::new(
                DurableSignalStore::open(work.path(), "01TEST00000000000000000000")
                    .await
                    .unwrap(),
            );
            let incarnation = Uuid::new_v4();
            let reading = Arc::new(Mutex::new(None));
            let mut sender = SignalSender::new(32).with_agent_resource_root(
                AgentId::new("41"),
                Some(7),
                Some(incarnation),
                42,
                Some(99),
            );
            sender.resource_root.as_mut().unwrap().lookup = Arc::new({
                let reading = reading.clone();
                move |pid, start_time| {
                    assert_eq!((pid, start_time), (42, 99));
                    *reading.lock().unwrap()
                }
            });
            sender.install_durable_store(store.clone());
            Self {
                publisher: sender.ordered_publisher(),
                store,
                reading,
                incarnation,
                _work: work,
                _clock: clock,
            }
        }

        fn set_reading(&self, rss_bytes: u64, cpu_percent: Option<f64>) {
            *self.reading.lock().unwrap() = Some(ResourceSample {
                rss_bytes,
                cpu_percent,
                sampled_at: Instant::now().into_std(),
            });
        }

        async fn spawn(&self, turn_epoch: u64) {
            self.publisher
                .send(Signal::AgentSpawned {
                    agent_id: AgentId::new("41"),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(self.incarnation),
                    turn_epoch: Some(turn_epoch),
                    pid: 42,
                    worktree_name: None,
                    worktree_path: None,
                    checked_out_head_sha: None,
                })
                .await
                .unwrap();
            self.publisher.barrier().await.unwrap();
        }

        async fn state(&self, new_state: AgentState, turn_epoch: u64, started: Option<String>) {
            self.publisher
                .send(Signal::AgentStateChanged {
                    agent_id: AgentId::new("41"),
                    execution_generation: Some(7),
                    spawn_incarnation_id: Some(self.incarnation),
                    turn_epoch: Some(turn_epoch),
                    started_delivery_id: started,
                    new_state,
                    rss_bytes: None,
                    cpu_percent: None,
                    resource_refresh: None,
                })
                .await
                .unwrap();
            self.publisher.barrier().await.unwrap();
        }

        fn exit(&self) -> Signal {
            Signal::AgentExited {
                agent_id: AgentId::new("41"),
                execution_generation: Some(7),
                spawn_incarnation_id: Some(self.incarnation),
                exit_code: Some(0),
                signal: None,
                exit_reason: crate::types::ExitReason::Stopped,
            }
        }

        async fn through(&self) -> u64 {
            self.publisher.barrier().await.unwrap()
        }

        async fn frames(&self) -> Vec<serde_json::Value> {
            self.store
                .pending_after(None, 16)
                .await
                .unwrap()
                .into_iter()
                .map(|entry| serde_json::from_str(&entry.json).unwrap())
                .collect()
        }

        async fn pause_writer(
            &self,
        ) -> (
            crate::blocking::ReleaseGateOnDrop,
            tokio::task::JoinHandle<()>,
        ) {
            let gate = Arc::new(crate::blocking::DelayGate::default());
            let release = crate::blocking::ReleaseGateOnDrop(gate.clone());
            let paused = tokio::spawn({
                let store = self.store.clone();
                let gate = gate.clone();
                async move { store.pause_writer_for_test(gate).await }
            });
            gate.wait_for_entries(1).await;
            (release, paused)
        }

        async fn wait_for_writer_request(&self) {
            let start = std::time::Instant::now();
            while self.store.queued_requests_for_test() == 0 {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "no append reached the writer"
                );
                tokio::task::yield_now().await;
            }
        }
    }

    #[test]
    fn resource_refresh_threshold_is_strict_relative_and_unrounded() {
        let at = std::time::Instant::now();
        let sample = |rss_bytes, cpu_percent, sampled_at| ResourceSample {
            rss_bytes,
            cpu_percent,
            sampled_at,
        };
        let compare = |rss0, rss1, cpu0, cpu1| {
            resource_refresh_needed(
                Some(PersistedResourceSample {
                    sample: sample(rss0, cpu0, at),
                    connection_epoch: 0,
                }),
                sample(rss1, cpu1, at + Duration::from_secs(1)),
                0,
            )
        };
        let mb = 1024 * 1024;
        assert!(!compare(100 * mb, 110 * mb, None, None));
        assert!(compare(100 * mb, 110 * mb + 1, None, None));
        assert!(!compare(100 * mb, 90 * mb, None, None));
        assert!(compare(100 * mb, 90 * mb - 1, None, None));
        assert!(compare(0, 1, None, None));
        assert!(!compare(0, 0, None, None));
        assert!(!compare(0, 0, Some(0.30), Some(0.33)));
        assert!(!compare(0, 0, Some(10.0), Some(9.0)));
        assert!(compare(0, 0, Some(0.999), Some(1.100)));
        assert!(compare(0, 0, Some(5.0), Some(5.6)));
        assert!(compare(0, 0, Some(0.3), Some(0.4)));
        assert!(compare(0, 0, Some(0.0), Some(1e-10)));
        assert!(!compare(0, 0, Some(0.0), Some(0.0)));
        assert!(compare(0, 0, None, Some(0.0)));
        assert!(!compare(0, 0, Some(5.0), None));

        let reading = sample(10, None, at);
        let reference = Some(PersistedResourceSample {
            sample: reading,
            connection_epoch: 2,
        });
        assert!(resource_refresh_needed(None, reading, 2));
        assert!(!resource_refresh_needed(reference, sample(99, None, at), 2));
        assert!(!resource_refresh_needed(
            reference,
            sample(99, None, at - Duration::from_secs(1)),
            3
        ));
        assert!(resource_refresh_needed(reference, reading, 3));
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_arms_at_spawn_and_copies_only_informational_state() {
        let h = RefreshHarness::new().await;
        h.set_reading(100, Some(5.0));
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 0);

        h.spawn(23).await;
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL - Duration::from_secs(1)).await;
        assert_eq!(h.through().await, 1);
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(h.through().await, 2);
        let frames = h.frames().await;
        assert_eq!(frames[1]["signal"]["state"]["newState"], "starting");
        assert_eq!(frames[1]["signal"]["turnEpoch"], 23);
        assert_eq!(frames[1]["signal"]["resourceRefresh"], true);
        assert_eq!(frames[1]["signal"]["rssBytes"], 100);
        assert_eq!(frames[1]["ordinal"], 1);
        assert_eq!(frames[1]["signal"]["stateSequence"], 2);

        let activity = crate::types::WorkingActivity::Responding("writing".to_owned());
        h.state(
            AgentState::Working(Some(activity)),
            24,
            Some(Uuid::new_v4().to_string()),
        )
        .await;
        tokio::time::advance(Duration::from_secs(1)).await;
        h.set_reading(111, Some(5.0));
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL - Duration::from_secs(1)).await;
        assert_eq!(h.through().await, 4);
        let frames = h.frames().await;
        assert!(frames[2]["signal"].get("startedDeliveryId").is_some());
        assert!(frames[3]["signal"].get("startedDeliveryId").is_none());
        assert_eq!(frames[3]["signal"]["turnEpoch"], 24);
        assert_eq!(frames[3]["signal"]["state"], frames[2]["signal"]["state"]);
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_rearms_after_missing_and_small_samples_and_keeps_errored_state() {
        let h = RefreshHarness::new().await;
        h.spawn(3).await;
        let error = crate::types::AgentError::kind_only(crate::types::AgentErrorKind::Network);
        h.state(AgentState::Errored(error), 4, None).await;
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 2, "missing sample");

        h.set_reading(100, Some(10.0));
        assert_eq!(h.through().await, 2, "missing sample must rearm");
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 3);
        assert_eq!(
            h.frames().await[2]["signal"]["state"]["newState"],
            "errored"
        );
        h.set_reading(108, Some(10.0));
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 3, "below threshold");

        h.set_reading(111, Some(10.0));
        assert_eq!(h.through().await, 3, "below threshold must rearm");
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 4, "drift compares to the persisted 100");
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 4, "unchanged sample");
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_gets_a_turn_before_an_already_ready_queue() {
        let h = RefreshHarness::new().await;
        h.spawn(2).await;
        let (gate, writer) = h.pause_writer().await;
        for ch in ["a", "b", "c"] {
            h.publisher
                .send(commit_signal(&ch.repeat(40)))
                .await
                .unwrap();
        }
        h.wait_for_writer_request().await;
        h.set_reading(100, None);
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        drop(gate);
        writer.await.unwrap();
        assert_eq!(h.through().await, 5);
        let frames = h.frames().await;
        assert_eq!(frames[1]["signal"]["type"], "CommitDetected");
        assert_eq!(frames[2]["signal"]["resourceRefresh"], true);
        assert_eq!(frames[3]["signal"]["type"], "CommitDetected");
        assert_eq!(frames[4]["signal"]["type"], "CommitDetected");
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_after_reconnect_uses_epoch_before_the_awaited_append() {
        let h = RefreshHarness::new().await;
        h.spawn(2).await;
        h.set_reading(100, None);
        h.state(AgentState::Idle, 3, None).await;
        tokio::time::advance(Duration::from_secs(1)).await;
        h.set_reading(120, None);
        let (gate, writer) = h.pause_writer().await;
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL - Duration::from_secs(1)).await;
        h.wait_for_writer_request().await;
        h.publisher.advance_connection_epoch();
        drop(gate);
        writer.await.unwrap();
        assert_eq!(h.through().await, 3);
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(
            h.through().await,
            4,
            "resend the same reading after reconnect"
        );
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 4, "only once in the new epoch");
        let frames = h.frames().await;
        assert_eq!(frames[2]["signal"], {
            let mut next = frames[3]["signal"].clone();
            next["stateSequence"] = 3.into();
            next
        });
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_skips_a_full_outbox_without_waiting_for_an_ack() {
        let h = RefreshHarness::new().await;
        h.spawn(2).await;
        h.set_reading(100, None);
        h.store.force_count_quota_full().unwrap();
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(
            h.through().await,
            1,
            "full outbox cannot hold the ordered publisher"
        );
        let spawn = h.store.pending().await.unwrap().unwrap();
        assert!(h.store.acknowledge(&spawn, spawn.signal_id).await.unwrap());
        assert_eq!(h.through().await, 1, "quota refusal must rearm");
        tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
        assert_eq!(h.through().await, 2, "a refused sample is not remembered");
        assert_eq!(h.frames().await[0]["signal"]["resourceRefresh"], true);
    }

    #[tokio::test(start_paused = true)]
    async fn http_graceful_stop_disarms_refresh_before_provider_shutdown_finishes() {
        use crate::engine::{
            agent_supervisor::{LiveSessionFacts, SupervisorMsg},
            http_supervisor::HttpProtocolCtx,
        };
        use std::{collections::VecDeque, sync::atomic::AtomicBool};

        for buffered in [false, true] {
            let h = RefreshHarness::new().await;
            h.spawn(2).await;
            h.set_reading(100, None);
            tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
            assert_eq!(h.through().await, 2, "the running agent refreshes");

            let (commands, cmd_rx) = mpsc::unbounded_channel();
            let agent_id = AgentId::new("41");
            let (status_tx, _) = watch::channel(AgentRecord {
                id: agent_id.clone(),
                execution_generation: Some(7),
                spawn_incarnation_id: Some(h.incarnation),
                turn_epoch: None,
                last_turn_epoch: 2,
                pending_delivery_ids: vec![],
                delivery_dispositions: vec![],
                adapter: "opencode".into(),
                state: AgentState::Working(None),
                pid: Some(42),
                worktree_name: None,
                worktree_path: None,
                last_activity: std::time::SystemTime::now(),
            });
            let stop_requested = Arc::new(AtomicBool::new(false));
            let mut ctx = HttpProtocolCtx {
                mcp_readiness: None,
                agent_id,
                execution_generation: Some(7),
                adapter_name: "opencode".into(),
                base_url: String::new(),
                spawn_model: String::new(),
                spawn_effort: None,
                context_length: None,
                auto_compact_tokens: 300_000,
                worktree_path: None,
                working_dir: h._work.path().into(),
                scratch_dir: h._work.path().into(),
                resume_session_id: None,
                session_resume_policy: crate::types::SessionResumePolicy::Required,
                codex_root: None,
                fork_from: None,
                cmd_rx,
                signal_tx: h.publisher.clone(),
                status_tx,
                turn_epoch_counter: Arc::new(AtomicU64::new(2)),
                protocol_failed: Arc::new(AtomicBool::new(false)),
                stop_requested: stop_requested.clone(),
                protocol_failure: Arc::new(Mutex::new(None)),
                live_facts: Arc::new(LiveSessionFacts::default()),
            };

            tokio::time::advance(RESOURCE_REFRESH_INTERVAL - Duration::from_secs(1)).await;
            h.set_reading(200, None);
            commands.send(SupervisorMsg::Stop { reason: None }).unwrap();
            let mut queue = VecDeque::new();
            if buffered {
                ctx.drain_pending_cancellations(&mut VecDeque::new(), &mut queue)
                    .await;
                assert!(h
                    .publisher
                    .resource_refresh_stop
                    .as_ref()
                    .unwrap()
                    .is_cancelled());
                assert!(
                    !stop_requested.load(Ordering::Acquire),
                    "buffering must not dispatch Stop"
                );
            }
            let (finish, pending) = tokio::sync::oneshot::channel();
            let mut graceful_stop = Box::pin(async {
                assert!(matches!(
                    ctx.recv_command(&mut queue).await,
                    Some(SupervisorMsg::Stop { .. })
                ));
                pending.await.unwrap();
            });
            assert!(futures_util::poll!(graceful_stop.as_mut()).is_pending());
            assert!(stop_requested.load(Ordering::Acquire));

            tokio::time::advance(Duration::from_secs(1)).await;
            assert_eq!(
                h.through().await,
                2,
                "no refresh after the driver consumed Stop"
            );
            assert!(futures_util::poll!(graceful_stop.as_mut()).is_pending());
            finish.send(()).unwrap();
            graceful_stop.await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_terminal_enqueue_allows_only_an_already_accepted_append() {
        for refresh_already_accepted in [false, true] {
            let h = RefreshHarness::new().await;
            h.spawn(2).await;
            h.set_reading(100, None);
            let (gate, writer) = h.pause_writer().await;
            if !refresh_already_accepted {
                h.publisher
                    .send(commit_signal(&"a".repeat(40)))
                    .await
                    .unwrap();
                h.wait_for_writer_request().await;
            }
            tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
            h.wait_for_writer_request().await;
            let mut exit = Box::pin(h.publisher.send(h.exit()));
            assert!(futures_util::poll!(exit.as_mut()).is_pending());
            assert!(h
                .publisher
                .resource_refresh_stop
                .as_ref()
                .unwrap()
                .is_cancelled());
            drop(gate);
            writer.await.unwrap();
            exit.await.unwrap();
            h.set_reading(200, None);
            tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
            assert_eq!(h.through().await, 3);
            let frames = h.frames().await;
            if refresh_already_accepted {
                assert_eq!(frames[1]["signal"]["resourceRefresh"], true);
            } else {
                assert_eq!(frames[1]["signal"]["type"], "CommitDetected");
            }
            assert_eq!(frames[2]["signal"]["type"], "AgentExited");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn resource_refresh_stops_on_spawn_failure_guard_drop_and_queue_closure() {
        for how in ["spawn failure", "guard drop", "queue closure"] {
            let h = RefreshHarness::new().await;
            h.spawn(2).await;
            h.set_reading(100, None);
            match how {
                "spawn failure" => {
                    // Exercise the receiving worker's terminal handling by
                    // bypassing the sender-side stop at terminal enqueue.
                    h.publisher
                        .enqueue(Publication::Signal(
                            Signal::SpawnFailed {
                                agent_id: AgentId::new("41"),
                                execution_generation: Some(7),
                                spawn_incarnation_id: Some(h.incarnation),
                                error: "spawn failed".into(),
                                failed_repo_url: None,
                                error_class: None,
                            }
                            .into(),
                            None,
                        ))
                        .await
                        .unwrap();
                    assert_eq!(h.through().await, 2);
                    tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
                    assert_eq!(h.through().await, 2);
                }
                "guard drop" => {
                    let result = tokio::spawn({
                        let guard = h.publisher.resource_refresh_stop_guard();
                        async move {
                            let _guard = guard;
                            panic!("supervisor unwound");
                        }
                    })
                    .await;
                    assert!(result.unwrap_err().is_panic());
                    tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
                    assert_eq!(h.through().await, 1);
                }
                "queue closure" => {
                    let mut done = h.publisher.publishers.lock().unwrap()[0].done.clone();
                    drop(h.publisher);
                    tokio::time::advance(RESOURCE_REFRESH_INTERVAL).await;
                    done.wait_for(|done| *done).await.unwrap();
                    assert_eq!(h.store.persisted_next(), 1);
                }
                _ => unreachable!(),
            }
        }
    }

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
        sender.resource_root.as_mut().unwrap().lookup = Arc::new(|pid, start_time| {
            ((pid, start_time) == (42, 99)).then(|| ResourceSample {
                rss_bytes: 4096,
                cpu_percent: Some(0.0),
                sampled_at: std::time::Instant::now(),
            })
        });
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
            lookup: Arc::new(|_, _| None),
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
