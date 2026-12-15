//! In-memory lane for best-effort telemetry: `ContextLength`, `TokenUsage`
//! `AgentResponseDelta`, `RepoFetchDue` and `SpawnProgress`. These signals never enter the durable outbox.
//! The buffer keeps at most `MAX_DELTA_RUNS` delta runs and five gauges per
//! execution, stamps each item with the outbox ordinal of the last durable
//! signal of the same execution, and lets the WebSocket session interleave
//! them with durable frames in emission order.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Mutex;

use tokio::sync::Notify;
use uuid::Uuid;

use crate::types::Signal;

/// `(agent id, execution generation, spawn incarnation)`.
pub(crate) type ExecutionKey = (String, Option<u64>, Option<Uuid>);

/// Unsent delta runs kept per execution. The oldest run is dropped on overflow.
pub(crate) const MAX_DELTA_RUNS: usize = 8;

pub(crate) fn is_telemetry(signal: &Signal) -> bool {
    matches!(
        signal,
        Signal::SpawnProgress { .. }
            | Signal::RepoFetchDue { .. }
            | Signal::ContextLength { .. }
            | Signal::TokenUsage { .. }
            | Signal::AgentResponseDelta { .. }
    )
}

pub(crate) fn execution_key(signal: &Signal) -> Option<ExecutionKey> {
    signal
        .execution_key()
        .map(|(agent, generation, incarnation)| (agent.0.clone(), generation, incarnation))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Slot {
    Delta,
    RepoFetchDue,
    SpawnProgress,
    TokenUsage,
    PositiveContext,
    CountOnlyContext,
}

/// One unsent telemetry signal. `after` is the outbox ordinal of the last
/// durable signal its execution emitted before it, `None` when there was none
/// still unacknowledged.
#[derive(Clone, Debug)]
pub(crate) struct TelemetryFrame {
    pub key: ExecutionKey,
    pub after: Option<u64>,
    pub signal: Signal,
    pub emitted_at: u64,
    seq: u64,
    slot: Slot,
}

#[derive(Default)]
struct ExecutionQueue {
    deltas: VecDeque<TelemetryFrame>,
    token_usage: Option<TelemetryFrame>,
    repo_fetch_due: Option<TelemetryFrame>,
    spawn_progress: Option<TelemetryFrame>,
    positive_context: Option<TelemetryFrame>,
    count_only_context: Option<TelemetryFrame>,
}

impl ExecutionQueue {
    fn is_empty(&self) -> bool {
        self.spawn_progress.is_none()
            && self.repo_fetch_due.is_none()
            && self.deltas.is_empty()
            && self.token_usage.is_none()
            && self.positive_context.is_none()
            && self.count_only_context.is_none()
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        usize::from(self.spawn_progress.is_some())
            + usize::from(self.repo_fetch_due.is_some())
            + self.deltas.len()
            + usize::from(self.token_usage.is_some())
            + usize::from(self.positive_context.is_some())
            + usize::from(self.count_only_context.is_some())
    }

    /// Remove and return frames passing `ready`, in emission order.
    fn take(&mut self, ready: impl Fn(&TelemetryFrame) -> bool) -> Vec<TelemetryFrame> {
        let mut taken = Vec::new();
        for slot in [
            &mut self.repo_fetch_due,
            &mut self.spawn_progress,
            &mut self.token_usage,
            &mut self.positive_context,
            &mut self.count_only_context,
        ] {
            if slot.as_ref().is_some_and(&ready) {
                taken.extend(slot.take());
            }
        }
        let mut kept = VecDeque::with_capacity(self.deltas.len());
        for frame in self.deltas.drain(..) {
            if ready(&frame) {
                taken.push(frame);
            } else {
                kept.push_back(frame);
            }
        }
        self.deltas = kept;
        taken.sort_by_key(|frame| frame.seq);
        taken
    }
}

#[derive(Default)]
struct State {
    queues: BTreeMap<ExecutionKey, ExecutionQueue>,
    /// Ordinal of the last durable signal per execution. Entries below the
    /// acknowledged head are pruned: they gate nothing.
    ordinals: HashMap<ExecutionKey, u64>,
    next_seq: u64,
}

/// Shared by the engine's signal senders and the WebSocket client. The client
/// owns it, so unsent telemetry survives reconnects.
#[derive(Default)]
pub(crate) struct TelemetryBuffer {
    state: Mutex<State>,
    notify: Notify,
}

impl TelemetryBuffer {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Record the outbox ordinal of a durable signal. A durable `AgentMessage`
    /// drops every unsent delta of the same execution, turn and response.
    pub(crate) fn record_durable(&self, signal: &Signal, ordinal: u64) {
        let Some(key) = execution_key(signal) else {
            return;
        };
        let mut state = self.lock();
        if let Signal::AgentMessage {
            turn_epoch,
            response_id,
            ..
        } = signal
        {
            if let Some(queue) = state.queues.get_mut(&key) {
                queue.deltas.retain(|frame| {
                    !matches!(
                        &frame.signal,
                        Signal::AgentResponseDelta {
                            turn_epoch: delta_turn,
                            response_id: delta_response,
                            ..
                        } if delta_turn == turn_epoch && delta_response == response_id
                    )
                });
                if queue.is_empty() {
                    state.queues.remove(&key);
                }
            }
        }
        let slot = state.ordinals.entry(key).or_insert(ordinal);
        *slot = (*slot).max(ordinal);
    }

    /// Record the outbox ordinal of a durable signal committed outside
    /// `persist`: Codex readiness and exit publications.
    pub(crate) fn record_ordinal(&self, key: ExecutionKey, ordinal: u64) {
        let mut state = self.lock();
        let slot = state.ordinals.entry(key).or_insert(ordinal);
        *slot = (*slot).max(ordinal);
    }

    /// Queue one telemetry signal, coalescing it with unsent ones of the same
    /// execution. Returns `false` for a signal that is not telemetry.
    #[cfg(test)]
    pub(crate) fn push(&self, signal: Signal) -> bool {
        self.push_emission(signal.into())
    }

    pub(crate) fn push_emission(&self, emission: crate::types::SignalEmission) -> bool {
        let crate::types::SignalEmission { signal, emitted_at } = emission;
        if !is_telemetry(&signal) {
            return false;
        }
        let Some(key) = execution_key(&signal) else {
            return false;
        };
        let mut state = self.lock();
        let after = state.ordinals.get(&key).copied();
        state.next_seq += 1;
        let seq = state.next_seq;
        let queue = state.queues.entry(key.clone()).or_default();
        let mut frame = TelemetryFrame {
            key,
            after,
            signal,
            emitted_at,
            seq,
            slot: Slot::Delta,
        };
        match &frame.signal {
            Signal::SpawnProgress { .. } => {
                frame.slot = Slot::SpawnProgress;
                queue.spawn_progress = Some(frame);
            }
            Signal::RepoFetchDue { .. } => {
                frame.slot = Slot::RepoFetchDue;
                queue.repo_fetch_due = Some(frame);
            }
            Signal::TokenUsage { .. } => {
                frame.slot = Slot::TokenUsage;
                queue.token_usage = Some(frame);
            }
            Signal::ContextLength { tokens_max, .. } if *tokens_max > 0 => {
                frame.slot = Slot::PositiveContext;
                queue.positive_context = Some(frame);
                queue.count_only_context = None;
            }
            Signal::ContextLength { .. } => {
                frame.slot = Slot::CountOnlyContext;
                queue.count_only_context = Some(frame);
            }
            Signal::AgentResponseDelta {
                turn_epoch,
                response_id,
                delta,
                ..
            } => {
                if let Some(Signal::AgentResponseDelta {
                    turn_epoch: last_turn,
                    response_id: last_response,
                    delta: last_delta,
                    ..
                }) = queue
                    .deltas
                    .back_mut()
                    .filter(|last| last.after == after)
                    .map(|last| &mut last.signal)
                {
                    if last_turn == turn_epoch && last_response == response_id {
                        last_delta.push_str(delta);
                        drop(state);
                        self.notify.notify_one();
                        return true;
                    }
                }
                if queue.deltas.len() == MAX_DELTA_RUNS {
                    queue.deltas.pop_front();
                }
                queue.deltas.push_back(frame);
            }
            _ => unreachable!("is_telemetry admits only telemetry variants"),
        }
        drop(state);
        self.notify.notify_one();
        true
    }

    /// Frames of `key` that must precede its durable entry at `ordinal`: those
    /// emitted before it, plus every gauge when that entry is a terminal fact.
    pub(crate) fn take_before(
        &self,
        key: &ExecutionKey,
        ordinal: u64,
        terminal: bool,
    ) -> Vec<TelemetryFrame> {
        let mut state = self.lock();
        let Some(queue) = state.queues.get_mut(key) else {
            return Vec::new();
        };
        let taken = queue.take(|frame| {
            frame.after.is_none_or(|after| after < ordinal)
                || (terminal && frame.slot != Slot::Delta)
        });
        if queue.is_empty() {
            state.queues.remove(key);
        }
        taken
    }

    /// Every frame whose preceding durable entry sits below its execution's
    /// floor: the lowest ordinal of that agent not yet written in this
    /// session.
    pub(crate) fn take_ready(&self, floor: impl Fn(&ExecutionKey) -> u64) -> Vec<TelemetryFrame> {
        let mut state = self.lock();
        let mut taken = Vec::new();
        state.queues.retain(|key, queue| {
            let floor = floor(key);
            taken.extend(queue.take(|frame| frame.after.is_none_or(|after| after < floor)));
            !queue.is_empty()
        });
        taken
    }

    /// Put back frames a failed socket write did not deliver. A newer gauge
    /// already queued wins, and restored deltas count against the run cap.
    pub(crate) fn restore(&self, frames: Vec<TelemetryFrame>) {
        if frames.is_empty() {
            return;
        }
        let mut state = self.lock();
        for frame in frames.into_iter().rev() {
            let queue = state.queues.entry(frame.key.clone()).or_default();
            match frame.slot {
                Slot::SpawnProgress => {
                    queue.spawn_progress.get_or_insert(frame);
                }
                Slot::RepoFetchDue => {
                    queue.repo_fetch_due.get_or_insert(frame);
                }
                Slot::Delta => {
                    if queue.deltas.len() < MAX_DELTA_RUNS {
                        queue.deltas.push_front(frame);
                    }
                }
                Slot::TokenUsage => {
                    queue.token_usage.get_or_insert(frame);
                }
                Slot::PositiveContext => {
                    queue.positive_context.get_or_insert(frame);
                }
                Slot::CountOnlyContext => {
                    if queue
                        .positive_context
                        .as_ref()
                        .is_none_or(|p| p.seq < frame.seq)
                    {
                        queue.count_only_context.get_or_insert(frame);
                    }
                }
            }
        }
        state.queues.retain(|_, queue| !queue.is_empty());
        drop(state);
        self.notify.notify_one();
    }

    /// Forget ordinals of durable entries the control plane acknowledged.
    pub(crate) fn prune_acknowledged(&self, head: u64) {
        self.lock().ordinals.retain(|_, ordinal| *ordinal >= head);
    }

    /// Resolves after a push or restore since the last call.
    pub(crate) async fn notified(&self) {
        self.notify.notified().await;
    }

    #[cfg(test)]
    pub(crate) fn frames_for_test(&self, key: &ExecutionKey) -> usize {
        self.lock().queues.get(key).map_or(0, ExecutionQueue::len)
    }

    #[cfg(test)]
    pub(crate) fn ordinal_for_test(&self, key: &ExecutionKey) -> Option<u64> {
        self.lock().ordinals.get(key).copied()
    }

    #[cfg(test)]
    pub(crate) fn executions_for_test(&self) -> usize {
        self.lock().queues.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AgentId, TokenUsage};

    fn key(agent: &str) -> ExecutionKey {
        (agent.to_owned(), Some(1), Some(Uuid::nil()))
    }

    fn delta(agent: &str, turn: u64, response: u64, text: &str) -> Signal {
        Signal::AgentResponseDelta {
            agent_id: AgentId::new(agent),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::nil()),
            turn_epoch: Some(turn),
            response_id: response,
            delta: text.to_owned(),
        }
    }

    fn context(agent: &str, used: u64, max: u64) -> Signal {
        Signal::ContextLength {
            agent_id: AgentId::new(agent),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::nil()),
            turn_epoch: Some(1),
            tokens_used: used,
            tokens_max: max,
            compactions: None,
        }
    }

    fn usage(agent: &str, input: u64) -> Signal {
        Signal::TokenUsage {
            agent_id: AgentId::new(agent),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::nil()),
            usage: TokenUsage {
                input_tokens: input,
                ..TokenUsage::default()
            },
        }
    }

    fn message(agent: &str, turn: u64, response: u64) -> Signal {
        Signal::AgentMessage {
            agent_id: AgentId::new(agent),
            execution_generation: Some(1),
            spawn_incarnation_id: Some(Uuid::nil()),
            turn_epoch: Some(turn),
            response_id: response,
            text: "done".into(),
            usage: None,
        }
    }

    fn state_changed(agent: &str) -> Signal {
        Signal::AgentStateChanged {
            agent_id: AgentId::new(agent),
            execution_generation: Some(1),
            new_state: crate::types::AgentState::Working(None),
            spawn_incarnation_id: Some(Uuid::nil()),
            turn_epoch: Some(1),
            started_delivery_id: None,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        }
    }

    fn texts(frames: &[TelemetryFrame]) -> Vec<String> {
        frames
            .iter()
            .map(|frame| match &frame.signal {
                Signal::AgentResponseDelta { delta, .. } => delta.clone(),
                Signal::ContextLength {
                    tokens_used,
                    tokens_max,
                    ..
                } => format!("ctx {tokens_used}/{tokens_max}"),
                Signal::TokenUsage { usage, .. } => format!("usage {}", usage.input_tokens),
                other => other.to_log(),
            })
            .collect()
    }

    #[test]
    fn deltas_concatenate_until_a_durable_signal_of_the_execution_intervenes() {
        let buffer = TelemetryBuffer::new();
        buffer.push(delta("a", 1, 1, "he"));
        buffer.push(delta("a", 1, 1, "llo"));
        buffer.record_durable(&state_changed("b"), 3);
        buffer.push(delta("a", 1, 1, " wor"));
        buffer.record_durable(&state_changed("a"), 4);
        buffer.push(delta("a", 1, 1, "ld"));
        buffer.push(delta("a", 1, 2, "!"));
        let frames = buffer.take_ready(|_| u64::MAX);
        assert_eq!(texts(&frames), ["hello wor", "ld", "!"]);
        assert_eq!(frames[0].after, None);
        assert_eq!(frames[1].after, Some(4));
        assert_eq!(buffer.executions_for_test(), 0);
    }

    #[test]
    fn delta_runs_are_capped_and_a_durable_message_drops_its_deltas() {
        let buffer = TelemetryBuffer::new();
        for ordinal in 0..200 {
            buffer.push(delta("a", 1, 7, "x"));
            buffer.record_durable(&state_changed("a"), ordinal);
        }
        assert_eq!(buffer.frames_for_test(&key("a")), MAX_DELTA_RUNS);
        buffer.push(delta("a", 1, 8, "other response"));
        buffer.record_durable(&message("a", 1, 7), 200);
        assert_eq!(
            texts(&buffer.take_ready(|_| u64::MAX)),
            ["other response"],
            "only the delta of a different response survives",
        );
    }

    #[test]
    fn gauges_coalesce_and_keep_the_last_positive_window_before_count_only() {
        let buffer = TelemetryBuffer::new();
        buffer.push(usage("a", 1));
        buffer.push(context("a", 10, 100));
        buffer.push(context("a", 20, 200));
        buffer.push(context("a", 30, 0));
        buffer.push(context("a", 40, 0));
        buffer.push(usage("a", 2));
        assert_eq!(buffer.frames_for_test(&key("a")), 3);
        assert_eq!(
            texts(&buffer.take_ready(|_| u64::MAX)),
            ["ctx 20/200", "ctx 40/0", "usage 2"]
        );

        buffer.push(context("a", 30, 0));
        buffer.push(context("a", 50, 500));
        assert_eq!(texts(&buffer.take_ready(|_| u64::MAX)), ["ctx 50/500"]);
    }

    #[test]
    fn frames_wait_for_their_preceding_durable_entry() {
        let buffer = TelemetryBuffer::new();
        buffer.push(delta("a", 1, 1, "before"));
        buffer.record_durable(&state_changed("a"), 5);
        buffer.push(delta("a", 1, 1, "after"));
        buffer.push(usage("a", 9));
        assert_eq!(texts(&buffer.take_before(&key("a"), 5, false)), ["before"]);
        assert!(buffer.take_ready(|_| 5).is_empty());
        assert_eq!(texts(&buffer.take_ready(|_| 6)), ["after", "usage 9"]);
    }

    #[test]
    fn a_terminal_entry_takes_every_gauge_of_its_execution() {
        let buffer = TelemetryBuffer::new();
        buffer.record_durable(&state_changed("a"), 5);
        buffer.push(usage("a", 3));
        buffer.push(delta("a", 1, 1, "late"));
        assert!(buffer.take_before(&key("a"), 5, false).is_empty());
        assert_eq!(texts(&buffer.take_before(&key("a"), 5, true)), ["usage 3"]);
        assert_eq!(buffer.frames_for_test(&key("a")), 1);
    }

    #[test]
    fn restored_frames_yield_to_newer_gauges() {
        let buffer = TelemetryBuffer::new();
        buffer.push(usage("a", 1));
        buffer.push(delta("a", 1, 1, "d"));
        let frames = buffer.take_ready(|_| u64::MAX);
        buffer.push(usage("a", 2));
        buffer.restore(frames);
        assert_eq!(texts(&buffer.take_ready(|_| u64::MAX)), ["d", "usage 2"]);
    }

    #[test]
    fn pruned_ordinals_stop_gating_new_frames() {
        let buffer = TelemetryBuffer::new();
        buffer.record_durable(&state_changed("a"), 5);
        buffer.prune_acknowledged(6);
        buffer.push(usage("a", 1));
        assert_eq!(texts(&buffer.take_ready(|_| 0)), ["usage 1"]);
    }
    #[test]
    fn repo_fetch_hints_coalesce_per_execution_and_restore_keeps_newest() {
        let buffer = TelemetryBuffer::new();
        let hint = |generation| Signal::RepoFetchDue {
            agent_id: AgentId::new("a"),
            execution_generation: generation,
            spawn_incarnation_id: Uuid::nil(),
        };
        assert!(is_telemetry(&hint(1)));
        for _ in 0..200 {
            assert!(buffer.push(hint(1)));
        }
        assert_eq!(buffer.frames_for_test(&key("a")), 1);
        let old = buffer.take_ready(|_| u64::MAX);
        let old_seq = old[0].seq;
        buffer.push(hint(1));
        buffer.push(hint(2));
        buffer.restore(old);
        assert_eq!(buffer.executions_for_test(), 2);
        let ready = buffer.take_ready(|_| u64::MAX);
        assert_eq!(ready.len(), 2);
        assert!(ready.iter().all(|frame| frame.seq > old_seq));
        assert_eq!(buffer.executions_for_test(), 0);
    }
    #[test]
    fn spawn_progress_coalesces_and_restores_latest_per_incarnation() {
        let buffer = TelemetryBuffer::new();
        let progress = |percent, incarnation| Signal::SpawnProgress {
            agent_id: AgentId::new("a"),
            execution_generation: 1,
            spawn_incarnation_id: incarnation,
            phase: crate::repo::SpawnProgressPhase::Cloning,
            percent: Some(percent),
        };
        for percent in 0..100 {
            buffer.push(progress(percent, Uuid::nil()));
        }
        let old = buffer.take_ready(|_| u64::MAX);
        assert_eq!(old.len(), 1);
        buffer.push(progress(100, Uuid::nil()));
        buffer.push(progress(20, Uuid::new_v4()));
        buffer.restore(old);
        let frames = buffer.take_ready(|_| u64::MAX);
        assert_eq!(frames.len(), 2);
        assert!(frames.iter().any(|f| matches!(
            f.signal,
            Signal::SpawnProgress {
                percent: Some(100),
                ..
            }
        )));
    }
}
