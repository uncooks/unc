//! Bounded execution of application-managed synchronous work.
use std::future::Future;
use std::panic::Location;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::{sync::Semaphore, task::JoinError};

use crate::timing::{ms, SpawnTotals, SLOW_OP};

tokio::task_local! {
    /// Ownership retained by every blocking job submitted in this operation.
    static OPERATION_LIFETIME: Arc<dyn Send + Sync>;
}

/// Keep admission/capacity leases alive in submitted blocking closures even
/// when their async operation is cancelled. The scope itself holds one owner.
pub(crate) async fn with_operation_lifetime<T>(
    lifetime: Arc<dyn Send + Sync>,
    future: impl Future<Output = T>,
) -> T {
    OPERATION_LIFETIME.scope(lifetime, future).await
}

fn cleanup_limit(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| (1..=64).contains(n))
        .unwrap_or(1)
}

/// Destructive workspace cleanup has independent capacity from foreground git.
/// UNC_CLEANUP_CONCURRENCY accepts 1 through 64; its default is one.
/// The owned permit can be shared with blocking closures across cancellation.
pub(crate) async fn acquire_cleanup_permit() -> Arc<tokio::sync::OwnedSemaphorePermit> {
    static PERMITS: OnceLock<Arc<Semaphore>> = OnceLock::new();
    let permits = PERMITS.get_or_init(|| {
        Arc::new(Semaphore::new(cleanup_limit(
            std::env::var("UNC_CLEANUP_CONCURRENCY").ok().as_deref(),
        )))
    });
    Arc::new(
        permits
            .clone()
            .acquire_owned()
            .await
            .expect("cleanup semaphore closed"),
    )
}

/// Cloneable executor with a shared limit. Jobs must not recursively submit
/// work to the same executor while holding a permit.
#[derive(Clone)]
pub struct BlockingExecutor {
    permits: Arc<Semaphore>,
    lane: &'static str,
    limit: usize,
    /// Callers waiting for a permit right now.
    waiting: Arc<AtomicUsize>,
    #[cfg(any(test, feature = "test-support"))]
    gate: Option<Arc<DelayGate>>,
}

/// Where one job's time went.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct JobTiming {
    /// From submission until a permit was free.
    pub permit_wait: Duration,
    /// From the permit until the closure started on a blocking thread
    /// (includes creating that thread).
    pub start_delay: Duration,
    /// The closure itself.
    pub run: Duration,
    /// Children the closure started through [`crate::timing::TimedCommand`].
    pub spawns: SpawnTotals,
}

impl JobTiming {
    /// Any phase at or above [`SLOW_OP`].
    pub fn is_slow(&self) -> bool {
        self.permit_wait >= SLOW_OP || self.start_delay >= SLOW_OP || self.run >= SLOW_OP
    }
}

/// Counts a caller as waiting until the permit arrives or it is cancelled.
struct WaitingGuard(Arc<AtomicUsize>);
impl WaitingGuard {
    fn new(waiting: &Arc<AtomicUsize>) -> Self {
        waiting.fetch_add(1, Ordering::Relaxed);
        Self(waiting.clone())
    }
}
impl Drop for WaitingGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl BlockingExecutor {
    pub fn new(limit: usize) -> Self {
        Self::named("custom", limit)
    }
    /// An executor whose slow-job warnings name `lane`.
    pub fn named(lane: &'static str, limit: usize) -> Self {
        assert!(limit > 0, "blocking concurrency must be positive");
        Self {
            permits: Arc::new(Semaphore::new(limit)),
            lane,
            limit,
            waiting: Arc::new(AtomicUsize::new(0)),
            #[cfg(any(test, feature = "test-support"))]
            gate: None,
        }
    }
    /// Callers waiting for a permit right now.
    #[cfg(test)]
    pub(crate) fn waiting(&self) -> usize {
        self.waiting.load(Ordering::Relaxed)
    }
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_gate(mut self, gate: Arc<DelayGate>) -> Self {
        self.gate = Some(gate);
        self
    }
    /// Wait for capacity asynchronously, then run with the caller's tracing span.
    /// Cancellation retains capacity until an already-submitted job exits.
    /// A job with any phase at or above [`SLOW_OP`] logs "blocking job slow"
    /// with the caller's file:line, even when the caller was cancelled.
    #[track_caller]
    pub fn run<F, T>(&self, f: F) -> impl Future<Output = Result<T, JoinError>> + 'static
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let job = self.submit(f, Location::caller(), true);
        async move { job.await.map(|(value, _)| value) }
    }
    /// [`Self::run`], returning the job's timing to a caller that reports it
    /// itself. No "blocking job slow" warning is logged.
    #[track_caller]
    pub fn run_timed<F, T>(
        &self,
        f: F,
    ) -> impl Future<Output = Result<(T, JobTiming), JoinError>> + 'static
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        self.submit(f, Location::caller(), false)
    }
    /// [`Self::run`] attributed to `caller`, for wrappers that capture it.
    pub(crate) fn run_at<F, T>(
        &self,
        caller: &'static Location<'static>,
        f: F,
    ) -> impl Future<Output = Result<T, JoinError>> + 'static
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let job = self.submit(f, caller, true);
        async move { job.await.map(|(value, _)| value) }
    }
    fn submit<F, T>(
        &self,
        f: F,
        caller: &'static Location<'static>,
        report: bool,
    ) -> impl Future<Output = Result<(T, JobTiming), JoinError>> + 'static
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let this = self.clone();
        let operation_lifetime = OPERATION_LIFETIME.try_with(Arc::clone).ok();
        async move {
            let submitted = Instant::now();
            let permit = {
                let _waiting = WaitingGuard::new(&this.waiting);
                this.permits
                    .clone()
                    .acquire_owned()
                    .await
                    .expect("executor semaphore closed")
            };
            let acquired = Instant::now();
            let permit_wait = acquired - submitted;
            let span = tracing::Span::current();
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                let _operation_lifetime = operation_lifetime;
                let _entered = span.enter();
                let start_delay = acquired.elapsed();
                #[cfg(any(test, feature = "test-support"))]
                if let Some(gate) = this.gate.as_ref() {
                    gate.wait();
                }
                crate::timing::begin_job();
                let started = Instant::now();
                let value = f();
                let timing = JobTiming {
                    permit_wait,
                    start_delay,
                    run: started.elapsed(),
                    spawns: crate::timing::end_job(),
                };
                if report && timing.is_slow() {
                    tracing::warn!(
                        lane = this.lane,
                        caller = %format_args!("{}:{}", caller.file(), caller.line()),
                        permit_wait_ms = ms(timing.permit_wait),
                        start_ms = ms(timing.start_delay),
                        run_ms = ms(timing.run),
                        spawns = timing.spawns.spawns,
                        spawn_ms = ms(timing.spawns.spawn),
                        child_ms = ms(timing.spawns.child),
                        in_use = this.limit - this.permits.available_permits(),
                        waiting = this.waiting.load(Ordering::Relaxed),
                        limit = this.limit,
                        "blocking job slow"
                    );
                }
                (value, timing)
            })
            .await
        }
    }
}
fn configured_limit(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| (1..=64).contains(n))
        .unwrap_or(4)
}
/// Process-wide executor. UNC_BLOCKING_CONCURRENCY is read once; valid values
/// are 1 through 64. Missing or invalid values select four jobs.
pub fn global_executor() -> BlockingExecutor {
    #[cfg(test)]
    if let Some(executor) = test_executor(false) {
        return executor;
    }
    static EXECUTOR: OnceLock<BlockingExecutor> = OnceLock::new();
    EXECUTOR
        .get_or_init(|| {
            BlockingExecutor::named(
                "main",
                configured_limit(std::env::var("UNC_BLOCKING_CONCURRENCY").ok().as_deref()),
            )
        })
        .clone()
}
#[track_caller]
pub fn run_blocking<F, T>(f: F) -> impl Future<Output = Result<T, JoinError>> + 'static
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    global_executor().run(f)
}

/// Independent capacity for short process observations and non-git metadata.
/// UNC_SHORT_BLOCKING_CONCURRENCY has the same bounds and default as the git lane.
pub fn short_executor() -> BlockingExecutor {
    #[cfg(test)]
    if let Some(executor) = test_executor(true) {
        return executor;
    }
    static EXECUTOR: OnceLock<BlockingExecutor> = OnceLock::new();
    EXECUTOR
        .get_or_init(|| {
            BlockingExecutor::named(
                "short",
                configured_limit(
                    std::env::var("UNC_SHORT_BLOCKING_CONCURRENCY")
                        .ok()
                        .as_deref(),
                ),
            )
        })
        .clone()
}

#[track_caller]
pub fn run_short_blocking<F, T>(f: F) -> impl Future<Output = Result<T, JoinError>> + 'static
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    short_executor().run(f)
}

// Runtime IDs follow spawned tasks across threads, unlike thread-local overrides.
#[cfg(test)]
type TestExecutors =
    std::collections::HashMap<tokio::runtime::Id, (BlockingExecutor, BlockingExecutor)>;
#[cfg(test)]
fn test_executors() -> &'static std::sync::Mutex<TestExecutors> {
    static EXECUTORS: OnceLock<std::sync::Mutex<TestExecutors>> = OnceLock::new();
    EXECUTORS.get_or_init(Default::default)
}
#[cfg(test)]
fn test_executor(short: bool) -> Option<BlockingExecutor> {
    let id = tokio::runtime::Handle::try_current().ok()?.id();
    test_executors().lock().unwrap().get(&id).map(|lanes| {
        if short {
            lanes.1.clone()
        } else {
            lanes.0.clone()
        }
    })
}
/// Isolated admission capacity for tests that deliberately occupy all permits.
#[cfg(test)]
pub struct TestExecutorGuard(tokio::runtime::Id);
#[cfg(test)]
pub fn isolate_test_executors(main: usize, short: usize) -> TestExecutorGuard {
    let id = tokio::runtime::Handle::current().id();
    assert!(
        test_executors()
            .lock()
            .unwrap()
            .insert(
                id,
                (BlockingExecutor::new(main), BlockingExecutor::new(short))
            )
            .is_none(),
        "runtime already has test executors"
    );
    TestExecutorGuard(id)
}
#[cfg(test)]
impl Drop for TestExecutorGuard {
    fn drop(&mut self) {
        test_executors().lock().unwrap().remove(&self.0);
    }
}

/// Per-instance delay injection. Release from an independent thread/runtime
/// when testing worker starvation.
#[cfg(any(test, feature = "test-support"))]
#[derive(Default)]
pub struct DelayGate {
    released: std::sync::Mutex<bool>,
    wake: std::sync::Condvar,
    entered: std::sync::atomic::AtomicUsize,
    entered_changed: tokio::sync::Notify,
}
#[cfg(any(test, feature = "test-support"))]
impl DelayGate {
    pub fn entered(&self) -> usize {
        self.entered.load(std::sync::atomic::Ordering::SeqCst)
    }
    pub async fn wait_for_entries(&self, count: usize) {
        loop {
            let changed = self.entered_changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.entered() >= count {
                return;
            }
            changed.await;
        }
    }
    pub fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.wake.notify_all();
    }
    pub fn wait(&self) {
        let mut released = self.released.lock().unwrap();
        self.entered
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.entered_changed.notify_waiters();
        while !*released {
            released = self.wake.wait(released).unwrap();
        }
    }
}
#[cfg(test)]
pub struct ReleaseGateOnDrop(pub Arc<DelayGate>);
#[cfg(test)]
impl Drop for ReleaseGateOnDrop {
    fn drop(&mut self) {
        self.0.release();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn cleanup_configuration_has_independent_default_and_bounds() {
        for v in [None, Some("0"), Some("65"), Some("bad")] {
            assert_eq!(cleanup_limit(v), 1);
        }
        assert_eq!(cleanup_limit(Some("2")), 2);
        assert_eq!(cleanup_limit(Some("64")), 64);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cleanup_capacity_and_operation_lifetime_survive_cancellation() {
        let permits = Arc::new(Semaphore::new(1));
        let gate = Arc::new(DelayGate::default());
        let _release = ReleaseGateOnDrop(gate.clone());
        let executor = BlockingExecutor::new(2);
        let permit = Arc::new(permits.clone().acquire_owned().await.unwrap());
        let waiter = tokio::spawn({
            let gate = gate.clone();
            let executor = executor.clone();
            async move {
                with_operation_lifetime(permit, async move {
                    executor.run(move || gate.wait()).await.unwrap()
                })
                .await
            }
        });
        gate.wait_for_entries(1).await;
        waiter.abort();
        let _ = waiter.await;
        assert!(permits.clone().try_acquire_owned().is_err());
        assert_eq!(
            executor.run(|| 7).await.unwrap(),
            7,
            "cleanup does not monopolize the main pool"
        );
        gate.release();
        let _next = tokio::time::timeout(Duration::from_secs(5), permits.acquire_owned())
            .await
            .unwrap()
            .unwrap();
    }

    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    #[test]
    fn validates_configuration() {
        for v in [None, Some("0"), Some("65"), Some("bad")] {
            assert_eq!(configured_limit(v), 4);
        }
        assert_eq!(configured_limit(Some("1")), 1);
        assert_eq!(configured_limit(Some("64")), 64);
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn isolated_lanes_follow_spawned_tasks_and_release_on_drop() {
        let _scope = isolate_test_executors(1, 1);
        let gate = Arc::new(DelayGate::default());
        let release = ReleaseGateOnDrop(gate.clone());
        let first = tokio::spawn({
            let gate = gate.clone();
            async move { run_blocking(move || gate.wait()).await.unwrap() }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        let next = tokio::spawn(async { run_blocking(|| 7).await.unwrap() });
        // An unrelated runtime keeps its own admission capacity.
        std::thread::spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let _scope = isolate_test_executors(1, 1);
                    assert_eq!(run_blocking(|| 9).await.unwrap(), 9);
                });
        })
        .join()
        .unwrap();
        assert_eq!(run_short_blocking(|| 11).await.unwrap(), 11);
        assert!(!next.is_finished());
        drop(release);
        first.await.unwrap();
        assert_eq!(next.await.unwrap(), 7);
    }

    #[tokio::test]
    async fn limits_concurrency() {
        let executor = BlockingExecutor::new(2);
        let active = Arc::new(AtomicUsize::new(0));
        let maximum = Arc::new(AtomicUsize::new(0));
        let mut jobs = Vec::new();
        for _ in 0..12 {
            let executor = executor.clone();
            let active = active.clone();
            let maximum = maximum.clone();
            jobs.push(tokio::spawn(async move {
                executor
                    .run(move || {
                        let count = active.fetch_add(1, Ordering::SeqCst) + 1;
                        maximum.fetch_max(count, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(10));
                        active.fetch_sub(1, Ordering::SeqCst);
                    })
                    .await
                    .unwrap();
            }));
        }
        for job in jobs {
            job.await.unwrap();
        }
        assert!(maximum.load(Ordering::SeqCst) <= 2);
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn run_timed_reports_permit_wait_run_and_spawns() {
        use crate::timing::TimedCommand;
        let executor = BlockingExecutor::named("test", 1);
        let gate = Arc::new(DelayGate::default());
        let release = ReleaseGateOnDrop(gate.clone());
        let holder = tokio::spawn({
            let executor = executor.clone();
            let gate = gate.clone();
            async move { executor.run(move || gate.wait()).await }
        });
        gate.wait_for_entries(1).await;
        let contender = executor.run_timed(|| {
            std::process::Command::new("sh")
                .args(["-c", "sleep 0.03"])
                .timed_status()
                .unwrap();
        });
        tokio::pin!(contender);
        assert!(futures_util::poll!(contender.as_mut()).is_pending());
        assert_eq!(executor.waiting.load(Ordering::Relaxed), 1);
        assert_eq!(executor.permits.available_permits(), 0);
        // The contender is already waiting before this minimum hold begins.
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(release);
        let ((), timing) = contender.await.unwrap();
        holder.await.unwrap().unwrap();
        assert!(
            timing.permit_wait >= Duration::from_millis(40),
            "{timing:?}"
        );
        assert!(timing.run >= Duration::from_millis(30), "{timing:?}");
        assert_eq!(timing.spawns.spawns, 1);
        assert!(
            timing.spawns.child >= Duration::from_millis(30),
            "{timing:?}"
        );
        assert_eq!(executor.waiting.load(Ordering::Relaxed), 0);
    }
    #[tokio::test]
    async fn cancelled_waiters_leave_the_waiting_count() {
        let gate = Arc::new(DelayGate::default());
        let release = ReleaseGateOnDrop(gate.clone());
        let executor = BlockingExecutor::new(1).with_gate(gate.clone());
        let running = tokio::spawn({
            let executor = executor.clone();
            async move { executor.run(|| ()).await }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        let waiter = tokio::spawn({
            let executor = executor.clone();
            async move { executor.run(|| ()).await }
        });
        while executor.waiting.load(Ordering::Relaxed) == 0 {
            tokio::task::yield_now().await;
        }
        waiter.abort();
        let _ = waiter.await;
        assert_eq!(executor.waiting.load(Ordering::Relaxed), 0);
        drop(release);
        running.await.unwrap().unwrap();
    }
    #[tokio::test]
    async fn cancellation_retains_capacity() {
        let gate = Arc::new(DelayGate::default());
        let release = ReleaseGateOnDrop(gate.clone());
        let executor = BlockingExecutor::new(1).with_gate(gate.clone());
        let first = tokio::spawn({
            let executor = executor.clone();
            async move { executor.run(|| ()).await }
        });
        while gate.entered() == 0 {
            tokio::task::yield_now().await;
        }
        first.abort();
        let _ = first.await;
        let second = executor.run(|| ());
        tokio::pin!(second);
        assert!(futures_util::poll!(second.as_mut()).is_pending());
        assert_eq!(executor.waiting.load(Ordering::Relaxed), 1);
        assert_eq!(executor.permits.available_permits(), 0);
        assert_eq!(gate.entered(), 1);
        drop(release);
        second.await.unwrap();
        assert_eq!(gate.entered(), 2);
    }
}
