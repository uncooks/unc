//! Throughput check for the durable signal outbox, run by
//! `cargo run --release --bin outbox_bench`. It builds a store with retained
//! exited-agent records and Codex candidates on disk, then times producers
//! persisting signals against an in-process acker that drains the FIFO in
//! windows, as the WebSocket session does. Release builds fsync for real.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use uuid::Uuid;

use super::outbox::{
    DurableLiveSessionFacts, DurableRelativePath, DurableSignalStore, ExitedAgentDisposition,
    ExitedAgentPhase, ExitedAgentRecord, ExitedAgentTerminalKind,
};
use crate::types::{AgentId, ExitReason, Signal};

const RUNTIME_ID: &str = "01BENCH0000000000000000000";
const WINDOW: usize = 64;
const PRODUCERS: usize = 8;

/// What one bench run measured.
#[derive(Debug)]
pub struct OutboxBenchReport {
    pub retained_exits: usize,
    pub codex_candidates: usize,
    pub signals: usize,
    pub setup: Duration,
    pub open: Duration,
    pub delivery: Duration,
}

fn relative(relative: String, device: u64, inode: u64) -> DurableRelativePath {
    DurableRelativePath {
        relative,
        root_device: 1,
        root_inode: 2,
        target_device: device,
        target_inode: inode,
    }
}

fn owned_record(agent_id: &str, incarnation: Uuid) -> ExitedAgentRecord {
    ExitedAgentRecord {
        review_reservation: false,
        physical_cleanup_complete: false,
        installed_checkout: false,
        version: 2,
        agent_id: agent_id.to_owned(),
        execution_generation: Some(1),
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
        worktree: Some(relative(format!("repo/{agent_id}"), 3, 4)),
        bare_repo: Some(relative("repo.git".into(), 0, 0)),
        runtime_private: Some(relative(agent_id.to_owned(), 0, 0)),
        agent_dir: Some(relative(agent_id.to_owned(), 0, 0)),
        live_session_facts: DurableLiveSessionFacts::default(),
        superseded: Vec::new(),
    }
}

fn exit_signal(agent_id: &str, incarnation: Uuid) -> Signal {
    Signal::AgentExited {
        agent_id: AgentId::new(agent_id),
        execution_generation: Some(1),
        spawn_incarnation_id: Some(incarnation),
        exit_code: Some(0),
        signal: None,
        exit_reason: ExitReason::Stopped,
    }
}

fn benchmark_signal(index: usize) -> Signal {
    if index.is_multiple_of(2) {
        exit_signal(&format!("bench-{index}"), Uuid::new_v4())
    } else {
        Signal::AuthRequired {
            adapter_type: "codex".into(),
            url: None,
            needs_code: false,
            code: None,
        }
    }
}

async fn open(workdir: &Path, codex_home: &Path) -> std::io::Result<DurableSignalStore> {
    DurableSignalStore::open_with_codex_home(workdir, RUNTIME_ID, codex_home.to_path_buf()).await
}

/// Drain the FIFO as the session's delivery window does: fairly fetch up to
/// `WINDOW` outstanding entries and commit their ACKs as one batch.
async fn drain(store: &DurableSignalStore, expected: usize) -> std::io::Result<()> {
    let mut persisted = store.subscribe();
    let mut acknowledged = 0;
    while acknowledged < expected {
        let window = store
            .pending_window(Vec::new(), WINDOW, super::delivery::DELIVERY_TASK_SHARE)
            .await?
            .entries;
        if window.is_empty() {
            persisted
                .changed()
                .await
                .map_err(|_| std::io::Error::other("outbox writer stopped"))?;
            continue;
        }
        let acks = window
            .iter()
            .map(|pending| (pending.signal_id, pending.ordinal))
            .collect();
        acknowledged += store.acknowledge_batch(acks, |_| {}).await?.len();
    }
    Ok(())
}

async fn retain(
    store: &DurableSignalStore,
    exits: usize,
    candidates: usize,
) -> std::io::Result<()> {
    for index in 0..exits {
        let agent_id = format!("retained-{index}");
        let incarnation = Uuid::new_v4();
        let prepared = store
            .prepare_exited_agent(
                owned_record(&agent_id, incarnation),
                exit_signal(&agent_id, incarnation),
            )
            .await?;
        store.publish_exited_agent(&prepared).await?;
    }
    drain(store, exits).await?;
    for record in store.pending_exited_agents().await? {
        let mut cleaned = record;
        cleaned.service_disposition = ExitedAgentDisposition::Cleaned;
        store.update_exited_agent(cleaned).await?;
    }
    for index in 0..candidates {
        store
            .publish_codex_candidate(
                Signal::SessionStarted {
                    agent_id: AgentId::new(format!("codex-{index}")),
                    execution_generation: Some(1),
                    spawn_incarnation_id: Some(Uuid::new_v4()),
                    session_id: format!("session-{index}"),
                    resumable: false,
                    replaces_session_id: None,
                },
                format!("sessions/rollout-{index}.jsonl"),
            )
            .await?;
    }
    drain(store, candidates).await
}

/// Build the retained state under `workdir`, reopen, and time `signals`
/// persists from concurrent producers against a windowed acker.
pub async fn run_outbox_bench(
    workdir: &Path,
    retained_exits: usize,
    codex_candidates: usize,
    signals: usize,
) -> std::io::Result<OutboxBenchReport> {
    let codex_home = workdir.join("codex-home");
    let started = Instant::now();
    let store = open(workdir, &codex_home).await?;
    retain(&store, retained_exits, codex_candidates).await?;
    drop(store);
    let setup = started.elapsed();

    let started = Instant::now();
    let store = Arc::new(open(workdir, &codex_home).await?);
    let open = started.elapsed();

    let started = Instant::now();
    let producers = (0..PRODUCERS)
        .map(|producer| {
            let store = store.clone();
            tokio::spawn(async move {
                for index in (producer..signals).step_by(PRODUCERS) {
                    store.persist(benchmark_signal(index)).await?;
                }
                Ok::<_, std::io::Error>(())
            })
        })
        .collect::<Vec<_>>();
    drain(&store, signals).await?;
    for producer in producers {
        producer
            .await
            .map_err(|_| std::io::Error::other("bench producer panicked"))??;
    }
    let delivery = started.elapsed();
    Ok(OutboxBenchReport {
        retained_exits,
        codex_candidates,
        signals,
        setup,
        open,
        delivery,
    })
}
