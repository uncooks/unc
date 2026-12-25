use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::{installed, ToolchainPin, TOOLCHAIN_APPLY_TIMEOUT, TOOLCHAIN_INSTALL_TIMEOUT};
use crate::safe_remove::PinnedRoot;
use crate::types::{Signal, ToolchainWaiter, ToolchainsInstallFinished, ToolchainsInstallStarted};
use crate::wire;
use tokio::sync::{watch, Notify};
use tokio::time::Instant;
use uuid::Uuid;

pub(crate) type RetentionMap = BTreeMap<String, Option<u32>>;

const TOOLCHAIN_GC_SETTLE_TIMEOUT: Duration = Duration::from_secs(120);
pub(crate) const TOOLCHAIN_GC_QUIESCE_TIMEOUT: Duration = Duration::from_secs(10);
const TOOLCHAIN_SPAWN_SETTLE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REPORTED_WAITERS: usize = 4096;

/// A startup deletion pass can be revoked by an incomplete configuration.
#[derive(Clone)]
pub(crate) struct DeletionLease {
    cancel: watch::Sender<bool>,
    done: watch::Receiver<bool>,
}

pub(crate) struct DeletionPass {
    cancel: watch::Receiver<bool>,
    done: watch::Sender<bool>,
}

impl DeletionLease {
    pub(crate) fn new() -> (Self, DeletionPass) {
        let (cancel, cancelled) = watch::channel(false);
        let (complete, done) = watch::channel(false);
        (
            Self { cancel, done },
            DeletionPass {
                cancel: cancelled,
                done: complete,
            },
        )
    }

    pub(crate) async fn cancel_and_wait(&self) {
        self.cancel.send_replace(true);
        let _ = self.done.clone().wait_for(|done| *done).await;
    }
}

impl DeletionPass {
    pub(crate) async fn cancelled(&mut self) {
        let _ = self.cancel.wait_for(|cancelled| *cancelled).await;
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        *self.cancel.borrow()
    }
}

impl Drop for DeletionPass {
    fn drop(&mut self) {
        self.done.send_replace(true);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolchainsInstallOutcome {
    Ok,
    Failed,
    TimedOut,
}

pub(crate) enum GcDecision {
    Committed(Arc<RetentionMap>),
    Skip,
}

#[derive(Debug, serde::Serialize, PartialEq, Eq)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub(crate) enum ConfigureToolchainsAckResult {
    Applied {
        #[serde(rename = "installRunId")]
        install_run_id: String,
    },
    AlreadyApplied,
    Ignored,
    Late,
}

#[derive(Clone)]
pub(crate) struct StatusFrame {
    pub(crate) id: Uuid,
    pub(crate) json: Arc<str>,
}

#[derive(Default)]
struct Gate {
    admitted: Option<Instant>,
    latched: Option<Vec<ToolchainPin>>,
    in_flight: Option<u64>,
    next_attempt: u64,
    waiters: BTreeSet<ToolchainWaiter>,
    status: Vec<StatusFrame>,
    retention_incomplete: bool,
    closed: bool,
    stalled: bool,
    // An unconfirmed activation closes ConfigureToolchains admission, but
    // the install still owns the spawn gate and GC must skip this boot.
    indeterminate: bool,
    committed: Option<Arc<RetentionMap>>,
    deletion: Option<DeletionLease>,
}

struct Inner {
    hook: PathBuf,
    home: PathBuf,
    mise_data: Option<PathBuf>,
    mise_system_data: Option<PathBuf>,
    instance_id: Uuid,
    shutdown: watch::Sender<bool>,
    started: Instant,
    gate: Mutex<Gate>,
    changed: watch::Sender<()>,
    settled: watch::Sender<Option<Arc<RetentionMap>>>,
    ready: watch::Sender<Option<ToolchainsInstallOutcome>>,
}

/// Runtime process state shared by configure admission, spawns and startup GC.
#[derive(Clone)]
pub struct ToolchainState {
    inner: Arc<Inner>,
}

impl ToolchainState {
    pub fn new(hook: PathBuf) -> Self {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_default();
        let hook_env = crate::agent_env::agent_base_env(crate::agent_env::configured_passthrough());
        let var = |key: &str| {
            hook_env
                .iter()
                .find(|(name, _)| name == key)
                .map(|(_, value)| value.clone())
        };
        let data = installed::data_dir(&home, var);
        let system_data = installed::system_data_dir(var);
        Self::with_paths(hook, home, data, system_data)
    }

    #[cfg(test)]
    pub(crate) fn with_home(hook: PathBuf, home: PathBuf) -> Self {
        let data = installed::data_dir(&home, |_| None);
        Self::with_paths(hook, home, data, None)
    }

    fn with_paths(
        hook: PathBuf,
        home: PathBuf,
        mise_data: Option<PathBuf>,
        mise_system_data: Option<PathBuf>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                hook,
                home,
                mise_data,
                mise_system_data,
                instance_id: Uuid::new_v4(),
                shutdown: watch::channel(false).0,
                started: Instant::now(),
                gate: Mutex::new(Gate::default()),
                changed: watch::channel(()).0,
                settled: watch::channel(None).0,
                ready: watch::channel(None).0,
            }),
        }
    }

    pub(crate) fn instance_id(&self) -> Uuid {
        self.inner.instance_id
    }

    #[cfg(test)]
    fn subscribe_settled(&self) -> watch::Receiver<Option<Arc<RetentionMap>>> {
        self.inner.settled.subscribe()
    }

    pub(crate) fn subscribe_ready(&self) -> watch::Receiver<Option<ToolchainsInstallOutcome>> {
        self.inner.ready.subscribe()
    }

    /// Only this process's complete configuration can authorize deletion.
    /// Register its pass under the admission lock so an incomplete list can revoke it.
    pub(crate) async fn gc_decision(&self, lease: DeletionLease) -> GcDecision {
        let deadline = self.inner.started + TOOLCHAIN_GC_SETTLE_TIMEOUT;
        let mut changed = self.inner.changed.subscribe();
        loop {
            {
                let mut gate = self.inner.gate.lock().unwrap();
                self.close_if_due(&mut gate);
                if gate.retention_incomplete || gate.indeterminate {
                    return GcDecision::Skip;
                }
                if let Some(map) = gate.committed.clone() {
                    gate.deletion = Some(lease);
                    return GcDecision::Committed(map);
                }
                if gate.closed || Instant::now() >= deadline {
                    return GcDecision::Skip;
                }
            }
            let _ = tokio::time::timeout_at(deadline, changed.changed()).await;
        }
    }
}

impl ToolchainState {
    pub(crate) fn mark_admitted(&self) {
        let mut gate = self.inner.gate.lock().unwrap();
        if gate.admitted.is_some() {
            return;
        }
        let now = Instant::now();
        gate.admitted = Some(now);
        let state = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep_until(now + TOOLCHAIN_SPAWN_SETTLE_TIMEOUT).await;
            state.close_if_due(&mut state.inner.gate.lock().unwrap());
        });
    }

    /// Cancel apply and install immediately, but leave waiting spawns parked
    /// until the draining notice has been sent.
    pub fn cancel_pending(&self) {
        let _gate = self.inner.gate.lock().unwrap();
        self.inner.shutdown.send_replace(true);
    }

    pub fn stop(&self) {
        self.cancel_pending();
        let mut gate = self.inner.gate.lock().unwrap();
        gate.closed = true;
        if (gate.committed.is_some() || gate.indeterminate) && self.inner.ready.borrow().is_none() {
            self.inner
                .ready
                .send_replace(Some(ToolchainsInstallOutcome::Failed));
        }
        self.inner.changed.send_replace(());
    }

    fn close_if_due(&self, gate: &mut Gate) {
        if !gate.closed
            && !gate.indeterminate
            && !*self.inner.shutdown.borrow()
            && gate.in_flight.is_none()
            && gate.committed.is_none()
            && gate
                .admitted
                .is_some_and(|at| Instant::now() >= at + TOOLCHAIN_SPAWN_SETTLE_TIMEOUT)
        {
            gate.closed = true;
            self.inner.changed.send_replace(());
            tracing::info!(
                "startup toolchain admission window closed; keeping the existing configuration"
            );
        }
    }

    pub(crate) fn status_changes(&self) -> watch::Receiver<()> {
        self.inner.changed.subscribe()
    }

    pub(crate) fn status_frames(&self) -> Vec<StatusFrame> {
        self.inner.gate.lock().unwrap().status.clone()
    }

    pub(crate) fn release_status(&self, id: Uuid) -> bool {
        let mut gate = self.inner.gate.lock().unwrap();
        let before = gate.status.len();
        gate.status.retain(|frame| frame.id != id);
        before != gate.status.len()
    }

    fn freeze_status(gate: &mut Gate, signal: Signal) {
        let id = Uuid::new_v4();
        let envelope = wire::signal_to_wire(&signal, None)
            .into_envelope(id)
            .with_delivery_metadata(crate::types::emission_time_ms(), None);
        let mut value = serde_json::to_value(envelope).expect("toolchain status serializes");
        crate::redaction::redact_content_json(&mut value);
        gate.status.push(StatusFrame {
            id,
            json: Arc::from(serde_json::to_string(&value).expect("toolchain status serializes")),
        });
    }

    /// Wait after publishing the spawn reservation, so StopAgent can cancel
    /// the exact execution without waiting for installation or a command lane.
    pub(crate) async fn wait_for_spawn(
        &self,
        waiter: Option<ToolchainWaiter>,
        cancel: &AtomicBool,
        notify: &Notify,
    ) -> bool {
        let mut changed = self.inner.changed.subscribe();
        let registration = {
            let mut gate = self.inner.gate.lock().unwrap();
            self.close_if_due(&mut gate);
            if self.is_ready(&gate) || cancel.load(Ordering::SeqCst) {
                return !cancel.load(Ordering::SeqCst) && !*self.inner.shutdown.borrow();
            }
            waiter.map(|waiter| {
                gate.waiters.insert(waiter.clone());
                Registration {
                    state: self,
                    waiter,
                }
            })
        };
        let _registration = registration;

        loop {
            let cancelled = notify.notified();
            tokio::pin!(cancelled);
            cancelled.as_mut().enable();
            if cancel.load(Ordering::SeqCst) {
                return false;
            }
            {
                let gate = self.inner.gate.lock().unwrap();
                if self.is_ready(&gate) {
                    return !*self.inner.shutdown.borrow();
                }
            }
            tokio::select! {
                _ = changed.changed() => {}
                _ = cancelled => {}
            }
        }
    }

    fn is_ready(&self, gate: &Gate) -> bool {
        gate.closed || (!*self.inner.shutdown.borrow() && self.inner.ready.borrow().is_some())
    }

    pub(crate) async fn apply(
        &self,
        runtime_dir: PinnedRoot,
        repos_root: PinnedRoot,
        pins: Vec<ToolchainPin>,
        policies: crate::types::RepoRetentionPolicies,
        retention_complete: bool,
    ) -> Result<ConfigureToolchainsAckResult, String> {
        let mut shutdown = self.inner.shutdown.subscribe();
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|stop| *stop) => Err("toolchain configuration interrupted by shutdown".into()),
            result = self.apply_inner(
                runtime_dir, pins, policies, retention_complete,
                |private, policies| crate::mise_gc::write_scoped_retention_snapshot(private, repos_root, policies, retention_complete),
                super::config_matches,
            ) => result,
        }
    }

    async fn apply_inner<T, F>(
        &self,
        runtime_dir: PinnedRoot,
        mut pins: Vec<ToolchainPin>,
        repos: T,
        retention_complete: bool,
        write_snapshot: impl FnOnce(PinnedRoot, T) -> F,
        read_witness: impl FnOnce(PathBuf, String) -> std::io::Result<bool> + Send + 'static,
    ) -> Result<ConfigureToolchainsAckResult, String>
    where
        F: std::future::Future<Output = std::io::Result<RetentionMap>>,
    {
        pins.sort();
        pins.dedup();
        let mut changed = self.inner.changed.subscribe();
        let (generation, deletion, early_ack) = loop {
            {
                let mut gate = self.inner.gate.lock().unwrap();
                self.close_if_due(&mut gate);
                if !retention_complete && !gate.retention_incomplete {
                    gate.retention_incomplete = true;
                    self.inner.changed.send_replace(());
                }
                if gate.stalled {
                    return if retention_complete {
                        Ok(ConfigureToolchainsAckResult::Late)
                    } else {
                        Err("toolchain retention writer is stalled".into())
                    };
                }
                if gate.in_flight.is_none() {
                    let early_ack = if gate.closed || gate.indeterminate {
                        Some(ConfigureToolchainsAckResult::Late)
                    } else if gate
                        .latched
                        .as_ref()
                        .is_some_and(|latched| latched != &pins)
                    {
                        tracing::info!("ignoring a different toolchain selection until restart");
                        Some(ConfigureToolchainsAckResult::Ignored)
                    } else if gate.committed.is_some() {
                        Some(ConfigureToolchainsAckResult::AlreadyApplied)
                    } else {
                        gate.latched.get_or_insert_with(|| pins.clone());
                        None
                    };
                    if retention_complete {
                        if let Some(ack) = early_ack {
                            return Ok(ack);
                        }
                    }
                    gate.next_attempt += 1;
                    let generation = gate.next_attempt;
                    gate.in_flight = Some(generation);
                    self.inner.changed.send_replace(());
                    break (generation, gate.deletion.clone(), early_ack);
                }
            }
            let _ = changed.changed().await;
        };
        let mut attempt = Attempt {
            state: self,
            generation,
        };
        if let Some(lease) = deletion {
            tokio::time::timeout(TOOLCHAIN_GC_QUIESCE_TIMEOUT, lease.cancel_and_wait())
                .await
                .map_err(|_| "toolchain GC did not quiesce")?;
        }

        let rendered = if early_ack.is_none() {
            Some(super::render_config(&pins).map_err(|_| "could not render toolchain config")?)
        } else {
            None
        };
        let deadline = Instant::now() + TOOLCHAIN_APPLY_TIMEOUT;
        let map =
            match tokio::time::timeout_at(deadline, write_snapshot(runtime_dir.clone(), repos))
                .await
            {
                Ok(Ok(map)) => map,
                Ok(Err(error)) => {
                    tracing::warn!(%error, "could not persist toolchain retention");
                    return Err("could not persist toolchain retention".into());
                }
                Err(_) => {
                    attempt.close();
                    return Err("toolchain retention write stalled".into());
                }
            };
        if let Some(ack) = early_ack {
            return Ok(ack);
        }
        let selection = Arc::new(installed::Selection::new(
            rendered.expect("admitted configuration renders a selection"),
            pins,
        ));
        let unchanged = {
            let runtime = runtime_dir.clone();
            let inner = self.inner.clone();
            let selection = selection.clone();
            installed::bounded_io(Some(deadline), move || {
                selection.matches(
                    &runtime,
                    &inner.home,
                    inner.mise_data.as_deref(),
                    inner.mise_system_data.as_deref(),
                )
            })
            .await
            .unwrap_or(false)
        };
        let confirmed = if unchanged {
            true
        } else {
            // An unsuccessful reinstall may leave every directory present.
            // Invalidate the old proof before either child can change the store.
            let private = runtime_dir.clone();
            if let Err(error) =
                installed::bounded_io(Some(deadline), move || installed::invalidate(&private)).await
            {
                if error.kind() == std::io::ErrorKind::TimedOut {
                    // The thread may still unlink; don't race it with a retry.
                    attempt.close();
                }
                tracing::warn!(%error, "could not invalidate toolchain install proof");
                return Err("could not invalidate toolchain install proof".into());
            }
            let activation = super::configure(
                &self.inner.hook,
                &self.inner.home,
                selection.rendered.clone(),
                deadline,
                read_witness,
            )
            .await
            .map_err(|error| {
                tracing::warn!(%error, "could not activate toolchain config");
                "could not activate toolchain config"
            })?;
            matches!(activation, super::ConfigureOutcome::Activated)
        };
        let instance_id = self.instance_id();
        let install_run_id = install_run_id();
        {
            let mut gate = self.inner.gate.lock().unwrap();
            if *self.inner.shutdown.borrow() || gate.in_flight != Some(generation) {
                return Err("toolchain configuration interrupted by shutdown".into());
            }
            if confirmed {
                gate.committed = Some(Arc::new(map));
                self.inner.settled.send_replace(gate.committed.clone());
            } else {
                gate.indeterminate = true;
            }
            gate.in_flight = None;
            Self::freeze_status(
                &mut gate,
                Signal::ToolchainsInstallStarted(ToolchainsInstallStarted {
                    install_run_id: install_run_id.clone(),
                    instance_id,
                }),
            );
            if unchanged {
                self.finish_install(
                    &mut gate,
                    ToolchainsInstallFinished {
                        install_run_id: install_run_id.clone(),
                        instance_id,
                        outcome: ToolchainsInstallOutcome::Ok,
                        error: None,
                        error_tail: None,
                        waited_agents: Vec::new(),
                    },
                );
                tracing::info!(
                    "startup toolchains already installed; skipped configure and install"
                );
                return Ok(ConfigureToolchainsAckResult::Applied { install_run_id });
            }
            self.inner.changed.send_replace(());
        }
        let runtime = self.clone();
        let run = install_run_id.clone();
        tokio::spawn(async move {
            runtime
                .install(
                    run,
                    instance_id,
                    runtime_dir,
                    selection,
                    TOOLCHAIN_INSTALL_TIMEOUT,
                )
                .await;
        });
        if confirmed {
            Ok(ConfigureToolchainsAckResult::Applied { install_run_id })
        } else {
            Err("configure outcome indeterminate".into())
        }
    }

    async fn install(
        &self,
        install_run_id: String,
        instance_id: Uuid,
        runtime_dir: PinnedRoot,
        selection: Arc<installed::Selection>,
        budget: Duration,
    ) {
        let mut shutdown = self.inner.shutdown.subscribe();
        let (outcome, error, error_tail) = tokio::select! {
            biased;
            _ = shutdown.wait_for(|stop| *stop) => return,
            result = super::install(&self.inner.hook, budget) => result,
        };
        if outcome == ToolchainsInstallOutcome::Ok {
            let home = self.inner.home.clone();
            if let Err(error) =
                installed::bounded_io(None, move || selection.write(&runtime_dir, &home)).await
            {
                tracing::warn!(%error, "could not persist toolchain install proof");
            }
        }
        let mut gate = self.inner.gate.lock().unwrap();
        if *self.inner.shutdown.borrow() {
            return;
        }
        self.finish_install(
            &mut gate,
            ToolchainsInstallFinished {
                install_run_id,
                instance_id,
                outcome,
                error,
                error_tail,
                waited_agents: Vec::new(),
            },
        );
        tracing::info!(?outcome, "startup toolchain install finished");
    }

    fn finish_install(&self, gate: &mut Gate, mut finished: ToolchainsInstallFinished) {
        finished.waited_agents = std::mem::take(&mut gate.waiters)
            .into_iter()
            .take(MAX_REPORTED_WAITERS)
            .collect();
        let outcome = finished.outcome;
        Self::freeze_status(gate, Signal::ToolchainsInstallFinished(finished));
        self.inner.ready.send_replace(Some(outcome));
        self.inner.changed.send_replace(());
    }
}

struct Registration<'a> {
    state: &'a ToolchainState,
    waiter: ToolchainWaiter,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.state
            .inner
            .gate
            .lock()
            .unwrap()
            .waiters
            .remove(&self.waiter);
    }
}

struct Attempt<'a> {
    state: &'a ToolchainState,
    generation: u64,
}

impl Attempt<'_> {
    fn close(&mut self) {
        let mut gate = self.state.inner.gate.lock().unwrap();
        if gate.in_flight == Some(self.generation) {
            gate.in_flight = None;
            gate.stalled = true;
            self.state.close_if_due(&mut gate);
            self.state.inner.changed.send_replace(());
        }
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        let mut gate = self.state.inner.gate.lock().unwrap();
        if gate.in_flight == Some(self.generation) {
            gate.in_flight = None;
            self.state.close_if_due(&mut gate);
            self.state.inner.changed.send_replace(());
        }
    }
}

fn install_run_id() -> String {
    const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut bytes = [0u8; 16];
    bytes[..6].copy_from_slice(&crate::types::emission_time_ms().to_be_bytes()[2..]);
    bytes[6..].copy_from_slice(&rand::random::<[u8; 10]>());
    let mut value = u128::from_be_bytes(bytes);
    let mut encoded = [b'0'; 26];
    for byte in encoded.iter_mut().rev() {
        *byte = CROCKFORD[(value & 31) as usize];
        value >>= 5;
    }
    String::from_utf8(encoded.to_vec()).expect("ASCII ULID alphabet")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_clock::frozen;
    use serde_json::Value;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    const TICK: Duration = Duration::from_millis(2);

    struct Fixture {
        _tmp: tempfile::TempDir,
        state: ToolchainState,
        private: PinnedRoot,
        config: PathBuf,
        snapshot: PathBuf,
        install_started: PathBuf,
        configure_started: PathBuf,
        release: PathBuf,
    }

    impl Fixture {
        fn new(configure: &str, install: &str) -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().to_owned();
            let private = PinnedRoot::admit(&home.join("private"), true).unwrap();
            let config = home.join(".config/mise/config.toml");
            std::fs::create_dir_all(config.parent().unwrap()).unwrap();
            std::fs::write(&config, "[tools]\nnode = \"22.11.0\"\n").unwrap();
            let snapshot = private.path().join("mise-retention.json");
            let install_started = home.join("install-started");
            let configure_started = home.join("configure-started");
            let release = home.join("release");
            assert!(std::process::Command::new("mkfifo")
                .arg(&release)
                .status()
                .unwrap()
                .success());
            let hook = home.join("unc-toolchain");
            let script = format!(
                "#!/bin/sh\nset -eu\ncase \"$1\" in\nconfigure)\n [ -f '{snapshot}' ]\n : > '{configure_started}'\n {configure}\n ;;\ninstall)\n echo $$ > '{install_started}'\n {install}\n ;;\n*) exit 2 ;;\nesac\n",
                snapshot = snapshot.display(),
                configure_started = configure_started.display(),
                configure = configure.replace("CONFIG", config.to_str().unwrap()).replace("RELEASE", release.to_str().unwrap()),
                install_started = install_started.display(),
                install = install.replace("RELEASE", release.to_str().unwrap()),
            );
            crate::test_exec::install_executable(&hook, &script);
            Self {
                state: ToolchainState::with_home(hook, home),
                _tmp: tmp,
                private,
                config,
                snapshot,
                install_started,
                configure_started,
                release,
            }
        }

        async fn apply(
            &self,
            pins: Vec<ToolchainPin>,
        ) -> Result<ConfigureToolchainsAckResult, String> {
            let mut shutdown = self.state.inner.shutdown.subscribe();
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|stop| *stop) => Err("toolchain configuration interrupted by shutdown".into()),
                result = self.state.apply_inner(
                    self.private.clone(), pins, policy(), true, crate::mise_gc::write_retention_snapshot, super::super::config_matches,
                ) => result,
            }
        }

        fn status(&self) -> Vec<Value> {
            self.state
                .status_frames()
                .iter()
                .map(|frame| {
                    let parsed: wire::SignalEnvelope = serde_json::from_str(&frame.json).unwrap();
                    wire::validate_signal_envelope(&parsed).unwrap();
                    assert_eq!(parsed.signal_id, frame.id);
                    assert!(parsed.ordinal.is_none());
                    serde_json::to_value(parsed).unwrap()
                })
                .collect()
        }

        async fn release(&self) {
            let fifo = self.release.clone();
            tokio::task::spawn_blocking(move || {
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(fifo)
                    .unwrap()
                    .write_all(b"go\n")
                    .unwrap();
            })
            .await
            .unwrap();
        }

        fn marker_path(&self) -> PathBuf {
            self.private.path().join(installed::MARKER_FILE)
        }

        fn seed_install_proof(&self, pins: &[ToolchainPin]) {
            let home = self._tmp.path();
            let rendered = super::super::render_config(pins).unwrap();
            std::fs::write(&self.config, &rendered).unwrap();
            installed::Selection::new(rendered, pins.to_vec())
                .write(&self.private, home)
                .unwrap();
        }

        fn ready(&self) -> watch::Receiver<Option<ToolchainsInstallOutcome>> {
            self.state.subscribe_ready()
        }
    }

    async fn wait_for_path(path: &Path) {
        while !path.exists() {
            tokio::task::yield_now().await;
        }
    }

    fn pin(version: &str) -> ToolchainPin {
        ToolchainPin {
            tool: "jq".into(),
            version: version.into(),
        }
    }

    fn policy() -> RetentionMap {
        RetentionMap::from([("repo-one".into(), Some(7)), ("repo-two".into(), None)])
    }

    fn identity(agent: &str) -> ToolchainWaiter {
        ToolchainWaiter {
            agent_id: agent.into(),
            execution_generation: 9,
            spawn_incarnation_id: Uuid::new_v4(),
        }
    }

    fn expect_ack(ack: ConfigureToolchainsAckResult, outcome: &str) -> Value {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/commands/configure-toolchains.json"
        ))
        .unwrap();
        let mut actual = serde_json::to_value(ack).unwrap();
        let expected = fixture["ackResults"]
            .as_array()
            .unwrap()
            .iter()
            .find(|value| value["outcome"] == outcome)
            .unwrap();
        if outcome == "applied" {
            assert_eq!(actual["installRunId"].as_str().unwrap().len(), 26);
            actual["installRunId"] = expected["installRunId"].clone();
        }
        assert_eq!(&actual, expected);
        actual
    }

    #[tokio::test]
    async fn unchanged_toolchains_commit_and_release_waiters_without_running_children() {
        frozen(async {
            for pins in [
                vec![],
                vec![
                    ToolchainPin {
                        tool: "aqua:jqlang/jq".into(),
                        version: "1.7.1".into(),
                    },
                    pin("1.7.1"),
                ],
            ] {
                let mut fx = Fixture::new("exit 31", "exit 32");
                let data = fx._tmp.path().join("custom-mise-data");
                fx.state = ToolchainState::with_paths(
                    fx.state.inner.hook.clone(),
                    fx._tmp.path().to_owned(),
                    Some(data.clone()),
                    None,
                );
                fx.seed_install_proof(&pins);
                if !pins.is_empty() {
                    for directory in ["aqua-jqlang-jq", "jq"] {
                        std::fs::create_dir_all(data.join("installs").join(directory).join("1.7.1"))
                            .unwrap();
                    }
                }
                fx.state.mark_admitted();
                let cancel = AtomicBool::new(false);
                let wake = Notify::new();
                let waiter = identity("15");
                let waiting = fx.state.wait_for_spawn(Some(waiter.clone()), &cancel, &wake);
                tokio::pin!(waiting);
                assert!(futures_util::poll!(&mut waiting).is_pending());
                let ack = fx.apply(pins.clone()).await.unwrap();
                let ConfigureToolchainsAckResult::Applied { install_run_id } = &ack else {
                    panic!("{ack:?}");
                };
                let [started, finished] = fx.status().try_into().unwrap_or_else(|frames: Vec<Value>| {
                    panic!("expected both status frames, got {frames:?}")
                });
                assert_eq!(started["signal"]["type"], "ToolchainsInstallStarted");
                assert_eq!(finished["signal"]["type"], "ToolchainsInstallFinished");
                for frame in [&started, &finished] {
                    assert_eq!(frame["signal"]["installRunId"], *install_run_id);
                    assert_eq!(frame["signal"]["instanceId"], fx.state.instance_id().to_string());
                }
                assert_eq!(finished["signal"]["outcome"], "ok");
                assert!(finished["signal"].get("errorTail").is_none());
                assert_eq!(finished["signal"]["waitedAgents"], serde_json::json!([waiter]));
                assert!(matches!(futures_util::poll!(&mut waiting), std::task::Poll::Ready(true)));
                assert_eq!(*fx.ready().borrow(), Some(ToolchainsInstallOutcome::Ok));
                assert!(fx.snapshot.exists());
                let (lease, _pass) = DeletionLease::new();
                assert!(matches!(fx.state.gc_decision(lease).await, GcDecision::Committed(map) if *map == policy()));
                assert!(!fx.configure_started.exists());
                assert!(!fx.install_started.exists());
                expect_ack(ack, "applied");
                expect_ack(fx.apply(pins).await.unwrap(), "alreadyApplied");
            }
        }).await;
    }

    #[tokio::test]
    async fn toolchain_global_fragments_force_install_even_with_a_matching_marker() {
        frozen(async {
            for (fragment, pins) in [
                ("conf.d/extra.toml", vec![]),
                ("conf.d/bundle/mise.toml", vec![]),
                ("conf.d/README", vec![]),
                ("config.local.toml", vec![pin("1.7.1")]),
                ("mise.toml", vec![pin("1.7.1")]),
                ("mise.local.toml", vec![pin("1.7.1")]),
                ("mise.work.local.toml", vec![pin("1.7.1")]),
                ("config.work.toml", vec![pin("1.7.1")]),
                ("config.override.toml", vec![pin("1.7.1")]),
                ("config.work.override.toml", vec![pin("1.7.1")]),
                ("conf.d", vec![pin("1.7.1")]),
            ] {
                let fx = Fixture::new("cat > 'CONFIG.tmp'; mv 'CONFIG.tmp' 'CONFIG'", ":");
                fx.seed_install_proof(&pins);
                std::fs::create_dir_all(
                    fx.state
                        .inner
                        .mise_data
                        .as_ref()
                        .unwrap()
                        .join("installs/jq/1.7.1"),
                )
                .unwrap();
                let fragment_path = fx.config.parent().unwrap().join(fragment);
                std::fs::create_dir_all(fragment_path.parent().unwrap()).unwrap();
                std::fs::write(fragment_path, "[tools]\njq = \"1.7.1\"\n").unwrap();
                fx.state.mark_admitted();
                expect_ack(fx.apply(pins).await.unwrap(), "applied");
                assert_eq!(
                    *fx.ready().wait_for(Option::is_some).await.unwrap(),
                    Some(ToolchainsInstallOutcome::Ok),
                    "{fragment}",
                );
                assert!(fx.configure_started.exists(), "{fragment}");
                assert!(fx.install_started.exists(), "{fragment}");
                assert!(!fx.marker_path().exists(), "{fragment}");
            }
        })
        .await;
    }

    #[tokio::test]
    async fn toolchain_system_store_satisfies_pin_when_the_user_store_is_absent() {
        frozen(async {
            let mut fx = Fixture::new("exit 31", "exit 32");
            let user = fx._tmp.path().join("user-mise-data");
            let system = fx._tmp.path().join("system-mise-data");
            fx.state = ToolchainState::with_paths(
                fx.state.inner.hook.clone(),
                fx._tmp.path().to_owned(),
                Some(user.clone()),
                Some(system.clone()),
            );
            let pins = vec![pin("1.7.1")];
            fx.seed_install_proof(&pins);
            std::fs::create_dir_all(system.join("installs/jq/1.7.1")).unwrap();
            std::fs::create_dir(fx.config.parent().unwrap().join("conf.d")).unwrap();
            fx.state.mark_admitted();
            expect_ack(fx.apply(pins).await.unwrap(), "applied");
            assert!(!user.exists());
            assert_eq!(*fx.ready().borrow(), Some(ToolchainsInstallOutcome::Ok));
            assert!(!fx.configure_started.exists());
            assert!(!fx.install_started.exists());
        })
        .await;
    }

    #[tokio::test]
    async fn toolchain_install_proof_misses_fall_back_and_success_records_the_selection() {
        frozen(async {
            let pins = vec![pin("1.6.0"), pin("1.7.1")];
            let rendered = super::super::render_config(&pins).unwrap();
            for miss in ["directory", "config", "hash", "corrupt", "oversized", "config symlink"] {
                let fx = Fixture::new("cat > 'CONFIG.tmp'; mv 'CONFIG.tmp' 'CONFIG'", ":");
                fx.seed_install_proof(&pins);
                let dirs = fx.state.inner.mise_data.as_ref().unwrap().join("installs/jq");
                std::fs::create_dir_all(dirs.join("1.7.1")).unwrap();
                if miss != "directory" {
                    std::fs::create_dir_all(dirs.join("1.6.0")).unwrap();
                }
                match miss {
                    "config" => std::fs::write(&fx.config, format!("{rendered}\n")).unwrap(),
                    "hash" => {
                        let mut marker: Value =
                            serde_json::from_slice(&std::fs::read(fx.marker_path()).unwrap()).unwrap();
                        marker["configSha256"] = Value::String("0".repeat(64));
                        std::fs::write(fx.marker_path(), serde_json::to_vec(&marker).unwrap()).unwrap();
                    }
                    "corrupt" => std::fs::write(fx.marker_path(), b"{corrupt").unwrap(),
                    "oversized" => {
                        let mut bytes = std::fs::read(fx.marker_path()).unwrap();
                        bytes.resize(65_537, b' ');
                        std::fs::write(fx.marker_path(), bytes).unwrap();
                    }
                    "config symlink" => {
                        let target = fx.config.with_extension("saved");
                        std::fs::rename(&fx.config, &target).unwrap();
                        std::os::unix::fs::symlink(target, &fx.config).unwrap();
                    }
                    "directory" => {}
                    _ => unreachable!(),
                }
                fx.state.mark_admitted();
                expect_ack(fx.apply(vec![pin("1.7.1"), pin("1.6.0"), pin("1.7.1")]).await.unwrap(), "applied");
                assert_eq!(
                    *fx.ready().wait_for(Option::is_some).await.unwrap(),
                    Some(ToolchainsInstallOutcome::Ok),
                    "{miss}",
                );
                assert!(fx.configure_started.exists(), "{miss}");
                assert!(fx.install_started.exists(), "{miss}");
                use sha2::{Digest as _, Sha256};
                let marker: Value =
                    serde_json::from_slice(&std::fs::read(fx.marker_path()).unwrap()).unwrap();
                assert_eq!(marker, serde_json::json!({
                    "version": 1,
                    "configSha256": crate::wire::lowercase_hex(&Sha256::digest(rendered.as_bytes())),
                    "tools": pins,
                }));
                assert_eq!(
                    std::fs::metadata(fx.marker_path()).unwrap().permissions().mode() & 0o777,
                    0o600,
                );
            }
        }).await;
    }

    #[tokio::test]
    async fn failed_toolchain_reinstall_cannot_reuse_a_matching_marker() {
        frozen(async {
            let fx = Fixture::new(
                "cat > 'CONFIG'",
                "mkdir -p \"${0%/*}/.local/share/mise/installs/jq/1.7.1\"; exit 9",
            );
            let pins = vec![pin("1.7.1")];
            fx.seed_install_proof(&pins);
            fx.state.mark_admitted();
            expect_ack(fx.apply(pins.clone()).await.unwrap(), "applied");
            assert_eq!(
                *fx.ready().wait_for(Option::is_some).await.unwrap(),
                Some(ToolchainsInstallOutcome::Failed),
            );
            // A failed installer can leave the installation directory present.
            assert!(fx
                .state
                .inner
                .mise_data
                .as_ref()
                .unwrap()
                .join("installs/jq/1.7.1")
                .is_dir());
            assert_eq!(
                std::fs::read_to_string(&fx.config).unwrap(),
                super::super::render_config(&pins).unwrap()
            );
            assert!(!fx.marker_path().exists());
        })
        .await;
    }

    #[tokio::test]
    async fn apply_commits_before_install_and_reports_only_waiting_executions() {
        frozen(async {
            let fx = Fixture::new("cat > 'CONFIG.tmp'; mv 'CONFIG.tmp' 'CONFIG'", "read answer < 'RELEASE'");
            fx.state.mark_admitted();
            let first_pins = vec![pin("1.7.1"), pin("1.6.0"), pin("1.7.1")];
            let retry_pins = vec![pin("1.6.0"), pin("1.7.1")];
            let cancel = AtomicBool::new(false);
            let stopped = AtomicBool::new(false);
            let wake = Notify::new();
            let waiter = identity("42");
            let waiting = fx.state.wait_for_spawn(Some(waiter.clone()), &cancel, &wake);
            let cancelled = fx.state.wait_for_spawn(Some(identity("99")), &stopped, &wake);
            tokio::pin!(waiting, cancelled);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            assert!(futures_util::poll!(&mut cancelled).is_pending());

            let (first, second) = tokio::join!(fx.apply(first_pins), fx.apply(retry_pins));
            let first = first.unwrap();
            let ConfigureToolchainsAckResult::Applied { install_run_id } = &first else {
                panic!("{first:?}");
            };
            let install_run_id = install_run_id.clone();
            expect_ack(first, "applied");
            expect_ack(second.unwrap(), "alreadyApplied");
            expect_ack(fx.apply(vec![pin("2.1.0")]).await.unwrap(), "ignored");
            assert_eq!(*fx.state.subscribe_settled().borrow(), Some(Arc::new(policy())));
            let (lease, _pass) = DeletionLease::new();
            assert!(matches!(fx.state.gc_decision(lease).await, GcDecision::Committed(map) if *map == policy()));
            assert!(fx.snapshot.exists());
            let actual: toml::Table = std::fs::read_to_string(&fx.config).unwrap().parse().unwrap();
            assert_eq!(actual["tools"]["jq"].as_array().unwrap(), &[toml::Value::from("1.6.0"), toml::Value::from("1.7.1")]);
            let started = fx.status();
            assert_eq!(started.len(), 1);
            assert_eq!(started[0]["signal"]["type"], "ToolchainsInstallStarted");
            assert_eq!(started[0]["signal"]["installRunId"], install_run_id);
            assert_eq!(started[0]["signal"]["instanceId"], fx.state.instance_id().to_string());

            stopped.store(true, Ordering::SeqCst);
            wake.notify_waiters();
            assert!(!cancelled.await);
            wait_for_path(&fx.install_started).await;
            tokio::time::advance(Duration::from_secs(9 * 60)).await;
            assert!(futures_util::poll!(&mut waiting).is_pending());
            fx.release().await;
            assert!(waiting.await);
            assert!(fx.state.wait_for_spawn(Some(identity("41")), &cancel, &wake).await);

            let statuses = fx.status();
            assert_eq!(statuses.len(), 2);
            assert_eq!(statuses[0], started[0]);
            let terminal = &statuses[1]["signal"];
            assert_eq!(terminal["type"], "ToolchainsInstallFinished");
            assert_eq!(terminal["outcome"], "ok");
            assert_eq!(terminal["waitedAgents"], serde_json::json!([waiter]));
            assert!(terminal.get("errorTail").is_none());
            assert!(fx.state.release_status(started[0]["signalId"].as_str().unwrap().parse().unwrap()));
            assert_eq!(fx.status(), vec![statuses[1].clone()]);
        }).await;
    }

    #[tokio::test]
    async fn revoked_gc_lease_is_kept_across_quiesce_timeouts() {
        frozen(async {
            let fx = Fixture::new("cat > 'CONFIG'", ":");
            expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "applied");
            let (lease, pass) = DeletionLease::new();
            assert!(matches!(
                fx.state.gc_decision(lease).await,
                GcDecision::Committed(_)
            ));
            let repos = PinnedRoot::admit(fx._tmp.path(), false).unwrap();
            let apply = || {
                fx.state.apply(
                    fx.private.clone(),
                    repos.clone(),
                    vec![pin("1.7.1")],
                    Default::default(),
                    false,
                )
            };
            let original = std::fs::read(&fx.snapshot).unwrap();
            for _ in 0..2 {
                let next = apply();
                tokio::pin!(next);
                assert!(futures_util::poll!(&mut next).is_pending());
                assert!(pass.is_cancelled());
                tokio::time::advance(TOOLCHAIN_GC_QUIESCE_TIMEOUT + TICK).await;
                assert_eq!(next.await.unwrap_err(), "toolchain GC did not quiesce");
                assert_eq!(std::fs::read(&fx.snapshot).unwrap(), original);
            }
            let (lease, _pass) = DeletionLease::new();
            assert!(matches!(
                fx.state.gc_decision(lease).await,
                GcDecision::Skip
            ));
            drop(pass);
            expect_ack(apply().await.unwrap(), "alreadyApplied");
        })
        .await;
    }

    #[tokio::test]
    async fn no_attempt_at_the_admission_cutoff_opens_gate_once() {
        frozen(async {
            let fx = Fixture::new("cat > 'CONFIG'", ":");
            fx.state.mark_admitted();
            let cancel = AtomicBool::new(false);
            let wake = Notify::new();
            let wait = fx.state.wait_for_spawn(None, &cancel, &wake);
            tokio::pin!(wait);
            assert!(futures_util::poll!(&mut wait).is_pending());
            tokio::time::advance(TOOLCHAIN_SPAWN_SETTLE_TIMEOUT + TICK).await;
            assert!(wait.await);
            // Reconnect must not reset admission or write either file.
            fx.state.mark_admitted();
            expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "late");
            assert!(!fx.snapshot.exists());
            assert!(!fx.configure_started.exists());
            let (lease, _pass) = DeletionLease::new();
            assert!(matches!(
                fx.state.gc_decision(lease).await,
                GcDecision::Skip
            ));
        })
        .await;
    }

    #[tokio::test]
    async fn snapshot_error_preserves_config_and_only_the_same_selection_can_retry() {
        frozen(async {
            let fx = Fixture::new("cat > 'CONFIG'", ":");
            let original = std::fs::read(&fx.config).unwrap();
            fx.state.mark_admitted();
            let rejected = fx
                .state
                .apply_inner(
                    fx.private.clone(),
                    vec![pin("1.7.1")],
                    policy(),
                    true,
                    |_, _| async { Err(std::io::Error::other("snapshot write rejected")) },
                    super::super::config_matches,
                )
                .await;
            assert_eq!(
                rejected.unwrap_err(),
                "could not persist toolchain retention"
            );
            assert!(!fx.configure_started.exists());
            assert!(!fx.install_started.exists());
            assert_eq!(std::fs::read(&fx.config).unwrap(), original);
            expect_ack(fx.apply(vec![pin("1.6.0")]).await.unwrap(), "ignored");
            assert!(!fx.snapshot.exists());
            expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "applied");
        })
        .await;
    }

    #[tokio::test]
    async fn stalled_snapshot_never_launches_configure_or_a_late_install() {
        frozen(async {
            let fx = Fixture::new("cat > 'CONFIG'", "exit 9");
            let original = std::fs::read(&fx.config).unwrap();
            fx.state.mark_admitted();
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            let attempt = fx.state.apply_inner(
                fx.private.clone(),
                vec![pin("1.7.1")],
                policy(),
                true,
                |_, repos| async {
                    let _ = rx.await;
                    Ok(repos)
                },
                super::super::config_matches,
            );
            tokio::pin!(attempt);
            assert!(futures_util::poll!(&mut attempt).is_pending());
            tokio::time::advance(TOOLCHAIN_APPLY_TIMEOUT + TICK).await;
            assert_eq!(
                attempt.await.unwrap_err(),
                "toolchain retention write stalled"
            );
            assert!(tx.send(()).is_err());
            assert!(fx.state.subscribe_settled().borrow().is_none());
            assert!(fx.status().is_empty());
            assert!(!fx.configure_started.exists());
            assert_eq!(std::fs::read(&fx.config).unwrap(), original);
            expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "late");
            let wake = Notify::new();
            let cancel = AtomicBool::new(false);
            let waiting = fx.state.wait_for_spawn(None, &cancel, &wake);
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            tokio::time::advance(TOOLCHAIN_SPAWN_SETTLE_TIMEOUT - TOOLCHAIN_APPLY_TIMEOUT).await;
            assert!(waiting.await);
            let (lease, _pass) = DeletionLease::new();
            assert!(matches!(
                fx.state.gc_decision(lease).await,
                GcDecision::Skip
            ));
        })
        .await;
    }

    #[tokio::test]
    async fn stalled_toolchain_activation_witness_installs_conservatively_without_committing_gc() {
        frozen(async {
            let fx = Fixture::new(
                "cat > 'CONFIG.tmp'; mv 'CONFIG.tmp' 'CONFIG'; exit 9",
                "read answer < 'RELEASE'",
            );
            fx.state.mark_admitted();
            let cancel = AtomicBool::new(false);
            let wake = Notify::new();
            let identity = identity("42");
            let waiter = fx
                .state
                .wait_for_spawn(Some(identity.clone()), &cancel, &wake);
            tokio::pin!(waiter);
            assert!(futures_util::poll!(&mut waiter).is_pending());

            let (entered, witness_wait) = tokio::sync::oneshot::channel();
            let (release, hold) = std::sync::mpsc::channel();
            let (done, finished) = tokio::sync::oneshot::channel();
            let apply = fx.state.apply_inner(
                fx.private.clone(),
                vec![pin("1.7.1")],
                policy(),
                true,
                crate::mise_gc::write_retention_snapshot,
                move |home, rendered| {
                    entered.send(()).unwrap();
                    let _ = hold.recv();
                    let matches = super::super::config_matches(home, rendered);
                    let _ = done.send(matches.as_ref().is_ok_and(|&matched| matched));
                    matches
                },
            );
            tokio::pin!(apply);
            tokio::select! {
                result = &mut apply => panic!("configure completed early: {result:?}"),
                entered = witness_wait => entered.unwrap(),
            }
            assert!(!fx.install_started.exists());
            tokio::time::advance(super::super::TOOLCHAIN_WITNESS_TIMEOUT + TICK).await;
            assert_eq!(apply.await.unwrap_err(), "configure outcome indeterminate");
            wait_for_path(&fx.install_started).await;
            assert!(futures_util::poll!(&mut waiter).is_pending());
            assert!(fx.state.subscribe_settled().borrow().is_none());
            assert_eq!(fx.status().len(), 1);
            expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "late");
            expect_ack(fx.apply(vec![pin("1.6.0")]).await.unwrap(), "late");
            let (lease, _pass) = DeletionLease::new();
            assert!(matches!(
                fx.state.gc_decision(lease).await,
                GcDecision::Skip
            ));

            release.send(()).unwrap();
            assert!(
                finished.await.unwrap(),
                "the unconfirmed config is indeed active"
            );
            assert!(fx.state.subscribe_settled().borrow().is_none());
            assert_eq!(fx.status().len(), 1);
            assert!(futures_util::poll!(&mut waiter).is_pending());
            fx.release().await;
            assert!(waiter.await);
            let statuses = fx.status();
            assert_eq!(statuses.len(), 2);
            assert_eq!(statuses[1]["signal"]["type"], "ToolchainsInstallFinished");
            assert_eq!(
                statuses[1]["signal"]["waitedAgents"],
                serde_json::json!([identity])
            );
        })
        .await;
    }

    #[tokio::test]
    async fn configure_deadline_distinguishes_before_and_after_rename() {
        frozen(async {
            for activated in [false, true] {
                let configure = if activated {
                    "cat > 'CONFIG.tmp'; mv 'CONFIG.tmp' 'CONFIG'; : > 'CONFIG.ready'; exec /bin/sleep 600"
                } else {
                    "cat > 'CONFIG.tmp'; : > 'CONFIG.ready'; exec /bin/sleep 600"
                };
                let fx = Fixture::new(configure, ":");
                let original = std::fs::read(&fx.config).unwrap();
                fx.state.mark_admitted();
                let apply = fx.apply(vec![pin("1.7.1")]);
                tokio::pin!(apply);
                let marker = fx.config.with_extension("toml.ready");
                tokio::select! {
                    result = &mut apply => panic!("configure completed early: {result:?}"),
                    _ = wait_for_path(&marker) => {}
                }
                tokio::time::advance(super::super::TOOLCHAIN_CONFIGURE_TIMEOUT + TICK).await;
                if activated {
                    expect_ack(apply.await.unwrap(), "applied");
                    wait_for_path(&fx.install_started).await;
                    let mut ready = fx.state.subscribe_ready();
                    assert_eq!(*ready.wait_for(Option::is_some).await.unwrap(), Some(ToolchainsInstallOutcome::Ok));
                } else {
                    assert_eq!(apply.await.unwrap_err(), "could not activate toolchain config");
                    assert_eq!(std::fs::read(&fx.config).unwrap(), original);
                    assert!(fx.status().is_empty());
                    assert!(!fx.install_started.exists());
                    assert!(fx.snapshot.exists());
                    expect_ack(fx.apply(vec![pin("1.6.0")]).await.unwrap(), "ignored");
                    tokio::time::advance(TOOLCHAIN_SPAWN_SETTLE_TIMEOUT - super::super::TOOLCHAIN_CONFIGURE_TIMEOUT).await;
                    expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "late");
                    let (lease, _pass) = DeletionLease::new();
                    assert!(matches!(fx.state.gc_decision(lease).await, GcDecision::Skip));
                }
            }
        }).await;
    }

    #[tokio::test]
    async fn install_timeout_kills_group_and_shutdown_does_not_queue_terminal() {
        frozen(async {
            for drain in [false, true] {
                let fx = Fixture::new(
                    "cat > 'CONFIG'",
                    "/bin/sleep 3600 & echo $! > 'RELEASE.pid'; wait",
                );
                let pins = vec![pin("1.7.1")];
                fx.seed_install_proof(&pins);
                fx.state.mark_admitted();
                expect_ack(fx.apply(pins).await.unwrap(), "applied");
                let pid_path = fx.release.with_extension("pid");
                let pid = loop {
                    if let Ok(text) = std::fs::read_to_string(&pid_path) {
                        if let Ok(pid) = text.trim().parse::<i32>() {
                            break pid;
                        }
                    }
                    tokio::task::yield_now().await;
                };
                let cancel = AtomicBool::new(false);
                let wake = Notify::new();
                let ready = fx.state.wait_for_spawn(None, &cancel, &wake);
                tokio::pin!(ready);
                assert!(futures_util::poll!(&mut ready).is_pending());
                if drain {
                    fx.state.stop();
                    assert!(!ready.await);
                    assert_eq!(fx.status().len(), 1);
                } else {
                    tokio::time::advance(
                        super::super::TOOLCHAIN_INSTALL_TIMEOUT - Duration::from_secs(1),
                    )
                    .await;
                    assert!(futures_util::poll!(&mut ready).is_pending());
                    tokio::time::advance(Duration::from_secs(1) + TICK).await;
                    assert!(ready.await);
                    assert_eq!(fx.status()[1]["signal"]["outcome"], "timedOut");
                }
                assert!(!fx.marker_path().exists());
                #[cfg(target_os = "linux")]
                loop {
                    // A zombie is already dead even if its new parent has not
                    // collected the exit status.
                    if !std::fs::read_to_string(format!("/proc/{pid}/stat"))
                        .is_ok_and(|stat| !stat.contains(") Z "))
                    {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }
        })
        .await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn install_timeout_finishes_redacting_a_buffered_partial_line() {
        use std::os::unix::fs::OpenOptionsExt;

        frozen(async {
            let fx = Fixture::new(
                "cat > 'CONFIG'",
                "i=1; while [ $i -le 25 ]; do echo line-$i >&2; i=$((i+1)); done; \
                 printf 'boom\\r token=opaque-install-test-secret' >&2; \
                 : > 'RELEASE.ready'; exec /bin/cat 'RELEASE' >/dev/null",
            );
            let budget = Duration::from_millis(20);
            let run = fx.state.install(
                install_run_id(),
                fx.state.instance_id(),
                fx.private.clone(),
                Arc::new(installed::Selection::new(String::new(), Vec::new())),
                budget,
            );
            tokio::pin!(run);
            let partial_read = async {
                wait_for_path(&fx.release.with_extension("ready")).await;
                let pid = std::fs::read_to_string(&fx.install_started).unwrap();
                let stderr = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(format!("/proc/{}/fd/2", pid.trim()))
                    .unwrap();
                // The marker follows the complete write. Check that the
                // collector consumed it without closing the live stderr pipe.
                while rustix::io::ioctl_fionread(&stderr).unwrap() != 0 {
                    tokio::task::yield_now().await;
                }
            };
            tokio::select! {
                () = partial_read => {}
                () = &mut run => panic!("install exited before reading its diagnostic"),
            }
            tokio::time::advance(budget + TICK).await;
            run.await;

            let statuses = fx.status();
            assert_eq!(statuses.len(), 1);
            let signal = &statuses[0]["signal"];
            assert_eq!(signal["type"], "ToolchainsInstallFinished");
            assert_eq!(signal["outcome"], "timedOut");
            let tail = signal["errorTail"].as_str().unwrap();
            assert_eq!(tail.lines().count(), 20);
            assert!(tail.len() <= 2048);
            assert!(tail.ends_with("boom [redacted]"), "{tail}");
            assert!(!tail.contains("opaque-install-test-secret"));
        })
        .await;
    }

    #[tokio::test]
    async fn failed_install_unblocks_spawns_with_bounded_redacted_tail() {
        frozen(async {
            let fx = Fixture::new(
                "cat > 'CONFIG'",
                "i=1; while [ $i -le 25 ]; do echo line-$i >&2; i=$((i+1)); done; echo 'ghp_abcdefghijklmnopqrstuvwxyz https://username:password@example.invalid/path' >&2; exit 4",
            );
            fx.state.mark_admitted();
            expect_ack(fx.apply(vec![pin("1.7.1")]).await.unwrap(), "applied");
            let mut ready = fx.state.subscribe_ready();
            assert_eq!(*ready.wait_for(Option::is_some).await.unwrap(), Some(ToolchainsInstallOutcome::Failed));
            assert!(fx.state.wait_for_spawn(None, &AtomicBool::new(false), &Notify::new()).await);
            let status = fx.status();
            let signal = &status[1]["signal"];
            assert_eq!(signal["outcome"], "failed");
            assert!(signal["error"].as_str().unwrap().contains("exit status: 4"));
            let tail = signal["errorTail"].as_str().unwrap();
            assert_eq!(tail.lines().count(), 20);
            assert!(tail.starts_with("line-7\n"));
            assert!(tail.ends_with("[redacted] https://[redacted]@example.invalid/path"));
            assert!(!tail.contains("ghp_") && !tail.contains("password"));
        }).await;
    }
}
