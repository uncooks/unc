//! The per-session delivery window: up to `DELIVERY_WINDOW` durable outbox
//! entries and `DELIVERY_WINDOW_BYTES` written to the socket and not yet
//! acknowledged, the ACKs collected
//! for the next `acknowledge_batch`, and the teardown permits reserved for
//! acknowledged exits.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;

use crate::ws_timeouts::send_bounded;
use futures_util::SinkExt;
use serde::Deserialize;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite;
use uuid::Uuid;

use super::outbox::{
    delivery_key, read_agent_tasks, AckedSignal, AgentTasks, DeliveryKey, DurableSignalStore,
    ExitedAgentKey, PendingSignal, PendingWindow, RejectedSignal, SignalRejection,
};
use super::telemetry::{ExecutionKey, TelemetryBuffer, TelemetryFrame};
use super::SessionWork;
use crate::wire;

pub(super) const DELIVERY_WINDOW: usize = 64;

/// Entries one delivery key (a task, an unregistered agent, or the runtime's
/// agent-less signals) may hold in the window, so one task's backlog never
/// takes the slots another task's frames and flush ACKs need.
pub(super) const DELIVERY_TASK_SHARE: usize = 16;

/// Serialized bytes of durable frames written and not yet acknowledged.
/// A frame that would cross the cap waits for ACKs, except into an empty
/// window, so one entry of any size still goes out. A key with frames
/// written also stays within half the cap, so another key's frame always
/// fits once in-flight frames are acknowledged. The control plane
/// invalidates a socket whose queued durable frames exceed
/// `RUNTIME_WS_MAX_PENDING_DURABLE_FRAMES` or
/// `RUNTIME_WS_MAX_PENDING_DURABLE_BYTES` during WebSocket admission.
/// This cap and `DELIVERY_WINDOW` stay below those limits.
pub(super) const DELIVERY_WINDOW_BYTES: usize = 32 * 1024 * 1024;

pub(super) type AckRequest =
    Pin<Box<dyn Future<Output = std::io::Result<Vec<AckedSignal>>> + Send>>;
pub(super) type PermitRequest = Pin<
    Box<
        dyn Future<Output = Result<mpsc::OwnedPermit<SessionWork>, mpsc::error::SendError<()>>>
            + Send,
    >,
>;

struct WindowEntry {
    pending: PendingSignal,
    execution: Option<ExecutionKey>,
    /// Serialized frame bytes once written.
    written: Option<usize>,
    acked: bool,
    /// Set when the control plane released this entry with `signalReject`.
    rejection: Option<SignalRejection>,
}

/// A reserved session work slot that becomes the exit's teardown job once
/// the writer committed its ACK.
struct Teardown {
    ack: (Uuid, u64),
    permit: mpsc::OwnedPermit<SessionWork>,
    execution: ExitedAgentKey,
}

/// Where entries not yet fetched in this session may sit, from the latest
/// fetch.
struct Frontiers {
    agents: HashMap<String, u64>,
    default: u64,
}

impl Frontiers {
    fn of(&self, agent: &str) -> u64 {
        self.agents.get(agent).copied().unwrap_or(self.default)
    }

    fn lowest(&self) -> u64 {
        self.agents.values().copied().fold(self.default, u64::min)
    }
}

pub(super) struct DeliveryWindow {
    /// In fetch order.
    entries: VecDeque<WindowEntry>,
    /// `None` until the first fetch of the session completes.
    frontiers: Option<Frontiers>,
    /// Agent → task, shared with the outbox writer; read at each use.
    agent_tasks: AgentTasks,
    queued: Vec<(Uuid, u64)>,
    teardowns: Vec<Teardown>,
    awaiting_permit: VecDeque<((Uuid, u64), ExitedAgentKey)>,
    in_batch: Vec<u64>,
    /// Sum of `written` over the entries in the window.
    written_bytes: usize,
    /// Ordinal of the unwritten entry that fit its key's share but not the
    /// global byte cap. Until it is written no other entry may take the
    /// bytes it needs, so it waits only for frames already in flight.
    reserved: Option<u64>,
    /// `DELIVERY_WINDOW_BYTES` outside tests.
    byte_cap: usize,
    redaction: crate::redaction_policy::SignalStreams,
}

impl Default for DeliveryWindow {
    fn default() -> Self {
        Self::new(DELIVERY_WINDOW_BYTES, AgentTasks::default())
    }
}

#[derive(Deserialize)]
struct ExecutionProbe {
    signal: ExecutionProbeSignal,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecutionProbeSignal {
    agent_id: Option<String>,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<Uuid>,
}

/// The execution a serialized envelope belongs to.
fn envelope_execution(json: &str) -> Option<ExecutionKey> {
    let probe: ExecutionProbe = serde_json::from_str(json).ok()?;
    Some((
        probe.signal.agent_id?,
        probe.signal.execution_generation,
        probe.signal.spawn_incarnation_id,
    ))
}

async fn send_telemetry<S>(
    sink: &mut S,
    telemetry: &TelemetryBuffer,
    frames: Vec<TelemetryFrame>,
    redaction: &mut crate::redaction_policy::SignalStreams,
) -> Result<(), tungstenite::Error>
where
    S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
{
    let mut frames = frames.into_iter();
    while let Some(frame) = frames.next() {
        let envelope = wire::signal_to_wire(&frame.signal, None)
            .into_envelope(Uuid::new_v4())
            .with_delivery_metadata(frame.emitted_at, None);
        let Ok(mut value) = serde_json::to_value(&envelope) else {
            continue;
        };
        let values = if value["signal"]["type"] == "AgentResponseDelta" {
            redaction.push(value, std::time::Instant::now())
        } else {
            crate::redaction::redact_content_json(&mut value);
            vec![value]
        };
        for value in values {
            let json = serde_json::to_string(&value).expect("telemetry JSON serializes");
            if let Err(error) = send_bounded(
                sink,
                tungstenite::Message::Text(json.into()),
                "control-plane telemetry replay send",
            )
            .await
            {
                telemetry.restore(std::iter::once(frame).chain(frames).collect());
                return Err(error);
            }
        }
    }
    Ok(())
}

impl DeliveryWindow {
    #[cfg(test)]
    pub(super) fn with_byte_cap(byte_cap: usize) -> Self {
        Self::new(byte_cap, AgentTasks::default())
    }

    pub(super) fn new(byte_cap: usize, agent_tasks: AgentTasks) -> Self {
        Self {
            entries: VecDeque::new(),
            frontiers: None,
            agent_tasks,
            queued: Vec::new(),
            teardowns: Vec::new(),
            awaiting_permit: VecDeque::new(),
            in_batch: Vec::new(),
            written_bytes: 0,
            reserved: None,
            byte_cap,
            redaction: Default::default(),
        }
    }

    pub(super) fn occupancy(&self) -> (usize, usize) {
        (self.entries.len(), self.written_bytes)
    }

    pub(super) fn room(&self) -> usize {
        DELIVERY_WINDOW.saturating_sub(self.entries.len())
    }

    pub(super) fn has_room(&self) -> bool {
        self.room() > 0
    }

    /// Every entry in the window, for the next fetch to skip and count.
    pub(super) fn in_window(&self) -> Vec<(u64, Option<String>)> {
        self.entries
            .iter()
            .map(|entry| (entry.pending.ordinal, entry.pending.agent_id.clone()))
            .collect()
    }

    pub(super) fn extend(&mut self, fetched: PendingWindow) {
        for pending in fetched.entries {
            self.entries.push_back(WindowEntry {
                execution: envelope_execution(&pending.json),
                pending,
                written: None,
                acked: false,
                rejection: None,
            });
        }
        self.frontiers = Some(Frontiers {
            agents: fetched.agent_frontiers,
            default: fetched.default_frontier,
        });
    }

    /// Write unwritten entries in fetch order, each preceded by the telemetry
    /// its execution emitted before it, then every telemetry frame whose
    /// preceding durable entries are all written.
    ///
    /// An entry is written when the window has nothing written, or when it
    /// fits the byte cap and its key has nothing written or stays within half
    /// the cap. One that does not fit holds back the rest of its key and of
    /// its agent for this pass; other keys go on. The first entry that fits
    /// its key's share but not the global cap is reserved: it is tried first
    /// on every pass, and nothing else is written while it waits, so freed
    /// bytes go to it rather than to other keys' backlogs.
    pub(super) async fn flush<S>(
        &mut self,
        sink: &mut S,
        telemetry: &TelemetryBuffer,
    ) -> Result<(), tungstenite::Error>
    where
        S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
    {
        if self.frontiers.is_none() {
            return Ok(());
        }
        // Keys come from the current mapping; the guard is not held across
        // a write.
        let keys: Vec<DeliveryKey> = {
            let tasks = read_agent_tasks(&self.agent_tasks);
            self.entries
                .iter()
                .map(|entry| delivery_key(&tasks, entry.pending.agent_id.as_deref()))
                .collect()
        };
        let mut key_bytes: HashMap<&DeliveryKey, usize> = HashMap::new();
        for (entry, key) in self.entries.iter().zip(&keys) {
            if let Some(len) = entry.written {
                *key_bytes.entry(key).or_default() += len;
            }
        }
        let mut blocked_keys: HashSet<&DeliveryKey> = HashSet::new();
        let mut blocked_agents: HashSet<String> = HashSet::new();
        // The reserved entry is its key's and its agent's oldest unwritten
        // entry, so trying it first keeps both orders.
        let reserved = self.reserved.and_then(|ordinal| {
            self.entries
                .iter()
                .position(|entry| entry.pending.ordinal == ordinal && entry.written.is_none())
        });
        self.reserved = None;
        let order: Vec<usize> = reserved
            .into_iter()
            .chain((0..self.entries.len()).filter(|&index| Some(index) != reserved))
            .collect();
        for index in order {
            let entry = &mut self.entries[index];
            let key = &keys[index];
            if entry.written.is_some() {
                continue;
            }
            // A reservation holds every other entry back.
            if self.reserved.is_some() {
                break;
            }
            let agent = entry.pending.agent_id.as_deref();
            if blocked_keys.contains(key)
                || agent.is_some_and(|agent| blocked_agents.contains(agent))
            {
                continue;
            }
            // The stored envelope is the replay identity: every session sends
            // the same bytes, changed only by redaction.
            let json = &entry.pending.json;
            let held = key_bytes.get(key).copied().unwrap_or(0);
            let within_share = held == 0 || held + json.len() <= self.byte_cap / 2;
            let within_cap = self.written_bytes + json.len() <= self.byte_cap;
            let fits = self.written_bytes == 0 || (within_cap && within_share);
            if !fits {
                if within_share {
                    self.reserved = Some(entry.pending.ordinal);
                }
                blocked_keys.insert(key);
                if let Some(agent) = agent {
                    blocked_agents.insert(agent.to_owned());
                }
                continue;
            }
            if let Some(execution) = entry.execution.as_ref() {
                let frames = telemetry.take_before(
                    execution,
                    entry.pending.ordinal,
                    entry.pending.agent_exit.is_some(),
                );
                send_telemetry(sink, telemetry, frames, &mut self.redaction).await?;
            }
            let mut value: serde_json::Value =
                serde_json::from_str(json).expect("validated outbox envelope");
            crate::redaction::redact_content_json(&mut value);
            if matches!(
                value["signal"]["type"].as_str(),
                Some("AgentExited" | "SpawnFailed" | "AgentSpawned" | "AgentMessage")
            ) {
                if let Some(agent) = value["signal"]["agentId"].as_str() {
                    self.redaction.remove_agent(agent);
                }
            }
            let json = serde_json::to_string(&value).expect("redacted envelope serializes");
            let len = json.len();
            send_bounded(
                sink,
                tungstenite::Message::Text(json.into()),
                "control-plane durable delivery send",
            )
            .await?;
            entry.written = Some(len);
            self.written_bytes += len;
            *key_bytes.entry(key).or_default() += len;
        }
        let mut unwritten: HashMap<&str, u64> = HashMap::new();
        for entry in self.entries.iter().filter(|entry| entry.written.is_none()) {
            if let Some(agent) = entry.pending.agent_id.as_deref() {
                let slot = unwritten.entry(agent).or_insert(entry.pending.ordinal);
                *slot = (*slot).min(entry.pending.ordinal);
            }
        }
        let frontiers = self.frontiers.as_ref().expect("checked above");
        let ready = telemetry.take_ready(|(agent, _, _)| {
            let frontier = frontiers.of(agent);
            unwritten
                .get(agent.as_str())
                .map_or(frontier, |&ordinal| ordinal.min(frontier))
        });
        send_telemetry(sink, telemetry, ready, &mut self.redaction).await
    }

    pub(super) fn redaction_deadline(&self) -> Option<std::time::Instant> {
        self.redaction.next_deadline()
    }

    pub(super) async fn flush_masked_telemetry<S>(
        &mut self,
        sink: &mut S,
    ) -> Result<(), tungstenite::Error>
    where
        S: SinkExt<tungstenite::Message, Error = tungstenite::Error> + Unpin,
    {
        for value in self.redaction.flush_due(std::time::Instant::now()) {
            let json = serde_json::to_string(&value).expect("masked telemetry serializes");
            send_bounded(
                sink,
                tungstenite::Message::Text(json.into()),
                "control-plane masked telemetry send",
            )
            .await?;
        }
        Ok(())
    }

    /// Queue an ACK for the next batch. An exit is queued only with a
    /// reserved teardown slot; on a full work queue it waits for one.
    pub(super) fn observe_ack(
        &mut self,
        signal_id: Uuid,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> std::io::Result<()> {
        self.observe_release(signal_id, None, work_tx)
    }

    /// Queue a control-plane rejection for the next batch. It releases the
    /// entry exactly like an ACK (window slot, exit teardown), and the batch
    /// moves its file into quarantine instead of unlinking it.
    pub(super) fn observe_reject(
        &mut self,
        signal_id: Uuid,
        rejection: SignalRejection,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> std::io::Result<()> {
        self.observe_release(signal_id, Some(rejection), work_tx)
    }

    fn observe_release(
        &mut self,
        signal_id: Uuid,
        rejection: Option<SignalRejection>,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> std::io::Result<()> {
        let Some(entry) = self
            .entries
            .iter_mut()
            .find(|entry| entry.pending.signal_id == signal_id)
        else {
            tracing::warn!(%signal_id, rejected = rejection.is_some(), "ignoring signal ACK outside the delivery window");
            return Ok(());
        };
        if entry.acked {
            tracing::debug!(%signal_id, "ignoring duplicate signal ACK");
            return Ok(());
        }
        entry.acked = true;
        if let Some(rejection) = rejection {
            tracing::error!(
                %signal_id,
                ordinal = entry.pending.ordinal,
                code = %rejection.code,
                reason = %rejection.reason,
                "control plane permanently rejected a durable signal; releasing it to quarantine"
            );
            entry.rejection = Some(rejection);
        }
        let ack = (signal_id, entry.pending.ordinal);
        let Some(execution) = entry.pending.agent_exit.clone() else {
            self.queued.push(ack);
            return Ok(());
        };
        if !self.awaiting_permit.is_empty() {
            self.awaiting_permit.push_back((ack, execution));
            return Ok(());
        }
        match work_tx.clone().try_reserve_owned() {
            Ok(permit) => {
                self.teardowns.push(Teardown {
                    ack,
                    permit,
                    execution,
                });
                self.queued.push(ack);
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                tracing::debug!(%signal_id, "session work queue full; exit ACK waits for a teardown slot");
                self.awaiting_permit.push_back((ack, execution));
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                return Err(std::io::Error::other("session work queue closed"));
            }
        }
        Ok(())
    }

    /// Wait for a work slot when an ACKed exit is waiting for one.
    pub(super) fn permit_request(
        &self,
        work_tx: &mpsc::Sender<SessionWork>,
    ) -> Option<PermitRequest> {
        if self.awaiting_permit.is_empty() {
            return None;
        }
        Some(Box::pin(work_tx.clone().reserve_owned()))
    }

    pub(super) fn grant_permit(&mut self, permit: mpsc::OwnedPermit<SessionWork>) {
        let Some((ack, execution)) = self.awaiting_permit.pop_front() else {
            return;
        };
        self.teardowns.push(Teardown {
            ack,
            permit,
            execution,
        });
        self.queued.push(ack);
    }

    /// Submit every queued ACK as one batch. The writer sends each committed
    /// exit's teardown job itself, so it runs even if this session ends first.
    pub(super) fn submit_batch(&mut self, durable: &DurableSignalStore) -> Option<AckRequest> {
        if self.queued.is_empty() {
            return None;
        }
        let acks = std::mem::take(&mut self.queued);
        let teardowns = std::mem::take(&mut self.teardowns);
        self.in_batch = acks.iter().map(|&(_, ordinal)| ordinal).collect();
        let rejected = self
            .entries
            .iter()
            .filter(|entry| self.in_batch.contains(&entry.pending.ordinal))
            .filter_map(|entry| {
                entry.rejection.clone().map(|rejection| RejectedSignal {
                    signal_id: entry.pending.signal_id,
                    ordinal: entry.pending.ordinal,
                    rejection,
                })
            })
            .collect();
        Some(Box::pin(durable.release_batch(
            acks,
            rejected,
            move |removed| {
                for teardown in teardowns {
                    let Some(acked) = removed
                        .iter()
                        .find(|acked| (acked.signal_id, acked.ordinal) == teardown.ack)
                    else {
                        continue;
                    };
                    let (agent_id, execution_generation, spawn_incarnation_id) = teardown.execution;
                    teardown.permit.send(SessionWork::TeardownAgentServices {
                        agent_id,
                        execution_generation,
                        spawn_incarnation_id,
                        superseded: acked.superseded.clone(),
                    });
                }
            },
        )))
    }

    /// Drop the entries of the batch that just completed.
    pub(super) fn complete_batch(&mut self) {
        let batch = std::mem::take(&mut self.in_batch);
        let mut freed = 0;
        self.entries.retain(|entry| {
            let done = batch.contains(&entry.pending.ordinal);
            if done {
                freed += entry.written.unwrap_or(0);
            }
            !done
        });
        self.written_bytes -= freed;
    }

    /// Every outbox entry of an agent below this ordinal is acknowledged.
    pub(super) fn acknowledged_below(&self) -> Option<u64> {
        let lowest = self.frontiers.as_ref()?.lowest();
        Some(
            self.entries
                .iter()
                .map(|entry| entry.pending.ordinal)
                .fold(lowest, u64::min),
        )
    }
}

#[cfg(test)]
mod redaction_tests {
    use super::*;
    use serde_json::Value;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    #[derive(Default)]
    struct Capture(Vec<Value>);
    impl futures_util::Sink<tungstenite::Message> for Capture {
        type Error = tungstenite::Error;
        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
        fn start_send(
            mut self: Pin<&mut Self>,
            item: tungstenite::Message,
        ) -> Result<(), Self::Error> {
            if let tungstenite::Message::Text(json) = item {
                self.0.push(serde_json::from_str(json.as_str()).unwrap());
            }
            Ok(())
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn redaction_delivery_masks_silent_delta_prefix_and_its_later_completion() {
        let redactor = crate::redaction::Redactor::default();
        redactor.register(b"delivery-secret").unwrap();
        let mut delivery = DeliveryWindow {
            frontiers: Some(Frontiers {
                agents: HashMap::new(),
                default: 0,
            }),
            redaction: crate::redaction_policy::SignalStreams::with_redactor(redactor),
            ..Default::default()
        };
        let telemetry = TelemetryBuffer::new();
        let delta = |text: &str| crate::types::Signal::AgentResponseDelta {
            agent_id: crate::types::AgentId::new("1"),
            execution_generation: Some(7),
            spawn_incarnation_id: Some(Uuid::nil()),
            turn_epoch: Some(1),
            response_id: 1,
            delta: text.into(),
        };
        let mut sink = Capture::default();
        assert!(telemetry.push(delta("delivery-")));
        delivery.flush(&mut sink, &telemetry).await.unwrap();
        assert!(sink.0.is_empty());
        assert!(delivery.redaction_deadline().is_some());
        tokio::time::sleep(
            crate::redaction::MASKED_FLUSH_DELAY + std::time::Duration::from_millis(10),
        )
        .await;
        delivery.flush_masked_telemetry(&mut sink).await.unwrap();
        assert_eq!(sink.0[0]["signal"]["delta"], "[redacted]");
        assert!(telemetry.push(delta("secret!")));
        delivery.flush(&mut sink, &telemetry).await.unwrap();
        assert_eq!(sink.0[1]["signal"]["delta"], "[redacted]!");
        for value in sink.0 {
            serde_json::from_value::<crate::wire::SignalEnvelope>(value).unwrap();
        }
    }
}
