use crate::timing::{DeadlineCommand, LOCAL_GIT_TIMEOUT};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tracing::Instrument;

use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::interval;

use crate::adapter::wait_observer::WaitDecision;
use crate::adapter::{
    Adapter, ComposerGeometry, ComposerState, DialogHandler, InterruptMethod, StopMethod,
};
use crate::detector::StateDetector;
use crate::docker::DockerClaim;
use crate::engine::exit_status::exit_code_and_signal;
use crate::engine::messages::{
    background_tasks_nudge, NATIVE_WAIT_CORRECTION, RECOVERY_CONTINUE_NUDGE,
};
use crate::engine::process_tree::children_with_cmdline;
use crate::engine::SignalSender;
use crate::mcp_proxy::McpProxyClaim;
use crate::pty::PtySession;
use crate::types::{
    AgentError, AgentErrorKind, AgentId, AgentRecord, AgentState, DeliveryDisposition,
    DeliveryDispositionEntry, ExitReason, FeedbackRequest, QuestionAnswer, RuntimeFailureCause,
    RuntimeFailureScope, RuntimeOperation, Signal, UserQuestion, WorkingActivity,
    MAX_DELIVERY_DISPOSITIONS,
};
use crate::worktree::is_internal_path;
use crate::worktree::monitor::WorktreeMonitor;

#[derive(Debug)]
pub enum SupervisorMsg {
    /// Internal observation after a complete tick and its ordered publications.
    /// This command has no control-plane wire representation.
    ObserveTick {
        reply: oneshot::Sender<SupervisorObservation>,
    },
    Input {
        text: String,
        /// Opaque id from the control plane's UserChat event. Echoed back in
        /// `Signal::InputSent` so the control plane can correlate delivery.
        triggering_event_id: Option<String>,
        /// Delivery-attempt correlation id — see `Command::SendInput`.
        /// `Some` only for a tagged outbox delivery; every other top-level
        /// prompt writer in this file (native-wait corrections, Compact,
        /// api-error auto-resume, the background nudge, raw
        /// keystrokes) is untagged.
        delivery_attempt_id: Option<String>,
    },
    CancelQueuedInput {
        delivery_attempt_id: String,
        spawn_incarnation_id: uuid::Uuid,
    },
    Interrupt {
        expected_spawn_incarnation_id: Option<uuid::Uuid>,
        expected_turn_epoch: Option<u64>,
        reply: oneshot::Sender<std::result::Result<InterruptResult, String>>,
    },
    Compact {
        reply: oneshot::Sender<std::result::Result<CompactResult, String>>,
    },
    Stop {
        reason: Option<String>,
    },
    ProvideAnswers(Vec<QuestionAnswer>),
    ProvideFeedback {
        option: String,
        reply: oneshot::Sender<std::result::Result<(), String>>,
    },
    RawInput(Vec<u8>),
    Resize {
        rows: u16,
        cols: u16,
    },
    PtyStreamAdd(String),
    PtyStreamRemove(String),
    /// No viewer owns this PTY any more. See `Command::PtyStreamStopAll`.
    PtyStreamStopAll,
}

#[derive(Debug, Clone)]
pub struct SupervisorObservation {
    pub screen: String,
    pub detector_idle: bool,
    pub mcp_evidence: Option<crate::adapter::mcp_readiness::ToolsServed>,
    pub mcp_deadline: Option<Instant>,
    pub shell_withholds_idle: bool,
    pub idle_decision_due: bool,
    pub backstop_window_elapsed: bool,
    pub nudge_decision: Option<bool>,
    pub recovery: Option<RecoveryObservation>,
}

#[derive(Debug, Clone)]
pub struct RecoveryObservation {
    pub human_touched: bool,
    pub terminal_settled: bool,
    pub may_submit: bool,
    pub heartbeat_emitted: bool,
}

/// One `submit_result` flush request. The supervisor answers it once a git
/// observation that STARTED after the request has published its signals, with
/// the outbox ordinal all of them sit below (`SignalSender::barrier`). `None`
/// means no durable store is installed. A dropped sender means the agent has
/// no git monitor to flush, or is gone.
pub struct RepositoryFlushReply {
    reply: oneshot::Sender<Option<u64>>,
    progress: Arc<FlushProgress>,
}

/// When a flush request reached each supervisor stage. The engine keeps a
/// clone, so it can report how far a refused flush got.
#[derive(Debug, Default)]
pub struct FlushProgress {
    /// The first observation the request rode was spawned. A failed commit
    /// poll leaves the request for the next observation; stamps keep the first.
    pub observation_started: OnceLock<Instant>,
    /// That observation's result reached the supervisor.
    pub observation_finished: OnceLock<Instant>,
    /// The publication barrier behind its signals returned.
    pub barrier_reached: OnceLock<Instant>,
}

impl RepositoryFlushReply {
    pub fn new(reply: oneshot::Sender<Option<u64>>) -> (Self, Arc<FlushProgress>) {
        let progress = Arc::new(FlushProgress::default());
        (
            Self {
                reply,
                progress: progress.clone(),
            },
            progress,
        )
    }
    pub(crate) fn observation_started(&self) {
        let _ = self.progress.observation_started.set(Instant::now());
    }
    pub(crate) fn observation_finished(&self) {
        let _ = self.progress.observation_finished.set(Instant::now());
    }
    /// Stamp the barrier and send the ordinal.
    pub fn answer(self, through: Option<u64>) {
        let _ = self.progress.barrier_reached.set(Instant::now());
        let _ = self.reply.send(through);
    }
}

/// Answer flush waiters with a barrier taken on `publisher`, the same ordered
/// publisher that sent the observation's signals. Spawned so a slow disk
/// cannot stall the supervisor loop; the barrier is enqueued after those
/// signals either way.
pub(crate) fn answer_repository_flush(
    publisher: &SignalSender,
    waiters: Vec<RepositoryFlushReply>,
) {
    if waiters.is_empty() {
        return;
    }
    let publisher = publisher.clone();
    tokio::spawn(
        async move {
            let through = publisher.barrier().await;
            for waiter in waiters {
                waiter.answer(through);
            }
        }
        .instrument(tracing::Span::current()),
    );
}

/// The next flush request, or never when this supervisor has no channel.
pub(crate) async fn next_repository_flush(
    rx: &mut Option<mpsc::UnboundedReceiver<RepositoryFlushReply>>,
) -> Option<RepositoryFlushReply> {
    match rx {
        Some(rx) => rx.recv().await,
        None => std::future::pending().await,
    }
}

/// What happened to a `CompactAgent` command. `Queued` is not a failure: the
/// agent was mid-turn, and the CLI runs the compaction once the turn ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactResult {
    Applied,
    Queued,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InterruptResult {
    Applied,
    NoActiveTurn,
    IncarnationMismatch,
    TurnMismatch,
}

/// Validate a conditional interrupt against the supervisor's live record at
/// the last possible moment. Manual interrupts omit both expected fields and
/// remain unconditional.
pub fn validate_interrupt(
    record: &AgentRecord,
    expected_spawn_incarnation_id: Option<uuid::Uuid>,
    expected_turn_epoch: Option<u64>,
) -> std::result::Result<(), InterruptResult> {
    if expected_spawn_incarnation_id.is_none() && expected_turn_epoch.is_none() {
        return Ok(());
    }
    if record.spawn_incarnation_id != expected_spawn_incarnation_id {
        return Err(InterruptResult::IncarnationMismatch);
    }
    let Some(active_epoch) = record.turn_epoch else {
        return Err(InterruptResult::NoActiveTurn);
    };
    if Some(active_epoch) != expected_turn_epoch {
        return Err(InterruptResult::TurnMismatch);
    }
    Ok(())
}

/// Supervisor-local turn-epoch bookkeeping for one spawn incarnation.
///
/// `counter` is the monotonic allocator, `queued` counts top-level prompts
/// written while a turn was already live, and `started` records whether the
/// LIVE epoch's turn has been observed to begin (a `TurnBoundary::Start` from
/// the session tailer). `started` is what lets a boundary `End` finish only
/// the epoch whose turn actually started: prompt writes and tailer boundaries
/// arrive on independent `select!` arms, so an `End` from the previous turn
/// can reach the supervisor after a new prompt has already allocated its
/// epoch. Clearing that epoch would strand the new turn with no epoch at all
/// and answer its conditional interrupt with `NoActiveTurn`.
#[derive(Debug, Default)]
struct TurnEpochState {
    counter: u64,
    queued: usize,
    started: bool,
}

impl TurnEpochState {
    fn activate(&mut self, status_tx: &watch::Sender<AgentRecord>) -> u64 {
        self.counter = self.counter.saturating_add(1);
        self.started = false;
        let epoch = self.counter;
        status_tx.send_modify(|record| {
            record.turn_epoch = Some(epoch);
            record.last_turn_epoch = epoch;
        });
        epoch
    }

    /// Retire the live epoch whatever its turn was doing. Used by the paths
    /// that are themselves proof the turn is over: debounced `Idle` and a
    /// successful `Interrupt`.
    fn finish(&mut self, status_tx: &watch::Sender<AgentRecord>) {
        self.started = false;
        status_tx.send_modify(|record| record.turn_epoch = None);
    }

    /// Retire the live epoch only if its turn was seen to start. The
    /// `TurnBoundary::End` path — an `End` for a turn whose epoch was already
    /// retired (by `Idle`, by `Interrupt`, or by losing the race to a freshly
    /// allocated one) must leave the live epoch alone.
    fn finish_started_turn(&mut self, status_tx: &watch::Sender<AgentRecord>) {
        if !self.started {
            return;
        }
        self.finish(status_tx);
    }

    /// A top-level prompt was written. Provider-native queueing (notably
    /// Claude) does not allocate an epoch until the input takes over.
    fn note_top_level_input(&mut self, status_tx: &watch::Sender<AgentRecord>) {
        if status_tx.borrow().turn_epoch.is_some() {
            self.queued = self.queued.saturating_add(1);
        } else {
            self.activate(status_tx);
        }
    }

    /// A queued top-level prompt was absorbed into the turn that was already
    /// running instead of starting one of its own. It will never produce the
    /// `Start` that would have claimed its slot, so give the slot back.
    fn note_queued_turn_absorbed(&mut self) {
        self.queued = self.queued.saturating_sub(1);
    }

    /// The newest allocated prompt is proven never to run: give back its
    /// queued slot, or retire its epoch while no turn has started under it.
    /// The counter stays monotonic, so a later prompt never reuses the epoch.
    fn release_newest_slot(&mut self, status_tx: &watch::Sender<AgentRecord>) {
        if self.queued > 0 {
            self.queued -= 1;
        } else if !self.started && status_tx.borrow().turn_epoch.is_some() {
            self.finish(status_tx);
        }
    }

    /// Debounced `Idle` proves the CLI's input queue is empty: anything still
    /// counted here is stale, by the same argument that justifies the orphan
    /// reap next to the call site.
    fn clear_queued_turns(&mut self) {
        self.queued = 0;
    }

    fn activate_next_queued_turn(&mut self, status_tx: &watch::Sender<AgentRecord>) -> bool {
        if status_tx.borrow().turn_epoch.is_none() && self.queued > 0 {
            self.queued -= 1;
            self.activate(status_tx);
            true
        } else {
            false
        }
    }

    /// The session tailer observed a turn begin. Allocates the queued turn's
    /// epoch (returning true when it did) — a rollover faster than the ~4s
    /// idle debounce has no Working transition to hang allocation off, so
    /// without this the new turn would run under the previous turn's epoch —
    /// and marks the live epoch as started either way.
    fn note_turn_started(&mut self, status_tx: &watch::Sender<AgentRecord>) -> bool {
        let activated = self.activate_next_queued_turn(status_tx);
        self.started = true;
        activated
    }
}

/// One written top-level prompt, awaiting the evidence that the CLI ran it.
///
/// `id` is `Some` only for a `SendInput` that carried a `delivery_attempt_id`;
/// untagged writers still occupy a slot so `pop_delivery_start` pops the right
/// entry for the right `Start`. `text` is what was written, which is how a
/// prompt absorbed into a running turn is recognised: that path has no turn
/// edge to count against, only the CLI's own record of the prompt.
#[derive(Debug, Clone)]
struct DeliveryEntry {
    id: Option<String>,
    text: String,
    phase: DeliveryPhase,
    /// When this prompt was written, for the drop warning: an entry that waited
    /// four minutes and one that waited two seconds are different failures.
    queued_at: Instant,
    /// Set when a force-idle backstop retained this entry past an `Idle` it had
    /// no evidence for. Purely diagnostic: it rides into the drop warning so an
    /// operator reading "reaped as dropped" can tell an entry that outlived a
    /// backstop from one that was simply never claimed. The retention itself is
    /// `turn_state_forced`'s doing, not this flag's.
    quarantined: bool,
    /// `Some(triggering_event_id)` while this prompt's `InputSent` is owed.
    /// Reported when a turn takes the prompt in (a `Start` claim or queued
    /// consumption), never at composer confirmation: text waiting in the
    /// CLI's native queue is still pending. `None` once reported, for a
    /// replay reported at its first intake, and for writers that report at
    /// the write.
    input_signal: Option<Option<String>>,
    /// `Some(triggering_event_id)` for a redelivery. The turn it opens owns
    /// it until model output answers it.
    replay_trigger: Option<Option<String>>,
}

impl DeliveryEntry {
    /// The `InputSent` payload this entry still owes, if any.
    fn owed_input(&self) -> Option<(String, Option<String>)> {
        self.input_signal
            .clone()
            .map(|triggering_event_id| (self.text.clone(), triggering_event_id))
    }

    /// A written prompt the session log shows taken in, whose turn slot no
    /// Enter of ours holds: that proof allocates the slot.
    fn needs_turn_slot(
        &self,
        turn_epochs: &TurnEpochState,
        status_tx: &watch::Sender<AgentRecord>,
    ) -> bool {
        matches!(&self.phase, DeliveryPhase::WrittenUnconfirmed { recovery, .. }
            if !recovery.holds_turn(turn_epochs, status_tx))
    }
}

/// Without a session log nothing can observe a turn taking the prompt in, so
/// the write itself is the report.
async fn report_unobservable_intake(
    intake_observable: bool,
    entry: Option<&mut DeliveryEntry>,
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    status_tx: &watch::Sender<AgentRecord>,
) {
    if intake_observable {
        return;
    }
    let Some(entry) = entry else {
        return;
    };
    let Some(triggering_event_id) = entry.input_signal.take() else {
        return;
    };
    let _ = signal_tx
        .send(Signal::InputSent {
            agent_id: agent_id.clone(),
            execution_generation,
            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
            turn_epoch: Some(crate::engine::signal_identity(status_tx).1),
            text: entry.text.clone(),
            timestamp: SystemTime::now(),
            triggering_event_id,
        })
        .await;
}

/// One input the CLI took into a turn, kept for redelivery until model output
/// answers it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ReplayInput {
    text: String,
    triggering_event_id: Option<String>,
    /// `Some` only for an attributed consumption, whose delivery is still
    /// unresolved: the replay's own turn resolves it. A live consumption
    /// already resolved its id.
    delivery_attempt_id: Option<String>,
    /// A redelivery that opened its own turn. Only an interrupt owes it
    /// again: a turn that ends on its own has run it.
    owns_turn: bool,
}

/// Inputs Claude took into a running turn from its native queue that no model
/// output has answered yet. An interrupt landing in that window leaves them
/// in history only, so they are redelivered once the interrupted turn is over.
#[derive(Debug, Default)]
struct ClaudeReplay {
    // A rendered response can end in an exact copy of the survey chrome.
    quoted_survey: Option<String>,
    unanswered: Vec<ReplayInput>,
    /// Owed redelivery, moved to the front of the composer queue by the main
    /// loop.
    due: Vec<ReplayInput>,
    /// A successful interrupt reset the tailer, so the interrupted turn yields
    /// no `End`. The next `Start` or debounced `Idle` marks it over.
    interrupted: bool,
}

impl ClaudeReplay {
    fn make_due(&mut self) {
        self.interrupted = false;
        self.due.append(&mut self.unanswered);
    }
}

/// Input the supervisor starts as the next turn on its own: an entry waiting
/// for the composer, a due redelivery, or what an interrupted turn took in
/// unanswered, which the turn's debounced `Idle` makes due.
fn claude_next_turn_owed(
    awaiting: &VecDeque<AwaitingComposerInput>,
    replay: &ClaudeReplay,
) -> bool {
    !awaiting.is_empty()
        || !replay.due.is_empty()
        || (replay.interrupted && !replay.unanswered.is_empty())
}

#[derive(Debug, Clone)]
enum DeliveryPhase {
    WrittenUnconfirmed {
        owned_composer_rendering: Option<String>,
        /// Set once a human keystroke reached the PTY after this text was
        /// written. The screen may now hold their edit rather than our write,
        /// and an edit at a wrap point is invisible — so this entry is never
        /// submitted by automatic recovery, only reported.
        human_touched: bool,
        recovery: DeliveryRecovery,
    },
    SubmittedAwaitingTurn,
}

const DELIVERY_RECOVERY_BUDGET: Duration = Duration::from_secs(30);
const DELIVERY_ENTER_RETRY_BUDGET: Duration = Duration::from_secs(5);
const DELIVERY_RETRY_TICK: Duration = Duration::from_millis(200);

#[derive(Debug, Clone)]
struct DeliveryRecovery {
    deadline: Instant,
    retry_started: Option<Instant>,
    last_enter: Option<Instant>,
    enter_sent: bool,
    /// This entry's Enter has allocated its turn epoch.
    turn_noted: bool,
    terminal_settled_at_write: bool,
    failure_reported: bool,
}

impl DeliveryRecovery {
    /// Whether the turn slot this entry's Enter allocated still stands: the
    /// live epoch or a queued slot. The entry owns the composer, so no later
    /// prompt allocates after it, and its slot is gone exactly when nothing is
    /// live or queued — what a debounced `Idle`, or an interrupt of its
    /// unstarted epoch, leaves behind.
    fn holds_turn(
        &self,
        turn_epochs: &TurnEpochState,
        status_tx: &watch::Sender<AgentRecord>,
    ) -> bool {
        self.turn_noted && (status_tx.borrow().turn_epoch.is_some() || turn_epochs.queued > 0)
    }

    fn new(now: Instant) -> Self {
        Self {
            deadline: now + DELIVERY_RECOVERY_BUDGET,
            retry_started: None,
            last_enter: None,
            enter_sent: false,
            turn_noted: false,
            terminal_settled_at_write: true,
            failure_reported: false,
        }
    }
}

/// An Enter for this entry reached the PTY: the prompt is sent, so its turn
/// epoch is allocated now. The CLI can answer within milliseconds — Claude
/// prints `Not logged in` without a request — and that answer must be
/// published under the prompt's epoch, not the previous one followed by a
/// second copy under the new one.
///
/// One allocation per entry: a later Enter allocates again only when the slot
/// no longer stands ([`DeliveryRecovery::holds_turn`]).
fn note_enter_written(
    recovery: &mut DeliveryRecovery,
    turn_epochs: &mut TurnEpochState,
    status_tx: &watch::Sender<AgentRecord>,
) {
    recovery.enter_sent = true;
    if !recovery.holds_turn(turn_epochs, status_tx) {
        turn_epochs.note_top_level_input(status_tx);
        recovery.turn_noted = true;
    }
}

/// The owned composer entry at the back is proven dropped: the CLI never took
/// it. Remove it, and give back the turn slot its Enter took.
fn drop_unconfirmed_back(
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    turn_epochs: &mut TurnEpochState,
    status_tx: &watch::Sender<AgentRecord>,
) {
    let Some(DeliveryEntry {
        phase: DeliveryPhase::WrittenUnconfirmed { recovery, .. },
        ..
    }) = delivery_queue.back()
    else {
        return;
    };
    if recovery.holds_turn(turn_epochs, status_tx) {
        turn_epochs.release_newest_slot(status_tx);
    }
    delivery_queue.pop_back();
}

/// Uncertain text owns the composer even after recovery expires. Other prompt
/// writers must not append to it or submit it on another delivery's behalf.
fn composer_write_blocked(queue: &VecDeque<DeliveryEntry>) -> bool {
    queue
        .iter()
        .any(|entry| matches!(entry.phase, DeliveryPhase::WrittenUnconfirmed { .. }))
}

fn delivery_recovery_active(queue: &VecDeque<DeliveryEntry>, now: Instant) -> bool {
    queue.iter().any(|entry| {
        matches!(&entry.phase,
        DeliveryPhase::WrittenUnconfirmed { recovery, .. } if now < recovery.deadline)
    })
}

#[derive(Debug, PartialEq, Eq)]
enum RecoveryAction {
    Observe,
    Enter,
    Confirm,
    Expire,
}

/// One observation, with no sleeps or writes. Deadlines never depend on PTY
/// activity, and an edit revokes screen evidence as well as future Enter.
fn advance_delivery_recovery(
    entry: &mut DeliveryEntry,
    composer: &ComposerState,
    now: Instant,
    settled: bool,
) -> RecoveryAction {
    let DeliveryPhase::WrittenUnconfirmed {
        owned_composer_rendering,
        human_touched,
        recovery,
        ..
    } = &mut entry.phase
    else {
        return RecoveryAction::Observe;
    };
    if recovery.failure_reported {
        return RecoveryAction::Observe;
    }
    if now >= recovery.deadline {
        recovery.failure_reported = true;
        return RecoveryAction::Expire;
    }
    if *human_touched {
        return RecoveryAction::Observe;
    }
    if matches!(composer, ComposerState::Empty) && recovery.enter_sent {
        return RecoveryAction::Confirm;
    }
    let ComposerState::Text(text, geometry) = composer else {
        return RecoveryAction::Observe;
    };
    let rendering = normalize_delivery_text(text);
    if !recovery_may_submit(
        *human_touched,
        owned_composer_rendering.as_deref(),
        Some((&rendering, text, geometry)),
        &entry.text,
        settled && recovery.terminal_settled_at_write,
    ) {
        return RecoveryAction::Observe;
    }
    let started = *recovery.retry_started.get_or_insert(now);
    if now.duration_since(started) >= DELIVERY_ENTER_RETRY_BUDGET
        || recovery
            .last_enter
            .is_some_and(|at| now.duration_since(at) < DELIVERY_RETRY_TICK)
    {
        return RecoveryAction::Observe;
    }
    *owned_composer_rendering = Some(rendering);
    // Bound failed writes too; only a successful write grants screen evidence.
    recovery.last_enter = Some(now);
    RecoveryAction::Enter
}

#[derive(Debug)]
struct AwaitingComposerInput {
    text: String,
    triggering_event_id: Option<String>,
    delivery_attempt_id: Option<String>,
    /// A redelivery of input already reported at its first intake: it owes
    /// no second `InputSent`.
    replay: bool,
}

/// Accept a tagged delivery as outstanding, and retire whatever the ring
/// remembers about that id.
///
/// The control plane re-sends a reverted row under its original
/// `runtimeDeliveryId`, so the same id can come back after a `Dropped`. Left in
/// place, that stale verdict rides the next `ActiveAgents` snapshot and reverts
/// the redelivery the moment a socket reconnects — the row bounces between sent
/// and re-armed until it hits the attempt cap. The ring holds the LATEST outcome
/// per id; an id that is outstanding again has no outcome yet.
fn record_delivery_pending(status_tx: &watch::Sender<AgentRecord>, id: &Option<String>) {
    if let Some(id) = id {
        status_tx.send_modify(|record| {
            record.delivery_dispositions.retain(|entry| entry.id != *id);
            record.pending_delivery_ids.push(id.clone());
        });
    }
}

/// The provisional error for a delivery written at `written_at` whose recovery
/// budget expired, or `None` when the provider already answered that input with
/// an error of its own. The provider's error is the better report, and
/// replacing an auth failure with `Unknown` would hide its recovery panel.
/// A provider error still settling on screen answers the input too: it is
/// published now instead of the provisional one.
fn note_delivery_unconfirmed(
    detector: &mut StateDetector,
    written_at: Instant,
) -> Option<AgentState> {
    if detector.error_answers_input(written_at) {
        return None;
    }
    if let Some(state) = detector.flush_error_candidate_answering(written_at) {
        return Some(state);
    }
    Some(detector.note_operational_error(AgentError {
        kind: AgentErrorKind::Unknown,
        provider_code: Some("input_delivery_unconfirmed".into()),
        message: Some(
            "The runtime could not safely confirm pending input within its recovery window".into(),
        ),
    }))
}

/// Hand the detector the earliest write still queued. Called before anything
/// can pop an entry (each supervisor loop iteration and each drain), so the
/// incarnation's first write is never missed.
fn note_delivery_writes(detector: &mut StateDetector, delivery_queue: &VecDeque<DeliveryEntry>) {
    if let Some(at) = delivery_queue.iter().map(|entry| entry.queued_at).min() {
        detector.note_delivery_written(at);
    }
}

/// Every top-level prompt writer calls this exactly once per prompt written.
fn push_delivery_entry(
    status_tx: &watch::Sender<AgentRecord>,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    id: Option<String>,
    text: &str,
) {
    delivery_queue.push_back(DeliveryEntry {
        id: id.clone(),
        text: text.to_string(),
        phase: DeliveryPhase::SubmittedAwaitingTurn,
        queued_at: Instant::now(),
        quarantined: false,
        input_signal: None,
        replay_trigger: None,
    });
    record_delivery_pending(status_tx, &id);
}

/// A human keystroke reached the PTY: nothing written-but-unconfirmed can
/// still prove it owns the composer.
///
/// An owned rendering only says the screen has not changed since we read it,
/// and an edit at a wrap point changes nothing on screen — Claude paints every
/// wrap itself, so a break it was forced into and a break somebody typed are
/// the same picture. After this, those entries are reportable but never
/// submittable.
fn mark_unconfirmed_human_touched(delivery_queue: &mut VecDeque<DeliveryEntry>) {
    for entry in delivery_queue.iter_mut() {
        if let DeliveryPhase::WrittenUnconfirmed { human_touched, .. } = &mut entry.phase {
            *human_touched = true;
        }
    }
}

fn push_unconfirmed_delivery(
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    input: &AwaitingComposerInput,
) {
    delivery_queue.push_back(DeliveryEntry {
        id: input.delivery_attempt_id.clone(),
        text: input.text.clone(),
        phase: DeliveryPhase::WrittenUnconfirmed {
            owned_composer_rendering: None,
            human_touched: false,
            recovery: DeliveryRecovery::new(Instant::now()),
        },
        queued_at: Instant::now(),
        quarantined: false,
        input_signal: (!input.replay).then(|| input.triggering_event_id.clone()),
        replay_trigger: input.replay.then(|| input.triggering_event_id.clone()),
    });
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfirmationOutcome {
    Submitted,
    Dropped,
    Pending,
}

#[allow(clippy::too_many_arguments)]
async fn submit_owned_composer_input(
    session: &mut PtySession,
    adapter: &Arc<dyn Adapter>,
    detector: &mut StateDetector,
    last_emitted: &mut PublishedState,
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    output_rx: &mut mpsc::Receiver<Vec<u8>>,
    session_tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    turn_epochs: &mut TurnEpochState,
    input: &AwaitingComposerInput,
    // Whether the PTY has been free of human keystrokes long enough for a
    // clipped composer to prove ownership. Snapshotted at the write, because
    // what matters is whether anyone was typing when we wrote.
    terminal_settled: bool,
    // Resume warm-up: replayed errors stay unpublished (`withholds_replayed_error`).
    resume_warming: bool,
) -> ConfirmationOutcome {
    const TICK: Duration = Duration::from_millis(200);
    const CONFIRM_TICKS: usize = 25;
    const QUIET_TICKS: usize = 3;
    const CLEAR_TICKS: usize = 5;

    if session
        .write_all(adapter.format_unsubmitted_input(&input.text).as_bytes())
        .await
        .is_err()
    {
        return ConfirmationOutcome::Dropped;
    }
    push_unconfirmed_delivery(delivery_queue, input);
    if let Some(DeliveryEntry {
        phase: DeliveryPhase::WrittenUnconfirmed { recovery, .. },
        ..
    }) = delivery_queue.back_mut()
    {
        recovery.terminal_settled_at_write = terminal_settled;
    }
    // Before the first drain: an error the CLI paints in answer to this write,
    // even in the same repaint as the empty composer, must read as live.
    note_delivery_writes(detector, delivery_queue);

    for _ in 0..CONFIRM_TICKS {
        tokio::time::sleep(TICK).await;
        while let Ok(bytes) = output_rx.try_recv() {
            for state in detector.on_bytes(&bytes) {
                if withholds_replayed_error(resume_warming, &state, detector) {
                    continue;
                }
                emit_state(
                    signal_tx,
                    agent_id,
                    execution_generation,
                    &state,
                    last_emitted,
                    session_tailer,
                    status_tx,
                )
                .await;
            }
        }

        if !mcp_allows_idle() || !delivery_recovery_active(delivery_queue, Instant::now()) {
            return ConfirmationOutcome::Pending;
        }
        match detector.composer_state() {
            ComposerState::Text(text, geometry) => {
                let rendering = normalize_delivery_text(&text);
                let Some(entry) = delivery_queue.back_mut() else {
                    return ConfirmationOutcome::Pending;
                };
                let DeliveryPhase::WrittenUnconfirmed {
                    owned_composer_rendering,
                    ..
                } = &mut entry.phase
                else {
                    return ConfirmationOutcome::Pending;
                };
                match owned_composer_rendering {
                    Some(owned) if *owned != rendering => {
                        return ConfirmationOutcome::Pending;
                    }
                    Some(_) => {}
                    None if composer_represents_delivery(
                        &text,
                        &geometry,
                        &input.text,
                        terminal_settled,
                    ) =>
                    {
                        *owned_composer_rendering = Some(rendering)
                    }
                    // Not ours — yet. A composer mid-repaint belongs to
                    // nobody: Claude paints a long write over several frames,
                    // and an intermediate one can sit still for as long as the
                    // CLI takes to produce the next. Nothing is written on this
                    // path, so waiting costs only the error's latency, while
                    // bailing early costs the delivery. Keep sampling; an
                    // inconclusive window hands ownership checks to tick recovery.
                    None => continue,
                }
                if session.write_all(b"\r").await.is_ok() {
                    if let DeliveryPhase::WrittenUnconfirmed { recovery, .. } = &mut entry.phase {
                        note_enter_written(recovery, turn_epochs, status_tx);
                    }
                }
            }
            ComposerState::Empty => {
                let observed_owned = delivery_queue.back().is_some_and(|entry| {
                    matches!(
                        &entry.phase,
                        DeliveryPhase::WrittenUnconfirmed {
                            owned_composer_rendering: Some(_),
                            recovery: DeliveryRecovery {
                                enter_sent: true,
                                ..
                            },
                            ..
                        }
                    )
                });
                if observed_owned {
                    if let Some(entry) = delivery_queue.back_mut() {
                        entry.phase = DeliveryPhase::SubmittedAwaitingTurn;
                    }
                    return ConfirmationOutcome::Submitted;
                }
            }
            ComposerState::Absent => {}
        }
    }

    // Do not clear immediately after the final Enter. Claude can consume that
    // keystroke just after the last confirmation sample. A quiet observation
    // window gives the resulting empty composer time to paint without adding
    // another Enter that could still be pending when cleanup begins.
    for _ in 0..QUIET_TICKS {
        tokio::time::sleep(TICK).await;
        while let Ok(bytes) = output_rx.try_recv() {
            for state in detector.on_bytes(&bytes) {
                if withholds_replayed_error(resume_warming, &state, detector) {
                    continue;
                }
                emit_state(
                    signal_tx,
                    agent_id,
                    execution_generation,
                    &state,
                    last_emitted,
                    session_tailer,
                    status_tx,
                )
                .await;
            }
        }
        if !mcp_allows_idle() || !delivery_recovery_active(delivery_queue, Instant::now()) {
            return ConfirmationOutcome::Pending;
        }
        match detector.composer_state() {
            ComposerState::Empty => {
                let observed_owned = delivery_queue.back().is_some_and(|entry| {
                    matches!(
                        &entry.phase,
                        DeliveryPhase::WrittenUnconfirmed {
                            owned_composer_rendering: Some(_),
                            recovery: DeliveryRecovery {
                                enter_sent: true,
                                ..
                            },
                            ..
                        }
                    )
                });
                if observed_owned {
                    if let Some(entry) = delivery_queue.back_mut() {
                        entry.phase = DeliveryPhase::SubmittedAwaitingTurn;
                    }
                    return ConfirmationOutcome::Submitted;
                }
            }
            ComposerState::Text(text, _) => {
                let owned = delivery_queue.back().and_then(|entry| match &entry.phase {
                    DeliveryPhase::WrittenUnconfirmed {
                        owned_composer_rendering,
                        ..
                    } => owned_composer_rendering.as_ref(),
                    DeliveryPhase::SubmittedAwaitingTurn => None,
                });
                if owned.is_none_or(|owned| *owned != normalize_delivery_text(&text)) {
                    return ConfirmationOutcome::Pending;
                }
            }
            ComposerState::Absent => return ConfirmationOutcome::Pending,
        }
    }

    let owned = delivery_queue.back().and_then(|entry| match &entry.phase {
        DeliveryPhase::WrittenUnconfirmed {
            owned_composer_rendering,
            ..
        } => owned_composer_rendering.clone(),
        DeliveryPhase::SubmittedAwaitingTurn => None,
    });
    let current = detector.composer_state();
    let exact_owned = matches!(
        (&owned, &current),
        (Some(owned), ComposerState::Text(text, _))
            if *owned == normalize_delivery_text(text)
    );
    if !exact_owned {
        return ConfirmationOutcome::Pending;
    }
    let Some(clear) = adapter.clear_prompt_sequence() else {
        return ConfirmationOutcome::Pending;
    };
    if let Some(DeliveryEntry {
        phase: DeliveryPhase::WrittenUnconfirmed { recovery, .. },
        ..
    }) = delivery_queue.back_mut()
    {
        // Empty after a clear is not evidence that Enter consumed the input.
        recovery.enter_sent = false;
    }
    let _ = session.write_all(clear).await;
    for _ in 0..CLEAR_TICKS {
        tokio::time::sleep(TICK).await;
        while let Ok(bytes) = output_rx.try_recv() {
            let _ = detector.on_bytes(&bytes);
        }
        if !mcp_allows_idle() || !delivery_recovery_active(delivery_queue, Instant::now()) {
            return ConfirmationOutcome::Pending;
        }
        match detector.composer_state() {
            ComposerState::Empty => return ConfirmationOutcome::Dropped,
            ComposerState::Text(text, _)
                if owned
                    .as_ref()
                    .is_some_and(|owned| *owned == normalize_delivery_text(&text)) => {}
            ComposerState::Absent | ComposerState::Text(..) => {
                return ConfirmationOutcome::Pending;
            }
        }
    }
    ConfirmationOutcome::Pending
}

/// Shared bookkeeping for both consumption paths: drop the id from
/// `AgentRecord.pending_delivery_ids` and record a `Started` disposition in the
/// bounded ring, so a reconnect sees the same outcome the signal carried.
fn record_delivery_started(status_tx: &watch::Sender<AgentRecord>, id: &str) {
    status_tx.send_modify(|record| {
        record.pending_delivery_ids.retain(|pending| pending != id);
        record.delivery_dispositions.retain(|entry| entry.id != *id);
        record.delivery_dispositions.push(DeliveryDispositionEntry {
            id: id.to_string(),
            disposition: DeliveryDisposition::Started,
        });
        while record.delivery_dispositions.len() > MAX_DELIVERY_DISPOSITIONS {
            record.delivery_dispositions.remove(0);
        }
    });
}

fn record_deliveries_dropped(status_tx: &watch::Sender<AgentRecord>, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    status_tx.send_modify(|record| {
        for id in ids {
            record.pending_delivery_ids.retain(|pending| pending != id);
            record.delivery_dispositions.retain(|entry| entry.id != *id);
            record.delivery_dispositions.push(DeliveryDispositionEntry {
                id: id.clone(),
                disposition: DeliveryDisposition::Dropped,
            });
        }
        while record.delivery_dispositions.len() > MAX_DELIVERY_DISPOSITIONS {
            record.delivery_dispositions.remove(0);
        }
    });
}

/// The session log shows the input written at `written_at` taken into a turn.
/// An error the provider reported after that write is the input's answer and
/// stays; an older one is over. Returns whether an error was cleared.
///
/// Untagged input (typed in the terminal, a nudge) clears an error only where
/// the detector ties errors to prompts; elsewhere the error stays until the
/// provider's output ends it. It owes no receipt, so its late log entry does
/// not reopen an agent that has gone idle since.
fn confirm_logged_input(
    detector: &mut StateDetector,
    status_tx: &watch::Sender<AgentRecord>,
    last_emitted: &PublishedState,
    written_at: Instant,
    tagged: bool,
) -> bool {
    let errored = matches!(detector.state(), AgentState::Errored(_));
    if !tagged && !(errored && detector.ties_errors_to_prompts()) {
        detector.note_write_accepted(written_at);
        return false;
    }
    let state = detector.note_delivery_confirmed(written_at);
    let recovered = errored && !matches!(state, AgentState::Errored(_));
    publish_snapshot_state(status_tx, last_emitted, state);
    recovered
}

/// Claim a provider turn using its full prompt when available. Unconfirmed
/// and quarantined entries require that evidence: a bare turn boundary can
/// belong to a human replacement or an unrelated provider turn. FIFO is only
/// evidence for a confirmed, nonquarantined submission with no prompt text.
fn pop_delivery_start(
    status_tx: &watch::Sender<AgentRecord>,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    start_prompt: Option<&str>,
) -> Option<String> {
    let at = claim_position(delivery_queue, start_prompt)?;
    let id = delivery_queue.remove(at)?.id?;
    record_delivery_started(status_tx, &id);
    Some(id)
}

/// Which queued entry a `TurnBoundary::Start` belongs to. Split out from
/// [`pop_delivery_start`] so the caller can read the entry — its
/// `WrittenUnconfirmed` payload is the `InputSent` signal — before it is
/// removed, and get the same answer.
fn claim_position(
    delivery_queue: &VecDeque<DeliveryEntry>,
    start_prompt: Option<&str>,
) -> Option<usize> {
    let front = delivery_queue.front()?;
    if let Some(wanted) = start_prompt {
        return delivery_queue
            .iter()
            .position(|entry| same_delivery_text(&entry.text, wanted));
    }
    (!front.quarantined && matches!(front.phase, DeliveryPhase::SubmittedAwaitingTurn)).then_some(0)
}

/// `TailerEntry::QueuedInputConsumed` handling: the CLI took queued text into
/// the turn already running, which produces no turn edge at all, so position
/// in the queue proves nothing here. Remove the first entry whose text matches
/// and report whether it was tagged (`Some(Some(id))`), untagged
/// (`Some(None)`), or not ours at all (`None`).
///
/// Matching on text rather than position is the fence that keeps queued text
/// this runtime never wrote — harness `<task-notification>` blocks,
/// cross-session peer messages, both arriving in the identical JSONL shape —
/// from consuming a real delivery. A false consumption deletes the control
/// plane's outbox row and loses the user's message for good; failing to match
/// costs a duplicate, which is recoverable. Compared with
/// [`same_delivery_text`].
///
/// Removal from the middle keeps the remaining order correct: the entry is
/// gone from the CLI's queue too, so the next `Start` belongs to whatever is
/// now at the front.
fn take_delivery_by_text(
    status_tx: &watch::Sender<AgentRecord>,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    text: &str,
) -> Option<Option<String>> {
    let position = delivery_queue
        .iter()
        .position(|entry| same_delivery_text(&entry.text, text))?;
    let entry = delivery_queue.remove(position)?;
    if let Some(ref id) = entry.id {
        record_delivery_started(status_tx, id);
    }
    Some(entry.id)
}

/// Orphan reap, called only when a debounced `Idle` actually fires (normal or
/// force-backstop): reaching genuine Idle is proof nothing is still in
/// flight, so any entries left in the ordering queue at that point are
/// provably stale (queued mid-turn text that never started, a dialog that ate
/// a write, or a writer this table missed). Drains the WHOLE queue — an
/// untagged straggler is discarded silently, a tagged one is recorded
/// `Dropped` and returned for the caller to warn and signal about. Does not
/// touch `pending_delivery_ids`/`turn_epoch` bookkeeping beyond the removal
/// itself; epoch bookkeeping is `TurnEpochState`'s business.
fn reap_orphaned_deliveries(
    status_tx: &watch::Sender<AgentRecord>,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
) -> Vec<ReapedDelivery> {
    let mut retained = VecDeque::new();
    let mut orphans = Vec::new();
    for entry in delivery_queue.drain(..) {
        if matches!(&entry.phase, DeliveryPhase::WrittenUnconfirmed { .. }) {
            retained.push_back(entry);
        } else if let Some(id) = entry.id {
            orphans.push(ReapedDelivery {
                id,
                waited: entry.queued_at.elapsed(),
                quarantined: entry.quarantined,
            });
        }
    }
    *delivery_queue = retained;
    if orphans.is_empty() {
        return orphans;
    }
    let ids: Vec<String> = orphans.iter().map(|o| o.id.clone()).collect();
    record_deliveries_dropped(status_tx, &ids);
    orphans
}

/// One condemned delivery, with the context the drop warning needs. The phase is
/// not carried because it cannot vary: `reap_orphaned_deliveries` retains every
/// `WrittenUnconfirmed` entry and only ever reaps `SubmittedAwaitingTurn`.
#[derive(Debug, Clone)]
struct ReapedDelivery {
    id: String,
    waited: Duration,
    quarantined: bool,
}

/// Whether a debounced `Idle` may condemn what is left in the delivery queue.
///
/// The reap's whole justification is that reaching a genuine `Idle` proves the
/// CLI's input queue is empty — and that proof is the tailer's `turn_in_progress`
/// flag, since a queued entry due to run would have kept it suppressing `Idle`.
/// Two situations break the proof and both must veto the reap:
///
/// - `forced_past_latched_turn`: this very `Idle` was forced past a turn the log
///   still called live, so a submitted delivery may well have been taken by a
///   turn whose start marker never arrived.
/// - `turn_state_forced`: an earlier backstop cleared the flag without proving
///   that the turn ended. Reaping here can report a prompt as lost even while
///   it still sits in Claude's native queue. One recording shows that false
///   report 45 seconds after a spurious backstop.
///
/// The veto lifts as soon as the tailer reports a turn in progress again: the
/// log speaking for itself is the only thing that can restore the flag's
/// authority.
fn may_reap_orphaned_deliveries(forced_past_latched_turn: bool, turn_state_forced: bool) -> bool {
    !forced_past_latched_turn && !turn_state_forced
}

/// Whether provider prompt evidence records the text this runtime wrote.
///
/// Trimmed because `format_input` appends `\r` to short input and the CLI
/// records the text without it. Tabs because the CLI stores each pasted tab as
/// four spaces. Nothing else is forgiven: a prompt that differs in any other
/// whitespace is a different input, and claiming it would settle the wrong
/// outbox row.
fn same_delivery_text(written: &str, recorded: &str) -> bool {
    let recorded = recorded.trim();
    if written.contains('\t') {
        written.replace('\t', "    ").trim() == recorded
    } else {
        written.trim() == recorded
    }
}

fn normalize_delivery_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Floor on how much text a clipped composer must show before it can claim a
/// delivery. The tail of a long message is distinctive; three words are not,
/// and a stray keystroke landing inside the confirmation window must never be
/// mistaken for our own write. Measured on the composer's tokens rejoined by
/// single spaces, so the breaks the renderer chose neither add to nor subtract
/// from what the viewer actually sees.
const MIN_CLIPPED_COMPOSER_CHARS: usize = 40;

/// Whether the composer is showing `delivery`, allowing for the breaks the
/// renderer had to put in it.
///
/// The composer is a picture of the text. Between two words it may break where
/// the text has a space, and inside a word it may break where the text has
/// nothing at all — Claude hard-breaks a token too long for the row, which at
/// 46 columns turned `…_delivery_foundation/snapshot.json` into `…_delivery_fou`
/// plus `ndation/snapshot.json` and made exact comparison impossible.
///
/// So the walk is token by token, carrying an offset inside the delivery token
/// being consumed. A composer token normally consumes a whole delivery token.
/// The one exception is the last token of a line the renderer was FORCED to
/// break ([`ComposerGeometry`]): it may consume a non-empty proper prefix, and
/// the rest of that token must resume at the start of the next line. Nowhere
/// else may whitespace appear or disappear, so a viewer who deletes the space
/// in `foo bar` cannot have `foobar` claimed as ours.
///
/// `start` says where in the delivery the composer may begin. `Beginning` is
/// ownership; `AnyTail` is the clipped viewport, where the top of the message
/// has scrolled out of view and even the first visible token may be half of one.
fn composer_walks_delivery(
    composer: &str,
    geometry: &ComposerGeometry,
    delivery: &str,
    start: WalkStart,
) -> bool {
    let lines: Vec<&str> = composer.lines().collect();
    let tokens: Vec<&str> = delivery.split_whitespace().collect();
    match start {
        WalkStart::Beginning => walk_from(&lines, geometry, &tokens, 0, 0),
        WalkStart::AnyTail => (0..tokens.len()).any(|index| {
            // Either the visible text starts at a token boundary, or the clip
            // cut the first visible token and only its tail survived.
            walk_from(&lines, geometry, &tokens, index, 0)
                || (1..tokens[index].len()).any(|offset| {
                    tokens[index].is_char_boundary(offset)
                        && walk_from(&lines, geometry, &tokens, index, offset)
                })
        }),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WalkStart {
    Beginning,
    AnyTail,
}

/// One pass of [`composer_walks_delivery`], anchored at a delivery position.
fn walk_from(
    lines: &[&str],
    geometry: &ComposerGeometry,
    tokens: &[&str],
    mut index: usize,
    mut offset: usize,
) -> bool {
    for (line_number, line) in lines.iter().enumerate() {
        let line_tokens: Vec<&str> = line.split_whitespace().collect();
        let last_of_line = line_tokens.len().saturating_sub(1);
        for (position, token) in line_tokens.iter().enumerate() {
            let Some(current) = tokens.get(index) else {
                return false;
            };
            let Some(remainder) = current.get(offset..) else {
                return false;
            };
            if *token == remainder {
                index += 1;
                offset = 0;
                continue;
            }
            // The renderer breaks a word only when the next glyph cannot fit.
            // Anywhere else, a break inside a word is someone else's text.
            let continues_on_next_line = position == last_of_line
                && line_number + 1 < lines.len()
                && geometry.break_is_forced(line_number)
                && !token.is_empty()
                && remainder.len() > token.len()
                && remainder.starts_with(token);
            if !continues_on_next_line {
                return false;
            }
            offset += token.len();
        }
    }
    index == tokens.len() && offset == 0
}

/// How long the PTY must have gone without a human keystroke before a clipped
/// composer may prove ownership.
///
/// A tail match cannot see above the viewport, so it cannot tell our message
/// from `<someone's draft> + our message` — and a draft typed a frame before we
/// sampled `Empty` would not have painted yet. What it CAN tell is whether
/// anyone has been typing at all: `RawInput` is the only foreign writer, and
/// two seconds is far longer than a TUI takes to echo a keystroke. Inside that
/// window a tail proves nothing and only a whole-message match is accepted —
/// the safe answer precisely when a human is sitting at that terminal.
const RAW_INPUT_SETTLE: Duration = Duration::from_secs(2);

/// Whether no human keystroke has reached the PTY recently enough to still be
/// unpainted. `None` means nobody has typed into this agent at all.
fn terminal_settled(last_raw_input: Option<Instant>) -> bool {
    last_raw_input.is_none_or(|at| at.elapsed() >= RAW_INPUT_SETTLE)
}

/// Whether `composer` is the visible tail of `delivery`.
///
/// Claude's composer is a viewport that scrolls to keep the cursor visible, so
/// a message taller than it renders as a SUFFIX of what was written — the top
/// of the message is simply not on screen. In one recording, a twenty-row
/// plan rejection scrolled its first line out of view, defeating exact equality.
///
/// The tail must run to the very end of the delivery and show enough of it to
/// be distinctive: `MIN_CLIPPED_COMPOSER_CHARS` characters. Discarding
/// an arbitrary leading token is what the anchoring prevents — `manual and then
/// report the final status` must not claim a delivery reading `… preserve
/// evidence and then report the final status`.
fn composer_is_clipped_tail(composer: &str, geometry: &ComposerGeometry, delivery: &str) -> bool {
    if normalize_delivery_text(composer).len() < MIN_CLIPPED_COMPOSER_CHARS {
        return false;
    }
    composer_walks_delivery(composer, geometry, delivery, WalkStart::AnyTail)
}

/// Syntax recognition only. A token cannot reveal the hidden payload; the
/// sender must frame the complete paste before this can support submission.
fn is_whole_paste_placeholder(composer: &str) -> bool {
    let lower = composer.trim().to_ascii_lowercase();
    let Some(body) = lower
        .strip_prefix("[pasted text #")
        .and_then(|s| s.strip_suffix(']'))
    else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match body.split_once(" +") {
        None => digits(body),
        Some((id, lines)) => digits(id) && lines.strip_suffix(" lines").is_some_and(digits),
    }
}

/// Whether confirmation recovery may press Enter on a written-but-unconfirmed
/// delivery.
///
/// Two ways to prove the composer is still ours, and one way to lose the right
/// to ask. The entry either carries a rendering it already owned and the screen
/// still shows exactly that, or it never got one — its confirmation window
/// closed before the composer painted — and the live screen recognizes as ours
/// now. Either way a human keystroke since the write voids it: what is on
/// screen may be their edit of our text.
fn recovery_may_submit(
    human_touched: bool,
    owned: Option<&str>,
    visible: Option<(&str, &str, &ComposerGeometry)>,
    delivery: &str,
    terminal_settled: bool,
) -> bool {
    if human_touched {
        return false;
    }
    match (owned, visible) {
        (Some(owned), Some((rendering, ..))) => owned == rendering,
        (None, Some((_, visible, geometry))) => {
            composer_represents_delivery(visible, geometry, delivery, terminal_settled)
        }
        _ => false,
    }
}

fn composer_represents_delivery(
    composer: &str,
    geometry: &ComposerGeometry,
    delivery: &str,
    terminal_settled: bool,
) -> bool {
    if composer_walks_delivery(composer, geometry, delivery, WalkStart::Beginning) {
        return true;
    }
    // Claude collapses a large paste into a placeholder: `[Pasted text #N +M lines]`
    // for multi-line text, bare `[Pasted text #N]` for one long line.
    if is_whole_paste_placeholder(composer) && (delivery.contains('\n') || delivery.len() > 500) {
        return true;
    }
    terminal_settled && composer_is_clipped_tail(composer, geometry, delivery)
}

/// The state a frame carrying a `startedDeliveryId` must report, or `None`
/// when this state cannot carry one at all.
///
/// The control plane reads the id off a `working` frame and nowhere else, so
/// an id riding anything else is silently discarded. That is not a lost
/// acknowledgement it can recover from: the queue entry is gone by then, so no
/// reap reports it either, and the outbox row blocks its agent's queue until a
/// new spawn incarnation clears it.
///
/// `Idle` is reportable as `Working` rather than refused. A turn that is
/// starting or absorbing text IS running, and a long generation gap with no
/// spinner reads `Idle` on the screen — the same false reading the debounced
/// `Idle` gate already refuses to act on. Anything else (a quota banner, a
/// dialog) is refused: those states are real, and overwriting one to push an
/// acknowledgement through would trade a stuck row for a lie about the agent.
fn deliverable_state(state: AgentState) -> Option<AgentState> {
    match state {
        working @ AgentState::Working(_) => Some(working),
        AgentState::Idle => Some(AgentState::Working(None)),
        _ => None,
    }
}

/// State for a `TurnBoundary::Start` frame. Applies the `Idle` correction above
/// when the frame opens a turn — a tagged id rides along, or the Start
/// allocated a fresh epoch. Either way a turn is positively running, and an
/// `Idle` reading under the new epoch would tell the control plane the agent
/// settled. A Start that opens nothing reports the screen as it is.
fn state_for_delivery_frame(state: AgentState, opens_turn: bool) -> AgentState {
    if !opens_turn {
        return state;
    }
    let corrected = deliverable_state(state.clone());
    corrected.unwrap_or(state)
}

fn is_parent_turn_activity(state: &AgentState) -> bool {
    matches!(state, AgentState::Working(activity) if !matches!(activity, Some(WorkingActivity::Subagent(_))))
}

// Publication helpers also run during composer confirmation and tailer draining.
// Scope this live watch to the supervisor task so every Idle publication uses
// the same incarnation evidence, without coupling detector state to admission.
tokio::task_local! {
    static MCP_IDLE_EVIDENCE: Option<watch::Receiver<crate::adapter::mcp_readiness::ToolsServed>>;
}

fn mcp_allows_idle() -> bool {
    MCP_IDLE_EVIDENCE
        .try_with(|rx| {
            rx.as_ref().is_none_or(|rx| {
                let evidence = *rx.borrow();
                evidence.generation > 0 && evidence.served
            })
        })
        .unwrap_or(true)
}

fn publish_snapshot_state(
    status: &watch::Sender<AgentRecord>,
    published: &PublishedState,
    state: AgentState,
) {
    status.send_modify(|record| published.write_status_state(record, state));
}

/// Rewrite a status-watch `Idle` the moment the next turn becomes owed. The
/// watch holds whatever the last screen read sampled, which can predate the
/// interrupt or admission that made the turn owed.
fn hide_owed_idle(status: &watch::Sender<AgentRecord>, published: &PublishedState) {
    if !(published.next_turn_owed || published.idle_withheld) {
        return;
    }
    status.send_if_modified(|record| {
        if matches!(record.state, AgentState::Idle) {
            published.write_status_state(record, AgentState::Idle);
            true
        } else {
            false
        }
    });
}

/// Whether the status watch still shows an `Idle` [`hide_owed_idle`] or the
/// snapshot mapping hid, now that nothing is owed or withheld and no turn
/// started or ran since: the owed input left (cancelled or dropped) before
/// it was typed. Clears the record either way.
fn take_unstarted_hidden_idle(
    status: &watch::Sender<AgentRecord>,
    published: &PublishedState,
) -> bool {
    if published.next_turn_owed || published.idle_withheld {
        return false;
    }
    let Some(hidden_at) = published.hidden_idle_epoch.take() else {
        return false;
    };
    let record = status.borrow();
    record.turn_epoch.is_none() && record.last_turn_epoch == hidden_at
}

/// What the supervisor last published, and the connection-drop auto-nudge
/// that publication armed.
///
/// The nudge lives here because publication is the one funnel every PTY
/// drain shares (main loop, tick, enter confirmation, post-interrupt
/// resubmit): an error those drains publish arms it, and a transition held
/// back — a replayed banner during resume warm-up — never reaches it.
#[derive(Debug, Default)]
struct PublishedState {
    /// Last published state; `None` forces the next emission through the
    /// dedup check.
    state: Option<AgentState>,
    /// A published Claude `api_error` the runtime will answer with
    /// `continue` once the agent settles idle.
    api_error_nudge: bool,
    /// The quota cap the agent is parked on, with every piece of evidence
    /// published for it. Set by a published quota error and cleared only by
    /// a published `Working`: an inferred `Idle` under a cap the CLI no
    /// longer draws is not recovery, and the same cap seen again after it is
    /// still the same cap. Reports and snapshots compare against this, not
    /// against whatever state happened to be published last.
    quota_park: Option<AgentState>,
    /// A cap only the screen has shown so far, waiting
    /// [`QUOTA_DIALOG_RESET_GRACE`] for the session log's live report of it.
    /// The screen and the log see the same cap within milliseconds of each
    /// other; publishing the screen's version first reports the cap twice.
    held_screen_quota: Option<PendingDialogError>,
    /// The supervisor holds input it starts as the next turn on its own
    /// ([`claude_next_turn_owed`]). Refreshed by the main loop.
    next_turn_owed: bool,
    /// A debounced or backstop `Idle` held back because the next turn was
    /// owed. Any later publication supersedes it.
    idle_withheld: bool,
    /// Signal turn epoch of the last publication. A new epoch is news even
    /// when the state reads the same.
    epoch: u64,
    /// An MCP catalog opening found the detector `Idle` at this
    /// `last_turn_epoch` and owes that `Idle`. Any later publication retires
    /// it.
    reopen_idle_owed: Option<u64>,
    /// The status watch shows `Working(None)` for an `Idle` the owed-turn
    /// mapping hid, and `last_turn_epoch` when it did. Any other status write
    /// clears it.
    hidden_idle_epoch: std::cell::Cell<Option<u64>>,
}

impl PublishedState {
    /// `state` as the status watch should hold it: a quota error describing
    /// the parked cap carries the park's evidence, so a reconnect never reads
    /// a weaker version of what was already reported. While the next turn is
    /// owed, or its turn-end `Idle` is withheld, the detector's `Idle` is not
    /// the agent's: a reconnect would settle it as the agent going quiet.
    fn snapshot_state(&self, state: AgentState) -> AgentState {
        let state = match state {
            AgentState::Idle if self.next_turn_owed || self.idle_withheld => {
                AgentState::Working(None)
            }
            state => state,
        };
        match &self.quota_park {
            Some(park) => state.with_quota_evidence_from(park),
            None => state,
        }
    }

    /// Write `state` to the status record as [`Self::snapshot_state`] maps it,
    /// noting an `Idle` the mapping hid. An `Idle` MCP does not admit yet is
    /// not written.
    fn write_status_state(&self, record: &mut AgentRecord, state: AgentState) {
        let was_idle = matches!(state, AgentState::Idle);
        let state = self.snapshot_state(state);
        let hidden = !matches!(state, AgentState::Idle);
        if hidden || mcp_allows_idle() {
            self.hidden_idle_epoch
                .set((was_idle && hidden).then_some(record.last_turn_epoch));
            record.state = state;
        }
    }

    /// Whether the agent is sitting out a provider quota cap. Nothing the
    /// runtime types can lift it, so nothing is typed.
    fn quota_parked(&self) -> bool {
        self.quota_park.is_some() || self.held_screen_quota.is_some()
    }

    /// The held screen cap whose grace has run out, taken for publication.
    fn take_expired_screen_quota(&mut self, now: Instant) -> Option<AgentState> {
        if self
            .held_screen_quota
            .as_ref()
            .is_some_and(|held| now >= held.deadline)
        {
            return self
                .held_screen_quota
                .take()
                .map(|held| AgentState::Errored(held.error));
        }
        None
    }

    fn note_published(&mut self, state: &AgentState, epoch: u64) {
        self.state = Some(state.clone());
        self.epoch = epoch;
        self.idle_withheld = false;
        self.reopen_idle_owed = None;
        if state.is_quota_exceeded() {
            self.quota_park = Some(state.clone());
            self.held_screen_quota = None;
        } else if matches!(state, AgentState::Working(_)) {
            self.quota_park = None;
            self.held_screen_quota = None;
        }
        match state {
            // Armed on the provider CODE, never on the message:
            // `provider_code` is stable per error and is exactly what the
            // transition dedup compares, so this cannot be missed by a
            // reworded banner or fire twice on a redraw.
            AgentState::Errored(AgentError {
                kind,
                provider_code: Some(code),
                ..
            }) if code == crate::adapter::claude::CLAUDE_API_ERROR_CODE => {
                self.api_error_nudge = api_error_nudge_applies(kind);
            }
            // Another error replaces the dropped connection, and a Working
            // transition means the harness resumed the turn on its own.
            AgentState::Errored(_) | AgentState::Working(_) => self.api_error_nudge = false,
            _ => {}
        }
    }
}

/// Whether `continue` can resume a turn a Claude `API Error:` ended. Nudging
/// a credential, context, credit or policy failure only repeats it.
fn api_error_nudge_applies(kind: &AgentErrorKind) -> bool {
    !kind.awaits_human()
}

/// Emit an `AgentStateChanged` signal only when the state has actually changed.
///
/// When the transition leaves `Working(Subagent(_))`, force-finalize any
/// pending subagent runs in the session tailer — the parent's screen is the
/// authoritative "subagent finished" oracle for Claude CLI versions that write
/// the final assistant turn with `stop_reason: null` and never update it.
async fn emit_state(
    tx: &SignalSender,
    id: &AgentId,
    execution_generation: Option<u64>,
    state: &AgentState,
    last: &mut PublishedState,
    tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
) {
    emit_state_with_delivery(
        tx,
        id,
        execution_generation,
        state,
        last,
        tailer,
        status_tx,
        None,
    )
    .await
}

fn definitive_tail_turn(
    tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
) -> Option<bool> {
    match tailer {
        Some(tailer) => match tailer.worker() {
            Some(worker) => worker.definitive_turn(),
            None => Some(tailer.turn_in_progress()),
        },
        None => Some(false),
    }
}
fn defer_turn_stall(screen_idle: bool, turn: Option<bool>) -> bool {
    screen_idle && turn != Some(true)
}

fn session_worker(
    tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
) -> Option<&mut crate::adapter::tailer_worker::AsyncSessionTailer> {
    match tailer {
        Some(tailer) => tailer.worker(),
        None => None,
    }
}

/// Close the transcript cursor at the last allocated epoch. Only a genuine
/// debounced `Idle` may call this; see
/// `AsyncSessionTailer::close_untranscribed_epochs`.
fn close_untranscribed_epochs(
    tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
) {
    let last_epoch = status_tx.borrow().last_turn_epoch;
    if let Some(worker) = session_worker(tailer) {
        worker.close_untranscribed_epochs(last_epoch);
    }
}

/// Emit completed tailer entries, then adopt the screen's settled message
/// preview as `Working(Responding)`. Returns whether a preview was adopted
/// and published. `force_flush` queues an unconditional read; shutdown waits
/// for it before the final drain.
///
/// `suppress` is set during resume warm-up and withholds only the screen
/// preview, which is the CLI repainting the pre-restart transcript. Tailer entries are
/// always published: a resumed tailer starts at the end of the session log
/// and of every existing subagent log, so everything it reports was written
/// by this incarnation. That includes the `startedDeliveryId` frame, the only
/// proof the control plane accepts that a delivered input was consumed.
#[allow(clippy::too_many_arguments)]
async fn drain_and_emit(
    detector: &mut StateDetector,
    session_tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    status_tx: &watch::Sender<AgentRecord>,
    force_flush: bool,
    suppress: bool,
    last_emitted: &mut PublishedState,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
    turn_epochs: &mut TurnEpochState,
    // Cleared the moment the session log reports real turn activity — see
    // `may_reap_orphaned_deliveries`. Cleared here rather than only from the
    // tick's level sample of `turn_in_progress()`, because a whole turn can
    // begin and end inside one 200 ms tick and never be visible to a sample.
    turn_state_forced: &mut bool,
    // A quota error the rate-limit dialog raised and is holding, waiting for
    // the session log to name the reset time. An `ErrorBanner` cancels it: the
    // log says the same thing with the one detail the modal does not carry.
    pending_dialog_error: &mut Option<PendingDialogError>,
    replay: &mut ClaudeReplay,
) -> bool {
    // Before anything below can pop an entry.
    note_delivery_writes(detector, delivery_queue);
    // Messages come from the session tailer (JSONL/structured logs).
    // Collected into an owned Vec in its own scope so the tailer borrow
    // ends before the loop below — TurnBoundary::Start needs `emit_state`,
    // which needs `session_tailer` itself (for subagent finalization).
    let entries = if let Some(ref mut tailer) = session_tailer {
        let identity = status_tx.borrow();
        if let Some(worker) = tailer.worker() {
            worker.sync_identity(identity.last_turn_epoch, identity.turn_epoch);
        }
        tailer.stamped_poll(force_flush)
    } else {
        Vec::new()
    };
    {
        // Set by the `TurnStartPrompt` that precedes a prompt-opened `Start`,
        // and taken by that `Start`. A turn resumed by a `tool_result` leaves it
        // `None`, which is the honest answer: nobody submitted that turn.
        let mut start_prompt: Option<String> = None;
        for (entry, record_epoch) in entries {
            // Previously consumed turns retain transcript identity without
            // changing the authority of newly admitted input. Their queued
            // consumption still attributes the delivery.
            let epoch_stale = record_epoch
                .flatten()
                .zip(status_tx.borrow().turn_epoch)
                .is_some_and(|(record, live)| record < live);
            let entry = match entry {
                crate::adapter::TailerEntry::QueuedInputConsumed { text } if epoch_stale => {
                    crate::adapter::TailerEntry::AttributedQueuedInput { text }
                }
                entry => entry,
            };
            if epoch_stale
                && matches!(
                    entry,
                    crate::adapter::TailerEntry::TurnBoundary(_)
                        | crate::adapter::TailerEntry::TurnStartPrompt { .. }
                        | crate::adapter::TailerEntry::ToolActivity { .. }
                        | crate::adapter::TailerEntry::ErrorBanner { .. }
                )
            {
                continue;
            }
            match entry {
                crate::adapter::TailerEntry::AgentMessage { text } => {
                    replay.quoted_survey = quoted_survey(&text);
                    let response_id = detector.acknowledge_jsonl_message(&text);
                    let _ = signal_tx
                        .send(Signal::AgentMessage {
                            agent_id: agent_id.clone(),
                            execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                            turn_epoch: record_epoch.unwrap_or_else(|| {
                                Some(crate::engine::signal_identity(status_tx).1)
                            }),
                            response_id,
                            text,
                            usage: None,
                        })
                        .await;
                }
                crate::adapter::TailerEntry::SubagentRun {
                    subagent_id,
                    agent_type,
                    description,
                    prompt,
                    response,
                    token_usage,
                } => {
                    let _ = signal_tx
                        .send(Signal::SubagentMessage {
                            agent_id: agent_id.clone(),
                            execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                            turn_epoch: record_epoch.unwrap_or_else(|| {
                                Some(crate::engine::signal_identity(status_tx).1)
                            }),
                            subagent_id,
                            agent_type,
                            description,
                            usage: None,
                            prompt,
                            response,
                            token_usage: Some(token_usage),
                        })
                        .await;
                }
                crate::adapter::TailerEntry::TokenUsageUpdate {
                    cumulative_usage,
                    context_tokens_used,
                    context_tokens_max,
                    compactions,
                } => {
                    let _ = signal_tx
                        .send(Signal::TokenUsage {
                            agent_id: agent_id.clone(),
                            execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                            usage: cumulative_usage,
                        })
                        .await;
                    let _ = signal_tx
                        .send(Signal::ContextLength {
                            agent_id: agent_id.clone(),
                            execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                            turn_epoch: record_epoch.unwrap_or_else(|| {
                                Some(crate::engine::signal_identity(status_tx).1)
                            }),
                            tokens_used: context_tokens_used,
                            tokens_max: context_tokens_max,
                            compactions: Some(compactions),
                        })
                        .await;
                }
                crate::adapter::TailerEntry::CompactionsRestored { compactions } => {
                    // History the resume scan recovered from the session log,
                    // and warm-up is exactly when it lands. The zero window
                    // says "occupancy unknown", so it updates the count
                    // without displacing the last real context reading.
                    let _ = signal_tx
                        .send(Signal::ContextLength {
                            agent_id: agent_id.clone(),
                            execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                            turn_epoch: record_epoch.unwrap_or_else(|| {
                                Some(crate::engine::signal_identity(status_tx).1)
                            }),
                            tokens_used: 0,
                            tokens_max: 0,
                            compactions: Some(compactions),
                        })
                        .await;
                }
                crate::adapter::TailerEntry::TurnBoundary(crate::adapter::TurnBoundary::Start) => {
                    // The log has reported a turn of its own accord, which is
                    // the only thing that can give the turn flag its authority
                    // back after a backstop wiped it.
                    *turn_state_forced = false;
                    // The interrupted turn is over: Claude's native queue took
                    // over, and what it took in unanswered is owed again.
                    if replay.interrupted {
                        replay.make_due();
                    }
                    // A resumed session's tailer starts at the end of the
                    // log (see `ClaudeJsonlTailer::new`), so a Start seen
                    // during warm-up is a turn this incarnation's input
                    // opened. It is acknowledged like any other: a missing
                    // `startedDeliveryId` leaves the outbox row owed, and the
                    // next respawn delivers the input a second time.
                    let claimed = claim_position(delivery_queue, start_prompt.as_deref())
                        .and_then(|at| delivery_queue.get(at));
                    let claimed_written_at = claimed.map(|entry| entry.queued_at);
                    detector.note_logged_turn_input(claimed_written_at);
                    if claimed.is_some_and(|entry| entry.needs_turn_slot(turn_epochs, status_tx)) {
                        turn_epochs.note_top_level_input(status_tx);
                    }
                    let confirmed_input = claimed.and_then(DeliveryEntry::owed_input);
                    // The redelivery's own turn resolves its delivery here.
                    replay.unanswered.extend(claimed.and_then(|entry| {
                        entry
                            .replay_trigger
                            .clone()
                            .map(|triggering_event_id| ReplayInput {
                                text: entry.text.clone(),
                                triggering_event_id,
                                delivery_attempt_id: None,
                                owns_turn: true,
                            })
                    }));
                    let started = pop_delivery_start(
                        status_tx,
                        delivery_queue,
                        start_prompt.take().as_deref(),
                    );
                    // Epoch bookkeeping is unconditional for the same
                    // reason: allocate the queued turn's epoch here,
                    // because a rollover faster than the idle debounce
                    // produces no Working transition to hang it off, and
                    // mark the live epoch as started so its own `End` —
                    // and only its own — can retire it.
                    let activated = turn_epochs.note_turn_started(status_tx);
                    let recovered = claimed_written_at.is_some_and(|written_at| {
                        let tagged = started.is_some();
                        confirm_logged_input(detector, status_tx, last_emitted, written_at, tagged)
                    });
                    if let Some((text, triggering_event_id)) = confirmed_input {
                        let _ = signal_tx
                            .send(Signal::InputSent {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                                turn_epoch: record_epoch.unwrap_or_else(|| {
                                    Some(crate::engine::signal_identity(status_tx).1)
                                }),
                                text,
                                timestamp: SystemTime::now(),
                                triggering_event_id,
                            })
                            .await;
                    }
                    // During warm-up an `Errored` screen reading seen before
                    // this incarnation wrote anything is replayed scrollback
                    // the main loop refuses to publish. A tagged Start only
                    // keeps an error the provider reported after its prompt
                    // was written, which is live and rides out on this frame
                    // with the id; an untagged Start has no id to carry and
                    // speaks only when it cleared an error.
                    let replayed_error = suppress
                        && matches!(detector.state(), AgentState::Errored(_))
                        && !detector.error_is_live();
                    if (started.is_some() || activated || recovered) && !replayed_error {
                        // Force the escape hatch: without clearing
                        // `last_emitted`, a sub-4s Working(None) →
                        // Working(None) rollover would pop the id
                        // without ever emitting it (same mechanism the
                        // interrupt-success path uses to force a
                        // signal through). A tagged pop or a fresh epoch
                        // forces — a bare untagged/empty pop must never
                        // spam a redundant frame for a runtime-originated
                        // turn.
                        last_emitted.state = None;
                        // A `Start` says a turn just began, so a detector
                        // reading `Idle` is wrong in the exact way the
                        // debounced-Idle gate already assumes it can be:
                        // a long first-token gap shows no spinner. Left
                        // uncorrected it puts a tagged id on an `idle`
                        // frame, which the control plane discards — and
                        // the entry is already popped, so nothing reaps
                        // it afterwards either.
                        let state = state_for_delivery_frame(
                            detector.state(),
                            started.is_some() || activated || recovered,
                        );
                        emit_state_with_delivery(
                            signal_tx,
                            agent_id,
                            execution_generation,
                            &state,
                            last_emitted,
                            session_tailer,
                            status_tx,
                            started,
                        )
                        .await;
                    }
                }
                // The session log says the turn is over, so retire its
                // epoch now instead of waiting ~4s for debounced `Idle`:
                // a conditional interrupt naming it must stop applying
                // the moment the turn it named ended. Started-gated, and
                // book-kept during warm-up like the `Start` arm above.
                crate::adapter::TailerEntry::TurnBoundary(crate::adapter::TurnBoundary::End) => {
                    turn_epochs.finish_started_turn(status_tx);
                    // A turn that ended on its own without answering what it
                    // took in owes it again.
                    if !replay.interrupted {
                        replay.unanswered.retain(|input| !input.owns_turn);
                        replay.make_due();
                    }
                }
                // Model output answers everything taken in before it. An
                // attributed consumption still owes its delivery proof.
                crate::adapter::TailerEntry::AssistantOutput => {
                    for answered in std::mem::take(&mut replay.unanswered) {
                        let Some(id) = answered.delivery_attempt_id else {
                            continue;
                        };
                        record_delivery_started(status_tx, &id);
                        if let Some(state) = deliverable_state(detector.state()) {
                            last_emitted.state = None;
                            emit_state_with_delivery(
                                signal_tx,
                                agent_id,
                                execution_generation,
                                &state,
                                last_emitted,
                                session_tailer,
                                status_tx,
                                Some(id),
                            )
                            .await;
                        }
                    }
                }
                // Queued text taken into a turn the supervisor has since
                // reset. Transcript evidence only: no epoch, turn-state or
                // confirmation effect. The delivery stays unresolved until
                // output answers it or its redelivery starts a turn.
                crate::adapter::TailerEntry::AttributedQueuedInput { text } => {
                    if suppress {
                        continue;
                    }
                    let Some(position) = delivery_queue
                        .iter()
                        .position(|entry| same_delivery_text(&entry.text, &text))
                    else {
                        continue;
                    };
                    let entry = delivery_queue.remove(position).expect("position in queue");
                    if let Some((input_text, triggering_event_id)) = entry.owed_input() {
                        let _ = signal_tx
                            .send(Signal::InputSent {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                                turn_epoch: record_epoch.unwrap_or_else(|| {
                                    Some(crate::engine::signal_identity(status_tx).1)
                                }),
                                text: input_text,
                                timestamp: SystemTime::now(),
                                triggering_event_id,
                            })
                            .await;
                    }
                    replay.unanswered.push(ReplayInput {
                        triggering_event_id: entry.input_signal.clone().flatten(),
                        text: entry.text,
                        delivery_attempt_id: entry.id,
                        owns_turn: false,
                    });
                }
                // What the session log says is running, which is the
                // authority on tool activity for this adapter: the screen
                // cannot tell a finished `Read` from a running one. Only
                // what the detector hands back is published.
                crate::adapter::TailerEntry::ToolActivity { activity } => {
                    if let Some(state) = detector.note_tool_activity(activity) {
                        publish_snapshot_state(status_tx, last_emitted, state.clone());
                        emit_state(
                            signal_tx,
                            agent_id,
                            execution_generation,
                            &state,
                            last_emitted,
                            session_tailer,
                            status_tx,
                        )
                        .await;
                    }
                }
                // Carries no state of its own: it only tells the `Start`
                // arriving right behind it which prompt opened that turn.
                crate::adapter::TailerEntry::TurnStartPrompt { text } => {
                    start_prompt = Some(text);
                }
                // A quota cap or a credential failure, per the provider's own
                // session log.
                crate::adapter::TailerEntry::ErrorBanner { error, logged_at } => {
                    tracing::warn!(
                        agent = %agent_id,
                        error = ?error,
                        "session log recorded a provider error banner"
                    );
                    // Published during warm-up like every tailer entry: the
                    // tailer opened the log at the boundary of what already
                    // existed, so this cannot be a replay.
                    let logged_at = logged_at.and_then(|at| {
                        Instant::now().checked_sub(SystemTime::now().duration_since(at).ok()?)
                    });
                    let kind = std::mem::discriminant(&error.kind);
                    let Some(state) = detector.note_logged_error(error, logged_at) else {
                        continue;
                    };
                    // The log names the reset time; a modal does not. Whatever
                    // the dialog handler is holding of the same kind, this says
                    // it better. A superseded entry says nothing about it.
                    if pending_dialog_error
                        .as_ref()
                        .is_some_and(|p| std::mem::discriminant(&p.error.kind) == kind)
                    {
                        *pending_dialog_error = None;
                    }
                    emit_state(
                        signal_tx,
                        agent_id,
                        execution_generation,
                        &state,
                        last_emitted,
                        session_tailer,
                        status_tx,
                    )
                    .await;
                    // `emit_state` does not touch the status watch; the main
                    // loop's `update_status` closure does, and it is not in
                    // scope here. Reconnect reconciliation reads this, so the
                    // two must not disagree.
                    publish_snapshot_state(status_tx, last_emitted, state.clone());
                }
                // The CLI took queued text into the turn already running.
                // There is no boundary here to count against — the turn
                // never stopped — so the entry is matched by text, and
                // queued text this runtime never wrote matches nothing.
                crate::adapter::TailerEntry::QueuedInputConsumed { text } => {
                    // Same evidence as a `Start`: the CLI took queued text into
                    // a turn, which only the log can tell us.
                    *turn_state_forced = false;
                    // Consuming the entry and emitting a frame the control
                    // plane cannot apply is the one outcome worse than the
                    // duplicate this whole path exists to prevent: the
                    // entry is gone, so no later reap reports it, and the
                    // outbox row stays in flight forever with every
                    // successor stuck behind it. So decide what can be
                    // reported BEFORE touching the queue, and leave the
                    // entry to the reap when nothing can.
                    let matched_entry = delivery_queue
                        .iter()
                        .find(|entry| same_delivery_text(&entry.text, &text));
                    let matched_tagged = matched_entry.is_some_and(|entry| entry.id.is_some());
                    let matched_written_at = matched_entry.map(|entry| entry.queued_at);
                    let recovered = matched_written_at.is_some_and(|written_at| {
                        detector.note_logged_turn_input(Some(written_at));
                        confirm_logged_input(
                            detector,
                            status_tx,
                            last_emitted,
                            written_at,
                            matched_tagged,
                        )
                    });
                    // An error the provider reported after this text was
                    // written is its answer. The control plane settles a
                    // tagged id on that errored frame, and the reap only
                    // runs on an Idle a live error may never reach.
                    let reportable = deliverable_state(detector.state()).or_else(|| {
                        matched_written_at
                            .filter(|written_at| detector.error_answers_input(*written_at))
                            .map(|_| detector.state())
                    });
                    if let Some(state) = reportable {
                        let matched = delivery_queue
                            .iter()
                            .find(|entry| same_delivery_text(&entry.text, &text));
                        if matched
                            .is_some_and(|entry| entry.needs_turn_slot(turn_epochs, status_tx))
                        {
                            turn_epochs.note_top_level_input(status_tx);
                        }
                        let confirmed_input = matched.and_then(DeliveryEntry::owed_input);
                        let replay_input = matched.map(|entry| ReplayInput {
                            text: entry.text.clone(),
                            triggering_event_id: entry.input_signal.clone().flatten(),
                            delivery_attempt_id: None,
                            owns_turn: false,
                        });
                        let taken = take_delivery_by_text(status_tx, delivery_queue, &text);
                        if taken.is_some() {
                            // Absorbed rather than started: no `Start` will
                            // ever arrive to claim this prompt's queued
                            // turn.
                            turn_epochs.note_queued_turn_absorbed();
                            if !suppress {
                                replay.unanswered.extend(replay_input);
                            }
                            if let Some((input_text, triggering_event_id)) = confirmed_input {
                                let _ = signal_tx
                                    .send(Signal::InputSent {
                                        agent_id: agent_id.clone(),
                                        execution_generation,
                                        spawn_incarnation_id: crate::engine::signal_identity(
                                            status_tx,
                                        )
                                        .0,
                                        turn_epoch: Some(
                                            crate::engine::signal_identity(status_tx).1,
                                        ),
                                        text: input_text,
                                        timestamp: SystemTime::now(),
                                        triggering_event_id,
                                    })
                                    .await;
                            }
                        }
                        let started = taken.flatten();
                        if started.is_some() || recovered {
                            // Same force-emit escape hatch the `Start` arm
                            // uses: mid-turn the state is unchanged, and
                            // `emit_state_with_delivery`'s dedup would
                            // otherwise swallow the one frame the id has to
                            // ride out on.
                            last_emitted.state = None;
                            emit_state_with_delivery(
                                signal_tx,
                                agent_id,
                                execution_generation,
                                &state,
                                last_emitted,
                                session_tailer,
                                status_tx,
                                started,
                            )
                            .await;
                        }
                    }
                }
            }
        }
    }

    // The screen's settled preview, adopted only now: every message the log
    // just finalized has discarded its own, and every tool it reported
    // outranks it.
    let Some(state) = detector.adopt_preview(!suppress) else {
        return false;
    };
    publish_snapshot_state(status_tx, last_emitted, state.clone());
    emit_state(
        signal_tx,
        agent_id,
        execution_generation,
        &state,
        last_emitted,
        session_tailer,
        status_tx,
    )
    .await;
    true
}

/// `emit_state`, plus an optional tagged `deliveryAttemptId` to ride out on
/// this exact `AgentStateChanged`. Callers that popped a tagged id off
/// `TurnBoundary::Start` pass `last = None` (the force-emit escape hatch
/// also used by the interrupt-success path) so the dedup check below can
/// never swallow the one transition the id needs to reach the wire on.
// Each parameter is an independent `&mut` borrow of distinct supervisor
// state, so bundling them would only move the same borrows behind one
// lifetime-bound struct without reducing what the caller must hold.
#[allow(clippy::too_many_arguments)]
async fn emit_state_with_delivery(
    tx: &SignalSender,
    id: &AgentId,
    execution_generation: Option<u64>,
    state: &AgentState,
    last: &mut PublishedState,
    tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
    started_delivery_id: Option<String>,
) {
    publish_state(
        tx,
        id,
        execution_generation,
        state,
        last,
        tailer,
        status_tx,
        started_delivery_id,
        true,
    )
    .await
}

/// The publication funnel behind [`emit_state_with_delivery`].
/// `hold_screen_quota` is false only for a held screen cap whose grace ran
/// out, which goes out as it is.
#[allow(clippy::too_many_arguments)]
async fn publish_state(
    tx: &SignalSender,
    id: &AgentId,
    execution_generation: Option<u64>,
    state: &AgentState,
    last: &mut PublishedState,
    tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
    started_delivery_id: Option<String>,
    hold_screen_quota: bool,
) {
    if matches!(state, AgentState::Idle) && !mcp_allows_idle() {
        return;
    }
    let mut state = state.clone();
    // One cap, one report. Whichever producer sees the parked cap again —
    // a repaint, the session log, the modal — and whatever was published in
    // between, it is compared with the park and only new evidence (a reset or
    // live code the park lacked, a different reset) goes out. The control
    // plane matches a live code to the screen report it kept. A tagged
    // delivery start always goes out: its frame is the one carrier of the
    // delivery id, and the control plane settles the delivery on it.
    if let Some(park) = last
        .quota_park
        .as_ref()
        .filter(|_| state.is_quota_exceeded())
    {
        state = state.with_quota_evidence_from(park);
        if started_delivery_id.is_none() && state.same_reportable_state(park) {
            return;
        }
    }
    // What the screen already showed of this cap completes a report that
    // lacks it: a reset-less log entry or modal during the hold keeps the
    // screen's reset.
    if let Some(held) = last.held_screen_quota.as_ref() {
        state = state.with_quota_evidence_from(&AgentState::Errored(held.error.clone()));
    }
    // A new cap read off the screen (no provider code) waits for the session
    // log, which reports the same cap live a moment later. The log's report
    // replaces it; with no log entry inside the grace it goes out as it is.
    if let AgentState::Errored(error) = &state {
        if hold_screen_quota
            && started_delivery_id.is_none()
            && state.is_quota_exceeded()
            && error.provider_code.is_none()
            && tailer.is_some()
        {
            match last.held_screen_quota.as_mut() {
                Some(held) => {
                    let known = AgentState::Errored(held.error.clone());
                    if let AgentState::Errored(merged) = state.with_quota_evidence_from(&known) {
                        held.error = merged;
                    }
                }
                None => {
                    tracing::debug!(
                        agent = %id,
                        ?error,
                        "holding the on-screen quota error for the session log's report"
                    );
                    last.held_screen_quota = Some(PendingDialogError {
                        error: error.clone(),
                        deadline: Instant::now() + QUOTA_DIALOG_RESET_GRACE,
                        label: "quota banner",
                    });
                }
            }
            return;
        }
    }
    let state = &state;
    let epoch = crate::engine::signal_identity(status_tx).1;
    if last.epoch == epoch
        && last
            .state
            .as_ref()
            .is_some_and(|last| last.same_reportable_state(state))
    {
        return;
    }
    let was_subagent = matches!(
        last.state,
        Some(AgentState::Working(Some(WorkingActivity::Subagent(_))))
    );
    let is_subagent = matches!(
        state,
        AgentState::Working(Some(WorkingActivity::Subagent(_)))
    );
    last.note_published(state, epoch);
    let _ = tx
        .send(Signal::AgentStateChanged {
            agent_id: id.clone(),
            execution_generation,
            new_state: state.clone(),
            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
            turn_epoch: Some(crate::engine::signal_identity(status_tx).1),
            started_delivery_id,
            rss_bytes: None,
            cpu_percent: None,
            resource_refresh: None,
        })
        .await;

    if was_subagent && !is_subagent {
        if let Some(t) = tailer.as_mut() {
            for entry in t.force_finalize_subagents(false) {
                if let crate::adapter::TailerEntry::SubagentRun {
                    subagent_id,
                    agent_type,
                    description,
                    prompt,
                    response,
                    token_usage,
                } = entry
                {
                    let _ = tx
                        .send(Signal::SubagentMessage {
                            agent_id: id.clone(),
                            execution_generation,
                            spawn_incarnation_id: crate::engine::signal_identity(status_tx).0,
                            turn_epoch: Some(crate::engine::signal_identity(status_tx).1),
                            subagent_id,
                            agent_type,
                            description,
                            usage: None,
                            prompt,
                            response,
                            token_usage: Some(token_usage),
                        })
                        .await;
                }
            }
        }
    }
}

/// Poll until the agent's input field is empty (enter was consumed), retrying
/// `\r` on each 200 ms tick for up to 5 s total.
///
/// This replaces the old one-shot `sleep(300 ms) → drain → send \r once`
/// pattern which was unreliable when the CLI was slow to process the enter.
// Each parameter is an independent `&mut` borrow of distinct supervisor
// state, so bundling them would only move the same borrows behind one
// lifetime-bound struct without reducing what the caller must hold.
#[allow(clippy::too_many_arguments)]
async fn confirm_enter_submitted(
    session: &mut crate::pty::PtySession,
    detector: &mut crate::detector::StateDetector,
    last_emitted: &mut PublishedState,
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    output_rx: &mut mpsc::Receiver<Vec<u8>>,
    session_tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
    resume_warming: bool,
) -> bool {
    const TOTAL_MS: u64 = 5_000;
    const TICK_MS: u64 = 200;
    const MAX_TICKS: u64 = TOTAL_MS / TICK_MS;

    for attempt in 0..MAX_TICKS {
        tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
        while let Ok(bytes) = output_rx.try_recv() {
            for s in detector.on_bytes(&bytes) {
                if withholds_replayed_error(resume_warming, &s, detector) {
                    continue;
                }
                emit_state(
                    signal_tx,
                    agent_id,
                    execution_generation,
                    &s,
                    last_emitted,
                    session_tailer,
                    status_tx,
                )
                .await;
            }
        }
        // A quiet poll still settles a held error line: no later read may
        // arrive to do it, and the main loop's tick is not running.
        if let Some(s) = detector
            .settle_error_candidate(Instant::now())
            .filter(|s| !withholds_replayed_error(resume_warming, s, detector))
        {
            emit_state(
                signal_tx,
                agent_id,
                execution_generation,
                &s,
                last_emitted,
                session_tailer,
                status_tx,
            )
            .await;
        }
        match detector.composer_state() {
            ComposerState::Empty => return true,
            ComposerState::Text(..) => {
                let _ = session.write_all(b"\r").await;
                tracing::debug!(
                    agent = %agent_id,
                    attempt = attempt + 1,
                    "input still in field after send; retrying Enter"
                );
            }
            ComposerState::Absent => {}
        }
    }
    tracing::warn!(agent = %agent_id, "enter confirmation timed out; input may be stuck");
    false
}

/// After an ESC-style interrupt, resubmit any message the CLI bounced back into
/// the input field. Used only by adapters that opt in via
/// `resubmit_input_after_interrupt` (Claude).
///
/// Two post-ESC outcomes are possible and can't be told apart on the first
/// poll — Claude repaints a beat after the ESC:
///   - **idle at interrupt:** the just-submitted message *was* the running turn.
///     ESC cancels it and restores its text to the input field, unsent. We must
///     resubmit it (`\r`).
///   - **mid-turn at interrupt:** the message was queued behind the running turn.
///     ESC cancels that turn and the queued message runs on its own; the input
///     field stays empty. Nothing to resubmit.
///
/// So we watch for a short window rather than trusting the first (possibly
/// pre-repaint) empty reading: if the restored text appears we press `\r` and
/// keep pressing each tick until the prompt clears (submission confirmed), then
/// return. If the prompt stays empty for the whole window the message was queued
/// and is already running, so this is a no-op. The window (~1.2 s) comfortably
/// covers the observed ~200 ms ESC repaint while bounding the cost of the
/// no-op/mid-turn case.
// Each parameter is an independent `&mut` borrow of distinct supervisor
// state, so bundling them would only move the same borrows behind one
// lifetime-bound struct without reducing what the caller must hold.
#[allow(clippy::too_many_arguments)]
async fn resubmit_bounced_input_after_interrupt(
    session: &mut crate::pty::PtySession,
    detector: &mut crate::detector::StateDetector,
    last_emitted: &mut PublishedState,
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    output_rx: &mut mpsc::Receiver<Vec<u8>>,
    session_tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    status_tx: &watch::Sender<AgentRecord>,
    resume_warming: bool,
) {
    const TICK_MS: u64 = 100;
    const MAX_TICKS: u64 = 12; // ~1.2 s: comfortably covers the observed ~200 ms ESC repaint
    let mut resubmitted = false;

    for _ in 0..MAX_TICKS {
        tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
        while let Ok(bytes) = output_rx.try_recv() {
            for s in detector.on_bytes(&bytes) {
                if withholds_replayed_error(resume_warming, &s, detector) {
                    continue;
                }
                emit_state(
                    signal_tx,
                    agent_id,
                    execution_generation,
                    &s,
                    last_emitted,
                    session_tailer,
                    status_tx,
                )
                .await;
            }
        }
        // A quiet poll still settles a held error line: no later read may
        // arrive to do it, and the main loop's tick is not running.
        if let Some(s) = detector
            .settle_error_candidate(Instant::now())
            .filter(|s| !withholds_replayed_error(resume_warming, s, detector))
        {
            emit_state(
                signal_tx,
                agent_id,
                execution_generation,
                &s,
                last_emitted,
                session_tailer,
                status_tx,
            )
            .await;
        }
        match detector.composer_state() {
            ComposerState::Text(..) => {
                // Restored (or still-unsent) text sitting on the prompt — press `\r`
                // to (re)submit it. Retried each tick until the prompt clears, in
                // case the CLI is slow to consume the enter.
                let _ = session.write_all(b"\r").await;
                resubmitted = true;
            }
            ComposerState::Empty if resubmitted => {
                // Our `\r` cleared the prompt — the message is on its way.
                return;
            }
            ComposerState::Empty | ComposerState::Absent => {}
        }
        // Prompt empty and we've not seen the restored text: either the message
        // was queued mid-turn (running on its own — nothing to do) or the repaint
        // hasn't landed yet. Keep polling until the window elapses.
    }
    if resubmitted {
        tracing::warn!(agent = %agent_id, "post-interrupt resubmit: prompt still not clear after retries");
    }
}

fn native_wait_correction_input(adapter: &dyn Adapter) -> String {
    adapter.format_input(NATIVE_WAIT_CORRECTION)
}

/// Apply corrections the session tailer decoded from the agent's own tool calls
/// (see `claude_wait.rs`). The text is written and submitted first: Claude's TUI
/// queues an already-submitted message while a turn is running, so a `Steer` is
/// simply read when the turn ends, and an `Interrupt` cancels the turn so the
/// queued correction is processed immediately. Returns whether it interrupted
/// the running turn.
async fn apply_native_wait_decisions(
    session: &mut PtySession,
    adapter: &Arc<dyn Adapter>,
    session_tailer: &mut Option<Box<dyn crate::adapter::SessionTailer>>,
    agent_id: &AgentId,
    status_tx: &watch::Sender<AgentRecord>,
    delivery_queue: &mut VecDeque<DeliveryEntry>,
) -> bool {
    let Some(tailer) = session_tailer.as_mut() else {
        return false;
    };
    // Strongest decision wins: several polls can close in one read.
    let Some(decision) = tailer
        .take_wait_decisions()
        .into_iter()
        .max_by_key(|decision| match decision {
            WaitDecision::Continue => 0,
            WaitDecision::Steer => 1,
            WaitDecision::Interrupt => 2,
        })
        .filter(|decision| *decision != WaitDecision::Continue)
    else {
        return false;
    };
    if composer_write_blocked(delivery_queue) {
        return false;
    }
    tracing::warn!(
        agent = %agent_id,
        ?decision,
        "native wait loop detected; correcting"
    );
    let text = native_wait_correction_input(adapter.as_ref());
    if session.write_all(text.as_bytes()).await.is_err() {
        return false;
    }
    // Runtime-originated correction — never a tagged outbox delivery.
    push_delivery_entry(status_tx, delivery_queue, None, NATIVE_WAIT_CORRECTION);
    if !text.ends_with('\r') && !text.ends_with('\n') {
        let _ = session.write_all(b"\r").await;
    }
    if decision != WaitDecision::Interrupt {
        return false;
    }
    // The turn is abandoned: clear the tailer's turn-in-progress state so a
    // stale non-terminal turn cannot keep `Idle` suppressed.
    if let Some(tailer) = session_tailer.as_mut() {
        tailer.reset_turn_state();
    }
    match adapter.interrupt_method() {
        // For Claude this is a single ESC: the correction above is already
        // written AND submitted, so cancelling the running turn lets it run
        // immediately. Being mid-turn by construction, the input field is
        // empty and no resubmit follow-up is needed.
        InterruptMethod::CustomBytes(bytes) => session.write_all(bytes).await.is_ok(),
        InterruptMethod::PtyInterrupt => {
            let interrupted = session.send_interrupt().await.is_ok();
            if interrupted {
                if let Some(clear) = adapter.clear_input_sequence() {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    let _ = session.write_all(clear).await;
                }
            }
            interrupted
        }
        InterruptMethod::ProcessSignal(_) => {
            tracing::warn!(
                agent = %agent_id,
                "native wait interrupt skipped: signal-based interrupt would kill the turn owner"
            );
            false
        }
    }
}

/// Adapter facts published by one execution. Snapshot the session and its
/// export locations together so a reconnect cannot relabel a rollout.
#[derive(Clone, Debug, Default)]
pub struct SessionExportFacts {
    pub session_id: Option<String>,
    pub http_base_url: Option<String>,
    pub codex_rollout_path: Option<PathBuf>,
}

#[derive(Default, Debug)]
pub struct LiveSessionFacts(std::sync::Mutex<SessionExportFacts>);

impl LiveSessionFacts {
    pub fn snapshot(&self) -> SessionExportFacts {
        self.0.lock().map(|facts| facts.clone()).unwrap_or_default()
    }

    pub fn set_http_base_url(&self, url: &str) {
        if let Ok(mut facts) = self.0.lock() {
            facts.http_base_url = Some(url.to_owned());
        }
    }

    pub fn set_session(&self, id: &str, rollout: Option<&std::path::Path>) {
        if let Ok(mut facts) = self.0.lock() {
            facts.session_id = Some(id.to_owned());
            facts.codex_rollout_path = rollout.map(PathBuf::from);
        }
    }
}

pub struct SupervisorHandle {
    pub repo_binding: Option<crate::repo::RepoBinding>,
    pub store_marker: Option<crate::repo::StoreOwnerMarker>,
    pub workspace_root: Option<crate::safe_remove::PinnedRoot>,
    pub tx: mpsc::UnboundedSender<SupervisorMsg>,
    pub status_rx: watch::Receiver<AgentRecord>,
    /// If set, the engine cleans up this worktree on agent stop.
    pub repo_root: Option<std::path::PathBuf>,
    pub worktree_path: Option<std::path::PathBuf>,
    /// Stable `<bucket>/<agent>` key beneath the admitted worktrees descriptor.
    pub worktree_relative: Option<std::path::PathBuf>,
    /// Monotonic teardown intent. Once false-keep cleanup is requested, a
    /// later StopAgent cannot downgrade the same execution to keep files.
    pub cleanup_required: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Per-agent playwright daemon cache dir (`XDG_CACHE_HOME`). Used for
    /// playwright teardown (close-all) and playwright session polling.
    pub playwright_cache_dir: Option<std::path::PathBuf>,
    /// Per-agent artifacts dir for playwright captures.
    pub artifacts_dir: Option<std::path::PathBuf>,
    pub agent_root: Option<crate::safe_remove::PinnedRoot>,
    /// Join handle for the supervisor task. Used by `stop_all_agents` to
    /// wait for the supervisor to finish (and thus for `AgentExited` to be
    /// emitted) before the WS session closes.
    pub join: tokio::task::JoinHandle<()>,
    /// See [`LiveSessionFacts`]. Always present; empty for PTY-mode adapters,
    /// which publish nothing here.
    pub live_facts: std::sync::Arc<LiveSessionFacts>,
    pub(crate) completion: crate::engine::TerminalCompletion,
    /// `submit_result` flush requests for this agent's supervisor. `None` for
    /// handles with no supervisor git observation.
    pub(crate) repository_flush: Option<mpsc::UnboundedSender<RepositoryFlushReply>>,
}

/// Decide whether to emit the debounced `Idle` signal.
///
/// `Idle` is emitted only once the detector has been continuously idle for the
/// debounce window AND the screen detector reports `Idle` AND the session log
/// says the turn is complete. The `!turn_in_progress` guard prevents a spurious
/// `Idle` during a long model-generation gap (large context / extended
/// thinking) where the screen shows no spinner for longer than the idle
/// threshold even though the model still owes output. When this
/// returns `false` because of `turn_in_progress`, the caller keeps the idle
/// debounce armed so `Idle` fires on a later tick once the turn finishes.
///
/// `detector_is_idle` must combine `StateDetector::state()` with a live
/// `StateDetector::screen_reads_idle` reading. The state on its own is sticky:
/// once a frozen content area has put the detector into `Idle`, a spinner
/// repainting below the content cut takes `is_idle` back to `false` without
/// producing any transition that would leave the state. `turn_in_progress`
/// normally covers that window, but it is exactly what the force-idle backstop
/// wipes — and then nothing does.
fn should_emit_debounced_idle(
    debounce_elapsed: bool,
    detector_is_idle: bool,
    turn_in_progress: bool,
) -> bool {
    debounce_elapsed && detector_is_idle && !turn_in_progress
}

/// Time-based backstop that force-emits `Idle` even while the session log still
/// reports `turn_in_progress`.
///
/// The `turn_in_progress` guard in `should_emit_debounced_idle` suppresses `Idle`
/// until the turn's terminal marker (terminal assistant `stop_reason` /
/// `turn_duration` line) arrives. When a turn genuinely hangs — the model owes a
/// response after a tool_result but never produces one, so no terminal marker is
/// ever written — that flag latches `true` forever and the agent strands in
/// `Working` on the control plane (e.g. a validation pass stuck `running`),
/// even though the screen detector has long since settled at the idle prompt.
/// The backstop can emit `Idle` regardless of the turn flag once the idle
/// backstop window elapses. That window is keyed off the heartbeat
/// and deliberately much longer than `idle_debounce`, so a brief no-spinner
/// generation gap cannot trigger the backstop.
///
/// The latched detector state cannot prove continuous screen idle. A spinner
/// can repaint during a quiet tool call without changing the content area,
/// leaving `StateDetector::state()` at `Idle` even though the screen reads busy.
/// The backstop also requires `screen_idle_elapsed`: uninterrupted live
/// `StateDetector::screen_reads_idle` readings for the whole window. A busy
/// reading resets that clock.
fn should_force_idle_backstop(
    backstop_elapsed: bool,
    detector_is_idle: bool,
    screen_idle_elapsed: bool,
) -> bool {
    backstop_elapsed && detector_is_idle && screen_idle_elapsed
}

/// Final `Idle` gate: a debounced or backstop-forced `Idle` is emitted only
/// when no live background shell withholds it ([`BackgroundShellVeto`]).
fn idle_emission_allowed(debounced: bool, forced: bool, shell_withholds: bool) -> bool {
    (debounced || forced) && !shell_withholds
}

/// Whether the background-tasks nudge may run: Claude's `↓ to manage` footer
/// is visible, or the [`BackgroundShellVeto`] holds `Idle` back for a live
/// shell. The second covers a screen that lost the footer while the shell runs.
///
/// Never while the agent is parked on a quota cap: each nudge starts a turn,
/// the turn hits the cap again, and the cap is reported again.
fn background_nudge_admitted(footer: bool, shell_withholds: bool, quota_parked: bool) -> bool {
    (footer || shell_withholds) && !quota_parked
}

/// Whether the agent is sitting out a quota cap, published, held for the
/// session log, or raised by the rate-limit modal and not yet published.
fn quota_parked(published: &PublishedState, pending: &Option<PendingDialogError>) -> bool {
    published.quota_parked()
        || pending
            .as_ref()
            .is_some_and(|p| matches!(p.error.kind, AgentErrorKind::QuotaExceeded(_)))
}

/// The detector transitions a tick sampled, minus the `Working` ones the
/// drain right after made stale. `on_tick` runs before `drain_and_emit`, and
/// when that drain hands the detector a quota cap from the session log, a
/// `Working` sampled a moment earlier would publish recovery from a cap the
/// agent is now sitting out. A preview the drain adopted is newer than any
/// `Working` sampled before it, too: publishing one after it would overwrite
/// the label the detector still holds.
fn tick_transitions_after_drain(
    transitions: Vec<AgentState>,
    quota_after_drain: bool,
    preview_adopted: bool,
) -> Vec<AgentState> {
    if !quota_after_drain && !preview_adopted {
        return transitions;
    }
    transitions
        .into_iter()
        .filter(|s| !matches!(s, AgentState::Working(_)))
        .collect()
}

/// Backoff of the background-tasks nudge across one episode of background
/// work: the first nudge needs only the quiet window, the second waits
/// [`StallPolicy::background_nudge_second`] after the first, and every later
/// one [`StallPolicy::background_nudge_repeat`] after the previous. A
/// long-running test the agent is legitimately waiting on is therefore not
/// re-nudged every quiet window. [`reset`](Self::reset) starts a new episode
/// once no background shell is alive.
#[derive(Debug, Default)]
struct BackgroundNudgeBackoff {
    sent: u32,
    last_sent: Option<Instant>,
}

impl BackgroundNudgeBackoff {
    /// Whether the schedule admits a nudge at `now`. The PTY quiet window is
    /// checked separately.
    fn due(&self, now: Instant, policy: &StallPolicy) -> bool {
        let Some(last) = self.last_sent else {
            return true;
        };
        let gap = if self.sent <= 1 {
            policy.background_nudge_second
        } else {
            policy.background_nudge_repeat
        };
        now.duration_since(last) >= gap
    }

    /// Whether a nudge has been sent in the current episode.
    fn in_episode(&self) -> bool {
        self.sent > 0
    }

    fn record_sent(&mut self, now: Instant) {
        self.sent += 1;
        self.last_sent = Some(now);
    }

    fn reset(&mut self) {
        *self = Self::default();
    }
}

/// How often [`BackgroundShellVeto::refresh`] rescans `/proc` while the
/// detector sits in `Idle`.
const BACKGROUND_SHELL_PROBE_INTERVAL: Duration = Duration::from_secs(1);

/// Process-tree veto on `Idle` while the CLI runs a background shell.
///
/// The screen guard for background shells is Claude's `↓ to manage` footer
/// ([`ScreenParser::is_idle`]). If the screen looks idle with a
/// `run_in_background` test still alive, idle rest can kill the run.
/// This veto reads the CLI's direct children instead: while one carries the
/// adapter's [`Adapter::background_shell_marker`], the supervisor neither
/// emits `Idle` (debounced or backstop-forced) nor publishes it in the
/// `AgentRecord` that reconnect `ActiveAgents` snapshots read.
struct BackgroundShellVeto {
    marker: Option<&'static str>,
    pid: u32,
    checked_at: Option<Instant>,
    alive: bool,
    /// Set once the current withheld interval has been logged.
    logged: bool,
}

impl BackgroundShellVeto {
    fn new(marker: Option<&'static str>, pid: u32) -> Self {
        Self {
            marker,
            pid,
            checked_at: None,
            alive: false,
            logged: false,
        }
    }

    /// Whether a probe is due at `now`. Always false without a marker.
    fn probe_due(&self, now: Instant) -> bool {
        self.marker.is_some()
            && self
                .checked_at
                .is_none_or(|at| now.duration_since(at) >= BACKGROUND_SHELL_PROBE_INTERVAL)
    }

    /// Record a probe result taken at `now`.
    fn record(&mut self, now: Instant, alive: bool) {
        self.checked_at = Some(now);
        if !alive {
            self.logged = false;
        }
        self.alive = alive;
    }

    /// Rescan `/proc` if a probe is due.
    async fn refresh(&mut self, now: Instant) {
        if !self.probe_due(now) {
            return;
        }
        let (Some(marker), pid) = (self.marker, self.pid) else {
            return;
        };
        let alive = crate::blocking::run_short_blocking(move || {
            crate::engine::process_tree::has_child_with_cmdline(pid, marker)
        })
        .await
        .unwrap_or(false);
        self.record(now, alive);
    }

    /// Forget the last reading. Called when the detector leaves `Idle`, so the
    /// next idle interval starts with a fresh probe.
    fn reset(&mut self) {
        self.checked_at = None;
        self.alive = false;
        self.logged = false;
    }

    fn withholds_idle(&self) -> bool {
        self.marker.is_some() && self.alive
    }

    /// The state to publish for `state`: `Idle` reads as `Working(None)` while
    /// a background shell is alive.
    fn published(&self, state: &AgentState) -> AgentState {
        if self.withholds_idle() && matches!(state, AgentState::Idle) {
            AgentState::Working(None)
        } else {
            state.clone()
        }
    }

    /// True once per withheld interval, for a single log line.
    fn take_log_slot(&mut self) -> bool {
        !std::mem::replace(&mut self.logged, true)
    }
}

/// Decide whether to auto-send a runtime dialog's response on this frame.
///
/// Returns `true` only on the rising edge: the dialog's detect substrings are on
/// screen now AND we have not already answered this appearance. `handled` is
/// updated in place — set `true` when we answer (so we don't re-send while the
/// same dialog persists across repaint frames), and reset to `false` when the
/// dialog is no longer on screen (so a genuine later re-appearance is answered
/// again). Without this guard the response is re-sent every frame, flooding the
/// composer when the keystroke lands as text instead of dismissing the dialog.
fn should_answer_runtime_dialog(detect_matches: bool, handled: &mut bool) -> bool {
    if detect_matches {
        if *handled {
            false
        } else {
            *handled = true;
            true
        }
    } else {
        *handled = false;
        false
    }
}

/// How many times one startup dialog's response may be written per spawn.
pub const MAX_STARTUP_DIALOG_ATTEMPTS: u32 = 5;
/// How long a startup dialog must sit frozen before its answer is re-sent.
pub const STARTUP_DIALOG_RETRY_INTERVAL: Duration = Duration::from_millis(1500);

/// What we have written for one startup dialog handler, and when.
#[derive(Debug, Default, Clone, Copy)]
struct StartupDialogAttempt {
    attempts: u32,
    last_sent: Option<Instant>,
    /// Hash of the screen as it stood when we last wrote the response. The
    /// retry gate compares against it, so "nothing moved" is provable rather
    /// than assumed.
    sent_screen_hash: u64,
    capped_logged: bool,
}

/// How long a dialog-raised error waits for the session log to complete it.
///
/// The rate-limit modal proves the account is capped but never says when the
/// window reopens, and that instant is the whole difference between an agent the
/// scheduler brings back by itself and one a person has to notice. The provider
/// writes the banner — reset time included — to the session log at the moment it
/// draws the modal (08:12:08.006Z, in the capture this was traced from), and the
/// tailer reads on inotify with a one-second fallback, drained every 200 ms.
///
/// So the error waits. Three seconds is several times the worst latency on that
/// path, and it is spent holding one signal back rather than publishing a state
/// we are about to learn is incomplete: a reset-less quota error arms no retry
/// marker AND queues Slack copy telling a person to restart the agent, and
/// nothing downstream ever corrects a notice once it is queued.
const QUOTA_DIALOG_RESET_GRACE: Duration = Duration::from_secs(3);

/// An error a [`DialogHandler`] raised, held back until the session log has had
/// its chance to supply what the dialog could not.
#[derive(Debug, Clone)]
struct PendingDialogError {
    error: AgentError,
    /// When to give up waiting and emit as-is.
    deadline: Instant,
    /// For the log line, so an incomplete emission names the dialog it came from.
    label: &'static str,
}

/// Arm the error a runtime dialog's appearance proves, or decline to.
///
/// Two refusals, both about not inventing a fact:
///
/// * **While resume warm-up is running.** `--resume` repaints the old
///   transcript, and a dialog's anchors can appear in replayed content. Every
///   other replayed error transition is suppressed for the same window; this one
///   would otherwise be the exception that reports a cap the account does not
///   have.
/// * **When the detector already holds an error of this kind.** Something with
///   better evidence got here first — the session log, or the screen classifier
///   — and the dialog's version is the poorer one. It carries no reset time, so
///   letting it land would *erase* the instant that makes the block recoverable.
///   Matching on the discriminant and not on equality is the point: two
///   `QuotaExceeded` values differing only in their reset time are the same
///   fact, and the one already recorded knows more.
fn arm_dialog_error(
    agent_id: &AgentId,
    dialog: &DialogHandler,
    kind: AgentErrorKind,
    detector: &StateDetector,
    resume_warming: bool,
    pending: &mut Option<PendingDialogError>,
) {
    if resume_warming {
        tracing::debug!(
            agent = %agent_id,
            dialog = dialog.label,
            "not raising the dialog's error during resume warm-up — the screen may be a replay"
        );
        return;
    }
    if let AgentState::Errored(existing) = detector.state() {
        if std::mem::discriminant(&existing.kind) == std::mem::discriminant(&kind) {
            tracing::debug!(
                agent = %agent_id,
                dialog = dialog.label,
                existing = ?existing.kind,
                "dialog error already reported with better evidence — leaving it alone"
            );
            return;
        }
    }
    tracing::warn!(
        agent = %agent_id,
        dialog = dialog.label,
        ?kind,
        "runtime dialog raised an agent error"
    );
    *pending = Some(PendingDialogError {
        error: AgentError {
            kind,
            // Live evidence: this modal is chrome the CLI is drawing right now,
            // not text read back off a repainted screen. See
            // `CLAUDE_QUOTA_LIVE_CODE`.
            provider_code: Some(crate::adapter::claude::CLAUDE_QUOTA_LIVE_CODE.to_string()),
            message: Some(format!(
                "The CLI raised its {} and the runtime answered it.",
                dialog.label
            )),
        },
        deadline: Instant::now() + QUOTA_DIALOG_RESET_GRACE,
        label: dialog.label,
    });
}

/// Decide whether to write a startup dialog's response on this observation.
///
/// Answering once and marking the handler done forever can strand a session.
/// In one recording the CLI took Down, dropped Enter, repainted the
/// trust menu on its original option and then produced no further output for
/// the rest of the session. The handler matched again and was skipped.
///
/// So a handler may be answered up to [`MAX_STARTUP_DIALOG_ATTEMPTS`] times,
/// and a repeat needs three things:
///
/// * the detect still matches — the dialog is still up;
/// * [`STARTUP_DIALOG_RETRY_INTERVAL`] has passed, so a burst of repaint frames
///   cannot turn into a burst of keystrokes;
/// * the screen is byte-identical to the one we last wrote against.
///
/// That last condition is the important one. Claude leaves an *answered* dialog
/// painted in the transcript area, so "the detect still matches" is not evidence
/// the answer was lost — it is the normal state after a successful answer, and
/// retrying on it alone can flood the composer with `1`s.
/// A screen that has not changed one byte since we typed at it is a
/// CLI that did not react.
///
/// `attempts` is never reset. A startup dialog has no legitimate reason to need
/// a sixth answer, and never resetting is what stops two handlers that hand the
/// pointer back and forth from looping for the life of the spawn.
fn should_answer_startup_dialog(
    detect_matches: bool,
    screen_hash: u64,
    now: Instant,
    state: &StartupDialogAttempt,
) -> bool {
    if !detect_matches || state.attempts >= MAX_STARTUP_DIALOG_ATTEMPTS {
        return false;
    }
    match state.last_sent {
        None => true,
        Some(sent) => {
            now.duration_since(sent) >= STARTUP_DIALOG_RETRY_INTERVAL
                && screen_hash == state.sent_screen_hash
        }
    }
}

/// When the supervisor gives up on an agent that stopped making progress —
/// during startup (`after_spawn` + `quiet`) or mid-turn (`turn_quiet`).
///
/// Values rather than constants so a test does not have to spend the real wall
/// clock to reach them.
#[derive(Debug, Clone, Copy)]
pub struct StallPolicy {
    /// Minimum age of the spawn before a startup stall may be reported.
    pub after_spawn: Duration,
    /// Minimum silence on the PTY before a startup stall may be reported.
    pub quiet: Duration,
    /// Minimum silence on the PTY before a mid-turn wedge may be reported.
    pub turn_quiet: Duration,
    /// Minimum silence on the PTY before any background-tasks nudge is sent.
    pub background_nudge_quiet: Duration,
    /// Minimum gap between the first and second background-tasks nudge of one
    /// episode (an episode ends when no background shell is alive).
    pub background_nudge_second: Duration,
    /// Minimum gap between every later background-tasks nudge of an episode.
    pub background_nudge_repeat: Duration,
}

impl Default for StallPolicy {
    fn default() -> Self {
        Self {
            // Past the slowest legitimate startup hold we know of (the effort
            // recommendation dialog holds the screen ~18 s), and well inside
            // the 120 s heartbeat that would otherwise be the first sign.
            after_spawn: Duration::from_secs(45),
            quiet: Duration::from_secs(30),
            // The screen can only change when there is output, and a live
            // Claude repaints its spinner and elapsed counter several times a
            // second, so PTY silence IS a frozen screen and needs no
            // fingerprinting. 120 s matches the heartbeat window: long enough
            // that no repaint gap reaches it, short enough that a human is not
            // the first to notice.
            turn_quiet: Duration::from_secs(120),
            background_nudge_quiet: Duration::from_secs(300),
            background_nudge_second: Duration::from_secs(600),
            background_nudge_repeat: Duration::from_secs(900),
        }
    }
}

/// Decide whether to report a spawn that never reached its first prompt.
///
/// A frozen PTY can strand an agent in `starting` without operator intervention.
/// The heartbeat cannot fix this: the control plane's only action on
/// `AgentInactivityObserved` is force-stopping an agent that was already asked to shut
/// down, the lifecycle reducer treats the event as a no-op, and the transcript
/// row is verbose-only. The `Errored` state the heartbeat path can raise beside
/// it is gated on an ambiguous delivery, and nothing had ever been sent.
///
/// Both clocks are required. Time since spawn alone would fire on a startup
/// that is slow but alive; silence alone would fire on a healthy agent idling
/// between turns. Together they describe a CLI that came up, stopped, and never
/// reached a prompt.
/// Whether the CLI has plainly started: debounced Idle, the live screen
/// reading idle, its prompt visible behind a human-gated error banner, or a
/// credential failure its own signed-out chrome confirms. The last two matter
/// because such a banner holds the parser out of Idle on purpose (see
/// `ClaudeScreenParser::is_idle`): a CLI parked on a live one at its prompt is
/// not a stalled startup, and neither is a resumed one that repaints an old
/// banner when there is no session log to tell the two apart.
fn cli_reached_prompt(detector: &StateDetector) -> bool {
    matches!(detector.state(), AgentState::Idle)
        || detector.screen_reads_idle()
        || detector.screen_reads_prompt()
        || detector.auth_failure_is_live()
}

/// During resume warm-up the CLI repaints its pre-restart transcript, and an
/// error line in it re-classifies as `Errored`. Such a state is withheld from
/// every publication (signal and status snapshot) until the live screen proves
/// it current (`error_is_live`): an error painted after this incarnation's
/// first write, or a signed-out footer. Where the detector requires proof for
/// human-gated banners it never enters such a state from a replayed one, so
/// this withholds only quota and retryable errors there.
fn withholds_replayed_error(
    resume_warming: bool,
    state: &AgentState,
    detector: &StateDetector,
) -> bool {
    resume_warming && matches!(state, AgentState::Errored(_)) && !detector.error_is_live()
}

/// Whether the CLI has settled at its prompt: debounced Idle, or parked there
/// on a failure that will not read Idle until a person acts and is known to be
/// current: a credential failure the live signed-out chrome confirms, or a
/// human-gated one the session log or the footer proved. Any of these ends
/// resume warm-up (the screen is known to be current) and startup dialog
/// navigation.
fn settled_at_prompt(detector: &StateDetector) -> bool {
    matches!(detector.state(), AgentState::Idle)
        || detector.auth_failure_is_live()
        || detector.human_gate_is_proven()
}

fn should_report_startup_stall(
    first_idle_seen: bool,
    already_reported: bool,
    since_spawn: Duration,
    since_activity: Duration,
    policy: &StallPolicy,
) -> bool {
    !first_idle_seen
        && !already_reported
        && since_spawn >= policy.after_spawn
        && since_activity >= policy.quiet
}

const SUPERVISOR_TICK_PERIOD: Duration = Duration::from_millis(200);
const TURN_OBSERVATION_MAX_GAP: Duration =
    Duration::from_millis(SUPERVISOR_TICK_PERIOD.as_millis() as u64 * 5);

/// A quiet window contains only time during which the supervisor keeps observing.
struct TurnStallObservation {
    last_checkpoint: Instant,
    quiet_started: Instant,
}

impl TurnStallObservation {
    fn new(now: Instant) -> Self {
        Self {
            last_checkpoint: now,
            quiet_started: now,
        }
    }

    fn checkpoint(&mut self, now: Instant) -> bool {
        let interrupted =
            now.saturating_duration_since(self.last_checkpoint) > TURN_OBSERVATION_MAX_GAP;
        self.last_checkpoint = now;
        if interrupted {
            self.quiet_started = now;
        }
        interrupted
    }

    fn quiet_for(&self, now: Instant, last_activity: Instant) -> Duration {
        now.saturating_duration_since(self.quiet_started.max(last_activity))
    }
}

/// Decide whether to report a turn that stopped making progress.
///
/// The wedge this exists for: Claude's removal circuit breaker prompts even
/// under `bypassPermissions`, and an unanswered prompt emits nothing. Agent
/// 2633 sat in `Working(ToolCall("Bash"))` on one for ~57 minutes with nothing
/// in the UI. `AgentInactivityObserved` does not cover it (the lifecycle reducer
/// treats the event as a no-op) and [`should_report_startup_stall`] does not
/// either — it is gated on `!first_idle_seen`, so it only ever sees a spawn
/// that never came up.
///
/// PTY silence is the whole signal. A screen can only change when there is
/// output, and a live Claude repaints its spinner and elapsed counter several
/// times a second, so `since_activity` past `turn_quiet` means a frozen screen
/// without rendering one.
///
/// What silence does NOT mean is wedged, and the activity match is exhaustive
/// so that a `WorkingActivity` added later has to be classified here rather
/// than defaulting into a false report:
///
/// * `AskingUser` holds a static screen for as long as the user takes.
/// * `Compacting` is one API call — the two auto-compactions in the session
///   that motivated this took 116 s and 140 s, either of which would land on a
///   120 s window.
/// * `Retrying` is a provider back-off sleep.
///
/// Backgrounded shells, monitors and agents are quiet for the same innocent
/// reason, but they are not visible in the state — the caller excludes them
/// from the screen, after this returns true.
fn should_report_turn_stall(
    first_idle_seen: bool,
    last_report: Option<Instant>,
    state: &AgentState,
    last_activity: Instant,
    since_activity: Duration,
    policy: &StallPolicy,
) -> bool {
    let reportable_activity = match state {
        AgentState::Working(activity) => match activity {
            None
            | Some(WorkingActivity::ToolCall(_))
            | Some(WorkingActivity::Subagent(_))
            | Some(WorkingActivity::McpToolCall(_))
            | Some(WorkingActivity::Responding(_)) => true,
            Some(WorkingActivity::AskingUser(_))
            | Some(WorkingActivity::Compacting)
            | Some(WorkingActivity::Retrying { .. }) => false,
        },
        AgentState::Starting | AgentState::Idle | AgentState::Errored(_) => false,
    };

    first_idle_seen
        && reportable_activity
        && since_activity >= policy.turn_quiet
        // Report once per wedge: re-arm only after the agent has moved again.
        && last_report.is_none_or(|reported| reported < last_activity)
}

/// The sentence a wedged turn carries into `AgentError::message`.
///
/// Same reasoning as [`describe_startup_stall`]: `last_error_message` is what
/// the sidebar tooltip renders, so whoever finds the red dot should learn the
/// cause from it. Here that means naming the prompt left on screen, which is
/// the difference between "restart it" and "your agent is waiting on a
/// question nobody answered".
fn describe_turn_stall(
    dialogs: &[DialogHandler],
    screen: &str,
    since_activity: Duration,
) -> String {
    let lower = screen.to_lowercase();
    if let Some(dialog) = dialogs.iter().find(|dialog| dialog.matches(&lower)) {
        return format!(
            "The turn has been silent for {}s with the {} on screen, unanswered.",
            since_activity.as_secs(),
            dialog.label
        );
    }
    match screen.lines().rev().find(|line| !line.trim().is_empty()) {
        Some(last) => format!(
            "The turn has been silent for {}s. The screen ends with: {}",
            since_activity.as_secs(),
            last.trim()
        ),
        None => format!(
            "The turn has been silent for {}s on an empty screen.",
            since_activity.as_secs()
        ),
    }
}

/// Stable hash of a rendered screen, for "did anything move?" comparisons.
fn screen_fingerprint(screen: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    screen.hash(&mut hasher);
    hasher.finish()
}

/// The sentence a stalled spawn carries into `AgentError::message`.
///
/// `message` and not just `provider_code`, because `last_error_message` is what
/// the sidebar tooltip renders and `last_error_provider_code` is persisted but
/// shown nowhere. Whoever finds the red dot should learn the cause from it.
fn describe_startup_stall(
    dialogs: &[DialogHandler],
    states: &[StartupDialogAttempt],
    screen: &str,
    since_spawn: Duration,
) -> String {
    let lower = screen.to_lowercase();
    let blocking = dialogs
        .iter()
        .enumerate()
        .find(|(_, dialog)| dialog.matches(&lower));
    match blocking {
        Some((i, dialog)) => format!(
            "The CLI is stuck on its {} and never reached a prompt. The runtime answered it {} time(s) with no reaction.",
            dialog.label, states[i].attempts
        ),
        None => format!(
            "The CLI produced no output for {}s after spawn and never reached a prompt.",
            since_spawn.as_secs()
        ),
    }
}

/// One pass over the startup dialog handlers against the current screen.
///
/// Called from the PTY-output arm *and* from the tick arm. The tick call is not
/// redundant: a CLI wedged on a dialog emits nothing, so an output-driven check
/// alone never looks at it again.
#[allow(clippy::too_many_arguments)]
async fn answer_startup_dialogs(
    agent_id: &AgentId,
    dialogs: &[DialogHandler],
    states: &mut [StartupDialogAttempt],
    detector: &StateDetector,
    session: &mut PtySession,
    leaked_answer: &mut Option<char>,
    leak_clear_attempts: &mut u32,
    leak_watch_frames: &mut u32,
) {
    if dialogs.is_empty() {
        return;
    }
    let screen = detector.screen_contents();
    let lower = screen.to_lowercase();
    let hash = screen_fingerprint(&screen);
    let now = Instant::now();

    for (i, dialog) in dialogs.iter().enumerate() {
        let detect_matches = dialog.matches(&lower);
        if should_answer_startup_dialog(detect_matches, hash, now, &states[i]) {
            let attempt = states[i].attempts + 1;
            tracing::info!(
                agent = %agent_id,
                dialog = dialog.label,
                attempt,
                "auto-navigating startup dialog"
            );
            let _ = session.write_all(dialog.response).await;
            states[i].attempts = attempt;
            states[i].last_sent = Some(now);
            states[i].sent_screen_hash = hash;
            if let Some(c) = leak_watch_char(dialog.response) {
                *leaked_answer = Some(c);
                *leak_clear_attempts = 0;
                *leak_watch_frames = 0;
            }
        } else if detect_matches
            && states[i].attempts >= MAX_STARTUP_DIALOG_ATTEMPTS
            && !states[i].capped_logged
        {
            states[i].capped_logged = true;
            tracing::warn!(
                agent = %agent_id,
                dialog = dialog.label,
                attempts = states[i].attempts,
                "startup dialog still on screen after every answer attempt — the CLI is not reacting"
            );
        }
    }
}

const FEEDBACK_SETTLING: &str = "session log still settling";

fn quoted_survey(text: &str) -> Option<String> {
    let tail = &text[text.floor_char_boundary(text.len().saturating_sub(2048))..];
    let lower = tail.to_ascii_lowercase();
    (lower.contains("doing this session") || lower.contains("look at your session transcript"))
        .then(|| lower.split_whitespace().collect())
}

fn live_feedback(
    adapter: &dyn Adapter,
    screen: &str,
    replay: &ClaudeReplay,
    turn: Option<bool>,
) -> Option<FeedbackRequest> {
    if turn != Some(false) {
        return None;
    }
    let request = adapter.screen_parser().detect_feedback_request(screen)?;
    if let Some(text) = &replay.quoted_survey {
        let question: String = request
            .question
            .to_ascii_lowercase()
            .split_whitespace()
            .collect();
        if text.contains(&question)
            && request
                .options
                .iter()
                .all(|opt| text.contains(&format!("{}:", opt.key)))
        {
            return None;
        }
    }
    Some(request)
}

/// Decide whether to emit `FeedbackRequested` for the inline survey prompt
/// currently on screen, given the last request already emitted.
///
/// Content equality is the dedup key. The prompt stays on screen until the user
/// answers it, so the same request detected on every repaint must emit exactly
/// once (`last == Some(current)` → `false`). A *different* prompt is a new event
/// — which is what carries Claude's two-step survey: answering the quality
/// question swaps in the transcript-sharing question, and the user must be able
/// to answer that one too.
fn should_emit_feedback(last: Option<&FeedbackRequest>, current: &FeedbackRequest) -> bool {
    last != Some(current)
}

/// Whether `option` is a key actually offered by the prompt on screen.
///
/// Guards the PTY write in `ProvideFeedback`: the survey's two steps have
/// disjoint key sets (`1/2/3/0` vs `y/n/d`), so an answer aimed at a prompt that
/// has since been replaced must be dropped rather than typed — a key the live
/// prompt does not accept lands in the composer as text instead of dismissing it.
fn feedback_option_is_offered(request: &FeedbackRequest, option: &str) -> bool {
    request.options.iter().any(|o| o.key == option)
}

/// Leak signal for an auto-sent dialog answer: the composer holds nothing but
/// repetitions of the answer char `c`. A real option-pointer line
/// (`❯ 1. Stop and wait`) or genuine user text contains other characters, so
/// this stays `false` for them and `true` only when the answer leaked in as
/// text. Empty/whitespace input is not a leak.
fn is_input_all_char(input: &str, c: char) -> bool {
    let t = input.trim();
    !t.is_empty() && t.chars().all(|x| x == c)
}

/// The char to watch for after auto-sending a dialog `response`: `Some(c)` for a
/// single graphic-ASCII response (the digit dialogs use, e.g. `1`), which can
/// leak into the composer as visible text; `None` for anything else (multi-byte
/// or control responses can't be recognised as leaked text so we don't watch).
fn leak_watch_char(response: &[u8]) -> Option<char> {
    match response {
        [b] if b.is_ascii_graphic() => Some(*b as char),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn run_supervisor(
    agent_id: AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    adapter: Arc<dyn Adapter>,
    session: PtySession,
    output_rx: mpsc::Receiver<Vec<u8>>,
    cmd_rx: mpsc::UnboundedReceiver<SupervisorMsg>,
    signal_tx: SignalSender,
    status_tx: watch::Sender<AgentRecord>,
    heartbeat_idle: Duration,
    // When a stalled spawn, or a wedged turn, is reported as errored.
    // Production passes `StallPolicy::default()`; tests shorten it.
    stall_policy: StallPolicy,
    worktree_path: Option<PathBuf>,
    // Whether `worktree_path` is a real git worktree. `false` for a repo-less
    // agent's scratch workspace, which is a plain directory: every git
    // shell-out below must be skipped there, because `git rev-parse`/`status`
    // walk *up* out of a non-repo directory and would report an enclosing
    // repository's changes as this agent's.
    //
    // Deliberately not derived from `worktree_name`/`parent_branch`: both are
    // `None` for detached-HEAD (manager) worktrees, which are git-backed and
    // do depend on the dirty-only change monitoring below.
    git_backed: bool,
    worktree_name: Option<String>,
    parent_branch: Option<String>,
    checked_out_head_sha: Option<String>,
    working_dir: PathBuf,
    resume_session_id: Option<String>,
    playwright_cache_dir: Option<PathBuf>,
    proxy_claim: McpProxyClaim,
    // This incarnation's claim on the docker resources its agent created. The
    // exit block below is the authoritative place to cash it in: it runs on
    // every normal exit (process death or Stop) whether or not a WS session is
    // attached, unlike the signal-forwarding path where playwright teardown
    // lives.
    docker_claim: DockerClaim,
    repository_flush: mpsc::UnboundedReceiver<RepositoryFlushReply>,
    live_facts: Arc<LiveSessionFacts>,
) {
    let future = run_supervisor_with_git(
        agent_id,
        execution_generation,
        spawn_incarnation_id,
        adapter,
        session,
        output_rx,
        cmd_rx,
        signal_tx,
        status_tx,
        heartbeat_idle,
        stall_policy,
        worktree_path,
        git_backed,
        worktree_name,
        parent_branch,
        checked_out_head_sha,
        working_dir,
        resume_session_id,
        playwright_cache_dir,
        proxy_claim,
        docker_claim,
        GitExecution {
            flush_rx: Some(repository_flush),
            live_facts: Some(live_facts),
            ..GitExecution::default()
        },
    );
    let future: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> = Box::pin(future);
    future.await;
}

struct GitObservation {
    monitor: Option<WorktreeMonitor>,
    commits: Vec<crate::worktree::monitor::CommitInfo>,
    /// `WorktreeMonitor::poll` failed. Its commits are still unreported, so
    /// this observation must not answer a repository flush.
    commit_poll_failed: bool,
    dirty: Option<crate::worktree::monitor::WorktreeObservation>,
    branch_status: Option<(u32, u32)>,
    playwright_sessions: Option<Vec<crate::types::PlaywrightSession>>,
    phases: ObservationPhases,
}

pub(crate) const MONITOR_OBSERVATION_OVERRUN: Duration = Duration::from_secs(60);
const SHELL_PROBE_OVERRUN: Duration = Duration::from_secs(10);

/// Where one git observation's run time went.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct ObservationPhases {
    /// `WorktreeMonitor::observe_snapshot`: the live snapshot change key.
    pub snapshot: Duration,
    /// `WorktreeMonitor::poll`: HEAD reads and new-commit details.
    pub poll: Duration,
    /// The dirty-worktree snapshot.
    pub dirty: Duration,
    /// Ahead/behind counts against the base branch.
    pub branch_status: Duration,
    /// The Playwright session scan.
    pub playwright: Duration,
}

/// Warn when an observation, from spawning its job to its result reaching
/// the supervisor, took [`crate::timing::SLOW_OP`] or more.
///
/// The event names its agent itself: the OTel log bridge exports event fields
/// only, and the long-lived `agent` span reaches ClickHouse when the
/// supervisor exits.
pub(crate) fn warn_if_observation_slow(
    agent_id: &AgentId,
    total: Duration,
    phases: &ObservationPhases,
    timing: &crate::blocking::JobTiming,
    flush_waiters: usize,
) {
    use crate::timing::ms;
    if total < crate::timing::SLOW_OP {
        return;
    }
    tracing::warn!(
        agent_id = %agent_id,
        total_ms = ms(total),
        permit_wait_ms = ms(timing.permit_wait),
        start_ms = ms(timing.start_delay),
        run_ms = ms(timing.run),
        snapshot_ms = ms(phases.snapshot),
        poll_ms = ms(phases.poll),
        dirty_ms = ms(phases.dirty),
        branch_status_ms = ms(phases.branch_status),
        playwright_ms = ms(phases.playwright),
        spawns = timing.spawns.spawns,
        spawn_ms = ms(timing.spawns.spawn),
        child_ms = ms(timing.spawns.child),
        flush_waiters,
        "git observation slow"
    );
}

/// One synchronous phase. The supervisor keeps publication and dedup state.
fn observe_git(
    mut monitor: Option<WorktreeMonitor>,
    worktree: Option<PathBuf>,
    branch: Option<String>,
    base: Option<String>,
    playwright_cache: Option<PathBuf>,
) -> GitObservation {
    let mut phases = ObservationPhases::default();
    let mut phase = Instant::now();
    let mut lap = |slot: &mut Duration| {
        let now = Instant::now();
        *slot = now - phase;
        phase = now;
    };
    if let Some(mon) = &monitor {
        mon.observe_snapshot();
    }
    lap(&mut phases.snapshot);
    let polled = monitor.as_mut().map(|mon| mon.poll());
    let commit_poll_failed = matches!(polled, Some(Err(_)));
    if let Some(Err(error)) = &polled {
        tracing::debug!(%error, "worktree commit poll error");
    }
    let commits = polled.and_then(Result::ok).unwrap_or_default();
    lap(&mut phases.poll);
    let dirty = worktree.as_ref().and_then(|wt| {
        if crate::worktree::monitor::is_history_op_in_progress(wt) {
            return None;
        }
        Some(crate::worktree::monitor::observe_dirty_worktree(
            wt,
            branch.as_deref(),
            |p| !is_internal_path(p),
            crate::worktree::monitor::MAX_WORKTREE_CHANGED_FILES,
        ))
    });
    lap(&mut phases.dirty);
    let branch_status = match (&worktree, &branch, &base) {
        (Some(wt), Some(_), Some(base)) => {
            let origin = format!("origin/{base}");
            git_divergence(wt, &origin)
        }
        _ => None,
    };
    lap(&mut phases.branch_status);
    let playwright_sessions = playwright_cache
        .as_ref()
        .map(|cache| crate::playwright::scan_playwright_sessions(cache));
    lap(&mut phases.playwright);
    GitObservation {
        monitor,
        commits,
        commit_poll_failed,
        dirty,
        branch_status,
        playwright_sessions,
        phases,
    }
}

struct GitExecution {
    executor: crate::blocking::BlockingExecutor,
    /// `submit_result` flush requests from the engine. See
    /// [`RepositoryFlushReply`].
    flush_rx: Option<mpsc::UnboundedReceiver<RepositoryFlushReply>>,
    live_facts: Option<Arc<LiveSessionFacts>>,
    #[cfg(test)]
    poll_gate: Option<std::sync::Arc<crate::blocking::DelayGate>>,
    #[cfg(test)]
    poll_faults: Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>,
}
impl Default for GitExecution {
    fn default() -> Self {
        Self {
            executor: crate::blocking::global_executor().clone(),
            flush_rx: None,
            live_facts: None,
            #[cfg(test)]
            poll_gate: None,
            #[cfg(test)]
            poll_faults: None,
        }
    }
}

async fn send_pty_content(
    signal_tx: &SignalSender,
    agent_id: &AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    bytes: &[u8],
) {
    use base64::Engine;
    let mut remaining = bytes;
    while !remaining.is_empty() {
        let end = crate::redaction_policy::content_chunk_len(
            remaining,
            crate::redaction_policy::PTY_BYTES_PER_FRAME,
            false,
        );
        if end == 0 {
            break;
        }
        let _ = signal_tx
            .send(Signal::PtyOutput {
                agent_id: agent_id.clone(),
                execution_generation,
                spawn_incarnation_id,
                data: base64::engine::general_purpose::STANDARD.encode(&remaining[..end]),
            })
            .await;
        remaining = &remaining[end..];
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_supervisor_with_git(
    agent_id: AgentId,
    execution_generation: Option<u64>,
    spawn_incarnation_id: Option<uuid::Uuid>,
    adapter: Arc<dyn Adapter>,
    mut session: PtySession,
    mut output_rx: mpsc::Receiver<Vec<u8>>,
    mut cmd_rx: mpsc::UnboundedReceiver<SupervisorMsg>,
    signal_tx: SignalSender,
    status_tx: watch::Sender<AgentRecord>,
    heartbeat_idle: Duration,
    // When a stalled spawn, or a wedged turn, is reported as errored.
    // Production passes `StallPolicy::default()`; tests shorten it.
    stall_policy: StallPolicy,
    worktree_path: Option<PathBuf>,
    // Whether `worktree_path` is a real git worktree. `false` for a repo-less
    // agent's scratch workspace, which is a plain directory: every git
    // shell-out below must be skipped there, because `git rev-parse`/`status`
    // walk *up* out of a non-repo directory and would report an enclosing
    // repository's changes as this agent's.
    //
    // Deliberately not derived from `worktree_name`/`parent_branch`: both are
    // `None` for detached-HEAD (manager) worktrees, which are git-backed and
    // do depend on the dirty-only change monitoring below.
    git_backed: bool,
    worktree_name: Option<String>,
    parent_branch: Option<String>,
    checked_out_head_sha: Option<String>,
    working_dir: PathBuf,
    resume_session_id: Option<String>,
    playwright_cache_dir: Option<PathBuf>,
    proxy_claim: McpProxyClaim,
    // This incarnation's claim on the docker resources its agent created. The
    // exit block below is the authoritative place to cash it in: it runs on
    // every normal exit (process death or Stop) whether or not a WS session is
    // attached, unlike the signal-forwarding path where playwright teardown
    // lives.
    docker_claim: DockerClaim,
    mut git_execution: GitExecution,
) {
    let mut mcp_readiness = if adapter.name() == "claude" {
        proxy_claim.startup_barrier()
    } else {
        None
    };
    let evidence = mcp_readiness.as_ref().map(|barrier| barrier.receiver());
    MCP_IDLE_EVIDENCE.scope(evidence, async move {
    let signal_tx = signal_tx.ordered_publisher();
    let resource_refresh_stop = signal_tx.resource_refresh_stop_guard();
    let pid = session.child.id().unwrap_or(0);
    // The PTY agent CLI is a session leader (pty_process calls setsid), so its
    // process-group id equals its pid. Read it from /proc while the child is
    // alive so teardown can SIGKILL the whole group even after the leader has
    // been reaped; fall back to `pid` if the read races the process.
    let pgid = crate::blocking::run_short_blocking(move || {
        crate::engine::process_tree::read_pgid(pid).unwrap_or(pid)
    })
    .await
    .unwrap_or(pid);
    // Descendants that `setsid`'d into their own session/group escape a
    // group-level kill. Snapshot them (while the tree is still intact) right
    // before we tear the agent down, so they can be SIGKILLed individually.
    let mut escapee_pids: Vec<u32> = Vec::new();
    let probe = signal_tx.review_start.as_ref()
        .and_then(|start| start.claude.lock().unwrap().take());
    let announce = || async {
        if !signal_tx.review_ready().await {
            return false;
        }
        let _ = signal_tx
            .send(Signal::AgentSpawned {
                checked_out_head_sha: checked_out_head_sha.clone(),
                agent_id: agent_id.clone(),
                execution_generation,
                spawn_incarnation_id,
                turn_epoch: Some(crate::engine::signal_identity(&status_tx).1),
                pid,
                worktree_name: worktree_name.clone(),
                worktree_path: worktree_path.clone(),
            })
            .await;
        true
    };
    if probe.is_none() {
        announce().await;
    }
    let detector = StateDetector::with_defaults(adapter.screen_parser()).with_reset_zone(
        crate::adapter::claude_reset_parse::ResetZone::from_tz_env(session.child_tz()),
    );
    let tailer_adapter = adapter.clone();
    let tailer_dir = working_dir.clone();
    let tailer_resume = resume_session_id.clone();
    let require_resume = probe.is_some();
    let (tailer, monitored) = crate::blocking::run_blocking(move || {
        let mut tailer = tailer_adapter.create_session_tailer(&tailer_dir, tailer_resume.as_deref());
        let monitored = !require_resume || tailer.as_mut()
            .and_then(|t| t.session_id()) == tailer_resume;
        (tailer, monitored)
    }).await.expect("session tailer setup failed");
    let mut session_tailer = tailer.map(|tailer| {
        Box::new(crate::adapter::tailer_worker::AsyncSessionTailer::new(
            tailer,
        )) as Box<dyn crate::adapter::SessionTailer>
    });
    let mut detector = detector.with_banner_proof(
        resume_session_id.is_some()
            && session_tailer.is_some()
            && adapter.session_log_reports_human_gated_errors(),
    );
    let mut last_emitted = PublishedState::default();
    let mut turn_epochs = TurnEpochState::default();
    // Ordering queue for delivery-attempt correlation, decoupled entirely from
    // the `TurnEpochState` above — every top-level prompt writer pushes exactly
    // one slot, `Some(id)` for a tagged `SendInput`, `None` for every other
    // writer (native-wait corrections, Compact, api-error auto-resume,
    // the background nudge, raw keystrokes). `TurnBoundary::Start` pops the
    // front; an absorbed prompt is taken by text. Local to this spawn
    // incarnation like the epoch state — a respawn gets an empty queue for
    // free. Only tagged entries are mirrored into
    // `AgentRecord.pending_delivery_ids` for reconnect visibility; untagged
    // slots exist purely to keep pop order correct.
    let mut delivery_queue: VecDeque<DeliveryEntry> = VecDeque::new();
    let mut awaiting_composer: VecDeque<AwaitingComposerInput> = VecDeque::new();
    let mut claude_replay = ClaudeReplay::default();
    let mut last_activity = Instant::now();
    let mut turn_observation = TurnStallObservation::new(last_activity);
    let mut last_activity_wall = SystemTime::now();
    let mut heartbeat_pending = false;
    let mut pty_stream_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut pty_redactor = crate::redaction::StreamRedactor::new();
    let pty_redaction_key = crate::redaction::StreamKey::new(
        agent_id.0.clone(),
        spawn_incarnation_id
            .map(|id| id.to_string())
            .unwrap_or_default(),
        "pty",
    );

    // Dialog auto-navigation during startup — active until first Idle.
    let startup_dialogs = adapter.startup_dialogs(git_backed);
    let mut startup_dialog_states: Vec<StartupDialogAttempt> =
        vec![StartupDialogAttempt::default(); startup_dialogs.len()];
    let mut dialogs_active = !startup_dialogs.is_empty();

    // Startup-stall watchdog. `first_idle_seen` means "this CLI has shown a
    // prompt at least once", and it tracks the LIVE screen reading as well as
    // the debounced state — the detector withholds Idle for 2 s of quiet, which
    // is itself a silence the watchdog would otherwise be free to misread. It is
    // deliberately separate from `dialogs_active`, which an adapter with no
    // startup dialogs never arms.
    let spawn_at = Instant::now();
    let mut first_idle_seen = false;
    let mut startup_stall_reported = false;
    // When the mid-turn wedge watchdog last fired. Compared against
    // `last_activity` rather than cleared on every bump, so re-arming costs
    // nothing at the six sites that record activity.
    let mut last_turn_stall_report: Option<Instant> = None;
    // The activity instant whose quiet window the turn-stall watchdog has
    // already examined. One look per window; a new one opens only when the PTY
    // moves.
    let mut turn_stall_checked_at: Option<Instant> = None;

    // Runtime dialogs — checked on every PTY output (not just during startup).
    let runtime_dialogs = adapter.runtime_dialogs();
    // Answer each runtime dialog once per on-screen appearance: set when we send
    // the response, reset when the dialog's detect no longer matches (so a
    // genuine later re-appearance is answered again). Without this the response
    // is re-sent on every repaint frame — a `1` flood into the composer when the
    // keystroke lands as text instead of dismissing the dialog.
    let mut runtime_dialogs_handled: Vec<bool> = vec![false; runtime_dialogs.len()];

    // Leak recovery: after auto-answering a dialog (startup or runtime), watch
    // the composer. If the answer leaked into the input field as text (rather
    // than being consumed by the dialog) we clear it. Armed with the single
    // answer char; disarmed once the composer is clean or the user sends input.
    let mut leaked_answer: Option<char> = None;
    let mut leak_clear_attempts: u32 = 0;
    // The leaked answer echoes into the composer a frame or two after we send it,
    // so we can't disarm on the first frame the composer looks clean. Watch for a
    // bounded number of output frames; disarm once that many pass with no leak.
    let mut leak_watch_frames: u32 = 0;

    // A resumed transcript primes the tailer before the CLI reads it. Until
    // SessionStart, only drive startup dialogs. The installer sends Stop on
    // cancellation or deadline; queued user input stays in the reservation.
    let mut resume_failed = false;
    if let Some(probe) = &probe {
        let id = resume_session_id.as_deref().unwrap_or_default();
        let event = probe.established(pid, &working_dir, id);
        tokio::pin!(event);
        let mut retry = interval(SUPERVISOR_TICK_PERIOD);
        let established = loop {
            tokio::select! {
                biased;
                _ = cmd_rx.recv() => break false,
                _ = session.child.wait() => break false,
                exact = &mut event => break exact && monitored && matches!(session.child.try_wait(), Ok(None)),
                output = output_rx.recv() => {
                    let Some(bytes) = output else { break false };
                    detector.on_bytes(&bytes);
                }
                _ = retry.tick() => {}
            }
            if dialogs_active && !settled_at_prompt(&detector) {
                answer_startup_dialogs(
                    &agent_id, &startup_dialogs, &mut startup_dialog_states,
                    &detector, &mut session, &mut leaked_answer,
                    &mut leak_clear_attempts, &mut leak_watch_frames,
                ).await;
            }
        };
        resume_failed = !established || !announce().await;
        if resume_failed {
            session_tailer = None;
            if session.child.id().is_some() && pid != 0 {
                escapee_pids = crate::blocking::run_short_blocking(move ||
                    crate::engine::process_tree::all_descendant_pids(pid)
                ).await.unwrap_or_default();
            }
            let _ = session.child.start_kill();
        }
    }

    const LEAK_WATCH_FRAMES: u32 = 8;
    // Cap so a composer that never clears (adapter has no clear sequence, or the
    // key does nothing) can't turn recovery into its own keystroke flood.
    const MAX_LEAK_CLEAR_ATTEMPTS: u32 = 5;

    // Debounce Idle emission: only emit after the detector has been continuously
    // idle for this duration, so brief pauses between tool calls don't flicker.
    let idle_debounce = Duration::from_secs(2);
    let mut idle_pending_since: Option<Instant> = None;
    // When the LIVE screen reading (`StateDetector::screen_reads_idle`) last
    // started saying "idle prompt", or `None` while it says otherwise. Separate
    // from `idle_pending_since` because the detector's `Idle` state is sticky and
    // a frozen content area keeps it long after the screen stopped agreeing —
    // see `should_force_idle_backstop`. Maintained only while the debounce is
    // armed, so a busy agent pays no extra screen sanitize per tick.
    let mut screen_idle_since: Option<Instant> = None;
    // Set when the force-idle backstop wiped the tailer's turn state. While it
    // stands, `turn_in_progress` is the runtime's own guess rather than the
    // session log's answer, so nothing that rests on that flag may condemn a
    // delivery. Cleared by the next live `turn_in_progress` report.
    let mut turn_state_forced = false;

    let mut tick = interval(SUPERVISOR_TICK_PERIOD);
    let mut git_tick = interval(WorktreeMonitor::poll_interval());
    git_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut git_jobs = tokio::task::JoinSet::new();
    // Flush requests wait in `flush_pending` until an observation STARTS, then
    // ride it in `flush_inflight`. An observation already running when a
    // request arrives may have read HEAD before the commit it is asked about,
    // so it never answers that request.
    let mut flush_rx = git_execution.flush_rx.take();
    let mut flush_pending: Vec<RepositoryFlushReply> = Vec::new();
    let mut flush_inflight: Vec<RepositoryFlushReply> = Vec::new();
    // When the in-flight observation job was spawned.
    let mut git_job_started = Instant::now();
    let mut background_jobs = tokio::task::JoinSet::new();
    // Only monitor commits for git-backed branch worktrees (coordinator/worker).
    // Detached-HEAD worktrees (manager) have worktree_name == None; opening
    // a monitor there would emit spurious CommitDetected signals whenever
    // RefreshWorktree resets HEAD to origin/<branch>. `git_backed` is
    // redundant with that today (a scratch workspace has no branch either) but
    // stated explicitly, so the "never touch git in a non-repo dir" rule holds
    // by construction rather than by coincidence — same gate as the HTTP
    // supervisor's monitor.
    let snapshot_runtime = signal_tx.snapshots.clone();
    let snapshot_context = snapshot_runtime.register(
        &agent_id.0,
        execution_generation,
        crate::engine::signal_identity(&status_tx).0,
        worktree_path.as_deref().filter(|_| git_backed),
        worktree_name.as_deref(),
        parent_branch.as_deref(),
    );
    let monitor_scope = RuntimeFailureScope::execution(
        &agent_id, execution_generation, crate::engine::signal_identity(&status_tx).0,
    );
    let mut git_mon = if git_backed && worktree_name.is_some() {
        let path = worktree_path.clone();
        let base = parent_branch.clone();
        let assigned = worktree_name.clone();
        let opened = crate::blocking::run_blocking(move || {
            let (p, assigned) = path.zip(assigned).ok_or_else(|| "worktree monitor has no checkout".to_owned())?;
            WorktreeMonitor::open_on_branch(&p, &assigned, base.as_deref()).map_err(|error| error.to_string())
        }).await.map_err(|error| error.to_string()).and_then(|result| result);
        match opened {
            Ok(monitor) => Some(monitor),
            Err(error) => {
                signal_tx.report_operation_failure_detached(
                    RuntimeOperation::CommitMonitor, monitor_scope.clone(),
                    RuntimeFailureCause::GitCommandFailed, error,
                );
                None
            }
        }
    } else {
        None
    };
    let mut observing_commits = false;
    if let Some(mon) = git_mon.as_mut() {
        mon.attach_snapshots(snapshot_runtime.clone(), snapshot_context);
    }
    #[cfg(test)]
    if let Some(mon) = git_mon.as_mut() {
        mon.set_poll_gate(git_execution.poll_gate.clone());
        mon.set_poll_faults(git_execution.poll_faults.clone());
    }
    // Playwright session dedup state (mirrors prev_diff_hash).
    let mut prev_playwright_sessions: Vec<crate::types::PlaywrightSession> = Vec::new();
    let mut prev_diff_hash: u64 = 0;
    // Raw parent branch name (without "origin/" prefix) for BranchStatus signals.
    let parent_branch_name: Option<String> = parent_branch.clone();
    let repo_fetch_hint_eligible =
        git_backed && worktree_name.is_some() && parent_branch_name.is_some();
    let mut repo_fetch_tick = repo_fetch_hint_interval();
    // Tracks the last emitted (ahead, behind) pair to suppress identical re-emissions.
    let mut branch_status_last: Option<(u32, u32)> = None;

    // Publish initial status snapshot.
    // Every publication goes through the background-shell veto, so a repaint
    // that publishes the detector's raw `Idle` cannot put `Idle` into the
    // record a reconnect `ActiveAgents` snapshot reads while a shell runs.
    let mut shell_veto = BackgroundShellVeto::new(adapter.background_shell_marker(), pid);
    let update_status = |status_tx: &watch::Sender<AgentRecord>,
                         veto: &BackgroundShellVeto,
                         published: &PublishedState,
                         state: &AgentState,
                         last_activity_wall: SystemTime| {
        let state = veto.published(state);
        status_tx.send_modify(|rec| {
            published.write_status_state(rec, state);
            rec.last_activity = last_activity_wall;
        });
    };

    if !resume_failed {
        emit_state(
            &signal_tx,
            &agent_id,
            execution_generation,
            &detector.state(),
            &mut last_emitted,
            &mut session_tailer,
            &status_tx,
        )
        .await;
        update_status(
            &status_tx,
            &shell_veto,
            &last_emitted,
            &detector.state(),
            last_activity_wall,
        );

    }
    let mut observers = Vec::new();
    let mut recovery_observation = None;
    let mut session_id_emitted = false;
    let mut exit_code: Option<i32> = None;
    // A signal death carries NO exit code, so `exit_code` alone cannot distinguish "the CLI
    // aborted itself" (SIGABRT — e.g. a thread spawn it could not satisfy) from "something
    // killed it" (SIGKILL). Tracked alongside and carried out on AgentExited.
    let mut exit_signal: Option<String> = None;
    let mut stop_received = resume_failed;
    let mut mcp_failed = false;
    let mut held_raw_input = VecDeque::new();
    // When resuming, suppress PTY deltas and Errored transitions until the
    // agent first reaches Idle: both come from the CLI repainting the
    // pre-restart transcript. Session-log entries are new and always published.
    let mut resume_warming = resume_session_id.is_some();
    // Content-based dedup for the AskingUser dialog: the set of questions we've
    // already run tab-discovery for. Re-run discovery only if the first
    // question's title is not present in this cache (i.e. a new dialog). Never
    // reset within the supervisor's lifetime — immune to state flaps.
    let mut last_emitted_ask_user: Option<Vec<UserQuestion>> = None;
    // Bounded retry for tab-discovery: the active first-question title we are
    // currently enumerating, and how many times we've attempted it. Resets when
    // the active dialog/question changes. Caps re-navigation so a pathological
    // dialog (e.g. two questions sharing the same title, which our title-keyed
    // enumeration can never fully distinguish) can't spam Tab keystrokes every
    // tick forever — after the cap we accept whatever was collected.
    let mut ask_user_discovery_title: Option<String> = None;
    let mut ask_user_discovery_attempts: u32 = 0;
    const ASK_USER_DISCOVERY_MAX_ATTEMPTS: u32 = 3;
    // Content-based dedup for the inline session-survey prompts. The prompt
    // persists on screen until answered, so emit only when the detected request
    // DIFFERS from the last one emitted — a repaint of the same prompt is not a
    // new event, but a genuinely different prompt is.
    //
    // This is what makes Claude's two-step survey work: answering "How is Claude
    // doing this session?" replaces it with "Can Anthropic look at your session
    // transcript?", which is different content and so gets its own event. A
    // once-per-lifetime gate left that second prompt unanswerable from the UI.
    //
    // Never reset (not on Idle flaps, not when detection drops to None) — that
    // is what keeps it flap-immune. Resetting on every debounced Idle previously
    // caused hundreds of duplicate FeedbackRequested events per session.
    let mut last_emitted_feedback: Option<FeedbackRequest> = None;
    // A successful write can precede the repaint. Two tabs must not send
    // two keystrokes to the same step, even if they choose different keys.
    let mut answered_feedback: Option<FeedbackRequest> = None;
    // Auto-nudge after a mid-response connection drop. Claude Code renders a
    // dropped connection as `● API Error: … The response above may be
    // incomplete.` and abandons the turn at an idle prompt. When the detector
    // reports that as Errored(Other("api_error")) we arm this flag; once the
    // agent settles Idle (harness NOT working — no active spinner) we nudge it
    // with "continue" so the interrupted turn resumes. Disarmed the moment the
    // harness resumes on its own (any Working transition) or a manual message /
    // interrupt arrives, so the nudge fires at most once and only when the
    // agent genuinely gave up.
    // An error a runtime dialog raised, waiting out `QUOTA_DIALOG_RESET_GRACE`
    // for the session log to complete it. Fired from the tick, cancelled by a
    // quota `ErrorBanner`, and disarmed whenever the premise stops holding: the agent
    // going back to work, a human typing, or a stop.
    let mut pending_dialog_error: Option<PendingDialogError> = None;
    // When a human keystroke last reached this PTY. `RawInput` is the only way
    // text this supervisor did not write can enter the composer, and a clipped
    // composer cannot be read above its viewport — so recent typing is what
    // disqualifies a visible tail from proving ownership. See
    // `composer_represents_delivery`.
    let mut last_raw_input: Option<Instant> = None;
    // Backoff of the background-task nudge, and when the episode-reset probe
    // last scanned `/proc`.
    let mut nudge_backoff = BackgroundNudgeBackoff::default();
    let mut last_nudge_probe: Option<Instant> = None;
    let background_shell_marker = adapter.background_shell_marker();

    loop {
        if resume_failed { break; }
        // Every writer pushes inside this loop; record before any arm pops.
        note_delivery_writes(&mut detector, &delivery_queue);
        last_emitted.next_turn_owed = claude_next_turn_owed(&awaiting_composer, &claude_replay);
        let mcp_now = tokio::time::Instant::now().into_std();
        let mcp_opened = mcp_readiness.as_mut().is_some_and(|barrier| barrier.observe(mcp_now));
        let mcp_open = mcp_readiness.as_ref().is_none_or(|barrier| barrier.is_open());
        let mcp_evidence = mcp_readiness.as_ref().map(|barrier| barrier.evidence());
        if let Some(error) = mcp_readiness.as_mut().and_then(|barrier| barrier.failure(mcp_now)) {
            signal_tx.stop_resource_refresh();
            mcp_failed = true;
            let state = detector.note_operational_error(error);
            emit_state(&signal_tx, &agent_id, execution_generation, &state, &mut last_emitted, &mut session_tailer, &status_tx).await;
            update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
            if pid != 0 {
                escapee_pids = crate::blocking::run_short_blocking(move || crate::engine::process_tree::all_descendant_pids(pid)).await.unwrap_or_default();
            }
            let _ = session.child.start_kill();
            break;
        }
        // A closure must remove an earlier Idle from reconnect snapshots too.
        if !mcp_open {
            status_tx.send_if_modified(|record| {
                if matches!(record.state, AgentState::Idle) {
                    record.state = AgentState::Starting;
                    true
                } else { false }
            });
            if matches!(last_emitted.state, Some(AgentState::Idle)) { last_emitted.state = None; }
        }
        hide_owed_idle(&status_tx, &last_emitted);
        if mcp_opened && matches!(detector.state(), AgentState::Idle) {
            // The closed catalog held back every `Idle`; an opening over a
            // detector `Idle` defers it to the release below, which publishes
            // it once nothing else holds it.
            last_emitted.reopen_idle_owed = Some(status_tx.borrow().last_turn_epoch);
        }
        let observation_interrupted = turn_observation.checkpoint(Instant::now());
        if observation_interrupted {
            turn_stall_checked_at = None;
        }
        if let Some(worker) = session_worker(&mut session_tailer) {
            let record = status_tx.borrow();
            worker.sync_identity(record.last_turn_epoch, record.turn_epoch);
            if observation_interrupted {
                worker.request_poll();
            }
        }
        // Redeliveries go ahead of everything queued after them.
        for owed in claude_replay.due.drain(..).rev() {
            tracing::info!(agent = %agent_id, tagged = owed.delivery_attempt_id.is_some(), "redelivering queued input an interrupted turn took in unanswered");
            awaiting_composer.push_front(AwaitingComposerInput {
                text: owed.text,
                triggering_event_id: owed.triggering_event_id,
                delivery_attempt_id: owed.delivery_attempt_id,
                replay: true,
            });
        }
        let confirmation_in_flight = composer_write_blocked(&delivery_queue);
        // The owed input left without starting a turn (cancelled or dropped):
        // the withheld `Idle` goes out through the debounce gates again.
        if last_emitted.idle_withheld
            && !last_emitted.next_turn_owed
            && !confirmation_in_flight
            && matches!(detector.state(), AgentState::Idle)
        {
            idle_pending_since.get_or_insert_with(Instant::now);
        }
        // The `Idle` an MCP reopening owes waits for owed input to leave
        // without a turn and for a live background shell to exit. A turn,
        // any publication or the detector leaving `Idle` retires it.
        if let Some(held_at) = last_emitted.reopen_idle_owed {
            if !last_emitted.next_turn_owed && !confirmation_in_flight && mcp_open {
                let unstarted = {
                    let record = status_tx.borrow();
                    record.turn_epoch.is_none() && record.last_turn_epoch == held_at
                };
                if !unstarted || !matches!(detector.state(), AgentState::Idle) {
                    last_emitted.reopen_idle_owed = None;
                } else {
                    shell_veto.refresh(Instant::now()).await;
                    if shell_veto.withholds_idle() {
                        // Keep the veto probing, as for a debounced `Idle`.
                        idle_pending_since.get_or_insert_with(Instant::now);
                    } else {
                        last_emitted.reopen_idle_owed = None;
                        emit_state(&signal_tx, &agent_id, execution_generation, &AgentState::Idle, &mut last_emitted, &mut session_tailer, &status_tx).await;
                        update_status(&status_tx, &shell_veto, &last_emitted, &AgentState::Idle, last_activity_wall);
                    }
                }
            }
        }
        // The owed input left before it was typed and nothing was withheld:
        // the settled `Idle` the snapshot hid is the agent's again.
        if !confirmation_in_flight
            && take_unstarted_hidden_idle(&status_tx, &last_emitted)
            && matches!(detector.state(), AgentState::Idle)
        {
            // A reconnect while the input was held read the hidden `Idle` as
            // `Working`, and nothing else will correct it. When `Idle` is what
            // the wire last said, say it again at the same epoch; otherwise
            // the debounce still owes it and publishes it through its gates.
            if matches!(last_emitted.state, Some(AgentState::Idle)) && !shell_veto.withholds_idle() {
                last_emitted.state = None;
                emit_state(&signal_tx, &agent_id, execution_generation, &AgentState::Idle, &mut last_emitted, &mut session_tailer, &status_tx).await;
            }
            update_status(&status_tx, &shell_veto, &last_emitted, &AgentState::Idle, last_activity_wall);
        }
        if mcp_open && !confirmation_in_flight
            && !awaiting_composer.is_empty()
            && matches!(detector.composer_state(), ComposerState::Empty)
        {
            let input = awaiting_composer.pop_front().expect("checked non-empty");
            let outcome = submit_owned_composer_input(
                &mut session,
                &adapter,
                &mut detector,
                &mut last_emitted,
                &signal_tx,
                &agent_id,
                execution_generation,
                &mut output_rx,
                &mut session_tailer,
                &status_tx,
                &mut delivery_queue,
                &mut turn_epochs,
                &input,
                terminal_settled(last_raw_input),
                resume_warming,
            )
            .await;
            match outcome {
                ConfirmationOutcome::Submitted => {
                    // The Enter that submitted it already allocated the epoch.
                    heartbeat_pending = false;
                    detector.note_input_sent();
                    if let Some(entry) = delivery_queue.back() {
                        detector.note_write_accepted(entry.queued_at);
                    }
                    last_activity = Instant::now();
                    last_activity_wall = SystemTime::now();
                    // Submitted text may wait in the CLI's native queue; its
                    // `InputSent` is owed until a turn takes it in.
                    report_unobservable_intake(
                        session_tailer.is_some(),
                        delivery_queue.back_mut(),
                        &signal_tx,
                        &agent_id,
                        execution_generation,
                        &status_tx,
                    )
                    .await;
                    let state = detector.state();
                    if !withholds_replayed_error(resume_warming, &state, &detector) {
                        emit_state(
                            &signal_tx,
                            &agent_id,
                            execution_generation,
                            &state,
                            &mut last_emitted,
                            &mut session_tailer,
                            &status_tx,
                        )
                        .await;
                        update_status(
                            &status_tx,
                            &shell_veto,
                            &last_emitted,
                            &state,
                            last_activity_wall,
                        );
                    }
                }
                ConfirmationOutcome::Dropped => {
                    drop_unconfirmed_back(&mut delivery_queue, &mut turn_epochs, &status_tx);
                    if let Some(id) = input.delivery_attempt_id {
                        record_deliveries_dropped(&status_tx, std::slice::from_ref(&id));
                        let _ = signal_tx
                            .send(Signal::InputDeliveryDropped {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                                delivery_attempt_ids: vec![id],
                            })
                            .await;
                    }
                }
                ConfirmationOutcome::Pending => {}
            }
            continue;
        }
        let redaction_deadline = pty_redactor
            .next_deadline()
            .unwrap_or_else(|| Instant::now() + Duration::from_secs(86_400));
        let mcp_deadline = mcp_readiness.as_ref().and_then(|barrier| barrier.deadline());
        tokio::select! {
            _ = async {
                match mcp_readiness.as_mut() {
                    Some(barrier) => { let _ = barrier.changed().await; }
                    None => std::future::pending::<()>().await,
                }
            } => {}
            _ = async {
                match mcp_deadline {
                    Some(deadline) => tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)).await,
                    None => std::future::pending::<()>().await,
                }
            } => {}
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(redaction_deadline)) => {
                for (_, bytes) in pty_redactor.flush_due(Instant::now()) {
                    send_pty_content(&signal_tx, &agent_id, execution_generation,
                        crate::engine::signal_identity(&status_tx).0, &bytes).await;
                }
            }
            result = async {
                match session_worker(&mut session_tailer) {
                    Some(worker) => worker.worker.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if let Some(result) = result {
                    if let Some(worker) = session_worker(&mut session_tailer) {
                        let record = status_tx.borrow();
                        worker.sync_identity(record.last_turn_epoch, record.turn_epoch);
                        worker.accept(result);
                    }
                    drain_and_emit(&mut detector, &mut session_tailer, &signal_tx, &agent_id, execution_generation, &status_tx, false, resume_warming, &mut last_emitted, &mut delivery_queue, &mut turn_epochs, &mut turn_state_forced, &mut pending_dialog_error, &mut claude_replay).await;
                } else { session_tailer = None; }
            }

            chunk = output_rx.recv() => {
                match chunk {
                    Some(bytes) => {
                        heartbeat_pending = false;
                        last_activity = Instant::now();
                        last_activity_wall = SystemTime::now();
                        if !pty_stream_ids.is_empty() {
                            let bytes = pty_redactor.push(&pty_redaction_key, &bytes, Instant::now());
                            send_pty_content(&signal_tx, &agent_id, execution_generation,
                                crate::engine::signal_identity(&status_tx).0, &bytes).await;
                        }
                        for s in detector.on_bytes(&bytes) {
                            // If the detector left Idle (e.g. new output → Working),
                            // cancel any pending debounced Idle emission.
                            if !matches!(s, AgentState::Idle) {
                                idle_pending_since = None;
                            }
                            // During resume warm-up the CLI repaints the
                            // pre-restart transcript, which can still contain a
                            // stale "hit your limit · resets …" line. The
                            // detector re-classifies it as
                            // Errored(QuotaExceeded) from replayed scrollback.
                            // Suppress those error-state emissions (and the
                            // quota reset reporting,
                            // since the replayed reset time is stale) so a
                            // resumed session does not flap on a stale error.
                            // Mirrors the delta suppression below. A
                            // genuine error after warm-up still emits normally,
                            // and so does one the live screen proves current
                            // (`error_is_live`).
                            if withholds_replayed_error(resume_warming, &s, &detector) {
                                tracing::debug!(
                                    agent = %agent_id,
                                    error_state = ?s,
                                    "suppressing replayed error-state transition during resume warm-up"
                                );
                                continue;
                            }
                            // The connection-drop auto-nudge is armed and
                            // disarmed by publication (`PublishedState`), so a
                            // suppressed replay above never arms it.
                            if matches!(&s, AgentState::Working(_)) {
                                // The agent is producing again, so whatever
                                // the dialog concluded is no longer true —
                                // a human answered the menu differently, or
                                // the CLI recovered on its own.
                                pending_dialog_error = None;
                            }
                            if is_parent_turn_activity(&s) {
                                turn_epochs.activate_next_queued_turn(&status_tx);
                            }
                            emit_state(
                                &signal_tx,
                                &agent_id,
                                execution_generation,
                                &s,
                                &mut last_emitted,
                                &mut session_tailer,
                            &status_tx,
                            ).await;
                        }
                        // An error withheld as a possible replay becomes live
                        // with no new transition: the CLI paints its signed-out
                        // footer seconds after the replayed banner, or repeats
                        // the identical banner in answer to this incarnation's
                        // write. Publish it then; `emit_state` drops a repeat
                        // of what already went out.
                        if matches!(detector.state(), AgentState::Errored(_))
                            && detector.error_is_live()
                        {
                            emit_state(
                                &signal_tx,
                                &agent_id,
                                execution_generation,
                                &detector.state(),
                                &mut last_emitted,
                                &mut session_tailer,
                                &status_tx,
                            ).await;
                        }
                        // Don't reflect a suppressed replayed error into the
                        // status watch channel either — reconnect reconciliation
                        // reads it and would re-introduce the flap we just
                        // suppressed on the signal stream.
                        if !withholds_replayed_error(resume_warming, &detector.state(), &detector) {
                            update_status(&status_tx, &shell_veto, &last_emitted, &detector.state(), last_activity_wall);
                        }
                        if resume_warming {
                            if settled_at_prompt(&detector) {
                                resume_warming = false;
                                // Drain and discard stale deltas from the warm-up phase.
                                drain_and_emit(&mut detector, &mut session_tailer, &signal_tx, &agent_id, execution_generation, &status_tx, false, true, &mut last_emitted, &mut delivery_queue, &mut turn_epochs, &mut turn_state_forced, &mut pending_dialog_error, &mut claude_replay).await;
                                tracing::debug!(agent = %agent_id, "resume warm-up complete, suppression lifted");
                            } else {
                                // Drain, discarding replayed deltas.
                                drain_and_emit(&mut detector, &mut session_tailer, &signal_tx, &agent_id, execution_generation, &status_tx, false, true, &mut last_emitted, &mut delivery_queue, &mut turn_epochs, &mut turn_state_forced, &mut pending_dialog_error, &mut claude_replay).await;
                            }
                        } else {
                            drain_and_emit(&mut detector, &mut session_tailer, &signal_tx, &agent_id, execution_generation, &status_tx, false, false, &mut last_emitted, &mut delivery_queue, &mut turn_epochs, &mut turn_state_forced, &mut pending_dialog_error, &mut claude_replay).await;
                        }
                        // Auto-navigate startup dialogs (active until first Idle).
                        if !first_idle_seen && cli_reached_prompt(&detector) {
                            first_idle_seen = true;
                        }
                        if dialogs_active {
                            if settled_at_prompt(&detector) {
                                dialogs_active = false;
                            } else {
                                answer_startup_dialogs(
                                    &agent_id,
                                    &startup_dialogs,
                                    &mut startup_dialog_states,
                                    &detector,
                                    &mut session,
                                    &mut leaked_answer,
                                    &mut leak_clear_attempts,
                                    &mut leak_watch_frames,
                                )
                                .await;
                            }
                        }
                        // Auto-navigate runtime dialogs (checked on every output).
                        // Answer once per appearance (see `runtime_dialogs_handled`)
                        // so a persistent dialog does not get the response re-sent
                        // on every repaint frame.
                        if !runtime_dialogs.is_empty() {
                            let screen = detector.screen_contents();
                            let lower = screen.to_lowercase();
                            for (i, dialog) in runtime_dialogs.iter().enumerate() {
                                let detect_matches = dialog.matches(&lower);
                                if should_answer_runtime_dialog(
                                    detect_matches,
                                    &mut runtime_dialogs_handled[i],
                                ) {
                                    tracing::info!(
                                        agent = %agent_id,
                                        dialog = dialog.label,
                                        "auto-navigating runtime dialog"
                                    );
                                    let _ = session.write_all(dialog.response).await;
                                    if let Some(c) = leak_watch_char(dialog.response) {
                                        leaked_answer = Some(c);
                                        leak_clear_attempts = 0;
                                        leak_watch_frames = 0;
                                    }
                                    // A dialog that proves something about the
                                    // session says so. Armed, not emitted: see
                                    // `QUOTA_DIALOG_RESET_GRACE`.
                                    if let Some(kind) = dialog.error.clone() {
                                        arm_dialog_error(
                                            &agent_id,
                                            dialog,
                                            kind,
                                            &detector,
                                            resume_warming,
                                            &mut pending_dialog_error,
                                        );
                                    }
                                }
                            }
                        }
                        // Leak recovery: if a just-sent dialog answer landed in the
                        // composer as text (instead of being consumed by the
                        // dialog), clear it. `extract_input` returning only the
                        // answer char is the leak signal; a real option-pointer
                        // line (e.g. `❯ 1. Stop and wait`) or genuine user text
                        // contains other chars and is left untouched. The leaked
                        // answer echoes a frame or two after we send it, so a clean
                        // composer is not proof it was consumed — keep watching for
                        // a bounded number of frames before disarming.
                        if let Some(ans) = leaked_answer {
                            let leaked = detector
                                .extract_input()
                                .is_some_and(|text| is_input_all_char(&text, ans));
                            if leaked {
                                leak_watch_frames = 0;
                                if leak_clear_attempts >= MAX_LEAK_CLEAR_ATTEMPTS {
                                    tracing::warn!(
                                        agent = %agent_id,
                                        answer = %ans,
                                        "giving up clearing leaked dialog answer from composer after cap"
                                    );
                                    leaked_answer = None;
                                } else if let Some(seq) = adapter.clear_prompt_sequence() {
                                    tracing::warn!(
                                        agent = %agent_id,
                                        answer = %ans,
                                        attempt = leak_clear_attempts + 1,
                                        "dialog answer leaked into composer — clearing input field"
                                    );
                                    let _ = session.write_all(seq).await;
                                    leak_clear_attempts += 1;
                                } else {
                                    // No clear sequence for this adapter.
                                    leaked_answer = None;
                                }
                            } else {
                                // Composer clean this frame. The echo may still be
                                // in flight; only disarm once the watch window
                                // elapses with no leak observed.
                                leak_watch_frames += 1;
                                if leak_watch_frames >= LEAK_WATCH_FRAMES {
                                    leaked_answer = None;
                                }
                            }
                        }
                    }
                    None => break,
                }
            }
            Some(msg) = async {
                if mcp_open {
                    if let Some(data) = held_raw_input.pop_front() { return Some(SupervisorMsg::RawInput(data)); }
                }
                cmd_rx.recv().await
            } => {
                match msg {
                    SupervisorMsg::ObserveTick { reply } => {
                        if let Some(worker) = session_worker(&mut session_tailer) {
                            let record = status_tx.borrow().clone();
                            worker.sync_identity(record.last_turn_epoch, record.turn_epoch);
                            worker.settle_observation().await;
                        }
                        observers.push(reply);
                    },
                    SupervisorMsg::Input { text, triggering_event_id, delivery_attempt_id } => {
                        // A manual message supersedes an armed connection-drop
                        // nudge — note_input_sent() flips to Working directly
                        // (bypassing the transition loops), so clear the flag
                        // here to avoid a stray "continue" after this turn.
                        last_emitted.api_error_nudge = false;
                        // A dialog-raised error is deliberately NOT cleared here.
                        // Sending text into a capped CLI is attempted recovery,
                        // not observed recovery: it does not return quota, and
                        // the modal the supervisor already answered stays true.
                        // Only output disproves it, which is why the disarm
                        // lives on the `Working` transitions. Dropping the
                        // pending error here loses the only signal a parked
                        // process will ever produce.
                        //
                        // A genuine user message must never trip the leaked-answer
                        // cleaner (it would otherwise clear the user's own text).
                        leaked_answer = None;
                        if !mcp_allows_idle() || adapter.needs_enter_confirmation() {
                            // A prior timeout only latches the previous idle
                            // interval. This new delivery must get its own
                            // heartbeat recovery opportunity.
                            heartbeat_pending = false;
                            record_delivery_pending(&status_tx, &delivery_attempt_id);
                            awaiting_composer.push_back(AwaitingComposerInput {
                                text,
                                triggering_event_id,
                                delivery_attempt_id,
                                replay: false,
                            });
                            last_emitted.next_turn_owed = true;
                            hide_owed_idle(&status_tx, &last_emitted);
                            continue;
                        }
                        heartbeat_pending = false;
                        let deferred = adapter.needs_deferred_enter(&text);
                        let line = adapter.format_input(&text);
                        if session.write_all(line.as_bytes()).await.is_ok() {
                            // Provider-native queueing (notably Claude) does
                            // not allocate an epoch until the input takes over.
                            turn_epochs.note_top_level_input(&status_tx);
                            push_delivery_entry(&status_tx, &mut delivery_queue, delivery_attempt_id, &text);
                            // Reported when a turn takes it in.
                            if let Some(entry) = delivery_queue.back_mut() {
                                entry.input_signal = Some(triggering_event_id);
                            }
                            report_unobservable_intake(session_tailer.is_some(), delivery_queue.back_mut(), &signal_tx, &agent_id, execution_generation, &status_tx).await;
                            if deferred {
                                tokio::time::sleep(Duration::from_millis(200)).await;
                                let _ = session.write_all(b"\r").await;
                            }
                            detector.note_input_sent();
                            last_activity = Instant::now();
                            last_activity_wall = SystemTime::now();
                            let state = detector.state();
                            if !withholds_replayed_error(resume_warming, &state, &detector) {
                                emit_state(
                                    &signal_tx,
                                    &agent_id,
                                    execution_generation,
                                    &state,
                                    &mut last_emitted,
                                    &mut session_tailer,
                                    &status_tx,
                                ).await;
                            }
                        }
                    }
                    // Submitted PTY input belongs to the provider's native queue.
                    // Cancellation leaves that input and its delivery correlation intact.
                    SupervisorMsg::CancelQueuedInput { delivery_attempt_id, spawn_incarnation_id: expected } => {
                        if spawn_incarnation_id == Some(expected) {
                            let before = awaiting_composer.len();
                            awaiting_composer.retain(|input| input.delivery_attempt_id.as_deref() != Some(&delivery_attempt_id));
                            if awaiting_composer.len() != before {
                                record_deliveries_dropped(&status_tx, std::slice::from_ref(&delivery_attempt_id));
                                let _ = signal_tx.send(Signal::InputDeliveryDropped {
                                    agent_id: agent_id.clone(), execution_generation, spawn_incarnation_id,
                                    delivery_attempt_ids: vec![delivery_attempt_id],
                                }).await;
                            }
                        }
                    }
                    SupervisorMsg::Compact { reply } => {
                        if !mcp_allows_idle() {
                            let _ = reply.send(Err("unc MCP startup is pending; retry compaction when ready".into()));
                            continue;
                        }
                        if composer_write_blocked(&delivery_queue) {
                            let _ = reply.send(Err("Input delivery is unresolved; retry compaction after it is resolved".into()));
                            continue;
                        }
                        // A PTY adapter compacts by typing its own slash command,
                        // so this is an `Input` send minus the bookkeeping that
                        // belongs to user text: no `InputSent` signal (this is a
                        // control action, not a chat message the control plane
                        // should log or correlate) and no `leaked_answer` reset.
                        let Some(command) = adapter.compact_input() else {
                            let _ = reply.send(Err(format!(
                                "{} does not support compaction",
                                adapter.name()
                            )));
                            continue;
                        };
                        // Typed mid-turn, the CLI holds the text in its input
                        // field and submits it when the turn ends — report that
                        // honestly rather than claiming the compaction ran.
                        let outcome = if matches!(detector.state(), AgentState::Working(_)) {
                            CompactResult::Queued
                        } else {
                            CompactResult::Applied
                        };
                        let line = adapter.format_input(command);
                        if session.write_all(line.as_bytes()).await.is_err() {
                            let _ = reply.send(Err("PTY write failed".to_string()));
                            continue;
                        }
                        // Confirmed by a live capture (see commit message):
                        // `/compact` writes a genuine `is_main_user_prompt_line`
                        // main-session Start (a plain `type:"user"` line, no
                        // `isMeta`) — it must occupy a queue slot like any
                        // other top-level prompt, or the next real writer's
                        // Start gets mis-attributed to it. Untagged: never an
                        // outbox delivery.
                        push_delivery_entry(&status_tx, &mut delivery_queue, None, command);
                        detector.note_input_sent();
                        last_activity = Instant::now();
                        last_activity_wall = SystemTime::now();
                        let state = detector.state();
                        if !withholds_replayed_error(resume_warming, &state, &detector) {
                            emit_state(
                                &signal_tx,
                                &agent_id,
                                execution_generation,
                                &state,
                                &mut last_emitted,
                                &mut session_tailer,
                                &status_tx,
                            )
                            .await;
                        }
                        if adapter.needs_enter_confirmation() {
                            confirm_enter_submitted(
                                &mut session,
                                &mut detector,
                                &mut last_emitted,
                                &signal_tx,
                                &agent_id,
                                execution_generation,
                                &mut output_rx,
                                &mut session_tailer,
                                &status_tx,
                                resume_warming,
                            )
                            .await;
                        }
                        let _ = reply.send(Ok(outcome));
                    }
                    SupervisorMsg::Interrupt {
                        expected_spawn_incarnation_id,
                        expected_turn_epoch,
                        reply,
                    } => {
                        if let Err(outcome) = validate_interrupt(
                            &status_tx.borrow(),
                            expected_spawn_incarnation_id,
                            expected_turn_epoch,
                        ) {
                            let _ = reply.send(Ok(outcome));
                            continue;
                        }
                        let unresolved_composer = composer_write_blocked(&delivery_queue);
                        mark_unconfirmed_human_touched(&mut delivery_queue);
                        // An interrupt supersedes an armed connection-drop nudge.
                        // It does not supersede a dialog-raised error: killing
                        // the turn does not lift the cap the modal reported.
                        last_emitted.api_error_nudge = false;
                        // The in-flight turn is abandoned: clear the tailer's
                        // turn-in-progress state so a stale `tool_use`/non-terminal
                        // turn (which will never receive a terminal log entry now)
                        // can't keep `Idle` suppressed indefinitely.
                        if let Some(t) = session_tailer.as_mut() {
                            t.reset_turn_state();
                        }
                        let interrupt_result: std::result::Result<(), String> = async {
                            match adapter.interrupt_method() {
                            InterruptMethod::PtyInterrupt => {
                                session.send_interrupt().await.map_err(|e| e.to_string())?;
                                // Drain any text left in the input field so
                                // `is_idle` can fire after the interrupt. The
                                // delay lets the CLI unwind into its idle
                                // prompt before the clear keys land.
                                if let Some(clear) = adapter.clear_input_sequence().filter(|_| !unresolved_composer) {
                                    tokio::time::sleep(Duration::from_millis(150)).await;
                                    session.write_all(clear).await.map_err(|e| e.to_string())?;
                                }
                                Ok(())
                            }
                            InterruptMethod::ProcessSignal(sig) => {
                                if let Some(pid) = session.child.id() {
                                    nix::sys::signal::kill(
                                        nix::unistd::Pid::from_raw(pid as i32),
                                        sig,
                                    ).map_err(|e| e.to_string())?;
                                    Ok(())
                                } else {
                                    Err("agent process has no pid".into())
                                }
                            }
                            InterruptMethod::CustomBytes(bytes) => {
                                // Write the adapter-supplied byte sequence directly.
                                // For Claude this is a single ESC (0x1b): the control
                                // plane has written AND submitted (with \r) the next user
                                // message via SendInput while Claude was mid-turn. Claude's
                                // TUI queues the already-submitted message. ESC cancels
                                // the running turn so the queued message is processed
                                // immediately. No Ctrl-C, no delay, no clear-input
                                // follow-up needed.
                                session.write_all(bytes).await.map_err(|e| e.to_string())?;
                                // Idle-case hardening: when the agent was NOT mid-turn, the
                                // just-submitted message had become the running turn, so the
                                // ESC above cancelled it and Claude restores the text to the
                                // input field unsent. Watch the prompt after the repaint and
                                // press `\r` to resubmit whatever the interrupt bounced back.
                                // When the agent was mid-turn the message was queued and runs
                                // on its own (prompt stays empty), so this is a no-op.
                                if mcp_allows_idle() && adapter.resubmit_input_after_interrupt() && !unresolved_composer {
                                    resubmit_bounced_input_after_interrupt(
                                        &mut session,
                                        &mut detector,
                                        &mut last_emitted,
                                        &signal_tx,
                                        &agent_id,
                                    execution_generation,
                                        &mut output_rx,
                                        &mut session_tailer,
                                    &status_tx,
                                    resume_warming,
                                    )
                                    .await;
                                }
                                Ok(())
                            }
                            }
                        }
                        .await;
                        match interrupt_result {
                            Ok(()) => {
                                claude_replay.interrupted = true;
                                last_emitted.next_turn_owed =
                                    claude_next_turn_owed(&awaiting_composer, &claude_replay);
                                hide_owed_idle(&status_tx, &last_emitted);
                                turn_epochs.finish(&status_tx);
                                if turn_epochs.activate_next_queued_turn(&status_tx) {
                                    // State may remain Working across a provider-native
                                    // rollover; force a signal so the new tuple is visible.
                                    // The queued prompt's turn is running, so a screen that
                                    // reads `Idle` (no spinner yet) reports as `Working`.
                                    let state = detector.state();
                                    let state = deliverable_state(state.clone()).unwrap_or(state);
                                    if !withholds_replayed_error(resume_warming, &state, &detector) {
                                        last_emitted.state = None;
                                        emit_state(
                                            &signal_tx,
                                            &agent_id,
                                            execution_generation,
                                            &state,
                                            &mut last_emitted,
                                            &mut session_tailer,
                                            &status_tx,
                                        ).await;
                                    }
                                }
                                let _ = reply.send(Ok(InterruptResult::Applied));
                            }
                            Err(error) => {
                                let _ = reply.send(Err(error));
                            }
                        }
                    }
                    SupervisorMsg::RawInput(data) => {
                        if !mcp_allows_idle() {
                            held_raw_input.push_back(data);
                            continue;
                        }
                        // Raw user keystrokes supersede leak recovery — never let
                        // the cleaner wipe input the user is typing. They do not
                        // supersede a dialog-raised error: somebody attaching a
                        // terminal to a capped agent is how this went unreported
                        // for nine minutes in the first place.
                        leaked_answer = None;
                        last_raw_input = Some(Instant::now());
                        mark_unconfirmed_human_touched(&mut delivery_queue);
                        // If data contains Enter (\r or \n), extract the input
                        // currently visible at the prompt before writing, so we
                        // can emit InputSent for the chat transcript.
                        let has_enter = data.contains(&b'\r') || data.contains(&b'\n');
                        let input_text = if has_enter {
                            detector.extract_input()
                        } else {
                            None
                        };
                        let _ = session.write_all(&data).await;
                        if let Some(text) = input_text {
                            turn_epochs.note_top_level_input(&status_tx);
                            // Live keystroke passthrough — always untagged,
                            // never an outbox delivery.
                            push_delivery_entry(&status_tx, &mut delivery_queue, None, &text);
                            detector.note_input_sent();
                            last_activity = Instant::now();
                            last_activity_wall = SystemTime::now();
                            let _ = signal_tx.send(Signal::InputSent {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                                turn_epoch: Some(crate::engine::signal_identity(&status_tx).1),
                                text,
                                timestamp: SystemTime::now(),
                                triggering_event_id: None,
                            }).await;
                            let state = detector.state();
                            if !withholds_replayed_error(resume_warming, &state, &detector) {
                                emit_state(
                                    &signal_tx,
                                    &agent_id,
                                    execution_generation,
                                    &state,
                                    &mut last_emitted,
                                    &mut session_tailer,
                                    &status_tx,
                                ).await;
                            }
                        }
                    }
                    SupervisorMsg::Resize { rows, cols } => {
                        if let Err(e) = session.resize(rows, cols) {
                            tracing::warn!(agent = %agent_id, "PTY resize failed: {e}");
                        }
                        detector.resize(rows, cols);
                    }
                    SupervisorMsg::PtyStreamAdd(id) => {
                        pty_stream_ids.insert(id);
                        // Send a snapshot of the current terminal state so the
                        // viewer sees the TUI immediately (not a blank screen).
                        let snapshot = detector.screen_state_snapshot();
                        let mut redactor = crate::redaction::StreamRedactor::new();
                        let key = crate::redaction::StreamKey::new(agent_id.0.clone(), "snapshot", "snapshot");
                        let mut bytes = redactor.push(&key, &snapshot, Instant::now());
                        bytes.extend(redactor.finish(&key));
                        send_pty_content(&signal_tx, &agent_id, execution_generation,
                            crate::engine::signal_identity(&status_tx).0, &bytes).await;
                    }
                    SupervisorMsg::PtyStreamRemove(id) => {
                        pty_stream_ids.remove(&id);
                        // The last viewer's window is not the agent's terminal.
                        // A narrow dialog leaves Claude wrapping every long
                        // token, which is how a delivery went unprovable and
                        // unsent — so the PTY goes back
                        // to the geometry it was spawned with.
                        if pty_stream_ids.is_empty() {
                            pty_redactor.remove(&pty_redaction_key);
                            if let Err(e) = session.resize(crate::pty::PTY_ROWS, crate::pty::PTY_COLS) {
                                tracing::warn!(agent = %agent_id, "PTY restore failed: {e}");
                            }
                            detector.resize(crate::pty::PTY_ROWS, crate::pty::PTY_COLS);
                        }
                    }
                    SupervisorMsg::PtyStreamStopAll => {
                        // The control plane says nobody is watching. Stream ids
                        // it can no longer name are dropped here, which is the
                        // only way an undelivered `PtyStreamStop` ever stops
                        // producing output.
                        pty_stream_ids.clear();
                        pty_redactor.remove(&pty_redaction_key);
                        // Restored whether or not the set held anything: the
                        // command asserts a geometry as well as a detach, and
                        // `PtySession` drops a resize to the size already in
                        // force, so a redundant one costs the agent nothing.
                        if let Err(e) = session.resize(crate::pty::PTY_ROWS, crate::pty::PTY_COLS) {
                            tracing::warn!(agent = %agent_id, "PTY restore failed: {e}");
                        }
                        detector.resize(crate::pty::PTY_ROWS, crate::pty::PTY_COLS);
                    }
                    SupervisorMsg::ProvideAnswers(answers) => {
                        tracing::info!(agent = %agent_id, count = answers.len(), "providing answers to AskUserQuestion dialog");

                        let settle = Duration::from_millis(150);
                        for (i, answer) in answers.iter().enumerate() {
                            // Re-parse screen for each question to get the correct
                            // free-text option number (it may differ per question).
                            let free_text_option_num = adapter
                                .screen_parser()
                                .detect_ask_user(&detector.screen_contents())
                                .and_then(|qs| {
                                    qs.iter()
                                        .flat_map(|q| &q.options)
                                        .find(|o| o.is_free_text)
                                        .map(|o| o.number)
                                })
                                .unwrap_or(5);

                            match answer {
                                QuestionAnswer::SelectOption { option } => {
                                    let digit = format!("{option}");
                                    let _ = session.write_all(digit.as_bytes()).await;
                                    tokio::time::sleep(settle).await;
                                    tracing::debug!(agent = %agent_id, question = i + 1, option,
                                        "selected option");
                                }
                                QuestionAnswer::SelectOptions { options } => {
                                    // Multi-select: a number key TOGGLES an option
                                    // (it does not advance), and Claude may pre-check
                                    // some options. Re-read the live checkbox state and
                                    // toggle only the options whose state differs from
                                    // the requested set, then Tab to advance/submit.
                                    // (Enter would toggle the highlighted option, not
                                    // submit — so it must not be used here.)
                                    let current = adapter
                                        .screen_parser()
                                        .detect_ask_user(&detector.screen_contents())
                                        .and_then(|qs| qs.into_iter().next());
                                    if let Some(q) = current {
                                        for opt in &q.options {
                                            if opt.is_free_text {
                                                continue;
                                            }
                                            let want = options.contains(&opt.number);
                                            if want != opt.checked {
                                                let digit = format!("{}", opt.number);
                                                let _ = session.write_all(digit.as_bytes()).await;
                                                tokio::time::sleep(settle).await;
                                                while let Ok(bytes) = output_rx.try_recv() {
                                                    detector.on_bytes(&bytes);
                                                }
                                            }
                                        }
                                    }
                                    // Tab moves to the next tab (the Submit tab after the
                                    // last question), where the trailing loop below types
                                    // "1" to submit.
                                    let _ = session.write_all(b"\t").await;
                                    tokio::time::sleep(settle).await;
                                    tracing::debug!(agent = %agent_id, question = i + 1,
                                        options = ?options, "toggled multi-select options");
                                }
                                QuestionAnswer::FreeText { text } => {
                                    let digit = format!("{free_text_option_num}");
                                    let _ = session.write_all(digit.as_bytes()).await;
                                    tokio::time::sleep(settle).await;
                                    // Flatten newlines — TUI text input is single-line.
                                    let flat = text.replace(['\n', '\r'], " ");
                                    let _ = session.write_all(flat.as_bytes()).await;
                                    tokio::time::sleep(settle).await;
                                    let _ = session.write_all(b"\r").await;
                                    tokio::time::sleep(settle).await;
                                    tracing::debug!(agent = %agent_id, question = i + 1,
                                        "submitted free text");
                                }
                            }

                            // Drain PTY output so detector sees the TUI advance.
                            while let Ok(bytes) = output_rx.try_recv() {
                                detector.on_bytes(&bytes);
                            }
                        }

                        // After all answers, the TUI may show the Submit screen.
                        for attempt in 0..10 {
                            tokio::time::sleep(settle).await;
                            while let Ok(bytes) = output_rx.try_recv() {
                                for s in detector.on_bytes(&bytes) {
                                    if withholds_replayed_error(resume_warming, &s, &detector) {
                                        continue;
                                    }
                                    emit_state(
                                        &signal_tx,
                                        &agent_id,
                                        execution_generation,
                                        &s,
                                        &mut last_emitted,
                                        &mut session_tailer,
                                        &status_tx,
                                    ).await;
                                }
                            }
                            let post_screen = detector.screen_contents().to_lowercase();
                            if post_screen.contains("submit answers") {
                                tracing::debug!(agent = %agent_id, attempt,
                                    "at submit screen, auto-submitting");
                                let _ = session.write_all(b"1").await;
                                tokio::time::sleep(settle).await;
                                break;
                            }
                        }
                    }
                    SupervisorMsg::ProvideFeedback { option, reply } => {
                        let turn = definitive_tail_turn(&mut session_tailer);
                        if turn.is_none() {
                            let _ = reply.send(Err(FEEDBACK_SETTLING.to_owned()));
                            continue;
                        }
                        let request = live_feedback(adapter.as_ref(), &detector.screen_contents(), &claude_replay, turn);
                        let result = if request != answered_feedback
                            && request.as_ref().is_some_and(|req| feedback_option_is_offered(req, &option)) {
                            session.write_all(option.as_bytes()).await.map_err(|e| e.to_string())
                        } else {
                            Err("feedback option not available on the live survey".to_owned())
                        };
                        if result.is_ok() {
                            answered_feedback = request;
                            detector.note_input_sent();
                            last_activity = Instant::now();
                            last_activity_wall = SystemTime::now();
                        }
                        let _ = reply.send(result);
                    }
                    SupervisorMsg::Stop { reason: _ } => {
                        signal_tx.stop_resource_refresh();
                        stop_received = true;
                        // An agent being torn down has no state worth publishing:
                        // a cap it is not going to sit out is not a fact anyone
                        // acts on.
                        pending_dialog_error = None;
                        // Snapshot setsid escapee descendants BEFORE we kill the
                        // agent — once the tree is torn down their ancestry is
                        // lost and they can no longer be discovered via /proc.
                        if pid != 0 {
                            escapee_pids = crate::blocking::run_short_blocking(move || crate::engine::process_tree::all_descendant_pids(pid)).await.unwrap_or_default();
                        }
                        // Final flush: bypass notify gate to read any pending JSONL entries.
                        drain_and_emit(&mut detector, &mut session_tailer, &signal_tx, &agent_id, execution_generation, &status_tx, true, false, &mut last_emitted, &mut delivery_queue, &mut turn_epochs, &mut turn_state_forced, &mut pending_dialog_error, &mut claude_replay).await;
                        match adapter.stop_method() {
                            StopMethod::Signal(sig) => {
                                if let Some(pid) = session.child.id() {
                                    let _ = nix::sys::signal::kill(
                                        nix::unistd::Pid::from_raw(pid as i32),
                                        sig,
                                    );
                                }
                            }
                            StopMethod::QuitSequence(seq) => {
                                let _ = session.write_all(seq.as_bytes()).await;
                            }
                        }
                        let _ = session.child.start_kill();
                        break;
                    }
                }
            }
            _ = tick.tick() => {
                let mut idle_decision_due = false;
                let mut backstop_window_elapsed = false;
                let mut nudge_decision = None;
                let now = Instant::now();
                let confirmation_ambiguous = delivery_queue.iter().any(|entry| {
                    matches!(&entry.phase, DeliveryPhase::WrittenUnconfirmed { .. })
                });
                // Idle inference waits for the delivery to resolve, but a held
                // error line settles on its own clock: the provider may have
                // answered the write with nothing more to paint.
                let tick_transitions = if confirmation_ambiguous {
                    detector.settle_error_candidate(now).into_iter().collect()
                } else {
                    detector.on_tick(now)
                };
                // Drain messages/deltas BEFORE state transitions so that
                // AgentMessage is emitted before the Idle that finalized it.
                if resume_warming && settled_at_prompt(&detector) {
                    resume_warming = false;
                    tracing::debug!(agent = %agent_id, "resume warm-up complete (tick), suppression lifted");
                }
                let preview_adopted = drain_and_emit(&mut detector, &mut session_tailer, &signal_tx, &agent_id, execution_generation, &status_tx, false, resume_warming, &mut last_emitted, &mut delivery_queue, &mut turn_epochs, &mut turn_state_forced, &mut pending_dialog_error, &mut claude_replay).await;
                let tick_transitions = tick_transitions_after_drain(
                    tick_transitions,
                    detector.state().is_quota_exceeded(),
                    preview_adopted,
                );
                // An interrupt here ends the turn like `SupervisorMsg::Interrupt`
                // does: what it took in unanswered becomes owed again.
                if mcp_open && apply_native_wait_decisions(&mut session, &adapter, &mut session_tailer, &agent_id, &status_tx, &mut delivery_queue).await {
                    claude_replay.interrupted = true;
                }
                // Every confirmation gets a write-anchored budget, independent
                // of terminal chatter and the inactivity heartbeat.
                if let Some(position) = delivery_queue.iter().position(|entry| {
                    matches!(entry.phase, DeliveryPhase::WrittenUnconfirmed { .. })
                }).filter(|_| mcp_open) {
                    let composer = detector.composer_state();
                    let settled = terminal_settled(last_raw_input);
                    let written_at = delivery_queue[position].queued_at;
                    let action = advance_delivery_recovery(
                        &mut delivery_queue[position], &composer, Instant::now(), settled,
                    );
                    let human_touched = matches!(&delivery_queue[position].phase,
                        DeliveryPhase::WrittenUnconfirmed { human_touched: true, .. });
                    recovery_observation = Some(RecoveryObservation {
                        human_touched, terminal_settled: settled,
                        may_submit: action == RecoveryAction::Enter,
                        heartbeat_emitted: false,
                    });
                    if matches!(&delivery_queue[position].phase,
                        DeliveryPhase::WrittenUnconfirmed { recovery, .. } if recovery.failure_reported) {
                        // Followers remain provably unwritten, including those
                        // admitted after expiry while PTY chatter delays heartbeat.
                        let dropped: Vec<String> = awaiting_composer.drain(..)
                            .filter_map(|input| input.delivery_attempt_id).collect();
                        if !dropped.is_empty() {
                            record_deliveries_dropped(&status_tx, &dropped);
                            let _ = signal_tx.send(Signal::InputDeliveryDropped {
                                agent_id: agent_id.clone(), execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                                delivery_attempt_ids: dropped,
                            }).await;
                        }
                    }
                    match action {
                        RecoveryAction::Enter => {
                            if session.write_all(b"\r").await.is_ok() {
                                if let DeliveryPhase::WrittenUnconfirmed { recovery, .. } = &mut delivery_queue[position].phase {
                                    note_enter_written(recovery, &mut turn_epochs, &status_tx);
                                }
                            }
                        }
                        RecoveryAction::Confirm => {
                            // Submission only; the `InputSent` stays owed until
                            // a turn takes the text in.
                            delivery_queue[position].phase = DeliveryPhase::SubmittedAwaitingTurn;
                            // The Enter this confirms allocated the epoch.
                            report_unobservable_intake(session_tailer.is_some(), delivery_queue.get_mut(position), &signal_tx, &agent_id, execution_generation, &status_tx).await;
                            let state = detector.note_delivery_confirmed(written_at);
                            heartbeat_pending = false;
                            last_activity = Instant::now();
                            last_activity_wall = SystemTime::now();
                            emit_state(&signal_tx, &agent_id, execution_generation, &state,
                                &mut last_emitted, &mut session_tailer, &status_tx).await;
                            update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                        }
                        RecoveryAction::Expire => {
                            if let Some(state) = note_delivery_unconfirmed(&mut detector, written_at) {
                                emit_state(&signal_tx, &agent_id, execution_generation, &state,
                                    &mut last_emitted, &mut session_tailer, &status_tx).await;
                                update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                            }
                        }
                        RecoveryAction::Observe => {}
                    }
                }

                // Startup dialogs, on the clock as well as on output. A CLI
                // wedged on a dialog stops emitting, so the output arm above
                // never looks at it again — this is the only path that reaches
                // a frozen trust menu.
                // The LIVE screen reading, not only the debounced state: the
                // detector needs 2 s of quiet before it will call a prompt
                // Idle, and a CLI that has painted its prompt has plainly
                // started even if that clock has not run out yet.
                // Latched, so a settled agent pays no screen sanitize per frame.
                if !first_idle_seen && cli_reached_prompt(&detector) {
                    first_idle_seen = true;
                }
                if dialogs_active {
                    if settled_at_prompt(&detector) {
                        dialogs_active = false;
                    } else {
                        answer_startup_dialogs(
                            &agent_id,
                            &startup_dialogs,
                            &mut startup_dialog_states,
                            &detector,
                            &mut session,
                            &mut leaked_answer,
                            &mut leak_clear_attempts,
                            &mut leak_watch_frames,
                        )
                        .await;
                    }
                }
                if mcp_open && should_report_startup_stall(
                    first_idle_seen,
                    startup_stall_reported,
                    spawn_at.elapsed(),
                    last_activity.elapsed(),
                    &stall_policy,
                ) {
                    startup_stall_reported = true;
                    let detail = describe_startup_stall(
                        &startup_dialogs,
                        &startup_dialog_states,
                        &detector.screen_contents(),
                        spawn_at.elapsed(),
                    );
                    tracing::warn!(agent = %agent_id, detail = %detail, "startup stalled");
                    let state = detector.note_operational_error(AgentError {
                        kind: AgentErrorKind::Unknown,
                        provider_code: Some("startup_stalled".to_string()),
                        message: Some(detail),
                    });
                    emit_state(
                        &signal_tx,
                        &agent_id,
                        execution_generation,
                        &state,
                        &mut last_emitted,
                        &mut session_tailer,
                        &status_tx,
                    )
                    .await;
                    update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                }
                for s in &tick_transitions {
                    if matches!(s, AgentState::Idle) {
                        // Start debounce timer instead of emitting immediately.
                        if idle_pending_since.is_none() {
                            idle_pending_since = Some(now);
                        }
                        // Don't emit yet — handled below.
                    } else {
                        // Non-idle transition cancels pending idle.
                        idle_pending_since = None;
                        // Mirror the on_bytes suppression: during resume warm-up
                        // a stale error line repainted from the resumed
                        // transcript must not emit an error-state signal.
                        if withholds_replayed_error(resume_warming, s, &detector) {
                            tracing::debug!(
                                agent = %agent_id,
                                error_state = ?s,
                                "suppressing replayed error-state transition during resume warm-up (tick)"
                            );
                            continue;
                        }
                        // Harness resumed (compacting / asking-user activity) —
                        // a dialog-raised error's premise just expired. The
                        // connection-drop nudge disarms on publication.
                        if matches!(s, AgentState::Working(_)) {
                            pending_dialog_error = None;
                        }
                        if is_parent_turn_activity(s) {
                            turn_epochs.activate_next_queued_turn(&status_tx);
                        }
                        emit_state(
                            &signal_tx,
                            &agent_id,
                                    execution_generation,
                            s,
                            &mut last_emitted,
                            &mut session_tailer,
                        &status_tx,
                        ).await;
                        update_status(&status_tx, &shell_veto, &last_emitted, s, last_activity_wall);
                    }
                }
                // A live turn report is the one thing that can vouch for the tailer
                // again after a backstop wiped its turn state. Sampled every tick,
                // right after `drain_and_emit` polled the tailer, so a `Start` that
                // arrives while nothing is idle still clears the mark.
                if definitive_tail_turn(&mut session_tailer) == Some(true)
                {
                    turn_state_forced = false;
                }
                // Probe for a live background shell only while an `Idle` is
                // pending, before anything below emits or publishes it.
                if idle_pending_since.is_some() && matches!(detector.state(), AgentState::Idle) {
                    shell_veto.refresh(now).await;
                } else {
                    shell_veto.reset();
                }
                // The live screen's own idle clock, kept beside the debounce's.
                if idle_pending_since.is_none() {
                    screen_idle_since = None;
                } else if detector.screen_reads_idle() {
                    screen_idle_since.get_or_insert(now);
                } else {
                    // The reading lapsed: the backstop's window restarts from
                    // scratch. `idle_pending_since` deliberately stays armed —
                    // re-arming it needs a fresh `Idle` transition, and the sticky
                    // detector will never produce one from a frozen screen, so
                    // disarming here would strand the debounce for good.
                    screen_idle_since = None;
                }
                // Emit debounced Idle if the detector has been continuously idle long enough.
                // Suppress while the session log says the turn is still in progress: during a
                // long model-generation gap (large context / extended thinking) the screen shows
                // no spinner for longer than the idle threshold, but the model still owes output.
                // Leave `idle_pending_since` armed so Idle fires on a later tick once the turn
                // completes and the screen is still idle. `drain_and_emit` above already polled the
                // tailer this tick, so this reflects the latest turn state. Tailers that don't
                // track turn state return `false`, preserving prior behaviour.
                if let Some(since) = idle_pending_since {
                    let turn_in_progress = session_tailer
                        .as_ref()
                        .map(|t| t.turn_in_progress())
                        .unwrap_or(false);
                    // Continuity is measured from the later of the two clocks:
                    // after a screen-idle reading lapses and comes back, the
                    // debounce starts again rather than firing instantly off an
                    // arming time that predates the whole interruption.
                    let idle_elapsed =
                        now.duration_since(screen_idle_since.map_or(since, |at| at.max(since)));
                    // Both halves of "idle": the state machine's verdict AND what
                    // the screen says on this tick. See `should_emit_debounced_idle`
                    // for why the state alone is not enough.
                    let detector_is_idle =
                        matches!(detector.state(), AgentState::Idle) && screen_idle_since.is_some();
                    // Backstop window: the heartbeat idle window, floored so a
                    // degenerate `heartbeat_idle` (e.g. 0) can't make the
                    // backstop fire the instant the screen goes idle and
                    // emit a spurious mid-turn idle.
                    let idle_backstop = heartbeat_idle.max(Duration::from_secs(30));
                    let screen_idle_elapsed = screen_idle_since
                        .is_some_and(|at| now.duration_since(at) >= idle_backstop);
                    let force = should_force_idle_backstop(
                        idle_elapsed >= idle_backstop,
                        detector_is_idle,
                        screen_idle_elapsed,
                    );
                    let debounced = should_emit_debounced_idle(
                        idle_elapsed >= idle_debounce,
                        detector_is_idle,
                        turn_in_progress,
                    );
                    idle_decision_due = debounced || force;
                    backstop_window_elapsed = idle_elapsed >= idle_backstop;
                    let emit_idle =
                        idle_emission_allowed(debounced, force, shell_veto.withholds_idle());
                    // A live background shell withholds both the debounced and
                    // the forced `Idle`. `idle_pending_since` stays armed, so
                    // `Idle` fires on the first tick after the shell exits.
                    if (debounced || force) && !emit_idle {
                        if shell_veto.take_log_slot() {
                            tracing::debug!(
                                agent = %agent_id,
                                forced = force,
                                "withholding Idle: background shell still running"
                            );
                        }
                    } else if emit_idle {
                        // Backstop fired while the tailer still believes the turn
                        // is in progress: the terminal marker never arrived (a
                        // hung turn). Clear the latched flag so it can't re-suppress
                        // a later idle, and record why we forced the transition.
                        let forced_past_latched_turn = force && turn_in_progress;
                        if forced_past_latched_turn {
                            tracing::warn!(
                                agent = %agent_id,
                                idle_secs = idle_elapsed.as_secs(),
                                retained_deliveries = delivery_queue.len(),
                                "forcing Idle via backstop: turn_in_progress latched true past heartbeat window"
                            );
                            if let Some(t) = session_tailer.as_mut() {
                                t.reset_turn_state();
                            }
                            // The flag from here on is the runtime's guess, not
                            // the log's answer, so it may not condemn anything
                            // until the log vouches for it again. Mark what was
                            // queued under the turn we just declared dead, so a
                            // later drop warning can say the entry outlived a
                            // backstop rather than merely going unclaimed.
                            turn_state_forced = true;
                            for entry in delivery_queue
                                .iter_mut()
                                .filter(|e| matches!(e.phase, DeliveryPhase::SubmittedAwaitingTurn))
                            {
                                entry.quarantined = true;
                            }
                        }
                        idle_pending_since = None;
                        let idle = AgentState::Idle;
                        turn_epochs.finish(&status_tx);
                        last_emitted.next_turn_owed =
                            claude_next_turn_owed(&awaiting_composer, &claude_replay);
                        if last_emitted.next_turn_owed {
                            // The supervisor starts the next turn itself right
                            // away; an `Idle` in between would be stale by the
                            // time anything acted on it. Everything else this
                            // `Idle` proves still runs below.
                            last_emitted.idle_withheld = true;
                        } else {
                            emit_state(
                                &signal_tx,
                                &agent_id,
                                execution_generation,
                                &idle,
                                &mut last_emitted,
                                &mut session_tailer,
                                &status_tx,
                            ).await;
                            update_status(&status_tx, &shell_veto, &last_emitted, &idle, last_activity_wall);
                        }
                        dialogs_active = false;
                        // Orphan reap: reaching genuine debounced Idle is proof
                        // nothing is still in flight — a queued entry due to run
                        // would have kept `turn_in_progress` suppressing Idle. Any
                        // delivery-queue entries left at this point are
                        // provably stale (a dialog ate the write, a writer
                        // this table missed, or the CLI dropped a queued
                        // mid-turn message instead of running it later).
                        //
                        // That proof rests on the tailer's turn state, and a
                        // backstop-forced Idle is exactly where that state stops
                        // being evidence — see `may_reap_orphaned_deliveries`.
                        // The veto covers this Idle AND every later one until the
                        // log itself reports a turn again.
                        let dropped = if may_reap_orphaned_deliveries(
                            forced_past_latched_turn,
                            turn_state_forced,
                        ) {
                            // Same proof, applied to the epoch side: an idle CLI
                            // has an empty input queue, so any queued turns still
                            // counted here are stale and would otherwise allocate
                            // an epoch for a turn that will never start. It moves
                            // under the same guard as the reap: retained entries
                            // keep their slots, or the turn that finally runs one
                            // allocates no epoch and answers a conditional
                            // interrupt with `NoActiveTurn`.
                            turn_epochs.clear_queued_turns();
                            // And to the transcript side: an epoch whose input
                            // never wrote a turn (a local slash command such as
                            // `/context`) never will, so the cursor closes it.
                            // Left open, every later prompt would be stamped one
                            // epoch behind, read as stale, and its delivery
                            // reaped here as dropped.
                            close_untranscribed_epochs(&mut session_tailer, &status_tx);
                            reap_orphaned_deliveries(&status_tx, &mut delivery_queue)
                        } else {
                            Vec::new()
                        };
                        // The interrupted turn is over and nothing took its
                        // place: what it took in unanswered is owed again.
                        if claude_replay.interrupted {
                            claude_replay.make_due();
                        }
                        if !dropped.is_empty() {
                            for reaped in &dropped {
                                tracing::warn!(
                                    agent = %agent_id,
                                    delivery_attempt_id = %reaped.id,
                                    waited_secs = reaped.waited.as_secs(),
                                    quarantined = reaped.quarantined,
                                    phase = "submitted_awaiting_turn",
                                    "delivery reaped as dropped: the CLI reached a proven idle without ever starting this queued prompt"
                                );
                            }
                            let _ = signal_tx
                                .send(Signal::InputDeliveryDropped {
                                    agent_id: agent_id.clone(),
                                    execution_generation,
                                    spawn_incarnation_id: crate::engine::signal_identity(
                                        &status_tx,
                                    )
                                    .0,
                                    delivery_attempt_ids: dropped
                                        .into_iter()
                                        .map(|reaped| reaped.id)
                                        .collect(),
                                })
                                .await;
                        }
                        // Note: last_emitted_ask_user and last_emitted_feedback
                        // are deliberately NOT reset here. Resetting on every
                        // debounced Idle caused the FeedbackRequested event to
                        // re-fire on any Idle flap, producing hundreds of
                        // duplicate events per session. Content-based dedup
                        // below handles re-emission correctly across flaps.
                    }
                }
                // A dialog-raised error whose grace has run out. The session log
                // did not complete it, so report what the dialog knew: an
                // incomplete quota error still parks the agent and still tells a
                // person why, which beats the silence this whole path replaced.
                if pending_dialog_error
                    .as_ref()
                    .is_some_and(|p| Instant::now() >= p.deadline)
                {
                    let pending = pending_dialog_error.take().expect("checked above");
                    tracing::warn!(
                        agent = %agent_id,
                        dialog = pending.label,
                        error = ?pending.error,
                        "session log never confirmed the dialog's error — reporting it without a reset time"
                    );
                    let state = detector.note_operational_error(pending.error);
                    emit_state(
                        &signal_tx,
                        &agent_id,
                        execution_generation,
                        &state,
                        &mut last_emitted,
                        &mut session_tailer,
                        &status_tx,
                    )
                    .await;
                    update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                }
                // A cap only the screen showed, whose grace ran out with no
                // session-log report of it: the screen's version is the report.
                if let Some(state) = last_emitted.take_expired_screen_quota(Instant::now()) {
                    tracing::warn!(
                        agent = %agent_id,
                        ?state,
                        "session log never reported the on-screen quota error — reporting the screen's"
                    );
                    publish_state(
                        &signal_tx,
                        &agent_id,
                        execution_generation,
                        &state,
                        &mut last_emitted,
                        &mut session_tailer,
                        &status_tx,
                        None,
                        false,
                    )
                    .await;
                    update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                }
                // Auto-nudge after a mid-response connection drop: once the
                // agent has settled Idle (harness NOT working — is_idle is false
                // while any active spinner shows), send "continue" so the
                // abandoned turn resumes. Unlike quota this is ungated: a dropped
                // connection is a transient fault, not a paused quota window.
                if mcp_open && last_emitted.api_error_nudge
                    && !composer_write_blocked(&delivery_queue)
                    && matches!(detector.state(), AgentState::Idle)
                    && adapter
                        .screen_parser()
                        .is_idle(&detector.screen_contents())
                {
                    last_emitted.api_error_nudge = false;
                    tracing::info!(
                        agent = %agent_id,
                        "api error settled idle — nudging agent with 'continue'"
                    );
                    let text = RECOVERY_CONTINUE_NUDGE;
                    let deferred = adapter.needs_deferred_enter(text);
                    let line = adapter.format_input(text);
                    if session.write_all(line.as_bytes()).await.is_ok() {
                        // Runtime-originated auto-nudge — untagged.
                        push_delivery_entry(&status_tx, &mut delivery_queue, None, text);
                        if deferred {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            let _ = session.write_all(b"\r").await;
                        }
                        // The nudge is an attempt, not recovery: a retry that
                        // meets the same error repeats a frame the dedup drops,
                        // so only new output may end the published error.
                        match &last_emitted.state {
                            Some(AgentState::Errored(error)) => {
                                detector.note_recovery_nudge_sent(error.clone())
                            }
                            _ => detector.note_input_sent(),
                        }
                        last_activity = Instant::now();
                        last_activity_wall = SystemTime::now();
                        // Confirm the nudge was actually submitted — Claude's TUI
                        // can leave typed text sitting in the input field unsent.
                        // Mirrors the SupervisorMsg::Input path.
                        if adapter.needs_enter_confirmation() {
                            confirm_enter_submitted(
                                &mut session,
                                &mut detector,
                                &mut last_emitted,
                                &signal_tx,
                                &agent_id,
                                    execution_generation,
                                &mut output_rx,
                                &mut session_tailer,
                            &status_tx,
                            resume_warming,
                            )
                            .await;
                        }
                    }
                }
                // Emit a FeedbackRequested signal once per distinct inline survey
                // prompt, when idle with the prompt on screen. The Claude CLI
                // keeps a prompt visible until the user answers it, so dedup on
                // content: the same prompt repainted is not re-emitted, while the
                // next step of the survey (different question + options) is.
                if matches!(detector.state(), AgentState::Idle) {
                    if let Some(request) = live_feedback(adapter.as_ref(), &detector.screen_contents(), &claude_replay, definitive_tail_turn(&mut session_tailer)) {
                        if should_emit_feedback(last_emitted_feedback.as_ref(), &request) {
                            last_emitted_feedback = Some(request.clone());
                            let _ = signal_tx.send(Signal::FeedbackRequested {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                                turn_epoch: Some(crate::engine::signal_identity(&status_tx).1),
                                request,
                            }).await;
                        }
                    }
                }
                // Auto-discover all question tabs while an AskUserQuestion dialog
                // is showing, so the UI gets every question in one panel (and the
                // user answers + submits in a single round-trip).
                //
                // Driven off the *current* detector state — not only this tick's
                // transitions — because `AskingUser` is emitted by the detector on
                // the settling tick; relying on `tick_transitions.last()` gave the
                // enumeration a single shot. A dialog with long option descriptions
                // / side panels renders the next tab well past a fixed short sleep,
                // so that one shot under-enumerated and the dialog silently
                // degraded to one-question-per-submit. We now (a) poll until the
                // active question actually changes after each Tab, and (b) treat the
                // dialog as discovered only once we have collected at least
                // `tab_count` questions, so an under-enumeration self-heals on a
                // later tick.
                if let AgentState::Working(Some(WorkingActivity::AskingUser(active))) =
                    detector.state()
                {
                    let first_title = active.first().map(|q| q.title.clone());
                    let tab_count = adapter
                        .screen_parser()
                        .count_ask_user_tabs(&detector.screen_contents());
                    let fully_discovered = first_title.as_deref().is_some_and(|t| {
                        last_emitted_ask_user.as_ref().is_some_and(|prev| {
                            prev.iter().any(|p| p.title == t) && prev.len() >= tab_count.max(1)
                        })
                    });
                    // Reset the bounded-retry counter when we start enumerating a
                    // different active question (new dialog, or the dialog advanced
                    // to a later tab while answering).
                    if ask_user_discovery_title != first_title {
                        ask_user_discovery_title = first_title.clone();
                        ask_user_discovery_attempts = 0;
                    }
                    // Stop retrying after the cap so a dialog we can never fully
                    // distinguish (e.g. duplicate question titles) doesn't re-walk
                    // the tabs on every tick; we keep whatever subset was emitted.
                    let exhausted_retries =
                        ask_user_discovery_attempts >= ASK_USER_DISCOVERY_MAX_ATTEMPTS;
                    if !fully_discovered && !exhausted_retries {
                        ask_user_discovery_attempts += 1;
                        if tab_count > 1 {
                            // Poll budget for a single tab to re-render after a key.
                            let nav_deadline = Duration::from_millis(1500);
                            let mut all_questions = Vec::new();

                            // Collect the current (first) question.
                            if let Some(qs) = adapter
                                .screen_parser()
                                .detect_ask_user(&detector.screen_contents())
                            {
                                all_questions.extend(qs);
                            }
                            let mut prev_title =
                                all_questions.first().map(|q| q.title.clone());

                            // Navigate right through the remaining tabs. Tab/arrow
                            // keys switch question tabs in the Claude Code TUI, and
                            // tabbing off an *unanswered* multi-select question does
                            // not commit it, so this read-only walk is safe.
                            // `process_bytes_only` feeds the vt screen without
                            // emitting state transitions during discovery.
                            for _ in 1..tab_count {
                                let _ = session.write_all(b"\t").await;
                                let deadline = Instant::now() + nav_deadline;
                                loop {
                                    while let Ok(bytes) = output_rx.try_recv() {
                                        detector.process_bytes_only(&bytes);
                                    }
                                    let cur = adapter
                                        .screen_parser()
                                        .detect_ask_user(&detector.screen_contents())
                                        .and_then(|qs| qs.into_iter().next());
                                    let cur_title = cur.as_ref().map(|q| q.title.clone());
                                    if cur.is_some() && cur_title != prev_title {
                                        if let Some(q) = cur {
                                            if !all_questions
                                                .iter()
                                                .any(|existing| existing.title == q.title)
                                            {
                                                all_questions.push(q);
                                            }
                                        }
                                        prev_title = cur_title;
                                        break;
                                    }
                                    if Instant::now() >= deadline {
                                        break;
                                    }
                                    tokio::time::sleep(Duration::from_millis(25)).await;
                                }
                            }

                            // Navigate back to the first tab, polling per step.
                            for _ in 1..tab_count {
                                let before = adapter
                                    .screen_parser()
                                    .detect_ask_user(&detector.screen_contents())
                                    .and_then(|qs| qs.into_iter().next())
                                    .map(|q| q.title);
                                let _ = session.write_all(b"\x1b[Z").await;
                                let deadline = Instant::now() + nav_deadline;
                                loop {
                                    while let Ok(bytes) = output_rx.try_recv() {
                                        detector.process_bytes_only(&bytes);
                                    }
                                    let cur = adapter
                                        .screen_parser()
                                        .detect_ask_user(&detector.screen_contents())
                                        .and_then(|qs| qs.into_iter().next())
                                        .map(|q| q.title);
                                    if cur.is_some() && cur != before {
                                        break;
                                    }
                                    if Instant::now() >= deadline {
                                        break;
                                    }
                                    tokio::time::sleep(Duration::from_millis(25)).await;
                                }
                            }

                            tracing::info!(
                                agent = %agent_id,
                                tabs = tab_count,
                                discovered = all_questions.len(),
                                "discovered AskUserQuestion tabs"
                            );

                            // Emit the complete set once we have more than one
                            // question. Cache it as the discovered set only when it
                            // improves coverage (or is complete), so an
                            // under-enumerated attempt is retried next tick rather
                            // than locked in.
                            if all_questions.len() > 1 {
                                let state = AgentState::Working(Some(
                                    WorkingActivity::AskingUser(all_questions.clone()),
                                ));
                                emit_state(
                                    &signal_tx,
                                    &agent_id,
                                    execution_generation,
                                    &state,
                                    &mut last_emitted,
                                    &mut session_tailer,
                                &status_tx,
                                ).await;
                            }
                            let improves = last_emitted_ask_user
                                .as_ref()
                                .map(|prev| all_questions.len() > prev.len())
                                .unwrap_or(true);
                            if improves || all_questions.len() >= tab_count {
                                last_emitted_ask_user = Some(all_questions);
                            }
                        } else {
                            // Single-tab dialog — no discovery needed, but cache the
                            // active question so a flap re-detecting it doesn't
                            // re-enter this branch.
                            last_emitted_ask_user = Some(active);
                        }
                    }
                }
                // Dismissed once and still quiet means nothing on screen has
                // changed, because a repaint would have moved `last_activity`.
                // Without this the work below repeats every 200 ms for as long
                // as the agent stays legitimately quiet.
                let watchdog_now = Instant::now();
                if turn_observation.checkpoint(watchdog_now) {
                    turn_stall_checked_at = None;
                    if let Some(worker) = session_worker(&mut session_tailer) {
                        worker.request_poll();
                    }
                }
                let observed_quiet = turn_observation.quiet_for(watchdog_now, last_activity);
                let idle_stall_veto = defer_turn_stall(detector.screen_reads_idle(), definitive_tail_turn(&mut session_tailer));
                if output_rx.is_empty() && !idle_stall_veto && turn_stall_checked_at != Some(last_activity)
                    && should_report_turn_stall(
                        first_idle_seen,
                        last_turn_stall_report,
                        &detector.state(),
                        last_activity,
                        observed_quiet,
                        &stall_policy,
                    )
                {
                    // Only now look at the screen: quiet has innocent causes
                    // that must not be reported, but each check costs a
                    // sanitize, so the clock and state gates come first. Same
                    // shape as the 300 s background nudge below.
                    turn_stall_checked_at = Some(last_activity);

                    // A human typing into the PTY viewer and pausing mid-draft.
                    // Claude holds a non-empty composer out of `Idle`, so the
                    // echo of what they typed is the last activity and the
                    // state is `Working(None)` — indistinguishable from a wedge
                    // by the clock alone. Someone is right there; erroring the
                    // agent under their cursor is the worst possible answer.
                    let drafting = matches!(detector.composer_state(), ComposerState::Text(..));

                    let screen = detector.screen_contents();
                    let parser = adapter.screen_parser();
                    // A permission prompt still on screen is one no runtime
                    // dialog handler answers, and it blocks whoever raised it
                    // until a human does. It is never benign quiet, even while
                    // background agents run: the prompt usually comes from one
                    // of them. Its own kind tells the user what to do.
                    let pending_prompt = if drafting {
                        None
                    } else {
                        parser.pending_permission_prompt(&screen)
                    };
                    // A backgrounded shell, monitor, dev server or agent keeps
                    // the parser out of `Idle` with a quiet PTY by design, and
                    // already has its own recovery in `background_tasks_nudge`
                    // at 300 s. Reporting here would pre-empt it by three
                    // minutes.
                    let busy_in_background = pending_prompt.is_none()
                        && (parser.detect_background_tasks(&screen)
                            || parser.detect_background_agent(&screen));

                    if let Some(summary) = pending_prompt {
                        tracing::warn!(
                            agent = %agent_id,
                            prompt = %summary,
                            quiet_secs = observed_quiet.as_secs(),
                            "turn stalled on an unanswered permission prompt"
                        );
                        last_turn_stall_report = Some(watchdog_now);
                        let state = detector.note_operational_error(AgentError {
                            kind: AgentErrorKind::PermissionPrompt,
                            provider_code: Some("turn_stalled".to_string()),
                            message: Some(summary),
                        });
                        emit_state(
                            &signal_tx,
                            &agent_id,
                            execution_generation,
                            &state,
                            &mut last_emitted,
                            &mut session_tailer,
                            &status_tx,
                        )
                        .await;
                        update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                    } else if drafting || busy_in_background {
                        tracing::debug!(
                            agent = %agent_id,
                            drafting,
                            busy_in_background,
                            "turn quiet for a benign reason; not a stall"
                        );
                    } else {
                        let detail = describe_turn_stall(
                            &runtime_dialogs,
                            &screen,
                            observed_quiet,
                        );
                        tracing::warn!(agent = %agent_id, detail = %detail, "turn stalled");
                        last_turn_stall_report = Some(watchdog_now);
                        let state = detector.note_operational_error(AgentError {
                            kind: AgentErrorKind::Unknown,
                            provider_code: Some("turn_stalled".to_string()),
                            message: Some(detail),
                        });
                        emit_state(
                            &signal_tx,
                            &agent_id,
                            execution_generation,
                            &state,
                            &mut last_emitted,
                            &mut session_tailer,
                            &status_tx,
                        )
                        .await;
                        update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                    }
                }
                if let Some(worker) = session_worker(&mut session_tailer) {
                    let record = status_tx.borrow();
                    worker.sync_identity(record.last_turn_epoch, record.turn_epoch);
                    worker.request_poll();
                }
                // Emit SessionStarted once the tailer discovers the session ID.
                if !session_id_emitted {
                    if let Some(ref mut tailer) = session_tailer {
                        if let Some(sid) = tailer.session_id() {
                            if let Some(facts) = &git_execution.live_facts {
                                facts.set_session(&sid, None);
                            }
                            let _ = signal_tx.send(Signal::SessionStarted {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                                session_id: sid,
                                resumable: true,
                                replaces_session_id: None,
                            }).await;
                            session_id_emitted = true;
                        }
                    }
                }
                if mcp_open && last_activity.elapsed() >= heartbeat_idle && !heartbeat_pending
                    && !delivery_recovery_active(&delivery_queue, Instant::now()) {
                    let awaiting: Vec<AwaitingComposerInput> = awaiting_composer.drain(..).collect();
                    let dropped: Vec<String> = awaiting
                        .iter()
                        .filter_map(|input| input.delivery_attempt_id.clone())
                        .collect();
                    let has_untagged = awaiting
                        .iter()
                        .any(|input| input.delivery_attempt_id.is_none());
                    if !dropped.is_empty() {
                        record_deliveries_dropped(&status_tx, &dropped);
                        let _ = signal_tx
                            .send(Signal::InputDeliveryDropped {
                                agent_id: agent_id.clone(),
                                execution_generation,
                                spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                                delivery_attempt_ids: dropped,
                            })
                            .await;
                    }

                    if has_untagged {
                        let state = detector.note_operational_error(AgentError {
                            kind: AgentErrorKind::Unknown,
                            provider_code: Some("input_delivery_unconfirmed".to_string()),
                            message: Some(
                                "The runtime could not safely recover pending input".to_string(),
                            ),
                        });
                        emit_state(
                            &signal_tx,
                            &agent_id,
                            execution_generation,
                            &state,
                            &mut last_emitted,
                            &mut session_tailer,
                            &status_tx,
                        )
                        .await;
                        update_status(&status_tx, &shell_veto, &last_emitted, &state, last_activity_wall);
                    }
                    let agent_state = status_tx.borrow().state.clone();
                    let _ = signal_tx.send(Signal::AgentInactivityObserved {
                        agent_id: agent_id.clone(),
                        execution_generation,
                        spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                        last_activity: last_activity_wall,
                        agent_state,
                    }).await;
                    heartbeat_pending = true;
                }
                // Nudge the agent to stop background tasks if it has been stuck
                // (background tasks running + no PTY output) for
                // `background_nudge_quiet` and the episode backoff admits it.
                // Background work is the footer or a live shell the
                // process-tree veto is holding `Idle` back for. While an
                // episode is open, the same probe also runs on its own
                // throttle so the backoff resets once no shell is alive.
                {
                    let now = Instant::now();
                    let mut probe = false;
                    if mcp_open && !composer_write_blocked(&delivery_queue) && background_jobs.is_empty()
                        && nudge_backoff.due(now, &stall_policy)
                        && last_activity.elapsed() >= stall_policy.background_nudge_quiet
                    {
                        let screen = detector.screen_contents();
                        let admitted = background_nudge_admitted(
                            adapter.screen_parser().detect_background_tasks(&screen),
                            shell_veto.withholds_idle(),
                            quota_parked(&last_emitted, &pending_dialog_error),
                        );
                        nudge_decision = Some(admitted);
                        probe = admitted;
                    }
                    if !probe && background_jobs.is_empty() && nudge_backoff.in_episode()
                        && last_nudge_probe.is_none_or(|at| now.duration_since(at) >= BACKGROUND_SHELL_PROBE_INTERVAL)
                    {
                        probe = true;
                    }
                    if probe {
                        last_nudge_probe = Some(now);
                        let marker = background_shell_marker;
                        let probe_agent = agent_id.0.clone();
                        background_jobs.spawn(async move {
                            crate::timing::with_overrun_diagnostic(
                                "supervisor shell probe", &probe_agent, SHELL_PROBE_OVERRUN,
                                crate::blocking::run_short_blocking(move || {
                                marker.map(|needle| children_with_cmdline(pid, needle)).unwrap_or_default()
                            })).await
                            .unwrap_or_default()
                        });
                    }
                }
                if !observers.is_empty() {
                    let observation = SupervisorObservation {
                        screen: detector.screen_contents(),
                        detector_idle: matches!(detector.state(), AgentState::Idle),
                        mcp_evidence,
                        mcp_deadline,
                        shell_withholds_idle: shell_veto.withholds_idle(),
                        idle_decision_due,
                        backstop_window_elapsed,
                        nudge_decision,
                        recovery: recovery_observation.clone(),
                    };
                    signal_tx.barrier().await;
                    for reply in observers.drain(..) { let _ = reply.send(observation.clone()); }
                }
            }
            result = background_jobs.join_next(), if !background_jobs.is_empty() => {
                if let Some(Ok(shells)) = result {
                    let now = Instant::now();
                    let footer = adapter.screen_parser().detect_background_tasks(&detector.screen_contents());
                    // No marked shell and no footer: the episode is over.
                    if shells.is_empty() && !footer {
                        nudge_backoff.reset();
                    }
                    if mcp_open && !composer_write_blocked(&delivery_queue) && nudge_backoff.due(now, &stall_policy)
                        && last_activity.elapsed() >= stall_policy.background_nudge_quiet
                        && background_nudge_admitted(
                            footer,
                            shell_veto.withholds_idle(),
                            quota_parked(&last_emitted, &pending_dialog_error),
                        )
                    {
                            tracing::info!(
                                agent = %agent_id,
                                shell_count = shells.len(),
                                nudges_in_episode = nudge_backoff.sent + 1,
                                "sending background tasks nudge"
                            );
                            let nudge = background_tasks_nudge(&shells);
                            let msg = nudge.as_str();
                            let deferred = adapter.needs_deferred_enter(msg);
                            let line = adapter.format_input(msg);
                            if session.write_all(line.as_bytes()).await.is_ok() {
                                // Runtime-originated nudge — untagged. Note
                                // this can pop against an EMPTY queue (the
                                // detector still reads Working — the
                                // background-marker veto — even though the
                                // JSONL turn already ended); that's the
                                // expected, harmless empty-queue Start case.
                                push_delivery_entry(&status_tx, &mut delivery_queue, None, msg);
                                if deferred {
                                    tokio::time::sleep(Duration::from_millis(200)).await;
                                    let _ = session.write_all(b"\r").await;
                                }
                                detector.note_input_sent();
                                last_activity = Instant::now();
                                last_activity_wall = SystemTime::now();
                                nudge_backoff.record_sent(now);
                                // Confirmation check: poll until the input field is empty
                                // (enter consumed) or the 5 s budget elapses.
                                if adapter.needs_enter_confirmation() {
                                    confirm_enter_submitted(
                                        &mut session,
                                        &mut detector,
                                        &mut last_emitted,
                                        &signal_tx,
                                        &agent_id,
                                    execution_generation,
                                        &mut output_rx,
                                        &mut session_tailer,
                                    &status_tx,
                                    resume_warming,
                                    )
                                    .await;
                                }
                            }
                    }
                }
            }
            _ = repo_fetch_tick.tick(), if repo_fetch_hint_eligible => {
                if let (Some(execution_generation), Some(spawn_incarnation_id)) = (execution_generation, spawn_incarnation_id) {
                    let _ = signal_tx.send(Signal::RepoFetchDue {
                        agent_id: agent_id.clone(), execution_generation, spawn_incarnation_id,
                    }).await;
                }
            }
            _ = git_tick.tick(), if (git_mon.is_some() || playwright_cache_dir.is_some()) && git_jobs.is_empty() => {
                let mon = git_mon.take();
                observing_commits = mon.is_some();
                let worktree = worktree_path.clone().filter(|_| git_backed);
                let branch = worktree_name.clone();
                let base = parent_branch_name.clone();
                let cache = playwright_cache_dir.clone();
                let executor = git_execution.executor.clone();
                for waiter in &flush_pending {
                    waiter.observation_started();
                }
                flush_inflight.append(&mut flush_pending);
                git_job_started = Instant::now();
                let observation_agent = agent_id.0.clone();
                git_jobs.spawn(async move {
                    crate::timing::with_overrun_diagnostic(
                        "supervisor git observation", &observation_agent, MONITOR_OBSERVATION_OVERRUN,
                        executor.run_timed(move || observe_git(mon, worktree, branch, base, cache)),
                    ).await
                }.instrument(tracing::Span::current()));
            }
            request = next_repository_flush(&mut flush_rx) => {
                match request {
                    None => flush_rx = None,
                    // Nothing to observe at all: no monitor and no playwright
                    // cache, so the tick arm never runs. `git_mon` is `None`
                    // while a job holds it, hence the `git_jobs` check.
                    Some(reply) if git_jobs.is_empty() && git_mon.is_none() && playwright_cache_dir.is_none() => {
                        answer_repository_flush(&signal_tx, vec![reply]);
                    }
                    Some(reply) => {
                        flush_pending.push(reply);
                        if git_jobs.is_empty() {
                            git_tick.reset_immediately();
                        }
                    }
                }
            }
            result = git_jobs.join_next(), if !git_jobs.is_empty() => {
                for waiter in &flush_inflight {
                    waiter.observation_finished();
                }
                let mut commit_poll_failed = false;
                if let Some(Ok(Ok((observation, timing)))) = result {
                    commit_poll_failed = observation.commit_poll_failed;
                    warn_if_observation_slow(
                        &agent_id,
                        git_job_started.elapsed(),
                        &observation.phases,
                        &timing,
                        flush_inflight.len(),
                    );
                    git_mon = observation.monitor;
                    let spawn_incarnation_id = crate::engine::signal_identity(&status_tx).0;
                    for (sha, branch, message, changed_files, patch_id) in observation.commits {
                        let _ = signal_tx.send(Signal::CommitDetected {
                            agent_id: agent_id.clone(), execution_generation, spawn_incarnation_id,
                            observed_at: SystemTime::now(), sha, branch, message, changed_files,
                            patch_id,
                        }).await;
                    }
                    if let Some(dirty) = observation.dirty {
                        let hash = dirty.fingerprint();
                        if hash != prev_diff_hash {
                            prev_diff_hash = hash;
                            let _ = signal_tx.send(Signal::WorktreeChanged {
                                agent_id: agent_id.clone(), execution_generation, spawn_incarnation_id,
                                observed_at: SystemTime::now(), dirty: dirty.dirty(),
                                changed_files: dirty.changed_files, summary_only: dirty.summary_only,
                                assigned_branch: dirty.assigned_branch,
                                assigned_branch_head: dirty.assigned_branch_head,
                            }).await;
                        }
                    }
                    if let (Some(counts), Some(branch), Some(base)) = (
                        observation.branch_status, worktree_name.as_ref(), parent_branch_name.as_ref()
                    ) {
                        if branch_status_last != Some(counts) {
                            branch_status_last = Some(counts);
                            let _ = signal_tx.send(Signal::BranchStatus {
                                agent_id: agent_id.clone(), execution_generation, spawn_incarnation_id,
                                branch: branch.clone(), base_branch: base.clone(), ahead: counts.0, behind: counts.1,
                            }).await;
                        }
                    }
                    if let Some(sessions) = observation.playwright_sessions {
                        if sessions != prev_playwright_sessions {
                            prev_playwright_sessions = sessions.clone();
                            let _ = signal_tx.send(Signal::PlaywrightSessionsChanged {
                                agent_id: agent_id.clone(), execution_generation, spawn_incarnation_id, sessions,
                            }).await;
                        }
                    }
                } else if observing_commits {
                    signal_tx.report_operation_failure_detached(
                        RuntimeOperation::CommitMonitor, monitor_scope.clone(),
                        RuntimeFailureCause::Unknown, "worktree observation worker failed; commit monitoring stopped",
                    );
                } else {
                    tracing::warn!("git observation job failed");
                }
                // Every signal this observation produced is queued on
                // `signal_tx` above, so the barrier lands after all of them.
                // A failed commit poll reported nothing and keeps its cursor:
                // its waiters ride the next regular tick, whose poll retries
                // the range, rather than confirming a commit not yet sent.
                let requeued = if commit_poll_failed {
                    let requeued = flush_inflight.len();
                    flush_pending.append(&mut flush_inflight);
                    requeued
                } else {
                    answer_repository_flush(&signal_tx, std::mem::take(&mut flush_inflight));
                    0
                };
                if git_mon.is_none() && playwright_cache_dir.is_none() {
                    // A failed job loses the monitor, so no tick will run again.
                    answer_repository_flush(&signal_tx, std::mem::take(&mut flush_pending));
                } else if flush_pending.len() > requeued {
                    git_tick.reset_immediately();
                }
            }
            exit = session.child.wait() => {
                // Do NOT collapse this to `.ok().and_then(|s| s.code())`. That discards the
                // signal (the only evidence for a killed agent, which has no exit code) AND
                // swallows a failed wait() — the one case with no information at all, and one
                // that a runtime-wide fork/thread exhaustion can itself cause.
                match exit {
                    Ok(status) => {
                        let (code, sig) = exit_code_and_signal(&status);
                        tracing::info!(
                            agent = %agent_id, exit_code = ?code, exit_signal = ?sig,
                            "agent process exited"
                        );
                        exit_code = code;
                        exit_signal = sig;
                    }
                    Err(e) => {
                        tracing::warn!(
                            agent = %agent_id, error = %e,
                            "wait() on the agent process failed — exit code and signal are both unavailable"
                        );
                    }
                }
                break;
            }
        }
    }

    drop(resource_refresh_stop);
    // Terminal subagent finalization. The screen-transition finalize defers
    // subagents whose last seen turn is still `tool_use` (their `end_turn` turn
    // is racing the JSONL flush). At true shutdown that race is over: any
    // lingering subagent will never receive a further turn, so finalize it now
    // with whatever text exists rather than dropping the run and its token
    // accounting. Emits any pending `SubagentRun` plus the folded cumulative
    // usage via a final flush.
    if let Some(worker) = session_worker(&mut session_tailer) {
        worker.finish().await;
    }
    if let Some(ref mut tailer) = session_tailer {
        let finalized = if tailer.worker().is_some() {
            Vec::new()
        } else {
            tailer.force_finalize_subagents(true)
        };
        for entry in finalized {
            if let crate::adapter::TailerEntry::SubagentRun {
                subagent_id,
                agent_type,
                description,
                prompt,
                response,
                token_usage,
            } = entry
            {
                let _ = signal_tx
                    .send(Signal::SubagentMessage {
                        agent_id: agent_id.clone(),
                        execution_generation,
                        spawn_incarnation_id: crate::engine::signal_identity(&status_tx).0,
                        turn_epoch: Some(crate::engine::signal_identity(&status_tx).1),
                        subagent_id,
                        agent_type,
                        description,
                        usage: None,
                        prompt,
                        response,
                        token_usage: Some(token_usage),
                    })
                    .await;
            }
        }
    }
    drain_and_emit(
        &mut detector,
        &mut session_tailer,
        &signal_tx,
        &agent_id,
        execution_generation,
        &status_tx,
        false,
        false,
        &mut last_emitted,
        &mut delivery_queue,
        &mut turn_epochs,
        &mut turn_state_forced,
        // Nothing pending survives the loop: `Stop` clears it, and a process
        // that died on its own has an `AgentExited` to explain itself with.
        &mut None,
        &mut claude_replay,
    )
    .await;

    // Always emit AgentExited after the loop, regardless of how it ended
    // (stop command, PTY closed, or child exit).
    //
    // Reap the child if the loop ended without a status of its own: the Stop path (which
    // `start_kill()`s and breaks without reaping) and the PTY-EOF path. Guarding on BOTH
    // fields keeps this honest — guarding on `exit_code` alone would let a signal death fall
    // in here after `wait()` already succeeded, where correctness would rest on tokio caching
    // the reaped status in `FusedChild::Done`, a library invariant nothing here states.
    //
    // This AWAITS rather than `try_wait()`s, and that is load-bearing. Killing the agent makes
    // the PTY read return EOF and `child.wait()` become ready at very nearly the same moment;
    // when `select!` picks the EOF branch, the child may not be a zombie yet at the instant we
    // look, so `try_wait()` returns `Ok(None)` and the signal is lost — reproduced as a ~5%
    // flake in tests/mock_signal_exit.rs, i.e. exactly the blank `signal: None` this change
    // exists to eliminate, just intermittently. The wait is bounded because "no diagnosis" is
    // still better than a supervisor task that never finishes; in practice it returns at once,
    // since every path that gets here has already SIGKILLed the child or watched it die.
    if exit_code.is_none() && exit_signal.is_none() {
        const REAP_GRACE: Duration = Duration::from_secs(2);
        match tokio::time::timeout(REAP_GRACE, session.child.wait()).await {
            Ok(Ok(status)) => {
                let (code, sig) = exit_code_and_signal(&status);
                exit_code = code;
                exit_signal = sig;
            }
            Ok(Err(e)) => {
                tracing::warn!(agent = %agent_id, error = %e, "final wait() on the agent process failed");
            }
            Err(_) => {
                tracing::warn!(
                    agent = %agent_id, grace_secs = REAP_GRACE.as_secs(),
                    "agent process did not reap in time — exiting with no code or signal"
                );
            }
        }
    }
    let exit_reason = if mcp_failed {
        ExitReason::Error
    } else if stop_received {
        ExitReason::Stopped
    } else if exit_code == Some(0) {
        ExitReason::Clean
    } else {
        ExitReason::Error
    };
    // Reap the agent's entire process tree. Killing the agent CLI alone leaves
    // any background process it spawned (dev servers, `cargo test`, watchers)
    // orphaned and leaking, because they share the agent's process group but
    // never received a group-level signal. SIGKILL the whole group plus every
    // descendant snapshotted before teardown (which also covers setsid escapees
    // that left the group). The group kill is only issued when the agent is
    // genuinely its own group leader (`pgid == pid`, guaranteed by the PTY's
    // setsid) so `kill(-pgid)` can never target the runtime's own group; the
    // per-pid descendant kills reap everything regardless.
    if pid != 0 {
        let group = if pgid == pid { pgid } else { 0 };
        crate::engine::process_tree::kill_agent_process_tree(group, &escapee_pids);
    }
    snapshot_runtime
        .capture_final_snapshot(
            &agent_id.0,
            execution_generation,
            crate::engine::signal_identity(&status_tx).0,
            worktree_path.as_deref(),
        )
        .await;
    // Tear down the MCP proxy and reclaim docker resources for this agent
    // before emitting AgentExited. This is the authoritative teardown path for
    // agents that exit normally (process exit or Stop command). Cancelled/failed
    // spawns and StopAgent have their own teardown paths in the engine.
    proxy_claim.shutdown().await;
    let _prune = docker_claim.shutdown_and_reap().await;
    // A stopped agent now also carries its signal (usually SIGKILL, from `start_kill()`), which
    // is harmless extra detail: `stop_received` is checked first above, so the reason stays
    // `Stopped`, and both consumers short-circuit on any reason that isn't `error` — the
    // coordinator notification returns early, and the transcript renders nothing at all.
    let _ = signal_tx
        .send(Signal::AgentExited {
            agent_id,
            execution_generation,
            spawn_incarnation_id,
            exit_code,
            signal: exit_signal,
            exit_reason,
        })
        .await;
    }).await;
}

/// Count commits unique to HEAD (ahead) and to the base (behind) in one walk.
///
/// Returns `None` when the command fails (e.g. the range contains an
/// unresolved ref such as `origin/<branch>` before the first fetch, or the
/// repo has no commits yet). Callers skip the `BranchStatus` emit for that
/// tick, preserving the previous value until the ref becomes resolvable.
fn git_divergence(worktree: &std::path::Path, base: &str) -> Option<(u32, u32)> {
    let out = crate::sandbox::git_worktree_command(worktree)
        .arg("-C")
        .arg(worktree)
        .args([
            "rev-list",
            "--left-right",
            "--count",
            &format!("HEAD...{base}"),
        ])
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let (ahead, behind) = std::str::from_utf8(&out.stdout)
        .ok()?
        .trim()
        .split_once('\t')?;
    Some((ahead.parse().ok()?, behind.parse().ok()?))
}

fn repo_fetch_hint_interval() -> tokio::time::Interval {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    tick
}

#[cfg(test)]
mod tests {
    fn recovering_queue(now: Instant) -> VecDeque<DeliveryEntry> {
        let mut queue = VecDeque::new();
        push_unconfirmed_delivery(
            &mut queue,
            &AwaitingComposerInput {
                text: "x".repeat(1769),
                triggering_event_id: Some("event".into()),
                delivery_attempt_id: Some("attempt".into()),
                replay: false,
            },
        );
        if let DeliveryPhase::WrittenUnconfirmed { recovery, .. } = &mut queue[0].phase {
            *recovery = super::DeliveryRecovery::new(now);
        }
        queue
    }

    #[test]
    fn delivery_recovery_late_paint_has_a_write_anchored_deadline() {
        use super::{advance_delivery_recovery as advance, RecoveryAction::*};
        let now = Instant::now();
        let mut q = recovering_queue(now);
        for seconds in [0, 6, 12, 29] {
            assert_eq!(
                advance(
                    &mut q[0],
                    &ComposerState::Empty,
                    now + Duration::from_secs(seconds),
                    true
                ),
                Observe
            );
        }
        assert_eq!(
            advance(
                &mut q[0],
                &ComposerState::Absent,
                now + Duration::from_secs(30),
                true
            ),
            Expire
        );
        let owned = ComposerState::Text("[Pasted text #1]".into(), ComposerGeometry::unmeasured());
        assert_eq!(
            advance(&mut q[0], &owned, now + Duration::from_secs(31), true),
            Observe
        );
        assert_eq!(
            advance(
                &mut q[0],
                &ComposerState::Empty,
                now + Duration::from_secs(32),
                true
            ),
            Observe
        );
        assert!(
            super::composer_write_blocked(&q),
            "expiry must not admit competing writers"
        );
        assert!(!super::delivery_recovery_active(
            &q,
            now + Duration::from_secs(30)
        ));
    }

    #[test]
    fn delivery_recovery_rechecks_ownership_and_bounds_enter_retries() {
        use super::{advance_delivery_recovery as advance, RecoveryAction::*};
        let now = Instant::now();
        let mut q = recovering_queue(now);
        let owned = ComposerState::Text("[Pasted text #1]".into(), ComposerGeometry::unmeasured());
        let late = now + Duration::from_secs(12);
        assert_eq!(advance(&mut q[0], &owned, late, true), Enter);
        assert_eq!(
            advance(&mut q[0], &owned, late + Duration::from_millis(100), true),
            Observe
        );
        assert_eq!(
            advance(&mut q[0], &owned, late + Duration::from_millis(200), true),
            Enter
        );
        let foreign = ComposerState::Text("manual draft".into(), ComposerGeometry::unmeasured());
        assert_eq!(
            advance(&mut q[0], &foreign, late + Duration::from_secs(1), true),
            Observe
        );
        assert_eq!(
            advance(&mut q[0], &owned, late + Duration::from_secs(5), true),
            Observe
        );
        // A failed PTY write grants no screen confirmation evidence.
        assert_eq!(
            advance(
                &mut q[0],
                &ComposerState::Empty,
                late + Duration::from_secs(6),
                true
            ),
            Observe
        );
        if let DeliveryPhase::WrittenUnconfirmed { recovery, .. } = &mut q[0].phase {
            recovery.enter_sent = true;
        }
        assert_eq!(
            advance(
                &mut q[0],
                &ComposerState::Empty,
                late + Duration::from_secs(6),
                true
            ),
            Confirm
        );
        mark_unconfirmed_human_touched(&mut q);
        assert_eq!(
            advance(
                &mut q[0],
                &ComposerState::Empty,
                late + Duration::from_secs(6),
                true
            ),
            Observe
        );
        assert_eq!(
            advance(&mut q[0], &owned, late + Duration::from_secs(6), true),
            Observe
        );
        assert!(super::composer_write_blocked(&q));
    }

    #[test]
    fn delivery_recovery_does_not_gain_clipped_ownership_by_waiting_out_typing() {
        let now = Instant::now();
        let mut q = recovering_queue(now);
        q[0].text =
            "preamble outside the viewport followed by a long visible tail of delivery text".into();
        if let DeliveryPhase::WrittenUnconfirmed { recovery, .. } = &mut q[0].phase {
            recovery.terminal_settled_at_write = false;
        }
        let clipped = ComposerState::Text(
            "followed by a long visible tail of delivery text".into(),
            ComposerGeometry::unmeasured(),
        );
        assert_eq!(
            super::advance_delivery_recovery(
                &mut q[0],
                &clipped,
                now + Duration::from_secs(12),
                true
            ),
            super::RecoveryAction::Observe
        );
    }

    #[test]
    fn delivery_recovery_uncertain_turns_need_matching_full_prompt_evidence() {
        let now = Instant::now();
        let mut q = recovering_queue(now);
        let text = q[0].text.clone();
        for revoked in [false, true] {
            if revoked {
                mark_unconfirmed_human_touched(&mut q);
            }
            assert_eq!(super::claim_position(&q, None), None);
            assert_eq!(super::claim_position(&q, Some("human replacement")), None);
            assert_eq!(super::claim_position(&q, Some("[Pasted text #1]")), None);
            assert_eq!(super::claim_position(&q, Some(&text)), Some(0));
        }
        super::advance_delivery_recovery(
            &mut q[0],
            &ComposerState::Empty,
            now + Duration::from_secs(30),
            true,
        );
        assert_eq!(super::claim_position(&q, None), None);
        assert_eq!(super::claim_position(&q, Some("unrelated")), None);
        assert_eq!(super::claim_position(&q, Some(&text)), Some(0));
        q[0].phase = DeliveryPhase::SubmittedAwaitingTurn;
        assert!(!super::composer_write_blocked(&q));
        assert_eq!(super::claim_position(&q, None), Some(0));
        assert_eq!(super::claim_position(&q, Some("unrelated")), None);
    }

    #[tokio::test(start_paused = true)]
    async fn repo_fetch_hint_cadence_is_sixty_seconds_and_skips_missed_ticks() {
        use futures_util::FutureExt;
        let mut tick = super::repo_fetch_hint_interval();
        tick.tick().await;
        tokio::time::advance(std::time::Duration::from_secs(59)).await;
        assert!(tick.tick().now_or_never().is_none());
        tokio::time::advance(std::time::Duration::from_secs(1)).await;
        assert!(tick.tick().now_or_never().is_some());
        tokio::time::advance(std::time::Duration::from_secs(180)).await;
        assert!(tick.tick().now_or_never().is_some());
        assert!(tick.tick().now_or_never().is_none());
    }
    use super::{
        composer_represents_delivery, describe_startup_stall, describe_turn_stall,
        feedback_option_is_offered, is_input_all_char, is_parent_turn_activity,
        is_whole_paste_placeholder, leak_watch_char, mark_unconfirmed_human_touched,
        normalize_delivery_text, push_unconfirmed_delivery, recovery_may_submit,
        should_answer_runtime_dialog, should_answer_startup_dialog, should_emit_debounced_idle,
        should_emit_feedback, should_force_idle_backstop, should_report_startup_stall,
        should_report_turn_stall, terminal_settled, validate_interrupt, AwaitingComposerInput,
        InterruptResult, StallPolicy, StartupDialogAttempt, TurnEpochState,
        MAX_STARTUP_DIALOG_ATTEMPTS, RAW_INPUT_SETTLE, STARTUP_DIALOG_RETRY_INTERVAL,
    };
    use crate::adapter::{
        Adapter, ClaudeAdapter, ComposerGeometry, ComposerState, DialogHandler, MockAdapter,
    };
    use crate::detector::StateDetector;
    use crate::engine::messages::NATIVE_WAIT_CORRECTION;
    use crate::types::{
        AgentId, AgentRecord, AgentState, FeedbackOption, FeedbackRequest, WorkingActivity,
    };

    mod background_shell_veto {
        use super::super::{
            background_nudge_admitted, idle_emission_allowed, BackgroundNudgeBackoff,
            BackgroundShellVeto, StallPolicy, BACKGROUND_SHELL_PROBE_INTERVAL,
        };
        use crate::types::AgentState;
        use std::time::{Duration, Instant};

        #[test]
        fn no_marker_never_probes_or_withholds() {
            let mut veto = BackgroundShellVeto::new(None, 42);
            let now = Instant::now();
            assert!(!veto.probe_due(now));
            veto.record(now, true);
            assert!(!veto.withholds_idle());
            assert_eq!(veto.published(&AgentState::Idle), AgentState::Idle);
        }

        #[test]
        fn live_shell_maps_idle_to_working_until_it_exits() {
            let mut veto = BackgroundShellVeto::new(Some("marker"), 42);
            let t0 = Instant::now();
            assert!(veto.probe_due(t0));
            veto.record(t0, true);
            assert!(veto.withholds_idle());
            assert_eq!(veto.published(&AgentState::Idle), AgentState::Working(None));
            assert_eq!(veto.published(&AgentState::Starting), AgentState::Starting);
            assert!(veto.take_log_slot());
            assert!(!veto.take_log_slot(), "one log line per withheld interval");

            assert!(!veto.probe_due(t0 + Duration::from_millis(500)));
            let t1 = t0 + BACKGROUND_SHELL_PROBE_INTERVAL;
            assert!(veto.probe_due(t1), "cached reading expires");
            veto.record(t1, false);
            assert!(!veto.withholds_idle());
            assert_eq!(veto.published(&AgentState::Idle), AgentState::Idle);
            assert!(veto.take_log_slot(), "a new interval logs again");
        }

        #[test]
        fn live_shell_withholds_debounced_and_forced_idle() {
            assert!(idle_emission_allowed(true, false, false));
            assert!(idle_emission_allowed(false, true, false));
            assert!(!idle_emission_allowed(true, false, true));
            assert!(
                !idle_emission_allowed(false, true, true),
                "the backstop must not force Idle past a live shell"
            );
            assert!(!idle_emission_allowed(false, false, false));
        }

        #[test]
        fn nudge_admitted_by_footer_or_live_shell() {
            assert!(background_nudge_admitted(true, false, false));
            assert!(background_nudge_admitted(false, true, false));
            assert!(background_nudge_admitted(true, true, false));
            assert!(!background_nudge_admitted(false, false, false));
            // A quota-parked agent is never nudged: the nudge's turn re-hits
            // the cap.
            assert!(!background_nudge_admitted(true, true, true));
            assert!(!background_nudge_admitted(true, false, true));
            assert!(!background_nudge_admitted(false, true, true));
        }

        #[test]
        fn nudge_backoff_spaces_nudges_five_ten_fifteen() {
            let policy = StallPolicy::default();
            let start = Instant::now();
            let at = |secs: u64| start + Duration::from_secs(secs);
            let mut backoff = BackgroundNudgeBackoff::default();
            assert!(
                backoff.due(start, &policy),
                "the first nudge waits only for quiet"
            );
            assert!(!backoff.in_episode());

            backoff.record_sent(start);
            assert!(backoff.in_episode());
            assert!(!backoff.due(at(599), &policy));
            assert!(
                backoff.due(at(600), &policy),
                "second nudge 10 min after the first"
            );

            backoff.record_sent(at(600));
            assert!(!backoff.due(at(600 + 899), &policy));
            assert!(
                backoff.due(at(600 + 900), &policy),
                "third nudge 15 min later"
            );

            backoff.record_sent(at(1500));
            assert!(!backoff.due(at(1500 + 899), &policy));
            assert!(backoff.due(at(1500 + 900), &policy), "then every 15 min");

            backoff.reset();
            assert!(!backoff.in_episode());
            assert!(
                backoff.due(at(1501), &policy),
                "a new episode starts with the quiet-only first nudge"
            );
        }

        #[test]
        fn reset_forces_a_fresh_probe() {
            let mut veto = BackgroundShellVeto::new(Some("marker"), 42);
            let t0 = Instant::now();
            veto.record(t0, true);
            veto.reset();
            assert!(!veto.withholds_idle());
            assert!(veto.probe_due(t0));
        }
    }
    use std::time::{Duration, Instant, SystemTime};

    #[test]
    fn turn_observation_gap_with_buffered_output_requires_a_new_quiet_window() {
        let start = Instant::now();
        let policy = StallPolicy {
            turn_quiet: Duration::from_secs(2),
            ..StallPolicy::default()
        };
        let mut observation = super::TurnStallObservation::new(start);
        let state = AgentState::Working(Some(WorkingActivity::ToolCall("Bash".into())));
        let (output, mut buffered) = tokio::sync::mpsc::unbounded_channel();
        output.send(b"active turn repaint".to_vec()).unwrap();
        let resumed = start + policy.turn_quiet + Duration::from_secs(5);
        assert!(observation.checkpoint(resumed));
        let mut last_activity = start;
        assert!(!should_report_turn_stall(
            true,
            None,
            &state,
            last_activity,
            observation.quiet_for(resumed, last_activity),
            &policy
        ));
        assert_eq!(buffered.try_recv().unwrap(), b"active turn repaint");
        last_activity = resumed;
        // Progress at the normal tick cadence proves the next quiet window is observed.
        for tick in 1..10 {
            let now = resumed + super::SUPERVISOR_TICK_PERIOD * tick;
            assert!(!observation.checkpoint(now));
            assert!(!should_report_turn_stall(
                true,
                None,
                &state,
                last_activity,
                observation.quiet_for(now, last_activity),
                &policy
            ));
        }
        let quiet = resumed + policy.turn_quiet;
        assert!(!observation.checkpoint(quiet));
        assert!(should_report_turn_stall(
            true,
            None,
            &state,
            last_activity,
            observation.quiet_for(quiet, last_activity),
            &policy
        ));
        assert!(!should_report_turn_stall(
            true,
            Some(quiet),
            &state,
            last_activity,
            observation.quiet_for(quiet, last_activity),
            &policy
        ));
        // A long operation within the timer arm also invalidates its sampled silence.
        let delayed_check = quiet + policy.turn_quiet + Duration::from_secs(1);
        assert!(observation.checkpoint(delayed_check));
        assert_eq!(
            observation.quiet_for(delayed_check, last_activity),
            Duration::ZERO
        );
    }

    #[tokio::test]
    async fn gated_terminal_poll_defers_stall_then_emits_idle() {
        use crate::adapter::tailer_worker::AsyncSessionTailer;
        use crate::blocking::{BlockingExecutor, DelayGate};
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
        )
        .unwrap();
        let mut log = crate::adapter::claude_jsonl::ClaudeJsonlTailer::from_test_file(path.clone());
        log.flush();
        assert!(log.turn_in_progress());
        use std::io::Write;
        writeln!(
            std::fs::OpenOptions::new().append(true).open(path).unwrap(),
            "{{\"type\":\"system\",\"subtype\":\"turn_duration\",\"durationMs\":1}}"
        )
        .unwrap();
        let gate = Arc::new(DelayGate::default());
        let mut h = ToolActivityHarness::new(Vec::new());
        h.signal_tx = h.signal_tx.ordered_publisher();
        h.detector.on_bytes(b"ready> ");
        h.detector.note_delivery_confirmed(Instant::now());
        h.tailer = Some(Box::new(AsyncSessionTailer::with_executor(
            Box::new(log),
            BlockingExecutor::new(1).with_gate(gate.clone()),
        )));
        assert_eq!(super::definitive_tail_turn(&mut h.tailer), Some(true));
        let old = Instant::now() - StallPolicy::default().turn_quiet - Duration::from_secs(5);
        let mut observation = super::TurnStallObservation::new(old);
        let resumed = Instant::now();
        assert!(observation.checkpoint(resumed));
        super::session_worker(&mut h.tailer).unwrap().request_poll();
        assert_eq!(observation.quiet_for(resumed, old), Duration::ZERO);
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        assert!(matches!(h.detector.state(), AgentState::Working(_)));
        assert!(h.detector.screen_reads_idle());
        let policy = StallPolicy::default();
        let elapsed = policy.turn_quiet + Duration::from_secs(1);
        let last_activity = Instant::now() - elapsed;
        assert!(should_report_turn_stall(
            true,
            None,
            &h.detector.state(),
            last_activity,
            elapsed,
            &policy
        ));
        let defer_before = super::defer_turn_stall(
            h.detector.screen_reads_idle(),
            super::definitive_tail_turn(&mut h.tailer),
        );
        gate.release();
        assert!(defer_before, "outstanding terminal poll must defer stall");
        let worker = super::session_worker(&mut h.tailer).unwrap();
        let result = worker.worker.recv().await.unwrap();
        worker.accept(result);
        h.drain(false).await;
        assert_eq!(super::definitive_tail_turn(&mut h.tailer), Some(false));
        assert!(super::defer_turn_stall(
            h.detector.screen_reads_idle(),
            super::definitive_tail_turn(&mut h.tailer)
        ));
        h.detector.on_tick(Instant::now() + elapsed);
        assert!(should_emit_debounced_idle(
            true,
            matches!(h.detector.state(), AgentState::Idle) && h.detector.screen_reads_idle(),
            h.tailer.as_ref().unwrap().turn_in_progress()
        ));
        super::emit_state(
            &h.signal_tx,
            &AgentId::new("delivery-test"),
            None,
            &AgentState::Idle,
            &mut h.last_emitted,
            &mut h.tailer,
            &h.status_tx,
        )
        .await;
        loop {
            let signal = tokio::time::timeout(Duration::from_secs(2), h.signal_rx.recv())
                .await
                .unwrap()
                .unwrap();
            if let crate::types::Signal::AgentStateChanged { new_state, .. } = signal {
                assert!(
                    !matches!(new_state, AgentState::Errored(crate::types::AgentError { provider_code: Some(ref code), .. }) if code == "turn_stalled")
                );
                if matches!(new_state, AgentState::Idle) {
                    break;
                }
            }
        }
    }

    #[tokio::test]
    async fn idle_poll_reads_new_input_with_record_epoch_and_terminal_idle() {
        use crate::adapter::tailer_worker::AsyncSessionTailer;
        use crate::blocking::{BlockingExecutor, DelayGate};
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.jsonl");
        std::fs::write(&path, "").unwrap();
        let log = crate::adapter::claude_jsonl::ClaudeJsonlTailer::from_test_file(path.clone());
        let mut h = ToolActivityHarness::new(Vec::new());
        h.signal_tx = h.signal_tx.ordered_publisher();
        h.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(uuid::Uuid::new_v4()));
        let gate = Arc::new(DelayGate::default());
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(log),
            BlockingExecutor::new(1).with_gate(gate.clone()),
        );
        tailer.request_poll();
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        h.epochs.note_top_level_input(&h.status_tx);
        tailer.sync_identity(1, Some(1));
        std::fs::write(&path, concat!(
            "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
            "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"new reply\"}],\"stop_reason\":\"end_turn\",\"usage\":{\"input_tokens\":1,\"output_tokens\":1}}}\n",
            "{\"type\":\"system\",\"subtype\":\"turn_duration\",\"durationMs\":1}\n"
        )).unwrap();
        gate.release();
        let result = tailer.worker.recv().await.unwrap();
        tailer.accept(result);
        h.tailer = Some(Box::new(tailer));
        h.drain(false).await;
        assert_eq!(super::definitive_tail_turn(&mut h.tailer), Some(false));
        assert_eq!(
            h.status_tx.borrow().turn_epoch,
            None,
            "terminal evidence retires the turn"
        );
        let message = loop {
            let signal = tokio::time::timeout(Duration::from_secs(2), h.signal_rx.recv())
                .await
                .unwrap()
                .unwrap();
            if let crate::types::Signal::AgentMessage {
                text, turn_epoch, ..
            } = signal
            {
                assert_eq!(text, "new reply");
                break turn_epoch;
            }
        };
        assert_eq!(message, Some(1));
        h.detector.on_bytes(b"ready> ");
        h.detector.on_tick(Instant::now() + Duration::from_secs(5));
        assert!(should_emit_debounced_idle(
            true,
            matches!(h.detector.state(), AgentState::Idle) && h.detector.screen_reads_idle(),
            h.tailer.as_ref().unwrap().turn_in_progress()
        ));
        super::emit_state(
            &h.signal_tx,
            &AgentId::new("delivery-test"),
            None,
            &AgentState::Idle,
            &mut h.last_emitted,
            &mut h.tailer,
            &h.status_tx,
        )
        .await;
        loop {
            let signal = tokio::time::timeout(Duration::from_secs(2), h.signal_rx.recv())
                .await
                .unwrap()
                .unwrap();
            if let crate::types::Signal::AgentStateChanged {
                new_state: AgentState::Idle,
                ..
            } = signal
            {
                break;
            }
        }
    }

    #[tokio::test]
    async fn reset_fenced_read_applies_new_prompt_after_interrupt_boundary() {
        use crate::adapter::tailer_worker::AsyncSessionTailer;
        use crate::adapter::SessionTailer;
        use crate::blocking::{BlockingExecutor, DelayGate};
        use std::sync::Arc;
        for terminal_in_read in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("session.jsonl");
            std::fs::write(&path, "").unwrap();
            let log = crate::adapter::claude_jsonl::ClaudeJsonlTailer::from_test_file(path.clone());
            let mut h = ToolActivityHarness::new(Vec::new());
            h.epochs.note_top_level_input(&h.status_tx);
            let gate = Arc::new(DelayGate::default());
            let mut tailer = AsyncSessionTailer::with_executor(
                Box::new(log),
                BlockingExecutor::new(1).with_gate(gate.clone()),
            );
            tailer.sync_identity(1, Some(1));
            tailer.request_poll();
            while gate.entered() == 0 {
                tokio::task::yield_now().await;
            }
            h.epochs.finish(&h.status_tx);
            tailer.reset_turn_state();
            h.epochs.note_top_level_input(&h.status_tx);
            tailer.sync_identity(2, Some(2));
            let user = |text: &str| {
                serde_json::json!({"type":"user","message":{"role":"user","content":text}})
                    .to_string()
            };
            let assistant = |text: &str, stop: &str| {
                serde_json::json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":text}],"stop_reason":stop,"usage":{"input_tokens":1,"output_tokens":1}}}).to_string()
            };
            let lines = [
                user("old prompt"),
                assistant("old reply", "tool_use"),
                if terminal_in_read {
                    user("[Request interrupted by user]")
                } else {
                    serde_json::json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"old-tool","content":"[Request interrupted by user for tool use]"}]}}).to_string()
                },
                user("new prompt"),
                assistant(
                    "new reply",
                    if terminal_in_read {
                        "end_turn"
                    } else {
                        "tool_use"
                    },
                ),
            ];
            std::fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();
            gate.release();
            let result = tailer.worker.recv().await.unwrap();
            assert!(result.output.reset_boundary.is_some());
            tailer.accept(result);
            h.tailer = Some(Box::new(tailer));
            h.drain(false).await;
            assert_eq!(
                h.status_tx.borrow().turn_epoch,
                if terminal_in_read { None } else { Some(2) },
                "new Start/End must retain authority"
            );
            let worker = super::session_worker(&mut h.tailer).unwrap();
            let reset = worker.worker.recv().await.unwrap();
            assert!(reset.output.reset_preserved);
            worker.accept(reset);
            assert_eq!(worker.definitive_turn(), Some(!terminal_in_read));
            if !terminal_in_read {
                use std::io::Write;
                writeln!(
                    std::fs::OpenOptions::new()
                        .append(true)
                        .open(&path)
                        .unwrap(),
                    "{{\"type\":\"system\",\"subtype\":\"turn_duration\",\"durationMs\":1}}"
                )
                .unwrap();
                let _ = worker.flush();
                let result = worker.worker.recv().await.unwrap();
                worker.accept(result);
                h.drain(false).await;
            }
            assert_eq!(h.status_tx.borrow().turn_epoch, None);
            assert_eq!(super::definitive_tail_turn(&mut h.tailer), Some(false));
            let mut messages = Vec::new();
            while let Ok(signal) = h.signal_rx.try_recv() {
                if let crate::types::Signal::AgentMessage {
                    text, turn_epoch, ..
                } = signal
                {
                    messages.push((text, turn_epoch));
                }
            }
            assert_eq!(
                messages,
                vec![("old reply".into(), Some(1)), ("new reply".into(), Some(2))]
            );
        }
    }

    #[tokio::test]
    async fn gated_old_turn_keeps_message_epoch_and_new_interrupt_authority() {
        use crate::adapter::tailer_worker::AsyncSessionTailer;
        use crate::adapter::{SessionTailer, TailerEntry, TurnBoundary};
        use crate::blocking::{BlockingExecutor, DelayGate};
        use std::sync::Arc;
        let mut h = ToolActivityHarness::new(Vec::new());
        h.signal_tx = h.signal_tx.ordered_publisher();
        let incarnation = uuid::Uuid::new_v4();
        h.status_tx
            .send_modify(|record| record.spawn_incarnation_id = Some(incarnation));
        h.epochs.activate(&h.status_tx);
        let gate = Arc::new(DelayGate::default());
        let script = vec![
            TailerEntry::TurnBoundary(TurnBoundary::Start),
            TailerEntry::AgentMessage {
                text: "old reply".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::End),
        ];
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(StubTailer(script)),
            BlockingExecutor::new(1).with_gate(gate.clone()),
        );
        tailer.sync_identity(1, Some(1));
        tailer.request_poll();
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        // Successful conditional interrupt and the next top-level input.
        assert_eq!(
            validate_interrupt(&h.status_tx.borrow(), Some(incarnation), Some(1)),
            Ok(())
        );
        h.epochs.finish(&h.status_tx);
        tailer.reset_turn_state();
        h.epochs.note_top_level_input(&h.status_tx);
        let new_epoch = h.status_tx.borrow().turn_epoch.unwrap();
        tailer.sync_identity(new_epoch, Some(new_epoch));
        gate.release();
        let result = tailer.worker.recv().await.unwrap();
        tailer.accept(result);
        h.tailer = Some(Box::new(tailer));
        h.drain(false).await;
        assert_eq!(
            validate_interrupt(&h.status_tx.borrow(), Some(incarnation), Some(new_epoch)),
            Ok(()),
            "old Start/End retired the new turn"
        );
        loop {
            if let crate::types::Signal::AgentMessage {
                text, turn_epoch, ..
            } = tokio::time::timeout(Duration::from_secs(2), h.signal_rx.recv())
                .await
                .unwrap()
                .unwrap()
            {
                assert_eq!(text, "old reply");
                assert_eq!(turn_epoch, Some(1));
                break;
            }
        }
    }
    #[tokio::test]
    async fn fresh_worker_batch_preserves_queued_turn_epoch_rollover() {
        use crate::adapter::tailer_worker::AsyncSessionTailer;
        use crate::adapter::{TailerEntry, TurnBoundary};
        use crate::blocking::BlockingExecutor;
        let mut h = ToolActivityHarness::new(Vec::new());
        h.epochs.note_top_level_input(&h.status_tx);
        h.epochs.note_top_level_input(&h.status_tx);
        let script = vec![
            TailerEntry::TurnBoundary(TurnBoundary::Start),
            TailerEntry::AgentMessage {
                text: "first".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::End),
            TailerEntry::TurnBoundary(TurnBoundary::Start),
            TailerEntry::AgentMessage {
                text: "second".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::End),
        ];
        let mut tailer = AsyncSessionTailer::with_executor(
            Box::new(StubTailer(script)),
            BlockingExecutor::new(1),
        );
        tailer.sync_identity(1, Some(1));
        tailer.request_poll();
        let result = tailer.worker.recv().await.unwrap();
        tailer.accept(result);
        h.tailer = Some(Box::new(tailer));
        h.drain(false).await;
        let mut messages = Vec::new();
        while let Ok(signal) = h.signal_rx.try_recv() {
            if let crate::types::Signal::AgentMessage {
                text, turn_epoch, ..
            } = signal
            {
                messages.push((text, turn_epoch));
            }
        }
        assert_eq!(
            messages,
            vec![("first".into(), Some(1)), ("second".into(), Some(2))]
        );
    }
    #[test]
    fn pty_native_wait_path_uses_canonical_message() {
        assert_eq!(
            super::native_wait_correction_input(&MockAdapter),
            format!("{NATIVE_WAIT_CORRECTION}\n")
        );
    }

    /// A tailer that hands over a fixed script of entries once, so
    /// `drain_and_emit` can be driven without a real session file.
    struct StubTailer(Vec<crate::adapter::TailerEntry>);

    impl crate::adapter::SessionTailer for StubTailer {
        fn poll(&mut self) -> Vec<crate::adapter::TailerEntry> {
            std::mem::take(&mut self.0)
        }
        fn flush(&mut self) -> Vec<crate::adapter::TailerEntry> {
            std::mem::take(&mut self.0)
        }
    }

    fn api_error(kind: AgentErrorKind) -> AgentState {
        AgentState::Errored(AgentError {
            kind,
            provider_code: Some(crate::adapter::claude::CLAUDE_API_ERROR_CODE.to_string()),
            message: None,
        })
    }

    /// The connection-drop nudge follows what was PUBLISHED, so every drain
    /// that publishes through `emit_state` arms it the same way, and a
    /// transition held back (a replayed banner during resume warm-up) never
    /// reaches it.
    #[test]
    fn publication_arms_the_api_error_nudge_only_for_resumable_kinds() {
        let mut published = super::PublishedState::default();
        published.note_published(&api_error(AgentErrorKind::Unknown), 0);
        assert!(published.api_error_nudge);
        // Idle is where the nudge is consumed, so it keeps it armed.
        published.note_published(&AgentState::Idle, 0);
        assert!(published.api_error_nudge);

        published.note_published(&api_error(AgentErrorKind::AuthFailure), 0);
        assert!(
            !published.api_error_nudge,
            "a credential failure replaces the armed nudge"
        );

        for kind in [
            AgentErrorKind::ContextExhausted,
            AgentErrorKind::InsufficientCredits,
            AgentErrorKind::PolicyRefusal,
        ] {
            published.note_published(&api_error(kind.clone()), 0);
            assert!(!published.api_error_nudge, "{kind:?}");
        }
        for kind in [AgentErrorKind::Overloaded, AgentErrorKind::Network] {
            published.note_published(&api_error(kind.clone()), 0);
            assert!(published.api_error_nudge, "{kind:?}");
        }

        published.note_published(
            &AgentState::Errored(AgentError {
                kind: AgentErrorKind::Unknown,
                provider_code: Some("turn_stalled".into()),
                message: None,
            }),
            0,
        );
        assert!(
            !published.api_error_nudge,
            "another error replaces the dropped connection"
        );

        published.note_published(&api_error(AgentErrorKind::Unknown), 0);
        published.note_published(&AgentState::Working(None), 0);
        assert!(!published.api_error_nudge, "the harness resumed on its own");

        // A forced re-emission forgets the state, not the armed nudge.
        published.note_published(&api_error(AgentErrorKind::Unknown), 0);
        published.state = None;
        assert!(published.api_error_nudge);
    }

    fn quota_state(reset: i64, code: Option<&str>) -> AgentState {
        AgentState::Errored(AgentError {
            kind: AgentErrorKind::QuotaExceeded(Some(
                chrono::DateTime::from_timestamp(reset, 0).expect("valid timestamp"),
            )),
            provider_code: code.map(str::to_string),
            message: Some("You've hit your limit".into()),
        })
    }

    fn live_quota(reset: i64) -> AgentState {
        quota_state(reset, Some(crate::adapter::claude::CLAUDE_QUOTA_LIVE_CODE))
    }

    impl ToolActivityHarness {
        async fn emit(&mut self, state: &AgentState) {
            super::emit_state(
                &self.signal_tx,
                &AgentId::new("tool-activity-test"),
                None,
                state,
                &mut self.last_emitted,
                &mut self.tailer,
                &self.status_tx,
            )
            .await;
        }

        /// Release a held screen cap the way the tick does once its grace
        /// has run out.
        async fn expire_held_screen_quota(&mut self) {
            self.last_emitted
                .held_screen_quota
                .as_mut()
                .expect("a screen cap is held")
                .deadline = Instant::now();
            let state = self
                .last_emitted
                .take_expired_screen_quota(Instant::now())
                .expect("the grace has run out");
            super::publish_state(
                &self.signal_tx,
                &AgentId::new("tool-activity-test"),
                None,
                &state,
                &mut self.last_emitted,
                &mut self.tailer,
                &self.status_tx,
                None,
                false,
            )
            .await;
        }
    }

    fn replay_input(text: &str) -> super::ReplayInput {
        super::ReplayInput {
            text: text.into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            owns_turn: false,
        }
    }

    /// Owed: anything the supervisor will type as the next turn on its own.
    #[test]
    fn next_turn_owed_covers_waiting_due_and_interrupted_unanswered_input() {
        use std::collections::VecDeque;
        let empty = VecDeque::new();
        let mut replay = super::ClaudeReplay::default();
        assert!(!super::claude_next_turn_owed(&empty, &replay));

        let waiting = VecDeque::from([AwaitingComposerInput {
            text: "queued".into(),
            triggering_event_id: None,
            delivery_attempt_id: None,
            replay: false,
        }]);
        assert!(super::claude_next_turn_owed(&waiting, &replay));

        replay.unanswered.push(replay_input("absorbed"));
        assert!(
            !super::claude_next_turn_owed(&empty, &replay),
            "a turn that ends on its own runs what it took in"
        );
        replay.interrupted = true;
        assert!(super::claude_next_turn_owed(&empty, &replay));
        replay.make_due();
        assert!(super::claude_next_turn_owed(&empty, &replay));
        replay.due.clear();
        assert!(!super::claude_next_turn_owed(&empty, &replay));
    }

    #[test]
    fn snapshot_hides_idle_while_the_next_turn_is_owed_or_withheld() {
        let mut published = super::PublishedState::default();
        assert_eq!(published.snapshot_state(AgentState::Idle), AgentState::Idle);
        published.next_turn_owed = true;
        assert_eq!(
            published.snapshot_state(AgentState::Idle),
            AgentState::Working(None)
        );
        published.next_turn_owed = false;
        published.idle_withheld = true;
        assert_eq!(
            published.snapshot_state(AgentState::Idle),
            AgentState::Working(None)
        );
        let error = AgentState::Errored(AgentError::kind_only(AgentErrorKind::Network));
        assert_eq!(published.snapshot_state(error.clone()), error);
        published.note_published(&AgentState::Working(None), 0);
        assert!(!published.idle_withheld, "a publication supersedes it");
        assert_eq!(published.snapshot_state(AgentState::Idle), AgentState::Idle);
    }

    #[test]
    fn an_idle_sampled_before_the_turn_was_owed_is_rewritten() {
        let (status, _rx) = tokio::sync::watch::channel(crate::types::AgentRecord {
            id: crate::types::AgentId::new("owed-idle"),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "mock".into(),
            state: AgentState::Idle,
            pid: None,
            worktree_name: None,
            worktree_path: None,
            last_activity: std::time::SystemTime::now(),
        });
        let mut published = super::PublishedState::default();
        super::hide_owed_idle(&status, &published);
        assert_eq!(status.borrow().state, AgentState::Idle, "nothing is owed");
        published.next_turn_owed = true;
        super::hide_owed_idle(&status, &published);
        assert_eq!(status.borrow().state, AgentState::Working(None));
        status.send_modify(|record| record.state = AgentState::Starting);
        super::hide_owed_idle(&status, &published);
        assert_eq!(
            status.borrow().state,
            AgentState::Starting,
            "only Idle is rewritten"
        );
        published.next_turn_owed = false;
        published.idle_withheld = true;
        status.send_modify(|record| record.state = AgentState::Idle);
        super::hide_owed_idle(&status, &published);
        assert_eq!(status.borrow().state, AgentState::Working(None));
        assert!(
            !super::take_unstarted_hidden_idle(&status, &published),
            "a withheld Idle goes out through the debounce instead"
        );

        // Hidden, then the owed input leaves before any turn starts.
        published.idle_withheld = false;
        published.next_turn_owed = true;
        status.send_modify(|record| record.state = AgentState::Idle);
        super::hide_owed_idle(&status, &published);
        published.next_turn_owed = false;
        assert!(super::take_unstarted_hidden_idle(&status, &published));
        assert!(
            !super::take_unstarted_hidden_idle(&status, &published),
            "taken once"
        );

        // Hidden, then a turn started before the owed input left.
        published.next_turn_owed = true;
        status.send_modify(|record| record.state = AgentState::Idle);
        super::hide_owed_idle(&status, &published);
        status.send_modify(|record| record.last_turn_epoch += 1);
        published.next_turn_owed = false;
        assert!(!super::take_unstarted_hidden_idle(&status, &published));

        // A later status write supersedes the hidden Idle.
        published.next_turn_owed = true;
        status.send_modify(|record| record.state = AgentState::Idle);
        super::hide_owed_idle(&status, &published);
        super::publish_snapshot_state(&status, &published, AgentState::Starting);
        published.next_turn_owed = false;
        assert!(!super::take_unstarted_hidden_idle(&status, &published));
    }

    /// A turn that follows the previous one without an `Idle` between them
    /// still reaches the control plane: the same state under a new epoch is
    /// a new frame.
    #[tokio::test]
    async fn the_same_state_under_a_new_epoch_is_published_again() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.status_tx.send_modify(|record| {
            record.turn_epoch = Some(1);
            record.last_turn_epoch = 1;
        });
        h.emit(&AgentState::Working(None)).await;
        h.emit(&AgentState::Working(None)).await;
        assert_eq!(h.emitted_states(), vec![AgentState::Working(None)]);
        h.status_tx.send_modify(|record| {
            record.turn_epoch = Some(2);
            record.last_turn_epoch = 2;
        });
        h.emit(&AgentState::Working(None)).await;
        h.emit(&AgentState::Working(None)).await;
        assert_eq!(h.emitted_states(), vec![AgentState::Working(None)]);
    }

    /// The same cap seen again after an inferred `Idle` is still the parked
    /// cap; only a published `Working` ends the park.
    #[tokio::test]
    async fn one_quota_cap_is_reported_once_across_an_inferred_idle() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.emit(&live_quota(100)).await;
        h.emit(&AgentState::Idle).await;
        h.emit(&live_quota(100)).await;
        // The screen's weaker version of the same cap.
        h.emit(&quota_state(100, None)).await;
        assert_eq!(h.emitted_states(), vec![live_quota(100), AgentState::Idle]);
        assert!(h.last_emitted.quota_parked());

        h.emit(&AgentState::Working(None)).await;
        assert!(!h.last_emitted.quota_parked());
        h.emit(&live_quota(100)).await;
        assert_eq!(
            h.emitted_states(),
            vec![AgentState::Working(None), live_quota(100)],
            "a turn that reached the provider and hit the cap is a new report"
        );
    }

    /// Only new evidence of a parked cap goes out: a reset the park lacked,
    /// or a different reset.
    #[tokio::test]
    async fn a_parked_cap_reports_only_new_evidence() {
        let mut h = ToolActivityHarness::new(Vec::new());
        let modal = AgentState::Errored(AgentError {
            kind: AgentErrorKind::QuotaExceeded(None),
            provider_code: Some(crate::adapter::claude::CLAUDE_QUOTA_LIVE_CODE.into()),
            message: None,
        });
        h.emit(&modal).await;
        // The reset the modal could not give completes the parked cap.
        h.emit(&quota_state(100, None)).await;
        assert_eq!(h.emitted_states(), vec![modal, live_quota(100)]);
        // A different reset is a new cap, held for the session log like any
        // cap first read off the screen.
        h.emit(&quota_state(200, None)).await;
        assert!(h.emitted_states().is_empty());
        h.expire_held_screen_quota().await;
        assert_eq!(h.emitted_states(), vec![quota_state(200, None)]);
    }

    /// The screen shows a cap a moment before the session log reports it
    /// live; holding the screen's version makes the log's the one report.
    #[tokio::test]
    async fn the_session_log_replaces_a_held_screen_cap() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.emit(&quota_state(100, None)).await;
        assert!(
            h.emitted_states().is_empty(),
            "the screen's version is held"
        );
        assert!(h.last_emitted.quota_parked(), "a held cap blocks the nudge");
        h.emit(&live_quota(100)).await;
        assert_eq!(h.emitted_states(), vec![live_quota(100)]);
        assert!(h.last_emitted.held_screen_quota.is_none());
    }

    /// With no session-log report inside the grace, the screen's version is
    /// the report.
    #[tokio::test]
    async fn a_held_screen_cap_is_reported_once_its_grace_runs_out() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.emit(&quota_state(100, None)).await;
        h.emit(&quota_state(100, None)).await;
        h.expire_held_screen_quota().await;
        assert_eq!(h.emitted_states(), vec![quota_state(100, None)]);
        h.emit(&quota_state(100, None)).await;
        assert!(h.emitted_states().is_empty());
    }

    fn reset_less_live_quota() -> AgentState {
        AgentState::Errored(AgentError {
            kind: AgentErrorKind::QuotaExceeded(None),
            provider_code: Some(crate::adapter::claude::CLAUDE_QUOTA_LIVE_CODE.into()),
            message: Some("You've hit your limit".into()),
        })
    }

    /// A reset-less session-log report during the hold keeps the reset the
    /// screen showed: one report, carrying both.
    #[tokio::test]
    async fn a_reset_less_log_report_keeps_the_held_screen_reset() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.emit(&quota_state(100, None)).await;
        h.emit(&reset_less_live_quota()).await;
        assert_eq!(h.emitted_states(), vec![live_quota(100)]);
        assert!(h.last_emitted.held_screen_quota.is_none());
    }

    /// The session log confirms a screen-read cap after the hold ran out.
    /// Only the control plane knows whether it kept the screen's report, so
    /// the live code goes out and the control plane matches it to that cap.
    #[tokio::test]
    async fn a_late_log_confirmation_is_published() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.emit(&quota_state(100, None)).await;
        h.expire_held_screen_quota().await;
        h.emit(&live_quota(100)).await;
        h.emit(&live_quota(100)).await;
        assert_eq!(
            h.emitted_states(),
            vec![quota_state(100, None), live_quota(100)]
        );
    }

    /// A shell-vetoed `Idle` writes `Working(None)` into the status watch
    /// without publishing recovery. A reset-less session-log report of the
    /// same cap after it must neither publish again nor leave the watch with
    /// less than was reported.
    #[tokio::test]
    async fn a_reset_less_log_report_after_a_vetoed_idle_keeps_the_park() {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.emit(&live_quota(100)).await;
        h.status_tx
            .send_modify(|record| record.state = AgentState::Working(None));
        assert_eq!(h.emitted_states(), vec![live_quota(100)]);

        h.script(vec![crate::adapter::TailerEntry::ErrorBanner {
            error: AgentError {
                kind: AgentErrorKind::QuotaExceeded(None),
                provider_code: Some(crate::adapter::claude::CLAUDE_QUOTA_LIVE_CODE.into()),
                message: Some("You've hit your limit".into()),
            },
            logged_at: None,
        }]);
        h.drain(false).await;
        assert!(h.emitted_states().is_empty());
        assert_eq!(h.watched_state(), live_quota(100));
    }

    #[test]
    fn a_quota_drain_makes_buffered_working_samples_stale() {
        let sampled = vec![
            AgentState::Working(None),
            AgentState::Idle,
            quota_state(100, None),
        ];
        assert_eq!(
            super::tick_transitions_after_drain(sampled.clone(), true, false),
            vec![AgentState::Idle, quota_state(100, None)]
        );
        assert_eq!(
            super::tick_transitions_after_drain(sampled.clone(), false, false),
            sampled
        );
    }

    #[test]
    fn an_adopted_preview_makes_buffered_working_samples_stale() {
        let sampled = vec![
            AgentState::Working(None),
            AgentState::Working(Some(WorkingActivity::Compacting)),
            AgentState::Idle,
            quota_state(100, None),
        ];
        assert_eq!(
            super::tick_transitions_after_drain(sampled, false, true),
            vec![AgentState::Idle, quota_state(100, None)]
        );
    }

    struct ToolActivityHarness {
        detector: crate::detector::StateDetector,
        tailer: Option<Box<dyn crate::adapter::SessionTailer>>,
        signal_tx: crate::engine::SignalSender,
        signal_rx: tokio::sync::broadcast::Receiver<crate::types::Signal>,
        status_tx: tokio::sync::watch::Sender<AgentRecord>,
        last_emitted: super::PublishedState,
        queue: std::collections::VecDeque<DeliveryEntry>,
        epochs: TurnEpochState,
        dialog: Option<super::PendingDialogError>,
        replay: super::ClaudeReplay,
    }

    impl ToolActivityHarness {
        fn new(script: Vec<crate::adapter::TailerEntry>) -> Self {
            let signal_tx = crate::engine::SignalSender::new(64);
            let signal_rx = signal_tx.subscribe();
            let (status_tx, _status_rx) = tokio::sync::watch::channel(fresh_record());
            let detector = crate::detector::StateDetector::new(
                Box::new(crate::adapter::mock::SimpleScreenParser {
                    prompt: "ready>".to_string(),
                    response_marker: "working: ".to_string(),
                }),
                std::time::Duration::from_millis(50),
            );
            Self {
                detector,
                tailer: Some(Box::new(StubTailer(script))),
                signal_tx,
                signal_rx,
                status_tx,
                last_emitted: super::PublishedState::default(),
                queue: std::collections::VecDeque::new(),
                epochs: TurnEpochState::default(),
                dialog: None,
                replay: super::ClaudeReplay::default(),
            }
        }

        /// Drive one drain and report whether the entries cleared a standing
        /// `turn_state_forced` mark.
        async fn drain_clears_forced_mark(&mut self) -> bool {
            let mut forced = true;
            super::drain_and_emit(
                &mut self.detector,
                &mut self.tailer,
                &self.signal_tx,
                &AgentId::new("tool-activity-test"),
                None,
                &self.status_tx,
                false,
                false,
                &mut self.last_emitted,
                &mut self.queue,
                &mut self.epochs,
                &mut forced,
                &mut None,
                &mut self.replay,
            )
            .await;
            !forced
        }

        async fn drain(&mut self, suppress: bool) {
            let execution_generation = self.status_tx.borrow().execution_generation;
            super::drain_and_emit(
                &mut self.detector,
                &mut self.tailer,
                &self.signal_tx,
                &AgentId::new("tool-activity-test"),
                execution_generation,
                &self.status_tx,
                false,
                suppress,
                &mut self.last_emitted,
                &mut self.queue,
                &mut self.epochs,
                &mut false,
                &mut self.dialog,
                &mut self.replay,
            )
            .await;
        }

        /// `ContextLength` payloads emitted so far.
        fn emitted_context(&mut self) -> Vec<(u64, u64, Option<u32>)> {
            let mut out = Vec::new();
            while let Ok(signal) = self.signal_rx.try_recv() {
                if let crate::types::Signal::ContextLength {
                    tokens_used,
                    tokens_max,
                    compactions,
                    ..
                } = signal
                {
                    out.push((tokens_used, tokens_max, compactions));
                }
            }
            out
        }

        /// States carried by the `AgentStateChanged` signals emitted so far.
        fn emitted_states(&mut self) -> Vec<AgentState> {
            let mut out = Vec::new();
            while let Ok(signal) = self.signal_rx.try_recv() {
                if let crate::types::Signal::AgentStateChanged { new_state, .. } = signal {
                    out.push(new_state);
                }
            }
            out
        }

        fn watched_state(&self) -> AgentState {
            self.status_tx.borrow().state.clone()
        }

        fn script(&mut self, entries: Vec<crate::adapter::TailerEntry>) {
            self.tailer = Some(Box::new(StubTailer(entries)));
        }

        /// A tagged prompt whose `InputSent` is still owed.
        fn owe(&mut self, id: &str, text: &str, event: &str) {
            push_delivery_entry(&self.status_tx, &mut self.queue, Some(id.into()), text);
            self.queue.back_mut().unwrap().input_signal = Some(Some(event.into()));
        }

        /// `(InputSent payloads, startedDeliveryIds)` emitted so far.
        fn receipts(&mut self) -> (Vec<(String, Option<String>)>, Vec<String>) {
            let mut sent = Vec::new();
            let mut started = Vec::new();
            while let Ok(signal) = self.signal_rx.try_recv() {
                match signal {
                    crate::types::Signal::InputSent {
                        text,
                        triggering_event_id,
                        ..
                    } => sent.push((text, triggering_event_id)),
                    crate::types::Signal::AgentStateChanged {
                        started_delivery_id: Some(id),
                        ..
                    } => started.push(id),
                    _ => {}
                }
            }
            (sent, started)
        }
    }

    /// Entries stamped with the transcript epoch they were read under.
    struct StampedStubTailer(Vec<(crate::adapter::TailerEntry, Option<Option<u64>>)>);

    impl crate::adapter::SessionTailer for StampedStubTailer {
        fn stamped_poll(
            &mut self,
            _force: bool,
        ) -> Vec<(crate::adapter::TailerEntry, Option<Option<u64>>)> {
            std::mem::take(&mut self.0)
        }
        fn poll(&mut self) -> Vec<crate::adapter::TailerEntry> {
            Vec::new()
        }
        fn flush(&mut self) -> Vec<crate::adapter::TailerEntry> {
            Vec::new()
        }
    }

    /// `(state, startedDeliveryId)` frames and `InputSent` texts emitted.
    fn frames_and_sent(
        h: &mut ToolActivityHarness,
    ) -> (Vec<(AgentState, Option<String>)>, Vec<String>) {
        let mut frames = Vec::new();
        let mut sent = Vec::new();
        while let Ok(signal) = h.signal_rx.try_recv() {
            match signal {
                crate::types::Signal::AgentStateChanged {
                    new_state,
                    started_delivery_id,
                    ..
                } => frames.push((new_state, started_delivery_id)),
                crate::types::Signal::InputSent { text, .. } => sent.push(text),
                _ => {}
            }
        }
        (frames, sent)
    }

    fn is_auth_failure(state: &AgentState) -> bool {
        matches!(state, AgentState::Errored(e) if e.kind == AgentErrorKind::AuthFailure)
    }

    /// A harness whose detector classifies Claude's error lines, holding one
    /// owed tagged prompt written before Claude answered it with
    /// `Not logged in`.
    fn answered_by_auth_failure(phase: DeliveryPhase) -> ToolActivityHarness {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            std::time::Duration::from_millis(50),
        );
        h.detector.on_bytes(b"x\r\n");
        h.owe("d1", "hi", "event-1");
        h.queue[0].phase = phase;
        let written = h.queue[0].queued_at;
        h.detector.on_bytes_at(
            "  \u{23bf}  Not logged in \u{b7} Please run /login\r\n".as_bytes(),
            written + Duration::from_millis(50),
        );
        assert!(is_auth_failure(&h.detector.state()));
        h
    }

    fn unconfirmed_phase() -> DeliveryPhase {
        DeliveryPhase::WrittenUnconfirmed {
            owned_composer_rendering: None,
            human_touched: false,
            recovery: super::DeliveryRecovery::new(Instant::now()),
        }
    }

    /// The session log's `Start` for the prompt arrives after the PTY already
    /// showed the auth error that prompt caused. The id settles on
    /// an errored frame and nothing reports Working.
    #[tokio::test]
    async fn a_late_start_for_the_answered_prompt_keeps_the_auth_failure() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        for suppress in [false, true] {
            let mut h = answered_by_auth_failure(DeliveryPhase::SubmittedAwaitingTurn);
            super::note_delivery_writes(&mut h.detector, &h.queue);
            h.script(vec![
                TailerEntry::TurnStartPrompt { text: "hi".into() },
                TailerEntry::TurnBoundary(TurnBoundary::Start),
            ]);
            h.drain(suppress).await;
            let (frames, sent) = frames_and_sent(&mut h);
            assert!(
                !frames
                    .iter()
                    .any(|(state, _)| matches!(state, AgentState::Working(_))),
                "suppress={suppress}: {frames:?}"
            );
            assert!(
                frames
                    .iter()
                    .any(|(state, id)| is_auth_failure(state) && id.as_deref() == Some("d1")),
                "suppress={suppress}: the live error carries the id: {frames:?}"
            );
            assert_eq!(sent, vec!["hi".to_string()]);
            assert!(h.queue.is_empty());
            assert!(is_auth_failure(&h.watched_state()));
        }
    }

    /// The CLI consumed the prompt into a running turn, then answered with the
    /// auth error, and the consumption record was drained only afterwards. The
    /// entry is settled on the errored frame instead of waiting for an Idle a
    /// live auth banner never reaches, and an unconfirmed entry no longer
    /// waits to expire.
    #[tokio::test]
    async fn a_late_consumption_settles_on_the_preserved_auth_failure() {
        for phase in [DeliveryPhase::SubmittedAwaitingTurn, unconfirmed_phase()] {
            let label = format!("{phase:?}");
            let mut h = answered_by_auth_failure(phase);
            h.script(vec![crate::adapter::TailerEntry::QueuedInputConsumed {
                text: "hi".into(),
            }]);
            h.drain(false).await;
            let (frames, sent) = frames_and_sent(&mut h);
            assert!(
                !frames
                    .iter()
                    .any(|(state, _)| matches!(state, AgentState::Working(_))),
                "{label}: {frames:?}"
            );
            assert!(
                frames
                    .iter()
                    .any(|(state, id)| is_auth_failure(state) && id.as_deref() == Some("d1")),
                "{label}: {frames:?}"
            );
            assert_eq!(sent, vec!["hi".to_string()], "{label}");
            assert!(h.queue.is_empty(), "{label}");
        }
    }

    /// The session log's credential banner is never a replay (the tailer only
    /// reads what was written after it opened the log), so it publishes during
    /// warm-up like the quota banner.
    #[tokio::test]
    async fn a_session_log_credential_banner_publishes_during_warm_up() {
        let mut h = ToolActivityHarness::new(vec![crate::adapter::TailerEntry::ErrorBanner {
            error: AgentError {
                kind: AgentErrorKind::AuthFailure,
                provider_code: None,
                message: Some("Not logged in · Please run /login".into()),
            },
            logged_at: None,
        }]);
        h.drain(true).await;
        let (frames, _) = frames_and_sent(&mut h);
        assert!(
            frames.iter().any(|(state, _)| is_auth_failure(state)),
            "{frames:?}"
        );
        assert!(is_auth_failure(&h.detector.state()));
    }

    fn signed_out_resume_screen(history: &[&str], footer: bool) -> Vec<u8> {
        let rule = "─".repeat(60);
        let mut out = String::from("\x1b[2J\x1b[H");
        for line in history {
            out.push_str(line);
            out.push_str("\r\n");
        }
        out.push_str(&format!("{rule}\r\n❯ \r\n{rule}\r\n"));
        out.push_str("  ⏵⏵ bypass permissions on (shift+tab to cycle)");
        if footer {
            out.push_str("          Not logged in · Run /login");
        }
        out.into_bytes()
    }

    /// A resumed CLI parked signed out at its prompt has started, and its
    /// warm-up is over, even though the auth hold keeps it from reading
    /// Idle. Without the live footer its prompt still proves it started, but
    /// the replayed banner does not end warm-up.
    #[test]
    fn a_live_signed_out_prompt_has_started_and_settled() {
        let history = [
            "❯ old task",
            "  ⎿  Not logged in · Please run /login",
            "✻ Cooked for 0s",
        ];
        let mut live = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            Duration::from_millis(50),
        );
        live.on_bytes(&signed_out_resume_screen(&history, true));
        assert!(!live.screen_reads_idle());
        assert!(super::cli_reached_prompt(&live));
        assert!(super::settled_at_prompt(&live));

        let mut replay = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            Duration::from_millis(50),
        );
        replay.on_bytes(&signed_out_resume_screen(&history, false));
        // Without the footer the banner may be replay: the composer below it
        // proves the CLI started, but not that it settled.
        assert!(!replay.screen_reads_idle());
        assert!(replay.screen_reads_prompt());
        assert!(super::cli_reached_prompt(&replay));
        assert!(!super::settled_at_prompt(&replay));

        // A fresh signed-out CLI with no banner starts through Idle, and the
        // footer alone raises nothing.
        let mut fresh = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            Duration::from_millis(50),
        );
        let t0 = Instant::now();
        fresh.on_bytes_at(&signed_out_resume_screen(&["Welcome back"], true), t0);
        assert_eq!(
            fresh.on_tick(t0 + Duration::from_secs(5)),
            vec![AgentState::Idle]
        );
        assert!(super::cli_reached_prompt(&fresh));
        assert!(!fresh.auth_failure_is_live());
    }

    /// A resumed session: `a` then `b` written, both owed.
    fn resumed_with_two_writes() -> (ToolActivityHarness, Instant, Instant) {
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            Duration::from_millis(50),
        )
        .with_banner_proof(true);
        h.detector.on_bytes(b"x\r\n");
        let a = Instant::now() - Duration::from_secs(60);
        let b = a + Duration::from_secs(20);
        h.owe("d1", "first", "event-1");
        h.owe("d2", "second", "event-2");
        h.queue[0].queued_at = a;
        h.queue[1].queued_at = b;
        (h, a, b)
    }

    fn logged_auth_failure(at: Instant) -> crate::adapter::TailerEntry {
        crate::adapter::TailerEntry::ErrorBanner {
            error: AgentError {
                kind: AgentErrorKind::AuthFailure,
                provider_code: None,
                message: Some("Not logged in \u{b7} Please run /login".into()),
            },
            logged_at: Some(SystemTime::now() - at.elapsed()),
        }
    }

    fn logged_start(text: &str) -> [crate::adapter::TailerEntry; 2] {
        use crate::adapter::{TailerEntry, TurnBoundary};
        [
            TailerEntry::TurnStartPrompt { text: text.into() },
            TailerEntry::TurnBoundary(TurnBoundary::Start),
        ]
    }

    /// `second` was queued behind the running `first`, whose failure is
    /// logged after that write. It is still the first turn's answer, whether
    /// the retry was delivered by the control plane or typed in the terminal,
    /// and whether it opens a turn or is taken into the running one.
    #[tokio::test]
    async fn a_queued_retry_does_not_inherit_the_previous_turns_logged_error() {
        for (split, tagged, absorbed) in [
            (false, true, false),
            (true, true, false),
            (false, false, false),
            (true, false, false),
            (true, true, true),
            (true, false, true),
        ] {
            let case = format!("split={split} tagged={tagged} absorbed={absorbed}");
            let (mut h, _, b) = resumed_with_two_writes();
            if !tagged {
                h.queue[1].id = None;
                h.queue[1].input_signal = None;
            }
            let mut log: Vec<_> = logged_start("first").into();
            log.push(logged_auth_failure(b + Duration::from_secs(5)));
            if split {
                h.script(log);
                h.drain(false).await;
                assert!(is_auth_failure(&h.detector.state()));
                log = Vec::new();
            }
            if absorbed {
                log.push(crate::adapter::TailerEntry::QueuedInputConsumed {
                    text: "second".into(),
                });
            } else {
                log.extend(logged_start("second"));
            }
            h.script(log);
            h.drain(false).await;
            let (frames, _) = frames_and_sent(&mut h);
            assert_eq!(
                frames.iter().filter(|(s, _)| is_auth_failure(s)).count(),
                1,
                "{case} {frames:?}"
            );
            assert!(
                matches!(h.detector.state(), AgentState::Working(_)),
                "{case} {frames:?}"
            );
            let (last, id) = frames.last().unwrap();
            assert!(matches!(last, AgentState::Working(_)), "{case} {frames:?}");
            assert_eq!(id.as_deref(), tagged.then_some("d2"), "{case} {frames:?}");
            assert!(
                matches!(h.watched_state(), AgentState::Working(_)),
                "{case}"
            );
            assert!(h.queue.is_empty(), "{case}");

            // A late copy of the first turn's failure does not reopen it.
            h.script(vec![logged_auth_failure(b - Duration::from_secs(5))]);
            h.drain(false).await;
            assert!(!is_auth_failure(&h.detector.state()), "{case}");
        }
    }

    /// In a new session a typed retry leaves the error in place until the
    /// provider produces output, whether it opens a turn or is absorbed.
    #[tokio::test]
    async fn a_typed_retry_in_a_new_session_keeps_the_error() {
        for absorbed in [false, true] {
            let (mut h, _, b) = resumed_with_two_writes();
            h.detector = crate::detector::StateDetector::new(
                Box::new(crate::adapter::claude::ClaudeScreenParser),
                Duration::from_millis(50),
            );
            h.queue.clear();
            push_delivery_entry(&h.status_tx, &mut h.queue, None, "typed");
            h.script(vec![logged_auth_failure(b)]);
            h.drain(false).await;
            h.queue[0].queued_at = Instant::now() + Duration::from_secs(1);
            h.script(if absorbed {
                vec![crate::adapter::TailerEntry::QueuedInputConsumed {
                    text: "typed".into(),
                }]
            } else {
                logged_start("typed").into()
            });
            h.drain(false).await;
            let states = h.emitted_states();
            assert!(
                matches!(&states[..], [state] if is_auth_failure(state)),
                "{absorbed} {states:?}"
            );
            assert!(is_auth_failure(&h.detector.state()), "{absorbed}");
            assert!(is_auth_failure(&h.watched_state()), "{absorbed}");
        }
    }

    /// A typed prompt's log entry read after the agent went idle owes no
    /// receipt and does not reopen the turn.
    #[tokio::test]
    async fn a_late_untagged_start_leaves_an_idle_agent_idle() {
        let (mut h, _, b) = resumed_with_two_writes();
        h.queue.clear();
        push_delivery_entry(&h.status_tx, &mut h.queue, None, "typed");
        h.queue[0].queued_at = b;
        h.detector
            .on_bytes(signed_out_resume_screen(&["● done"], false).as_slice());
        h.detector.on_tick(Instant::now() + Duration::from_secs(60));
        assert!(matches!(h.detector.state(), AgentState::Idle));
        h.script(logged_start("typed").into());
        h.drain(false).await;
        assert!(h.emitted_states().is_empty());
        assert!(matches!(h.detector.state(), AgentState::Idle));
        assert!(h.queue.is_empty());
    }

    /// A usage-limit dialog answering `second` waits for the log to name the
    /// reset. The older limit of `first`, logged late, is not that entry.
    #[tokio::test]
    async fn a_superseded_log_entry_does_not_cancel_a_live_dialogs_error() {
        let quota = |message: &str| AgentError {
            kind: AgentErrorKind::QuotaExceeded(None),
            provider_code: None,
            message: Some(message.into()),
        };
        let logged = |at: Instant| crate::adapter::TailerEntry::ErrorBanner {
            error: quota("logged"),
            logged_at: Some(SystemTime::now() - at.elapsed()),
        };
        let (mut h, a, b) = resumed_with_two_writes();
        h.detector.note_delivery_confirmed(b);
        h.dialog = Some(super::PendingDialogError {
            error: quota("dialog"),
            deadline: Instant::now() + Duration::from_secs(60),
            label: "usage limit",
        });
        h.script(vec![logged(a + Duration::from_secs(5))]);
        h.drain(false).await;
        assert!(h.dialog.is_some());
        assert!(h.emitted_states().is_empty());

        h.script(vec![logged(b + Duration::from_secs(5))]);
        h.drain(false).await;
        assert!(h.dialog.is_none());
        assert!(matches!(h.detector.state(), AgentState::Errored(_)));
    }

    /// The screen confirmed `second` before the log delivered the older
    /// failure of `first`.
    #[tokio::test]
    async fn a_late_logged_error_does_not_reopen_after_a_confirmed_retry() {
        let (mut h, a, b) = resumed_with_two_writes();
        h.detector.note_delivery_confirmed(b);
        let mut log: Vec<_> = logged_start("first").into();
        log.push(logged_auth_failure(a + Duration::from_secs(5)));
        h.script(log);
        h.drain(false).await;
        h.script(logged_start("second").into());
        h.drain(false).await;
        let (frames, _) = frames_and_sent(&mut h);
        assert!(
            !frames.iter().any(|(s, _)| is_auth_failure(s)),
            "{frames:?}"
        );
        assert!(matches!(h.detector.state(), AgentState::Working(_)));
    }

    /// A new session publishes every error its log reports.
    #[tokio::test]
    async fn a_new_session_publishes_a_late_logged_error() {
        let (mut h, a, b) = resumed_with_two_writes();
        h.detector = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            Duration::from_millis(50),
        );
        h.detector.note_delivery_confirmed(b);
        h.script(vec![logged_auth_failure(a + Duration::from_secs(5))]);
        h.drain(false).await;
        assert!(is_auth_failure(&h.detector.state()));
        assert!(!h.detector.error_answers_input(a));
    }

    /// The prompt's own confirmation keeps the error the log reported for it,
    /// also after an undated copy of the same line.
    #[tokio::test]
    async fn a_logged_error_survives_its_own_confirmation() {
        let (mut h, a, b) = resumed_with_two_writes();
        h.queue.pop_back();
        let mut log: Vec<_> = logged_start("first").into();
        log.push(logged_auth_failure(a + Duration::from_secs(1)));
        let crate::adapter::TailerEntry::ErrorBanner { error, .. } = logged_auth_failure(a) else {
            unreachable!()
        };
        log.push(crate::adapter::TailerEntry::ErrorBanner {
            error,
            logged_at: None,
        });
        h.script(log);
        h.drain(true).await;
        assert!(is_auth_failure(&h.detector.note_delivery_confirmed(a)));
        assert!(h.detector.error_is_live());
        assert!(super::settled_at_prompt(&h.detector));
        assert!(matches!(
            h.detector.note_delivery_confirmed(b),
            AgentState::Working(_)
        ));
    }

    /// During resume warm-up an error repainted before this incarnation wrote
    /// anything is replay: a tagged Start still clears it, as before.
    #[tokio::test]
    async fn a_warm_up_replayed_error_is_cleared_by_its_start() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector = crate::detector::StateDetector::new(
            Box::new(crate::adapter::claude::ClaudeScreenParser),
            std::time::Duration::from_millis(50),
        );
        h.detector.on_bytes(b"x\r\n");
        let replayed_at = Instant::now();
        h.detector.on_bytes_at(
            "  \u{23bf}  Not logged in \u{b7} Please run /login\r\n".as_bytes(),
            replayed_at,
        );
        h.owe("d1", "hi", "event-1");
        h.queue[0].queued_at = replayed_at + Duration::from_millis(50);
        super::note_delivery_writes(&mut h.detector, &h.queue);
        assert!(!h.detector.live_error_after_write());
        h.script(vec![
            TailerEntry::TurnStartPrompt { text: "hi".into() },
            TailerEntry::TurnBoundary(TurnBoundary::Start),
        ]);
        h.drain(true).await;
        let (frames, _) = frames_and_sent(&mut h);
        assert!(
            frames
                .iter()
                .any(|(state, id)| matches!(state, AgentState::Working(_))
                    && id.as_deref() == Some("d1")),
            "{frames:?}"
        );
    }

    /// An expired recovery budget does not paint `Unknown` over the error the
    /// provider answered the input with; an unanswered input still gets it.
    #[test]
    fn expiry_preserves_the_provider_error_that_answered_the_input() {
        let h = answered_by_auth_failure(unconfirmed_phase());
        let written = h.queue[0].queued_at;
        let mut detector = h.detector;
        assert_eq!(
            super::note_delivery_unconfirmed(&mut detector, written),
            None
        );
        assert!(is_auth_failure(&detector.state()));

        let later = written + Duration::from_secs(1);
        let state = super::note_delivery_unconfirmed(&mut detector, later).unwrap();
        assert!(matches!(
            state,
            AgentState::Errored(AgentError { kind: AgentErrorKind::Unknown, ref provider_code, .. })
                if provider_code.as_deref() == Some("input_delivery_unconfirmed")
        ));
    }

    /// `InputSent` is reported once, when a turn takes the prompt in: a
    /// `Start` claim or a live queued consumption.
    #[tokio::test]
    async fn intake_reports_input_sent_once_at_the_claim_or_consumption() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector.on_bytes(b"working: thinking\n");
        h.owe("d1", "do it", "event-1");
        h.owe("d2", "and more", "event-2");
        h.script(vec![
            TailerEntry::TurnStartPrompt {
                text: "do it".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::Start),
        ]);
        h.drain(false).await;
        assert_eq!(
            h.receipts(),
            (
                vec![("do it".to_string(), Some("event-1".to_string()))],
                vec!["d1".to_string()]
            )
        );
        h.script(vec![TailerEntry::QueuedInputConsumed {
            text: "and more".into(),
        }]);
        h.drain(false).await;
        assert_eq!(
            h.receipts(),
            (
                vec![("and more".to_string(), Some("event-2".to_string()))],
                vec!["d2".to_string()]
            )
        );
        assert_eq!(
            h.replay.unanswered,
            vec![super::ReplayInput {
                text: "and more".into(),
                triggering_event_id: Some("event-2".into()),
                delivery_attempt_id: None,
                owns_turn: false,
            }],
            "a live consumption already resolved its id"
        );
    }

    /// The CLI stores each pasted tab as four spaces. Evidence carrying that
    /// expansion still settles the tabbed input it came from, at a `Start`
    /// claim and at a live consumption, and the receipt reports the text as
    /// written.
    #[tokio::test]
    async fn tab_expanded_prompt_evidence_settles_the_tabbed_input() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector.on_bytes(b"working: thinking\n");
        h.owe("d1", "> B. Route \tfewer parts", "event-1");
        h.owe("d2", "C. Separate \tover-engineered", "event-2");
        h.script(vec![
            TailerEntry::TurnStartPrompt {
                text: "> B. Route     fewer parts".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::Start),
        ]);
        h.drain(false).await;
        assert_eq!(
            h.receipts(),
            (
                vec![(
                    "> B. Route \tfewer parts".to_string(),
                    Some("event-1".to_string())
                )],
                vec!["d1".to_string()]
            )
        );
        h.script(vec![TailerEntry::QueuedInputConsumed {
            text: "C. Separate     over-engineered".into(),
        }]);
        h.drain(false).await;
        assert_eq!(
            h.receipts(),
            (
                vec![(
                    "C. Separate \tover-engineered".to_string(),
                    Some("event-2".to_string())
                )],
                vec!["d2".to_string()]
            )
        );
    }

    /// Only the tab expansion is forgiven: a prompt that differs in other
    /// whitespace is a different input and must not settle this one.
    #[test]
    fn whitespace_other_than_tabs_still_separates_inputs() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(
            &status,
            &mut q,
            Some("outbox-1".to_string()),
            "Fix the test\nDo not push",
        );
        assert_eq!(
            super::claim_position(&q, Some("Fix the test Do not push")),
            None
        );
        assert_eq!(
            take_delivery_by_text(&status, &mut q, "Fix the test Do not push"),
            None
        );
        assert_eq!(q.len(), 1);
    }

    /// A redelivery was reported at its first intake. However late its
    /// confirmation or claim comes, it owes no second `InputSent`.
    #[tokio::test]
    async fn a_replay_claimed_by_its_turn_owes_no_input_sent() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector.on_bytes(b"working: thinking\n");
        push_unconfirmed_delivery(
            &mut h.queue,
            &AwaitingComposerInput {
                text: "again".into(),
                triggering_event_id: Some("event".into()),
                delivery_attempt_id: Some("d1".into()),
                replay: true,
            },
        );
        assert_eq!(h.queue[0].input_signal, None);
        h.script(vec![
            TailerEntry::TurnStartPrompt {
                text: "again".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::Start),
        ]);
        h.drain(false).await;
        assert_eq!(h.receipts(), (Vec::new(), vec!["d1".to_string()]));
    }

    /// The turn a redelivery opens owns it until model output: an interrupt
    /// owes it again, a turn that ends on its own has run it.
    #[tokio::test]
    async fn a_replay_owns_the_turn_it_opens_until_output() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        for ending in ["output", "interrupt", "end"] {
            let mut h = ToolActivityHarness::new(Vec::new());
            h.detector.on_bytes(b"working: thinking\n");
            push_unconfirmed_delivery(
                &mut h.queue,
                &AwaitingComposerInput {
                    text: "again".into(),
                    triggering_event_id: Some("event".into()),
                    delivery_attempt_id: Some("d1".into()),
                    replay: true,
                },
            );
            h.script(vec![
                TailerEntry::TurnStartPrompt {
                    text: "again".into(),
                },
                TailerEntry::TurnBoundary(TurnBoundary::Start),
            ]);
            h.drain(false).await;
            match ending {
                "output" => h.script(vec![TailerEntry::AssistantOutput]),
                "interrupt" => {
                    h.replay.interrupted = true;
                    h.script(vec![TailerEntry::TurnBoundary(TurnBoundary::Start)]);
                }
                _ => h.script(vec![TailerEntry::TurnBoundary(TurnBoundary::End)]),
            }
            h.drain(false).await;
            let expected = (ending == "interrupt")
                .then(|| super::ReplayInput {
                    text: "again".into(),
                    triggering_event_id: Some("event".into()),
                    delivery_attempt_id: None,
                    owns_turn: true,
                })
                .into_iter()
                .collect::<Vec<_>>();
            assert_eq!(h.replay.due, expected, "{ending}");
            assert!(h.replay.unanswered.is_empty(), "{ending}");
        }
    }

    /// Only `AssistantOutput` answers consumed input. An interrupted turn
    /// yields no `End`, so the next `Start` makes the unanswered input due; a
    /// turn that ends on its own does it at its `End`.
    #[tokio::test]
    async fn consumed_input_is_answered_only_by_model_output() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        let consumed = |text: &str| TailerEntry::QueuedInputConsumed { text: text.into() };
        let mut h = ToolActivityHarness::new(Vec::new());
        h.detector.on_bytes(b"working: thinking\n");
        h.owe("d1", "A", "event-a");
        h.script(vec![
            consumed("A"),
            TailerEntry::AgentMessage {
                text: "No response requested.".into(),
            },
            TailerEntry::ToolActivity {
                activity: Some(WorkingActivity::ToolCall("Read".into())),
            },
        ]);
        h.drain(false).await;
        assert_eq!(h.replay.unanswered.len(), 1, "no model output yet");
        h.script(vec![TailerEntry::AssistantOutput]);
        h.drain(false).await;
        assert!(h.replay.unanswered.is_empty());

        h.owe("d2", "B", "event-b");
        h.script(vec![consumed("B")]);
        h.drain(false).await;
        h.replay.interrupted = true;
        h.script(vec![TailerEntry::TurnBoundary(TurnBoundary::End)]);
        h.drain(false).await;
        assert!(
            h.replay.due.is_empty(),
            "an interrupted turn's End is stale"
        );
        h.script(vec![TailerEntry::TurnBoundary(TurnBoundary::Start)]);
        h.drain(false).await;
        assert_eq!(h.replay.due.len(), 1);
        assert!(!h.replay.interrupted);

        h.replay.due.clear();
        h.owe("d3", "C", "event-c");
        h.script(vec![
            consumed("C"),
            TailerEntry::TurnBoundary(TurnBoundary::End),
        ]);
        h.drain(false).await;
        assert_eq!(h.replay.due.len(), 1, "the turn ended without answering");
    }

    /// Queued text this runtime never wrote is never redelivered.
    #[tokio::test]
    async fn foreign_queued_text_records_no_replay() {
        let mut h =
            ToolActivityHarness::new(vec![crate::adapter::TailerEntry::QueuedInputConsumed {
                text: "<task-notification>done</task-notification>".into(),
            }]);
        h.detector.on_bytes(b"working: thinking\n");
        h.drain(false).await;
        h.replay.interrupted = true;
        h.replay.make_due();
        assert!(h.replay.due.is_empty());
    }

    /// A consumption read under an epoch the native queue has since rolled
    /// past keeps attribution but grants no turn authority: the owed
    /// `InputSent` goes out, the delivery stays unresolved, and model output
    /// settles it. Without output it is redelivered with its id.
    #[tokio::test]
    async fn epoch_stale_consumption_attributes_and_settles_on_output() {
        use crate::adapter::TailerEntry;
        for answered in [true, false] {
            let mut h = ToolActivityHarness::new(Vec::new());
            h.detector.on_bytes(b"working: thinking\n");
            h.status_tx
                .send_modify(|record| record.turn_epoch = Some(5));
            h.owe("d1", "A", "event-a");
            h.tailer = Some(Box::new(StampedStubTailer(vec![(
                TailerEntry::QueuedInputConsumed { text: "A".into() },
                Some(Some(3)),
            )])));
            h.drain(false).await;
            assert_eq!(
                h.receipts(),
                (
                    vec![("A".to_string(), Some("event-a".to_string()))],
                    Vec::new()
                )
            );
            assert!(h.queue.is_empty());
            assert_eq!(h.status_tx.borrow().pending_delivery_ids, vec!["d1"]);
            assert_eq!(h.status_tx.borrow().turn_epoch, Some(5));
            if answered {
                h.script(vec![TailerEntry::AssistantOutput]);
                h.drain(false).await;
                assert_eq!(h.receipts(), (Vec::new(), vec!["d1".to_string()]));
                assert!(h.status_tx.borrow().pending_delivery_ids.is_empty());
                assert!(h.replay.unanswered.is_empty());
            } else {
                h.replay.interrupted = true;
                h.replay.make_due();
                assert_eq!(
                    h.replay.due,
                    vec![super::ReplayInput {
                        text: "A".into(),
                        triggering_event_id: Some("event-a".into()),
                        delivery_attempt_id: Some("d1".into()),
                        owns_turn: false,
                    }]
                );
            }
        }
    }

    /// A resume recovers a compaction count from the session log, and the drain
    /// that carries it runs during warm-up, where replayed screen content is
    /// suppressed. Recovered history is not replayed content: suppressing it
    /// loses the count for the rest of the run. The zero window is the point —
    /// a fresh tailer knows no occupancy, and zeros displace no context
    /// reading downstream.
    #[tokio::test]
    async fn a_recovered_compaction_count_survives_resume_warm_up() {
        let mut h =
            ToolActivityHarness::new(vec![crate::adapter::TailerEntry::CompactionsRestored {
                compactions: 3,
            }]);
        h.drain(true).await;
        assert_eq!(h.emitted_context(), vec![(0, 0, Some(3))]);
    }

    #[tokio::test]
    async fn async_resume_publishes_restored_compactions_before_first_input() {
        use crate::adapter::tailer_worker::AsyncSessionTailer;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-session.jsonl");
        std::fs::write(
            &path,
            "{\"type\":\"system\",\"subtype\":\"compact_boundary\"}\n".repeat(3),
        )
        .unwrap();
        let log = crate::adapter::claude_jsonl::ClaudeJsonlTailer::resume_from_test_file(&path);
        let mut h = ToolActivityHarness::new(Vec::new());
        h.status_tx.send_modify(|record| {
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(uuid::Uuid::new_v4());
        });
        let sender = h.signal_tx.clone();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open(
                &dir.path().join("outbox"),
                "01TEST00000000000000000000",
            )
            .await
            .unwrap(),
        );
        sender.install_durable_store(store);
        h.signal_tx = sender.ordered_publisher();
        let mut tailer = AsyncSessionTailer::new(Box::new(log));
        tailer.sync_identity(0, None);
        tailer.request_poll();
        let result = tailer.worker.recv().await.unwrap();
        tailer.accept(result);
        h.tailer = Some(Box::new(tailer));
        h.drain(false).await;
        let context = tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                let signal = h.signal_rx.recv().await.unwrap();
                if matches!(
                    signal,
                    crate::types::Signal::ContextLength {
                        compactions: Some(3),
                        ..
                    }
                ) {
                    break signal;
                }
            }
        })
        .await
        .expect("resume recovery must publish before any input");
        assert!(matches!(
            context,
            crate::types::Signal::ContextLength {
                turn_epoch: Some(0),
                ..
            }
        ));
        assert_eq!(context.validate_durable_execution_identity(), Ok(()));
        assert_eq!(h.status_tx.borrow().last_turn_epoch, 0);
        assert_eq!(h.status_tx.borrow().turn_epoch, None);
    }

    /// The mark that vetoes the reap after a forced backstop clears on the log's
    /// own turn evidence, not on the tick loop's level sample of
    /// `turn_in_progress()`. A short turn can begin and end between two 200 ms
    /// samples and be invisible to one, which would strand the veto — and with
    /// it every later drop report — for the rest of the incarnation.
    #[tokio::test]
    async fn turn_evidence_in_one_drain_clears_the_forced_mark() {
        let mut h = ToolActivityHarness::new(vec![
            crate::adapter::TailerEntry::TurnBoundary(crate::adapter::TurnBoundary::Start),
            crate::adapter::TailerEntry::TurnBoundary(crate::adapter::TurnBoundary::End),
        ]);
        assert!(
            h.drain_clears_forced_mark().await,
            "a whole turn inside one drain is still the log speaking"
        );

        // Mid-turn absorption is the same evidence by a different route: the CLI
        // took queued text into a turn, which only the log can report.
        let mut absorbed =
            ToolActivityHarness::new(vec![crate::adapter::TailerEntry::QueuedInputConsumed {
                text: "worker report".to_string(),
            }]);
        assert!(absorbed.drain_clears_forced_mark().await);

        // Anything else leaves it standing.
        let mut quiet = ToolActivityHarness::new(vec![crate::adapter::TailerEntry::ToolActivity {
            activity: None,
        }]);
        assert!(
            !quiet.drain_clears_forced_mark().await,
            "a tool-activity report says nothing about turn boundaries"
        );
    }

    /// The ordinary case: the log says the call it reported is over, and the
    /// three places that track state land on the same answer.
    #[tokio::test]
    async fn a_finished_tool_retracts_across_detector_watch_and_signal() {
        let mut h = ToolActivityHarness::new(vec![crate::adapter::TailerEntry::ToolActivity {
            activity: None,
        }]);
        h.detector.on_bytes(b"working: thinking\n");
        h.detector
            .note_tool_activity(Some(WorkingActivity::ToolCall("Read".into())));

        h.drain(false).await;

        assert_eq!(h.detector.state(), AgentState::Working(None));
        assert_eq!(h.watched_state(), AgentState::Working(None));
        assert_eq!(h.emitted_states(), vec![AgentState::Working(None)]);
        assert_eq!(h.last_emitted.state, Some(AgentState::Working(None)));
    }

    /// A tool result can carry the error that broke the agent, and the log
    /// drain runs in the same handler. A report must not publish a `Working`
    /// frame over it — the agent is not working, it is stopped.
    #[tokio::test]
    async fn a_report_does_not_publish_over_an_errored_agent() {
        let mut h = ToolActivityHarness::new(vec![crate::adapter::TailerEntry::ToolActivity {
            activity: None,
        }]);
        h.detector.on_bytes(b"working: deploying\n");
        h.detector
            .note_tool_activity(Some(WorkingActivity::ToolCall("Bash".into())));
        h.detector
            .note_operational_error(crate::types::AgentError::kind_only(
                crate::types::AgentErrorKind::Network,
            ));
        h.status_tx
            .send_modify(|r| r.state = h.detector.state().clone());
        let _ = h.emitted_states();

        h.drain(false).await;

        assert!(matches!(h.detector.state(), AgentState::Errored(_)));
        assert!(matches!(h.watched_state(), AgentState::Errored(_)));
        assert!(
            h.emitted_states().is_empty(),
            "nothing to publish: the report changed no reportable state"
        );
        assert_eq!(h.last_emitted.state, None);
    }

    /// A resumed tailer starts at the end of the session log, so what it
    /// reports during warm-up is this incarnation's own activity and is
    /// published like any other.
    #[tokio::test]
    async fn a_warm_up_drain_publishes_session_log_activity() {
        let mut h = ToolActivityHarness::new(vec![crate::adapter::TailerEntry::ToolActivity {
            activity: None,
        }]);
        h.detector.on_bytes(b"working: thinking\n");
        h.detector
            .note_tool_activity(Some(WorkingActivity::ToolCall("Read".into())));

        h.drain(true).await;

        assert_eq!(h.detector.state(), AgentState::Working(None));
        assert_eq!(h.watched_state(), AgentState::Working(None));
        assert_eq!(h.emitted_states(), vec![AgentState::Working(None)]);
    }

    /// A preview the tick settled is adopted by the drain that follows it,
    /// after the session log: a message finalized in that drain discards it,
    /// a tool reported in it outranks it, and an empty drain publishes it.
    #[tokio::test]
    async fn the_drain_adopts_a_tick_settled_preview_only_after_the_session_log() {
        use crate::adapter::TailerEntry;
        let responding = AgentState::Working(Some(WorkingActivity::Responding(
            "checking the senders".into(),
        )));
        let read = AgentState::Working(Some(WorkingActivity::ToolCall("Read".into())));
        for (case, published, watched) in [
            ("tool", vec![read.clone()], read.clone()),
            ("message", vec![], AgentState::Working(None)),
            ("nothing", vec![responding.clone()], responding.clone()),
        ] {
            let mut h = ToolActivityHarness::new(match case {
                "tool" => vec![TailerEntry::ToolActivity {
                    activity: Some(WorkingActivity::ToolCall("Read".into())),
                }],
                "message" => vec![TailerEntry::AgentMessage {
                    text: "checking the senders".into(),
                }],
                _ => vec![],
            });
            let t0 = std::time::Instant::now();
            h.detector
                .on_bytes_at(b"working: checking the senders\n", t0);
            super::publish_snapshot_state(&h.status_tx, &h.last_emitted, h.detector.state());
            assert_eq!(
                h.detector.on_tick(t0 + crate::detector::DELTA_SETTLE),
                vec![]
            );

            h.drain(false).await;

            assert_eq!(h.emitted_states(), published, "{case}");
            assert_eq!(h.watched_state(), watched, "{case}");
            assert_eq!(h.detector.state(), watched, "{case}");
        }
    }

    /// The CLI repaints a resumed transcript during warm-up. Its settled
    /// preview is consumed by the warm-up drain, so neither that drain nor the
    /// first one after warm-up publishes it.
    #[tokio::test]
    async fn a_warm_up_drain_withholds_the_screen_preview() {
        let mut h = ToolActivityHarness::new(vec![]);
        let t0 = std::time::Instant::now();
        h.detector.on_bytes_at(b"working: repainted history\n", t0);
        h.detector.on_tick(t0 + crate::detector::DELTA_SETTLE);

        h.drain(true).await;
        h.drain(false).await;

        assert_eq!(h.emitted_states(), vec![]);
        assert_eq!(h.detector.state(), AgentState::Working(None));
    }

    /// The ack for an input this incarnation wrote must go out during warm-up:
    /// without it the outbox row stays owed and the next respawn delivers the
    /// input again. Warm-up still withholds the screen preview, which is the
    /// CLI repainting the pre-restart transcript.
    #[tokio::test]
    async fn a_warm_up_turn_start_acknowledges_its_delivery() {
        let mut h = ToolActivityHarness::new(vec![
            crate::adapter::TailerEntry::TurnBoundary(crate::adapter::TurnBoundary::Start),
            crate::adapter::TailerEntry::AgentMessage {
                text: "on it".into(),
            },
        ]);
        push_delivery_entry(&h.status_tx, &mut h.queue, Some("warm-d1".into()), "do it");
        h.detector.on_bytes(b"working: repainted history\n");

        h.drain(true).await;

        let mut started = Vec::new();
        let mut messages = Vec::new();
        while let Ok(signal) = h.signal_rx.try_recv() {
            match signal {
                crate::types::Signal::AgentStateChanged {
                    new_state,
                    started_delivery_id,
                    ..
                } => started.push((new_state, started_delivery_id)),
                crate::types::Signal::AgentMessage { text, .. } => messages.push(text),
                _ => {}
            }
        }
        assert_eq!(
            started,
            vec![(AgentState::Working(None), Some("warm-d1".to_string()))]
        );
        assert_eq!(messages, vec!["on it".to_string()]);
        assert!(h.queue.is_empty());
        assert!(h.status_tx.borrow().pending_delivery_ids.is_empty());
    }

    /// Write `text` as an owned composer entry and press its Enter `enters`
    /// times, the way the composer submit and tick recovery do.
    fn entered_composer_entry(h: &mut ToolActivityHarness, id: &str, text: &str, enters: usize) {
        push_unconfirmed_delivery(
            &mut h.queue,
            &AwaitingComposerInput {
                text: text.into(),
                triggering_event_id: None,
                delivery_attempt_id: Some(id.into()),
                replay: false,
            },
        );
        let Some(DeliveryEntry {
            phase: DeliveryPhase::WrittenUnconfirmed { recovery, .. },
            ..
        }) = h.queue.back_mut()
        else {
            unreachable!("just pushed an unconfirmed entry");
        };
        for _ in 0..enters {
            super::note_enter_written(recovery, &mut h.epochs, &h.status_tx);
        }
    }

    /// A recovered Enter allocates its prompt's turn. A session-log `Start`
    /// that beats the screen's confirmation proves that same turn: it starts
    /// the allocated epoch and leaves nothing queued, so interrupting the
    /// turn activates no successor. Once a debounced `Idle` has retired the
    /// entry's epoch, the `Start` allocates the turn afresh.
    #[tokio::test]
    async fn a_session_start_before_confirmation_uses_the_enters_turn() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        for retired_by_idle in [false, true] {
            let mut h = ToolActivityHarness::new(vec![
                TailerEntry::TurnStartPrompt {
                    text: "recovered".into(),
                },
                TailerEntry::TurnBoundary(TurnBoundary::Start),
            ]);
            entered_composer_entry(&mut h, "d-recovered", "recovered", 2);
            assert_eq!(h.status_tx.borrow().turn_epoch, Some(1));
            assert_eq!(h.epochs.queued, 0, "a repeated Enter allocates once");
            if retired_by_idle {
                h.epochs.finish(&h.status_tx);
                h.epochs.clear_queued_turns();
            }

            h.drain(false).await;

            let epoch = if retired_by_idle { 2 } else { 1 };
            assert!(h.queue.is_empty());
            assert_eq!(h.status_tx.borrow().turn_epoch, Some(epoch));
            assert_eq!(h.epochs.queued, 0);
            h.epochs.finish(&h.status_tx);
            assert!(!h.epochs.activate_next_queued_turn(&h.status_tx));
            assert_eq!(h.status_tx.borrow().last_turn_epoch, epoch);
        }
    }

    /// A proven-dropped entered prompt gives back its slot: on an idle agent
    /// the unstarted epoch its Enter activated retires, and behind a running
    /// turn its queued slot returns, so an interrupt of that turn activates
    /// no successor. The epoch counter never moves back.
    #[tokio::test]
    async fn a_dropped_entered_prompt_releases_its_slot() {
        for behind_running_turn in [false, true] {
            let mut h = ToolActivityHarness::new(Vec::new());
            if behind_running_turn {
                h.epochs.note_top_level_input(&h.status_tx);
                h.epochs.note_turn_started(&h.status_tx);
            }
            entered_composer_entry(&mut h, "d-dropped", "dropped", 1);

            super::drop_unconfirmed_back(&mut h.queue, &mut h.epochs, &h.status_tx);

            assert!(h.queue.is_empty());
            assert_eq!(h.epochs.queued, 0);
            if behind_running_turn {
                assert_eq!(h.status_tx.borrow().turn_epoch, Some(1));
                h.epochs.finish(&h.status_tx);
                assert!(!h.epochs.activate_next_queued_turn(&h.status_tx));
            } else {
                assert_eq!(h.status_tx.borrow().turn_epoch, None);
            }
            assert_eq!(h.status_tx.borrow().last_turn_epoch, 1);
        }
    }

    /// An entered prompt the running turn absorbs gives back the one queued
    /// slot its Enter took, and leaves none behind.
    #[tokio::test]
    async fn an_absorbed_entered_prompt_returns_its_only_slot() {
        let mut h =
            ToolActivityHarness::new(vec![crate::adapter::TailerEntry::QueuedInputConsumed {
                text: "absorbed".into(),
            }]);
        h.epochs.note_top_level_input(&h.status_tx);
        h.epochs.note_turn_started(&h.status_tx);
        entered_composer_entry(&mut h, "d-absorbed", "absorbed", 1);
        assert_eq!(h.epochs.queued, 1);
        h.detector.on_bytes(b"working: thinking\n");

        h.drain(false).await;

        assert!(h.queue.is_empty());
        assert_eq!(h.epochs.queued, 0);
    }

    /// Two prompts written during a running turn can be
    /// dequeued together and answered in one turn. The previous turn ends, the
    /// first prompt opens the next one, and the second arrives as a prompt line
    /// inside it. Each delivery gets its own receipt on that one turn, and the
    /// second gives back the queued epoch slot it will never start.
    #[tokio::test]
    async fn a_batched_second_prompt_gets_its_own_receipt() {
        use crate::adapter::{TailerEntry, TurnBoundary};
        let mut h = ToolActivityHarness::new(vec![
            TailerEntry::TurnBoundary(TurnBoundary::End),
            TailerEntry::TurnStartPrompt {
                text: "settlement notice".into(),
            },
            TailerEntry::TurnBoundary(TurnBoundary::Start),
            TailerEntry::QueuedInputConsumed {
                text: "user chat".into(),
            },
        ]);
        // The turn both prompts are written into.
        h.epochs.note_top_level_input(&h.status_tx);
        h.epochs.note_turn_started(&h.status_tx);
        for (id, text) in [("d-notice", "settlement notice"), ("d-chat", "user chat")] {
            push_delivery_entry(&h.status_tx, &mut h.queue, Some(id.into()), text);
            h.epochs.note_top_level_input(&h.status_tx);
        }
        assert_eq!(h.epochs.queued, 2);
        h.detector.on_bytes(b"working: thinking\n");

        h.drain(false).await;

        let mut receipts = Vec::new();
        while let Ok(signal) = h.signal_rx.try_recv() {
            if let crate::types::Signal::AgentStateChanged {
                new_state,
                started_delivery_id: Some(id),
                turn_epoch,
                ..
            } = signal
            {
                receipts.push((new_state, id, turn_epoch));
            }
        }
        assert_eq!(
            receipts,
            vec![
                (AgentState::Working(None), "d-notice".to_string(), Some(2)),
                (AgentState::Working(None), "d-chat".to_string(), Some(2)),
            ]
        );
        assert!(h.queue.is_empty());
        assert_eq!(h.epochs.queued, 0, "the absorbed prompt returned its slot");
        let record = h.status_tx.borrow().clone();
        assert!(record.pending_delivery_ids.is_empty());
        assert_eq!(
            record
                .delivery_dispositions
                .iter()
                .map(|entry| (entry.id.as_str(), entry.disposition.clone()))
                .collect::<Vec<_>>(),
            vec![
                ("d-notice", DeliveryDisposition::Started),
                ("d-chat", DeliveryDisposition::Started),
            ]
        );
        assert!(
            reap_orphaned_deliveries(&h.status_tx, &mut h.queue).is_empty(),
            "the next Idle has nothing left to report as dropped"
        );
    }

    /// An untagged Start has no id to carry. During warm-up an `Errored`
    /// screen reading is replayed scrollback, and the frame would publish it.
    #[tokio::test]
    async fn a_warm_up_untagged_start_does_not_publish_a_replayed_error() {
        let start = || {
            vec![crate::adapter::TailerEntry::TurnBoundary(
                crate::adapter::TurnBoundary::Start,
            )]
        };
        for (suppress, expect_frame) in [(true, false), (false, true)] {
            let mut h = ToolActivityHarness::new(start());
            h.epochs.queued = 1;
            h.detector
                .note_operational_error(crate::types::AgentError::kind_only(
                    crate::types::AgentErrorKind::Overloaded,
                ));

            h.drain(suppress).await;

            let states = h.emitted_states();
            assert_eq!(
                states
                    .iter()
                    .any(|state| matches!(state, AgentState::Errored(_))),
                expect_frame,
                "suppress={suppress}: {states:?}"
            );
        }
    }

    fn req(question: &str, options: &[(&str, &str)]) -> FeedbackRequest {
        FeedbackRequest {
            question: question.to_string(),
            options: options
                .iter()
                .map(|(k, l)| FeedbackOption {
                    key: k.to_string(),
                    label: l.to_string(),
                })
                .collect(),
        }
    }

    /// Most ownership cases have no wrap to reason about: the rendering is
    /// whole, or a tail of a whole message. Geometry that forces no break is
    /// the honest input for those.
    fn represents(composer: &str, delivery: &str, terminal_settled: bool) -> bool {
        composer_represents_delivery(
            composer,
            &ComposerGeometry::unmeasured(),
            delivery,
            terminal_settled,
        )
    }

    /// A recorded plan rejection whose first
    /// line scrolled out of Claude's composer viewport. These strings are
    /// the real pair, taken from that session's PTY recording.
    const CLIPPED_DELIVERY: &str = "Plan rejected. The user left comments on specific parts of the plan:\n\n[1] Regarding:\n> Standalone plan gate. submit_plan -> round -> report_finding x N ->\n> complete_validation -> settle -> open BLOCKER/MAJOR rejects the revision and delivers findings\n\nComment: Even minors should be delivered, can we do that or we need a gate here for further logic?";
    const CLIPPED_COMPOSER: &str = "[1] Regarding:\n> Standalone plan gate. submit_plan -> round -> report_finding x N ->\n> complete_validation -> settle -> open BLOCKER/MAJOR rejects the revision and delivers findings\nComment: Even minors should be delivered, can we do that or we need a gate here for further logic?";

    #[test]
    fn composer_ownership_accepts_the_visible_tail_of_a_scrolled_composer() {
        assert!(represents(CLIPPED_COMPOSER, CLIPPED_DELIVERY, true,));
        // A soft wrap at the clip boundary can cut the first visible token.
        assert!(represents(
            "ndalone plan gate. submit_plan -> round -> report_finding x N -> complete_validation",
            "[1] Regarding: > Standalone plan gate. submit_plan -> round -> report_finding x N -> complete_validation",
            true,
        ));
        // …but only that token. A leading fragment belonging to nothing is how
        // unrelated text would sneak a claim on a delivery it did not write.
        assert!(!represents(
            "manual and then report the final status to the coordinator",
            "please preserve evidence and then report the final status to the coordinator",
            true,
        ));
        // A wrap keeps the tail of the broken token, never its head.
        assert!(!represents(
            "evid and then report the final status to the coordinator",
            "please preserve evidence and then report the final status to the coordinator",
            true,
        ));
        assert!(!represents(
            "a short tail under the floor",
            "some long delivery that ends with a short tail under the floor",
            true,
        ));
        // A tail, never a head: our text plus something else is not ours.
        assert!(!represents(
            "Plan rejected. The user left comments on specific parts of the plan:",
            CLIPPED_DELIVERY,
            true,
        ));
        assert!(!represents(
            &format!("{CLIPPED_COMPOSER} and a trailing draft of my own"),
            CLIPPED_DELIVERY,
            true,
        ));
    }

    /// In this recording a viewer's terminal dialog resized the PTY to 46
    /// columns and never restored it; the next delivery held a 62-character
    /// token, Claude hard-broke it across two rows, and the token-normalized
    /// comparison could never match again. Enter was never pressed and the
    /// message sat in the composer until a human submitted it by hand.
    ///
    /// The recording is replayed at its original terminal width. The fixture
    /// paints a synthetic one-line delivery with the same hard-wrap geometry.
    #[test]
    fn composer_ownership_survives_a_token_the_renderer_had_to_break() {
        const DELIVERED: &str = "[answer] from ab_1 (todo #11): Updated locally with sample/demo at 012345678. The worksheet log on demo contains `20000101000000_blue_book`, and `20000101000000_example_draft_template_collection/metadata.json` again refers to this log, so no verification exception appeared. I ran `demo xx:validate` after the update and it returned no sample updates; `demo check:worksheets` is ready.";

        let mut detector = StateDetector::with_size(
            48,
            46,
            crate::adapter::ClaudeAdapter.screen_parser(),
            Duration::ZERO,
        );
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/claude_narrow_hard_wrap/0000.bin");
        detector.on_bytes(&std::fs::read(fixture).unwrap());
        let ComposerState::Text(rendering, geometry) = detector.composer_state() else {
            panic!("the delivery is sitting in the composer")
        };
        assert!(
            rendering.contains("_template_col\nlection/metadata.json"),
            "the recording must still carry the break inside the token:\n{rendering}"
        );
        assert!(composer_represents_delivery(
            &rendering, &geometry, DELIVERED, true
        ));
        // The same rendering with no wrap evidence proves nothing: that is the
        // old behaviour, and it is what left the message unsent.
        assert!(!represents(&rendering, DELIVERED, true));
    }

    /// A break the renderer was forced into is not a break the text may have.
    /// Whitespace can go missing only where the margin cut the line — never
    /// where a viewer edited it.
    #[test]
    fn a_break_inside_a_word_needs_the_margin_to_explain_it() {
        let forced = ComposerGeometry::new(vec![true, false]);
        let free = ComposerGeometry::new(vec![false, false]);
        assert!(composer_represents_delivery(
            "abcd\nefgh",
            &forced,
            "abcdefgh",
            true
        ));
        assert!(!composer_represents_delivery(
            "abcd\nefgh",
            &free,
            "abcdefgh",
            true
        ));
        // A break where the text has a space is an ordinary soft wrap, forced
        // or not: at a line end a space and a newline are the same picture.
        assert!(represents("abcd\nefgh", "abcd efgh", true));
        // Whitespace the viewer added or removed inside a line has no such
        // excuse — there is no break there to explain it.
        assert!(!represents("foo bar", "foobar", true));
        assert!(!represents("foobar", "foo bar", true));
        // A forced break still cannot glue a token to the wrong continuation.
        assert!(!composer_represents_delivery(
            "abcd\nefgh",
            &forced,
            "abcdxfgh",
            true
        ));
    }

    /// Recovery is the one place that presses Enter across supervisor loop
    /// iterations, so it is the one place a viewer can have edited the composer
    /// since the write. Both of its proofs must give way to that.
    #[test]
    fn a_human_keystroke_ends_recoverys_claim_on_the_composer() {
        const DELIVERY: &str = "rebase onto origin/main and report what conflicted";
        let geometry = ComposerGeometry::unmeasured();
        let owned = normalize_delivery_text(DELIVERY);
        let visible = Some((owned.as_str(), DELIVERY, &geometry));

        // Owned rendering still on screen, and the composer recognized fresh:
        // both prove ownership while nobody has typed.
        assert!(recovery_may_submit(
            false,
            Some(&owned),
            visible,
            DELIVERY,
            true
        ));
        assert!(recovery_may_submit(false, None, visible, DELIVERY, true));
        // The same screen, after a keystroke reached the PTY.
        assert!(!recovery_may_submit(
            true,
            Some(&owned),
            visible,
            DELIVERY,
            true
        ));
        assert!(!recovery_may_submit(true, None, visible, DELIVERY, true));
        // An empty or absent composer was never recoverable.
        assert!(!recovery_may_submit(
            false,
            Some(&owned),
            None,
            DELIVERY,
            true
        ));
    }

    /// `RawInput` is the only foreign writer into the PTY, and it marks every
    /// entry that has been written but not yet confirmed — not the ones already
    /// submitted, whose text is out of the composer and into Claude's queue.
    #[test]
    fn raw_input_marks_only_the_entries_still_sitting_in_the_composer() {
        let mut queue = VecDeque::new();
        queue.push_back(DeliveryEntry {
            id: Some("submitted".to_string()),
            text: "already gone".to_string(),
            phase: DeliveryPhase::SubmittedAwaitingTurn,
            queued_at: Instant::now(),
            quarantined: false,
            input_signal: None,
            replay_trigger: None,
        });
        push_unconfirmed_delivery(
            &mut queue,
            &AwaitingComposerInput {
                text: "still on screen".to_string(),
                triggering_event_id: None,
                delivery_attempt_id: Some("unconfirmed".to_string()),
                replay: false,
            },
        );
        assert!(matches!(
            queue[1].phase,
            DeliveryPhase::WrittenUnconfirmed {
                human_touched: false,
                ..
            }
        ));

        mark_unconfirmed_human_touched(&mut queue);

        assert!(matches!(
            queue[0].phase,
            DeliveryPhase::SubmittedAwaitingTurn
        ));
        assert!(matches!(
            queue[1].phase,
            DeliveryPhase::WrittenUnconfirmed {
                human_touched: true,
                ..
            }
        ));
    }

    /// A tail cannot be read above the viewport, so it cannot tell our message
    /// from someone's unpainted draft plus our message. While a human is typing
    /// at the terminal, only exact equality counts.
    #[test]
    fn a_typed_at_terminal_refuses_the_clipped_shortcut() {
        assert!(!represents(CLIPPED_COMPOSER, CLIPPED_DELIVERY, false,));
        // The shapes that prove themselves whole are unaffected.
        assert!(represents("build the worker", "build  the worker", false,));
        assert!(represents(
            "[Pasted text #1 +40 lines]",
            "line one\nline two",
            false,
        ));
        assert!(terminal_settled(None), "nobody has ever typed here");
        assert!(!terminal_settled(Some(Instant::now())));
        assert!(terminal_settled(
            Instant::now().checked_sub(RAW_INPUT_SETTLE * 2)
        ));
    }

    #[test]
    fn composer_ownership_accepts_exact_text_and_large_paste_tokens_only() {
        assert!(represents("build the worker", "build  the worker", true,));
        assert!(!represents("manual draft", "build the worker", true,));
        assert!(represents(
            "[Pasted text #1 +40 lines]",
            "line one\nline two",
            true,
        ));
        assert!(!represents(
            "[Pasted text #1 +40 lines]",
            "short message",
            true,
        ));
        let one_long_line = "x".repeat(917);
        assert!(represents("[Pasted text #45]", &one_long_line, true,));
        assert!(!represents("[Pasted text #45]", "short message", true,));
    }

    #[test]
    fn paste_placeholder_grammar_does_not_claim_mixed_or_malformed_text() {
        for text in ["[Pasted text #1 +12 lines]", "[Pasted text #45]"] {
            assert!(is_whole_paste_placeholder(text));
        }
        for text in [
            "[Pasted text #]",
            "[Pasted text #x]",
            "[Pasted text #1 +x lines]",
            "[Pasted text #1 +12 lines]tail",
            "[Pasted text #1][Pasted text #2]",
            "[Pasted text #1 +12 lines]tail]",
            "[Pasted text #1 +12 lines]\nforeign draft",
        ] {
            assert!(!is_whole_paste_placeholder(text), "{text}");
            assert!(!represents(text, "first\nlast", true), "{text}");
        }
        let mut detector = StateDetector::new(
            crate::adapter::ClaudeAdapter.screen_parser(),
            Duration::ZERO,
        );
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/claude_split_paste");
        for i in 0..7 {
            detector.on_bytes(&std::fs::read(dir.join(format!("{i:04}.bin"))).unwrap());
        }
        let ComposerState::Text(partial, _) = detector.composer_state() else {
            panic!("missing partial paste")
        };
        // Valid syntax does not establish completeness of the hidden payload.
        assert!(represents(&partial, &"line\n".repeat(16), true));
        detector.on_bytes(&std::fs::read(dir.join("0007.bin")).unwrap());
        let ComposerState::Text(mixed, _) = detector.composer_state() else {
            panic!("missing mixed paste")
        };
        assert!(!represents(&mixed, &"line\n".repeat(16), true));
    }

    /// Claude's survey is two prompts: answering the first swaps in the second.
    /// Each must emit exactly once, and repaints of either must not re-emit.
    #[test]
    fn feedback_emits_once_per_distinct_prompt() {
        let quality = req(
            "How is Claude doing this session? (optional)",
            &[("1", "Bad"), ("2", "Fine"), ("3", "Good"), ("0", "Dismiss")],
        );
        let share = req(
            "Can Anthropic look at your session transcript to help us improve Claude Code?",
            &[("y", "Yes"), ("n", "No"), ("d", "Don't ask again")],
        );

        // First sighting of the quality prompt → emit.
        assert!(should_emit_feedback(None, &quality));
        // Repainted while the user has not answered → do not re-emit.
        assert!(!should_emit_feedback(Some(&quality), &quality));
        // Answered; the share prompt takes its place → emit (the bug this fixes:
        // a once-per-lifetime gate left this one unanswerable from the UI).
        assert!(should_emit_feedback(Some(&quality), &share));
        // Share prompt repainted → do not re-emit.
        assert!(!should_emit_feedback(Some(&share), &share));
    }

    /// Dedup is on full content, not just the question text — a prompt whose
    /// options changed is a different prompt.
    #[test]
    fn feedback_dedup_considers_options() {
        let a = req("Same question?", &[("y", "Yes")]);
        let b = req("Same question?", &[("y", "Yes"), ("n", "No")]);
        assert!(should_emit_feedback(Some(&a), &b));
    }

    /// An answer aimed at a prompt that has since been replaced must not be
    /// typed: the survey's two steps accept disjoint key sets, so a stale `1`
    /// would land in the composer as text rather than dismissing the share
    /// prompt.
    #[test]
    fn feedback_answer_must_belong_to_the_on_screen_prompt() {
        let share = req(
            "Can Anthropic look at your session transcript to help us improve Claude Code?",
            &[("y", "Yes"), ("n", "No"), ("d", "Don't ask again")],
        );
        assert!(feedback_option_is_offered(&share, "y"));
        assert!(feedback_option_is_offered(&share, "d"));
        // Stale answer to the already-replaced quality prompt.
        assert!(!feedback_option_is_offered(&share, "1"));
        assert!(!feedback_option_is_offered(&share, "0"));
        assert!(!feedback_option_is_offered(&share, ""));
    }

    #[test]
    fn leak_watch_char_only_arms_for_single_graphic_byte() {
        assert_eq!(leak_watch_char(b"1"), Some('1'));
        assert_eq!(leak_watch_char(b"2"), Some('2'));
        assert_eq!(leak_watch_char(b""), None, "empty response");
        assert_eq!(leak_watch_char(b"12"), None, "multi-byte response");
        assert_eq!(leak_watch_char(b"\r"), None, "control byte");
        assert_eq!(leak_watch_char(&[0x1b]), None, "ESC");
    }

    #[test]
    fn runtime_dialog_answered_once_per_appearance() {
        let mut handled = false;
        // Rising edge: dialog appears → answer, flag set.
        assert!(should_answer_runtime_dialog(true, &mut handled));
        assert!(handled);
        // Still on screen across repaints → do not re-answer.
        assert!(!should_answer_runtime_dialog(true, &mut handled));
        assert!(!should_answer_runtime_dialog(true, &mut handled));
        // Dialog leaves the screen → flag resets.
        assert!(!should_answer_runtime_dialog(false, &mut handled));
        assert!(!handled);
        // Genuine re-appearance → answered again.
        assert!(should_answer_runtime_dialog(true, &mut handled));
        assert!(handled);
    }

    /// Records a send the way `answer_startup_dialogs` does.
    fn record_startup_send(state: &mut StartupDialogAttempt, at: Instant, hash: u64) {
        state.attempts += 1;
        state.last_sent = Some(at);
        state.sent_screen_hash = hash;
    }

    #[test]
    fn startup_dialog_answers_once_then_retries_only_on_a_frozen_screen() {
        const SCREEN: u64 = 0xD1A;
        let t0 = Instant::now();
        let mut state = StartupDialogAttempt::default();

        // No dialog on screen → nothing to do.
        assert!(!should_answer_startup_dialog(false, SCREEN, t0, &state));

        // First sighting → answer.
        assert!(should_answer_startup_dialog(true, SCREEN, t0, &state));
        record_startup_send(&mut state, t0, SCREEN);

        // Repaint frames inside the interval → no keystroke burst.
        let soon = t0 + STARTUP_DIALOG_RETRY_INTERVAL / 2;
        assert!(!should_answer_startup_dialog(true, SCREEN, soon, &state));

        // Interval elapsed but the screen moved → the CLI reacted; leave it be.
        // Claude keeps an ANSWERED dialog painted,
        // so a still-matching detect is not evidence the answer was lost.
        let later = t0 + STARTUP_DIALOG_RETRY_INTERVAL;
        assert!(!should_answer_startup_dialog(
            true,
            SCREEN + 1,
            later,
            &state
        ));

        // Interval elapsed and not one byte changed → re-send.
        assert!(should_answer_startup_dialog(true, SCREEN, later, &state));
    }

    #[test]
    fn startup_dialog_retries_stop_at_the_cap() {
        const SCREEN: u64 = 7;
        let mut now = Instant::now();
        let mut state = StartupDialogAttempt::default();

        for _ in 0..MAX_STARTUP_DIALOG_ATTEMPTS {
            assert!(should_answer_startup_dialog(true, SCREEN, now, &state));
            record_startup_send(&mut state, now, SCREEN);
            now += STARTUP_DIALOG_RETRY_INTERVAL;
        }
        assert_eq!(state.attempts, MAX_STARTUP_DIALOG_ATTEMPTS);
        assert!(
            !should_answer_startup_dialog(true, SCREEN, now, &state),
            "a frozen dialog must not be typed at forever"
        );
        // And the budget never comes back, so two handlers passing the pointer
        // between them cannot loop for the life of the spawn.
        now += STARTUP_DIALOG_RETRY_INTERVAL * 100;
        assert!(!should_answer_startup_dialog(true, SCREEN, now, &state));
    }

    #[test]
    fn startup_stall_needs_both_clocks_and_fires_once() {
        let policy = StallPolicy {
            after_spawn: Duration::from_secs(45),
            quiet: Duration::from_secs(30),
            turn_quiet: Duration::from_secs(120),
            ..StallPolicy::default()
        };
        let long = Duration::from_secs(60);
        let short = Duration::from_secs(1);

        assert!(should_report_startup_stall(
            false, false, long, long, &policy
        ));
        // Young spawn: a CLI is allowed to take its time coming up.
        assert!(!should_report_startup_stall(
            false, false, short, long, &policy
        ));
        // Still painting: slow is not stalled.
        assert!(!should_report_startup_stall(
            false, false, long, short, &policy
        ));
        // Reached a prompt already — silence after that is an idle agent.
        assert!(!should_report_startup_stall(
            true, false, long, long, &policy
        ));
        // Once per spawn.
        assert!(!should_report_startup_stall(
            false, true, long, long, &policy
        ));
    }

    #[test]
    fn startup_stall_detail_names_the_blocking_dialog() {
        let dialogs = vec![DialogHandler {
            detect: vec!["yes, i trust this folder"],
            live_lines: vec![],
            last_line: None,
            response: b"\r",
            label: "workspace trust dialog",
            error: None,
        }];
        let states = vec![StartupDialogAttempt {
            attempts: 5,
            ..StartupDialogAttempt::default()
        }];

        let blocked = describe_startup_stall(
            &dialogs,
            &states,
            "Yes, I trust this folder",
            Duration::from_secs(50),
        );
        assert!(blocked.contains("workspace trust dialog"), "{blocked}");
        assert!(
            blocked.contains('5'),
            "attempt count belongs in it: {blocked}"
        );

        let silent = describe_startup_stall(
            &dialogs,
            &states,
            "some other screen",
            Duration::from_secs(50),
        );
        assert!(silent.contains("50s"), "{silent}");
    }

    #[test]
    fn turn_stall_reports_working_silence_once() {
        let policy = StallPolicy::default();
        let long = policy.turn_quiet + Duration::from_secs(1);
        let now = Instant::now();
        let last_activity = now - long;
        let working = AgentState::Working(Some(WorkingActivity::ToolCall("Bash".into())));

        assert!(should_report_turn_stall(
            true,
            None,
            &working,
            last_activity,
            long,
            &policy
        ));
        // Not yet: the turn is inside the window.
        assert!(!should_report_turn_stall(
            true,
            None,
            &working,
            last_activity,
            Duration::from_secs(5),
            &policy
        ));
        // Never reached a prompt — that is the startup watchdog's case.
        assert!(!should_report_turn_stall(
            false,
            None,
            &working,
            last_activity,
            long,
            &policy
        ));
        // Already reported, and the agent has not moved since.
        assert!(!should_report_turn_stall(
            true,
            Some(last_activity + Duration::from_secs(1)),
            &working,
            last_activity,
            long,
            &policy
        ));
        // Reported, then the agent moved, then wedged again: report again.
        assert!(should_report_turn_stall(
            true,
            Some(last_activity - Duration::from_secs(1)),
            &working,
            last_activity,
            long,
            &policy
        ));
    }

    #[test]
    fn turn_stall_ignores_states_that_are_quiet_for_a_reason() {
        let policy = StallPolicy::default();
        let long = policy.turn_quiet + Duration::from_secs(1);
        let now = Instant::now();
        let last_activity = now - long;
        let fires = |state: &AgentState| {
            should_report_turn_stall(true, None, state, last_activity, long, &policy)
        };

        // Reported: the agent is mid-turn and the screen is frozen.
        assert!(fires(&AgentState::Working(None)));
        assert!(fires(&AgentState::Working(Some(
            WorkingActivity::ToolCall("Bash".into())
        ))));
        assert!(fires(&AgentState::Working(Some(
            WorkingActivity::Subagent("Explore".into())
        ))));
        assert!(fires(&AgentState::Working(Some(
            WorkingActivity::McpToolCall("save_memory".into())
        ))));

        // Not reported. A static screen is the normal state of each of these.
        assert!(!fires(&AgentState::Working(Some(
            WorkingActivity::AskingUser(Vec::new())
        ))));
        assert!(!fires(&AgentState::Working(Some(
            WorkingActivity::Compacting
        ))));
        assert!(!fires(&AgentState::Working(Some(
            WorkingActivity::Retrying {
                reason: "rate limit".into(),
                attempt: 2,
                max: Some(10),
            }
        ))));
        assert!(!fires(&AgentState::Idle));
        assert!(!fires(&AgentState::Starting));
        assert!(!fires(&AgentState::Errored(
            crate::types::AgentError::kind_only(crate::types::AgentErrorKind::QuotaExceeded(None))
        )));
    }

    #[test]
    fn turn_stall_detail_names_the_unanswered_prompt() {
        let dialogs = ClaudeAdapter.runtime_dialogs();
        let screen = "\
────────────────────────────────────────
 Bash command

   │ rm -rf *
   Run shell command

 │ Dangerous rm operation on statically-unresolvable target: /repo/*

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend";

        let named = describe_turn_stall(&dialogs, screen, Duration::from_secs(3420));
        assert!(named.contains("dangerous rm confirmation"), "{named}");
        assert!(named.contains("3420s"), "{named}");

        // No handler matches: fall back to what is actually on screen, which
        // is what tells a reader whether a prompt is waiting at all.
        let unknown = describe_turn_stall(
            &dialogs,
            "● Running tests…\n  Some unrecognised prompt?",
            Duration::from_secs(130),
        );
        assert!(unknown.contains("Some unrecognised prompt?"), "{unknown}");
        assert!(unknown.contains("130s"), "{unknown}");
    }

    #[test]
    fn is_input_all_char_detects_leaked_answer() {
        assert!(is_input_all_char("1", '1'));
        assert!(is_input_all_char("  111  ", '1'));
        assert!(is_input_all_char("1111111111", '1'));
        // Not a leak:
        assert!(!is_input_all_char("", '1'), "empty is not a leak");
        assert!(!is_input_all_char("   ", '1'), "whitespace is not a leak");
        assert!(
            !is_input_all_char("1. Stop and wait", '1'),
            "an option-pointer line must not read as a leak"
        );
        assert!(!is_input_all_char("12", '1'));
        assert!(!is_input_all_char("2", '1'));
    }

    #[test]
    fn emits_idle_only_when_debounced_idle_and_turn_complete() {
        // Genuine idle: debounce elapsed, detector idle, turn complete → emit.
        assert!(should_emit_debounced_idle(true, true, false));
    }

    #[test]
    fn suppresses_idle_while_turn_in_progress() {
        // The detector reports idle past the debounce during a
        // long model-generation gap, but the session log says the turn is still
        // in progress → must NOT emit (caller keeps the debounce armed).
        assert!(!should_emit_debounced_idle(true, true, true));
    }

    #[test]
    fn does_not_emit_before_debounce_or_when_not_idle() {
        assert!(
            !should_emit_debounced_idle(false, true, false),
            "debounce not elapsed"
        );
        assert!(
            !should_emit_debounced_idle(true, false, false),
            "detector not idle"
        );
    }

    #[test]
    fn emits_once_turn_flips_to_complete() {
        // While in progress: suppressed. Once the turn completes (flips false)
        // with the screen still idle and debounce elapsed: emitted.
        assert!(!should_emit_debounced_idle(true, true, true));
        assert!(should_emit_debounced_idle(true, true, false));
    }

    #[test]
    fn backstop_forces_idle_when_turn_stuck() {
        // A genuinely hung turn: turn_in_progress latched true, so the normal
        // debounced path stays suppressed forever...
        assert!(!should_emit_debounced_idle(true, true, true));
        // ...but once the detector has been idle past the backstop window, with
        // the screen agreeing for that whole window, the backstop fires
        // regardless of the turn flag, breaking the deadlock.
        assert!(should_force_idle_backstop(true, true, true));
    }

    #[test]
    fn backstop_does_not_fire_before_window_or_when_not_idle() {
        // Window not yet elapsed → no force (normal debounce/turn logic governs).
        assert!(!should_force_idle_backstop(false, true, true));
        // Detector not idle → never force (the agent is actually working).
        assert!(!should_force_idle_backstop(true, false, true));
    }

    #[test]
    fn backstop_does_not_fire_when_screen_idle_reading_lapsed() {
        // In the captured session, the detector latched `Idle` on one idle-looking
        // frame and a frozen content area held it there for 160 s of a healthy
        // `Bash` call, while the spinner repainting below the content cut took
        // the live reading back to not-idle five seconds in. The debounce clock
        // elapses and the state still says `Idle`; only the screen's own clock
        // knows the reading lapsed.
        assert!(!should_force_idle_backstop(true, true, false));
    }

    #[test]
    fn debounced_idle_waits_for_the_live_screen() {
        // Same sticky state, ordinary path. The caller folds the live reading
        // into `detector_is_idle`, so a lapsed reading suppresses the emission
        // even with the turn flag clear — which is the state a forced backstop
        // leaves behind.
        assert!(!should_emit_debounced_idle(true, false, false));
        assert!(should_emit_debounced_idle(true, true, false));
    }

    fn interrupt_record(incarnation: uuid::Uuid, epoch: Option<u64>) -> AgentRecord {
        AgentRecord {
            id: AgentId::new("conditional"),
            execution_generation: None,
            spawn_incarnation_id: Some(incarnation),
            turn_epoch: epoch,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "mock".into(),
            state: epoch.map_or(AgentState::Idle, |_| AgentState::Working(None)),
            pid: None,
            worktree_name: None,
            worktree_path: None,
            last_activity: SystemTime::now(),
        }
    }

    #[test]
    fn conditional_interrupt_matching_tuple_and_rollover() {
        let incarnation = uuid::Uuid::new_v4();
        let mut record = interrupt_record(incarnation, Some(4));
        assert_eq!(
            validate_interrupt(&record, Some(incarnation), Some(4)),
            Ok(())
        );

        // A queued parent input has not become active yet, so it does not
        // advance the epoch and the old turn remains interruptible.
        assert_eq!(
            validate_interrupt(&record, Some(incarnation), Some(4)),
            Ok(())
        );
        record.turn_epoch = Some(5);
        assert_eq!(
            validate_interrupt(&record, Some(incarnation), Some(4)),
            Err(InterruptResult::TurnMismatch)
        );
        assert_eq!(
            validate_interrupt(&record, Some(incarnation), Some(5)),
            Ok(())
        );
    }

    #[test]
    fn conditional_interrupt_no_active_and_replacement_race() {
        let old = uuid::Uuid::new_v4();
        let replacement = uuid::Uuid::new_v4();
        let idle = interrupt_record(old, None);
        assert_eq!(
            validate_interrupt(&idle, Some(old), Some(1)),
            Err(InterruptResult::NoActiveTurn)
        );

        // Decisive race: the replacement happens to reuse numeric epoch 1.
        // Incarnation is checked first, so the adapter-interrupt branch is
        // never reached.
        let live_replacement = interrupt_record(replacement, Some(1));
        let mut adapter_interrupts = 0;
        if validate_interrupt(&live_replacement, Some(old), Some(1)).is_ok() {
            adapter_interrupts += 1;
        }
        assert_eq!(adapter_interrupts, 0);
        assert_eq!(
            validate_interrupt(&live_replacement, Some(old), Some(1)),
            Err(InterruptResult::IncarnationMismatch)
        );
    }

    #[test]
    fn manual_interrupt_is_unconditional() {
        let record = interrupt_record(uuid::Uuid::new_v4(), None);
        assert_eq!(validate_interrupt(&record, None, None), Ok(()));
    }

    #[test]
    fn queued_top_level_input_allocates_epoch_only_after_rollover() {
        let incarnation = uuid::Uuid::new_v4();
        let (status, _rx) = tokio::sync::watch::channel(interrupt_record(incarnation, None));
        let mut epochs = TurnEpochState::default();

        epochs.note_top_level_input(&status);
        assert_eq!(status.borrow().turn_epoch, Some(1));
        assert_eq!(epochs.queued, 0);

        epochs.note_top_level_input(&status);
        assert_eq!(status.borrow().turn_epoch, Some(1));
        assert_eq!(
            epochs.queued, 1,
            "queued input must not advance the active epoch"
        );

        epochs.finish(&status);
        assert!(epochs.activate_next_queued_turn(&status));
        assert_eq!(status.borrow().turn_epoch, Some(2));
        assert_eq!(epochs.queued, 0);
    }

    /// The sub-4s rollover this whole file's epoch bookkeeping exists for: a
    /// turn ends and its queued successor starts inside the idle debounce, so
    /// neither `Idle` nor `Interrupt` ever runs. The tailer's boundaries are
    /// the only thing that can advance the epoch here.
    #[test]
    fn turn_boundaries_roll_the_epoch_without_an_intervening_idle() {
        let incarnation = uuid::Uuid::new_v4();
        let (status, _rx) = tokio::sync::watch::channel(interrupt_record(incarnation, None));
        let mut epochs = TurnEpochState::default();

        epochs.note_top_level_input(&status);
        assert!(!epochs.note_turn_started(&status));
        assert_eq!(status.borrow().turn_epoch, Some(1));

        // Second prompt arrives mid-turn: the CLI queues it.
        epochs.note_top_level_input(&status);
        assert_eq!(epochs.queued, 1);

        // Turn one ends, turn two starts, no Idle in between.
        epochs.finish_started_turn(&status);
        assert_eq!(status.borrow().turn_epoch, None);
        assert!(epochs.note_turn_started(&status));
        assert_eq!(status.borrow().turn_epoch, Some(2));
        assert_eq!(
            validate_interrupt(&status.borrow(), Some(incarnation), Some(1)),
            Err(InterruptResult::TurnMismatch),
            "an interrupt naming the superseded turn must be rejected"
        );
        assert_eq!(
            validate_interrupt(&status.borrow(), Some(incarnation), Some(2)),
            Ok(())
        );

        // Nothing queued behind turn two: its End leaves no active turn.
        epochs.finish_started_turn(&status);
        assert_eq!(status.borrow().turn_epoch, None);
    }

    /// Prompt writes and tailer boundaries reach the supervisor on
    /// independent `select!` arms, so a previous turn's `End` can be drained
    /// after the next prompt already allocated its epoch. That `End` must not
    /// retire an epoch whose turn was never observed to start.
    #[test]
    fn end_never_retires_an_epoch_whose_turn_has_not_started() {
        let incarnation = uuid::Uuid::new_v4();
        let (status, _rx) = tokio::sync::watch::channel(interrupt_record(incarnation, None));
        let mut epochs = TurnEpochState::default();

        // Turn one runs and ends the ordinary way.
        epochs.note_top_level_input(&status);
        epochs.note_turn_started(&status);
        epochs.finish_started_turn(&status);

        // The next prompt allocates epoch two before the stale End is drained.
        epochs.note_top_level_input(&status);
        assert_eq!(status.borrow().turn_epoch, Some(2));
        epochs.finish_started_turn(&status);
        assert_eq!(
            status.borrow().turn_epoch,
            Some(2),
            "a stale End must not strand the new turn without an epoch"
        );
        assert_eq!(
            validate_interrupt(&status.borrow(), Some(incarnation), Some(2)),
            Ok(())
        );

        // Its own Start/End pair still retires it.
        epochs.note_turn_started(&status);
        epochs.finish_started_turn(&status);
        assert_eq!(status.borrow().turn_epoch, None);
    }

    /// `Idle` and `Interrupt` stay unconditional: they are themselves proof
    /// the turn is over, even when no `Start` was ever observed (a resumed
    /// session's tailer seeks to EOF).
    #[test]
    fn idle_and_interrupt_retire_an_unstarted_epoch() {
        let incarnation = uuid::Uuid::new_v4();
        let (status, _rx) = tokio::sync::watch::channel(interrupt_record(incarnation, None));
        let mut epochs = TurnEpochState::default();

        epochs.note_top_level_input(&status);
        epochs.finish(&status);
        assert_eq!(status.borrow().turn_epoch, None);
    }

    #[test]
    fn child_activity_never_advances_parent_turn_epoch() {
        assert!(!is_parent_turn_activity(&AgentState::Working(Some(
            WorkingActivity::Subagent("child".into())
        ))));
        assert!(is_parent_turn_activity(&AgentState::Working(None)));
        assert!(is_parent_turn_activity(&AgentState::Working(Some(
            WorkingActivity::ToolCall("Read".into())
        ))));
    }

    // ------------------------------------------------------------------
    // Delivery-attempt correlation: push/pop/reap.
    // ------------------------------------------------------------------

    use super::{
        deliverable_state, may_reap_orphaned_deliveries, pop_delivery_start, push_delivery_entry,
        reap_orphaned_deliveries, state_for_delivery_frame, take_delivery_by_text, DeliveryEntry,
        DeliveryPhase,
    };
    use crate::types::{
        AgentError, AgentErrorKind, DeliveryDisposition, DeliveryDispositionEntry,
        MAX_DELIVERY_DISPOSITIONS,
    };
    use std::collections::VecDeque;

    fn fresh_record() -> AgentRecord {
        AgentRecord {
            id: AgentId::new("delivery-test"),
            execution_generation: None,
            spawn_incarnation_id: None,
            turn_epoch: None,
            last_turn_epoch: 0,
            pending_delivery_ids: Vec::new(),
            delivery_dispositions: Vec::new(),
            adapter: "mock".into(),
            state: AgentState::Idle,
            pid: None,
            worktree_name: None,
            worktree_path: None,
            last_activity: SystemTime::now(),
        }
    }

    /// Every writer pushes exactly one slot, tagged or not. Only tagged
    /// entries are mirrored into `pending_delivery_ids`.
    #[test]
    fn push_tagged_and_untagged_entries() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();

        push_delivery_entry(&status, &mut q, Some("a".to_string()), "first");
        push_delivery_entry(&status, &mut q, None, "second");
        push_delivery_entry(&status, &mut q, Some("b".to_string()), "third");

        assert_eq!(
            q.len(),
            3,
            "every writer occupies a FIFO slot, tagged or not"
        );
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["a".to_string(), "b".to_string()],
            "only tagged entries are visible to a reconnecting control plane"
        );
    }

    /// FIFO pop order: an untagged entry queued ahead of a tagged one is
    /// popped first, and popping it never touches `pending_delivery_ids` —
    /// the exact mechanism that fixes the wait-correction race.
    #[test]
    fn pop_order_is_fifo_and_untagged_pop_is_invisible_to_pending_ids() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, None, "correction"); // native-wait
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "outbox text");

        let first = pop_delivery_start(&status, &mut q, None);
        assert_eq!(first, None, "the correction pops first, and names no id");
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["outbox-1".to_string()],
            "an untagged pop must not consume the outbox entry behind it"
        );

        let second = pop_delivery_start(&status, &mut q, None);
        assert_eq!(second, Some("outbox-1".to_string()));
        assert!(status.borrow().pending_delivery_ids.is_empty());
        assert!(status
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "outbox-1" && e.disposition == DeliveryDisposition::Started));
    }

    /// A `Start` against an empty queue is a defined no-op — the background
    /// nudge's characteristic shape.
    #[test]
    fn pop_on_empty_queue_is_inert() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        assert_eq!(pop_delivery_start(&status, &mut q, None), None);
        assert!(status.borrow().pending_delivery_ids.is_empty());
        assert!(status.borrow().delivery_dispositions.is_empty());
    }

    /// Orphan reap drains the whole queue: untagged stragglers vanish
    /// silently, tagged ones are recorded `Dropped` and returned.
    #[test]
    fn reap_drains_queue_and_only_reports_tagged_orphans() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("ghost".to_string()), "ghost text");
        push_delivery_entry(&status, &mut q, None, "untagged text");

        let dropped = reap_orphaned_deliveries(&status, &mut q);
        assert_eq!(
            dropped.iter().map(|d| d.id.as_str()).collect::<Vec<_>>(),
            vec!["ghost"]
        );
        assert!(
            q.is_empty(),
            "the whole queue is drained, tagged and untagged"
        );
        assert!(status.borrow().pending_delivery_ids.is_empty());
        assert!(status
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "ghost" && e.disposition == DeliveryDisposition::Dropped));

        // A second reap on an already-empty queue is a no-op, not a
        // re-report — this is the runtime-side half of "applying a
        // disposition twice is a no-op" (the control-plane half is that
        // attempt ids are single-use).
        assert!(reap_orphaned_deliveries(&status, &mut q).is_empty());
    }

    /// A retry under the same attempt id retires the drop verdict that parked
    /// it. Otherwise the next `ActiveAgents` snapshot still carries `Dropped`
    /// for an id that is in flight again, and the control plane reverts a
    /// delivery it just made.
    #[test]
    fn re_accepting_an_id_retires_its_earlier_verdict() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "report");
        assert_eq!(reap_orphaned_deliveries(&status, &mut q).len(), 1);
        assert_eq!(
            status.borrow().delivery_dispositions,
            vec![DeliveryDispositionEntry {
                id: "outbox-1".to_string(),
                disposition: DeliveryDisposition::Dropped,
            }]
        );

        // The control plane re-arms the row and sends it again, same id.
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "report");
        assert!(
            status.borrow().delivery_dispositions.is_empty(),
            "an id that is outstanding again has no outcome yet"
        );
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["outbox-1".to_string()]
        );

        // And the second attempt's own outcome is the only one recorded.
        assert_eq!(
            pop_delivery_start(&status, &mut q, None),
            Some("outbox-1".to_string())
        );
        assert_eq!(
            status.borrow().delivery_dispositions,
            vec![DeliveryDispositionEntry {
                id: "outbox-1".to_string(),
                disposition: DeliveryDisposition::Started,
            }]
        );
    }

    /// What the backstop does to what is still queued when it fires.
    fn quarantine(q: &mut VecDeque<DeliveryEntry>) {
        for entry in q
            .iter_mut()
            .filter(|e| matches!(e.phase, DeliveryPhase::SubmittedAwaitingTurn))
        {
            entry.quarantined = true;
        }
    }

    /// A backstop-forced `Idle` vetoes the reap, and so does every `Idle` after
    /// it until the session log
    /// vouches for the turn state again.
    #[test]
    fn a_forced_backstop_vetoes_this_reap_and_the_next_one() {
        // The forced Idle itself.
        assert!(!may_reap_orphaned_deliveries(true, true));
        // The Idle 45 s later, on a screen that has gone quiet again. The old
        // code reaped here, which is where the false loss came from.
        assert!(!may_reap_orphaned_deliveries(false, true));
        // Once the tailer reports a turn again, the flag is the log's answer
        // once more and anything still unclaimed is genuinely stale.
        assert!(may_reap_orphaned_deliveries(false, false));
    }

    /// An entry retained past a forced `Idle` claims the turn its own text
    /// opened. `ClaudeJsonlTailer` raises `Start` off the user prompt line the
    /// CLI writes when it finally dequeues that text, and now hands the text
    /// over with it, so the common case still resolves.
    #[test]
    fn a_retained_entry_claims_the_start_its_text_opened() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(
            &status,
            &mut q,
            Some("stranded".to_string()),
            "worker report",
        );
        quarantine(&mut q);
        push_delivery_entry(&status, &mut q, Some("fresh".to_string()), "later prompt");

        assert_eq!(
            pop_delivery_start(&status, &mut q, Some("worker report")),
            Some("stranded".to_string())
        );
        // Mid-turn absorption still claims by text, from anywhere in the queue.
        assert_eq!(
            take_delivery_by_text(&status, &mut q, "later prompt"),
            Some(Some("fresh".to_string()))
        );
        assert!(q.is_empty());
    }

    /// The other half of that fence, and the reason it exists: a turn somebody
    /// else started must not consume a retained entry. Losing the outbox row is
    /// permanent; leaving it for the reap costs one duplicate.
    #[test]
    fn a_retained_entry_refuses_a_start_that_is_not_its_own() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(
            &status,
            &mut q,
            Some("stranded".to_string()),
            "worker report",
        );
        quarantine(&mut q);

        // Someone typed into the PTY, or the CLI opened a turn of its own.
        assert_eq!(pop_delivery_start(&status, &mut q, Some("/compact")), None);
        // A turn resumed by a `tool_result` carries no prompt text at all.
        assert_eq!(pop_delivery_start(&status, &mut q, None), None);
        assert_eq!(
            q.len(),
            1,
            "the entry waits for the reap, which re-sends it"
        );
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["stranded".to_string()],
            "and it is still outstanding as far as a reconnect is concerned"
        );
    }

    /// Full prompt evidence takes precedence over ordering even for confirmed
    /// submissions; only an absent prompt permits the confirmed FIFO fallback.
    #[test]
    fn a_confirmed_queue_respects_prompt_evidence_before_fifo() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "first");
        push_delivery_entry(&status, &mut q, Some("outbox-2".to_string()), "second");

        assert_eq!(
            pop_delivery_start(&status, &mut q, Some("something else entirely")),
            None
        );
        assert_eq!(q.len(), 2);
        assert_eq!(
            pop_delivery_start(&status, &mut q, None),
            Some("outbox-1".into())
        );
        assert_eq!(
            pop_delivery_start(&status, &mut q, Some("second")),
            Some("outbox-2".into())
        );
    }

    /// When nothing ever claims it, the reap reports it — with the context the
    /// warning needs to say why, not just what.
    #[test]
    fn a_quarantined_orphan_is_reported_as_quarantined() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(
            &status,
            &mut q,
            Some("stranded".to_string()),
            "worker report",
        );
        quarantine(&mut q);

        let dropped = reap_orphaned_deliveries(&status, &mut q);
        assert_eq!(dropped.len(), 1);
        assert_eq!(dropped[0].id, "stranded");
        assert!(dropped[0].quarantined);
    }

    // ------------------------------------------------------------------
    // Mid-turn absorption: the CLI takes queued text into the turn already
    // running and writes no user prompt line for it, so there is no boundary
    // to count against — attribution is by text.
    // ------------------------------------------------------------------

    /// The absorbed message is matched wherever it sits, not only at the
    /// front: an untagged nudge written first stays queued, because the CLI
    /// still owes that one a turn.
    #[test]
    fn text_match_takes_the_absorbed_entry_out_of_the_middle() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, None, "keep working");
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "Revert that");
        push_delivery_entry(&status, &mut q, Some("outbox-2".to_string()), "and push");

        let taken = take_delivery_by_text(&status, &mut q, "Revert that");
        assert_eq!(taken, Some(Some("outbox-1".to_string())));
        assert_eq!(
            q.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(),
            vec!["keep working", "and push"],
            "only the absorbed entry leaves; the rest keep their order"
        );
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["outbox-2".to_string()]
        );
        assert!(status
            .borrow()
            .delivery_dispositions
            .iter()
            .any(|e| e.id == "outbox-1" && e.disposition == DeliveryDisposition::Started));
    }

    /// Queued text this runtime never wrote — a harness `<task-notification>`,
    /// a cross-session peer message — arrives in the same JSONL shape. It must
    /// consume nothing: deleting the control plane's outbox row for a message
    /// the CLI never ran loses it for good, which is strictly worse than the
    /// duplicate a missed match costs.
    #[test]
    fn foreign_queued_text_consumes_nothing() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "Revert that");

        assert_eq!(
            take_delivery_by_text(
                &status,
                &mut q,
                "<task-notification>done</task-notification>"
            ),
            None
        );
        assert_eq!(q.len(), 1);
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["outbox-1".to_string()]
        );
        assert!(status.borrow().delivery_dispositions.is_empty());
    }

    /// `format_input` appends `\r` to short input; the CLI records the text
    /// without it. Trimmed comparison is what makes the two meet.
    #[test]
    fn text_match_ignores_submission_whitespace() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(
            &status,
            &mut q,
            Some("outbox-1".to_string()),
            "Revert that\r",
        );

        assert_eq!(
            take_delivery_by_text(&status, &mut q, "Revert that"),
            Some(Some("outbox-1".to_string()))
        );
        assert!(q.is_empty());
    }

    /// An untagged absorbed entry (a runtime nudge, `/compact`) is removed so
    /// the next `Start` pops the right slot, and reports nothing: there is no
    /// outbox row behind it to acknowledge.
    #[test]
    fn absorbed_untagged_entry_is_removed_without_a_disposition() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, None, "/compact");
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "Revert that");

        assert_eq!(
            take_delivery_by_text(&status, &mut q, "/compact"),
            Some(None)
        );
        assert_eq!(q.len(), 1);
        assert!(status.borrow().delivery_dispositions.is_empty());

        // The outbox entry is now the front, so its own Start still resolves.
        assert_eq!(
            pop_delivery_start(&status, &mut q, None),
            Some("outbox-1".to_string())
        );
    }

    /// Two identical texts queued back to back resolve oldest-first, matching
    /// the order the CLI absorbs them in.
    #[test]
    fn identical_texts_resolve_in_fifo_order() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("first".to_string()), "continue");
        push_delivery_entry(&status, &mut q, Some("second".to_string()), "continue");

        assert_eq!(
            take_delivery_by_text(&status, &mut q, "continue"),
            Some(Some("first".to_string()))
        );
        assert_eq!(
            take_delivery_by_text(&status, &mut q, "continue"),
            Some(Some("second".to_string()))
        );
        assert!(q.is_empty());
    }

    /// Absorbed and reaped are the same two dispositions the control plane
    /// already knows how to apply, and an absorbed entry can no longer be
    /// reaped: it left the queue when it was consumed.
    #[test]
    fn absorbed_entry_is_not_reaped_at_idle() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("outbox-1".to_string()), "Revert that");
        take_delivery_by_text(&status, &mut q, "Revert that");

        assert!(
            reap_orphaned_deliveries(&status, &mut q).is_empty(),
            "the reap that produces the duplicate must find nothing left"
        );
    }

    /// The screen reads `Idle` during a long generation gap — no spinner, no
    /// output — while the session log says the turn is still running. A frame
    /// carrying a delivery id must report `Working` for it: the control plane
    /// reads the id off a `working` frame and nowhere else, and by the time it
    /// discards one the queue entry is gone, so nothing reaps it afterwards.
    #[test]
    fn idle_screen_reports_working_on_a_delivery_frame() {
        assert_eq!(
            deliverable_state(AgentState::Idle),
            Some(AgentState::Working(None))
        );
        assert_eq!(
            deliverable_state(AgentState::Working(Some(WorkingActivity::ToolCall(
                "Bash".into()
            )))),
            Some(AgentState::Working(Some(WorkingActivity::ToolCall(
                "Bash".into()
            )))),
            "a real activity is reported as it is, not flattened"
        );
    }

    /// A state that is neither Working nor Idle carries no id at all. Those
    /// states are real, and overwriting one to force an acknowledgement
    /// through would trade a stuck row for a lie about the agent — so the
    /// absorption arm declines to consume and leaves the entry to the reap.
    #[test]
    fn a_real_error_state_carries_no_delivery_id() {
        assert_eq!(
            deliverable_state(AgentState::Errored(AgentError::kind_only(
                AgentErrorKind::QuotaExceeded(None)
            ))),
            None
        );
        assert_eq!(deliverable_state(AgentState::Starting), None);
    }

    /// The same correction on a `Start` frame, and only when the frame opens a
    /// turn (a tagged pop or a fresh epoch): a Start that opens nothing reports
    /// the screen as it is.
    #[test]
    fn start_frame_corrects_idle_only_when_it_opens_a_turn() {
        assert_eq!(
            state_for_delivery_frame(AgentState::Idle, true),
            AgentState::Working(None)
        );
        assert_eq!(
            state_for_delivery_frame(AgentState::Idle, false),
            AgentState::Idle
        );
        assert_eq!(
            state_for_delivery_frame(
                AgentState::Errored(AgentError::kind_only(AgentErrorKind::Network)),
                true
            ),
            AgentState::Errored(AgentError::kind_only(AgentErrorKind::Network)),
            "a refused state is still reported honestly on a Start"
        );
    }

    /// The disposition ring is bounded — old entries fall off the front
    /// rather than growing the `ActiveAgents` snapshot without limit.
    #[test]
    fn disposition_ring_is_bounded() {
        let (status, _rx) = tokio::sync::watch::channel(fresh_record());
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        for i in 0..(MAX_DELIVERY_DISPOSITIONS + 5) {
            push_delivery_entry(&status, &mut q, Some(format!("d{i}")), &format!("text {i}"));
            pop_delivery_start(&status, &mut q, None);
        }
        let rec = status.borrow();
        assert_eq!(rec.delivery_dispositions.len(), MAX_DELIVERY_DISPOSITIONS);
        // Oldest entries evicted first (FIFO ring), newest retained.
        assert_eq!(
            rec.delivery_dispositions.last().unwrap().id,
            format!("d{}", MAX_DELIVERY_DISPOSITIONS + 4)
        );
    }

    /// A fresh `AgentRecord` — what every real spawn/respawn constructs —
    /// always starts with empty correlation state, independent of any other
    /// record that happens to exist. Mirrors `turn_epoch: None,
    /// last_turn_epoch: 0` already being fresh-per-spawn by the same
    /// construction pattern.
    #[test]
    fn fresh_record_has_empty_correlation_state() {
        let a = fresh_record();
        assert!(a.pending_delivery_ids.is_empty());
        assert!(a.delivery_dispositions.is_empty());

        // A prior incarnation's state existing elsewhere must not leak in.
        let (status, _rx) = tokio::sync::watch::channel(a);
        let mut q: VecDeque<DeliveryEntry> = VecDeque::new();
        push_delivery_entry(&status, &mut q, Some("gen1".to_string()), "gen1 text");
        assert_eq!(
            status.borrow().pending_delivery_ids,
            vec!["gen1".to_string()]
        );

        let b = fresh_record();
        assert!(b.pending_delivery_ids.is_empty());
        assert!(b.delivery_dispositions.is_empty());
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stop_with_session_tailer_publishes_terminal_under_saturated_git() {
        use super::{run_supervisor_with_git, GitExecution, SupervisorMsg};
        use crate::adapter::{
            AdapterCapabilities, InterruptMethod, PromptPattern, ScreenParser, SessionTailer,
            StopMethod,
        };
        use crate::types::{McpConfig, Result, Signal, SpawnConfig};
        use std::path::Path;
        use std::sync::Arc;

        let limit = 4;
        let _executors = crate::blocking::isolate_test_executors(limit, 4);
        struct TailerAdapter;
        #[async_trait::async_trait]
        impl Adapter for TailerAdapter {
            fn name(&self) -> &str {
                "mock-with-session"
            }
            fn capabilities(&self) -> AdapterCapabilities {
                MockAdapter.capabilities()
            }
            async fn configure_mcp(&self, dir: &Path, config: &McpConfig) -> Result<()> {
                MockAdapter.configure_mcp(dir, config).await
            }
            fn build_command(
                &self,
                config: &SpawnConfig,
                dir: &Path,
                session: Option<&str>,
            ) -> (String, Vec<String>) {
                MockAdapter.build_command(config, dir, session)
            }
            fn prompt_patterns(&self) -> Vec<PromptPattern> {
                MockAdapter.prompt_patterns()
            }
            fn format_input(&self, text: &str) -> String {
                MockAdapter.format_input(text)
            }
            fn interrupt_method(&self) -> InterruptMethod {
                MockAdapter.interrupt_method()
            }
            fn stop_method(&self) -> StopMethod {
                MockAdapter.stop_method()
            }
            fn screen_parser(&self) -> Box<dyn ScreenParser> {
                MockAdapter.screen_parser()
            }
            fn create_session_tailer(
                &self,
                dir: &Path,
                _: Option<&str>,
            ) -> Option<Box<dyn SessionTailer>> {
                Some(Box::new(
                    crate::adapter::claude_jsonl::ClaudeJsonlTailer::from_test_file(
                        dir.join("session.jsonl"),
                    ),
                ))
            }
        }
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("session.jsonl"), "").unwrap();
        let sender = crate::engine::SignalSender::new(256);
        sender.install_durable_store(Arc::new(
            crate::ws_client::DurableSignalStore::open(
                &root.path().join("outbox"),
                "01TEST00000000000000000000",
            )
            .await
            .unwrap(),
        ));
        let mut signals = sender.subscribe();
        let id = AgentId::new("stop-with-session");
        let incarnation = uuid::Uuid::new_v4();
        let mut record = fresh_record();
        record.id = id.clone();
        record.execution_generation = Some(1);
        record.spawn_incarnation_id = Some(incarnation);
        let (status, _) = tokio::sync::watch::channel(record);
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let adapter: Arc<dyn Adapter> = Arc::new(TailerAdapter);
        let (program, args) = adapter.build_command(&SpawnConfig::default(), root.path(), None);
        let (session, output) =
            crate::pty::PtySession::spawn(&program, &args, Some(root.path()), &[])
                .await
                .unwrap();
        let pid = session.child.id().unwrap();
        let claim = crate::mcp_proxy::McpProxyClaim::capture(
            Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
            id.clone(),
        )
        .await;
        let handle = tokio::spawn(run_supervisor_with_git(
            id.clone(),
            Some(1),
            Some(incarnation),
            adapter,
            session,
            output,
            rx,
            sender,
            status,
            Duration::from_secs(3600),
            StallPolicy::default(),
            None,
            false,
            None,
            None,
            None,
            root.path().to_path_buf(),
            None,
            None,
            claim,
            crate::docker::DockerClaim::none(),
            GitExecution::default(),
        ));
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                if matches!(
                    signals.recv().await.unwrap(),
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                ) {
                    break;
                }
            }
        })
        .await
        .unwrap();
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let watchdog_gate = gate.clone();
        let watchdog = std::thread::spawn(move || {
            let completed_while_held = done_rx.recv_timeout(Duration::from_secs(60)).is_ok();
            watchdog_gate.release();
            completed_while_held
        });
        let mut jobs = Vec::new();
        for _ in 0..limit {
            let gate = gate.clone();
            jobs.push(tokio::spawn(async move {
                crate::blocking::run_blocking(move || gate.wait())
                    .await
                    .unwrap();
            }));
        }
        tokio::time::timeout(Duration::from_secs(60), gate.wait_for_entries(limit))
            .await
            .expect("tailer stop test did not occupy every isolated git permit");
        tx.send(SupervisorMsg::Stop { reason: None }).unwrap();
        tokio::time::timeout(Duration::from_secs(60), async {
            handle.await.unwrap();
            loop {
                if matches!(signals.recv().await.unwrap(), Signal::AgentExited { agent_id: ref exited, .. } if exited == &id) { break; }
            }
            while crate::engine::process_tree::process_is_running(pid) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("supervisor, terminal signal and child exit must finish while git is held");
        let _ = done_tx.send(());
        let completed_while_held = watchdog.join().unwrap();
        for job in jobs {
            job.await.unwrap();
        }
        assert!(
            completed_while_held,
            "tailer shutdown, AgentExited and child exit waited for git capacity"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn git_poll_and_durable_publication_keep_pty_responsive() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        use super::{run_supervisor_with_git, GitExecution, SupervisorMsg};
        use crate::blocking::{BlockingExecutor, DelayGate};
        use crate::types::Signal;
        use base64::Engine;
        use std::sync::Arc;

        const COUNT: usize = 4;
        let executor = BlockingExecutor::new(COUNT);
        let root = tempfile::tempdir().unwrap();
        let sender = crate::engine::SignalSender::new(4096);
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(root.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        sender.install_durable_store(store);
        let mut observations = sender.subscribe();
        let gate = Arc::new(DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let mut commands = Vec::new();
        let mut handles = Vec::new();
        let mut workdirs = Vec::new();

        // The watchdog's deadlines keep advancing even if both tokio workers
        // are blocked by an inline git poll. It always releases the gate.
        let (commands_tx, commands_rx) =
            std::sync::mpsc::channel::<Vec<tokio::sync::mpsc::UnboundedSender<SupervisorMsg>>>();
        let (echo_tx, echo_rx) = std::sync::mpsc::channel();
        let (result_tx, result_rx) = tokio::sync::oneshot::channel();
        let watchdog_gate = gate.clone();
        let watchdog = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(60);
            let Ok(watchdog_commands) =
                commands_rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            else {
                watchdog_gate.release();
                let _ = result_tx.send((false, false, std::collections::HashSet::<usize>::new()));
                return;
            };
            while watchdog_gate.entered() < COUNT && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            let all_permits_held = watchdog_gate.entered() >= COUNT;
            for (index, tx) in watchdog_commands.iter().enumerate() {
                let _ = tx.send(SupervisorMsg::Input {
                    text: format!("latency-probe-{index}"),
                    triggering_event_id: None,
                    delivery_attempt_id: None,
                });
            }
            let mut seen = std::collections::HashSet::new();
            while seen.len() < COUNT {
                match echo_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(index) => {
                        seen.insert(index);
                    }
                    Err(_) => break,
                }
            }
            let responsive = seen.len() == COUNT;
            watchdog_gate.release();
            let _ = result_tx.send((all_permits_held, responsive, seen));
        });

        for index in 0..COUNT {
            let dir = tempfile::tempdir().unwrap();
            // Repository setup precedes each supervisor.
            let repo = git2::Repository::init(dir.path()).unwrap();
            let tree = repo
                .find_tree(repo.index().unwrap().write_tree().unwrap())
                .unwrap();
            let signature = git2::Signature::now("test", "test@example.com").unwrap();
            repo.commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
                .unwrap();
            let branch = repo.head().unwrap().shorthand().unwrap().to_owned();
            drop(tree);
            drop(repo);

            let id = AgentId::new(format!("starvation-{index}"));
            let incarnation = uuid::Uuid::new_v4();
            let mut record = fresh_record();
            record.id = id.clone();
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(incarnation);
            record.state = AgentState::Starting;
            record.worktree_name = Some(branch.clone());
            record.worktree_path = Some(dir.path().to_path_buf());
            let (status, _) = tokio::sync::watch::channel(record);
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            let adapter: Arc<dyn Adapter> = Arc::new(MockAdapter);
            let cfg = crate::types::SpawnConfig::default();
            let (program, args) = adapter.build_command(&cfg, dir.path(), None);
            let (session, output) =
                crate::pty::PtySession::spawn(&program, &args, Some(dir.path()), &[])
                    .await
                    .unwrap();
            let claim = crate::mcp_proxy::McpProxyClaim::capture(
                Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
                id.clone(),
            )
            .await;
            tx.send(SupervisorMsg::PtyStreamAdd("watchdog".into()))
                .unwrap();
            handles.push(tokio::spawn(run_supervisor_with_git(
                id,
                Some(1),
                Some(incarnation),
                adapter,
                session,
                output,
                rx,
                sender.clone(),
                status,
                Duration::from_secs(3600),
                StallPolicy::default(),
                Some(dir.path().to_path_buf()),
                true,
                Some(branch),
                None,
                None,
                dir.path().to_path_buf(),
                None,
                None,
                claim,
                crate::docker::DockerClaim::none(),
                GitExecution {
                    executor: executor.clone(),
                    poll_gate: Some(gate.clone()),
                    ..GitExecution::default()
                },
            )));
            commands.push(tx);
            workdirs.push(dir);
        }

        commands_tx.send(commands.clone()).unwrap();
        let observer = tokio::spawn(async move {
            let mut persisted_inputs = std::collections::HashSet::new();
            let mut echoed = std::collections::HashSet::new();
            let mut output = std::collections::HashMap::<AgentId, String>::new();
            loop {
                let signal = observations.recv().await.unwrap();
                match signal {
                    Signal::PtyOutput { agent_id, data, .. } => {
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .unwrap();
                        let text = output.entry(agent_id.clone()).or_default();
                        text.push_str(&String::from_utf8_lossy(&bytes));
                        for index in 0..COUNT {
                            if agent_id == AgentId::new(format!("starvation-{index}"))
                                && text.contains(&format!("latency-probe-{index}"))
                            {
                                echoed.insert(index);
                                let _ = echo_tx.send(index);
                            }
                        }
                    }
                    Signal::InputSent { agent_id, .. } => {
                        persisted_inputs.insert(agent_id);
                    }
                    _ => {}
                }
                if persisted_inputs.len() == COUNT && echoed.len() == COUNT {
                    return;
                }
            }
        });
        let (held, responsive, seen) = result_rx.await.unwrap();
        watchdog.join().unwrap();
        // Durable publication must drain after the executor permits are freed.
        let persisted = tokio::time::timeout(Duration::from_secs(60), observer).await;
        for tx in commands {
            let _ = tx.send(SupervisorMsg::Stop { reason: None });
        }
        for handle in handles {
            tokio::time::timeout(Duration::from_secs(60), handle)
                .await
                .unwrap()
                .unwrap();
        }
        assert!(held, "git jobs did not hold every executor permit");
        assert!(
            responsive,
            "PTY echoes waited for git permit release: {seen:?}"
        );
        persisted.unwrap().unwrap();
    }

    // ------------------------------------------------------------------
    // submit_result repository flush.
    // ------------------------------------------------------------------

    struct FlushHarness {
        dir: tempfile::TempDir,
        flush: tokio::sync::mpsc::UnboundedSender<super::RepositoryFlushReply>,
        commands: tokio::sync::mpsc::UnboundedSender<super::SupervisorMsg>,
        join: tokio::task::JoinHandle<()>,
        /// Polls left to fail; see `WorktreeMonitor::set_poll_faults`.
        poll_faults: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }

    impl FlushHarness {
        async fn spawn(
            id: &AgentId,
            sender: crate::engine::SignalSender,
            poll_gate: Option<std::sync::Arc<crate::blocking::DelayGate>>,
        ) -> Self {
            Self::spawn_with_base(id, sender, poll_gate, None).await
        }

        async fn spawn_with_base(
            id: &AgentId,
            sender: crate::engine::SignalSender,
            poll_gate: Option<std::sync::Arc<crate::blocking::DelayGate>>,
            parent_branch: Option<String>,
        ) -> Self {
            use std::sync::Arc;
            let dir = tempfile::tempdir().unwrap();
            let repo = git2::Repository::init(dir.path()).unwrap();
            let tree = repo
                .find_tree(repo.index().unwrap().write_tree().unwrap())
                .unwrap();
            let signature = git2::Signature::now("test", "test@example.com").unwrap();
            repo.commit(Some("HEAD"), &signature, &signature, "initial", &tree, &[])
                .unwrap();
            let branch = repo.head().unwrap().shorthand().unwrap().to_owned();
            drop(tree);
            drop(repo);

            let incarnation = uuid::Uuid::new_v4();
            let mut record = fresh_record();
            record.id = id.clone();
            record.execution_generation = Some(1);
            record.spawn_incarnation_id = Some(incarnation);
            record.state = AgentState::Starting;
            record.worktree_name = Some(branch.clone());
            record.worktree_path = Some(dir.path().to_path_buf());
            let (status, _) = tokio::sync::watch::channel(record);
            let (commands, rx) = tokio::sync::mpsc::unbounded_channel();
            let (flush, flush_rx) = tokio::sync::mpsc::unbounded_channel();
            let poll_faults = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let adapter: Arc<dyn Adapter> = Arc::new(MockAdapter);
            let (program, args) =
                adapter.build_command(&crate::types::SpawnConfig::default(), dir.path(), None);
            let (session, output) =
                crate::pty::PtySession::spawn(&program, &args, Some(dir.path()), &[])
                    .await
                    .unwrap();
            let claim = crate::mcp_proxy::McpProxyClaim::capture(
                Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
                id.clone(),
            )
            .await;
            let join = tokio::spawn(super::run_supervisor_with_git(
                id.clone(),
                Some(1),
                Some(incarnation),
                adapter,
                session,
                output,
                rx,
                sender,
                status,
                Duration::from_secs(3600),
                StallPolicy::default(),
                Some(dir.path().to_path_buf()),
                true,
                Some(branch),
                parent_branch,
                None,
                dir.path().to_path_buf(),
                None,
                None,
                claim,
                crate::docker::DockerClaim::none(),
                super::GitExecution {
                    flush_rx: Some(flush_rx),
                    poll_gate,
                    poll_faults: Some(poll_faults.clone()),
                    ..super::GitExecution::default()
                },
            ));
            Self {
                dir,
                flush,
                commands,
                join,
                poll_faults,
            }
        }

        fn request(&self) -> tokio::sync::oneshot::Receiver<Option<u64>> {
            self.request_with_progress().0
        }

        fn request_with_progress(
            &self,
        ) -> (
            tokio::sync::oneshot::Receiver<Option<u64>>,
            std::sync::Arc<super::FlushProgress>,
        ) {
            let (reply, answer) = tokio::sync::oneshot::channel();
            let (reply, progress) = super::RepositoryFlushReply::new(reply);
            self.flush.send(reply).unwrap();
            (answer, progress)
        }

        fn commit(&self, name: &str) -> String {
            let repo = git2::Repository::open(self.dir.path()).unwrap();
            std::fs::write(self.dir.path().join(name), name).unwrap();
            let mut index = repo.index().unwrap();
            index.add_path(std::path::Path::new(name)).unwrap();
            index.write().unwrap();
            let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
            let parent = repo.head().unwrap().peel_to_commit().unwrap();
            let signature = git2::Signature::now("test", "test@example.com").unwrap();
            repo.commit(
                Some("HEAD"),
                &signature,
                &signature,
                name,
                &tree,
                &[&parent],
            )
            .unwrap()
            .to_string()
        }

        async fn stop(self) {
            let _ = self
                .commands
                .send(super::SupervisorMsg::Stop { reason: None });
            tokio::time::timeout(Duration::from_secs(10), self.join)
                .await
                .unwrap()
                .unwrap();
        }
    }

    #[test]
    fn git_divergence_reports_ahead_then_behind() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .current_dir(dir.path())
                .args([
                    "-c",
                    "user.name=test",
                    "-c",
                    "user.email=t@t.c",
                    "-c",
                    "commit.gpgsign=false"
                ])
                .args(args)
                .output()
                .unwrap()
                .status
                .success());
        };
        git(&["init", "-b", "work"]);
        git(&["commit", "--allow-empty", "-m", "shared"]);
        git(&["switch", "-c", "base"]);
        git(&["commit", "--allow-empty", "-m", "base only"]);
        git(&["switch", "work"]);
        for msg in ["first", "second"] {
            git(&["commit", "--allow-empty", "-m", msg]);
        }
        assert_eq!(super::git_divergence(dir.path(), "base"), Some((2, 1)));
        assert_eq!(super::git_divergence(dir.path(), "missing"), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn eligible_supervisor_emits_repo_fetch_due_without_a_retained_credential() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        let sender = crate::engine::SignalSender::new(256);
        let mut signals = sender.subscribe();
        let id = AgentId::new("fetch-hint");
        let harness = FlushHarness::spawn_with_base(&id, sender, None, Some("main".into())).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let crate::types::Signal::RepoFetchDue {
                    agent_id,
                    execution_generation,
                    spawn_incarnation_id,
                } = signals.recv().await.unwrap()
                {
                    assert_eq!(agent_id, id);
                    assert_eq!(execution_generation, 1);
                    assert_ne!(spawn_incarnation_id, uuid::Uuid::nil());
                    break;
                }
            }
        })
        .await
        .unwrap();
        harness.stop().await;
    }

    #[tokio::test]
    async fn git_tick_restarts_after_a_hung_command_is_killed() {
        use crate::timing::DeadlineCommand;
        const COMMAND_DEADLINE: Duration = Duration::from_millis(200);
        const TEST_TICK: Duration = Duration::from_millis(1);
        const HANG_GUARD: Duration = Duration::from_secs(10);
        let executor = crate::blocking::BlockingExecutor::new(1);
        let mut tick = tokio::time::interval(TEST_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut jobs = tokio::task::JoinSet::new();
        let mut admitted = 0;
        let mut completed = 0;
        tokio::time::timeout(HANG_GUARD, async {
            while completed < 2 {
                tokio::select! {
                    _ = tick.tick(), if jobs.is_empty() => {
                        let attempt = admitted;
                        admitted += 1;
                        let executor = executor.clone();
                        jobs.spawn(async move {
                            let result = crate::timing::with_overrun_diagnostic(
                                "supervisor git observation", "deadline-test",
                                super::MONITOR_OBSERVATION_OVERRUN,
                                executor.run(move || {
                                    let mut git = crate::sandbox::git_command();
                                    if attempt == 0 {
                                        git.args(["-c", "alias.monitor-stall=!sleep 60", "monitor-stall"]);
                                    } else { git.arg("--version"); }
                                    git.deadline_output(COMMAND_DEADLINE)
                                }),
                            ).await.unwrap();
                            (attempt, result)
                        });
                    },
                    result = jobs.join_next(), if !jobs.is_empty() => {
                        let (attempt, result) = result.unwrap().unwrap();
                        if attempt == 0 {
                            assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
                        } else {
                            let output = result.unwrap();
                            assert!(output.status.success());
                            assert!(output.stdout.starts_with(b"git version"));
                        }
                        completed += 1;
                    }
                }
            }
        }).await.expect("git observation did not release its guard after child termination");
        assert_eq!(admitted, 2);
    }

    /// One exported log record's attributes as key/value pairs.
    type ExportedRecord = Vec<(String, String)>;

    /// Exports log records' attributes into a shared list.
    #[derive(Debug, Clone, Default)]
    struct ExportedLogs(std::sync::Arc<std::sync::Mutex<Vec<ExportedRecord>>>);
    impl opentelemetry_sdk::logs::LogExporter for ExportedLogs {
        async fn export(
            &self,
            batch: opentelemetry_sdk::logs::LogBatch<'_>,
        ) -> opentelemetry_sdk::error::OTelSdkResult {
            for (record, _) in batch.iter() {
                let attributes = record
                    .attributes_iter()
                    .map(|(key, value)| (key.to_string(), format!("{value:?}")))
                    .collect();
                self.0.lock().unwrap().push(attributes);
            }
            Ok(())
        }
    }

    /// The bridge exports event fields, never the enclosing `agent` span's,
    /// so the observation warning carries the agent id as its own attribute.
    #[test]
    fn slow_observation_warning_exports_its_agent_id() {
        use tracing_subscriber::layer::SubscriberExt;
        let exported = ExportedLogs::default();
        let provider = opentelemetry_sdk::logs::SdkLoggerProvider::builder()
            .with_simple_exporter(exported.clone())
            .build();
        let subscriber = tracing_subscriber::registry().with(
            opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge::new(&provider),
        );
        tracing::subscriber::with_default(subscriber, || {
            let _agent = tracing::info_span!("agent", agent_id = "span-only").entered();
            super::warn_if_observation_slow(
                &AgentId::new("agent-1"),
                Duration::from_secs(2),
                &super::ObservationPhases::default(),
                &crate::blocking::JobTiming::default(),
                1,
            );
        });
        let records = exported.0.lock().unwrap().clone();
        assert_eq!(records.len(), 1, "{records:?}");
        let agent = records[0].iter().find(|(key, _)| key == "agent_id");
        assert!(
            agent.is_some_and(|(_, value)| value.contains("agent-1")),
            "{records:?}"
        );
        assert!(
            records[0].iter().any(|(key, _)| key == "snapshot_ms"),
            "the snapshot change key is its own phase: {records:?}"
        );
    }

    fn is_commit_entry(json: &str, sha: &str) -> bool {
        json.contains("\"CommitDetected\"") && json.contains(sha)
    }

    /// The flush answer is an ordinal every signal of a post-request
    /// observation sits below, so the commit made before the request is
    /// already on disk under it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn repository_flush_answers_after_the_commit_is_persisted() {
        let outbox = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open(outbox.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let sender = crate::engine::SignalSender::new(4096);
        sender.install_durable_store(store.clone());
        let harness = FlushHarness::spawn(&AgentId::new("flush-persisted"), sender, None).await;

        // Baseline: an observation has recorded the initial HEAD.
        harness.request().await.unwrap();
        let sha = harness.commit("committed.txt");
        let (answer, progress) = harness.request_with_progress();
        let through = answer.await.unwrap().expect("durable store installed");
        let stamps = [
            &progress.observation_started,
            &progress.observation_finished,
            &progress.barrier_reached,
        ]
        .map(|stamp| *stamp.get().expect("every stage is stamped"));
        assert!(
            stamps.is_sorted(),
            "observation start, observation end and barrier in order: {stamps:?}"
        );

        let mut found = false;
        while let Some(pending) = store.pending().await.unwrap() {
            if pending.ordinal >= through {
                break;
            }
            found |= is_commit_entry(&pending.json, &sha);
            assert!(store
                .acknowledge(&pending, pending.signal_id)
                .await
                .unwrap());
        }
        assert!(
            found,
            "CommitDetected for {sha} is not persisted below {through}"
        );
        harness.stop().await;
    }

    /// A failed commit poll reports nothing and keeps its cursor, so a flush
    /// that rode it waits for the observation that sends the commit.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn repository_flush_after_a_failed_commit_poll_waits_for_the_commit() {
        use std::sync::atomic::Ordering;
        let outbox = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open(outbox.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let sender = crate::engine::SignalSender::new(4096);
        sender.install_durable_store(store.clone());
        let harness = FlushHarness::spawn(&AgentId::new("flush-poll-failed"), sender, None).await;
        harness.request().await.unwrap();

        harness.poll_faults.store(usize::MAX, Ordering::SeqCst);
        let sha = harness.commit("retried.txt");
        let (answer, progress) = harness.request_with_progress();
        tokio::time::timeout(Duration::from_secs(30), async {
            while progress.observation_finished.get().is_none() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the request rode a failing observation");
        harness.poll_faults.store(0, Ordering::SeqCst);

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
            found |= is_commit_entry(&pending.json, &sha);
            assert!(store
                .acknowledge(&pending, pending.signal_id)
                .await
                .unwrap());
        }
        assert!(
            found,
            "CommitDetected for {sha} is not persisted below {through}"
        );
        harness.stop().await;
    }

    /// An observation already running when the request arrives may have read
    /// HEAD before the commit, so the answer waits for the next one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn repository_flush_during_an_observation_waits_for_the_next_one() {
        let _executors = crate::blocking::isolate_test_executors(4, 4);
        use std::sync::Arc;
        let gate = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());
        let harness = FlushHarness::spawn(
            &AgentId::new("flush-in-flight"),
            crate::engine::SignalSender::new(4096),
            Some(gate.clone()),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(10), async {
            while gate.entered() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();

        let answer = harness.request();
        gate.release();
        let through = tokio::time::timeout(Duration::from_secs(10), answer)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(through, None, "no durable store installed");
        assert!(
            gate.entered() >= 2,
            "answered by the observation that was in flight when the request arrived"
        );
        harness.stop().await;
    }

    /// `flush_repository_signals` resolves only after the commit entry is
    /// both persisted and acknowledged by the control plane.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn flush_repository_signals_waits_for_persistence_then_ack() {
        use std::sync::Arc;
        let disk = tempfile::tempdir().unwrap();
        let engine = Arc::new(crate::engine::RuntimeEngine::new());
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(disk.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        let id = AgentId::new("flush-engine");
        let poll_gate = Arc::new(crate::blocking::DelayGate::default());
        poll_gate.release();
        let harness =
            FlushHarness::spawn(&id, engine.signal_tx.clone(), Some(poll_gate.clone())).await;
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let (_status_tx, status_rx) = tokio::sync::watch::channel(fresh_record());
        engine.agents.write().await.insert(
            id.clone(),
            super::SupervisorHandle {
                repo_binding: None,
                workspace_root: None,
                store_marker: None,
                tx,
                status_rx,
                repo_root: None,
                worktree_path: None,
                worktree_relative: None,
                cleanup_required: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                playwright_cache_dir: None,
                artifacts_dir: None,
                agent_root: None,
                join: tokio::spawn(async {}),
                live_facts: Arc::new(super::LiveSessionFacts::default()),
                completion: crate::engine::TerminalCompletion::pending(),
                repository_flush: Some(harness.flush.clone()),
            },
        );

        harness.request().await.unwrap();
        let sha = harness.commit("acked.txt");

        let writer = Arc::new(crate::blocking::DelayGate::default());
        let _release = crate::blocking::ReleaseGateOnDrop(writer.clone());
        let paused = tokio::spawn({
            let store = store.clone();
            let writer = writer.clone();
            async move { store.pause_writer_for_test(writer).await }
        });
        while writer.entered() == 0 {
            tokio::task::yield_now().await;
        }

        let observed = poll_gate.entered();
        let flush = tokio::spawn({
            let engine = engine.clone();
            let id = id.clone();
            async move {
                engine
                    .flush_repository_signals(&id, Duration::from_secs(30))
                    .await
            }
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            while poll_gate.entered() == observed {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        assert!(
            !flush.is_finished(),
            "resolved while the outbox writer was paused"
        );

        writer.release();
        paused.await.unwrap();
        let mut acked_commit = false;
        tokio::time::timeout(Duration::from_secs(10), async {
            while !flush.is_finished() {
                let Some(pending) = store.pending().await.unwrap() else {
                    tokio::task::yield_now().await;
                    continue;
                };
                if !acked_commit && is_commit_entry(&pending.json, &sha) {
                    for _ in 0..32 {
                        tokio::task::yield_now().await;
                    }
                    assert!(
                        !flush.is_finished(),
                        "resolved before the commit entry was acknowledged"
                    );
                    acked_commit = true;
                }
                assert!(store
                    .acknowledge(&pending, pending.signal_id)
                    .await
                    .unwrap());
            }
        })
        .await
        .unwrap();
        assert!(
            acked_commit,
            "CommitDetected for {sha} never reached the outbox"
        );
        assert!(flush.await.unwrap(), "flush timed out");
        harness.stop().await;
    }

    /// Latency summary for the load gate.
    fn summarize(name: &str, samples: &mut [Duration]) -> Duration {
        samples.sort_unstable();
        let at = |q: f64| {
            samples
                .get(((samples.len() as f64 - 1.0) * q).round() as usize)
                .copied()
                .unwrap_or_default()
        };
        let max = samples.last().copied().unwrap_or_default();
        println!(
            "{name}: n={} p50={:?} p99={:?} max={max:?}",
            samples.len(),
            at(0.5),
            at(0.99)
        );
        max
    }

    /// Load gate for runtime git spawns: 20 git-backed agents in a process
    /// with ~1 GB resident and ~70 threads, on the default four-job git lane.
    /// Every supervisor observes on its real 5 s tick. Each agent also commits
    /// and runs the `submit_result` flush (post-request observation, barrier,
    /// durable ack) every 5 s, and probes `WorktreeStatus` through
    /// `handle_command` every 5 s. The app sends that probe only on todo,
    /// blocker and submit calls, so both rates sit far above production. With
    /// `UNC_SANDBOX_HELPER` naming a built `unc`, git starts through the exec
    /// helper and the bounds hold: every flush confirmed under 5 s with its
    /// commit's `CommitDetected` already acknowledged, and every
    /// `WorktreeStatus` under 4 s with a HEAD and an assigned branch head,
    /// against the 10 s / 5 s production timeouts. A helper whose git never
    /// runs (`UNC_SANDBOX_HELPER=/bin/false`) fails it. Without a helper git
    /// forks the process and the run only reports.
    ///
    /// `cargo build --release --bin unc && UNC_SANDBOX_HELPER=$PWD/../target/release/unc
    /// cargo test --release --lib loaded_flush_and_worktree_status -- --ignored --nocapture`
    #[ignore = "load gate, run by hand in release"]
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn loaded_flush_and_worktree_status_stay_under_timeouts() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Mutex};
        const AGENTS: usize = 20;
        const RUN: Duration = Duration::from_secs(60);
        // Pause between one agent's flushes and between its probes.
        const CYCLE: Duration = Duration::from_secs(5);

        if std::env::var_os("UNC_LOAD_GATE_LOG").is_some() {
            let _ = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::WARN)
                .with_writer(std::io::stdout)
                .try_init();
        }
        let helper = std::env::var_os("UNC_SANDBOX_HELPER").map(std::path::PathBuf::from);
        crate::sandbox::exec_helper::set_helper(helper.clone());
        // The sandbox tree sits beside the test binary, not under /tmp, as
        // the repos dir does on a runtime.
        let exe_dir = std::env::current_exe().unwrap();
        let root = tempfile::tempdir_in(exe_dir.parent().unwrap()).unwrap();
        let home = std::fs::canonicalize(root.path()).unwrap().join("home");
        let layout = crate::sandbox::Layout::prepare(&home.join("repos"), &home).unwrap();
        crate::sandbox::set(Some(Arc::new(crate::sandbox::Sandbox::new(layout))));

        let stop = Arc::new(AtomicBool::new(false));
        let ballast: Vec<Vec<u8>> = (0..512).map(|_| vec![1u8; 2 << 20]).collect();
        let mut threads = Vec::new();
        for _ in 0..50 {
            let stop = stop.clone();
            threads.push(std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }));
        }
        for _ in 0..4 {
            let stop = stop.clone();
            threads.push(std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    std::hint::black_box(vec![1u8; 4 << 20]);
                    std::thread::sleep(Duration::from_millis(1));
                }
            }));
        }

        let disk = tempfile::tempdir().unwrap();
        let engine = Arc::new(crate::engine::RuntimeEngine::new());
        let store = Arc::new(
            crate::ws_client::DurableSignalStore::open(disk.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        engine
            .install_durable_signal_store(store.clone())
            .await
            .unwrap();
        // The control plane: acknowledge every persisted signal in order and
        // keep the `CommitDetected` entries it acknowledged.
        let acked_commits = Arc::new(Mutex::new(Vec::<String>::new()));
        let acker = tokio::spawn({
            let store = store.clone();
            let stop = stop.clone();
            let acked_commits = acked_commits.clone();
            async move {
                while !stop.load(Ordering::Relaxed) {
                    match store.pending().await.unwrap() {
                        Some(pending) => {
                            if pending.json.contains("\"CommitDetected\"") {
                                acked_commits.lock().unwrap().push(pending.json.clone());
                            }
                            store
                                .acknowledge(&pending, pending.signal_id)
                                .await
                                .unwrap();
                        }
                        None => tokio::time::sleep(Duration::from_millis(5)).await,
                    }
                }
            }
        });

        let mut harnesses = Vec::new();
        for index in 0..AGENTS {
            let id = AgentId::new(format!("load-{index}"));
            let harness = FlushHarness::spawn_with_base(
                &id,
                engine.signal_tx.clone(),
                None,
                Some("base".into()),
            )
            .await;
            let repo = git2::Repository::open(harness.dir.path()).unwrap();
            let head = repo.head().unwrap();
            let branch = head.shorthand().unwrap().to_owned();
            repo.reference(
                "refs/remotes/origin/base",
                head.target().unwrap(),
                true,
                "load gate base",
            )
            .unwrap();
            let mut record = fresh_record();
            record.id = id.clone();
            record.worktree_name = Some(branch);
            let (_status_tx, status_rx) = tokio::sync::watch::channel(record);
            let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
            engine.agents.write().await.insert(
                id.clone(),
                super::SupervisorHandle {
                    repo_binding: None,
                    workspace_root: None,
                    store_marker: None,
                    tx,
                    status_rx,
                    repo_root: Some(harness.dir.path().to_path_buf()),
                    worktree_path: Some(harness.dir.path().to_path_buf()),
                    worktree_relative: None,
                    cleanup_required: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    playwright_cache_dir: None,
                    artifacts_dir: None,
                    agent_root: None,
                    join: tokio::spawn(async {}),
                    live_facts: Arc::new(super::LiveSessionFacts::default()),
                    completion: crate::engine::TerminalCompletion::pending(),
                    repository_flush: Some(harness.flush.clone()),
                },
            );
            harnesses.push((id, harness));
        }

        // Prime every monitor: the first observation records the initial HEAD,
        // so each timed commit below is new to it.
        for (id, _) in &harnesses {
            assert!(
                engine
                    .flush_repository_signals(id, Duration::from_secs(30))
                    .await,
                "priming flush for {id} refused"
            );
        }

        let flushes = Arc::new(Mutex::new(Vec::new()));
        let statuses = Arc::new(Mutex::new(Vec::new()));
        let refused = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        // A confirmed flush whose commit was never acknowledged, and a status
        // probe without a HEAD: both mean the git work did not happen.
        let unacked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let headless = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let is_sha = |value: &serde_json::Value| {
            value
                .as_str()
                .is_some_and(|sha| sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
        };
        let deadline = tokio::time::Instant::now() + RUN;
        let mut workers = Vec::new();
        for (index, (id, harness)) in harnesses.iter().enumerate() {
            let offset = Duration::from_millis(239 * index as u64);
            workers.push(tokio::spawn({
                let engine = engine.clone();
                let id = id.clone();
                let dir = harness.dir.path().to_path_buf();
                let flushes = flushes.clone();
                let refused = refused.clone();
                let unacked = unacked.clone();
                let acked_commits = acked_commits.clone();
                async move {
                    tokio::time::sleep(offset).await;
                    let mut round = 0;
                    while tokio::time::Instant::now() < deadline {
                        round += 1;
                        let name = format!("load-{round}.txt");
                        let dir = dir.clone();
                        let sha = tokio::task::spawn_blocking(move || {
                            let repo = git2::Repository::open(&dir).unwrap();
                            std::fs::write(dir.join(&name), &name).unwrap();
                            let mut index = repo.index().unwrap();
                            index.add_path(std::path::Path::new(&name)).unwrap();
                            index.write().unwrap();
                            let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
                            let parent = repo.head().unwrap().peel_to_commit().unwrap();
                            let signature =
                                git2::Signature::now("test", "test@example.com").unwrap();
                            repo.commit(
                                Some("HEAD"),
                                &signature,
                                &signature,
                                &name,
                                &tree,
                                &[&parent],
                            )
                            .unwrap()
                            .to_string()
                        })
                        .await
                        .unwrap();
                        let started = Instant::now();
                        let confirmed = engine
                            .flush_repository_signals(&id, Duration::from_secs(10))
                            .await;
                        flushes.lock().unwrap().push(started.elapsed());
                        if !confirmed {
                            refused.fetch_add(1, Ordering::Relaxed);
                        } else if !acked_commits
                            .lock()
                            .unwrap()
                            .iter()
                            .any(|json| is_commit_entry(json, &sha))
                        {
                            unacked.fetch_add(1, Ordering::Relaxed);
                        }
                        tokio::time::sleep(CYCLE).await;
                    }
                }
            }));
            workers.push(tokio::spawn({
                let engine = engine.clone();
                let id = id.clone();
                let statuses = statuses.clone();
                let headless = headless.clone();
                async move {
                    tokio::time::sleep(offset).await;
                    while tokio::time::Instant::now() < deadline {
                        let started = Instant::now();
                        let status = engine
                            .handle_command(crate::types::Command::WorktreeStatus {
                                agent_id: id.clone(),
                                expected_execution_generation: None,
                                expected_spawn_incarnation_id: None,
                                include_stream_barrier: false,
                                base_branch: None,
                            })
                            .await
                            .unwrap()
                            .unwrap_or_default();
                        statuses.lock().unwrap().push(started.elapsed());
                        if !is_sha(&status["head"]) || !is_sha(&status["assignedBranchHead"]) {
                            headless.fetch_add(1, Ordering::Relaxed);
                        }
                        tokio::time::sleep(CYCLE).await;
                    }
                }
            }));
        }
        for worker in workers {
            worker.await.unwrap();
        }

        println!(
            "load gate: {} agents, git via {}, {} refused flushes, {} confirmed without \
             their commit acked, {} WorktreeStatus without HEAD",
            AGENTS,
            helper
                .as_ref()
                .map_or("fork (pre_exec)".to_string(), |path| format!(
                    "helper {}",
                    path.display()
                )),
            refused.load(Ordering::Relaxed),
            unacked.load(Ordering::Relaxed),
            headless.load(Ordering::Relaxed)
        );
        let flush_max = summarize("flush", &mut flushes.lock().unwrap());
        let status_max = summarize("WorktreeStatus", &mut statuses.lock().unwrap());

        stop.store(true, Ordering::Relaxed);
        acker.await.unwrap();
        for (_, harness) in harnesses {
            harness.stop().await;
        }
        for thread in threads {
            thread.join().unwrap();
        }
        drop(ballast);
        crate::sandbox::set(None);
        crate::sandbox::exec_helper::set_helper(None);

        if helper.is_some() {
            assert_eq!(refused.load(Ordering::Relaxed), 0, "a flush was refused");
            assert_eq!(
                unacked.load(Ordering::Relaxed),
                0,
                "a flush confirmed before its commit was acknowledged"
            );
            assert_eq!(
                headless.load(Ordering::Relaxed),
                0,
                "WorktreeStatus answered without a HEAD"
            );
            assert!(
                flush_max < Duration::from_secs(5),
                "flush max {flush_max:?}"
            );
            assert!(
                status_max < Duration::from_secs(4),
                "WorktreeStatus max {status_max:?}"
            );
        }
    }
}

#[cfg(test)]
mod claude_mcp_barrier_tests {
    use super::*;
    use crate::adapter::{ClaudeAdapter, MockAdapter};
    use crate::mcp_proxy::{
        catalog::tests::{config, AppStub},
        McpProxy,
    };
    use serde_json::json;
    use std::sync::atomic::AtomicBool;

    struct Rig {
        dir: tempfile::TempDir,
        commands: mpsc::UnboundedSender<SupervisorMsg>,
        signals: tokio::sync::broadcast::Receiver<Signal>,
        status: watch::Sender<AgentRecord>,
        join: tokio::task::JoinHandle<()>,
        app: tokio::task::JoinHandle<()>,
        endpoint: String,
        token: String,
        session: String,
        incarnation: uuid::Uuid,
    }
    impl Rig {
        async fn new(resume: bool, mock: bool, unc: bool) -> Self {
            Self::new_with_start_gate(resume, mock, unc, None).await
        }
        async fn new_with_start_gate(
            resume: bool,
            mock: bool,
            unc: bool,
            start_gate: Option<tokio::sync::oneshot::Receiver<()>>,
        ) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let (_, origin, app) = AppStub::start().await;
            let proxy = McpProxy::start(config(&origin)).await.unwrap();
            if unc {
                proxy
                    .prewarm(
                        Arc::new(AtomicBool::new(false)),
                        tokio::time::Instant::now().into_std() + Duration::from_secs(10),
                    )
                    .await
                    .unwrap();
            }
            let endpoint = format!("http://127.0.0.1:{}/mcp", proxy.port);
            let token = proxy.agent_token().to_string();
            let id = AgentId::new("claude-mcp-test");
            let registry = Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new()));
            registry.write().await.insert(id.clone(), proxy);
            let claim = McpProxyClaim::capture(registry, id.clone()).await;
            claim.mark_cli_launch();
            let incarnation = uuid::Uuid::new_v4();
            let status = watch::channel(AgentRecord {
                id: id.clone(),
                execution_generation: Some(1),
                spawn_incarnation_id: Some(incarnation),
                turn_epoch: None,
                last_turn_epoch: 0,
                pending_delivery_ids: vec![],
                delivery_dispositions: vec![],
                adapter: if mock { "mock" } else { "claude" }.into(),
                state: AgentState::Starting,
                pid: None,
                worktree_name: None,
                worktree_path: None,
                last_activity: SystemTime::now(),
            })
            .0;
            // Minimal PTY composer: paint owned paste before Enter, then clear.
            // GS (0x1d) starts a marked background shell that exits once
            // `release` is written.
            let script = r#"import os,tty,subprocess
 tty.setraw(0)
 open("ready","w").close()
 text=b''
 header=b'ready for input\r\n'
 def paint(): os.write(1,b'\x1b[2J\x1b[H'+header+ ('─'*70+'\r\n❯ ').encode()+text+('\r\n'+'─'*70+'\r\n⏵⏵ bypass permissions on').encode())
 paint()
 while True:
  data=os.read(0,65536)
  if not data: break
  data=data.replace(b'\x1b[200~',b'').replace(b'\x1b[201~',b'')
  for ch in data:
   if ch==0x1c:
    header='● How is Claude doing this session? (optional)\r\n  1: Bad    2: Fine   3: Good   0: Dismiss\r\n'.encode()
   elif ch==0x1e:
    header="● Can Anthropic look at your session transcript?\r\n  y: Yes    n: No    d: Don't ask again\r\n".encode()
   elif ch==0x1d:
    os.mkfifo('release')
    subprocess.Popen(['bash','-c','read _ < release','shell-snapshots/snapshot-bash-fixture'])
   elif ch in (10,13):
    with open('received','ab') as f: f.write(text+b'\n')
    text=b''
   else: text+=bytes([ch])
  paint()
"#
            .replace("\n ", "\n");
            let (pty, output) = PtySession::spawn(
                "python3",
                &["-u".into(), "-c".into(), script],
                Some(dir.path()),
                &[],
            )
            .await
            .unwrap();
            let ready_deadline = Instant::now() + Duration::from_secs(5);
            while !dir.path().join("ready").exists() {
                assert!(
                    Instant::now() < ready_deadline,
                    "PTY composer did not start"
                );
                std::thread::sleep(Duration::from_millis(2));
                tokio::task::yield_now().await;
            }
            let sender = SignalSender::new(256);
            let signals = sender.subscribe();
            let (commands, rx) = mpsc::unbounded_channel();
            let adapter: Arc<dyn Adapter> = if mock {
                Arc::new(MockAdapter)
            } else {
                Arc::new(ClaudeAdapter)
            };
            let supervisor = run_supervisor_with_git(
                id,
                Some(1),
                Some(incarnation),
                adapter,
                pty,
                output,
                rx,
                sender,
                status.clone(),
                // The MCP barrier tests exercise catalog and cancellation, not
                // inactivity recovery. Keep heartbeat expiry outside their wait
                // budgets, including the deliberate clock advances.
                Duration::from_secs(3600),
                StallPolicy {
                    after_spawn: Duration::from_secs(1),
                    quiet: Duration::from_secs(1),
                    ..StallPolicy::default()
                },
                None,
                false,
                None,
                None,
                None,
                dir.path().to_path_buf(),
                resume.then(|| "test-resume".into()),
                None,
                claim,
                DockerClaim::none(),
                GitExecution::default(),
            );
            let join = tokio::spawn(async move {
                if let Some(gate) = start_gate {
                    gate.await.unwrap();
                }
                supervisor.await;
            });
            Self {
                dir,
                commands,
                signals,
                status,
                join,
                app,
                endpoint,
                token,
                session: String::new(),
                incarnation,
            }
        }
        async fn rpc(&self, method: &str) -> reqwest::Response {
            reqwest::Client::new().post(&self.endpoint).bearer_auth(&self.token)
                .header("mcp-session-id", &self.session)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":{"protocolVersion":"2025-11-25"}}))
                .send().await.unwrap()
        }
        async fn initialize(&mut self) {
            let response = self.rpc("initialize").await;
            self.session = response.headers()["mcp-session-id"]
                .to_str()
                .unwrap()
                .to_string();
            response.bytes().await.unwrap();
        }
        async fn open(&self) {
            self.rpc("tools/list").await.bytes().await.unwrap();
        }
        fn input(&self, id: &str) {
            self.commands
                .send(SupervisorMsg::Input {
                    text: id.into(),
                    triggering_event_id: None,
                    delivery_attempt_id: Some(id.into()),
                })
                .unwrap();
        }
        fn received(&self) -> String {
            std::fs::read_to_string(self.dir.path().join("received")).unwrap_or_default()
        }
        // Use the running clock: ObserveTick replies after a timer tick and
        // ordered publications, not merely after the command is enqueued.
        async fn checkpoint(&self) -> SupervisorObservation {
            let (reply, mut done) = oneshot::channel();
            self.commands
                .send(SupervisorMsg::ObserveTick { reply })
                .unwrap();
            let mut result = None;
            self.wait_until("supervisor checkpoint", |_| match done.try_recv() {
                Ok(observation) => {
                    result = Some(observation);
                    true
                }
                Err(oneshot::error::TryRecvError::Empty) => false,
                Err(error) => panic!("supervisor exited before checkpoint: {error}"),
            })
            .await;
            result.unwrap()
        }
        async fn observe(
            &self,
            description: &str,
            ready: impl Fn(&SupervisorObservation) -> bool,
        ) -> SupervisorObservation {
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                let observation = self.checkpoint().await;
                if ready(&observation) {
                    return observation;
                }
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for {description}: {observation:?}"
                );
            }
        }
        async fn catalog_observed(&self, generation: u64, served: bool) -> SupervisorObservation {
            self.observe("MCP catalog generation", |observation| {
                observation.mcp_evidence
                    == Some(crate::adapter::mcp_readiness::ToolsServed { generation, served })
                    && observation.mcp_deadline.is_none() == served
            })
            .await
        }
        // PTY I/O and the shared blocking lanes run on real threads. Wait for
        // their observable result without advancing the paused deadline clock.
        async fn wait_until(&self, description: &str, mut ready: impl FnMut(&Self) -> bool) {
            let deadline = Instant::now() + Duration::from_secs(30);
            while !ready(self) {
                assert!(
                    Instant::now() < deadline,
                    "timed out waiting for {description}; state: {:?}, supervisor finished: {}",
                    self.status.borrow().state,
                    self.join.is_finished(),
                );
                std::thread::sleep(Duration::from_millis(2));
                tokio::task::yield_now().await;
            }
        }
        fn assert_held(&mut self) {
            assert!(self.received().is_empty());
            assert!(!matches!(
                self.status.borrow().state,
                AgentState::Idle | AgentState::Errored(_)
            ));
            while let Ok(signal) = self.signals.try_recv() {
                assert!(!matches!(
                    signal,
                    Signal::InputSent { .. }
                        | Signal::AgentStateChanged {
                            new_state: AgentState::Idle,
                            ..
                        }
                ));
            }
            assert!(self
                .status
                .borrow()
                .delivery_dispositions
                .iter()
                .all(|entry| entry.disposition != DeliveryDisposition::Started));
        }
        async fn stop(self) {
            let _ = self.commands.send(SupervisorMsg::Stop { reason: None });
            self.join.await.unwrap();
            self.app.abort();
        }
    }

    #[test]
    fn feedback_excludes_history_and_quoted_response() {
        let survey = "How is Claude doing this session? (optional)\n  1: Bad    2: Fine   3: Good   0: Dismiss";
        let composer = "───────────────────────────────────\n❯ \n───────────────────────────────────\n⏵⏵ bypass permissions on";
        let screen = format!("● {survey}\n{composer}");
        let mut replay = super::ClaudeReplay::default();
        for history in [
            "How is Claude doing this session?\n1: Bad  2: Fine  3: Good".to_owned(),
            format!("● {survey}\nmore output"),
        ] {
            assert!(super::live_feedback(
                &ClaudeAdapter,
                &format!("{history}\n{composer}"),
                &replay,
                Some(false)
            )
            .is_none());
        }
        assert!(super::live_feedback(&ClaudeAdapter, &screen, &replay, None).is_none());
        assert!(super::live_feedback(&ClaudeAdapter, &screen, &replay, Some(false)).is_some());
        replay.quoted_survey = super::quoted_survey(survey);
        assert!(super::live_feedback(&ClaudeAdapter, &screen, &replay, Some(false)).is_none());
    }

    #[tokio::test]
    async fn feedback_reply_tracks_the_guarded_pty_write() {
        let rig = Rig::new(false, false, false).await;
        rig.commands
            .send(SupervisorMsg::RawInput(vec![0x1c]))
            .unwrap();
        rig.observe("survey", |o| o.screen.contains("Dismiss"))
            .await;
        for (option, accepted) in [
            ("y", false),
            ("3", true),
            ("2", false),
            ("n", true),
            ("y", false),
        ] {
            if option == "n" {
                rig.commands
                    .send(SupervisorMsg::RawInput(vec![0x1e]))
                    .unwrap();
                rig.observe("follow-up", |o| o.screen.contains("Don't ask again"))
                    .await;
            }
            // ObserveTick also starts a log poll. Exercise the actual survey
            // guard, not a transient refusal while that read is in flight.
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let (reply, result) = oneshot::channel();
                rig.commands
                    .send(SupervisorMsg::ProvideFeedback {
                        option: option.into(),
                        reply,
                    })
                    .unwrap();
                let result = result.await.unwrap();
                if result.as_ref().err().map(String::as_str) == Some(FEEDBACK_SETTLING) {
                    assert!(Instant::now() < deadline, "session log did not settle");
                    continue;
                }
                assert_eq!(result.is_ok(), accepted, "answer {option}: {result:?}");
                break;
            }
        }
        rig.commands
            .send(SupervisorMsg::RawInput(vec![13]))
            .unwrap();
        rig.wait_until("feedback receipt", |rig| !rig.received().is_empty())
            .await;
        assert_eq!(rig.received(), "3n\n");
        rig.stop().await;
    }

    #[tokio::test]
    async fn claude_mcp_fresh_and_resumed_hold_cancel_and_open() {
        for resume in [false, true] {
            let (start, gate) = oneshot::channel();
            let mut rig = Rig::new_with_start_gate(resume, false, true, Some(gate)).await;
            rig.initialize().await;
            rig.input("cancelled");
            rig.input("deliver");
            // Queue work before the supervisor can run, independently of host load.
            assert!(rig.status.borrow().pending_delivery_ids.is_empty());
            start.send(()).unwrap();
            rig.checkpoint().await;
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(5)).await;
            tokio::time::resume();
            rig.checkpoint().await;
            rig.assert_held();
            assert_eq!(
                rig.status.borrow().pending_delivery_ids,
                ["cancelled", "deliver"]
            );
            rig.commands
                .send(SupervisorMsg::CancelQueuedInput {
                    delivery_attempt_id: "cancelled".into(),
                    spawn_incarnation_id: rig.incarnation,
                })
                .unwrap();
            rig.checkpoint().await;
            assert_eq!(rig.status.borrow().pending_delivery_ids, ["deliver"]);
            assert!(rig
                .status
                .borrow()
                .delivery_dispositions
                .iter()
                .any(|entry| {
                    entry.id == "cancelled" && entry.disposition == DeliveryDisposition::Dropped
                }));
            rig.open().await;
            rig.wait_until("admitted delivery PTY receipt", |rig| {
                rig.received().contains("deliver")
            })
            .await;
            rig.checkpoint().await;
            assert_eq!(rig.received(), "deliver\n");
            rig.stop().await;
        }
    }

    #[tokio::test]
    async fn claude_mcp_new_generation_has_its_own_deadline() {
        let mut rig = Rig::new(false, false, true).await;
        rig.initialize().await;
        rig.open().await;
        rig.catalog_observed(1, true).await;
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(100)).await;
        tokio::time::resume();
        rig.observe("generation-1 published Idle", |_| {
            matches!(rig.status.borrow().state, AgentState::Idle)
        })
        .await;
        // Validate the open generation before observing the next closed episode.
        let mut open_idle = false;
        loop {
            let signal = match rig.signals.try_recv() {
                Ok(signal) => signal,
                Err(tokio::sync::broadcast::error::TryRecvError::Empty) => break,
                Err(error) => panic!("generation-1 signal observation failed: {error}"),
            };
            assert!(!matches!(signal, Signal::InputSent { .. }));
            open_idle |= matches!(
                signal,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            );
        }
        assert!(open_idle, "generation 1 must publish its settled Idle");
        rig.initialize().await;
        let closed = rig.catalog_observed(2, false).await;
        rig.assert_held();
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(30)).await;
        tokio::time::resume();
        let still_closed = rig.catalog_observed(2, false).await;
        assert_eq!(still_closed.mcp_deadline, closed.mcp_deadline);
        assert!(!rig.join.is_finished());
        rig.assert_held();
        rig.open().await;
        rig.catalog_observed(2, true).await;
        // A second restart without listing must fail at its own 60s mark.
        rig.initialize().await;
        let closed = rig.catalog_observed(3, false).await;
        tokio::time::pause();
        tokio::time::advance(
            tokio::time::Instant::from_std(closed.mcp_deadline.unwrap())
                .saturating_duration_since(tokio::time::Instant::now()),
        )
        .await;
        rig.wait_until("new-generation MCP deadline failure", |rig| {
            matches!(&rig.status.borrow().state, AgentState::Errored(error) if error.kind == AgentErrorKind::Network && error.provider_code.as_deref() == Some("mcp_unavailable"))
        }).await;
        tokio::time::resume();
        rig.join.await.unwrap();
        let mut error_exit = false;
        while let Ok(signal) = rig.signals.try_recv() {
            if matches!(
                signal,
                Signal::AgentExited {
                    exit_reason: ExitReason::Error,
                    ..
                }
            ) {
                error_exit = true;
            }
        }
        assert!(error_exit);
        rig.app.abort();
    }

    #[tokio::test]
    async fn claude_mcp_initial_deadline_and_ungated_variants() {
        let (start, gate) = tokio::sync::oneshot::channel();
        let rig = Rig::new_with_start_gate(false, false, true, Some(gate)).await;
        rig.input("pending");
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(60)).await;
        // Exercise a supervisor scheduled only after its launch-time budget
        // expires. Startup's blocking work must not renew that budget, and a
        // fixed number of yields cannot certify that it has published failure.
        start.send(()).unwrap();
        rig.wait_until("initial MCP deadline failure", |rig| {
            matches!(&rig.status.borrow().state, AgentState::Errored(error) if error.provider_code.as_deref() == Some("mcp_unavailable"))
        }).await;
        assert!(rig.received().is_empty());
        tokio::time::resume();
        rig.join.await.unwrap();
        rig.app.abort();
        for (mock, unc) in [(true, true), (false, false)] {
            let rig = Rig::new(false, mock, unc).await;
            rig.commands
                .send(SupervisorMsg::RawInput(b"raw\r".to_vec()))
                .unwrap();
            rig.wait_until("ungated raw input", |rig| rig.received().contains("raw"))
                .await;
            rig.stop().await;
        }
    }
    /// The `Idle` an MCP reopening owes over held input also waits for a live
    /// background shell: cancelling the input publishes nothing until the
    /// shell exits, then one `Idle`. The shell veto reads Linux `/proc`.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn claude_mcp_reopen_idle_waits_for_the_background_shell() {
        let is_idle = |signal: &Signal| {
            matches!(
                signal,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )
        };
        let mut rig = Rig::new(false, false, true).await;
        rig.initialize().await;
        rig.open().await;
        rig.catalog_observed(1, true).await;
        rig.wait_until("the opening Idle in the snapshot", |rig| {
            rig.status.borrow().state == AgentState::Idle
        })
        .await;
        rig.commands
            .send(SupervisorMsg::RawInput(b"\x1ddraft".to_vec()))
            .unwrap();
        rig.observe("unsubmitted draft", |observation| {
            observation.screen.contains("❯ draft") && observation.detector_idle
        })
        .await;
        rig.input("held");
        rig.checkpoint().await;
        assert_eq!(rig.status.borrow().pending_delivery_ids, ["held"]);
        while rig.signals.try_recv().is_ok() {}

        rig.initialize().await;
        rig.catalog_observed(2, false).await;
        rig.open().await;
        rig.catalog_observed(2, true).await;
        rig.commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "held".into(),
                spawn_incarnation_id: rig.incarnation,
            })
            .unwrap();
        rig.wait_until("the cancellation", |rig| {
            rig.status.borrow().pending_delivery_ids.is_empty()
        })
        .await;
        rig.checkpoint().await;
        let observation = rig.checkpoint().await;
        let held: Vec<Signal> = std::iter::from_fn(|| rig.signals.try_recv().ok()).collect();
        assert!(held
            .iter()
            .any(|signal| matches!(signal, Signal::InputDeliveryDropped { .. })));
        assert!(
            !held.iter().any(is_idle),
            "Idle under a live shell: {held:?}"
        );
        assert!(observation.shell_withholds_idle);
        assert_eq!(rig.status.borrow().state, AgentState::Working(None));

        std::fs::write(rig.dir.path().join("release"), b"\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut idles = 0;
        while idles == 0 {
            assert!(Instant::now() < deadline, "no Idle after the shell exited");
            rig.checkpoint().await;
            idles += std::iter::from_fn(|| rig.signals.try_recv().ok())
                .filter(is_idle)
                .count();
        }
        rig.checkpoint().await;
        idles += std::iter::from_fn(|| rig.signals.try_recv().ok())
            .filter(is_idle)
            .count();
        assert_eq!(idles, 1);
        assert_eq!(rig.status.borrow().state, AgentState::Idle);
        assert!(rig.received().is_empty());
        rig.stop().await;
    }

    /// Input held behind a draft survives an MCP catalog reinitialization,
    /// whose closure takes back the published `Idle` and whose reopening owes
    /// it while the input waits. Cancelling the input publishes that `Idle`
    /// once.
    #[tokio::test]
    async fn claude_mcp_reopen_over_held_input_owes_the_idle_its_cancellation_publishes() {
        let mut rig = Rig::new(false, false, true).await;
        rig.initialize().await;
        rig.open().await;
        rig.catalog_observed(1, true).await;
        rig.observe("settled Idle", |observation| observation.detector_idle)
            .await;
        rig.wait_until("the opening Idle in the snapshot", |rig| {
            rig.status.borrow().state == AgentState::Idle
        })
        .await;
        rig.commands
            .send(SupervisorMsg::RawInput(b"draft".to_vec()))
            .unwrap();
        rig.observe("unsubmitted draft", |observation| {
            observation.screen.contains("❯ draft") && observation.detector_idle
        })
        .await;
        rig.input("held");
        rig.checkpoint().await;
        assert_eq!(rig.status.borrow().pending_delivery_ids, ["held"]);
        while rig.signals.try_recv().is_ok() {}

        rig.initialize().await;
        rig.catalog_observed(2, false).await;
        rig.open().await;
        rig.catalog_observed(2, true).await;
        assert_eq!(rig.status.borrow().pending_delivery_ids, ["held"]);
        while let Ok(signal) = rig.signals.try_recv() {
            assert!(
                !matches!(
                    signal,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    }
                ),
                "the reopening published Idle while the input was owed"
            );
        }

        rig.commands
            .send(SupervisorMsg::CancelQueuedInput {
                delivery_attempt_id: "held".into(),
                spawn_incarnation_id: rig.incarnation,
            })
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        let (mut dropped, mut idle) = (false, false);
        while !idle {
            assert!(Instant::now() < deadline, "no Idle after the cancellation");
            rig.checkpoint().await;
            while let Ok(signal) = rig.signals.try_recv() {
                match signal {
                    Signal::InputDeliveryDropped { .. } => dropped = true,
                    Signal::AgentStateChanged {
                        new_state: AgentState::Idle,
                        ..
                    } => {
                        assert!(dropped && !idle, "one Idle, after the drop");
                        idle = true;
                    }
                    _ => {}
                }
            }
        }
        rig.checkpoint().await;
        assert!(
            !std::iter::from_fn(|| rig.signals.try_recv().ok()).any(|signal| matches!(
                signal,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            )),
            "the cancellation publishes one Idle"
        );
        assert_eq!(rig.status.borrow().state, AgentState::Idle);
        assert!(rig.received().is_empty());
        rig.stop().await;
    }

    #[tokio::test]
    async fn claude_mcp_open_republishes_settled_idle_and_releases_raw_input() {
        let mut rig = Rig::new(false, false, true).await;
        rig.initialize().await;
        rig.observe("settled detector Idle", |observation| {
            observation.detector_idle
        })
        .await;
        rig.assert_held();
        rig.open().await;
        rig.catalog_observed(1, true).await;
        assert!(
            matches!(rig.status.borrow().state, AgentState::Idle),
            "state after opening: {:?}",
            rig.status.borrow().state
        );
        assert!(
            std::iter::from_fn(|| rig.signals.try_recv().ok()).any(|signal| matches!(
                signal,
                Signal::AgentStateChanged {
                    new_state: AgentState::Idle,
                    ..
                }
            ))
        );
        rig.initialize().await;
        rig.commands
            .send(SupervisorMsg::RawInput(b"raw-held\r".to_vec()))
            .unwrap();
        rig.catalog_observed(2, false).await;
        rig.assert_held();
        rig.open().await;
        rig.wait_until("released raw input PTY receipt", |rig| {
            rig.received().contains("raw-held")
        })
        .await;
        rig.checkpoint().await;
        assert_eq!(rig.received(), "raw-held\n");
        rig.stop().await;
    }
}
