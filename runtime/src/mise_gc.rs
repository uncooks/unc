//! Stop-time inventory of project toolchains and one-shot startup collection.
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    future::Future,
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use chrono::{DateTime, Utc};
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{sync::oneshot, time::Instant};

use crate::{
    agent_env::{self, MISE_TRUSTED_CONFIG_PATHS},
    repo::{RepoBinding, RepoStore, StoreOwnerMarker},
    safe_remove::PinnedRoot,
    sandbox::{Restriction, Sandbox},
    toolchain::{
        DeletionLease, DeletionPass, GcDecision, RetentionMap, ToolchainState,
        TOOLCHAIN_APPLY_TIMEOUT, TOOLCHAIN_INSTALL_TIMEOUT,
    },
    types::RepoRetentionPolicies,
    ws_client::DrainOutcome,
};

const CALL_TIMEOUT: Duration = Duration::from_secs(3);
const PASS_TIMEOUT: Duration = Duration::from_secs(5);
const PARALLELISM: usize = 8;
const RETENTION: chrono::Duration = chrono::Duration::days(30);
const GC_CALL_TIMEOUT: Duration = Duration::from_secs(30);
const MARKER_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_OUTPUT: usize = 1024 * 1024;
const DATA: &str = "mise-gc.json";
const MARKER: &str = "mise-gc.complete";
const RETENTION_FILE: &str = "mise-retention.json";
// A slash cannot occur in a historical filesystem bucket name.
const VERIFIED_KEY_PREFIX: &str = "physical-v1/";
const UNPROVEN_SCOPE: &str = "physical-scope/unproven";
const BAKED_RUSTUP: &str = "/usr/local/rustup";
const GLOBAL_CONFIG: &str = ".config/mise/config.toml";
const CONFIGS: &[&str] = &[
    ".mise.toml",
    "mise.toml",
    "mise.local.toml",
    ".config/mise.toml",
    "mise/config.toml",
    ".tool-versions",
    "rust-toolchain.toml",
    "rust-toolchain",
];

type Versions = BTreeMap<String, Usage>;
type Listing = BTreeMap<String, Vec<Install>>;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    last_seen: DateTime<Utc>,
    repos: BTreeSet<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    version: u8,
    collected_at: DateTime<Utc>,
    versions: Versions,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RetentionSnapshot {
    version: u8,
    repos: RetentionMap,
}

#[derive(Debug)]
enum SnapshotError {
    Unreadable(io::Error),
    Corrupt,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicLedger<'a> {
    complete: bool,
    completed_at: Option<DateTime<Utc>>,
    versions: &'a Versions,
}

#[derive(Debug, Deserialize)]
struct Install {
    version: String,
    install_path: PathBuf,
    installed: bool,
    #[serde(default)]
    source: Option<serde_json::Value>,
}

struct Candidate {
    dir: PinnedRoot,
    repo: Option<String>,
}

#[derive(Clone)]
pub struct MiseGc {
    sandbox: Arc<Sandbox>,
    repos: PinnedRoot,
    private: PinnedRoot,
    home: PathBuf,
    installs: PathBuf,
    rustup_home: Option<PathBuf>,
    /// The rustup an image bakes. `.unc-baked` names copies of its toolchains
    /// and protects them only while the image still bakes it.
    baked_rustup: PathBuf,
    program: PathBuf,
    #[cfg(test)]
    before_private_write: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub struct StartupGc {
    gc: MiseGc,
    ledger: Ledger,
    retention: Arc<RetentionMap>,
}

#[derive(Default)]
pub struct StopPass {
    // Private data may advance on partial observations, but this timestamp
    // exists only when the whole pass and its write completed in time.
    completed_at: Option<DateTime<Utc>>,
    versions: Versions,
    extra_waited: Duration,
}

impl MiseGc {
    /// Consume the previous shutdown's permit before discovery or agent
    /// admission, even when this invocation can't do GC.
    pub fn prepare(sandbox: Arc<Sandbox>) -> io::Result<(Option<Self>, Option<StartupGc>)> {
        Self::prepare_with(
            sandbox,
            absolute_env("HOME"),
            absolute_env("MISE_DATA_DIR"),
            absolute_env("RUSTUP_HOME"),
            "mise".into(),
        )
    }

    fn prepare_with(
        sandbox: Arc<Sandbox>,
        home: Option<PathBuf>,
        data: Option<PathBuf>,
        rustup_home: Option<PathBuf>,
        program: PathBuf,
    ) -> io::Result<(Option<Self>, Option<StartupGc>)> {
        let repos = PinnedRoot::admit(sandbox.layout().repos_dir(), false)?;
        let private = repos.child(Path::new("runtime"), false)?;
        let permit = consume_marker(&private)?;
        let Some(home) = home else {
            return Ok((None, None));
        };
        let Some(data) = data else {
            return Ok((None, None));
        };
        let gc = Self {
            sandbox,
            repos,
            private,
            home,
            installs: data.join("installs"),
            rustup_home,
            baked_rustup: BAKED_RUSTUP.into(),
            program,
            #[cfg(test)]
            before_private_write: None,
        };
        let startup = (permit && gc.sandbox.abi().is_some())
            .then(|| gc.read_ledger())
            .flatten()
            .and_then(|ledger| match read_retention_snapshot(&gc.private) {
                Ok(retention) => Some(StartupGc {
                    gc: gc.clone(),
                    ledger,
                    retention: Arc::new(effective_policies(retention)),
                }),
                Err(SnapshotError::Unreadable(error)) => {
                    tracing::warn!(%error, "mise GC: cannot read retention snapshot; skipping deletion");
                    None
                }
                Err(SnapshotError::Corrupt) => {
                    tracing::warn!("mise GC: corrupt retention snapshot; skipping deletion");
                    None
                }
            });
        Ok((Some(gc), startup))
    }

    fn read_ledger(&self) -> Option<Ledger> {
        match read_ledger(&self.private) {
            Ok(ledger) => ledger,
            Err(error) => {
                tracing::warn!(%error, "mise GC: cannot read private ledger");
                None
            }
        }
    }

    /// Join collection with the existing stop operation, not with the
    /// lifetime of the native threads performing potentially stalled I/O.
    pub async fn stop_pass(
        &self,
        stop: impl Future<Output = ()>,
        enroll_managed_config: bool,
    ) -> StopPass {
        let deadline = Instant::now() + PASS_TIMEOUT;
        let (stopped, mut pass) = tokio::join!(
            async {
                stop.await;
                Instant::now()
            },
            self.collect_with_enrollment(deadline, Utc::now(), enroll_managed_config),
        );
        pass.extra_waited = Instant::now().saturating_duration_since(stopped);
        pass
    }

    #[cfg(test)]
    async fn collect(&self, deadline: Instant, now: DateTime<Utc>) -> StopPass {
        self.collect_with_enrollment(deadline, now, false).await
    }

    async fn collect_with_enrollment(
        &self,
        deadline: Instant,
        now: DateTime<Utc>,
        enroll_managed_config: bool,
    ) -> StopPass {
        let mut pass = StopPass::default();
        let result = tokio::time::timeout_at(
            deadline,
            self.collect_inner(now, &mut pass, enroll_managed_config),
        )
        .await;
        if !matches!(result, Ok(true)) || Instant::now() >= deadline {
            pass.completed_at = None;
            tracing::warn!("mise GC: incomplete shutdown collection");
        }
        pass
    }

    async fn collect_inner(
        &self,
        now: DateTime<Utc>,
        pass: &mut StopPass,
        enroll_managed_config: bool,
    ) -> bool {
        let gc = self.clone();
        let Ok((candidates, mut complete, prior, sandbox)) = detached(move || {
            let (candidates, complete) = discover(&gc.repos);
            (candidates, complete, gc.read_ledger(), gc.sandbox.tool())
        })
        .await
        else {
            return false;
        };
        pass.versions = prior.map_or_else(BTreeMap::new, |ledger| ledger.versions);
        let mut results = stream::iter(candidates)
            .map(|candidate| {
                let sandbox = &sandbox;
                async move {
                    let result = self
                        .list(
                            sandbox,
                            Some(&candidate.dir.descriptor_path()),
                            CALL_TIMEOUT,
                        )
                        .await;
                    (candidate, result)
                }
            })
            .buffer_unordered(PARALLELISM);
        let mut observed = BTreeSet::new();
        let mut checked = Vec::new();
        while let Some((candidate, result)) = results.next().await {
            match result {
                Ok(listing) => {
                    observed.extend(self.observe(
                        &mut pass.versions,
                        listing,
                        candidate.repo.as_deref(),
                        now,
                    ));
                    checked.push(candidate.dir);
                }
                Err(error) => {
                    complete = false;
                    tracing::warn!(cwd = %candidate.dir.path().display(), %error, "mise GC: candidate failed");
                }
            }
        }
        match self.list(&sandbox, None, CALL_TIMEOUT).await {
            Ok(inventory) => {
                let config = self.home.join(GLOBAL_CONFIG);
                let mut installed = BTreeSet::new();
                for (tool, rows) in inventory {
                    for row in rows.iter().filter(|row| self.user_install(row)) {
                        let key = key(&tool, &row.version);
                        if enroll_managed_config
                            && row
                                .source
                                .as_ref()
                                .and_then(|source| source.get("path"))
                                .and_then(serde_json::Value::as_str)
                                .is_some_and(|path| Path::new(path) == config)
                        {
                            observe_usage(&mut pass.versions, key.clone(), None, now);
                        }
                        installed.insert(key);
                    }
                }
                // A tool can be installed or removed while an agent stops. A
                // version directly observed in this pass retains that evidence.
                pass.versions
                    .retain(|key, _| installed.contains(key) || observed.contains(key));
            }
            Err(error) => {
                complete = false;
                tracing::warn!(%error, "mise GC: installed inventory failed");
            }
        }
        let versions = pass.versions.clone();
        let private = self.private.clone();
        #[cfg(test)]
        let before_write = self.before_private_write.clone();
        let written = detached(move || {
            #[cfg(test)]
            if let Some(before_write) = before_write {
                before_write();
            }
            let all_present = checked.iter().all(|dir| {
                PinnedRoot::admit(dir.path(), false)
                    .and_then(|current| Ok(current.identity()? == dir.identity()?))
                    .unwrap_or(false)
            });
            let data = serde_json::to_vec(&Ledger {
                version: 1,
                collected_at: now,
                versions,
            })?;
            private.write_regular_atomic(Path::new(DATA), &data)?;
            Ok::<_, io::Error>(all_present)
        })
        .await;
        if matches!(written, Ok(Ok(true))) && complete {
            pass.completed_at = Some(now);
            true
        } else {
            if let Ok(Err(error)) = written {
                tracing::warn!(%error, "mise GC: private ledger write failed");
            }
            false
        }
    }

    fn observe(
        &self,
        versions: &mut Versions,
        listing: Listing,
        repo: Option<&str>,
        now: DateTime<Utc>,
    ) -> BTreeSet<String> {
        let mut observed = BTreeSet::new();
        for (tool, rows) in listing {
            for row in rows.iter().filter(|row| self.user_install(row)) {
                let key = key(&tool, &row.version);
                observe_usage(versions, key.clone(), repo, now);
                observed.insert(key);
            }
        }
        observed
    }

    fn user_install(&self, row: &Install) -> bool {
        row.installed
            && row
                .install_path
                .strip_prefix(&self.installs)
                .is_ok_and(|p| {
                    p.components().count() >= 2
                        && p.components()
                            .all(|c| matches!(c, std::path::Component::Normal(_)))
                })
    }

    async fn list(
        &self,
        sandbox: &Restriction,
        cwd: Option<&Path>,
        budget: Duration,
    ) -> io::Result<Listing> {
        let mut cmd = self.command(sandbox, cwd);
        cmd.args([
            "ls",
            if cwd.is_some() {
                "--current"
            } else {
                "--installed"
            },
            "--json",
        ]);
        let output =
            crate::timing::run_with_deadline_async_bounded(&mut cmd, budget, MAX_OUTPUT).await?;
        if !output.status.success() {
            return Err(io::Error::other(format!(
                "mise ls failed: {}",
                output.status
            )));
        }
        Ok(serde_json::from_slice(&output.stdout)?)
    }

    fn command(&self, sandbox: &Restriction, cwd: Option<&Path>) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(&self.program);
        cmd.env_clear()
            .envs(agent_env::agent_base_env(
                agent_env::configured_passthrough(),
            ))
            .current_dir(cwd.unwrap_or(Path::new("/")))
            .process_group(0)
            .env_remove(MISE_TRUSTED_CONFIG_PATHS);
        if cwd.is_some() {
            cmd.envs(agent_env::mise_trust(Some(self.repos.path())))
                .env("MISE_NOT_FOUND_AUTO_INSTALL", "0");
        }
        crate::priority::Tier::Workload.apply_tokio(&mut cmd);
        sandbox.apply_tokio(&mut cmd);
        cmd
    }

    /// This is the last store write during graceful shutdown. The public
    /// projection is never read back and cannot authorize deletion.
    pub async fn finish(
        &self,
        pass: StopPass,
        drain: DrainOutcome,
        close: impl Future<Output = bool>,
        close_deadline: Instant,
    ) {
        let close_finished = close.await;
        let deadline = completion_deadline(Instant::now(), pass.extra_waited, close_deadline);
        let authorize = self.sandbox.abi().is_some()
            && pass.completed_at.is_some()
            && matches!(drain, DrainOutcome::Complete | DrainOutcome::NotReady)
            && close_finished;
        let gc = self.clone();
        wait_for_final_write(deadline, move || gc.publish(pass, authorize)).await;
    }

    fn publish(&self, pass: StopPass, authorize: bool) {
        self.publish_after_public_write(authorize, || self.write_public(&pass));
    }

    fn write_public(&self, pass: &StopPass) -> io::Result<()> {
        let state = PinnedRoot::admit(&self.home, false)?
            .child(Path::new(".local/state/unc-mise"), true)?;
        let data = serde_json::to_vec(&PublicLedger {
            complete: pass.completed_at.is_some(),
            completed_at: pass.completed_at,
            versions: &pass.versions,
        })?;
        state.write_regular_atomic(Path::new("used.json"), &data)
    }

    fn publish_after_public_write(
        &self,
        authorize: bool,
        write_public: impl FnOnce() -> io::Result<()>,
    ) {
        if let Err(error) = write_public() {
            tracing::warn!(%error, "mise GC: public ledger write failed");
        }
        if authorize {
            // The parent is the held runtime-private directory; create_new
            // does not follow an existing symlink even on the leaf.
            if let Err(error) = fs::File::create_new(self.private.descriptor_path().join(MARKER)) {
                tracing::warn!(%error, "mise GC: completion marker write failed");
            }
        }
    }
}

impl StartupGc {
    pub(crate) async fn run(self, toolchains: Option<ToolchainState>) {
        self.run_with_clock(toolchains, Utc::now).await;
    }

    async fn run_with_clock(
        self,
        toolchains: Option<ToolchainState>,
        now: impl FnOnce() -> DateTime<Utc>,
    ) {
        let Some(toolchains) = toolchains else {
            tracing::info!("mise GC: toolchain configuration unavailable; skipping deletion");
            return;
        };
        let (lease, pass) = DeletionLease::new();
        match toolchains.gc_decision(lease).await {
            GcDecision::Skip => {
                tracing::info!(
                    "mise GC: no complete configuration in this process; skipping deletion"
                );
            }
            GcDecision::Committed(retention) => {
                self.run_after_install(toolchains.subscribe_ready(), retention, pass, now)
                    .await;
            }
        }
    }

    async fn run_after_install(
        mut self,
        mut ready: tokio::sync::watch::Receiver<Option<crate::toolchain::ToolchainsInstallOutcome>>,
        retention: Arc<RetentionMap>,
        mut pass: DeletionPass,
        now: impl FnOnce() -> DateTime<Utc>,
    ) {
        // Wait independently of the deletion budget, which begins at listing.
        let budget = TOOLCHAIN_INSTALL_TIMEOUT + TOOLCHAIN_APPLY_TIMEOUT;
        let ready = tokio::select! {
            biased;
            () = pass.cancelled() => return,
            result = tokio::time::timeout(budget, ready.wait_for(Option::is_some)) => result.is_ok_and(|ready| ready.is_ok()),
        };
        if !ready {
            tracing::warn!("mise GC: no install outcome; skipping deletion");
            return;
        }
        self.retention = retention;
        self.delete(now(), Some(pass)).await;
    }

    async fn delete(self, now: DateTime<Utc>, pass: Option<DeletionPass>) {
        let cancelled = || pass.as_ref().is_some_and(DeletionPass::is_cancelled);
        if cancelled() || self.retention.contains_key(UNPROVEN_SCOPE) {
            return;
        }
        // Start the deletion clock with the protection listing, including
        // construction of its tool sandbox.
        let deadline = Instant::now() + crate::toolchain::GC_TIMEOUT;
        let source = Arc::clone(&self.gc.sandbox);
        let Ok(Ok(sandbox)) =
            tokio::time::timeout(GC_CALL_TIMEOUT, detached(move || source.tool())).await
        else {
            return;
        };
        if !sandbox.is_enforced() || cancelled() {
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return;
        }
        let listing = match self
            .gc
            .list(&sandbox, None, GC_CALL_TIMEOUT.min(remaining))
            .await
        {
            Ok(listing) => listing,
            Err(error) => {
                tracing::warn!(%error, "mise GC: protection listing failed");
                return;
            }
        };
        let rustup_home = self.gc.rustup_home.clone();
        let baked_rustup = self.gc.baked_rustup.clone();
        let Ok(Ok(rust)) = tokio::time::timeout_at(
            deadline,
            detached(move || {
                rustup_home
                    .as_deref()
                    .map(|home| protected_rust(home, &baked_rustup))
            }),
        )
        .await
        else {
            return;
        };

        for (tool, rows) in listing {
            let mut by_version = BTreeMap::<_, Vec<_>>::new();
            for row in &rows {
                by_version
                    .entry(row.version.as_str())
                    .or_default()
                    .push(row);
            }
            for (version, rows) in by_version {
                if cancelled() || Instant::now() >= deadline {
                    return;
                }
                let [row] = rows.as_slice() else { continue };
                let Some(usage) = self.ledger.versions.get(&key(&tool, version)) else {
                    continue;
                };
                if row.source.is_some()
                    || !self.gc.user_install(row)
                    || retention(&self.retention, &usage.repos)
                        .is_none_or(|keep| now.signed_duration_since(usage.last_seen) <= keep)
                    || !safe_argument_component(&tool)
                    || !safe_argument_component(version)
                    || (tool == "rust"
                        && !matches!(&rust, Some(Ok(protected)) if !protected.iter().any(|v| rust_matches(v, version))))
                {
                    continue;
                }
                let path = row.install_path.clone();
                let parent = self.gc.installs.join(&tool);
                let expected = parent.join(version);
                let is_rust = tool == "rust";
                if !matches!(
                    tokio::time::timeout_at(
                        deadline,
                        detached(move || exact_install(path, parent, expected, is_rust))
                    )
                    .await,
                    Ok(Ok(true))
                ) {
                    continue;
                }
                let mut cmd = self.gc.command(&sandbox, None);
                cmd.arg("uninstall").arg(key(&tool, version));
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() || cancelled() {
                    return;
                }
                // Let an uninstall already running finish before releasing
                // its deletion lease to a waiting configure.
                match crate::timing::run_with_deadline_async_bounded(
                    &mut cmd,
                    GC_CALL_TIMEOUT.min(remaining),
                    MAX_OUTPUT,
                )
                .await
                {
                    Ok(out) if out.status.success() => {
                        tracing::info!(%tool, %version, "mise GC: removed stale install")
                    }
                    Ok(out) => {
                        tracing::warn!(%tool, %version, status = %out.status, "mise GC: uninstall failed")
                    }
                    Err(error) => {
                        tracing::warn!(%tool, %version, %error, "mise GC: uninstall failed")
                    }
                }
            }
        }
    }
}

fn observe_usage(versions: &mut Versions, key: String, repo: Option<&str>, now: DateTime<Utc>) {
    let usage = versions.entry(key).or_insert_with(|| Usage {
        last_seen: now,
        repos: BTreeSet::new(),
    });
    usage.last_seen = now;
    usage.repos.extend(repo.map(str::to_owned));
}

fn read_ledger(private: &PinnedRoot) -> io::Result<Option<Ledger>> {
    let file = match private.open_regular(Path::new(DATA)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let ledger: Ledger = serde_json::from_reader(io::BufReader::new(file)).map_err(|error| {
        if error.is_io() {
            error.into()
        } else {
            io::Error::new(io::ErrorKind::InvalidData, "invalid mise GC ledger")
        }
    })?;
    if ledger.version != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid mise GC ledger version",
        ));
    }
    Ok(Some(ledger))
}

fn read_retention_snapshot(private: &PinnedRoot) -> Result<RetentionMap, SnapshotError> {
    let file = match private.open_regular(Path::new(RETENTION_FILE)) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(RetentionMap::new()),
        Err(error) => return Err(SnapshotError::Unreadable(error)),
    };
    match serde_json::from_reader::<_, RetentionSnapshot>(io::BufReader::new(file)) {
        Ok(snapshot)
            if snapshot.version == 1
                && snapshot
                    .repos
                    .values()
                    .flatten()
                    .all(|days| (1..=3650).contains(days)) =>
        {
            Ok(snapshot.repos)
        }
        Err(error) if error.is_io() => Err(SnapshotError::Unreadable(error.into())),
        _ => Err(SnapshotError::Corrupt),
    }
}

/// Derive an opaque key bound to the exact physical store and owner. Endpoint
/// aliases only share retention when the resolver proves they reach this store.
fn physical_key(marker: &StoreOwnerMarker) -> String {
    use std::fmt::Write as _;
    let payload = serde_json::to_vec(marker).expect("serializable Git store owner marker");
    let mut key = String::with_capacity(VERIFIED_KEY_PREFIX.len() + 64);
    key.push_str(VERIFIED_KEY_PREFIX);
    for byte in Sha256::digest(payload) {
        write!(key, "{byte:02x}").expect("writing to a String cannot fail");
    }
    key
}

fn effective_policies(mut repos: RetentionMap) -> RetentionMap {
    for (key, days) in &mut repos {
        // Historical bucket keys retain their ledger history, but without an
        // origin/owner/inode witness they cannot authorize deletion.
        if !key.starts_with(VERIFIED_KEY_PREFIX) {
            *days = None;
        }
    }
    repos
}

fn resolve_retention_policies(
    markers: &[StoreOwnerMarker],
    policies: RepoRetentionPolicies,
) -> io::Result<RetentionMap> {
    let by_endpoint = markers
        .iter()
        .map(|marker| (marker.endpoint_key.as_str(), marker))
        .collect::<BTreeMap<_, _>>();
    let mut resolved = RetentionMap::new();
    for ((repo_url, owner), days) in policies {
        let binding = RepoBinding::new(
            &repo_url,
            owner.provider,
            &owner.forge_origin,
            &owner.repository_id,
        )?;
        let Some(marker) = by_endpoint.get(binding.endpoint_key()) else {
            // No physical store: the policy cannot apply to any ledger key.
            continue;
        };
        resolved
            .entry(physical_key(marker))
            .and_modify(|prior| *prior = prior.zip(days).map(|(a, b)| a.max(b)))
            .or_insert(days);
    }
    Ok(resolved)
}

/// Resolve and persist retention without creating stores. An unproven scope
/// leaves prior protection intact, including policies not yet seen in a ledger.
pub(crate) async fn write_scoped_retention_snapshot(
    private: PinnedRoot,
    root: PinnedRoot,
    policies: RepoRetentionPolicies,
    retention_complete: bool,
) -> io::Result<RetentionMap> {
    detached(move || {
        let unproven = || {
            persist_retention_snapshot(
                &private,
                RetentionMap::from([(UNPROVEN_SCOPE.into(), None)]),
                true,
            )
        };
        let map = if retention_complete {
            let resolved = RepoStore::recorded_at(root)
                .and_then(|markers| resolve_retention_policies(&markers, policies));
            match resolved {
                Ok(map) => persist_retention_snapshot(&private, map, false)?,
                Err(error) => {
                    tracing::warn!(%error, "mise GC: retaining prior policy because physical scope is unproven");
                    unproven()?
                }
            }
        } else {
            unproven()?
        };
        Ok(effective_policies(map))
    })
    .await
    .map_err(io::Error::other)?
}

#[cfg(test)]
pub(crate) async fn write_retention_snapshot(
    private: PinnedRoot,
    repos: RetentionMap,
) -> io::Result<RetentionMap> {
    detached(move || persist_retention_snapshot(&private, repos, false))
        .await
        .map_err(io::Error::other)?
}

fn persist_retention_snapshot(
    private: &PinnedRoot,
    mut repos: RetentionMap,
    preserve_all: bool,
) -> io::Result<RetentionMap> {
    match read_retention_snapshot(private) {
        Ok(mut prior) => {
            prior.remove(UNPROVEN_SCOPE);
            prior.retain(|key, _| !repos.contains_key(key));
            if preserve_all {
                repos.append(&mut prior);
            } else if !prior.is_empty() {
                match read_ledger(private) {
                    Ok(Some(ledger)) => {
                        for key in ledger.versions.values().flat_map(|usage| &usage.repos) {
                            if let Some(days) = prior.remove(key) {
                                repos.insert(key.clone(), days);
                            }
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::warn!(%error, "mise GC: cannot read private ledger; carrying all retention policies forward");
                        repos.append(&mut prior);
                    }
                }
            }
        }
        Err(SnapshotError::Unreadable(error)) => return Err(error),
        Err(SnapshotError::Corrupt) => {
            // Usage lacking a proven policy is protected independently.
            tracing::warn!(
                "mise GC: cannot carry policies forward from corrupt retention snapshot"
            );
        }
    }
    let snapshot = RetentionSnapshot { version: 1, repos };
    private.write_regular_atomic(Path::new(RETENTION_FILE), &serde_json::to_vec(&snapshot)?)?;
    Ok(snapshot.repos)
}

fn absolute_env(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn consume_marker(private: &PinnedRoot) -> io::Result<bool> {
    match private.remove_regular(Path::new(MARKER)) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io::Error::new(
            error.kind(),
            format!(
                "cannot consume {}: {error}",
                private.path().join(MARKER).display()
            ),
        )),
    }
}

fn completion_deadline(now: Instant, extra_waited: Duration, close_deadline: Instant) -> Instant {
    (now + MARKER_TIMEOUT.min(PASS_TIMEOUT.saturating_sub(extra_waited))).min(close_deadline)
}

async fn wait_for_final_write(deadline: Instant, write: impl FnOnce() + Send + 'static) {
    let writing = detached(write);
    if Instant::now() < deadline {
        let _ = tokio::time::timeout_at(deadline, writing).await;
    }
}

fn detached<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> oneshot::Receiver<T> {
    let (send, recv) = oneshot::channel();
    if let Err(error) = std::thread::Builder::new()
        .name("unc-mise-io".into())
        .spawn(move || {
            let _ = send.send(work());
        })
    {
        tracing::warn!(%error, "mise GC: cannot start I/O worker");
    }
    recv
}

fn key(tool: &str, version: &str) -> String {
    format!("{tool}@{version}")
}

fn retention(policies: &RetentionMap, repos: &BTreeSet<String>) -> Option<chrono::Duration> {
    let mut longest = None;
    for repo in repos {
        let keep = chrono::Duration::days(i64::from(policies.get(repo).copied().flatten()?));
        longest = Some(longest.map_or(keep, |prior: chrono::Duration| prior.max(keep)));
    }
    Some(longest.unwrap_or(RETENTION))
}

fn safe_argument_component(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+'))
}

fn exact_install(path: PathBuf, parent: PathBuf, expected: PathBuf, is_rust: bool) -> bool {
    if path != expected || !parent.canonicalize().is_ok_and(|real| real == parent) {
        return false;
    }
    fs::symlink_metadata(path).is_ok_and(|meta| {
        if is_rust {
            meta.is_symlink()
        } else {
            meta.is_dir()
        }
    })
}

fn protected_rust(rustup: &Path, baked: &Path) -> io::Result<Vec<String>> {
    fn optional(path: &Path) -> io::Result<Option<String>> {
        use std::{io::Read, os::unix::fs::OpenOptionsExt};
        let file = match fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        // Rustup state is writable by workloads. A non-file or oversized
        // protection record cannot authorize removal of a rust toolchain.
        if !file.metadata()?.is_file() {
            return Err(io::Error::other("invalid rustup protection file"));
        }
        let mut text = String::new();
        file.take(MAX_OUTPUT as u64 + 1).read_to_string(&mut text)?;
        if text.len() > MAX_OUTPUT {
            return Err(io::Error::other("rustup protection file too large"));
        }
        Ok(Some(text))
    }
    // Without the baked rustup the recorded copies are ordinary toolchains.
    let record = if fs::symlink_metadata(baked).is_ok() {
        optional(&rustup.join(".unc-baked"))?
    } else {
        None
    };
    let mut protected = record
        .map(|text| {
            text.lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if let Some(settings) = optional(&rustup.join("settings.toml"))? {
        let settings: toml::Table = toml::from_str(&settings).map_err(io::Error::other)?;
        if let Some(default) = settings.get("default_toolchain") {
            protected.push(
                default
                    .as_str()
                    .ok_or_else(|| io::Error::other("invalid rustup default toolchain"))?
                    .into(),
            );
        }
    }
    Ok(protected)
}

fn rust_matches(name: &str, version: &str) -> bool {
    name == version
        || name
            .strip_prefix(version)
            .is_some_and(|tail| tail.starts_with('-'))
}

fn discover(repos: &PinnedRoot) -> (Vec<Candidate>, bool) {
    let mut out = Vec::new();
    let (keys, mut complete) = match RepoStore::recorded_at(repos.clone()) {
        Ok(markers) => (
            markers
                .iter()
                .map(|marker| (marker.bucket.clone(), physical_key(marker)))
                .collect::<BTreeMap<_, _>>(),
            true,
        ),
        Err(error) => {
            tracing::warn!(%error, "mise GC: workspace scope is unproven");
            (BTreeMap::new(), false)
        }
    };
    for (tree, scratch) in [("worktrees", false), ("agents", true)] {
        match optional_child(repos, Path::new(tree)) {
            Ok(Some(root)) => {
                if let Err(error) = walk_dirs(&root, |name, dir| {
                    if scratch {
                        if let Some(dir) = optional_child(&dir, Path::new("scratch"))? {
                            add_candidate(dir, None, &mut out)?;
                        }
                    } else {
                        let repo = name
                            .into_string()
                            .map_err(|_| io::Error::other("non-UTF-8 repo key"))?;
                        // Tools used by a store without a record are still in use.
                        let key = keys.get(&repo).map(String::as_str);
                        walk_dirs(&dir, |_, dir| add_candidate(dir, key, &mut out))?;
                    }
                    Ok(())
                }) {
                    complete = false;
                    tracing::warn!(%error, tree, "mise GC: workspace walk incomplete");
                }
            }
            Ok(None) => {}
            Err(error) => {
                complete = false;
                tracing::warn!(%error, tree, "mise GC: workspace root unavailable");
            }
        }
    }
    (out, complete)
}

fn optional_child(parent: &PinnedRoot, relative: &Path) -> io::Result<Option<PinnedRoot>> {
    match parent.child(relative, false) {
        Ok(child) => Ok(Some(child)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn walk_dirs(
    root: &PinnedRoot,
    mut visit: impl FnMut(std::ffi::OsString, PinnedRoot) -> io::Result<()>,
) -> io::Result<()> {
    for entry in fs::read_dir(root.descriptor_path())? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            let name = entry.file_name();
            let child = root.child(Path::new(&name), false)?;
            visit(name, child)?;
        }
    }
    Ok(())
}

fn add_candidate(dir: PinnedRoot, repo: Option<&str>, out: &mut Vec<Candidate>) -> io::Result<()> {
    for name in CONFIGS {
        let path = Path::new(name);
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty());
        let parent = match parent {
            Some(parent) => match dir.child(parent, false) {
                Ok(parent) => Some(parent),
                // A file (e.g. a kernel checkout's .config) or a symlink
                // cannot serve as a no-follow config directory.
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                    ) || error.raw_os_error() == Some(libc::ELOOP) =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            },
            None => None,
        };
        let base = parent.as_ref().unwrap_or(&dir).descriptor_path();
        match fs::symlink_metadata(base.join(path.file_name().expect("mise config leaf"))) {
            Ok(_) => {
                out.push(Candidate {
                    dir,
                    repo: repo.map(str::to_owned),
                });
                return Ok(());
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    struct Fixture {
        _temp: tempfile::TempDir,
        gc: MiseGc,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let home = temp.path().canonicalize().unwrap().join("home");
            let repos = home.join("repos");
            let sandbox = Arc::new(Sandbox::new(
                crate::sandbox::Layout::prepare(&repos, &home).unwrap(),
            ));
            let repos = PinnedRoot::admit(&repos, false).unwrap();
            let private = repos.child(Path::new("runtime"), false).unwrap();
            let installs = home.join(".local/share/mise/installs");
            fs::create_dir_all(&installs).unwrap();
            let gc = MiseGc {
                sandbox,
                private,
                repos,
                home: home.clone(),
                installs,
                rustup_home: Some(home.join(".cache/rustup")),
                baked_rustup: temp.path().join("usr/local/rustup"),
                program: temp.path().join("mise"),
                before_private_write: None,
            };
            Self { _temp: temp, gc }
        }

        fn verified_store(&self, bucket: &str, agent_ids: &[&str]) -> StoreOwnerMarker {
            let url = "https://github.com/team/a-b/c";
            let root = self.gc.repos.path();
            let seed = self._temp.path().join("seed");
            fn git(cwd: &Path, args: &[&str]) {
                let output = std::process::Command::new("git")
                    .current_dir(cwd)
                    .args([
                        "-c",
                        "user.name=Fixture",
                        "-c",
                        "user.email=fixture@example.test",
                    ])
                    .args(args)
                    .output()
                    .unwrap();
                assert!(
                    output.status.success(),
                    "git fixture: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
            git(self._temp.path(), &["init", seed.to_str().unwrap()]);
            git(&seed, &["commit", "--allow-empty", "-m", "seed"]);
            let bare = root.join(format!("{bucket}.git"));
            git(
                root,
                &[
                    "clone",
                    "--bare",
                    seed.to_str().unwrap(),
                    bare.to_str().unwrap(),
                ],
            );
            git(&bare, &["config", "remote.origin.url", url]);
            for agent in agent_ids {
                let path = root.join("worktrees").join(bucket).join(agent);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                git(
                    &bare,
                    &[
                        "worktree",
                        "add",
                        "--detach",
                        path.to_str().unwrap(),
                        "HEAD",
                    ],
                );
            }
            let store = RepoStore::open(self.gc.repos.clone()).unwrap();
            let binding = RepoBinding::new(
                url,
                crate::types::GitProviderKind::Github,
                "https://github.com",
                "17",
            )
            .unwrap();
            store.lookup(&binding).unwrap().unwrap().marker().clone()
        }

        fn now(&self) -> DateTime<Utc> {
            "2026-11-19T00:00:00Z".parse().unwrap()
        }

        fn config(&self, path: &str) {
            let path = self.gc.repos.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
        }

        fn script(&self, body: &str) {
            fs::write(&self.gc.program, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
            fs::set_permissions(&self.gc.program, fs::Permissions::from_mode(0o755)).unwrap();
        }

        fn write_json(&self, name: &str, value: &serde_json::Value) -> PathBuf {
            let path = self._temp.path().join(name);
            fs::write(&path, value.to_string()).unwrap();
            path
        }

        fn row(&self, tool: &str, version: &str) -> serde_json::Value {
            serde_json::json!({
                "version": version,
                "install_path": self.gc.installs.join(tool).join(version),
                "installed": true
            })
        }

        fn prepare(&self) -> io::Result<(Option<MiseGc>, Option<StartupGc>)> {
            MiseGc::prepare_with(
                self.gc.sandbox.clone(),
                Some(self.gc.home.clone()),
                self.gc.installs.parent().map(Path::to_owned),
                self.gc.rustup_home.clone(),
                self.gc.program.clone(),
            )
        }

        fn stale_node_ledger(&self) -> Ledger {
            Ledger {
                version: 1,
                collected_at: self.now(),
                versions: BTreeMap::from([(
                    "node@20.0.0".into(),
                    Usage {
                        last_seen: self.now() - chrono::Duration::days(31),
                        repos: BTreeSet::from(["normalized".into()]),
                    },
                )]),
            }
        }

        fn write_ledger(&self, ledger: &Ledger) {
            self.gc
                .private
                .write_regular_atomic(Path::new(DATA), &serde_json::to_vec(ledger).unwrap())
                .unwrap();
        }

        fn startup(&self, ledger: Ledger, retention: RetentionMap) -> StartupGc {
            StartupGc {
                gc: self.gc.clone(),
                ledger,
                retention: Arc::new(retention),
            }
        }

        fn install_fixture(&self, tool: &str, version: &str) -> serde_json::Value {
            fs::create_dir_all(self.gc.installs.join(tool).join(version)).unwrap();
            self.row(tool, version)
        }

        fn log_inventory_and_uninstall(&self, listing: &serde_json::Value) -> PathBuf {
            let inventory = self.write_json("inventory", listing);
            let log = self._temp.path().join("results/calls");
            fs::create_dir_all(log.parent().unwrap()).unwrap();
            self.script(&format!(
                r#"printf '%s\n' "$1:${{2:-}}" >>'{log}'
                case "$1" in
                  ls) exec cat '{inventory}' ;;
                  uninstall) ;;
                  *) exit 1 ;;
                esac"#,
                log = log.display(),
                inventory = inventory.display(),
            ));
            log
        }

        fn marker(&self) -> PathBuf {
            self.gc.private.path().join(MARKER)
        }

        fn public(&self) -> PathBuf {
            self.gc.home.join(".local/state/unc-mise/used.json")
        }
    }

    #[tokio::test]
    async fn mise_gc_retention_uses_longest_repo_policy_and_strict_age_boundary() {
        let fx = Fixture::new();
        let policies = RetentionMap::from([
            ("short".into(), Some(7)),
            ("long".into(), Some(60)),
            ("protected".into(), None),
        ]);
        let ages: &[(&str, i64, &[&str])] = &[
            ("1.0.0", 6, &["short"]),
            ("2.0.0", 7, &["short"]),
            ("3.0.0", 8, &["short"]),
            ("4.0.0", 61, &["short", "long"]),
            ("5.0.0", 59, &["short", "long"]),
            ("6.0.0", 600, &["short", "protected"]),
            ("7.0.0", 29, &["short", "missing"]),
            ("8.0.0", 31, &["missing"]),
            ("9.0.0", 31, &[]),
        ];
        let mut ledger = fx.stale_node_ledger();
        ledger.versions.clear();
        let mut rows = Vec::new();
        for &(version, age, repos) in ages {
            rows.push(fx.install_fixture("node", version));
            ledger.versions.insert(
                key("node", version),
                Usage {
                    last_seen: fx.now() - chrono::Duration::days(age),
                    repos: repos.iter().map(|&repo| repo.to_owned()).collect(),
                },
            );
        }
        let log = fx.log_inventory_and_uninstall(&serde_json::json!({ "node": rows }));
        fx.startup(ledger, policies).delete(fx.now(), None).await;
        if fx.gc.sandbox.abi().is_some() {
            assert_eq!(
                fs::read_to_string(log).unwrap(),
                "ls:--installed\nuninstall:node@3.0.0\nuninstall:node@4.0.0\nuninstall:node@9.0.0\n"
            );
        }
    }

    #[tokio::test]
    async fn mise_gc_persisted_retention_carries_ledger_keys_across_boots() {
        let fx = Fixture::new();
        let mut ledger = fx.stale_node_ledger();
        let repos = &mut ledger.versions.get_mut("node@20.0.0").unwrap().repos;
        repos.extend(["replaced".into(), "removed".into()]);
        fx.write_ledger(&ledger);
        let initial = RetentionMap::from([
            ("normalized".into(), None),
            ("replaced".into(), None),
            ("removed".into(), Some(100)),
        ]);
        write_retention_snapshot(fx.gc.private.clone(), initial)
            .await
            .unwrap();
        ledger
            .versions
            .get_mut("node@20.0.0")
            .unwrap()
            .repos
            .remove("removed");
        fx.write_ledger(&ledger);
        let policy = RetentionMap::from([("replaced".into(), Some(7))]);
        let expected =
            RetentionMap::from([("normalized".into(), None), ("replaced".into(), Some(7))]);
        let listing = serde_json::json!({ "node": [fx.install_fixture("node", "20.0.0")] });
        let log = fx.log_inventory_and_uninstall(&listing);
        for _ in 0..2 {
            fs::File::create_new(fx.marker()).unwrap();
            let (_, startup) = fx.prepare().unwrap();
            let written = write_retention_snapshot(fx.gc.private.clone(), policy.clone())
                .await
                .unwrap();
            assert_eq!(written, expected);
            if let Some(startup) = startup {
                assert_eq!(startup.retention.get("normalized"), Some(&None));
                startup.delete(fx.now(), None).await;
            }
        }
        assert!(!fx.marker().exists());
        if fx.gc.sandbox.abi().is_some() {
            assert_eq!(
                fs::read_to_string(log).unwrap(),
                "ls:--installed\nls:--installed\n"
            );
        }
        assert_eq!(read_retention_snapshot(&fx.gc.private).unwrap(), expected);
        ledger.versions.clear();
        fx.write_ledger(&ledger);
        let written = write_retention_snapshot(fx.gc.private.clone(), policy.clone())
            .await
            .unwrap();
        assert_eq!(written, policy);
    }

    #[tokio::test]
    async fn mise_gc_retired_policy_protects_its_recorded_history() {
        use crate::types::{GitProviderKind, VerifiedRepoOwner};
        let fx = Fixture::new();
        let marker = fx.verified_store("legacy", &[]);
        let physical = physical_key(&marker);
        let owner = |id: &str| VerifiedRepoOwner {
            provider: GitProviderKind::Github,
            forge_origin: "https://github.com".into(),
            repository_id: id.into(),
        };
        let row = |url: &str, id: &str, days| ((url.into(), owner(id)), days);
        let route = "https://github.com/team/a-b/c";
        let alias = "https://www.github.com:443/TEAM/A-B/C.git/";
        let sync = |policies| {
            write_scoped_retention_snapshot(
                fx.gc.private.clone(),
                fx.gc.repos.clone(),
                policies,
                true,
            )
        };
        let mut ledger = fx.stale_node_ledger();
        let a_usage = &mut ledger.versions.get_mut("node@20.0.0").unwrap().repos;
        *a_usage = BTreeSet::from([physical.clone()]);
        assert_eq!(
            retention(&RetentionMap::new(), a_usage),
            None,
            "pending policies protect before first sync"
        );
        fx.write_ledger(&ledger);

        let map = sync(RepoRetentionPolicies::from([
            row(route, "17", Some(7)),
            row(alias, "17", Some(60)),
        ]))
        .await
        .unwrap();
        assert_eq!(map, RetentionMap::from([(physical.clone(), Some(60))]));
        let protected = sync(RepoRetentionPolicies::from([
            row(route, "17", Some(7)),
            row(alias, "17", None),
        ]))
        .await
        .unwrap();
        assert_eq!(protected, RetentionMap::from([(physical.clone(), None)]));
        // The repository no longer appears in the control plane. Its last
        // policy still covers the versions the ledger recorded for it.
        let retired = sync(RepoRetentionPolicies::new()).await.unwrap();
        assert_eq!(retired, RetentionMap::from([(physical.clone(), None)]));
        assert_eq!(read_retention_snapshot(&fx.gc.private).unwrap(), retired);
        assert_eq!(
            RepoStore::recorded_at(fx.gc.repos.clone()).unwrap(),
            vec![marker]
        );
        assert_eq!(
            fx.gc.read_ledger().unwrap().versions["node@20.0.0"].repos,
            BTreeSet::from([physical.clone()])
        );
        fs::File::create_new(fx.marker()).unwrap();
        if let Some(startup) = fx.prepare().unwrap().1 {
            assert_eq!(startup.retention.get(&physical), Some(&None));
        }
    }

    #[tokio::test]
    async fn mise_gc_unrecorded_store_carries_previous_policy_without_creating_stores() {
        let fx = Fixture::new();
        let mut ledger = fx.stale_node_ledger();
        ledger.versions.get_mut("node@20.0.0").unwrap().repos = BTreeSet::from(["legacy".into()]);
        fx.write_ledger(&ledger);
        let old_policy = RetentionMap::from([("legacy".into(), None)]);
        write_retention_snapshot(fx.gc.private.clone(), old_policy.clone())
            .await
            .unwrap();
        fx.config("worktrees/legacy/42/.tool-versions");
        let (candidates, complete) = discover(&fx.gc.repos);
        assert!(complete);
        assert_eq!(candidates.len(), 1);
        assert!(candidates[0].repo.is_none());
        let persisted = write_scoped_retention_snapshot(
            fx.gc.private.clone(),
            fx.gc.repos.clone(),
            RepoRetentionPolicies::new(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(persisted, old_policy);
        assert!(!fx.gc.repos.path().join("legacy.git").exists());
    }

    #[tokio::test]
    async fn mise_gc_corrupt_snapshot_skips_boot_and_can_be_repaired() {
        let fx = Fixture::new();
        let ledger = fx.stale_node_ledger();
        fx.write_ledger(&ledger);
        let snapshot = fx.gc.private.path().join(RETENTION_FILE);
        let policy = RetentionMap::from([("live".into(), Some(7))]);
        for corrupt in [
            "not JSON",
            r#"{"version":2,"repos":{}}"#,
            r#"{"version":1,"repos":{"old":0}}"#,
        ] {
            fs::write(&snapshot, corrupt).unwrap();
            fs::File::create_new(fx.marker()).unwrap();
            assert!(fx.prepare().unwrap().1.is_none());
            assert!(!fx.marker().exists());
            assert_eq!(
                write_retention_snapshot(fx.gc.private.clone(), policy.clone())
                    .await
                    .unwrap(),
                policy
            );
            assert_eq!(read_retention_snapshot(&fx.gc.private).unwrap(), policy);
        }
    }

    #[tokio::test]
    async fn mise_gc_unreadable_snapshot_refuses_an_apply() {
        let fx = Fixture::new();
        fx.write_ledger(&fx.stale_node_ledger());
        let snapshot = fx.gc.private.path().join(RETENTION_FILE);
        let target = fx._temp.path().join("outside.json");
        fs::write(&target, b"original").unwrap();
        symlink(&target, &snapshot).unwrap();
        fs::File::create_new(fx.marker()).unwrap();
        assert!(fx.prepare().unwrap().1.is_none());
        assert!(!fx.marker().exists());
        assert!(
            write_retention_snapshot(fx.gc.private.clone(), RetentionMap::new())
                .await
                .is_err()
        );
        assert!(snapshot.is_symlink());
        assert_eq!(fs::read(&target).unwrap(), b"original");

        fs::remove_file(&snapshot).unwrap();
        let fifo = std::ffi::CString::new(snapshot.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: fifo is a live NUL-terminated string.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        // An invalid leaf must not block startup when nothing opens it
        // for writing.
        let (gc, startup) =
            tokio::time::timeout(CALL_TIMEOUT, detached(move || fx.prepare().unwrap()))
                .await
                .unwrap()
                .unwrap();
        assert!(startup.is_none());
        assert!(gc.is_some());
    }

    #[tokio::test]
    async fn mise_gc_corrupt_ledger_cannot_strip_old_retention_policies() {
        let fx = Fixture::new();
        let initial = RetentionMap::from([("old".into(), None), ("replace".into(), Some(60))]);
        write_retention_snapshot(fx.gc.private.clone(), initial)
            .await
            .unwrap();
        fs::write(fx.gc.private.path().join(DATA), b"invalid ledger").unwrap();
        fs::File::create_new(fx.marker()).unwrap();
        assert!(fx.prepare().unwrap().1.is_none());
        let new = RetentionMap::from([("replace".into(), Some(7))]);
        assert_eq!(
            write_retention_snapshot(fx.gc.private.clone(), new)
                .await
                .unwrap(),
            RetentionMap::from([("old".into(), None), ("replace".into(), Some(7))]),
        );
    }

    #[tokio::test]
    async fn mise_gc_incomplete_scope_overrides_a_finite_commit_with_the_same_pins() {
        use crate::toolchain::{
            ConfigureToolchainsAckResult, ToolchainPin, ToolchainsInstallOutcome,
        };
        use crate::types::{GitProviderKind, VerifiedRepoOwner};

        let fx = Fixture::new();
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        let marker = fx.verified_store("legacy", &[]);
        let repo = physical_key(&marker);
        let mut ledger = fx.stale_node_ledger();
        ledger.versions.get_mut("node@20.0.0").unwrap().repos = BTreeSet::from([repo.clone()]);
        fx.write_ledger(&ledger);
        let log = fx.log_inventory_and_uninstall(&serde_json::json!({
            "node": [fx.install_fixture("node", "20.0.0")],
        }));

        let configure = fx._temp.path().join("configure");
        let config = fx.gc.home.join(GLOBAL_CONFIG);
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        crate::test_exec::install_executable(
            &configure,
            &format!(
                "#!/bin/sh\ncase \"$1\" in\nconfigure) cat >'{}';;\ninstall) exit 0;;\nesac\n",
                config.display()
            ),
        );
        let toolchains = vec![ToolchainPin {
            tool: "jq".into(),
            version: "1.7.1".into(),
        }];
        let policies = RepoRetentionPolicies::from([(
            (
                "https://github.com/team/a-b/c".into(),
                VerifiedRepoOwner {
                    provider: GitProviderKind::Github,
                    forge_origin: "https://github.com".into(),
                    repository_id: "17".into(),
                },
            ),
            Some(7),
        )]);
        let state = ToolchainState::with_home(configure, fx.gc.home.clone());
        let apply = |policies, complete| {
            state.apply(
                fx.gc.private.clone(),
                fx.gc.repos.clone(),
                toolchains.clone(),
                policies,
                complete,
            )
        };
        assert!(matches!(
            apply(policies, true).await.unwrap(),
            ConfigureToolchainsAckResult::Applied { .. }
        ));
        assert_eq!(
            *state
                .subscribe_ready()
                .wait_for(Option::is_some)
                .await
                .unwrap(),
            Some(ToolchainsInstallOutcome::Ok)
        );
        assert_eq!(
            read_retention_snapshot(&fx.gc.private).unwrap(),
            RetentionMap::from([(repo.clone(), Some(7))])
        );
        assert_eq!(
            apply(RepoRetentionPolicies::new(), false).await.unwrap(),
            ConfigureToolchainsAckResult::AlreadyApplied
        );
        assert_eq!(
            read_retention_snapshot(&fx.gc.private).unwrap(),
            RetentionMap::from([(repo, Some(7)), (UNPROVEN_SCOPE.into(), None)])
        );
        fs::File::create_new(fx.marker()).unwrap();
        let startup = fx.prepare().unwrap().1.unwrap();
        startup.run_with_clock(Some(state), || fx.now()).await;
        assert!(!log.exists());
    }

    #[tokio::test]
    async fn mise_gc_late_incomplete_scope_is_persisted_after_the_window() {
        use crate::toolchain::ConfigureToolchainsAckResult;

        let fx = Fixture::new();
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        let repo = physical_key(&fx.verified_store("legacy", &[]));
        let mut ledger = fx.stale_node_ledger();
        ledger.versions.get_mut("node@20.0.0").unwrap().repos = BTreeSet::from([repo.clone()]);
        fx.write_ledger(&ledger);
        let log = fx.log_inventory_and_uninstall(&serde_json::json!({
            "node": [fx.install_fixture("node", "20.0.0")],
        }));
        let prior = RetentionMap::from([(repo, Some(7))]);
        write_retention_snapshot(fx.gc.private.clone(), prior.clone())
            .await
            .unwrap();
        fs::File::create_new(fx.marker()).unwrap();
        let startup = fx.prepare().unwrap().1.unwrap();

        crate::test_clock::frozen(async {
            let state = ToolchainState::with_home(fx.gc.program.clone(), fx.gc.home.clone());
            state.mark_admitted();
            let run = startup.run_with_clock(Some(state.clone()), || fx.now());
            tokio::pin!(run);
            assert!(futures_util::poll!(&mut run).is_pending());
            tokio::time::advance(Duration::from_secs(121)).await;
            run.await;
            assert_eq!(read_retention_snapshot(&fx.gc.private).unwrap(), prior);
            assert_eq!(
                state
                    .apply(
                        fx.gc.private.clone(),
                        fx.gc.repos.clone(),
                        Vec::new(),
                        Default::default(),
                        false
                    )
                    .await
                    .unwrap(),
                ConfigureToolchainsAckResult::Late
            );
        })
        .await;
        let mut expected = prior;
        expected.insert(UNPROVEN_SCOPE.into(), None);
        assert_eq!(read_retention_snapshot(&fx.gc.private).unwrap(), expected);
        assert!(!log.exists());
    }

    #[tokio::test]
    async fn mise_gc_restart_requires_a_new_complete_scope() {
        let fx = Fixture::new();
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        let repo = physical_key(&fx.verified_store("legacy", &[]));
        let mut ledger = fx.stale_node_ledger();
        ledger.versions.get_mut("node@20.0.0").unwrap().repos = BTreeSet::from([repo.clone()]);
        fx.write_ledger(&ledger);
        let log = fx.log_inventory_and_uninstall(&serde_json::json!({
            "node": [fx.install_fixture("node", "20.0.0")],
        }));
        for marker in [false, true] {
            let prior = RetentionMap::from([(repo.clone(), Some(7))]);
            write_retention_snapshot(fx.gc.private.clone(), prior)
                .await
                .unwrap();
            if marker {
                write_scoped_retention_snapshot(
                    fx.gc.private.clone(),
                    fx.gc.repos.clone(),
                    Default::default(),
                    false,
                )
                .await
                .unwrap();
            }
            for capable in [false, true] {
                fs::File::create_new(fx.marker()).unwrap();
                let startup = fx.prepare().unwrap().1.unwrap();
                crate::test_clock::frozen(async {
                    let state = capable.then(|| ToolchainState::new(fx.gc.program.clone()));
                    let run = startup.run_with_clock(state, || fx.now());
                    tokio::pin!(run);
                    if capable {
                        assert!(futures_util::poll!(&mut run).is_pending());
                        tokio::time::advance(Duration::from_secs(121)).await;
                    }
                    run.await;
                })
                .await;
                assert!(!log.exists());
            }
        }
    }

    #[tokio::test]
    async fn mise_gc_lists_after_install_and_uses_fresh_deletion_budget_and_policy() {
        let fx = Fixture::new();
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        let mut ledger = fx.stale_node_ledger();
        let old = fx.now() - chrono::Duration::days(31);
        ledger.versions.insert(
            "node@21.0.0".into(),
            Usage {
                last_seen: old,
                repos: BTreeSet::from(["forever".into()]),
            },
        );
        ledger.versions.insert(
            "node@22.0.0".into(),
            Usage {
                last_seen: old,
                repos: BTreeSet::new(),
            },
        );
        let mut selected_again = fx.install_fixture("node", "20.0.0");
        let a = fx.install_fixture("node", "21.0.0");
        let b = fx.install_fixture("node", "22.0.0");
        let log =
            fx.log_inventory_and_uninstall(&serde_json::json!({ "node": [selected_again, a, b] }));
        let boot_policy = RetentionMap::from([("forever".into(), Some(7))]);
        let new_policy = RetentionMap::from([("forever".into(), None)]);
        let (installed, ready) = tokio::sync::watch::channel(None);
        let (_lease, pass) = DeletionLease::new();
        crate::test_clock::frozen(async {
            let run = fx.startup(ledger, boot_policy).run_after_install(
                ready,
                Arc::new(new_policy),
                pass,
                || fx.now(),
            );
            tokio::pin!(run);
            assert!(futures_util::poll!(&mut run).is_pending());
            tokio::time::advance(Duration::from_secs(9 * 60)).await;
            assert!(futures_util::poll!(&mut run).is_pending());
            assert!(!log.exists());
            // The first configure re-selected 20.0.0. The protection
            // listing taken after ready must see it as a global selection.
            let config = fx.gc.home.join(GLOBAL_CONFIG);
            fs::create_dir_all(config.parent().unwrap()).unwrap();
            fs::write(&config, "[tools]\nnode = \"20.0.0\"\n").unwrap();
            selected_again["source"] = serde_json::json!({ "path": config });
            fx.write_json(
                "inventory",
                &serde_json::json!({ "node": [selected_again, a, b] }),
            );
            installed.send_replace(Some(crate::toolchain::ToolchainsInstallOutcome::Ok));
            run.await;
        })
        .await;
        assert_eq!(
            fs::read_to_string(log).unwrap(),
            "ls:--installed\nuninstall:node@22.0.0\n"
        );
    }

    #[tokio::test]
    async fn mise_gc_uninstall_quiesces_before_configuration_and_never_resumes() {
        let fx = Fixture::new();
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        let mut ledger = fx.stale_node_ledger();
        ledger
            .versions
            .get_mut("node@20.0.0")
            .unwrap()
            .repos
            .clear();
        ledger.versions.insert(
            "node@21.0.0".into(),
            Usage {
                last_seen: fx.now() - chrono::Duration::days(31),
                repos: BTreeSet::new(),
            },
        );
        let inventory = fx.write_json(
            "inventory",
            &serde_json::json!({
                "node": [fx.install_fixture("node", "20.0.0"), fx.install_fixture("node", "21.0.0")]
            }),
        );
        let results = fx._temp.path().join("results");
        fs::create_dir(&results).unwrap();
        let log = results.join("calls");
        let entered = results.join("entered");
        let release = results.join("release");
        for path in [&entered, &release] {
            let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
            // SAFETY: path is a live NUL-terminated string.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        fx.script(&format!(
            r#"case "$1:$2" in
              ls:--installed) echo listing >>'{log}'; exec cat '{inventory}' ;;
              uninstall:node@20.0.0)
                echo entered >'{entered}'
                cat <'{release}' >/dev/null
                echo "$2" >>'{log}' ;;
              uninstall:*) echo "$2" >>'{log}' ;;
              *) exit 1 ;;
            esac"#,
            log = log.display(),
            inventory = inventory.display(),
            entered = entered.display(),
            release = release.display(),
        ));
        let (lease, pass) = DeletionLease::new();
        crate::test_clock::frozen(async {
            let run = fx
                .startup(ledger, RetentionMap::new())
                .delete(fx.now(), Some(pass));
            tokio::pin!(run);
            let started = detached(move || fs::read_to_string(entered).unwrap());
            tokio::select! {
                ready = started => assert_eq!(ready.unwrap(), "entered\n"),
                _ = &mut run => panic!("deletion finished before its uninstall parked"),
            }
            let configure = async {
                lease.cancel_and_wait().await;
                let mut log = fs::OpenOptions::new().append(true).open(&log).unwrap();
                use std::io::Write;
                writeln!(&mut log, "configure").unwrap();
            };
            tokio::pin!(configure);
            assert!(futures_util::poll!(&mut configure).is_pending());
            let release = detached(move || fs::write(release, b"continue\n").unwrap());
            let (_, _, released) = tokio::join!(run, configure, release);
            released.unwrap();
        })
        .await;
        assert_eq!(
            fs::read_to_string(log).unwrap(),
            "listing\nnode@20.0.0\nconfigure\n"
        );
    }

    #[tokio::test]
    async fn mise_gc_enrolls_managed_config_only_after_probe_and_ages_removed_versions() {
        let fx = Fixture::new();
        let config = fx.gc.home.join(GLOBAL_CONFIG);
        let mut prior = fx.install_fixture("node", "20.0.0");
        let mut managed = fx.install_fixture("node", "21.0.0");
        let mut backend = fx.install_fixture("npm:pkg", "1.0.0");
        let mut other = fx.install_fixture("node", "22.0.0");
        for row in [&mut prior, &mut managed, &mut backend] {
            row["source"] = serde_json::json!({ "path": config });
        }
        other["source"] = serde_json::json!({ "path": "/etc/mise/config.toml" });
        let listing = serde_json::json!({ "node": [prior, managed, other], "npm:pkg": [backend] });
        let log = fx.log_inventory_and_uninstall(&listing);
        fx.write_ledger(&fx.stale_node_ledger());
        let bare = fx.gc.collect(Instant::now() + PASS_TIMEOUT, fx.now()).await;
        assert_eq!(bare.completed_at, Some(fx.now()));
        assert_eq!(bare.versions.len(), 1);
        let capable = fx
            .gc
            .collect_with_enrollment(Instant::now() + PASS_TIMEOUT, fx.now(), true)
            .await;
        assert_eq!(capable.completed_at, Some(fx.now()));
        assert_eq!(capable.versions.len(), 3);
        assert_eq!(
            capable.versions["node@20.0.0"].repos,
            BTreeSet::from(["normalized".into()])
        );
        assert_eq!(capable.versions["node@20.0.0"].last_seen, fx.now());
        assert!(capable.versions["node@21.0.0"].repos.is_empty());
        assert_eq!(capable.versions["node@21.0.0"].last_seen, fx.now());
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        fx.write_json(
            "inventory",
            &serde_json::json!({
                "node": [prior, fx.row("node", "21.0.0"), other],
                "npm:pkg": [fx.row("npm:pkg", "1.0.0")]
            }),
        );
        for days in [30, 31] {
            fs::write(&log, b"").unwrap();
            fx.startup(fx.gc.read_ledger().unwrap(), RetentionMap::new())
                .delete(fx.now() + chrono::Duration::days(days), None)
                .await;
            let expected = if days == 30 {
                "ls:--installed\n"
            } else {
                "ls:--installed\nuninstall:node@21.0.0\n"
            };
            assert_eq!(fs::read_to_string(&log).unwrap(), expected);
        }
    }

    fn assert_stub_env(path: &Path, candidate: bool) {
        let env = fs::read(path).unwrap();
        let allowed = agent_env::agent_base_env(agent_env::configured_passthrough());
        for entry in env
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
        {
            let name = entry.split(|byte| *byte == b'=').next().unwrap();
            assert!(
                name == b"PWD"
                    || (candidate
                        && matches!(
                            name,
                            b"MISE_TRUSTED_CONFIG_PATHS" | b"MISE_NOT_FOUND_AUTO_INSTALL"
                        ))
                    || allowed
                        .iter()
                        .any(|(key, _)| key.as_encoded_bytes() == name),
                "unexpected environment name: {}",
                String::from_utf8_lossy(name)
            );
        }
    }

    #[tokio::test]
    async fn mise_gc_collects_both_workspace_layouts_without_enrolling_inventory_only() {
        let fx = Fixture::new();
        let marker = fx.verified_store("normalized", &["41"]);
        fx.config("worktrees/normalized/41/rust-toolchain.toml");
        fx.config("agents/42/scratch/.mise.toml");
        fs::create_dir_all(fx.gc.repos.path().join("agents/41")).unwrap();
        fx.config("runtime/42/private");
        let secret = fx.gc.repos.path().join("runtime/42/private");
        let current = fx.write_json(
            "current",
            &serde_json::json!({ "node": [fx.row("node", "22.0.0")] }),
        );
        let scratch = fx.write_json(
            "scratch",
            &serde_json::json!({ "node": [fx.row("node", "23.0.0")] }),
        );
        let installed = fx.write_json(
            "inventory",
            &serde_json::json!({ "node": [fx.row("node", "22.0.0"), fx.row("node", "23.0.0"), fx.row("node", "24.0.0")] }),
        );
        let private_probe = if fx.gc.sandbox.abi().is_some() {
            format!(
                r#"if failure=$(LC_ALL=C cat '{}' 2>&1); then exit 8; fi
                case "$failure" in *"Permission denied") ;; *) exit 9 ;; esac"#,
                secret.display()
            )
        } else {
            String::new()
        };
        let logs = fx._temp.path().join("environments");
        fs::create_dir(&logs).unwrap();
        fx.script(&format!(
            r#"case "$2" in
             --current)
               [ "$MISE_TRUSTED_CONFIG_PATHS" = '{}' ]
               [ "$MISE_NOT_FOUND_AUTO_INSTALL" = 0 ]
               {private_probe}
               case "$(pwd)" in
                 */worktrees/normalized/41) env -0 > '{logs}/candidate'; exec cat '{current}' ;;
                 */agents/42/scratch) exec cat '{scratch}' ;;
                 *) exit 1 ;;
               esac ;;
             --installed)
               [ "$(pwd)" = / ]
               [ "${{MISE_TRUSTED_CONFIG_PATHS+x}}" = '' ]
               env -0 > '{logs}/inventory'
               exec cat '{installed}' ;;
             *) exit 1 ;; esac"#,
            fx.gc.repos.path().display(),
            logs = logs.display(),
            current = current.display(),
            scratch = scratch.display(),
            installed = installed.display(),
        ));
        let pass = fx.gc.collect(Instant::now() + PASS_TIMEOUT, fx.now()).await;
        assert_eq!(pass.completed_at, Some(fx.now()));
        assert_eq!(pass.versions.len(), 2);
        assert_eq!(
            pass.versions["node@22.0.0"].repos,
            BTreeSet::from([physical_key(&marker)])
        );
        assert!(pass.versions["node@23.0.0"].repos.is_empty());
        assert!(!pass.versions.contains_key("node@24.0.0"));
        assert_stub_env(&logs.join("candidate"), true);
        assert_stub_env(&logs.join("inventory"), false);
        assert_eq!(pass.versions["node@22.0.0"].last_seen, fx.now());
        assert_eq!(fx.gc.read_ledger().unwrap().collected_at, fx.now());
        assert!(!fx.marker().exists(), "collection alone is not a permit");
    }

    #[tokio::test]
    async fn mise_gc_skips_non_directory_config_parents() {
        let fx = Fixture::new();
        fx.verified_store("r", &["regular", "symlink", "directory", "link-only"]);
        fx.config("worktrees/r/regular/.config");
        fx.config("worktrees/r/regular/.tool-versions");
        fx.config("worktrees/r/symlink/rust-toolchain.toml");
        fx.config("worktrees/r/directory/.config/mise.toml");
        let worktrees = fx.gc.repos.path().join("worktrees/r");
        let nested = fx._temp.path().join("nested");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("mise.toml"), "").unwrap();
        fs::write(nested.join("config.toml"), "").unwrap();
        for worktree in ["symlink", "link-only"] {
            symlink(&nested, worktrees.join(worktree).join(".config")).unwrap();
        }
        symlink(&nested, worktrees.join("link-only/mise")).unwrap();
        let inventory = fx.write_json(
            "inventory",
            &serde_json::json!({ "node": [fx.row("node", "22.0.0"), fx.row("node", "23.0.0"), fx.row("node", "24.0.0")] }),
        );
        let regular = fx.write_json(
            "regular",
            &serde_json::json!({ "node": [fx.row("node", "22.0.0")] }),
        );
        let symlinked = fx.write_json(
            "symlink",
            &serde_json::json!({ "node": [fx.row("node", "23.0.0")] }),
        );
        let directory = fx.write_json(
            "directory",
            &serde_json::json!({ "node": [fx.row("node", "24.0.0")] }),
        );
        fx.script(&format!(
            r#"case "$2:$(pwd)" in
              --current:*/worktrees/r/regular) exec cat '{}' ;;
              --current:*/worktrees/r/symlink) exec cat '{}' ;;
              --current:*/worktrees/r/directory) exec cat '{}' ;;
              --installed:/) exec cat '{}' ;;
              *) exit 1 ;; esac"#,
            regular.display(),
            symlinked.display(),
            directory.display(),
            inventory.display(),
        ));
        let pass = fx.gc.collect(Instant::now() + PASS_TIMEOUT, fx.now()).await;
        assert_eq!(pass.completed_at, Some(fx.now()));
        assert!(pass.versions.contains_key("node@22.0.0"));
        assert!(pass.versions.contains_key("node@23.0.0"));
        assert!(pass.versions.contains_key("node@24.0.0"));
    }

    #[tokio::test]
    async fn mise_gc_failed_malformed_and_oversized_candidates_do_not_authorize() {
        let fx = Fixture::new();
        fx.verified_store("r", &["7"]);
        fx.config("worktrees/r/7/.tool-versions");
        for command in [
            "exit 7",
            "printf not-json",
            "head -c 1048577 /dev/zero",
            "head -c 1048577 /dev/zero >&2",
        ] {
            fx.script(&format!(
                "[ \"$2\" != --current ] || {{ {command}; exit; }}\nprintf '{{}}'"
            ));
            let pass = fx.gc.collect(Instant::now() + PASS_TIMEOUT, fx.now()).await;
            assert!(pass.completed_at.is_none(), "{command}");
            fx.gc
                .finish(
                    pass,
                    DrainOutcome::Complete,
                    std::future::ready(true),
                    Instant::now() + Duration::from_secs(1),
                )
                .await;
            assert!(!fx.marker().exists(), "{command}");
        }
        let public: serde_json::Value =
            serde_json::from_slice(&fs::read(fx.public()).unwrap()).unwrap();
        assert_eq!(public["complete"], false);
        assert!(public["completedAt"].is_null());
    }

    #[tokio::test]
    async fn mise_gc_candidate_timeout_kills_its_group() {
        use std::io::Read;
        let fx = Fixture::new();
        fx.verified_store("r", &["42"]);
        fx.config("worktrees/r/42/.mise.toml");
        let ready = fx._temp.path().join("ready");
        let parked = fx._temp.path().join("parked");
        for path in [&ready, &parked] {
            let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
            // SAFETY: path is a live NUL-terminated string.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        fx.script(&format!(
            "[ \"$2\" != --current ] || {{ exec 9>'{}'; printf R >&9; cat <'{}' & wait; }}; printf '{{}}'",
            ready.display(), parked.display()
        ));
        let (started, waiting) = oneshot::channel();
        let exited = detached(move || {
            let mut pipe = fs::File::open(ready).unwrap();
            let mut byte = [0];
            pipe.read_exact(&mut byte).unwrap();
            started.send(byte).unwrap();
            assert_eq!(pipe.read(&mut byte).unwrap(), 0);
        });
        crate::test_clock::frozen(async {
            let pass = fx.gc.collect(Instant::now() + PASS_TIMEOUT, fx.now());
            tokio::pin!(pass);
            tokio::select! {
                message = waiting => assert_eq!(message.unwrap(), *b"R"),
                _ = &mut pass => panic!("collection finished before the child parked"),
            }
            tokio::time::advance(CALL_TIMEOUT + Duration::from_millis(1)).await;
            assert!(pass.await.completed_at.is_none());
            exited.await.unwrap();
            assert!(!fx.marker().exists());
        })
        .await;
    }

    #[tokio::test]
    async fn mise_gc_public_completion_is_not_the_startup_permit() {
        let fx = Fixture::new();
        let finished = || StopPass {
            completed_at: Some(fx.now()),
            ..Default::default()
        };
        fx.gc
            .finish(
                finished(),
                DrainOutcome::AckTimeout,
                std::future::ready(true),
                Instant::now() + Duration::from_secs(1),
            )
            .await;
        let public: serde_json::Value =
            serde_json::from_slice(&fs::read(fx.public()).unwrap()).unwrap();
        assert_eq!(public["complete"], true);
        assert_eq!(
            public["completedAt"],
            fx.now()
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)
        );
        assert!(!consume_marker(&fx.gc.private).unwrap());

        fx.gc
            .finish(
                finished(),
                DrainOutcome::Complete,
                std::future::ready(false),
                Instant::now() + Duration::from_secs(1),
            )
            .await;
        assert!(
            !consume_marker(&fx.gc.private).unwrap(),
            "an aborted close is not a permit"
        );

        fx.gc
            .finish(
                finished(),
                DrainOutcome::NotReady,
                std::future::ready(true),
                Instant::now() + Duration::from_secs(1),
            )
            .await;
        assert_eq!(
            consume_marker(&fx.gc.private).unwrap(),
            fx.gc.sandbox.abi().is_some()
        );
        assert!(
            !consume_marker(&fx.gc.private).unwrap(),
            "crash during discovery cannot replay"
        );
        assert!(
            fx.gc.read_ledger().is_none(),
            "the runtime never reads the public ledger"
        );

        fs::create_dir(fx.marker()).unwrap();
        assert!(consume_marker(&fx.gc.private)
            .unwrap_err()
            .to_string()
            .contains(MARKER));
        fs::remove_dir(fx.marker()).unwrap();
        assert!(!consume_marker(&fx.gc.private).unwrap());
    }

    #[test]
    fn mise_gc_marker_is_written_only_after_public_write_finishes() {
        let fx = Fixture::new();
        let (entered, waiting) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel();
        let gc = fx.gc.clone();
        let pass = StopPass {
            completed_at: Some(fx.now()),
            ..Default::default()
        };
        let writer = std::thread::spawn(move || {
            gc.publish_after_public_write(true, || {
                entered.send(()).unwrap();
                held.recv().unwrap();
                gc.write_public(&pass)
            });
        });
        waiting.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(
            !fx.marker().exists(),
            "a blocked public write must not grant a permit"
        );
        release.send(()).unwrap();
        writer.join().unwrap();
        assert!(fx.public().is_file());
        assert_eq!(fs::metadata(fx.marker()).unwrap().len(), 0);
    }

    #[tokio::test]
    async fn mise_gc_public_symlinks_cannot_redirect_a_write() {
        for name in [
            ".local/state",
            ".local/state/unc-mise",
            ".local/state/unc-mise/used.json",
        ] {
            let fx = Fixture::new();
            let planted = fx.gc.home.join(name);
            fs::create_dir_all(planted.parent().unwrap()).unwrap();
            let target = fx._temp.path().join("target");
            if name.ends_with(".json") {
                symlink(fx.marker(), &planted).unwrap();
            } else {
                fs::create_dir(&target).unwrap();
                symlink(&target, &planted).unwrap();
            }
            fx.gc
                .finish(
                    StopPass::default(),
                    DrainOutcome::Complete,
                    std::future::ready(true),
                    Instant::now() + Duration::from_secs(1),
                )
                .await;
            assert!(!fx.marker().exists());
            assert!(planted.is_symlink());
            let expected = if name.ends_with(".json") {
                fx.marker()
            } else {
                target.clone()
            };
            assert_eq!(fs::read_link(&planted).unwrap(), expected);
            if target.is_dir() {
                assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
            } else {
                assert!(!target.exists());
            }
            let pass = StopPass {
                completed_at: Some(fx.now()),
                ..Default::default()
            };
            fx.gc
                .finish(
                    pass,
                    DrainOutcome::Complete,
                    std::future::ready(true),
                    Instant::now() + Duration::from_secs(1),
                )
                .await;
            assert_eq!(fx.marker().exists(), fx.gc.sandbox.abi().is_some());
            if fx.marker().exists() {
                assert_eq!(fs::metadata(fx.marker()).unwrap().len(), 0);
            }
        }
    }

    #[tokio::test]
    async fn mise_gc_unenforced_sandbox_never_launches_uninstall() {
        let mut fx = Fixture::new();
        let layout = crate::sandbox::Layout::prepare(fx.gc.repos.path(), &fx.gc.home).unwrap();
        fx.gc.sandbox = Arc::new(Sandbox::unenforced(layout));
        let install = fx.gc.installs.join("node/20.0.0");
        fs::create_dir_all(&install).unwrap();
        let invoked = fx._temp.path().join("mise-invoked");
        fx.script(&format!("printf invoked > '{}'; exit 1", invoked.display()));
        let ledger = fx.stale_node_ledger();
        StartupGc {
            gc: fx.gc.clone(),
            ledger,
            retention: Arc::default(),
        }
        .delete(fx.now(), None)
        .await;
        assert!(install.is_dir());
        assert!(!invoked.exists());
    }

    #[tokio::test]
    async fn mise_gc_failed_protection_listing_leaves_stale_user_install() {
        let fx = Fixture::new();
        if fx.gc.sandbox.abi().is_none() {
            return;
        }
        let install = fx.gc.installs.join("node/20.0.0");
        fs::create_dir_all(&install).unwrap();
        let called = fx._temp.path().join("results/called");
        fs::create_dir(called.parent().unwrap()).unwrap();
        fx.script(&format!(
            r#"case "$1" in
            ls) printf listed > '{}'; exit 7 ;;
            uninstall) exec rm -rf '{}' ;;
            esac"#,
            called.display(),
            install.display(),
        ));
        let ledger = fx.stale_node_ledger();
        StartupGc {
            gc: fx.gc.clone(),
            ledger,
            retention: Arc::default(),
        }
        .delete(fx.now(), None)
        .await;
        assert_eq!(fs::read_to_string(called).unwrap(), "listed");
        assert!(install.is_dir());
    }

    #[test]
    fn mise_gc_restart_cannot_replay_consumed_marker_or_use_planted_public_ledger() {
        let fx = Fixture::new();
        let install = fx.gc.installs.join("node/20.0.0");
        fs::create_dir_all(&install).unwrap();
        let old = fx.stale_node_ledger();
        fx.gc
            .private
            .write_regular_atomic(Path::new(DATA), &serde_json::to_vec(&old).unwrap())
            .unwrap();

        fs::create_dir(fx.marker()).unwrap();
        assert!(matches!(fx.prepare(), Err(error) if error.to_string().contains(MARKER)));
        fs::remove_dir(fx.marker()).unwrap();
        fs::write(fx.marker(), "").unwrap();
        let (_, interrupted) = fx.prepare().unwrap();
        assert_eq!(interrupted.is_some(), fx.gc.sandbox.abi().is_some());
        assert!(!fx.marker().exists());
        drop(interrupted);

        fs::create_dir_all(fx.public().parent().unwrap()).unwrap();
        fs::write(fx.public(), br#"{"complete":true,"completedAt":"2026-11-19T00:00:00Z","versions":{"node@30.1.0":{"lastSeen":"2026-01-01T00:00:00Z","repos":[]}}}"#).unwrap();
        let (restarted, permit) = fx.prepare().unwrap();
        assert!(permit.is_none());
        assert!(install.is_dir());
        let ledger = restarted.unwrap().read_ledger().unwrap();
        assert_eq!(
            ledger.versions.keys().collect::<Vec<_>>(),
            vec!["node@20.0.0"]
        );
    }

    #[tokio::test]
    async fn mise_gc_killed_after_drain_while_close_is_pending_leaves_no_marker() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        const CHILD: &str = "UNC_TEST_MISE_CLOSE_HOME";
        const READY: &str = "MISE_GC_CLOSE_PENDING";
        if let Some(home) = std::env::var_os(CHILD).map(PathBuf::from) {
            let layout = crate::sandbox::Layout::prepare(&home.join("repos"), &home).unwrap();
            let sandbox = Arc::new(Sandbox::new(layout));
            let program = home.parent().unwrap().join("mise");
            let (gc, _) = MiseGc::prepare_with(
                sandbox,
                Some(home.clone()),
                Some(home.join(".local/share/mise")),
                None,
                program,
            )
            .unwrap();
            let gc = gc.unwrap();
            let pass = gc.stop_pass(async {}, false).await;
            assert!(pass.completed_at.is_some());
            gc.finish(
                pass,
                DrainOutcome::Complete,
                async {
                    println!("{READY}");
                    std::future::pending().await
                },
                Instant::now() + Duration::from_secs(1),
            )
            .await;
            unreachable!();
        }
        let fx = Fixture::new();
        fx.script("printf '{}'");
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap());
        let mut child = child
            .args(["--exact", "mise_gc::tests::mise_gc_killed_after_drain_while_close_is_pending_leaves_no_marker", "--nocapture"])
            .env(CHILD, &fx.gc.home)
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true).spawn().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(line) = lines.next_line().await.unwrap() {
                if line == READY {
                    return;
                }
            }
            panic!("child did not reach the close step");
        })
        .await
        .unwrap();
        child.kill().await.unwrap();
        assert!(fx.gc.read_ledger().is_some());
        assert!(!fx.marker().exists());
        assert!(!fx.public().exists());
    }

    #[tokio::test]
    async fn mise_gc_deletion_protects_exact_system_global_and_rust_versions() {
        let fx = Fixture::new();
        let mut node = Vec::new();
        for version in [
            "20.0.0", "21.0.0", "22.0.0", "23.0.0", "24.0.0", "25.0.0", "26.0.0",
        ] {
            fs::create_dir_all(fx.gc.installs.join("node").join(version)).unwrap();
            node.push(fx.row("node", version));
        }
        node[2]["source"] = serde_json::json!({"path": "/global/config.toml"});
        node[3]["install_path"] = "/usr/local/share/mise/installs/node/23.0.0".into();
        let mut mixed = node[4].clone();
        mixed["install_path"] = "/usr/local/share/mise/installs/node/24.0.0".into();
        node.push(mixed);
        node.push(node[6].clone());
        let rustup = fx.gc.rustup_home.as_ref().unwrap();
        fs::create_dir_all(rustup).unwrap();
        fs::create_dir_all(&fx.gc.baked_rustup).unwrap();
        fs::write(
            rustup.join(".unc-baked"),
            "1.100.0-x86_64-unknown-linux-gnu\n",
        )
        .unwrap();
        fs::write(
            rustup.join("settings.toml"),
            "default_toolchain = \"1.99.0-x86_64-unknown-linux-gnu\"",
        )
        .unwrap();
        fs::create_dir_all(fx.gc.installs.join("rust")).unwrap();
        let mut rust = Vec::new();
        for version in ["1.98.0", "1.99.0", "1.100.0"] {
            symlink(rustup, fx.gc.installs.join("rust").join(version)).unwrap();
            rust.push(fx.row("rust", version));
        }
        let inv = fx.write_json(
            "inventory",
            &serde_json::json!({ "node": node, "rust": rust }),
        );
        let removed = fx._temp.path().join("results/removed");
        fs::create_dir(removed.parent().unwrap()).unwrap();
        let logs = removed.parent().unwrap();
        fx.script(&format!(
            r#"[ "$(pwd)" = / ]; [ "${{MISE_TRUSTED_CONFIG_PATHS+x}}" = '' ];
            if [ "$1" = uninstall ]; then
              env -0 > '{logs}/uninstall-env'
              printf '%s
' "$2" >> '{removed}'
              rm -rf '{installs}'/"${{2%@*}}"/"${{2#*@}}"
            else
              env -0 > '{logs}/protection-env'
              exec cat '{inv}'
            fi"#,
            logs = logs.display(),
            removed = removed.display(),
            installs = fx.gc.installs.display(),
            inv = inv.display(),
        ));
        let old = fx.now() - chrono::Duration::days(31);
        let ledger = || Ledger {
            version: 1,
            collected_at: fx.now(),
            versions: [
                "node@20.0.0",
                "node@21.0.0",
                "node@22.0.0",
                "node@23.0.0",
                "node@24.0.0",
                "node@26.0.0",
                "rust@1.98.0",
                "rust@1.99.0",
                "rust@1.100.0",
            ]
            .into_iter()
            .map(|key| {
                let last_seen = if key == "node@21.0.0" { fx.now() } else { old };
                (
                    key.into(),
                    Usage {
                        last_seen,
                        repos: BTreeSet::new(),
                    },
                )
            })
            .collect(),
        };
        StartupGc {
            gc: fx.gc.clone(),
            ledger: ledger(),
            retention: Arc::default(),
        }
        .delete(fx.now(), None)
        .await;
        if fx.gc.sandbox.abi().is_some() {
            assert_eq!(
                fs::read_to_string(&removed).unwrap(),
                "node@20.0.0\nrust@1.98.0\n"
            );
            assert_stub_env(&logs.join("uninstall-env"), false);
            assert_stub_env(&logs.join("protection-env"), false);
            assert!(!fx.gc.installs.join("node/20.0.0").exists());
            assert!(!fx.gc.installs.join("rust/1.98.0").is_symlink());
            for version in ["21.0.0", "22.0.0", "23.0.0", "24.0.0", "25.0.0", "26.0.0"] {
                assert!(
                    fx.gc.installs.join("node").join(version).is_dir(),
                    "{version}"
                );
            }
            for version in ["1.99.0", "1.100.0"] {
                assert!(
                    fx.gc.installs.join("rust").join(version).is_symlink(),
                    "{version}"
                );
            }
        }
    }

    #[tokio::test]
    async fn mise_gc_deletion_ages_out_formerly_baked_rust_without_baked_rustup() {
        let fx = Fixture::new();
        assert!(!fx.gc.baked_rustup.exists());
        let rustup = fx.gc.rustup_home.as_ref().unwrap();
        fs::create_dir_all(rustup).unwrap();
        fs::write(
            rustup.join(".unc-baked"),
            "1.99.0-x86_64-unknown-linux-gnu\n1.100.0-x86_64-unknown-linux-gnu\n",
        )
        .unwrap();
        fs::write(
            rustup.join("settings.toml"),
            "default_toolchain = \"1.98.0-x86_64-unknown-linux-gnu\"",
        )
        .unwrap();
        fs::create_dir_all(fx.gc.installs.join("rust")).unwrap();
        let mut rust = Vec::new();
        for version in ["1.98.0", "1.99.0", "1.100.0"] {
            symlink(rustup, fx.gc.installs.join("rust").join(version)).unwrap();
            rust.push(fx.row("rust", version));
        }
        let inv = fx.write_json("inventory", &serde_json::json!({ "rust": rust }));
        let removed = fx._temp.path().join("results/removed");
        fs::create_dir(removed.parent().unwrap()).unwrap();
        fx.script(&format!(
            r#"if [ "$1" = uninstall ]; then
              printf '%s\n' "$2" >> '{removed}'
              rm -rf '{installs}'/"${{2%@*}}"/"${{2#*@}}"
            else
              exec cat '{inv}'
            fi"#,
            removed = removed.display(),
            installs = fx.gc.installs.display(),
            inv = inv.display(),
        ));
        let old = fx.now() - chrono::Duration::days(31);
        // 1.99.0 was used by a project within the window; the others were not.
        let ledger = Ledger {
            version: 1,
            collected_at: fx.now(),
            versions: [
                ("rust@1.98.0", old),
                ("rust@1.99.0", fx.now()),
                ("rust@1.100.0", old),
            ]
            .into_iter()
            .map(|(key, last_seen)| {
                (
                    key.into(),
                    Usage {
                        last_seen,
                        repos: BTreeSet::new(),
                    },
                )
            })
            .collect(),
        };
        StartupGc {
            gc: fx.gc.clone(),
            ledger,
            retention: Arc::default(),
        }
        .delete(fx.now(), None)
        .await;
        if fx.gc.sandbox.abi().is_some() {
            assert_eq!(fs::read_to_string(&removed).unwrap(), "rust@1.100.0\n");
            assert!(!fx.gc.installs.join("rust/1.100.0").is_symlink());
            for version in ["1.98.0", "1.99.0"] {
                assert!(
                    fx.gc.installs.join("rust").join(version).is_symlink(),
                    "{version}"
                );
            }
        }
    }

    #[test]
    fn mise_gc_blocked_store_writer_does_not_hold_runtime_open() {
        let mut fx = Fixture::new();
        fx.script("printf '{}'");
        let (started, ready) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let released = std::sync::Mutex::new(released);
        fx.gc.before_private_write = Some(Arc::new(move || {
            started.send(()).unwrap();
            let _ = released.lock().unwrap().recv();
        }));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let pass = rt.block_on(crate::test_clock::frozen(async {
            let pass = fx.gc.stop_pass(async {}, false);
            tokio::pin!(pass);
            loop {
                assert!(futures_util::poll!(&mut pass).is_pending());
                if ready.try_recv().is_ok() {
                    break;
                }
                tokio::task::yield_now().await;
            }
            tokio::time::advance(PASS_TIMEOUT + Duration::from_millis(1)).await;
            pass.await
        }));
        assert!(pass.completed_at.is_none());
        assert!(pass.extra_waited >= PASS_TIMEOUT);
        assert!(pass.extra_waited <= PASS_TIMEOUT + Duration::from_millis(1));
        assert!(!fx.marker().exists());
        drop(rt);
        release.send(()).unwrap();
    }

    #[tokio::test]
    async fn mise_gc_blocked_final_write_does_not_add_a_second_allowance() {
        crate::test_clock::frozen(async {
            let start = Instant::now();
            let remaining = Duration::from_millis(20);
            let deadline =
                completion_deadline(start, PASS_TIMEOUT - remaining, start + MARKER_TIMEOUT);
            let (started, ready) = oneshot::channel();
            let (release, held) = std::sync::mpsc::channel();
            let task = wait_for_final_write(deadline, move || {
                started.send(()).unwrap();
                let _ = held.recv();
            });
            tokio::pin!(task);
            tokio::select! {
                result = ready => result.unwrap(),
                _ = &mut task => panic!("write completed before release"),
            }
            tokio::time::advance(remaining - Duration::from_millis(1)).await;
            assert!(futures_util::poll!(&mut task).is_pending());
            tokio::time::advance(Duration::from_millis(2)).await;
            task.await;
            release.send(()).unwrap();
        })
        .await;
    }

    #[test]
    fn mise_gc_final_wait_uses_only_remaining_collect_and_close_budgets() {
        let now = Instant::now();
        let close = now + Duration::from_secs(1);
        assert_eq!(completion_deadline(now, PASS_TIMEOUT, close), now);
        let remaining = Duration::from_millis(40);
        assert_eq!(
            completion_deadline(now, PASS_TIMEOUT - remaining, close),
            now + remaining
        );
        assert_eq!(
            completion_deadline(now, Duration::ZERO, now + remaining),
            now + remaining
        );
        assert_eq!(
            completion_deadline(now, Duration::ZERO, close),
            now + MARKER_TIMEOUT
        );
    }
}
