//! A repository's `pre-push` hook, run by the runtime before it pushes.
//!
//! The runtime pushes in-process through libgit2 ([`crate::git_transport`]),
//! which runs no hooks. This module runs the coordinator worktree's
//! `pre-push` hook first, the way `git push` would, but with no credential
//! anywhere in its reach:
//!
//! - the hook is found with `git rev-parse --git-path hooks/pre-push` in the
//!   worktree, so `core.hooksPath` (relative paths included) decides, as it
//!   does for `git push`; a missing or non-executable file means no hook;
//! - argv is `origin <url>` with the credential-free push URL; stdin is the
//!   standard ref line `refs/heads/<b> <local> refs/heads/<b> <remote>`, where
//!   `<remote>` is what the remote advertised just before the hook ran
//!   ([`crate::repo::remote_branch_head`]) or 40 zeros;
//! - the environment contains the agent allowlist and configured operator
//!   additions, with every `GIT_*` variable removed. The child runs in the
//!   sandbox's tool domain ([`crate::sandbox::tool_command`]);
//! - the hook and everything it starts share one process group, which is
//!   killed when the hook exits or when its timeout expires.
//!
//! The commit the hook checked and the remote value it was told about are
//! returned as a [`PushPin`]; the push sends exactly that commit and leases on
//! that remote value, so a branch or remote that moves while the hook runs
//! fails the push.

use crate::safe_remove::PassPinnedRoots;
use crate::timing::{DeadlineCommand, LOCAL_GIT_TIMEOUT};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use git2::Oid;

use crate::git_transport::PushPin;
use crate::repo::PushTarget;
use crate::types::WorktreeCliError;

/// Bytes of hook output kept for the failure report: the last ones, since a
/// test runner prints its summary at the end.
pub const OUTPUT_TAIL_BYTES: usize = 16 * 1024;

/// How long to wait for the output pipe to close after the hook's process
/// group was killed. Only a descendant that left the group can hold it open.
const OUTPUT_DRAIN_GRACE: Duration = Duration::from_secs(2);

const EXIT_POLL: Duration = Duration::from_millis(25);

/// A hook to run before a push, with the push it checks.
#[derive(Debug, Clone)]
pub struct HookCheck {
    pub hook: PathBuf,
    pub pin: PushPin,
}

fn fail(message: impl Into<String>) -> WorktreeCliError {
    WorktreeCliError::CommandFailed(message.into())
}

/// `GIT_*` variables in the runtime env. Removed from every child here so an
/// inherited `GIT_DIR`/`GIT_INDEX_FILE`/`GIT_CONFIG_*` cannot redirect it.
fn git_env_vars() -> Vec<OsString> {
    std::env::vars_os()
        .map(|(key, _)| key)
        .filter(|key| key.as_bytes().starts_with(b"GIT_"))
        .collect()
}

fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

/// The hook `name` that git would run from `dir`, or `None` when it has none.
pub fn resolve_hook(dir: &Path, name: &str) -> Result<Option<PathBuf>, WorktreeCliError> {
    let mut cmd = crate::sandbox::git_worktree_command(dir);
    cmd.arg("-C")
        .arg(dir)
        .args(["rev-parse", "--git-path", &format!("hooks/{name}")])
        .stdin(Stdio::null());
    for key in git_env_vars() {
        cmd.env_remove(key);
    }
    let output = cmd
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .map_err(|error| fail(format!("{name} hook lookup: git rev-parse: {error}")))?;
    if !output.status.success() {
        return Err(fail(format!(
            "{name} hook lookup failed in {}: {}",
            dir.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    let raw = String::from_utf8_lossy(&output.stdout)
        .trim_end_matches('\n')
        .to_string();
    if raw.is_empty() {
        return Ok(None);
    }
    let path = PathBuf::from(raw);
    let path = if path.is_relative() {
        dir.join(path)
    } else {
        path
    };
    Ok(is_executable_file(&path).then_some(path))
}

/// `refs/heads/<branch>` in the bare clone.
pub fn local_head(bare_path: &Path, branch: &str) -> Result<Oid, WorktreeCliError> {
    let repo = git2::Repository::open_bare(bare_path)
        .map_err(|error| fail(format!("open bare repository: {}", error.message())))?;
    repo.refname_to_id(&format!("refs/heads/{branch}"))
        .map_err(|error| {
            fail(format!(
                "branch {branch} has no resolvable head: {}",
                error.message()
            ))
        })
}

/// Find the hook and, when there is one, pin the push it will check: the local
/// head and the remote's current value of the branch. `None` means no hook,
/// and the push runs unpinned.
pub fn prepare(
    worktree: &Path,
    bare_path: &Path,
    target: &PushTarget,
    branch: &str,
) -> Result<Option<HookCheck>, WorktreeCliError> {
    prepare_with_expected(worktree, bare_path, target, branch, None)
}

/// Prepare a hook only against the caller's explicit remote lease.
pub fn prepare_with_expected(
    worktree: &Path,
    bare_path: &Path,
    target: &PushTarget,
    branch: &str,
    expected_remote_head_sha: Option<&str>,
) -> Result<Option<HookCheck>, WorktreeCliError> {
    let Some(hook) = resolve_hook(worktree, "pre-push")? else {
        return Ok(None);
    };
    let head = local_head(bare_path, branch)?;
    let remote = crate::repo::remote_branch_head(bare_path, target, branch)?;
    if expected_remote_head_sha.is_some() && remote == Some(head) {
        return Ok(None);
    }
    crate::git_transport::verify_expected_remote_head(branch, expected_remote_head_sha, remote)?;
    Ok(Some(HookCheck {
        hook,
        pin: PushPin { head, remote },
    }))
}

/// The standard pre-push stdin line for one branch.
pub fn stdin_line(branch: &str, pin: PushPin) -> String {
    let remote = pin.remote.unwrap_or(Oid::ZERO_SHA1);
    format!(
        "refs/heads/{branch} {} refs/heads/{branch} {remote}\n",
        pin.head
    )
}

/// Last `OUTPUT_TAIL_BYTES` of everything read, plus whether anything was cut.
struct Tail {
    buf: Vec<u8>,
    truncated: bool,
}

impl Tail {
    fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
        if self.buf.len() > 2 * OUTPUT_TAIL_BYTES {
            let cut = self.buf.len() - OUTPUT_TAIL_BYTES;
            self.buf.drain(..cut);
            self.truncated = true;
        }
    }

    fn render(mut self) -> String {
        if self.buf.len() > OUTPUT_TAIL_BYTES {
            let cut = self.buf.len() - OUTPUT_TAIL_BYTES;
            self.buf.drain(..cut);
            self.truncated = true;
        }
        let text = String::from_utf8_lossy(&self.buf).into_owned();
        if self.truncated {
            format!("[output truncated to the last {OUTPUT_TAIL_BYTES} bytes]\n{text}")
        } else {
            text
        }
    }
}

/// The result of a finished hook run.
#[derive(Debug)]
pub struct HookOutput {
    pub output: String,
}

fn kill_group(pgid: u32) {
    let Ok(pgid) = i32::try_from(pgid) else {
        return;
    };
    // ESRCH: every member already exited.
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(pgid),
        nix::sys::signal::Signal::SIGKILL,
    );
}

fn hook_command(program: &Path, hook: Option<&Path>, repos_dir: Option<&Path>) -> Command {
    let mut cmd = crate::sandbox::tool_command(program);
    cmd.env_clear().envs(crate::agent_env::agent_base_env(
        crate::agent_env::configured_passthrough(),
    ));
    cmd.envs(crate::agent_env::mise_trust(repos_dir));
    // A repository hook runs the project's checks (`pnpm test`, `cargo
    // test`); they and everything they start get the workload tier.
    crate::priority::Tier::Workload.apply_std(&mut cmd);
    if let Some(hook) = hook {
        cmd.arg(hook);
    }
    cmd
}

/// Run the hook in `worktree` and wait at most `timeout`. `Ok` carries the
/// output of a hook that exited 0; every other outcome is an error carrying
/// the reason and the output tail.
pub fn run(
    check: &HookCheck,
    worktree: &Path,
    url: &str,
    branch: &str,
    timeout: Duration,
    repos_dir: Option<&Path>,
) -> Result<HookOutput, WorktreeCliError> {
    let (reader, writer) =
        std::io::pipe().map_err(|error| fail(format!("pre-push hook: pipe: {error}")))?;
    let child = {
        let spawn = |program: &Path, hook: Option<&Path>| {
            let mut cmd = hook_command(program, hook, repos_dir);
            cmd.args(["origin", url])
                .current_dir(worktree)
                .process_group(0)
                .stdin(Stdio::piped());
            for key in git_env_vars() {
                cmd.env_remove(key);
            }
            let out = writer.try_clone()?;
            let err = writer.try_clone()?;
            cmd.stdout(Stdio::from(out)).stderr(Stdio::from(err));
            // An executable relative to a pinned worktree may need this
            // descriptor after the hook interpreter or sandbox helper execs.
            cmd.pass_pinned_roots();
            cmd.spawn()
        };
        // git falls back to `sh <hook>` for a hook without a `#!` line.
        match spawn(&check.hook, None) {
            Err(error) if error.raw_os_error() == Some(libc::ENOEXEC) => {
                spawn(Path::new("/bin/sh"), Some(&check.hook))
            }
            other => other,
        }
    };
    let mut child = child.map_err(|error| {
        fail(format!(
            "pre-push hook {} could not start: {error}",
            check.hook.display()
        ))
    })?;
    // Only the children hold write ends now; EOF comes when they all exit.
    drop(writer);
    let pgid = child.id();

    let (done_tx, done_rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("pre-push-output".into())
        .spawn(move || {
            let mut reader = reader;
            let mut tail = Tail {
                buf: Vec::new(),
                truncated: false,
            };
            let mut redactor = crate::redaction::StreamRedactor::new();
            let key = crate::redaction::StreamKey::new("pre-push", "hook", "output");
            let mut chunk = [0u8; 8192];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => tail.push(&redactor.push(&key, &chunk[..n], Instant::now())),
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            tail.push(&redactor.finish(&key));
            let _ = done_tx.send(tail.render());
        })
        .map_err(|error| fail(format!("pre-push hook: output thread: {error}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        // A hook that ignores stdin closes it early; that is not a failure.
        let _ = stdin.write_all(stdin_line(branch, check.pin).as_bytes());
    }

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() >= deadline => break None,
            Ok(None) => std::thread::sleep(EXIT_POLL),
            Err(error) => {
                kill_group(pgid);
                let _ = child.wait();
                return Err(fail(format!("pre-push hook: wait: {error}")));
            }
        }
    };
    // Whatever the hook left behind in its group goes with it.
    kill_group(pgid);
    if status.is_none() {
        let _ = child.wait();
    }
    let output = done_rx
        .recv_timeout(OUTPUT_DRAIN_GRACE)
        .unwrap_or_else(|_| "[output unavailable: a hook descendant kept it open]".into());

    match status {
        None => Err(fail(format!(
            "pre-push hook timed out after {}s:\n{output}",
            timeout.as_secs()
        ))),
        Some(status) if status.success() => Ok(HookOutput { output }),
        Some(status) => {
            let code = status.code().map_or_else(
                || {
                    use std::os::unix::process::ExitStatusExt;
                    format!("signal {}", status.signal().unwrap_or_default())
                },
                |code| format!("exit {code}"),
            );
            Err(fail(format!(
                "pre-push hook rejected the push ({code}):\n{output}"
            )))
        }
    }
}

#[cfg(test)]
mod tests;
