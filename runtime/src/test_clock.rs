//! A stationary Tokio clock for tests that drive real loopback I/O.
use std::{future::Future, sync::mpsc, time::Duration};

const HANG_GUARD: Duration = Duration::from_secs(60);

struct FrozenClock {
    _release: mpsc::Sender<()>,
}

impl Drop for FrozenClock {
    fn drop(&mut self) {
        tokio::time::resume();
    }
}

pub(crate) fn now() -> std::time::Instant {
    tokio::time::Instant::now().into_std()
}

/// Keep request deadlines stationary until the test explicitly advances time.
/// A live blocking task inhibits Tokio's automatic advance during socket I/O.
/// The channel releases that task on completion or panic; its wall-clock wait
/// also bounds hangs independently of the paused Tokio clock.
pub(crate) async fn frozen<T>(test: impl Future<Output = T>) -> T {
    tokio::time::pause();
    let (release, wait) = mpsc::channel();
    let _clock = FrozenClock { _release: release };
    let watchdog = tokio::task::spawn_blocking(move || wait.recv_timeout(HANG_GUARD));
    tokio::select! {
        biased;
        result = watchdog => panic!("frozen-clock test exceeded {HANG_GUARD:?}: {result:?}"),
        result = test => result,
    }
}
