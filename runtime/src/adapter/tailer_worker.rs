//! Ordered, bounded offloading for a session's synchronous tailer.
use tokio::sync::mpsc;

use super::{SessionTailer, TailerEntry};
use crate::blocking::BlockingExecutor;

const TAILER_OPERATION_OVERRUN: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TailerOperation {
    Poll,
    Flush,
    FinalizeSubagents { terminal: bool },
    Reset,
}

pub trait WorkerTailer: Send + 'static {
    type Output: Send + 'static;
    fn execute(&mut self, operation: TailerOperation) -> Self::Output;
    fn reset_pending_after_read(&mut self, _pending: bool) {}
    fn execute_request(&mut self, operation: TailerOperation, _generation: u64) -> Self::Output {
        self.execute(operation)
    }
}

pub struct TailerResult<O> {
    pub generation: u64,
    pub turn_epoch: Option<u64>,
    pub operation: TailerOperation,
    pub output: O,
}
impl<O> TailerResult<O> {
    pub fn is_current(&self, generation: u64) -> bool {
        self.generation == generation
    }
}

struct Request {
    generation: u64,
    turn_epoch: Option<u64>,
    operation: TailerOperation,
}

/// One data request in flight. Resets are queued in order, including during a
/// read; callers must retry admission when the bounded request queue is full.
pub struct TailerWorker<T: WorkerTailer> {
    requests: mpsc::Sender<Request>,
    results: mpsc::Receiver<TailerResult<T::Output>>,
    in_flight: bool,
    reset_generation: std::sync::Arc<std::sync::atomic::AtomicU64>,
}
impl<T: WorkerTailer> TailerWorker<T> {
    /// File-tail work has capacity independent of long git phases.
    pub fn start(tailer: T) -> Self {
        Self::with_executor(tailer, crate::blocking::short_executor().clone())
    }
    pub fn with_executor(tailer: T, executor: BlockingExecutor) -> Self {
        let (requests, mut incoming) = mpsc::channel::<Request>(8);
        let (outgoing, results) = mpsc::channel(1);
        let span = tracing::Span::current();
        let reset_generation = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let latest_reset = reset_generation.clone();
        tokio::spawn(tracing::Instrument::instrument(
            async move {
                let mut tailer = tailer;
                while let Some(request) = incoming.recv().await {
                    let operation = request.operation;
                    let latest_reset = latest_reset.clone();
                    let owner = format!("generation {} {:?}", request.generation, operation);
                    match crate::timing::with_overrun_diagnostic(
                        "session tailer operation",
                        &owner,
                        TAILER_OPERATION_OVERRUN,
                        executor.run(move || {
                            let output = tailer.execute_request(operation, request.generation);
                            if operation != TailerOperation::Reset {
                                tailer.reset_pending_after_read(
                                    latest_reset.load(std::sync::atomic::Ordering::Acquire)
                                        != request.generation,
                                );
                            }
                            (tailer, output)
                        }),
                    )
                    .await
                    {
                        Ok((returned, output)) => {
                            tailer = returned;
                            if outgoing
                                .send(TailerResult {
                                    generation: request.generation,
                                    turn_epoch: request.turn_epoch,
                                    operation,
                                    output,
                                })
                                .await
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(error) => {
                            tracing::warn!(%error, "tailer worker failed");
                            return;
                        }
                    }
                }
                let _ = executor.run(move || drop(tailer)).await;
            },
            span,
        ));
        Self {
            requests,
            results,
            in_flight: false,
            reset_generation,
        }
    }
    pub fn in_flight(&self) -> bool {
        self.in_flight
    }
    pub fn try_request(
        &mut self,
        operation: TailerOperation,
        generation: u64,
        turn_epoch: Option<u64>,
    ) -> bool {
        if operation != TailerOperation::Reset && self.in_flight {
            return false;
        }
        if operation == TailerOperation::Reset {
            self.reset_generation
                .store(generation, std::sync::atomic::Ordering::Release);
        }
        if self
            .requests
            .try_send(Request {
                generation,
                turn_epoch,
                operation,
            })
            .is_err()
        {
            return false;
        }
        if operation != TailerOperation::Reset {
            self.in_flight = true;
        }
        true
    }
    fn received(&mut self, result: &TailerResult<T::Output>) {
        if result.operation != TailerOperation::Reset {
            self.in_flight = false;
        }
    }
    pub async fn recv(&mut self) -> Option<TailerResult<T::Output>> {
        let result = self.results.recv().await?;
        self.received(&result);
        Some(result)
    }
}

pub struct SessionTailerSnapshot {
    pub reset_boundary: Option<usize>,
    pub reset_preserved: bool,
    pub entries: Vec<TailerEntry>,
    pub session_id: Option<String>,
    pub turn_in_progress: Option<bool>,
    pub wait_decisions: Vec<super::wait_observer::WaitDecision>,
}
impl TailerResult<SessionTailerSnapshot> {
    /// Reset invalidates turn-state authority. Records remain available for
    /// chronological epoch attribution before state markers are suppressed.
    pub fn fence(&mut self, current_generation: u64) {
        if !self.is_current(current_generation) {
            if self.output.reset_boundary.is_none() {
                self.output.turn_in_progress = None;
            }
            self.output.wait_decisions.clear();
        }
    }
}
impl WorkerTailer for Box<dyn SessionTailer> {
    type Output = SessionTailerSnapshot;
    fn execute(&mut self, operation: TailerOperation) -> Self::Output {
        let entries = match operation {
            TailerOperation::Poll => self.poll(),
            TailerOperation::Flush => self.flush(),
            TailerOperation::FinalizeSubagents { terminal } => {
                self.force_finalize_subagents(terminal)
            }
            TailerOperation::Reset => {
                self.reset_turn_state();
                Vec::new()
            }
        };
        SessionTailerSnapshot {
            reset_boundary: self.take_reset_boundary(),
            reset_preserved: false,
            entries,
            session_id: self.session_id(),
            turn_in_progress: Some(self.turn_in_progress()),
            wait_decisions: self.take_wait_decisions(),
        }
    }
}
pub struct OwnedSessionTailer {
    tailer: Box<dyn SessionTailer>,
    last_read_generation: u64,
    preserve_reset: bool,
}
impl WorkerTailer for OwnedSessionTailer {
    type Output = SessionTailerSnapshot;
    fn reset_pending_after_read(&mut self, pending: bool) {
        self.preserve_reset &= pending;
    }
    fn execute(&mut self, operation: TailerOperation) -> Self::Output {
        self.execute_request(operation, self.last_read_generation)
    }
    fn execute_request(&mut self, operation: TailerOperation, generation: u64) -> Self::Output {
        if operation == TailerOperation::Reset
            && self.preserve_reset
            && generation != self.last_read_generation
        {
            self.preserve_reset = false;
            return SessionTailerSnapshot {
                reset_boundary: None,
                reset_preserved: true,
                entries: Vec::new(),
                session_id: self.tailer.session_id(),
                turn_in_progress: None,
                wait_decisions: Vec::new(),
            };
        }
        let output = self.tailer.execute(operation);
        if operation == TailerOperation::Reset {
            self.preserve_reset = false;
        } else {
            self.last_read_generation = generation;
            self.preserve_reset = output.reset_boundary.is_some();
        }
        output
    }
}
pub type SessionTailerWorker = TailerWorker<OwnedSessionTailer>;

struct ReadyRecords {
    generation: u64,
    entries: Vec<(TailerEntry, Option<u64>)>,
    reset_boundary: Option<usize>,
    /// Leading entries that close the turn a reset interrupted.
    interrupted_tail: usize,
}

/// Cached supervisor-facing tailer. Synchronous methods only admit requests
/// and drain completed results; filesystem work belongs to TailerWorker.
pub struct AsyncSessionTailer {
    pub worker: SessionTailerWorker,
    generation: u64,
    last_epoch: u64,
    reset_epoch_cutoff: u64,
    epoch: Option<u64>,
    pending: std::collections::VecDeque<(TailerOperation, u64, Option<u64>)>,
    accepted: usize,
    ready: Vec<ReadyRecords>,
    record_epoch: u64,
    record_started: bool,
    record_ended: bool,
    turn: Option<bool>,
    reset_requires_evidence: bool,
    /// `reset_turn_state` waived the evidence requirement because the turn
    /// was already known to be over at `last_epoch`.
    reset_known_idle: bool,
    /// A read admitted before the reset can still close the interrupted turn,
    /// which pays the evidence the reset owes.
    reset_crossing_end: bool,
    /// A reset interrupted an open turn whose closing records are unread.
    awaiting_interrupted_tail: bool,
    session: Option<String>,
    decisions: Vec<super::wait_observer::WaitDecision>,
}
impl AsyncSessionTailer {
    pub fn new(tailer: Box<dyn SessionTailer>) -> Self {
        Self::with_executor(tailer, crate::blocking::short_executor().clone())
    }
    pub fn with_executor(tailer: Box<dyn SessionTailer>, executor: BlockingExecutor) -> Self {
        let turn = Some(tailer.turn_in_progress());
        Self {
            worker: TailerWorker::with_executor(
                OwnedSessionTailer {
                    tailer,
                    last_read_generation: 0,
                    preserve_reset: false,
                },
                executor,
            ),
            generation: 0,
            last_epoch: 0,
            reset_epoch_cutoff: 0,
            epoch: None,
            pending: Default::default(),
            accepted: 0,
            ready: Vec::new(),
            record_epoch: 0,
            record_started: false,
            record_ended: false,
            turn,
            reset_requires_evidence: false,
            reset_known_idle: false,
            reset_crossing_end: false,
            awaiting_interrupted_tail: false,
            session: None,
            decisions: Vec::new(),
        }
    }
    pub fn sync_identity(&mut self, last_epoch: u64, epoch: Option<u64>) {
        if self.last_epoch != last_epoch {
            // Input admitted after the idle observation can be running.
            if std::mem::take(&mut self.reset_known_idle) {
                self.reset_requires_evidence = true;
            }
            self.reset_crossing_end = false;
            self.turn = None;
            self.decisions.clear();
            self.last_epoch = last_epoch;
            if self.record_epoch == 0 {
                self.record_epoch = last_epoch;
            }
        }
        self.epoch = epoch;
    }
    /// A genuine debounced `Idle` proves that every epoch allocated through
    /// `last_epoch` either had its transcript turn read or never will: a local
    /// slash command (`/context`) or input a dialog swallowed takes an epoch
    /// but writes no prompt. Close the cursor there, so the next transcript
    /// prompt is stamped with the next allocated epoch instead of lagging the
    /// supervisor and being read as stale. The startup epoch and a cursor
    /// ahead of the allocator are left alone.
    pub fn close_untranscribed_epochs(&mut self, last_epoch: u64) {
        if last_epoch == 0 || self.record_epoch > last_epoch {
            return;
        }
        self.record_epoch = last_epoch;
        self.record_started = false;
        self.record_ended = true;
    }
    fn enqueue(&mut self, operation: TailerOperation) {
        // Reset is idempotent. Keep the latest unsent reset after other pending
        // operations; already-admitted resets retain their original order.
        if operation == TailerOperation::Reset {
            self.pending
                .retain(|(op, _, _)| *op != TailerOperation::Reset);
        }
        if operation != TailerOperation::Reset
            && self.pending.iter().any(|(op, _, _)| *op == operation)
        {
            return;
        }
        self.pending
            .push_back((operation, self.generation, self.epoch));
        self.pump();
    }
    fn pump(&mut self) {
        while let Some(&(op, generation, epoch)) = self.pending.front() {
            if !self.worker.try_request(op, generation, epoch) {
                break;
            }
            self.accepted += 1;
            self.pending.pop_front();
        }
    }
    pub fn request_poll(&mut self) {
        self.pump();
        if self.pending.is_empty() && !self.worker.in_flight() {
            self.enqueue(TailerOperation::Poll);
        }
    }
    pub fn definitive_turn(&self) -> Option<bool> {
        if self.accepted != 0 || !self.pending.is_empty() {
            None
        } else {
            self.turn
        }
    }
    pub fn accept(&mut self, mut result: TailerResult<SessionTailerSnapshot>) {
        self.accepted = self.accepted.saturating_sub(1);
        result.fence(self.generation);
        // Only the newest reset ends its crossing window: reads that ran
        // between an older reset and the newest one still cross the latter.
        if result.operation == TailerOperation::Reset && result.is_current(self.generation) {
            self.reset_crossing_end = false;
        }
        if result.operation == TailerOperation::Reset && !result.output.reset_preserved {
            // The ordered reset applies at the consumed read boundary. Even
            // an interrupted turn with no prompt record occupies its admitted
            // epoch, so the next prompt belongs to the following epoch. A
            // repeated reset before that tail is read keeps it awaited: the
            // first reset already cleared `record_started`.
            self.awaiting_interrupted_tail |= self.record_started;
            if let Some(epoch) = result.turn_epoch {
                self.record_epoch = self.record_epoch.max(epoch);
                self.record_ended = true;
            } else if self.record_started {
                self.record_ended = true;
            }
            self.record_started = false;
        }
        let mut records = Vec::new();
        let mut interrupted_tail = 0;
        for entry in std::mem::take(&mut result.output.entries) {
            // The interrupted turn's closing records (a rejected tool result,
            // the interrupt marker) still belong to the reset epoch: they
            // neither advance the cursor nor reach the supervisor as turn
            // edges of the input that takes over.
            if self.awaiting_interrupted_tail {
                if matches!(entry, TailerEntry::TurnStartPrompt { .. })
                    || result.output.reset_boundary == Some(records.len())
                {
                    self.awaiting_interrupted_tail = false;
                } else {
                    if matches!(entry, TailerEntry::TurnBoundary(super::TurnBoundary::End)) {
                        self.awaiting_interrupted_tail = false;
                    }
                    records.push((entry, Some(self.record_epoch)));
                    interrupted_tail = records.len();
                    continue;
                }
            }
            match &entry {
                TailerEntry::TurnStartPrompt { .. } => {
                    if self.record_started || self.record_ended {
                        self.record_epoch = self.record_epoch.saturating_add(1);
                    }
                    self.record_started = false;
                    self.record_ended = false;
                }
                TailerEntry::TurnBoundary(super::TurnBoundary::Start) => {
                    if self.record_ended {
                        self.record_epoch = self.record_epoch.saturating_add(1);
                    }
                    self.record_started = true;
                    self.record_ended = false;
                }
                TailerEntry::TurnBoundary(super::TurnBoundary::End) => {
                    self.record_started = false;
                    self.record_ended = true;
                }
                _ => {}
            }
            // Epoch zero is the supervisor's valid startup/recovery identity.
            // The transcript cursor advances only on subsequent turn evidence.
            records.push((entry, Some(self.record_epoch)));
        }
        // A read the reset was queued behind ran before the reset applied. When
        // it reads the interrupted turn to its end (the interrupt marker can
        // land before that read executes), the turn was over at the reset.
        if self.reset_crossing_end
            && !result.is_current(self.generation)
            && result.output.reset_boundary.is_none()
            && matches!(
                result.operation,
                TailerOperation::Poll | TailerOperation::Flush
            )
            && records
                .iter()
                .rev()
                .find(|(entry, _)| {
                    matches!(
                        entry,
                        TailerEntry::TurnBoundary(_) | TailerEntry::TurnStartPrompt { .. }
                    )
                })
                .is_some_and(|(entry, epoch)| {
                    matches!(entry, TailerEntry::TurnBoundary(super::TurnBoundary::End))
                        && *epoch == Some(self.reset_epoch_cutoff)
                })
        {
            self.reset_crossing_end = false;
            self.reset_known_idle = true;
            self.reset_requires_evidence = false;
        }
        // An empty read launched after admission can prove that the CLI
        // discarded an input without starting a transcript turn. A read
        // launched before admission cannot make that claim.
        let fresh_empty = result.is_current(self.generation)
            && matches!(
                result.operation,
                TailerOperation::Poll | TailerOperation::Flush
            )
            && result.turn_epoch == self.epoch
            && records.is_empty();
        // Transcript completion from an earlier turn cannot retire new input.
        if (self.epoch.is_some_and(|epoch| epoch != self.record_epoch) && !fresh_empty)
            || (!result.is_current(self.generation) && self.record_epoch <= self.reset_epoch_cutoff)
        {
            result.output.turn_in_progress = None;
            result.output.wait_decisions.clear();
        }
        if let Some(turn) = result.output.turn_in_progress {
            let boundary_evidence = records
                .iter()
                .any(|(entry, _)| matches!(entry, TailerEntry::TurnBoundary(_)));
            // Reset clears the underlying turn flag, so an empty read after
            // reset needs independent turn evidence before it proves idle.
            if turn
                || boundary_evidence
                || (!self.reset_requires_evidence
                    && (self.turn.is_some() || self.epoch.is_none() || fresh_empty))
            {
                self.turn = Some(turn);
                self.reset_known_idle = false;
                if turn || boundary_evidence {
                    self.reset_requires_evidence = false;
                }
            }
        }
        if result.output.session_id.is_some() {
            self.session = result.output.session_id.clone();
        }
        self.decisions.append(&mut result.output.wait_decisions);
        self.ready.push(ReadyRecords {
            generation: result.generation,
            entries: records,
            reset_boundary: result.output.reset_boundary,
            interrupted_tail,
        });
        self.pump();
    }
    /// Complete a fresh read for an internal supervisor observation.
    pub(crate) async fn settle_observation(&mut self) {
        self.wait_idle().await;
        self.request_poll();
        self.wait_idle().await;
    }
    /// Shutdown only: finish pending work, finalize subagents, then flush usage.
    pub async fn finish(&mut self) {
        self.wait_idle().await;
        self.enqueue(TailerOperation::FinalizeSubagents { terminal: true });
        self.wait_idle().await;
        self.enqueue(TailerOperation::Flush);
        self.wait_idle().await;
    }
    async fn wait_idle(&mut self) {
        while self.accepted != 0 || !self.pending.is_empty() {
            match self.worker.recv().await {
                Some(result) => self.accept(result),
                None => break,
            }
        }
    }
}
impl SessionTailer for AsyncSessionTailer {
    fn worker(&mut self) -> Option<&mut AsyncSessionTailer> {
        Some(self)
    }
    fn stamped_poll(&mut self, force: bool) -> Vec<(TailerEntry, Option<Option<u64>>)> {
        if force {
            self.enqueue(TailerOperation::Flush);
        }
        let mut entries = Vec::new();
        for records in std::mem::take(&mut self.ready) {
            let stale = records.generation != self.generation;
            for (index, (entry, epoch)) in records.entries.into_iter().enumerate() {
                // The reset request follows the in-flight read. Its consumed
                // records remain available for attribution. A prompt after the
                // transcript interrupt restores operational authority.
                if stale
                    && !records.reset_boundary.is_some_and(|boundary| {
                        index >= boundary
                            && epoch.is_some_and(|epoch| epoch > self.reset_epoch_cutoff)
                    })
                {
                    match entry {
                        TailerEntry::QueuedInputConsumed { text } => {
                            entries
                                .push((TailerEntry::AttributedQueuedInput { text }, Some(epoch)));
                            continue;
                        }
                        TailerEntry::TurnBoundary(_)
                        | TailerEntry::TurnStartPrompt { .. }
                        | TailerEntry::ToolActivity { .. }
                        | TailerEntry::ErrorBanner { .. } => continue,
                        _ => {}
                    }
                } else if index < records.interrupted_tail {
                    match entry {
                        TailerEntry::QueuedInputConsumed { text } => {
                            entries
                                .push((TailerEntry::AttributedQueuedInput { text }, Some(epoch)));
                            continue;
                        }
                        TailerEntry::TurnBoundary(_) => continue,
                        _ => {}
                    }
                }
                entries.push((entry, Some(epoch)));
            }
        }
        entries
    }
    fn poll(&mut self) -> Vec<TailerEntry> {
        self.stamped_poll(false)
            .into_iter()
            .map(|(entry, _)| entry)
            .collect()
    }
    fn flush(&mut self) -> Vec<TailerEntry> {
        self.stamped_poll(true)
            .into_iter()
            .map(|(entry, _)| entry)
            .collect()
    }
    fn force_finalize_subagents(&mut self, terminal: bool) -> Vec<TailerEntry> {
        self.enqueue(TailerOperation::FinalizeSubagents { terminal });
        Vec::new()
    }
    fn take_wait_decisions(&mut self) -> Vec<super::wait_observer::WaitDecision> {
        std::mem::take(&mut self.decisions)
    }
    fn session_id(&mut self) -> Option<String> {
        self.session.clone()
    }
    fn turn_in_progress(&self) -> bool {
        self.definitive_turn().unwrap_or(true)
    }
    fn reset_turn_state(&mut self) {
        self.reset_epoch_cutoff = self.epoch.unwrap_or(self.last_epoch);
        self.generation += 1;
        // Reset clears the underlying turn flag. That loses nothing when the
        // turn was already read to its end, so no new evidence is owed then.
        self.reset_known_idle = self.turn == Some(false);
        self.reset_requires_evidence = !self.reset_known_idle;
        self.reset_crossing_end = self.reset_requires_evidence;
        self.turn = None;
        self.decisions.clear();
        self.enqueue(TailerOperation::Reset);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::blocking::DelayGate;
    use std::sync::Arc;
    struct FakeTailer {
        count: usize,
        working: bool,
    }
    impl WorkerTailer for FakeTailer {
        type Output = (usize, bool);
        fn execute(&mut self, op: TailerOperation) -> Self::Output {
            match op {
                TailerOperation::Reset => {
                    self.count = 0;
                    self.working = false;
                }
                _ => self.count += 1,
            }
            (self.count, self.working)
        }
    }
    #[test]
    fn reset_fence_preserves_records_for_epoch_walk() {
        let mut result = TailerResult {
            generation: 1,
            turn_epoch: Some(7),
            operation: TailerOperation::Poll,
            output: SessionTailerSnapshot {
                entries: vec![
                    TailerEntry::TurnBoundary(super::super::TurnBoundary::End),
                    TailerEntry::AgentMessage {
                        text: "reply".into(),
                    },
                ],
                reset_boundary: None,
                reset_preserved: false,
                session_id: Some("session".into()),
                turn_in_progress: Some(false),
                wait_decisions: Vec::new(),
            },
        };
        result.fence(2);
        assert_eq!(result.turn_epoch, Some(7));
        assert_eq!(result.output.turn_in_progress, None);
        assert!(matches!(
            result.output.entries.as_slice(),
            [
                TailerEntry::TurnBoundary(_),
                TailerEntry::AgentMessage { .. }
            ]
        ));
    }
    #[tokio::test]
    async fn reset_fenced_read_attributes_each_prompt_separately() {
        struct Empty;
        impl SessionTailer for Empty {
            fn poll(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
            fn flush(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
        }
        use super::super::TurnBoundary;
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(Empty),
            BlockingExecutor::named("custom", 1),
        );
        tailer.sync_identity(1, Some(1));
        tailer.reset_turn_state();
        tailer.sync_identity(2, Some(2));
        tailer.accept(TailerResult {
            generation: 0,
            turn_epoch: Some(1),
            operation: TailerOperation::Poll,
            output: SessionTailerSnapshot {
                entries: vec![
                    TailerEntry::TurnStartPrompt { text: "old".into() },
                    TailerEntry::TurnBoundary(TurnBoundary::Start),
                    TailerEntry::AgentMessage {
                        text: "old reply".into(),
                    },
                    TailerEntry::TurnBoundary(TurnBoundary::End),
                    TailerEntry::TurnStartPrompt { text: "new".into() },
                    TailerEntry::TurnBoundary(TurnBoundary::Start),
                    TailerEntry::AgentMessage {
                        text: "new reply".into(),
                    },
                    TailerEntry::TurnBoundary(TurnBoundary::End),
                ],
                reset_boundary: None,
                reset_preserved: false,
                session_id: None,
                turn_in_progress: Some(false),
                wait_decisions: Vec::new(),
            },
        });
        let entries = tailer.stamped_poll(false);
        assert!(matches!(entries.as_slice(), [
            (TailerEntry::AgentMessage { text: first }, Some(Some(1))),
            (TailerEntry::AgentMessage { text: second }, Some(Some(2)))
        ] if first == "old reply" && second == "new reply"));
        assert_eq!(tailer.definitive_turn(), None);
    }

    #[tokio::test]
    async fn reset_before_any_prompt_preserves_next_admitted_epoch() {
        struct Prompt;
        impl SessionTailer for Prompt {
            fn poll(&mut self) -> Vec<TailerEntry> {
                vec![
                    TailerEntry::TurnStartPrompt {
                        text: "next".into(),
                    },
                    TailerEntry::TurnBoundary(super::super::TurnBoundary::Start),
                    TailerEntry::AgentMessage {
                        text: "reply".into(),
                    },
                    TailerEntry::TurnBoundary(super::super::TurnBoundary::End),
                ]
            }
            fn flush(&mut self) -> Vec<TailerEntry> {
                self.poll()
            }
        }
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(Prompt),
            BlockingExecutor::named("custom", 1),
        );
        tailer.sync_identity(1, Some(1));
        tailer.reset_turn_state();
        tailer.sync_identity(2, Some(2));
        let reset = tailer.worker.recv().await.unwrap();
        tailer.accept(reset);
        tailer.stamped_poll(false);
        tailer.request_poll();
        let poll = tailer.worker.recv().await.unwrap();
        tailer.accept(poll);
        let entries = tailer.stamped_poll(false);
        assert!(entries.iter().any(|(entry, stamp)| matches!(
            entry,
            TailerEntry::AgentMessage { .. }
        ) && *stamp == Some(Some(2))));
        assert_eq!(tailer.definitive_turn(), Some(false));
    }

    struct NoLog;
    impl SessionTailer for NoLog {
        fn poll(&mut self) -> Vec<TailerEntry> {
            Vec::new()
        }
        fn flush(&mut self) -> Vec<TailerEntry> {
            Vec::new()
        }
    }

    fn untranscribed_tailer() -> AsyncSessionTailer {
        AsyncSessionTailer::with_executor(Box::new(NoLog), BlockingExecutor::named("custom", 1))
    }

    /// Feed one whole prompt-opened transcript turn and return the stamp its
    /// prompt record carries.
    fn transcribed_turn_stamp(tailer: &mut AsyncSessionTailer) -> Option<Option<u64>> {
        use super::super::TurnBoundary;
        tailer.accept(TailerResult {
            generation: 0,
            turn_epoch: tailer.epoch,
            operation: TailerOperation::Poll,
            output: SessionTailerSnapshot {
                entries: vec![
                    TailerEntry::TurnStartPrompt {
                        text: "prompt".into(),
                    },
                    TailerEntry::TurnBoundary(TurnBoundary::Start),
                    TailerEntry::AgentMessage {
                        text: "reply".into(),
                    },
                    TailerEntry::TurnBoundary(TurnBoundary::End),
                ],
                reset_boundary: None,
                reset_preserved: false,
                session_id: None,
                turn_in_progress: Some(false),
                wait_decisions: Vec::new(),
            },
        });
        tailer
            .stamped_poll(false)
            .into_iter()
            .find(|(entry, _)| matches!(entry, TailerEntry::TurnStartPrompt { .. }))
            .map(|(_, stamp)| stamp)
            .expect("the turn's prompt record")
    }

    #[tokio::test]
    async fn idle_closes_a_lagging_cursor_past_an_untranscribed_epoch() {
        let mut tailer = untranscribed_tailer();
        tailer.sync_identity(1, Some(1));
        assert_eq!(transcribed_turn_stamp(&mut tailer), Some(Some(1)));
        // A local slash command takes epoch 2 and writes no transcript turn.
        tailer.sync_identity(2, Some(2));
        tailer.close_untranscribed_epochs(2);
        tailer.sync_identity(3, Some(3));
        assert_eq!(transcribed_turn_stamp(&mut tailer), Some(Some(3)));
    }

    #[tokio::test]
    async fn idle_closes_the_open_first_epoch_a_local_command_took() {
        let mut tailer = untranscribed_tailer();
        // Startup puts the cursor on the first epoch, neither started nor
        // ended; the local command that took it never opens it.
        tailer.sync_identity(1, Some(1));
        tailer.close_untranscribed_epochs(1);
        tailer.sync_identity(2, Some(2));
        assert_eq!(transcribed_turn_stamp(&mut tailer), Some(Some(2)));
    }

    #[tokio::test]
    async fn idle_after_a_transcribed_turn_leaves_the_cursor_in_step() {
        let mut tailer = untranscribed_tailer();
        tailer.sync_identity(1, Some(1));
        assert_eq!(transcribed_turn_stamp(&mut tailer), Some(Some(1)));
        tailer.close_untranscribed_epochs(1);
        tailer.sync_identity(2, Some(2));
        assert_eq!(transcribed_turn_stamp(&mut tailer), Some(Some(2)));
    }

    #[tokio::test]
    async fn idle_never_moves_a_cursor_back_or_closes_the_startup_epoch() {
        let mut ahead = untranscribed_tailer();
        ahead.sync_identity(1, Some(1));
        assert_eq!(transcribed_turn_stamp(&mut ahead), Some(Some(1)));
        // A turn nobody submitted through the runtime (a harness
        // notification) moves the cursor past the allocator.
        ahead.sync_identity(1, None);
        assert_eq!(transcribed_turn_stamp(&mut ahead), Some(Some(2)));
        ahead.close_untranscribed_epochs(1);
        assert_eq!(transcribed_turn_stamp(&mut ahead), Some(Some(3)));

        let mut startup = untranscribed_tailer();
        startup.close_untranscribed_epochs(0);
        startup.sync_identity(1, Some(1));
        assert_eq!(transcribed_turn_stamp(&mut startup), Some(Some(1)));
    }

    #[tokio::test]
    async fn empty_post_reset_poll_cannot_complete_a_new_epoch() {
        struct Empty;
        impl SessionTailer for Empty {
            fn poll(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
            fn flush(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
        }
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(Empty),
            BlockingExecutor::named("custom", 1),
        );
        tailer.sync_identity(1, Some(1));
        tailer.reset_turn_state();
        let reset = tailer.worker.recv().await.unwrap();
        tailer.accept(reset);
        tailer.stamped_poll(false);
        tailer.request_poll();
        let result = tailer.worker.recv().await.unwrap();
        tailer.accept(result);
        assert_eq!(tailer.definitive_turn(), None);
    }
    #[tokio::test]
    async fn fresh_empty_poll_proves_unclaimed_input_idle() {
        struct Empty;
        impl SessionTailer for Empty {
            fn poll(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
            fn flush(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
        }
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(Empty),
            BlockingExecutor::named("custom", 1),
        );
        tailer.request_poll();
        tailer.sync_identity(1, Some(1));
        let old = tailer.worker.recv().await.unwrap();
        tailer.accept(old);
        assert_eq!(
            tailer.definitive_turn(),
            None,
            "pre-admission read cannot prove idle"
        );
        tailer.stamped_poll(false);
        tailer.request_poll();
        let fresh = tailer.worker.recv().await.unwrap();
        tailer.accept(fresh);
        assert_eq!(tailer.definitive_turn(), Some(false));
        // Another admitted input can disappear without advancing the transcript cursor.
        tailer.sync_identity(2, Some(2));
        tailer.request_poll();
        let fresh = tailer.worker.recv().await.unwrap();
        tailer.accept(fresh);
        assert_eq!(tailer.definitive_turn(), Some(false));
    }

    #[tokio::test]
    async fn current_start_restores_idle_authority_after_reset() {
        struct Empty;
        impl SessionTailer for Empty {
            fn poll(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
            fn flush(&mut self) -> Vec<TailerEntry> {
                Vec::new()
            }
        }
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(Empty),
            BlockingExecutor::named("custom", 1),
        );
        tailer.sync_identity(1, Some(1));
        tailer.reset_turn_state();
        let reset = tailer.worker.recv().await.unwrap();
        tailer.accept(reset);
        tailer.stamped_poll(false);
        tailer.sync_identity(2, Some(2));
        tailer.accept(TailerResult {
            generation: tailer.generation,
            turn_epoch: Some(2),
            operation: TailerOperation::Poll,
            output: SessionTailerSnapshot {
                entries: vec![
                    TailerEntry::TurnStartPrompt {
                        text: "unrelated".into(),
                    },
                    TailerEntry::TurnBoundary(super::super::TurnBoundary::Start),
                ],
                reset_boundary: None,
                reset_preserved: false,
                session_id: None,
                turn_in_progress: Some(false),
                wait_decisions: Vec::new(),
            },
        });
        assert_eq!(tailer.definitive_turn(), Some(false));
        tailer.sync_identity(3, Some(3));
        tailer.request_poll();
        let result = tailer.worker.recv().await.unwrap();
        tailer.accept(result);
        assert_eq!(tailer.definitive_turn(), Some(false));
    }

    /// A live Claude session interrupted mid-tool with a prompt queued behind
    /// the tool: rejected tool result, interrupt marker, then the queued
    /// prompt's own turn.
    const MID_TOOL_INTERRUPT_QUEUED: &str =
        include_str!("../../tests/fixtures/claude_mid_tool_interrupt_queued.jsonl.txt");

    fn claude_fixture_tailer() -> (tempfile::TempDir, std::path::PathBuf, AsyncSessionTailer) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(&path, "").unwrap();
        let tailer = AsyncSessionTailer::with_executor(
            Box::new(super::super::claude_jsonl::ClaudeJsonlTailer::from_test_file(path.clone())),
            BlockingExecutor::named("custom", 1),
        );
        (dir, path, tailer)
    }

    async fn read_through(
        tailer: &mut AsyncSessionTailer,
        path: &std::path::Path,
        lines: &[&str],
    ) -> Vec<(TailerEntry, Option<Option<u64>>)> {
        std::fs::write(
            path,
            lines
                .iter()
                .map(|line| format!("{line}\n"))
                .collect::<String>(),
        )
        .unwrap();
        tailer.enqueue(TailerOperation::Flush);
        tailer.wait_idle().await;
        tailer.stamped_poll(false)
    }

    #[tokio::test]
    async fn interrupted_turn_tail_does_not_strand_the_queued_prompt_turn() {
        use super::super::TurnBoundary;
        let lines: Vec<&str> = MID_TOOL_INTERRUPT_QUEUED.lines().collect();
        // Every read split up to the rejected tool result can precede the ESC.
        for read_before_interrupt in 2..=5 {
            let (_dir, path, mut tailer) = claude_fixture_tailer();
            tailer.sync_identity(1, Some(1));
            read_through(&mut tailer, &path, &lines[..read_before_interrupt]).await;
            // Supervisor interrupt: reset, retire epoch 1, activate the queued input.
            tailer.reset_turn_state();
            tailer.sync_identity(2, Some(2));
            let entries = read_through(&mut tailer, &path, &lines).await;
            let prompt = entries
                .iter()
                .position(|(entry, _)| {
                    matches!(entry, TailerEntry::TurnStartPrompt { text } if text.contains("BANANA"))
                })
                .unwrap_or_else(|| panic!("split {read_before_interrupt}: {entries:?}"));
            assert_eq!(
                entries[prompt].1,
                Some(Some(2)),
                "split {read_before_interrupt}"
            );
            assert!(
                !entries[..prompt]
                    .iter()
                    .any(|(entry, _)| matches!(entry, TailerEntry::TurnBoundary(_))),
                "split {read_before_interrupt}: interrupted tail leaked a turn edge: {entries:?}"
            );
            assert!(
                matches!(
                    entries[prompt + 1],
                    (
                        TailerEntry::TurnBoundary(TurnBoundary::Start),
                        Some(Some(2))
                    )
                ),
                "split {read_before_interrupt}: {entries:?}"
            );
            assert!(entries.iter().any(|(entry, stamp)| matches!(
                entry,
                TailerEntry::AgentMessage { text } if text == "BANANA"
            ) && *stamp == Some(Some(2))));
            assert_eq!(
                tailer.definitive_turn(),
                Some(false),
                "split {read_before_interrupt}"
            );
        }
    }

    /// Recorded lines from a UI interrupt: the turn's last
    /// `tool_result` is read before the reset, then Claude streams and ESC
    /// lands, writing a plain marker. Nothing is queued behind it.
    const PLAIN_INTERRUPT_TURN: [&str; 4] = [
        r#"{"type":"user","isSidechain":false,"message":{"role":"user","content":"look into the race"}}"#,
        r#"{"type":"assistant","isSidechain":false,"message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","id":"toolu_1","input":{"command":"sed -n 1,9p f"}}],"stop_reason":"tool_use","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#,
        r#"{"type":"user","isSidechain":false,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"this.getMaxScrollOffset = () => 0;"}]}}"#,
        r#"{"type":"api-request","timestamp":"2026-11-21T12:25:23.510Z"}"#,
    ];
    const PLAIN_INTERRUPT_MARKER: &str = r#"{"type":"user","isSidechain":false,"interruptedMessageId":"msg_1","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;

    async fn settle_reset(tailer: &mut AsyncSessionTailer) {
        tailer.reset_turn_state();
        tailer.wait_idle().await;
    }

    async fn plain_interrupt_after_read_tool_result(resets: usize) {
        let (_dir, path, mut tailer) = claude_fixture_tailer();
        tailer.sync_identity(1, Some(1));
        read_through(&mut tailer, &path, &PLAIN_INTERRUPT_TURN).await;
        assert_eq!(tailer.definitive_turn(), Some(true));
        for _ in 0..resets {
            settle_reset(&mut tailer).await;
        }
        // Supervisor interrupt: epoch 1 retired, nothing queued.
        tailer.sync_identity(1, None);
        let mut lines = PLAIN_INTERRUPT_TURN.to_vec();
        lines.push(PLAIN_INTERRUPT_MARKER);
        let entries = read_through(&mut tailer, &path, &lines).await;
        assert!(
            !entries
                .iter()
                .any(|(entry, _)| matches!(entry, TailerEntry::TurnBoundary(_))),
            "{resets} reset(s): the interrupted turn's End is evidence only: {entries:?}"
        );
        assert_eq!(
            tailer.definitive_turn(),
            Some(false),
            "{resets} reset(s): the marker proves the interrupted turn over"
        );
    }

    #[tokio::test]
    async fn plain_interrupt_after_read_tool_result_proves_idle() {
        plain_interrupt_after_read_tool_result(1).await;
    }

    #[tokio::test]
    async fn repeated_resets_before_plain_interrupt_marker_keep_end_evidence_only() {
        plain_interrupt_after_read_tool_result(2).await;
    }

    /// A second interrupt queued behind a read that itself reads the first
    /// interrupt's marker: worker order Reset 1, Flush (marker, `End`),
    /// Reset 2. The stale Reset 1 result must not cancel the newest reset's
    /// claim on that crossing `End`.
    #[tokio::test]
    async fn read_between_two_resets_with_the_marker_proves_idle() {
        let (_dir, path, mut tailer) = claude_fixture_tailer();
        tailer.sync_identity(1, Some(1));
        read_through(&mut tailer, &path, &PLAIN_INTERRUPT_TURN).await;
        tailer.reset_turn_state();
        tailer.sync_identity(1, None);
        let mut lines = PLAIN_INTERRUPT_TURN.to_vec();
        lines.push(PLAIN_INTERRUPT_MARKER);
        std::fs::write(
            &path,
            lines
                .iter()
                .map(|line| format!("{line}\n"))
                .collect::<String>(),
        )
        .unwrap();
        tailer.enqueue(TailerOperation::Flush);
        tailer.reset_turn_state();
        tailer.wait_idle().await;
        let entries = tailer.stamped_poll(false);
        assert!(
            !entries
                .iter()
                .any(|(entry, _)| matches!(entry, TailerEntry::TurnBoundary(_))),
            "{entries:?}"
        );
        tailer.enqueue(TailerOperation::Flush);
        tailer.wait_idle().await;
        assert_eq!(tailer.definitive_turn(), Some(false));
    }

    #[tokio::test]
    async fn idle_reset_emits_no_interruption_end() {
        let (_dir, path, mut tailer) = claude_fixture_tailer();
        tailer.sync_identity(1, Some(1));
        let mut lines = PLAIN_INTERRUPT_TURN.to_vec();
        lines.push(PLAIN_INTERRUPT_MARKER);
        read_through(&mut tailer, &path, &lines).await;
        tailer.sync_identity(1, None);
        assert_eq!(tailer.definitive_turn(), Some(false));
        // ESC on the idle agent: no open turn, so no End is owed or emitted.
        settle_reset(&mut tailer).await;
        lines.push(PLAIN_INTERRUPT_MARKER);
        let entries = read_through(&mut tailer, &path, &lines).await;
        assert!(
            !entries
                .iter()
                .any(|(entry, _)| matches!(entry, TailerEntry::TurnBoundary(_))),
            "{entries:?}"
        );
        assert_eq!(tailer.definitive_turn(), Some(false));
    }

    #[tokio::test]
    async fn reset_after_a_read_turn_end_keeps_idle_provable() {
        let lines: Vec<&str> = MID_TOOL_INTERRUPT_QUEUED.lines().collect();
        let (_dir, path, mut tailer) = claude_fixture_tailer();
        tailer.sync_identity(1, Some(1));
        read_through(&mut tailer, &path, &lines[..2]).await;
        tailer.reset_turn_state();
        tailer.sync_identity(2, Some(2));
        read_through(&mut tailer, &path, &lines).await;
        // The queued prompt's End retired its epoch.
        tailer.sync_identity(2, None);
        assert_eq!(tailer.definitive_turn(), Some(false));
        // ESC on the idle agent.
        tailer.reset_turn_state();
        read_through(&mut tailer, &path, &lines).await;
        assert_eq!(tailer.definitive_turn(), Some(false));
        // Input admitted before the next read can be running; idle is unproven.
        tailer.reset_turn_state();
        tailer.sync_identity(3, Some(3));
        tailer.enqueue(TailerOperation::Poll);
        tailer.wait_idle().await;
        assert_eq!(tailer.definitive_turn(), None);
    }

    /// The interrupted turn's `End` read by the poll the reset was queued
    /// behind: the interrupt marker landed before that read executed.
    fn crossing_end_read(generation: u64) -> TailerResult<SessionTailerSnapshot> {
        TailerResult {
            generation,
            turn_epoch: Some(1),
            operation: TailerOperation::Poll,
            output: SessionTailerSnapshot {
                entries: vec![TailerEntry::TurnBoundary(super::super::TurnBoundary::End)],
                reset_boundary: None,
                reset_preserved: false,
                session_id: None,
                turn_in_progress: Some(false),
                wait_decisions: Vec::new(),
            },
        }
    }

    struct EmptyTailer;
    impl SessionTailer for EmptyTailer {
        fn poll(&mut self) -> Vec<TailerEntry> {
            Vec::new()
        }
        fn flush(&mut self) -> Vec<TailerEntry> {
            Vec::new()
        }
    }

    async fn settle_reset_then_poll(tailer: &mut AsyncSessionTailer) {
        let reset = tailer.worker.recv().await.unwrap();
        tailer.accept(reset);
        tailer.stamped_poll(false);
        tailer.request_poll();
        let poll = tailer.worker.recv().await.unwrap();
        tailer.accept(poll);
    }

    #[tokio::test]
    async fn read_crossing_the_reset_with_the_interrupted_end_proves_idle() {
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(EmptyTailer),
            BlockingExecutor::named("custom", 1),
        );
        tailer.sync_identity(1, Some(1));
        let crossing_generation = tailer.generation;
        // Supervisor interrupt: reset mid-turn, retire epoch 1.
        tailer.reset_turn_state();
        tailer.sync_identity(1, None);
        tailer.accept(crossing_end_read(crossing_generation));
        assert!(
            !tailer
                .stamped_poll(false)
                .iter()
                .any(|(entry, _)| matches!(entry, TailerEntry::TurnBoundary(_))),
            "a fenced read still hands no turn edge to the supervisor"
        );
        settle_reset_then_poll(&mut tailer).await;
        assert_eq!(tailer.definitive_turn(), Some(false));
    }

    #[tokio::test]
    async fn crossing_end_cannot_prove_input_admitted_after_the_reset_idle() {
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(EmptyTailer),
            BlockingExecutor::named("custom", 1),
        );
        tailer.sync_identity(1, Some(1));
        let crossing_generation = tailer.generation;
        tailer.reset_turn_state();
        tailer.sync_identity(2, Some(2));
        tailer.accept(crossing_end_read(crossing_generation));
        tailer.stamped_poll(false);
        settle_reset_then_poll(&mut tailer).await;
        assert_eq!(tailer.definitive_turn(), None);
    }

    #[tokio::test]
    async fn bounded_poll_and_ordered_reset_keep_launch_identity() {
        let gate = Arc::new(DelayGate::default());
        let executor = BlockingExecutor::named("custom", 1).with_gate(gate.clone());
        let mut worker = TailerWorker::with_executor(
            FakeTailer {
                count: 0,
                working: true,
            },
            executor,
        );
        assert!(worker.try_request(TailerOperation::Poll, 1, Some(7)));
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        assert!(!worker.try_request(TailerOperation::Poll, 1, Some(7)));
        let accepted: Vec<_> = (2..=9)
            .map(|generation| worker.try_request(TailerOperation::Reset, generation, None))
            .collect();
        let overflow = worker.try_request(TailerOperation::Reset, 10, None);
        gate.release();
        assert!(accepted.into_iter().all(|accepted| accepted));
        assert!(!overflow);
        let first = worker.recv().await.unwrap();
        assert_eq!(first.output, (1, true));
        assert_eq!(first.turn_epoch, Some(7));
        assert!(!first.is_current(2));
        for generation in 2..=9 {
            let reset = worker.recv().await.unwrap();
            assert_eq!(reset.output, (0, false));
            assert!(reset.is_current(generation));
        }
        assert!(worker.try_request(TailerOperation::Poll, 10, Some(8)));
        let next = worker.recv().await.unwrap();
        assert_eq!(next.output, (1, false));
        assert_eq!(next.turn_epoch, Some(8));
    }
}
