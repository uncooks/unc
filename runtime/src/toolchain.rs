//! The image's toolchain hook, run once at startup.
//!
//! Runtime images name a hook runner in `UNC_TOOLCHAIN_HOOK`
//! (`docker/unc-toolchain.sh`). It sources the drop-in hooks in
//! `/etc/unc/toolchains.d`, which seed the shared toolchain caches on the store
//! from the image and run each tool's own cache GC. The runtime runs
//! `<hook> seed` before admission, which also suits cache maintenance that
//! must not race agents (uv's prune), and `<hook> gc` in the background; an
//! authorized mise deletion pass runs after hook GC on its own deadline.
//!
//! The hooks read and write store paths agents can write, so both phases run
//! in the runtime-tool sandbox with the docker group fence, the agent base env
//! and the workload priority: a hook planted or altered by an agent gains
//! nothing beyond agent-level access. Startup calls this after the fence is
//! initialized and before any agent is admitted, so seeding finishes first.

use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::LazyLock;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Child;
use tokio::{sync::watch, task::JoinHandle};

mod installed;
mod state;

pub(crate) use state::{DeletionLease, DeletionPass, GcDecision, RetentionMap};
pub use state::{ToolchainState, ToolchainsInstallOutcome};

pub(crate) const MAX_TOOLCHAINS: usize = 50;
pub(crate) const TOOLCHAIN_APPLY_TIMEOUT: Duration = Duration::from_secs(20);
pub(crate) const TOOLCHAIN_INSTALL_TIMEOUT: Duration = Duration::from_secs(600);
const TOOLCHAIN_CONFIGURE_TIMEOUT: Duration = Duration::from_secs(10);
const TOOLCHAIN_WITNESS_TIMEOUT: Duration = Duration::from_secs(5);
const TOOLCHAIN_PHASES_TIMEOUT: Duration = Duration::from_secs(5);
const TOOLCHAIN_ACTIVATION_MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToolchainPin {
    pub tool: String,
    pub version: String,
}

impl ToolchainPin {
    pub(crate) fn is_valid(&self) -> bool {
        use regex::Regex;
        static SHORT: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[a-z0-9][a-z0-9._-]*$").unwrap());
        static BACKEND: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._@/+-]*$").unwrap());
        static SCOPED: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$").unwrap());
        static VERSION_CHARSET: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._+-]*$").unwrap());
        static BARE_MAJOR: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^[vV]?[0-9]{1,4}$").unwrap());
        let version = &self.version;
        if !(1..=64).contains(&version.len())
            || !VERSION_CHARSET.is_match(version)
            || BARE_MAJOR.is_match(version)
        {
            return false;
        }
        let version = version.to_ascii_lowercase();
        if matches!(
            version.as_str(),
            "latest" | "lts" | "stable" | "beta" | "nightly" | "master" | "main" | "system"
        ) || version.starts_with("lts-")
            || version.starts_with("sub-")
        {
            return false;
        }
        match self.tool.split_once(':') {
            Some((backend, spec)) => {
                spec.len() <= 128
                    && !spec.contains("..")
                    && [
                        "aqua", "github", "gitlab", "npm", "pipx", "cargo", "go", "ubi", "gem",
                    ]
                    .contains(&backend)
                    && (BACKEND.is_match(spec) || (backend == "npm" && SCOPED.is_match(spec)))
            }
            None => SHORT.is_match(&self.tool),
        }
    }
}

/// Names the hook runner. Unset (local runtimes) means no hook runs.
pub const HOOK_ENV: &str = "UNC_TOOLCHAIN_HOOK";
/// Overrides the runner's hooks directory; forwarded to the hook as is.
pub const HOOKS_DIR_ENV: &str = "UNC_TOOLCHAINS_DIR";
/// How long startup waits for `seed` before killing it and going on.
pub const SEED_TIMEOUT: Duration = Duration::from_secs(60);
/// Maximum lifetime of the finite cache GC phase.
pub const GC_TIMEOUT: Duration = Duration::from_secs(300);

/// Run the hook `UNC_TOOLCHAIN_HOOK` names, if any: see [`run`].
pub async fn run_from_env() -> Option<JoinHandle<Option<ExitStatus>>> {
    run_from_env_with_mise(None).await
}

pub async fn run_from_env_with_mise(
    mise: Option<crate::mise_gc::StartupGc>,
) -> Option<JoinHandle<Option<ExitStatus>>> {
    run_from_env_with_mise_inner(mise, None, None).await
}

pub async fn run_from_env_with_mise_control(
    mise: Option<crate::mise_gc::StartupGc>,
    toolchains: Option<ToolchainState>,
    draining: watch::Receiver<bool>,
) -> Option<JoinHandle<Option<ExitStatus>>> {
    run_from_env_with_mise_inner(mise, toolchains, Some(draining)).await
}

async fn run_from_env_with_mise_inner(
    mise: Option<crate::mise_gc::StartupGc>,
    toolchains: Option<ToolchainState>,
    draining: Option<watch::Receiver<bool>>,
) -> Option<JoinHandle<Option<ExitStatus>>> {
    let hook = std::env::var_os(HOOK_ENV).filter(|hook| !hook.is_empty());
    match hook {
        Some(hook) => {
            Some(run_with_mise(Path::new(&hook), SEED_TIMEOUT, mise, toolchains, draining).await)
        }
        None => mise.map(|mise| detach_gc(None, Some(mise), toolchains, draining)),
    }
}

/// Run seed first, then start GC in the background. Dropping its handle
/// leaves it running. Hook failures are logged, not returned.
pub async fn run(hook: &Path, seed_timeout: Duration) -> JoinHandle<Option<ExitStatus>> {
    run_with_mise(hook, seed_timeout, None, None, None).await
}

async fn run_with_mise(
    hook: &Path,
    seed_timeout: Duration,
    mise: Option<crate::mise_gc::StartupGc>,
    toolchains: Option<ToolchainState>,
    draining: Option<watch::Receiver<bool>>,
) -> JoinHandle<Option<ExitStatus>> {
    match spawn(hook, "seed") {
        Ok(mut child) => match tokio::time::timeout(seed_timeout, child.wait()).await {
            Ok(Ok(status)) => log_exit("seed", status),
            Ok(Err(error)) => tracing::warn!(%error, "toolchain hook seed: wait failed"),
            Err(_) => {
                tracing::warn!(
                    timeout_secs = seed_timeout.as_secs(),
                    "toolchain hook seed timed out; killing it"
                );
                kill_group(&child);
                let _ = child.kill().await;
            }
        },
        Err(error) => {
            tracing::warn!(hook = %hook.display(), %error, "toolchain hook seed: spawn failed")
        }
    }

    detach_gc(Some(hook.to_owned()), mise, toolchains, draining)
}

fn detach_gc(
    hook: Option<std::path::PathBuf>,
    mise: Option<crate::mise_gc::StartupGc>,
    toolchains: Option<ToolchainState>,
    draining: Option<watch::Receiver<bool>>,
) -> JoinHandle<Option<ExitStatus>> {
    tokio::spawn(async move {
        tokio::select! {
            biased;
            () = wait_for_drain(draining) => None,
            status = async {
                // run_gc's runner owns the only deadline, so the hook group is
                // killed and reaped before the mise pass starts.
                let status = match hook {
                    Some(hook) => run_gc(&hook).await,
                    None => None,
                };
                if let Some(mise) = mise {
                    mise.run(toolchains).await;
                }
                status
            } => status,
        }
    })
}

async fn wait_for_drain(draining: Option<watch::Receiver<bool>>) {
    if let Some(mut draining) = draining {
        // Losing the supervisor is also a reason to stop background GC.
        let _ = draining.wait_for(|draining| *draining).await;
    } else {
        std::future::pending().await
    }
}

async fn run_gc(hook: &Path) -> Option<ExitStatus> {
    let result = crate::timing::run_with_deadline_async(&mut command(hook, "gc"), GC_TIMEOUT).await;
    match result {
        Ok(output) => {
            for (stream, bytes) in [("stdout", output.stdout), ("stderr", output.stderr)] {
                for line in String::from_utf8_lossy(&bytes).lines() {
                    tracing::info!(phase = "gc", stream, "toolchain hook: {line}");
                }
            }
            log_exit("gc", output.status);
            Some(output.status)
        }
        Err(error) => {
            tracing::warn!(hook = %hook.display(), %error, "toolchain hook gc failed");
            None
        }
    }
}

fn command(hook: &Path, phase: &'static str) -> tokio::process::Command {
    let mut cmd = crate::sandbox::tokio_tool_command(hook);
    cmd.env_clear()
        .envs(crate::agent_env::agent_base_env(
            crate::agent_env::configured_passthrough(),
        ))
        .env_remove(crate::agent_env::MISE_TRUSTED_CONFIG_PATHS)
        .current_dir("/")
        .arg(phase)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Its own group, so a timeout kills the tools it started too.
        .process_group(0);
    if let Some(dir) = std::env::var_os(HOOKS_DIR_ENV) {
        cmd.env(HOOKS_DIR_ENV, dir);
    }
    crate::priority::Tier::Workload.apply_tokio(&mut cmd);
    cmd
}

fn spawn(hook: &Path, phase: &'static str) -> std::io::Result<Child> {
    let mut child = command(hook, phase).spawn()?;
    tracing::info!(phase, pid = child.id(), "toolchain hook started");
    log_lines(phase, "stdout", child.stdout.take());
    log_lines(phase, "stderr", child.stderr.take());
    Ok(child)
}

fn log_lines(
    phase: &'static str,
    stream: &'static str,
    pipe: Option<impl AsyncRead + Unpin + Send + 'static>,
) {
    let Some(pipe) = pipe else { return };
    tokio::spawn(async move {
        let mut lines = BufReader::new(pipe).split(b'\n');
        while let Ok(Some(line)) = lines.next_segment().await {
            tracing::info!(
                phase,
                stream,
                "toolchain hook: {}",
                String::from_utf8_lossy(&line)
            );
        }
    });
}

fn log_exit(phase: &'static str, status: ExitStatus) {
    if status.success() {
        tracing::info!(phase, "toolchain hook finished");
    } else {
        tracing::warn!(phase, %status, "toolchain hook failed");
    }
}

fn kill_group(child: &Child) {
    if let Some(pid) = child.id() {
        let _ = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(pid as i32),
            nix::sys::signal::Signal::SIGKILL,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Install an executable hook without this process holding a write
    /// descriptor to it. A concurrent test fork can inherit such a descriptor
    /// until exec, and Linux then refuses execve of the inode with ETXTBSY.
    pub(super) fn write_hook(path: &Path, script: &str) {
        use std::io::Write;
        let mut child = std::process::Command::new("sh")
            .args(["-c", "cat > \"$1\" && chmod 755 \"$1\"", "sh"])
            .arg(path)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(script.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success());
    }

    #[test]
    fn toolchain_version_accepts_exact_release_spellings() {
        let max_length = format!("1.0-{}.", "a".repeat(59));
        for version in [
            "22.11.0",
            "v1.2.3",
            "3.13.0rc1",
            "1.0.0-beta.1",
            "1.2.3-rc.1+build.5",
            "nightly-2026-08-13",
            "pypy3.10-7.3.17",
            "temurin-21.0.5+11.0.LTS",
            "jruby-9.4.9.0",
            "r27c",
            "extended_0.140.0",
            "20240101",
            "12345",
            "22.11",
            max_length.as_str(),
        ] {
            assert!(
                ToolchainPin {
                    tool: "node".into(),
                    version: version.into(),
                }
                .is_valid(),
                "rejected exact version {version:?}"
            );
        }
    }

    #[test]
    fn toolchain_version_rejects_selectors_and_disallowed_characters() {
        for version in [
            "",
            "latest",
            "LTS",
            "lts-iron",
            "stable",
            "beta",
            "nightly",
            "master",
            "main",
            "system",
            "22",
            "v22",
            "2024",
            "v2024",
            "V22",
            "sub-1:20",
            "prefix:22",
            "ref:main",
            "path:/x",
            "-1.0",
            ".1",
            "1.0/2",
            "1 0",
            "lts/*",
            "SuB-20",
            "LtS-iron",
            "1.0\n",
            "é1.0",
        ] {
            assert!(
                !ToolchainPin {
                    tool: "node".into(),
                    version: version.into(),
                }
                .is_valid(),
                "accepted invalid version {version:?}"
            );
        }

        for length in [65, 100_000] {
            let version = format!("r{}", "1".repeat(length - 1));
            assert!(
                !ToolchainPin {
                    tool: "node".into(),
                    version,
                }
                .is_valid(),
                "accepted version of {length} bytes"
            );
        }
    }

    #[test]
    fn empty_toolchain_config_has_an_empty_tools_table() {
        let rendered = render_config(&[]).unwrap();
        let config: toml::Table = rendered.parse().unwrap();
        assert!(config["tools"].as_table().unwrap().is_empty());
        assert!(rendered.starts_with("# Managed by unc runtime toolchain settings"));
    }

    #[test]
    fn toolchain_install_proof_uses_the_effective_mise_data_dir() {
        let home = Path::new("/home/unc");
        let resolve = |mise_data, xdg_data| {
            installed::data_dir(home, |name| {
                match name {
                    "MISE_DATA_DIR" => mise_data,
                    "XDG_DATA_HOME" => xdg_data,
                    _ => None,
                }
                .map(std::ffi::OsString::from)
            })
        };
        assert_eq!(resolve(None, None), Some(home.join(".local/share/mise")));
        assert_eq!(
            resolve(Some(""), Some("/store/xdg")),
            Some("/store/xdg/mise".into())
        );
        assert_eq!(
            resolve(Some("/store/mise"), Some("/store/xdg")),
            Some("/store/mise".into())
        );
        assert_eq!(resolve(Some("relative"), Some("/store/xdg")), None);
        assert_eq!(
            installed::system_data_dir(|_| None),
            Some("/usr/local/share/mise".into())
        );
        assert_eq!(
            installed::system_data_dir(|key| {
                (key == "MISE_SYSTEM_DATA_DIR").then(|| "/opt/baked/mise".into())
            }),
            Some("/opt/baked/mise".into())
        );
        assert_eq!(
            installed::system_data_dir(|key| {
                (key == "MISE_SYSTEM_INSTALLS_DIR").then(|| "/opt/baked/installs".into())
            }),
            None
        );
    }

    #[tokio::test]
    async fn toolchain_capability_requires_hook_phases_and_default_global_config_path() {
        let dir = tempfile::tempdir().unwrap();
        let hook = dir.path().join("hook");
        let environment = [
            (HOOK_ENV, hook.as_os_str().to_owned()),
            ("HOME", dir.path().as_os_str().to_owned()),
        ]
        .into_iter()
        .collect::<std::collections::HashMap<_, _>>();
        let check =
            |env: &std::collections::HashMap<_, _>| hook_from_env(|key| env.get(key).cloned());
        assert_eq!(check(&environment).as_deref(), Some(hook.as_path()));
        let mut missing = environment.clone();
        missing.remove(HOOK_ENV);
        assert!(check(&missing).is_none());
        let mut changed = environment.clone();
        for key in [
            "MISE_CONFIG_DIR",
            "MISE_GLOBAL_CONFIG_FILE",
            "MISE_OVERRIDE_CONFIG_FILENAMES",
        ] {
            changed.insert(key, "override".into());
            assert!(check(&changed).is_none(), "{key}");
            changed.remove(key);
        }
        changed.insert(
            "XDG_CONFIG_HOME",
            dir.path().join("other-config").into_os_string(),
        );
        assert!(check(&changed).is_none());
        changed.insert(
            "XDG_CONFIG_HOME",
            dir.path().join(".config").into_os_string(),
        );
        assert_eq!(check(&changed).as_deref(), Some(hook.as_path()));

        assert!(!probe(&hook).await);
        write_hook(
            &hook,
            "#!/bin/sh\nprintf '%s\\n' seed gc reconfigure install\n",
        );
        assert!(!probe(&hook).await);
        write_hook(
            &hook,
            "#!/bin/sh\n[ \"$1\" = phases ] && printf '%s\\n' seed gc configure install\n",
        );
        assert!(probe(&hook).await);
    }

    #[tokio::test]
    async fn toolchain_startup_gc_is_cancelled_at_drain() {
        use std::io::Read;

        let dir = tempfile::tempdir().unwrap();
        let hook = dir.path().join("hook");
        let ready = dir.path().join("ready");
        let parked = dir.path().join("parked");
        for path in [&ready, &parked] {
            let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
            // SAFETY: path is a live NUL-terminated string.
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        }
        write_hook(
            &hook,
            &format!(
                "#!/bin/sh\nexec 9>'{}'; printf R >&9; exec cat <'{}'\n",
                ready.display(),
                parked.display(),
            ),
        );
        let (started, waiting) = tokio::sync::oneshot::channel();
        let (exited, ended) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let mut pipe = std::fs::File::open(ready).unwrap();
            let mut byte = [0];
            pipe.read_exact(&mut byte).unwrap();
            started.send(byte).unwrap();
            assert_eq!(pipe.read(&mut byte).unwrap(), 0);
            exited.send(()).unwrap();
        });
        crate::test_clock::frozen(async {
            let (start_drain, draining) = watch::channel(false);
            let mut gc = detach_gc(Some(hook), None, None, Some(draining));
            tokio::select! {
                message = waiting => assert_eq!(message.unwrap(), *b"R"),
                _ = &mut gc => panic!("gc finished before the child parked"),
            }
            start_drain.send_replace(true);
            assert!(gc.await.unwrap().is_none());
            ended.await.unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn startup_gc_deadline_reaps_the_hook_before_returning() {
        use std::io::BufRead;

        let dir = tempfile::tempdir().unwrap();
        let hook = dir.path().join("hook");
        let ready = dir.path().join("ready");
        let path = std::ffi::CString::new(ready.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: path is a live NUL-terminated string.
        assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        write_hook(
            &hook,
            &format!(
                "#!/bin/sh\necho $$ >'{}'; exec /bin/sleep 60\n",
                ready.display()
            ),
        );
        let (started, waiting) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            std::io::BufReader::new(std::fs::File::open(ready).unwrap())
                .read_line(&mut line)
                .unwrap();
            started.send(line.trim().parse::<i32>().unwrap()).unwrap();
        });
        crate::test_clock::frozen(async {
            let mut gc = detach_gc(Some(hook), None, None, None);
            let pid = tokio::select! {
                pid = waiting => pid.unwrap(),
                _ = &mut gc => panic!("gc finished before the hook started"),
            };
            tokio::time::advance(GC_TIMEOUT * 2).await;
            assert!(gc.await.unwrap().is_none());
            // SAFETY: WNOHANG does not wait; the hook must already be reaped.
            assert_eq!(
                unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
                -1
            );
            assert_eq!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ECHILD)
            );
        })
        .await;
    }

    #[tokio::test]
    async fn gc_deadline_terminates_the_cache_worker() {
        let dir = tempfile::tempdir().unwrap();
        let hook = dir.path().join("hook");
        write_hook(&hook, "#!/bin/sh\nexec /bin/sleep 60\n");
        crate::test_clock::frozen(async {
            let gc = run_gc(&hook);
            tokio::pin!(gc);
            assert!(futures_util::poll!(&mut gc).is_pending());
            tokio::time::advance(GC_TIMEOUT * 2).await;
            assert!(gc.await.is_none());
        })
        .await;
    }
}

/// Discover the image hook once, after the Docker group fence is installed.
pub async fn probe_from_env() -> Option<PathBuf> {
    let hook = hook_from_env(|key| std::env::var_os(key))?;
    if !probe(&hook).await {
        tracing::warn!("toolchain hook does not support configure and install");
        return None;
    }
    Some(hook)
}

fn hook_from_env(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> Option<PathBuf> {
    let hook = PathBuf::from(var(HOOK_ENV).filter(|value| !value.is_empty())?);
    let home = var("HOME")?;
    if !Path::new(&home).is_absolute()
        || [
            "MISE_CONFIG_DIR",
            "MISE_GLOBAL_CONFIG_FILE",
            "MISE_CONFIG_FILE",
            "MISE_OVERRIDE_CONFIG_FILENAMES",
        ]
        .iter()
        .any(|key| var(key).is_some())
        || var("XDG_CONFIG_HOME").is_some_and(|value| {
            !value.is_empty() && Path::new(&value) != Path::new(&home).join(".config")
        })
    {
        tracing::warn!("toolchain configuration requires the default mise global config path");
        return None;
    }
    Some(hook)
}

pub(crate) async fn probe(hook: &Path) -> bool {
    crate::timing::run_with_deadline_async_bounded(
        &mut command(hook, "phases"),
        TOOLCHAIN_PHASES_TIMEOUT,
        4096,
    )
    .await
    .is_ok_and(|out| {
        out.status.success()
            && std::str::from_utf8(&out.stdout).is_ok_and(|phases| {
                ["configure", "install"]
                    .iter()
                    .all(|phase| phases.split_ascii_whitespace().any(|token| token == *phase))
            })
    })
}

fn render_config(pins: &[ToolchainPin]) -> Result<String, toml::ser::Error> {
    use std::collections::BTreeMap;
    let mut versions = BTreeMap::<&str, Vec<&str>>::new();
    for pin in pins {
        versions.entry(&pin.tool).or_default().push(&pin.version);
    }
    let tools = versions
        .into_iter()
        .map(|(key, versions)| {
            let value = if versions.len() == 1 {
                toml::Value::String(versions[0].into())
            } else {
                toml::Value::Array(
                    versions
                        .into_iter()
                        .map(|v| toml::Value::String(v.into()))
                        .collect(),
                )
            };
            (key.to_owned(), value)
        })
        .collect();
    let table = toml::Table::from_iter([("tools".into(), toml::Value::Table(tools))]);
    Ok(format!(
        "# Managed by unc runtime toolchain settings — edits are overwritten\n{}",
        toml::to_string(&table)?
    ))
}

enum ConfigureOutcome {
    Activated,
    Indeterminate,
}

fn config_matches(home: PathBuf, rendered: String) -> std::io::Result<bool> {
    config_matches_in_dir(&mise_config_dir(&home)?, rendered.as_bytes())
}

fn mise_config_dir(home: &Path) -> std::io::Result<crate::safe_remove::PinnedRoot> {
    crate::safe_remove::PinnedRoot::admit(home, false)?.child(Path::new(".config/mise"), false)
}

fn config_matches_in_dir(
    config: &crate::safe_remove::PinnedRoot,
    rendered: &[u8],
) -> std::io::Result<bool> {
    use std::io::Read;
    if rendered.len() > TOOLCHAIN_ACTIVATION_MAX_BYTES {
        return Ok(false);
    }
    let file = config.open_regular(Path::new("config.toml"))?;
    let mut actual = Vec::new();
    file.take((TOOLCHAIN_ACTIVATION_MAX_BYTES + 1) as u64)
        .read_to_end(&mut actual)?;
    Ok(actual == rendered)
}

async fn configure(
    hook: &Path,
    home: &Path,
    rendered: String,
    deadline: tokio::time::Instant,
    read_witness: impl FnOnce(PathBuf, String) -> std::io::Result<bool> + Send + 'static,
) -> std::io::Result<ConfigureOutcome> {
    use std::io::{Seek, Write};
    if rendered.len() > TOOLCHAIN_ACTIVATION_MAX_BYTES {
        return Err(std::io::Error::other(
            "toolchain configuration exceeds the activation witness size",
        ));
    }
    let (rendered, stdin) = tokio::time::timeout_at(
        deadline,
        crate::blocking::run_short_blocking(move || {
            let mut file = tempfile::tempfile()?;
            file.write_all(rendered.as_bytes())?;
            file.rewind()?;
            Ok::<_, std::io::Error>((rendered, file))
        }),
    )
    .await
    .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))?
    .map_err(std::io::Error::other)??;
    let budget = deadline.saturating_duration_since(tokio::time::Instant::now());
    if budget.is_zero() {
        return Err(std::io::ErrorKind::TimedOut.into());
    }
    let status = crate::timing::run_with_deadline_async_streamed(
        command(hook, "configure").stdin(stdin),
        budget.min(TOOLCHAIN_CONFIGURE_TIMEOUT),
        drain_output,
        drain_output,
    )
    .await;
    if status.as_ref().is_ok_and(|status| status.success()) {
        return Ok(ConfigureOutcome::Activated);
    }
    // The child was reaped; it can no longer rename the file. A stalled
    // storage read must not block the gate or let a possibly active config
    // skip its install. The native thread only reads and cannot publish.
    let witness_deadline = tokio::time::Instant::now() + TOOLCHAIN_WITNESS_TIMEOUT;
    let home = home.to_owned();
    let (send, done) = tokio::sync::oneshot::channel();
    if let Err(error) = std::thread::Builder::new()
        .name("toolchain-witness".into())
        .spawn(move || {
            let _ = send.send(read_witness(home, rendered));
        })
    {
        tracing::warn!(%error, "could not start toolchain activation witness");
        return Ok(ConfigureOutcome::Indeterminate);
    }
    match tokio::time::timeout_at(witness_deadline, done).await {
        Ok(Ok(Ok(true))) => Ok(ConfigureOutcome::Activated),
        Ok(Ok(Ok(false))) => Err(status
            .err()
            .unwrap_or_else(|| std::io::Error::other("toolchain configure failed"))),
        Ok(Ok(Err(error)))
            if error.kind() == std::io::ErrorKind::NotFound
                || error.kind() == std::io::ErrorKind::InvalidData =>
        {
            Err(status
                .err()
                .unwrap_or_else(|| std::io::Error::other("toolchain configure failed")))
        }
        Ok(Ok(Err(error))) => {
            tracing::warn!(%error, "could not read toolchain activation witness");
            Ok(ConfigureOutcome::Indeterminate)
        }
        Ok(Err(_)) | Err(_) => {
            tracing::warn!("toolchain activation witness did not finish");
            Ok(ConfigureOutcome::Indeterminate)
        }
    }
}

async fn drain_output(mut pipe: impl AsyncRead + Unpin) -> std::io::Result<()> {
    tokio::io::copy(&mut pipe, &mut tokio::io::sink()).await?;
    Ok(())
}

#[derive(Default)]
struct InstallTail {
    bytes: std::collections::VecDeque<u8>,
}

impl InstallTail {
    fn push(&mut self, bytes: &[u8]) {
        // Keep extra bytes for lossy UTF-8 conversion, then enforce the wire
        // cap on the converted diagnostic.
        const BYTES: usize = 4096;
        self.bytes.extend(bytes.iter().copied());
        let excess = self.bytes.len().saturating_sub(BYTES);
        self.bytes.drain(..excess);
    }

    fn text(&mut self) -> Option<String> {
        let text = String::from_utf8_lossy(self.bytes.make_contiguous());
        let mut end = text.len().saturating_sub(2048);
        while !text.is_char_boundary(end) {
            end += 1;
        }
        let text = text[end..].trim_end();
        let start = text
            .rmatch_indices('\n')
            .nth(19)
            .map_or(0, |(index, _)| index + 1);
        let text = &text[start..];
        (!text.is_empty()).then(|| text.to_owned())
    }
}

/// Stream a bounded diagnostic from each pipe while still draining all output.
/// Keep the redacted stderr tail independently from the first bytes logged.
struct InstallOutput<'a> {
    redactor: crate::redaction::StreamRedactor,
    key: crate::redaction::StreamKey,
    stream: &'static str,
    log_budget: usize,
    line: Vec<u8>,
    overlong: bool,
    tail: Option<&'a mut InstallTail>,
}

impl<'a> InstallOutput<'a> {
    fn new(stream: &'static str, tail: Option<&'a mut InstallTail>) -> Self {
        Self {
            redactor: crate::redaction::StreamRedactor::new(),
            key: crate::redaction::StreamKey::new("toolchain", "install", stream),
            stream,
            log_budget: 16 * 1024,
            line: Vec::new(),
            overlong: false,
            tail,
        }
    }

    async fn read(&mut self, mut pipe: impl AsyncRead + Unpin) -> std::io::Result<()> {
        use tokio::io::AsyncReadExt;

        let mut bytes = [0; 4096];
        loop {
            let n = pipe.read(&mut bytes).await?;
            if n == 0 {
                self.finish();
                return Ok(());
            }
            let clean = self
                .redactor
                .push(&self.key, &bytes[..n], std::time::Instant::now());
            self.accept(&clean);
        }
    }

    fn accept(&mut self, clean: &[u8]) {
        for part in clean.split_inclusive(|b| *b == b'\n') {
            if self.line.len() + part.len() > 8192 {
                self.overlong = true;
                self.line.clear();
            } else if !self.overlong {
                self.line.extend_from_slice(part);
            }
            if part.ends_with(b"\n") {
                self.publish();
            }
        }
    }

    fn finish(&mut self) {
        let clean = self.redactor.finish(&self.key);
        self.accept(&clean);
        if !self.line.is_empty() || self.overlong {
            self.publish();
        }
    }

    fn publish(&mut self) {
        publish_install_line(
            &self.line,
            self.overlong,
            self.stream,
            &mut self.log_budget,
            self.tail.as_deref_mut(),
        );
        self.line.clear();
        self.overlong = false;
    }
}

fn publish_install_line(
    line: &[u8],
    overlong: bool,
    stream: &'static str,
    log_budget: &mut usize,
    tail: Option<&mut InstallTail>,
) {
    use regex::Regex;
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)([a-z][a-z0-9+.-]*://)[^\s/@<>"']+@"#).unwrap());
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"(?i)\b(?:(?:token|password|api[_-]?key)=[^\s&"'\x60]+"#,
            r"|(?:sk-|gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-)[A-Za-z0-9_-]{8,})",
        ))
        .unwrap()
    });
    let sanitized;
    let output = if overlong {
        // Never emit only a fragment of an overlong line: it may split a
        // credential the syntax-based masks would otherwise recognize.
        "[truncated output line]\n"
    } else {
        let clean = strip_ansi_escapes::strip(line);
        let text = String::from_utf8_lossy(&clean).replace('\r', "");
        let text = URL.replace_all(&text, "${1}[redacted]@");
        sanitized = TOKEN.replace_all(&text, "[redacted]").into_owned();
        &sanitized
    };
    if let Some(tail) = tail {
        tail.push(output.as_bytes());
    }
    if *log_budget != 0 {
        let n = crate::redaction_policy::content_chunk_len(output.as_bytes(), *log_budget, true);
        tracing::info!(phase = "install", stream, output = %output[..n].trim_end(), "toolchain hook output");
        if n < output.len() || n == *log_budget {
            *log_budget = 0;
            tracing::info!(phase = "install", stream, "toolchain hook log truncated");
        } else {
            *log_budget -= n;
        }
    }
}

async fn install(
    hook: &Path,
    budget: Duration,
) -> (ToolchainsInstallOutcome, Option<String>, Option<String>) {
    let mut tail = InstallTail::default();
    let status = {
        let mut output = InstallOutput::new("stderr", Some(&mut tail));
        let status = crate::timing::run_with_deadline_async_streamed(
            &mut command(hook, "install"),
            budget,
            |stdout| async move { InstallOutput::new("stdout", None).read(stdout).await },
            |stderr| output.read(stderr),
        )
        .await;
        // The command owns the group through kill and reap. Finalize the
        // already-read stderr independently of pipe EOF, without doing I/O.
        output.finish();
        status
    };
    match status {
        Ok(status) if status.success() => (ToolchainsInstallOutcome::Ok, None, None),
        Ok(status) => (
            ToolchainsInstallOutcome::Failed,
            Some(format!("mise install exited with {status}")),
            tail.text(),
        ),
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => (
            ToolchainsInstallOutcome::TimedOut,
            Some("mise install timed out after 10 min".into()),
            tail.text(),
        ),
        Err(error) => {
            tracing::warn!(kind = ?error.kind(), "could not run mise install");
            (
                ToolchainsInstallOutcome::Failed,
                Some("could not run mise install".into()),
                tail.text(),
            )
        }
    }
}
