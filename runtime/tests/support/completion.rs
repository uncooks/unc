#![allow(dead_code)]
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use unc_runtime::engine::agent_supervisor::{SupervisorMsg, SupervisorObservation};

pub async fn checkpoint(tx: &mpsc::UnboundedSender<SupervisorMsg>) -> SupervisorObservation {
    let (reply, done) = oneshot::channel();
    tx.send(SupervisorMsg::ObserveTick { reply }).unwrap();
    tokio::time::timeout(Duration::from_secs(60), done)
        .await
        .expect("supervisor checkpoint stalled")
        .expect("supervisor exited")
}

pub async fn observe(
    tx: &mpsc::UnboundedSender<SupervisorMsg>,
    pred: impl Fn(&SupervisorObservation) -> bool,
) -> SupervisorObservation {
    let mut last_snapshot = None;
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let snapshot = checkpoint(tx).await;
            if pred(&snapshot) {
                return snapshot;
            }
            last_snapshot = Some(snapshot);
        }
    })
    .await
    .unwrap_or_else(|error| {
        panic!("supervisor decision never observed: {error}; last snapshot: {last_snapshot:#?}")
    })
}

/// Owns the real process group, supervisor task and workspace through failure cleanup.
pub struct Fixture {
    pub dir: tempfile::TempDir,
    pub tx: mpsc::UnboundedSender<SupervisorMsg>,
    pub task: tokio::task::JoinHandle<()>,
    pub pid: u32,
}
impl Fixture {
    pub fn path(&self) -> &std::path::Path {
        self.dir.path()
    }
    pub async fn finish(&mut self) {
        std::fs::write(self.dir.path().join("release"), b"release").unwrap();
        let _ = self.tx.send(SupervisorMsg::Stop { reason: None });
        tokio::time::timeout(Duration::from_secs(60), &mut self.task)
            .await
            .expect("supervisor cleanup stalled")
            .expect("supervisor panicked");
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if !self.task.is_finished() {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(self.pid as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
            self.task.abort();
        }
    }
}

/// A real child blocks reading a FIFO until the fixture releases it.
pub struct ReleaseGate {
    path: std::path::PathBuf,
    file: std::fs::File,
    _dir: tempfile::TempDir,
}
impl ReleaseGate {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("release");
        assert!(std::process::Command::new("mkfifo")
            .arg(&path)
            .status()
            .unwrap()
            .success());
        use std::os::unix::fs::OpenOptionsExt;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(nix::libc::O_NONBLOCK)
            .open(&path)
            .unwrap();
        Self {
            path,
            file,
            _dir: dir,
        }
    }
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }
    pub fn release(&self) {
        use std::io::Write;
        let mut file = &self.file;
        file.write_all(b"release\n").unwrap();
    }
}
impl Drop for ReleaseGate {
    fn drop(&mut self) {
        self.release();
    }
}

tokio::task_local! {
    static FIXTURES: std::cell::RefCell<Vec<Fixture>>;
}
pub fn own(fixture: Fixture) {
    FIXTURES.with(|items| items.borrow_mut().push(fixture));
}
pub async fn scoped(work: impl std::future::Future<Output = ()>) {
    use futures_util::FutureExt;
    FIXTURES
        .scope(std::cell::RefCell::new(Vec::new()), async {
            let result = std::panic::AssertUnwindSafe(work).catch_unwind().await;
            let fixtures = FIXTURES.with(|items| std::mem::take(&mut *items.borrow_mut()));
            for mut fixture in fixtures {
                fixture.finish().await;
            }
            if let Err(panic) = result {
                std::panic::resume_unwind(panic);
            }
        })
        .await;
}
