//! The `opencode serve` process unc drives credential work through.
//!
//! `opencode` has no HTTP route for api-key credentials, so those unc writes
//! itself. OAuth is different: `POST /provider/:id/oauth/authorize` and
//! `/callback` live in the server, and the PKCE verifier and device state
//! that connect them live in ITS memory, so the two calls have to hit one
//! process. That process is this helper.
//!
//! It runs with a **private `XDG_DATA_HOME`**, seeded with a copy of the real
//! `auth.json`. That one decision is what makes the rest of the design
//! tractable:
//!
//! - `ProviderAuth.callback` ends in `auth.set`, which writes the store the
//!   server resolved at startup. Pointed at a private copy, a callback that
//!   completes after unc cancelled it, timed out, or crashed writes a file
//!   nobody reads. unc lifts the new entry out of the copy and merges it into
//!   the real store itself, under the commit lock, so there is exactly one
//!   unc-side writer of the real file.
//! - `GET /provider` reads the store live, so the copy keeps `List` truthful
//!   as long as it is re-seeded before each use, which `ensure` does.
//!
//! The copy holds every credential in the store, so it gets explicit
//! hygiene: a directory under `--repos-dir` (stable across restart, unlike an
//! OS temp dir, so a restart can find its own orphans), 0700 at every level
//! with the copy at 0600, removed on teardown, and swept at startup by boot
//! id and pid.
//!
//! The helper is keyed by a fingerprint of the env map it started with, not a
//! bare singleton. `runtime.updateEnv` can change `XDG_DATA_HOME`, `HOME` or
//! a provider variable while it is up, and then `auth_file(env)` names a
//! different store than the running server reads: a freshly written key would
//! read back as disconnected. A request under a different fingerprint
//! replaces the helper.

use crate::kbs::{SecretMap, SecretString};
#[cfg(test)]
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use super::opencode_auth_registry as registry;
use super::opencode_auth_store::{self as store, AuthStore};
use crate::safe_remove::PinnedRoot;

/// Budget for `opencode serve` to print its listen URL.
const LISTEN_TIMEOUT: Duration = Duration::from_secs(15);
/// Records the helper's process group inside its private directory, so a
/// later runtime can kill a helper this one leaves behind.
const PGID_FILE: &str = "helper.pgid";
/// The helper is killed after this long without a request. A cold start costs
/// about ten seconds, which is worth paying to keep a copy of every
/// credential off disk between credential changes.
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
/// How often the reaper looks.
const REAP_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Debug, thiserror::Error)]
pub enum HelperError {
    #[error(transparent)]
    Store(#[from] store::StoreError),
    #[error("opencode is not installed on this runtime host")]
    NotInstalled,
    #[error("the auth helper needs a repos directory, which this runtime was started without")]
    NoRoot,
    #[error("opencode serve did not report a listen URL within {}s", LISTEN_TIMEOUT.as_secs())]
    NoListenUrl,
    #[error("auth helper: {0}")]
    Io(String),
}

/// A helper ready to take requests.
#[derive(Debug, Clone)]
pub struct Ready {
    /// `http://127.0.0.1:PORT`, no trailing slash.
    pub base_url: String,
    /// The helper's private `XDG_DATA_HOME`. The OAuth merge reads the new
    /// entry out of the `auth.json` below it.
    pub private_data_home: PathBuf,
    /// Set when this call replaced a helper started under a different env
    /// fingerprint. Every pending OAuth session belongs to the process that
    /// is now gone, so the caller fails them.
    pub replaced: bool,
}

impl Ready {
    /// `auth.json` inside the private store.
    pub fn private_auth_file(&self) -> PathBuf {
        self.private_data_home.join("opencode").join("auth.json")
    }
}

struct Running {
    fingerprint: String,
    base_url: String,
    /// Process group, so the Node launcher and its Bun worker die together.
    pgid: i32,
    /// Path of the private store, for teardown.
    private_data_home: PathBuf,
    /// The same directory relative to the helper root, for a confined remove.
    relative: PathBuf,
    last_used: Instant,
}

/// Keeps the idle reaper off a helper that is still needed.
///
/// An OAuth session holds one for its whole life. Without it a device flow
/// left at a browser for longer than [`IDLE_TIMEOUT`] gets its helper killed
/// underneath it, and the approval the user already gave is thrown away with
/// no way to explain why — the private store that held the credential is
/// deleted along with the process.
pub struct HelperPin {
    helper: Arc<AuthHelper>,
}

impl Drop for HelperPin {
    fn drop(&mut self) {
        self.helper.pins.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Suspends the private-store re-seed while a callback is writing into it.
///
/// opencode writes the new credential during the callback request and unc
/// reads it out once that request returns. A re-seed landing inside that
/// window renames the real store over the credential the user just earned,
/// and the login ends as `callback_failed`. A window-focus `List` is exactly
/// that re-seed, so the window is ordinary rather than theoretical. Nothing
/// is lost by skipping it: a login in flight holds the login lock, so no
/// unc-side write to the real store can be the thing the re-seed would pick
/// up.
pub struct SeedHold {
    helper: Arc<AuthHelper>,
}

impl Drop for SeedHold {
    fn drop(&mut self) {
        self.helper.seed_holds.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Lazily spawned, idle-killed `opencode serve` dedicated to credential work.
pub struct AuthHelper {
    /// `<repos-dir>/opencode-auth`. `None` on a runtime started without
    /// `--repos-dir`, which is also a runtime that does not advertise
    /// `opencode-auth-v1`.
    root: Option<PinnedRoot>,
    inner: Arc<Mutex<Option<Running>>>,
    reaper_started: AtomicBool,
    /// Live [`HelperPin`]s. The idle reaper leaves the helper alone while any
    /// exists; an explicit `shutdown` still takes it down.
    pins: AtomicUsize,
    /// Live [`SeedHold`]s. While any exists, `ensure` reuses the private
    /// store as it stands instead of re-seeding it.
    seed_holds: AtomicUsize,
}

impl AuthHelper {
    pub fn new(root: Option<PinnedRoot>) -> Arc<Self> {
        Arc::new(Self {
            root,
            inner: Arc::new(Mutex::new(None)),
            reaper_started: AtomicBool::new(false),
            pins: AtomicUsize::new(0),
            seed_holds: AtomicUsize::new(0),
        })
    }

    /// Keep the idle reaper off this helper until the returned pin drops.
    pub fn pin(self: &Arc<Self>) -> HelperPin {
        self.pins.fetch_add(1, Ordering::SeqCst);
        HelperPin {
            helper: Arc::clone(self),
        }
    }

    /// Stop re-seeding the private store until the returned hold drops. See
    /// [`SeedHold`].
    pub fn hold_seed(self: &Arc<Self>) -> SeedHold {
        self.seed_holds.fetch_add(1, Ordering::SeqCst);
        SeedHold {
            helper: Arc::clone(self),
        }
    }

    /// Delete private stores left by a previous runtime.
    ///
    /// Every directory of another boot goes outright: a pid from a previous
    /// boot names nothing. Within this boot, a directory whose `<pid>` is
    /// gone or has been recycled goes too. Without this a host crash leaves a
    /// copy of every credential on disk indefinitely.
    pub fn sweep_orphans(&self) {
        let Some(root) = self.root.as_ref() else {
            return;
        };
        let current_boot = registry::boot_id();
        let Ok(entries) = std::fs::read_dir(root.path()) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(boot) = name.to_str() else { continue };
            if current_boot.as_deref() != Some(boot) {
                let _ = root.remove_dir_all(Path::new(boot));
                continue;
            }
            let boot_dir = entry.path();
            let Ok(inner) = std::fs::read_dir(&boot_dir) else {
                continue;
            };
            for leaf in inner.flatten() {
                let leaf_name = leaf.file_name();
                let Some(leaf_str) = leaf_name.to_str() else {
                    continue;
                };
                if !process_still_ours(leaf_str) {
                    kill_orphan_group(&leaf.path());
                    let _ = root.remove_dir_all(&Path::new(boot).join(leaf_str));
                }
            }
        }
    }

    /// A helper running under this exact environment, spawning or replacing
    /// one as needed, with its private store re-seeded from `auth_path` so
    /// `GET /provider` answers from the real credentials.
    pub async fn ensure(
        self: &Arc<Self>,
        env: &SecretMap,
        auth_path: &Path,
    ) -> Result<Ready, HelperError> {
        let root = self.root.as_ref().ok_or(HelperError::NoRoot)?;
        let fingerprint = fingerprint(env);

        let mut guard = self.inner.clone().lock_owned().await;
        let mut replaced = false;
        if let Some(running) = guard.as_ref() {
            if running.fingerprint == fingerprint {
                let private = running.private_data_home.clone();
                let base_url = running.base_url.clone();
                // Re-seed on every use: the real store may have changed since
                // the last request, and `/provider` reads it live. The one
                // exception is a callback mid-write — see [`SeedHold`].
                if self.seed_holds.load(Ordering::SeqCst) == 0 {
                    let seed_home = private.clone();
                    let source = auth_path.to_owned();
                    guard = helper_blocking(move || {
                        seed_private_store(&seed_home, &source)?;
                        Ok(guard)
                    })
                    .await?;
                }
                if let Some(running) = guard.as_mut() {
                    running.last_used = Instant::now();
                }
                return Ok(Ready {
                    base_url,
                    private_data_home: private,
                    replaced: false,
                });
            }
            if let Some(running) = guard.take() {
                let cleanup_root = root.clone();
                guard = helper_blocking(move || {
                    teardown(&cleanup_root, running);
                    Ok(guard)
                })
                .await?;
                replaced = true;
            }
        }

        let setup_root = root.clone();
        let source = auth_path.to_owned();
        let (relative, private_data_home, returned_guard) = helper_blocking(move || {
            let (relative, home) = private_dir(&setup_root)?;
            seed_private_store(&home, &source)?;
            Ok((relative, home, guard))
        })
        .await?;
        guard = returned_guard;
        let spawned = spawn_helper(env, &private_data_home).await;
        let (base_url, pgid) = match spawned {
            Ok(pair) => pair,
            Err(e) => {
                let cleanup_root = root.clone();
                let _ = helper_blocking(move || {
                    let _guard = guard;
                    let _ = cleanup_root.remove_dir_all(&relative);
                    Ok(())
                })
                .await;
                return Err(e);
            }
        };
        *guard = Some(Running {
            fingerprint,
            base_url: base_url.clone(),
            pgid,
            private_data_home: private_data_home.clone(),
            relative,
            last_used: Instant::now(),
        });
        drop(guard);
        self.start_reaper();
        Ok(Ready {
            base_url,
            private_data_home,
            replaced,
        })
    }

    /// Kill the helper and remove its private store. Called on engine
    /// shutdown and by the idle reaper.
    pub async fn shutdown(&self) {
        let mut guard = self.inner.clone().lock_owned().await;
        let running = guard.take();
        if let (Some(root), Some(running)) = (self.root.as_ref(), running) {
            let cleanup_root = root.clone();
            let _ = helper_blocking(move || {
                let _guard = guard;
                teardown(&cleanup_root, running);
                Ok(())
            })
            .await;
        }
    }

    fn start_reaper(self: &Arc<Self>) {
        if self.reaper_started.swap(true, Ordering::SeqCst) {
            return;
        }
        // Weak, so a dropped engine's reaper stops instead of holding the
        // helper (and its private credential copy) alive for the process's
        // lifetime. Tests build and drop engines constantly.
        let weak: Weak<Self> = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(REAP_INTERVAL).await;
                let Some(helper) = weak.upgrade() else { return };
                let idle = {
                    let guard = helper.inner.lock().await;
                    guard.as_ref().map(|running| {
                        running.last_used.elapsed() >= IDLE_TIMEOUT
                            && helper.pins.load(Ordering::SeqCst) == 0
                    })
                };
                match idle {
                    Some(true) => helper.shutdown().await,
                    // Nothing running: the reaper has no work and a later
                    // spawn restarts it.
                    None => {
                        helper.reaper_started.store(false, Ordering::SeqCst);
                        return;
                    }
                    Some(false) => {}
                }
            }
        });
    }
}

async fn helper_blocking<T, F>(job: F) -> Result<T, HelperError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, HelperError> + Send + 'static,
{
    crate::blocking::run_blocking(job)
        .await
        .map_err(|error| HelperError::Io(error.to_string()))?
}

fn teardown(root: &PinnedRoot, running: Running) {
    kill_pgroup(running.pgid);
    // Confined by the pinned root, so a replaced or renamed path cannot
    // redirect the removal.
    if let Err(e) = root.remove_dir_all(&running.relative) {
        tracing::warn!(
            path = %running.private_data_home.display(),
            err = %e,
            "auth helper: private credential copy left behind"
        );
    }
}

pub(crate) fn kill_pgroup(pgid: i32) {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;
    let _ = kill(Pid::from_raw(-pgid), Signal::SIGKILL);
}

/// Kill the helper a dead runtime left behind.
///
/// `PR_SET_PDEATHSIG` covers the process unc forks, and that is not the
/// process that ends up serving: `opencode serve` hands off to a worker which
/// inherits no parent-death signal. Verified on 1.18.30 — the survivor is
/// reparented to init with the same argv. So a runtime that dies without
/// running teardown leaves a live server holding a copy of every credential
/// in the store on a localhost port, and deleting its directory alone takes
/// away only a file it already has open.
///
/// The group is named by `PGID_FILE` inside the private directory, written at
/// spawn. Nothing else can name it: the directory is keyed on the RUNTIME's
/// pid, and the helper is its own session leader. The group is signalled only
/// when every member is an opencode process, because the leader's pid becomes
/// reusable once it is reaped and a group could in principle have taken that
/// number since.
fn kill_orphan_group(dir: &Path) {
    let Ok(raw) = std::fs::read_to_string(dir.join(PGID_FILE)) else {
        return;
    };
    let Ok(pgid) = raw.trim().parse::<i32>() else {
        return;
    };
    if pgid <= 1 || !registry::pgroup_is_opencode(pgid) {
        return;
    }
    tracing::warn!(
        pgid,
        "auth helper: killing an opencode server orphaned by a previous runtime"
    );
    kill_pgroup(pgid);
}

/// `<pid>-<startTime>` still names this process.
fn process_still_ours(leaf: &str) -> bool {
    let Some((pid, start)) = leaf.split_once('-') else {
        return false;
    };
    let Ok(pid) = pid.parse::<u32>() else {
        return false;
    };
    let Ok(start) = start.parse::<u64>() else {
        return false;
    };
    registry::start_time(pid) == Some(start)
}

/// A private directory for this runtime process, at
/// `<root>/<bootId>/<pid>-<startTime>`.
fn private_dir(root: &PinnedRoot) -> Result<(PathBuf, PathBuf), HelperError> {
    let boot = registry::boot_id().unwrap_or_else(|| "unknown-boot".to_string());
    let pid = std::process::id();
    let start = registry::start_time(pid).unwrap_or(0);
    let relative = PathBuf::from(sanitize_component(&boot)).join(format!("{pid}-{start}"));
    let child = root
        .child(&relative, true)
        .map_err(|e| HelperError::Io(format!("create {}: {e}", relative.display())))?;
    // `PinnedRoot::child` creates at 0755. These directories hold a copy of
    // every credential in the store.
    tighten(root.path());
    tighten(&root.path().join(sanitize_component(&boot)));
    tighten(child.path());
    Ok((relative, child.path().to_path_buf()))
}

fn tighten(path: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

fn sanitize_component(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

/// Copy the real store into the private one, so `/provider` reports the
/// credentials that actually apply.
fn seed_private_store(private_data_home: &Path, auth_path: &Path) -> Result<(), HelperError> {
    let target = private_data_home.join("opencode").join("auth.json");
    let current: AuthStore = store::read_store(auth_path).unwrap_or_default();
    store::write_store(&target, &current)?;
    tighten(&private_data_home.join("opencode"));
    Ok(())
}

/// Hash the env map the helper will run under. Any change replaces the
/// helper, because `auth_file(env)` and every provider variable are inputs to
/// what the running server believes.
fn fingerprint(env: &SecretMap) -> String {
    let mut pairs: Vec<(&String, &SecretString)> = env.iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    let mut hasher = Sha256::new();
    for (key, value) in pairs {
        hasher.update(key.as_bytes());
        hasher.update([0]);
        hasher.update(value.as_bytes());
        hasher.update([0]);
    }
    crate::wire::lowercase_hex(&hasher.finalize())
}

pub(crate) async fn spawn_helper(
    env: &SecretMap,
    private_data_home: &Path,
) -> Result<(String, i32), HelperError> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::process::Command;

    let mut cmd = Command::new("opencode");
    cmd.args(["serve", "--port", "0", "--hostname", "127.0.0.1"])
        .env_clear()
        .envs(env)
        .env("OPENCODE_DISABLE_PROJECT_CONFIG", "1")
        .env("XDG_DATA_HOME", private_data_home)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            // Own process group: the launcher spawns a worker, and only a
            // group kill reaps both.
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)?;
            // Covers the process unc forks, which is the launcher: `opencode
            // serve` hands off to a worker that inherits no parent-death
            // signal. A crashed runtime therefore leaves the worker, and the
            // next runtime's `sweep_orphans` kills it by the group recorded
            // in `PGID_FILE`.
            #[cfg(target_os = "linux")]
            nix::sys::prctl::set_pdeathsig(Some(nix::sys::signal::Signal::SIGKILL))
                .map_err(std::io::Error::other)?;
            Ok(())
        });
    }
    crate::priority::Tier::Harness.apply_tokio(&mut cmd);
    // The helper reads provider plugins and config that agents can write, so
    // it runs in the runtime-tool domain with only its own copy of the store.
    crate::sandbox::tool_with_private(private_data_home).apply_tokio(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(HelperError::NotInstalled)
        }
        Err(e) => return Err(HelperError::Io(format!("spawn opencode serve: {e}"))),
    };
    let Some(pid) = child.id() else {
        let _ = child.kill().await;
        return Err(HelperError::Io("spawned helper has no pid".into()));
    };
    let pgid = pid as i32;

    let Some(stdout) = child.stdout.take() else {
        kill_pgroup(pgid);
        return Err(HelperError::Io("helper stdout pipe missing".into()));
    };
    let stderr = child.stderr.take();
    let mut lines = BufReader::new(stdout).lines();
    let re = regex::Regex::new(r"opencode server listening on (http://[\d.]+:\d+)")
        .expect("static listen-url pattern");
    let url = tokio::select! {
        found = async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(url) = re.captures(&line).and_then(|c| c.get(1)) {
                    return Some(url.as_str().to_string());
                }
            }
            None
        } => found,
        _ = tokio::time::sleep(LISTEN_TIMEOUT) => None,
    };
    match url {
        Some(url) => {
            // Before the URL is returned, so no caller can observe a running
            // helper whose group is unrecorded.
            let record = private_data_home.join(PGID_FILE);
            let _ = helper_blocking(move || {
                let _ = std::fs::write(record, pgid.to_string());
                Ok(())
            })
            .await;
            // The helper outlives this function, so its pipes have to as
            // well: dropping the reader ends closes them, and the next line
            // the server logs hits a broken pipe. `child` moves in too, so
            // the handle is not dropped while the process runs.
            tokio::spawn(async move {
                let _child = child;
                let mut err_lines = stderr.map(|e| BufReader::new(e).lines());
                loop {
                    let out = lines.next_line();
                    match err_lines.as_mut() {
                        Some(err) => {
                            tokio::select! {
                                line = out => match line {
                                    Ok(Some(line)) => tracing::debug!(target: "opencode_auth_helper", "{line}"),
                                    _ => break,
                                },
                                line = err.next_line() => match line {
                                    Ok(Some(line)) => tracing::debug!(target: "opencode_auth_helper", "{line}"),
                                    _ => break,
                                },
                            }
                        }
                        None => match out.await {
                            Ok(Some(line)) => {
                                tracing::debug!(target: "opencode_auth_helper", "{line}")
                            }
                            _ => break,
                        },
                    }
                }
            });
            Ok((url.trim_end_matches('/').to_string(), pgid))
        }
        None => {
            kill_pgroup(pgid);
            Err(HelperError::NoListenUrl)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn env_of(pairs: &[(&str, &str)]) -> SecretMap {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string().into()))
            .collect()
    }

    /// `sha256(b"A\01\0B\02\0")`, computed with `sha256sum`: lowercase, zero-padded hex.
    #[test]
    fn the_fingerprint_is_the_lowercase_sha256_hex_of_sorted_nul_separated_pairs() {
        assert_eq!(
            fingerprint(&env_of(&[("B", "2"), ("A", "1")])),
            "71a7d01354270cc8550de86a5cdf29f0bd80f6f7f10968472dbc29443539de0d"
        );
    }

    #[test]
    fn the_fingerprint_changes_with_any_variable_that_moves_the_store() {
        let base = env_of(&[("HOME", "/home/u"), ("XDG_DATA_HOME", "/d")]);
        assert_eq!(fingerprint(&base), fingerprint(&base.clone()));

        let mut moved = base.clone();
        moved.insert("XDG_DATA_HOME".into(), "/other".into());
        assert_ne!(fingerprint(&base), fingerprint(&moved));

        let mut extra = base.clone();
        extra.insert("OPENROUTER_API_KEY".into(), "k".into());
        assert_ne!(fingerprint(&base), fingerprint(&extra));

        // Order of iteration must not matter.
        let reordered = env_of(&[("XDG_DATA_HOME", "/d"), ("HOME", "/home/u")]);
        assert_eq!(fingerprint(&base), fingerprint(&reordered));
    }

    #[test]
    fn the_private_store_is_a_0700_copy_with_a_0600_auth_file() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real/opencode/auth.json");
        let mut current = AuthStore::new();
        current.insert("anthropic".into(), json!({"type":"oauth","refresh":"r"}));
        store::write_store(&real, &current).unwrap();

        let private = dir.path().join("private");
        seed_private_store(&private, &real).unwrap();

        let copy = private.join("opencode/auth.json");
        assert_eq!(store::read_store(&copy).unwrap(), current);
        assert_eq!(
            std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(private.join("opencode"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }

    #[test]
    fn seeding_an_empty_store_produces_an_empty_copy() {
        let dir = tempfile::tempdir().unwrap();
        let private = dir.path().join("private");
        seed_private_store(&private, &dir.path().join("nothing/auth.json")).unwrap();
        assert!(store::read_store(&private.join("opencode/auth.json"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_runtime_without_a_repos_dir_has_no_helper() {
        let helper = AuthHelper::new(None);
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let result = rt.block_on(helper.ensure(&HashMap::new(), Path::new("/tmp/auth.json")));
        assert!(matches!(result, Err(HelperError::NoRoot)));
    }

    #[test]
    fn the_orphan_sweep_keeps_this_boot_and_this_process_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), true).unwrap();
        let boot = registry::boot_id().expect("linux boot id");
        let pid = std::process::id();
        let start = registry::start_time(pid).unwrap();

        let mine = dir.path().join(&boot).join(format!("{pid}-{start}"));
        // Same boot, but a pid whose start time cannot match.
        let recycled = dir.path().join(&boot).join(format!("{pid}-{}", start + 1));
        let other_boot = dir
            .path()
            .join("00000000-0000-0000-0000-000000000000")
            .join("1-1");
        for path in [&mine, &recycled, &other_boot] {
            std::fs::create_dir_all(path).unwrap();
        }

        AuthHelper::new(Some(root)).sweep_orphans();

        assert!(mine.exists(), "the live process's own copy must survive");
        assert!(!recycled.exists(), "a recycled pid's copy must go");
        assert!(
            !other_boot.parent().unwrap().exists(),
            "a previous boot's tree must go outright"
        );
    }

    /// A process whose executable is named `opencode`, in its own session,
    /// so it stands in for the worker `opencode serve` leaves behind.
    fn fake_helper_group(dir: &Path, executable: &str) -> std::process::Child {
        use std::os::unix::process::CommandExt as _;
        let bin = dir.join(executable);
        // Not a renamed /bin/sleep: where that is a multicall coreutils
        // (uutils, Ubuntu 25.10+) it dispatches on argv[0] and exits at once.
        // The shell's builtin `read` blocks on the open stdin pipe without
        // forking, so the group's only member is named `executable`.
        std::fs::copy("/bin/sh", &bin).expect("copy a shell");
        let mut cmd = std::process::Command::new(&bin);
        cmd.args(["-c", "read line"])
            .stdin(std::process::Stdio::piped());
        unsafe {
            cmd.pre_exec(|| {
                nix::unistd::setsid()
                    .map(|_| ())
                    .map_err(std::io::Error::other)
            });
        }
        crate::adapter::test_spawn::spawn_fresh_executable(&mut cmd).expect("spawn the fake helper")
    }

    /// Wait briefly for a child to die, so a test does not race the signal.
    fn died(child: &mut std::process::Child) -> bool {
        for _ in 0..40 {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }

    /// The private directory of a runtime that is gone, naming `pgid` as the
    /// helper it left running.
    fn dead_owners_leaf(dir: &Path, boot: &str, pgid: u32) -> PathBuf {
        let pid = std::process::id();
        let start = registry::start_time(pid).unwrap();
        let leaf = dir.join(boot).join(format!("{pid}-{}", start + 1));
        std::fs::create_dir_all(&leaf).unwrap();
        std::fs::write(leaf.join(PGID_FILE), pgid.to_string()).unwrap();
        leaf
    }

    #[test]
    fn the_sweep_kills_an_opencode_server_a_dead_runtime_left_running() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(&dir.path().join("root"), true).unwrap();
        let boot = registry::boot_id().expect("linux boot id");
        let mut orphan = fake_helper_group(dir.path(), "opencode");
        let leaf = dead_owners_leaf(root.path(), &boot, orphan.id());

        AuthHelper::new(Some(root)).sweep_orphans();

        assert!(
            died(&mut orphan),
            "deleting the directory is not enough: the server holds the \
             credentials it already read"
        );
        assert!(!leaf.exists(), "the private copy must go with it");
    }

    #[test]
    fn the_sweep_leaves_a_group_that_is_not_opencode_alone() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(&dir.path().join("root"), true).unwrap();
        let boot = registry::boot_id().expect("linux boot id");
        // A recycled pgid could name anything. Nothing but opencode may be
        // signalled on the strength of a stale file.
        let mut bystander = fake_helper_group(dir.path(), "something-else");
        let leaf = dead_owners_leaf(root.path(), &boot, bystander.id());

        AuthHelper::new(Some(root)).sweep_orphans();

        assert!(
            matches!(bystander.try_wait(), Ok(None)),
            "a group that is not opencode must survive"
        );
        assert!(!leaf.exists(), "the private copy still goes");
        let _ = bystander.kill();
        let _ = bystander.wait();
    }

    #[test]
    fn a_leftover_directory_with_no_recorded_group_is_still_removed() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(&dir.path().join("root"), true).unwrap();
        let boot = registry::boot_id().expect("linux boot id");
        let pid = std::process::id();
        let start = registry::start_time(pid).unwrap();
        let leaf = root.path().join(&boot).join(format!("{pid}-{}", start + 1));
        std::fs::create_dir_all(&leaf).unwrap();

        AuthHelper::new(Some(root)).sweep_orphans();
        assert!(!leaf.exists());
    }

    #[test]
    fn a_boot_id_never_becomes_a_path_component_verbatim() {
        assert_eq!(sanitize_component("../../etc"), "______etc");
        assert_eq!(
            sanitize_component("2a0e0b8c-1111-4222-8333-444455556666"),
            "2a0e0b8c-1111-4222-8333-444455556666"
        );
    }
}
