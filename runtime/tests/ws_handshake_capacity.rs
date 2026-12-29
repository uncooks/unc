//! Cold boot and reconnect must stay independent of occupied git permits.
#![cfg(feature = "test-support")]

use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use unc_runtime::blocking::{global_executor, DelayGate};
use unc_runtime::wire::WireSignal;
use unc_runtime::RuntimeEngine;

#[path = "support/ws_protocol.rs"]
mod ws_support;
use ws_support::*;

struct ReleaseGate(Arc<DelayGate>);
impl Drop for ReleaseGate {
    fn drop(&mut self) {
        self.0.release();
    }
}

async fn occupy_git_lane(gate: Arc<DelayGate>) -> Vec<tokio::task::JoinHandle<()>> {
    let limit = std::env::var("UNC_BLOCKING_CONCURRENCY")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| (1..=64).contains(value))
        .unwrap_or(4);
    let mut jobs = Vec::new();
    for _ in 0..limit {
        let gate = gate.clone();
        jobs.push(tokio::spawn(async move {
            global_executor().run(move || gate.wait()).await.unwrap();
        }));
    }
    tokio::time::timeout(Duration::from_secs(60), gate.wait_for_entries(limit))
        .await
        .expect("git permits did not enter the gate");
    jobs
}

fn snapshot_watchdog(
    gate: Arc<DelayGate>,
) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<bool>) {
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let watchdog = std::thread::spawn(move || {
        let completed_while_held = done_rx.recv_timeout(Duration::from_secs(60)).is_ok();
        gate.release();
        completed_while_held
    });
    (done_tx, watchdog)
}

async fn assert_prompt_snapshots(
    mock: &mut MockControlPlane,
    progress: (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<bool>),
) {
    let (done_tx, watchdog) = progress;
    let handshake = mock.recv_signal(Duration::from_secs(60)).await;
    let snapshot = mock.recv_signal(Duration::from_secs(60)).await;
    let valid = matches!(&handshake, Some(WireSignal::Handshake { capabilities, .. }) if capabilities.iter().any(|cap| cap == "expected-remote-head-sha-v1"))
        && matches!(snapshot, Some(WireSignal::ActiveAgents { .. }));
    if valid {
        let _ = done_tx.send(());
    }
    drop(done_tx);
    assert!(
        watchdog.join().unwrap(),
        "Handshake and ActiveAgents waited behind held work: handshake={handshake:?}, snapshot={snapshot:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cold_handshake_and_reconnect_ignore_saturated_git_lane() {
    let root = tempfile::tempdir().unwrap();
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(root.path().join("repos"))));
    let mut mock = MockControlPlane::start().await;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let client = create_client(mock.port, engine, shutdown_rx).with_boot_executor(None);

    let gate = Arc::new(DelayGate::default());
    let _release = ReleaseGate(gate.clone());
    let jobs = occupy_git_lane(gate.clone()).await;
    let progress = snapshot_watchdog(gate.clone());
    let client_task = tokio::spawn(async move {
        client.run().await.expect("client startup failed");
    });
    assert_prompt_snapshots(&mut mock, progress).await;
    assert!(mock.recv_connection(Duration::from_secs(60)).await);
    for job in jobs {
        job.await.unwrap();
    }

    let gate = Arc::new(DelayGate::default());
    let _release = ReleaseGate(gate.clone());
    let jobs = occupy_git_lane(gate.clone()).await;
    let progress = snapshot_watchdog(gate.clone());
    mock.disconnect_current();
    // The production reconnect backoff runs while git permits remain held.
    assert!(mock.recv_connection(Duration::from_secs(60)).await);
    assert_prompt_snapshots(&mut mock, progress).await;
    for job in jobs {
        job.await.unwrap();
    }
    shutdown_tx.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(60), client_task)
        .await
        .unwrap()
        .unwrap();
    mock.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_fixture_recovery_does_not_delay_another_fixture() {
    let roots = tempfile::tempdir().unwrap();
    let mut stalled_mock = MockControlPlane::start().await;
    let mut ready_mock = MockControlPlane::start().await;
    let stalled_engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(roots.path().join("stalled"))));
    let ready_engine =
        Arc::new(RuntimeEngine::new().with_repos_dir(Some(roots.path().join("ready"))));
    let (stalled_shutdown, stalled_rx) = watch::channel(false);
    let (ready_shutdown, ready_rx) = watch::channel(false);
    let gate = Arc::new(DelayGate::default());
    let _release = ReleaseGate(gate.clone());
    let stalled = create_client(stalled_mock.port, stalled_engine, stalled_rx).with_boot_executor(
        Some(unc_runtime::blocking::BlockingExecutor::named("custom", 1).with_gate(gate.clone())),
    );
    let stalled_task = tokio::spawn(async move { stalled.run().await });
    tokio::time::timeout(Duration::from_secs(60), gate.wait_for_entries(1))
        .await
        .expect("fixture recovery did not reach its gate");
    let ready = create_client(ready_mock.port, ready_engine, ready_rx);
    let progress = snapshot_watchdog(gate.clone());
    let ready_task = tokio::spawn(async move { ready.run().await });
    assert_prompt_snapshots(&mut ready_mock, progress).await;
    assert!(matches!(
        stalled_mock.recv_signal(Duration::from_secs(60)).await,
        Some(WireSignal::Handshake { .. })
    ));
    stalled_shutdown.send(true).unwrap();
    ready_shutdown.send(true).unwrap();
    for task in [stalled_task, ready_task] {
        tokio::time::timeout(Duration::from_secs(60), task)
            .await
            .unwrap()
            .unwrap()
            .expect("client startup failed");
    }
    stalled_mock.shutdown().await;
    ready_mock.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn accepted_boot_recovery_retains_fixture_storage_after_abort() {
    let roots = tempfile::tempdir().unwrap();
    let mock = MockControlPlane::start().await;
    let engine = Arc::new(RuntimeEngine::new().with_repos_dir(Some(roots.path().join("repos"))));
    let (_shutdown, shutdown_rx) = watch::channel(false);
    let gate = Arc::new(DelayGate::default());
    let _release = ReleaseGate(gate.clone());
    let client = create_client(mock.port, engine, shutdown_rx).with_boot_executor(Some(
        unc_runtime::blocking::BlockingExecutor::named("custom", 1).with_gate(gate.clone()),
    ));
    let workdir = client.workdir_path();
    let task = tokio::spawn(async move { client.run().await });
    tokio::time::timeout(Duration::from_secs(2), async {
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("boot recovery did not reach its gate");
    task.abort();
    let _ = task.await;
    assert!(workdir.exists(), "accepted recovery lost its storage guard");
    gate.release();
    tokio::time::timeout(T, async {
        while workdir.exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("completed recovery retained fixture storage");
    mock.shutdown().await;
}
