pub mod monitor;

use crate::repo::BranchUse;
use crate::safe_remove::PassPinnedRoots;
use crate::timing::{
    DeadlineCommand, LOCAL_GIT_TIMEOUT, REVIEW_CHECKOUT_TIMEOUT, WORKTREE_MUTATION_TIMEOUT,
};
use std::path::{Path, PathBuf};

use crate::types::WorktreeCliError;

trait RedactedStatus {
    fn redacted_status(&mut self) -> std::io::Result<std::process::ExitStatus>;
}

impl RedactedStatus for std::process::Command {
    fn redacted_status(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let output = crate::timing::run_with_deadline(
            self.stdin(std::process::Stdio::inherit())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped()),
            WORKTREE_MUTATION_TIMEOUT,
        )?;
        crate::telemetry::stdout(format_args!("{}", String::from_utf8_lossy(&output.stdout)));
        crate::telemetry::stderr(format_args!("{}", String::from_utf8_lossy(&output.stderr)));
        Ok(output.status)
    }
}

/// Paths that are always filtered — adapter config, CLI internals, git metadata.
const IGNORED_NAMES: &[&str] = &[".mcp.json", ".git", ".tldr", ".tldrignore", ".claude"];

/// Returns true if `path` (or any component) matches a well-known ignored name.
pub fn is_internal_path(path: &Path) -> bool {
    for component in path.components() {
        if let std::path::Component::Normal(name) = component {
            if let Some(s) = name.to_str() {
                if IGNORED_NAMES.contains(&s) {
                    return true;
                }
            }
        }
    }
    false
}

/// Create a git worktree. Creates the branch if it doesn't exist.
/// Removes a stale worktree at the same path if one is left over.
pub fn worktree_add(
    repo_root: &Path,
    worktree_path: &Path,
    branch: &str,
) -> Result<(), WorktreeCliError> {
    // Clean up stale worktree at this path if it exists.
    if worktree_path.exists() {
        reclaim_worktree(repo_root, worktree_path)?;
    }

    // Check if branch exists.
    let branch_exists = crate::sandbox::git_worktree_command(repo_root)
        .arg("-C")
        .arg(repo_root)
        .args(["rev-parse", "--verify", &format!("refs/heads/{branch}")])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .pass_pinned_roots()
        .deadline_status(LOCAL_GIT_TIMEOUT)
        .map(|s| s.success())
        .unwrap_or(false);

    let status = if branch_exists {
        crate::sandbox::git_worktree_command(worktree_path)
            .arg("-C")
            .arg(repo_root)
            .args(["worktree", "add"])
            .arg(worktree_path)
            .arg(branch)
            .pass_pinned_roots()
            .redacted_status()?
    } else {
        // Create branch from HEAD.
        crate::sandbox::git_worktree_command(worktree_path)
            .arg("-C")
            .arg(repo_root)
            .args(["worktree", "add", "-b", branch])
            .arg(worktree_path)
            .pass_pinned_roots()
            .redacted_status()?
    };

    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "git worktree add failed: {status}"
        )));
    }
    Ok(())
}

/// Create a detached-HEAD worktree at `remote_ref` (e.g. `origin/main`).
pub fn worktree_add_detached(
    bare_repo: &Path,
    worktree_path: &Path,
    remote_ref: &str,
) -> Result<(), WorktreeCliError> {
    // Clean up stale worktree at this path if it exists.
    if worktree_path.exists() {
        reclaim_worktree(bare_repo, worktree_path)?;
    }

    add_detached_to_absent_path(bare_repo, worktree_path, remote_ref)
}

/// Unlike replacement helpers, this path never unlinks an occupied destination.
pub(crate) fn add_detached_to_absent_path(
    bare_repo: &Path,
    worktree_path: &Path,
    remote_ref: &str,
) -> Result<(), WorktreeCliError> {
    match worktree_path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
        Ok(_) => {
            return Err(WorktreeCliError::CommandFailed(
                "detached checkout destination is occupied".into(),
            ))
        }
    }
    add_detached_in_empty_dir(bare_repo, worktree_path, remote_ref)
}

/// The caller owns an empty destination. Never reclaim it by name.
pub(crate) fn add_detached_in_empty_dir(
    bare_repo: &Path,
    worktree_path: &Path,
    remote_ref: &str,
) -> Result<(), WorktreeCliError> {
    add_detached(bare_repo, worktree_path, remote_ref, "--checkout")
}

fn add_detached(
    bare_repo: &Path,
    worktree_path: &Path,
    remote_ref: &str,
    files: &str,
) -> Result<(), WorktreeCliError> {
    let status = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(bare_repo)
        .args(["worktree", "add", "--detach", files])
        .arg(worktree_path)
        .arg(remote_ref)
        .pass_pinned_roots()
        .redacted_status()?;

    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "git worktree add --detach failed: {status}"
        )));
    }
    Ok(())
}

/// Reset a detached-HEAD worktree to the latest `remote_ref`.
///
/// Assumes `git fetch` was already run on the bare repo.
pub fn worktree_reset_detached(
    worktree_path: &Path,
    remote_ref: &str,
) -> Result<(), WorktreeCliError> {
    let status = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(worktree_path)
        .args(["reset", "--hard", remote_ref])
        .pass_pinned_roots()
        .redacted_status()?;

    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "git reset --hard {remote_ref} failed: {status}"
        )));
    }
    Ok(())
}

/// Returns true if `branch` exists as a local ref (`refs/heads/<branch>`) in
/// `bare_repo`.
pub fn branch_ref_exists(bare_repo: &Path, branch: &str) -> bool {
    crate::sandbox::git_command()
        .arg("-C")
        .arg(bare_repo)
        .args(["rev-parse", "--verify", &format!("refs/heads/{branch}")])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .pass_pinned_roots()
        .deadline_status(LOCAL_GIT_TIMEOUT)
        .map(|s| s.success())
        .unwrap_or(false)
}

/// True when `full_ref` (e.g. `refs/remotes/origin/main`) names a commit in `bare_repo`.
fn commit_ref_exists(bare_repo: &Path, full_ref: &str) -> bool {
    crate::sandbox::git_command()
        .arg("-C")
        .arg(bare_repo)
        .args([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{full_ref}^{{commit}}"),
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .pass_pinned_roots()
        .deadline_status(LOCAL_GIT_TIMEOUT)
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Record `parent_branch` as the upstream of `branch`, so `@{upstream}` in the
/// agent's worktree names the branch it was cut from (`pnpm test:affected`
/// measures the whole branch from it).
///
/// The parent is local (`branch.<b>.remote = .`) for a local start point.
/// Otherwise it is `origin/<parent>` when that tracking ref exists, else the
/// local `refs/heads/<parent>`: fork payloads carry no local-start flag, and a
/// goal child's parent can be a goalie branch that only exists locally. A branch
/// that is its own parent tracks `origin/<branch>`, never itself. When there is
/// no ref to track, nothing is written.
///
/// The keys live in the bare clone's shared `config`, which every linked
/// worktree reads; writes happen only when a value differs. Returns the
/// upstream ref recorded.
pub fn set_branch_upstream(
    bare_repo: &Path,
    branch: &str,
    parent_branch: &str,
    local_start_point: bool,
) -> Result<Option<String>, WorktreeCliError> {
    let own_parent = parent_branch == branch;
    if own_parent && local_start_point {
        return Ok(None);
    }
    let local_ref = format!("refs/heads/{parent_branch}");
    let tracking_ref = format!("refs/remotes/origin/{parent_branch}");
    let (remote, upstream) = if local_start_point {
        (".", local_ref.clone())
    } else if commit_ref_exists(bare_repo, &tracking_ref) {
        ("origin", tracking_ref)
    } else if !own_parent && commit_ref_exists(bare_repo, &local_ref) {
        (".", local_ref.clone())
    } else {
        return Ok(None);
    };
    crate::repo::set_git_config_if_changed(
        "git config branch.<branch>.remote",
        bare_repo,
        &format!("branch.{branch}.remote"),
        remote,
    )?;
    crate::repo::set_git_config_if_changed(
        "git config branch.<branch>.merge",
        bare_repo,
        &format!("branch.{branch}.merge"),
        &local_ref,
    )?;
    Ok(Some(upstream))
}

/// Resolve a local branch to the commit it names. A missing ref is distinct
/// from a git invocation or repository failure.
pub fn resolve_local_branch_commit(
    bare_repo: &Path,
    branch: &str,
) -> Result<Option<String>, WorktreeCliError> {
    let reference = format!("refs/heads/{branch}^{{commit}}");
    let output = crate::sandbox::git_command()
        .arg("-C")
        .arg(bare_repo)
        .args(["rev-parse", "--verify", "--quiet", &reference])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)?;

    if output.status.success() {
        let sha = String::from_utf8(output.stdout).map_err(|error| {
            WorktreeCliError::CommandFailed(format!(
                "git rev-parse {reference} returned non-UTF-8 output: {error}"
            ))
        })?;
        return Ok(Some(sha.trim().to_string()));
    }
    if output.status.code() == Some(1) {
        return Ok(None);
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(WorktreeCliError::CommandFailed(format!(
        "git rev-parse {reference} failed with {}: {}",
        output.status,
        stderr.trim()
    )))
}

/// Refuse a branch that another agent's workdir holds against `usage`, or may
/// hold because its registration is unreadable. No other worktree counts.
/// The caller holds the repository lock through checkout creation.
fn require_branch_available(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    usage: BranchUse,
) -> Result<(), WorktreeCliError> {
    let fail = WorktreeCliError::RemoteBranchInUse;
    if worktree_path
        .symlink_metadata()
        .is_ok_and(|metadata| metadata.file_type().is_symlink())
    {
        return Err(fail("target worktree path is a symlink".into()));
    }
    match crate::repo::branch_holder(bare_repo, Some(worktree_path), branch, usage).map_err(fail)? {
        Some(holder) => Err(fail(format!(
            "branch '{branch}' is checked out at {}",
            holder.display()
        ))),
        None => Ok(()),
    }
}

/// Check that a checkout of `branch` can start at `worktree_path`, before
/// anything is deleted or changed for it. Returns whether the start attaches the
/// existing branch, as `preserve` asks, or creates or resets it.
pub(crate) fn require_branch_start(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    preserve: bool,
) -> Result<BranchUse, WorktreeCliError> {
    let failed = |error: git2::Error| WorktreeCliError::CommandFailed(error.to_string());
    let repo = git2::Repository::open_bare(bare_repo).map_err(failed)?;
    let exists = |name: &str| match repo.find_reference(&format!("refs/heads/{name}")).map(drop) {
        Ok(()) => Ok(true),
        Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(false),
        Err(error) => Err(failed(error)),
    };
    let usage = if preserve && exists(branch)? {
        BranchUse::Attach
    } else {
        // Git takes the last two as existing branches, but never creates them.
        if !crate::wire::valid_branch_name(branch) || branch.starts_with('-') || branch == "HEAD" {
            return Err(WorktreeCliError::CommandFailed(format!(
                "invalid name for a new branch: {branch}"
            )));
        }
        // A branch cannot also be the folder of another, loose or packed.
        let mut conflict = repo
            .references_glob(&format!("refs/heads/{branch}/*"))
            .map_err(failed)?
            .next()
            .is_some();
        for (end, _) in branch.match_indices('/') {
            conflict |= exists(&branch[..end])?;
        }
        if conflict {
            return Err(WorktreeCliError::CommandFailed(format!(
                "branch namespace conflict: {branch}"
            )));
        }
        BranchUse::Write
    };
    require_branch_available(bare_repo, worktree_path, branch, usage)?;
    Ok(usage)
}

/// Check out a fetched existing remote branch without evicting or discarding local work.
/// `local_before_fetch` is evidence captured before origin's default-ref maintenance.
pub fn checkout_remote_branch(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    expected: Option<&str>,
    adopt_local_expected: Option<&str>,
    local_before_fetch: Option<&str>,
) -> Result<String, WorktreeCliError> {
    let resolve_error =
        |e: git2::Error| WorktreeCliError::ExpectedRemoteRefResolveFailed(e.to_string());
    let local_error = |detail: String| WorktreeCliError::ExpectedRemoteLocalRefMoved {
        branch: branch.into(),
        detail,
    };
    let adopt_error = |detail: String| WorktreeCliError::RemoteAdoptLocalUnpushed(detail);
    let repo = git2::Repository::open_bare(bare_repo).map_err(resolve_error)?;
    let remote_ref = format!("refs/remotes/origin/{branch}");
    let remote = match repo.find_reference(&remote_ref) {
        Ok(reference) => reference.peel_to_commit().map_err(resolve_error)?.id(),
        Err(e) if e.code() == git2::ErrorCode::NotFound => {
            return Err(WorktreeCliError::ExpectedRemoteRefAbsent(branch.into()))
        }
        Err(e) => return Err(resolve_error(e)),
    };
    let remote_sha = remote.to_string();
    if let Some(expected) = expected {
        if !remote_sha.eq_ignore_ascii_case(expected) {
            return Err(WorktreeCliError::ExpectedRemoteHeadMoved {
                branch: branch.into(),
                expected: expected.into(),
                actual: Some(remote_sha),
            });
        }
        if local_before_fetch.is_some_and(|local| !local.eq_ignore_ascii_case(expected)) {
            return Err(local_error(format!(
                "is at {local_before_fetch:?}, expected {expected}"
            )));
        }
    }
    if let Some(confirmed) = adopt_local_expected {
        if let Some(local) = local_before_fetch {
            let local_oid = git2::Oid::from_str(local).map_err(|e| adopt_error(e.to_string()))?;
            let allowed = local.eq_ignore_ascii_case(confirmed)
                || local_oid == remote
                || repo
                    .graph_descendant_of(remote, local_oid)
                    .map_err(|e| adopt_error(e.to_string()))?;
            if !allowed {
                return Err(adopt_error(format!("branch '{branch}' at {local} has unconfirmed commits (confirmed {confirmed}, remote {remote})")));
            }
        }
    }
    let branch_ref = format!("refs/heads/{branch}");
    let current_local = match repo.refname_to_id(&branch_ref) {
        Ok(local) => Some(local),
        Err(e) if e.code() == git2::ErrorCode::NotFound => None,
        Err(e) => return Err(resolve_error(e)),
    };
    let usage = if current_local == Some(remote) {
        BranchUse::Attach
    } else {
        BranchUse::Write
    };
    require_branch_available(bare_repo, worktree_path, branch, usage)?;
    let healthy = worktree_is_healthy_on_branch(worktree_path, branch);
    if worktree_path.symlink_metadata().is_ok() && !healthy {
        return Err(if expected.is_some() {
            local_error("target worktree is unhealthy or on another branch".into())
        } else {
            adopt_error("target worktree is unhealthy or on another branch".into())
        });
    }
    if current_local.is_some_and(|current| {
        current != remote
            && !local_before_fetch
                .is_some_and(|local| local.eq_ignore_ascii_case(&current.to_string()))
    }) {
        return Err(if expected.is_some() {
            local_error("moved during checkout".into())
        } else {
            adopt_error("local branch moved during checkout".into())
        });
    }
    if healthy {
        let checkout =
            git2::Repository::open(worktree_path).map_err(|e| adopt_error(e.to_string()))?;
        let wrong_repo = checkout
            .commondir()
            .canonicalize()
            .and_then(|common| repo.path().canonicalize().map(|bare| common != bare))
            .map_err(|error| {
                if expected.is_some() {
                    local_error(error.to_string())
                } else {
                    adopt_error(error.to_string())
                }
            })?;
        if wrong_repo {
            return Err(if expected.is_some() {
                local_error("target worktree belongs to another repository".into())
            } else {
                adopt_error("target worktree belongs to another repository".into())
            });
        }
        if expected.is_some() {
            let head = checkout
                .head()
                .and_then(|head| head.peel_to_commit())
                .map_err(|e| local_error(e.to_string()))?
                .id();
            if head != remote {
                return Err(local_error(format!(
                    "worktree HEAD is at {head}, expected {remote}"
                )));
            }
            return Ok(remote_sha);
        }
        let mut options = git2::StatusOptions::new();
        options.include_untracked(true).recurse_untracked_dirs(true);
        let statuses = checkout
            .statuses(Some(&mut options))
            .map_err(|e| adopt_error(e.to_string()))?;
        if !statuses.is_empty() {
            return Err(adopt_error(
                "target worktree has staged, tracked or untracked changes".into(),
            ));
        }
        drop(statuses);
        let write = match current_local {
            Some(local) if local == remote => RefWrite::Keep,
            Some(local) => RefWrite::Reset(local),
            None => RefWrite::Create,
        };
        // The branch moves last, so a checkout that cannot be written still
        // names the commit its files are from.
        let adopted = checkout_files(worktree_path, &remote_sha).and_then(|()| {
            write_branch(worktree_path, &branch_ref, &remote_sha, &write)
                .map_err(|e| adopt_error(e.to_string()))
        });
        if adopted.is_err() {
            // It was clean, and must be again for the next try to accept it.
            let before = match resolve_local_branch_commit(bare_repo, branch) {
                Ok(None) => monitor::EMPTY_TREE_OID,
                _ => "HEAD",
            };
            if let Err(error) = checkout_files(worktree_path, before) {
                tracing::warn!(%error, "refused adoption left its files behind");
            }
        }
        adopted?;
        checkout
            .cleanup_state()
            .map_err(|e| adopt_error(e.to_string()))?;
    } else {
        let write = match repo.find_reference(&branch_ref) {
            Ok(current) => {
                let current = current
                    .target()
                    .ok_or_else(|| local_error("is symbolic".into()))?;
                let prefetch_matches = local_before_fetch
                    .is_some_and(|local| local.eq_ignore_ascii_case(&current.to_string()));
                if current != remote && (!prefetch_matches || expected.is_some()) {
                    return Err(local_error(format!("moved during checkout to {current}")));
                }
                if current == remote {
                    RefWrite::Keep
                } else {
                    RefWrite::Reset(current)
                }
            }
            Err(e) if e.code() == git2::ErrorCode::NotFound => RefWrite::Create,
            Err(e) => return Err(resolve_error(e)),
        };
        add_branch_checkout(bare_repo, worktree_path, None, branch, remote, write, None)?;
    }
    let checked = git2::Repository::open(worktree_path)
        .and_then(|checkout| {
            checkout
                .head()
                .and_then(|head| head.peel_to_commit())
                .map(|commit| commit.id())
        })
        .map_err(|error| {
            if expected.is_some() {
                local_error(error.to_string())
            } else {
                adopt_error(error.to_string())
            }
        })?;
    if checked != remote || !worktree_is_healthy_on_branch(worktree_path, branch) {
        return Err(if expected.is_some() {
            local_error(format!(
                "checkout moved while attaching, expected {remote}, found {checked}"
            ))
        } else {
            adopt_error(format!(
                "checkout moved while adopting, expected {remote}, found {checked}"
            ))
        });
    }
    Ok(checked.to_string())
}

/// What a start does to its branch before checking it out.
enum RefWrite {
    Keep,
    Create,
    /// Move it from this commit.
    Reset(git2::Oid),
}

/// Check `branch` out at `commit`, at `path` or in the held, empty `pinned`
/// directory that `path` names. `tracks` becomes the upstream of the branch, as
/// Git does for one that starts at a remote branch. After a failure it tries to
/// remove the checkout; a `pinned` directory itself stays.
///
/// `git worktree add <branch>` would apply short-name and DWIM rules (including
/// to a branch named HEAD) and refuse a branch that any worktree holds, not only
/// an agent's workdir. `--force` is no way around that: it also lets a new
/// checkout take over the registration of one that was moved away. So Git first
/// reserves the destination, detached and without files. It refuses one that is
/// occupied or registered to another checkout, before the branch changes. The
/// files come after `HEAD` names the branch, since filters, hooks and
/// `includeIf.onbranch` settings can depend on it.
fn add_branch_checkout(
    bare: &Path,
    path: &Path,
    pinned: Option<&Path>,
    branch: &str,
    commit: git2::Oid,
    write: RefWrite,
    tracks: Option<&str>,
) -> Result<(), WorktreeCliError> {
    let branch_ref = format!("refs/heads/{branch}");
    let sha = commit.to_string();
    let usage = match write {
        RefWrite::Keep => BranchUse::Attach,
        RefWrite::Create | RefWrite::Reset(_) => BranchUse::Write,
    };
    if pinned.is_none() && path.exists() {
        reclaim_worktree(bare, path)?;
    }
    // Only the held destination may receive the actual Git writes: Git records
    // its real path while accessing it through the pinned descriptor.
    let checkout = pinned.unwrap_or(path);
    add_detached(bare, checkout, &sha, "--no-checkout")?;
    let result = (|| {
        // Agents switch branches without the repository lock, so the holds can
        // have changed since the start was admitted. Checked at the published
        // name, not the descriptor link.
        require_branch_available(bare, path, branch, usage)?;
        write_branch(bare, &branch_ref, &sha, &write)?;
        if let Some(upstream) = tracks {
            // Only the hook needs it this early: the engine records the upstream
            // of every start and reports a failure.
            let args = ["branch", "-q", "--set-upstream-to", upstream, branch];
            if let Err(error) = run_git_in(bare, &args) {
                tracing::debug!(%error, "upstream not recorded before the checkout");
            }
        }
        run_git_in(checkout, &["symbolic-ref", "HEAD", &branch_ref])?;
        checkout_files(checkout, &sha)?;
        // Whoever moved the branch since keeps their commits.
        if resolve_local_branch_commit(bare, branch)?.as_ref() != Some(&sha) {
            return Err(WorktreeCliError::CommandFailed(format!(
                "branch {branch} changed during checkout"
            )));
        }
        run_post_checkout_hook(bare, checkout, &sha)
    })();
    if result.is_err() {
        let undone = match pinned {
            Some(held) => clear_held_dir(held)
                .map_err(WorktreeCliError::from)
                .and_then(|()| try_prune_worktrees(bare)),
            None => reclaim_worktree(bare, path),
        };
        if let Err(error) = undone {
            tracing::warn!(%error, "failed start left its checkout behind");
        }
    }
    result
}

/// Create or move a branch, only if nobody else wrote it since. Git does it, not
/// libgit2, so that a `reference-transaction` hook can refuse it.
fn write_branch(
    repo: &Path,
    branch_ref: &str,
    commit: &str,
    write: &RefWrite,
) -> Result<(), WorktreeCliError> {
    let (from, message) = match write {
        RefWrite::Keep => return Ok(()),
        RefWrite::Create => (git2::Oid::ZERO_SHA1, "unc: create branch"),
        RefWrite::Reset(from) => (*from, "unc: reset branch"),
    };
    let from = from.to_string();
    run_git_in(
        repo,
        &["update-ref", "-m", message, branch_ref, commit, &from],
    )
}

fn run_git_in(dir: &Path, args: &[&str]) -> Result<(), WorktreeCliError> {
    let status = crate::sandbox::git_worktree_command(dir)
        .arg("-C")
        .arg(dir)
        .args(args)
        .pass_pinned_roots()
        .redacted_status()?;
    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "git {} failed: {status}",
            args.join(" ")
        )));
    }
    Ok(())
}

/// Fill a checkout with the files of `commit`. `git reset --hard` would also
/// write the branch, over any commit made on it while the files are written.
fn checkout_files(checkout: &Path, commit: &str) -> Result<(), WorktreeCliError> {
    run_git_in(
        checkout,
        &[
            "read-tree",
            "--reset",
            "-u",
            "--no-recurse-submodules",
            commit,
        ],
    )
}

/// Run the store's `post-checkout` hook the way `git worktree add` does: found
/// from the store, so a relative `core.hooksPath` never selects a file of the
/// checkout, and started in the checkout without `GIT_DIR`. `git hook run`
/// differs in both.
fn run_post_checkout_hook(
    bare: &Path,
    checkout: &Path,
    commit: &str,
) -> Result<(), WorktreeCliError> {
    let Some(hook) = crate::pre_push_hook::resolve_hook(bare, "post-checkout")? else {
        return Ok(());
    };
    // An alias gives the hook the `PATH` that Git gives its hooks.
    const ALIAS: &str = "alias.run-hook=!f() { \
        unset GIT_DIR GIT_WORK_TREE GIT_CONFIG_PARAMETERS; exec \"$@\"; }; f";
    let status = crate::sandbox::git_worktree_command(checkout)
        .arg("-C")
        .arg(checkout)
        .args(["-c", ALIAS, "run-hook"])
        .arg(hook)
        .args([&git2::Oid::ZERO_SHA1.to_string(), commit, "1"])
        .pass_pinned_roots()
        .redacted_status()?;
    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "post-checkout hook failed: {status}"
        )));
    }
    Ok(())
}

/// Empty a directory that the caller holds, through its descriptor path.
fn clear_held_dir(dir: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            std::fs::remove_dir_all(entry.path())?;
        } else {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// Create a named-branch worktree starting from `start_point` (e.g. `origin/main`).
///
/// When `resume` is true the existing branch is preserved (session resume after
/// stop). When false the branch is reset to `start_point` (fresh task or
/// duplication).
///
/// When `local_start_point` is true, an existing branch is also preserved
/// (checked out in place) rather than `-B`-reset, even when `resume` is
/// false — used for a fresh spawn onto a branch that already carries commits
/// from elsewhere (e.g. a goal branch), where resetting would discard them.
///
/// Handles restarts: if the branch is already checked out in a different
/// worktree (stale from a previous agent), that worktree is force-removed
/// first.
pub fn worktree_add_branch(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    start_point: &str,
    resume: bool,
    local_start_point: bool,
) -> Result<(), WorktreeCliError> {
    worktree_add_branch_with_eviction_policy(
        bare_repo,
        worktree_path,
        branch,
        start_point,
        resume,
        local_start_point,
        false,
    )
}

/// Create a new branch at a remote-verified commit without resetting or evicting
/// any existing branch. A session resume preserves the destination branch as-is.
pub fn worktree_add_exact_start_branch(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    sha: &str,
    resume: bool,
) -> Result<(), WorktreeCliError> {
    let mismatch = || {
        WorktreeCliError::StartPointShaMismatch(format!(
            "branch '{branch}' cannot start at requested commit {sha}"
        ))
    };
    let repo = git2::Repository::open(bare_repo).map_err(|_| mismatch())?;
    let oid = git2::Oid::from_str(sha).map_err(|_| mismatch())?;
    let commit = repo.find_commit(oid).map_err(|_| mismatch())?;
    let exists = require_branch_start(bare_repo, worktree_path, branch, true)? == BranchUse::Attach;
    if exists != resume {
        return Err(mismatch());
    }
    let (expected, write) = if resume {
        if worktree_is_healthy_on_branch(worktree_path, branch) {
            return Ok(());
        }
        let tip = repo
            .find_reference(&format!("refs/heads/{branch}"))
            .and_then(|reference| reference.peel_to_commit())
            .map_err(|_| mismatch())?;
        (tip.id(), RefWrite::Keep)
    } else {
        // A first start never replaces what is there.
        if worktree_path.exists() {
            return Err(mismatch());
        }
        (commit.id(), RefWrite::Create)
    };
    add_branch_checkout(
        bare_repo,
        worktree_path,
        None,
        branch,
        expected,
        write,
        None,
    )?;
    let checkout = git2::Repository::open(worktree_path).map_err(|_| mismatch())?;
    let head = checkout
        .head()
        .and_then(|head| head.peel_to_commit())
        .map_err(|_| mismatch())?;
    if head.id() != expected {
        return Err(mismatch());
    }
    Ok(())
}

/// Create a worktree, optionally refusing to displace an existing branch checkout.
pub fn worktree_add_branch_with_eviction_policy(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    start_point: &str,
    resume: bool,
    local_start_point: bool,
    refuse_eviction: bool,
) -> Result<(), WorktreeCliError> {
    let preserve = resume || local_start_point;
    // Clean up stale worktree at the target path.
    if worktree_path.exists() {
        // A refused start must leave it in place.
        if refuse_eviction {
            require_branch_start(bare_repo, worktree_path, branch, preserve)?;
        }
        reclaim_worktree(bare_repo, worktree_path)?;
    }

    // If the branch is checked out in another worktree (from a previous
    // agent run), find and remove that worktree so we can reuse the branch.
    if !refuse_eviction {
        evict_branch_worktree(bare_repo, branch)?;
    }

    add_branch_at_destination(
        bare_repo,
        worktree_path,
        branch,
        start_point,
        preserve,
        None,
    )
}

/// The commit a checkout starts from. `failed` converts every other Git error.
fn start_commit<'repo, E: From<WorktreeCliError>>(
    repo: &'repo git2::Repository,
    start: &str,
    failed: impl Fn(git2::Error) -> E,
) -> Result<git2::Commit<'repo>, E> {
    match start.strip_prefix("origin/") {
        // Never let DWIM fall back to a tag or local branch after a remote rename.
        Some(parent) => match repo.find_reference(&format!("refs/remotes/origin/{parent}")) {
            Err(error) if error.code() == git2::ErrorCode::NotFound => {
                return Err(WorktreeCliError::BaseBranchMissing(parent.into()).into())
            }
            reference => reference.and_then(|reference| reference.peel_to_commit()),
        },
        None => repo
            .revparse_single(start)
            .and_then(|object| object.peel_to_commit()),
    }
    .map_err(failed)
}

pub(crate) struct CrossMountStart {
    pub commit: String,
    /// What the start does with its branch; `None` for a detached one.
    usage: Option<BranchUse>,
}

/// A separate-mount checkout cannot safely roll back its public directory.
/// Check deterministic Git refusals before acquisition, without creating refs.
#[cfg(target_os = "linux")]
pub(crate) fn preflight_cross_mount(
    bare: &Path,
    path: &Path,
    start: &str,
    branch: Option<(&str, bool)>,
) -> crate::types::Result<CrossMountStart> {
    use crate::types::RuntimeError;
    let usage = branch
        .map(|(branch, preserve)| require_branch_start(bare, path, branch, preserve))
        .transpose()?;
    if crate::repo::is_registered_workdir(bare, path).map_err(RuntimeError::Worktree)? {
        return Err(RuntimeError::Worktree(
            "checkout path is already registered".into(),
        ));
    }
    let repo = git2::Repository::open_bare(bare)?;
    let commit = match (branch, usage) {
        (Some((branch, _)), Some(BranchUse::Attach)) => repo
            .find_reference(&format!("refs/heads/{branch}"))?
            .peel_to_commit()?,
        _ => start_commit(&repo, start, RuntimeError::from)?,
    };
    commit.tree()?;
    Ok(CrossMountStart {
        commit: commit.id().to_string(),
        usage,
    })
}

/// Add without reclaiming a pinned destination or evicting any sibling.
pub(crate) fn add_branch_at_destination(
    bare_repo: &Path,
    worktree_path: &Path,
    branch: &str,
    start_point: &str,
    preserve: bool,
    pinned: Option<(&Path, Option<CrossMountStart>)>,
) -> Result<(), WorktreeCliError> {
    let (pinned_destination, selected) = match pinned {
        Some((path, start)) => (Some(path), start),
        None => (None, None),
    };
    let failed = |error: git2::Error| WorktreeCliError::CommandFailed(error.to_string());
    let changed =
        || WorktreeCliError::CommandFailed(format!("branch {branch} changed during checkout"));
    let usage = require_branch_start(bare_repo, worktree_path, branch, preserve)?;
    if selected.as_ref().is_some_and(|s| s.usage != Some(usage)) {
        return Err(changed());
    }

    let repo = git2::Repository::open_bare(bare_repo).map_err(failed)?;
    let branch_ref = format!("refs/heads/{branch}");
    let existing = match repo.find_reference(&branch_ref) {
        Ok(reference) => Some(reference),
        Err(error) if error.code() == git2::ErrorCode::NotFound => None,
        Err(error) => return Err(failed(error)),
    };
    let commit = match (usage, &existing) {
        (BranchUse::Attach, Some(reference)) => reference.peel_to_commit().map_err(failed)?,
        (BranchUse::Attach, None) => return Err(changed()),
        (BranchUse::Write, _) => {
            let start = selected.as_ref().map_or(start_point, |s| &s.commit);
            start_commit(&repo, start, failed)?
        }
    }
    .id();
    if selected.is_some_and(|s| s.commit != commit.to_string()) {
        return Err(changed());
    }
    let write = match &existing {
        _ if usage == BranchUse::Attach => RefWrite::Keep,
        // Never reset a preserved branch that appeared after the check.
        Some(_) if preserve => return Err(changed()),
        Some(reference) => RefWrite::Reset(reference.target().ok_or_else(|| {
            WorktreeCliError::CommandFailed(format!("branch {branch} is symbolic"))
        })?),
        None => RefWrite::Create,
    };
    let tracks = match write {
        RefWrite::Keep => None,
        _ => start_point
            .strip_prefix("origin/")
            .map(|parent| format!("refs/remotes/origin/{parent}")),
    };
    add_branch_checkout(
        bare_repo,
        worktree_path,
        pinned_destination,
        branch,
        commit,
        write,
        tracks.as_deref(),
    )
}

/// Find and force-remove any worktree that has `branch` checked out.
/// Best-effort — errors are silently ignored.
fn evict_branch_worktree(repo_root: &Path, branch: &str) -> Result<(), WorktreeCliError> {
    // `git worktree list --porcelain` outputs blocks like:
    //   worktree /path/to/wt
    //   HEAD abc123
    //   branch refs/heads/some-branch
    //   <blank line>
    let output = crate::sandbox::git_worktree_command(repo_root)
        .arg("-C")
        .arg(repo_root)
        .args(["worktree", "list", "--porcelain"])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT);
    let output = match output {
        Ok(o) if o.status.success() => o,
        Ok(o) => {
            return Err(WorktreeCliError::CommandFailed(format!(
                "git worktree list failed while evicting {branch}: {}",
                o.status
            )))
        }
        Err(e) => return Err(e.into()),
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let needle = format!("branch refs/heads/{branch}");
    let mut current_path: Option<&str> = None;
    for line in text.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            current_path = Some(path);
        } else if line == needle {
            if let Some(wt_path) = current_path {
                let p = Path::new(wt_path);
                // Git's registry is discovery data only. Runtime ownership is
                // proved against the configured sibling worktrees root, then
                // deletion starts from a held descriptor for that root.
                let repos = repo_root.parent().ok_or_else(|| {
                    WorktreeCliError::CommandFailed(format!(
                        "bare repo {} has no repos root",
                        repo_root.display()
                    ))
                })?;
                let root = crate::safe_remove::PinnedRoot::admit(
                    &crate::repo::worktrees_root(repos),
                    false,
                )
                .map_err(|e| {
                    WorktreeCliError::CommandFailed(format!(
                        "cannot pin worktrees root while evicting {branch}: {e}"
                    ))
                })?;
                let canonical = p.canonicalize().map_err(|e| {
                    WorktreeCliError::CommandFailed(format!(
                        "refusing registered worktree {}: {e}",
                        p.display()
                    ))
                })?;
                let relative = canonical.strip_prefix(root.path()).map_err(|_| {
                    WorktreeCliError::CommandFailed(format!(
                        "refusing external registered worktree {} while evicting {branch}",
                        canonical.display()
                    ))
                })?;
                if relative.components().count() != 2 {
                    return Err(WorktreeCliError::CommandFailed(format!(
                        "refusing malformed registered worktree {}",
                        canonical.display()
                    )));
                }
                root.remove_dir_all(relative).map_err(|e| {
                    WorktreeCliError::CommandFailed(format!(
                        "failed to evict registered worktree {}: {e}",
                        canonical.display()
                    ))
                })?;
                prune_worktrees(repo_root);
            }
            return Ok(());
        } else if line.is_empty() {
            current_path = None;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
/// Report which exact managed workspace paths are absent.
pub(crate) fn check_missing_worktree_paths(
    root: &crate::safe_remove::PinnedRoot,
    paths: Vec<String>,
) -> Vec<String> {
    use std::path::Component;
    let mut missing = Vec::new();
    for path in paths {
        let Ok(relative) = Path::new(&path).strip_prefix(root.path()) else {
            continue;
        };
        let components: Vec<_> = relative.components().collect();
        let agent = match components.as_slice() {
            [Component::Normal(bucket), Component::Normal(_), Component::Normal(id)]
                if *bucket == "worktrees" =>
            {
                *id
            }
            [Component::Normal(bucket), Component::Normal(id), Component::Normal(leaf)]
                if *bucket == "agents" && *leaf == "scratch" =>
            {
                *id
            }
            _ => continue,
        };
        let Some(agent) = agent.to_str() else {
            continue;
        };
        if !agent
            .parse::<i64>()
            .is_ok_and(|id| id > 0 && id.to_string() == agent)
        {
            continue;
        }
        // Components normalize redundant separators and dots; require the
        // exact managed spelling rather than treating aliases as evidence.
        let normalized: PathBuf = components.into_iter().map(Component::as_os_str).collect();
        if root.path().join(&normalized).as_os_str() != Path::new(&path).as_os_str()
            || !matches!(root.is_directory(&normalized), Ok(false))
        {
            continue;
        }
        missing.push(path);
    }
    missing
}

#[cfg(test)]
pub fn unlink_worktree_dir(worktree_path: &Path) -> Result<(), WorktreeCliError> {
    match securely_unlink_worktree_dir(worktree_path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(WorktreeCliError::CommandFailed(format!(
            "failed to unlink worktree {}: {e}",
            worktree_path.display()
        ))),
    }
}

fn securely_unlink_worktree_dir(worktree_path: &Path) -> std::io::Result<()> {
    let bucket = worktree_path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "worktree has no bucket")
    })?;
    let root = bucket.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "worktree has no root")
    })?;
    let relative = worktree_path.strip_prefix(root).map_err(|_| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "worktree is outside root")
    })?;
    let root = crate::safe_remove::resolve_root(root)?;
    crate::safe_remove::remove_dir_all_beneath(&root, relative)
}

/// Best-effort force-clean during checkout. Return the failed substep so the
/// owning operation can report it separately from a later checkout failure.
pub fn force_clean_worktree(repo_root: &Path, worktree_path: &Path) -> Option<WorktreeCliError> {
    match reclaim_worktree_with_prune(repo_root, worktree_path) {
        Ok(prune_failure) => prune_failure,
        Err(remove_failure) => Some(remove_failure),
    }
}

/// Reclaim a worktree directory, freeing the disk it occupies.
///
/// Steps, in order:
/// 1. Descriptor-relative recursive removal — this handles registered and
///    orphaned worktrees without following a replaced ancestor or symlink.
/// 2. `git worktree prune`, so git forgets the now-deleted entry without ever
///    traversing the worktree pathname itself.
///
/// Returns `Err` only when the directory still exists afterwards — i.e. the
/// disk was genuinely *not* reclaimed. Failures of the individual git steps
/// are expected (orphans) and are not errors on their own.
pub fn reclaim_worktree(repo_root: &Path, worktree_path: &Path) -> Result<(), WorktreeCliError> {
    if let Some(error) = reclaim_worktree_with_prune(repo_root, worktree_path)? {
        tracing::warn!(%error, "worktree metadata prune failed after reclamation");
    }
    Ok(())
}

fn reclaim_worktree_with_prune(
    repo_root: &Path,
    worktree_path: &Path,
) -> Result<Option<WorktreeCliError>, WorktreeCliError> {
    // 1. Remove through held directory descriptors. `git worktree remove`
    // recursively deletes by pathname and would reopen the ancestor race this
    // routine exists to close. The final prune unregisters the now-missing
    // worktree just as the git removal command did.
    let mut rm_error: Option<std::io::Error> = None;
    if worktree_path.exists() {
        if let Err(e) = securely_unlink_worktree_dir(worktree_path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                rm_error = Some(e);
            }
        }
    }

    // 2. Prune so git forgets the now-deleted entry.
    let prune_failure = try_prune_worktrees(repo_root).err();

    // Only a directory that survived both steps is a real failure: the
    // caller asked for disk back and did not get it.
    if worktree_path.exists() {
        let detail = match rm_error {
            Some(e) => format!(": {e}"),
            None => String::new(),
        };
        return Err(WorktreeCliError::CommandFailed(format!(
            "failed to reclaim worktree {}{detail}",
            worktree_path.display()
        )));
    }
    Ok(prune_failure)
}

/// Reclaim a registered runtime-owned worktree through an admission-time root
/// descriptor. Git is used only to prune metadata after the unlink.
pub fn reclaim_worktree_beneath(
    repo_root: &Path,
    root: &crate::safe_remove::PinnedRoot,
    relative: &Path,
) -> Result<(), WorktreeCliError> {
    if let Some(error) = reclaim_worktree_beneath_with_prune(repo_root, root, relative)? {
        tracing::warn!(%error, "worktree metadata prune failed after reclamation");
    }
    Ok(())
}

pub(crate) fn reclaim_worktree_beneath_with_prune(
    repo_root: &Path,
    root: &crate::safe_remove::PinnedRoot,
    relative: &Path,
) -> Result<Option<WorktreeCliError>, WorktreeCliError> {
    match root.remove_dir_all(relative) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(WorktreeCliError::CommandFailed(format!(
                "failed to reclaim worktree {} beneath {}: {e}",
                relative.display(),
                root.path().display()
            )))
        }
    }
    Ok(try_prune_worktrees(repo_root).err())
}

/// Identity-fenced variant used by delayed execution cleanup. A worktree that
/// reused the same relative path is never removed by the old execution.
#[cfg(unix)]
pub fn reclaim_worktree_beneath_if_identity(
    repo_root: &Path,
    root: &crate::safe_remove::PinnedRoot,
    relative: &Path,
    device: u64,
    inode: u64,
) -> Result<(), WorktreeCliError> {
    match root.remove_dir_all_if_identity(relative, device, inode) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(WorktreeCliError::CommandFailed(format!(
                "failed to reclaim exact worktree {} beneath {}: {e}",
                relative.display(),
                root.path().display()
            )))
        }
    }
    prune_worktrees(repo_root);
    Ok(())
}

pub(crate) fn prune_worktrees(repo_root: &Path) {
    if let Err(error) = try_prune_worktrees(repo_root) {
        tracing::warn!(%error, "worktree metadata prune failed");
    }
}

fn try_prune_worktrees(repo_root: &Path) -> Result<(), WorktreeCliError> {
    let status = crate::sandbox::git_worktree_command(repo_root)
        .arg("-C")
        .arg(repo_root)
        .args(["worktree", "prune"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .pass_pinned_roots()
        .deadline_status(LOCAL_GIT_TIMEOUT)?;
    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "git worktree prune exited with {status}"
        )));
    }
    Ok(())
}

/// Returns true if `worktree_path` is a healthy git worktree currently
/// checked out on `branch`. Used to decide whether a resume respawn can
/// reuse the existing worktree in place without discarding local changes.
/// Returns false when any check fails.
pub fn worktree_is_healthy_on_branch(worktree_path: &Path, branch: &str) -> bool {
    if !worktree_path.exists() {
        return false;
    }

    let is_work_tree = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(worktree_path)
        .args(["rev-parse", "--is-inside-work-tree"])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT);
    let is_work_tree = match is_work_tree {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim() == "true",
        _ => false,
    };
    if !is_work_tree {
        return false;
    }

    let head = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(worktree_path)
        .args(["symbolic-ref", "--quiet", "HEAD"])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT);
    match head {
        Ok(o) if o.status.success() => {
            String::from_utf8_lossy(&o.stdout).trim() == format!("refs/heads/{branch}")
        }
        _ => false,
    }
}

/// A validator's Branch worktree is reusable when it is on its own branch or
/// detached at a reviewed commit.
pub fn worktree_is_healthy_for_review(worktree_path: &Path, branch: &str) -> bool {
    worktree_is_healthy_on_branch(worktree_path, branch)
        || (worktree_path.exists() && detached_head(worktree_path).is_some())
}

/// The commit a detached checkout points at; `None` when HEAD names a branch
/// or the path is not a work tree.
fn detached_head(worktree_path: &Path) -> Option<String> {
    let symbolic = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(worktree_path)
        .args(["symbolic-ref", "--quiet", "HEAD"])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .ok()?;
    // Exit 1 is the documented "HEAD is detached" answer; anything else is
    // either a branch or a failure.
    if symbolic.status.code() != Some(1) {
        return None;
    }
    let head = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(worktree_path)
        .args(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
        .pass_pinned_roots()
        .deadline_output(LOCAL_GIT_TIMEOUT)
        .ok()?;
    if !head.status.success() {
        return None;
    }
    Some(
        String::from_utf8_lossy(&head.stdout)
            .trim()
            .to_ascii_lowercase(),
    )
}

/// True when the worktree is detached exactly at `sha`.
pub fn review_head_matches(worktree_path: &Path, sha: &str) -> bool {
    detached_head(worktree_path).is_some_and(|head| head == sha.to_ascii_lowercase())
}

/// Detach a validator's worktree at the reviewed commit, discarding tracked
/// edits. The commit must already be in the shared bare clone; nothing is
/// fetched. Ignored files (installed dependencies, build output) survive.
pub fn checkout_review_commit(worktree_path: &Path, sha: &str) -> Result<(), WorktreeCliError> {
    checkout_review(worktree_path, sha, false)
}

pub(crate) fn resume_review(worktree_path: &Path, sha: &str) -> Result<(), WorktreeCliError> {
    checkout_review(worktree_path, sha, true)
}

fn checkout_review(worktree_path: &Path, sha: &str, retain: bool) -> Result<(), WorktreeCliError> {
    let fail = |detail: String| WorktreeCliError::ReviewCheckoutFailed(detail);
    let target = format!("{sha}^{{commit}}");
    let resolved = crate::sandbox::git_worktree_command(worktree_path)
        .arg("-C")
        .arg(worktree_path)
        .args(["rev-parse", "--verify", "--quiet", &target])
        .pass_pinned_roots()
        .deadline_output(REVIEW_CHECKOUT_TIMEOUT)
        .map_err(|error| fail(format!("cannot resolve {sha}: {error}")))?;
    if !resolved.status.success()
        || !String::from_utf8_lossy(&resolved.stdout)
            .trim()
            .eq_ignore_ascii_case(sha)
    {
        return Err(fail(format!(
            "commit {sha} is not present in the runtime bare clone"
        )));
    }
    let mut command = crate::sandbox::git_worktree_command(worktree_path);
    command.arg("-C").arg(worktree_path);
    if retain {
        let repo = git2::Repository::open(worktree_path).map_err(|e| fail(e.to_string()))?;
        if repo.state() != git2::RepositoryState::Clean
            || repo
                .path()
                .join("sequencer")
                .try_exists()
                .map_err(|e| fail(e.to_string()))?
        {
            return Err(fail("unfinished Git operation in retained review".into()));
        }
        command.args([
            "-c",
            "core.hooksPath=/dev/null",
            "checkout",
            "--quiet",
            "--no-overwrite-ignore",
            "--detach",
            sha,
        ]);
    } else {
        command.args(["checkout", "--quiet", "--force", "--detach", sha]);
    }
    let checkout = command
        .pass_pinned_roots()
        .deadline_output(REVIEW_CHECKOUT_TIMEOUT)
        .map_err(|error| fail(format!("git checkout {sha}: {error}")))?;
    if !checkout.status.success() {
        return Err(fail(format!(
            "git checkout {sha} failed with {}: {}",
            checkout.status,
            String::from_utf8_lossy(&checkout.stderr).trim()
        )));
    }
    if !review_head_matches(worktree_path, sha) {
        return Err(fail(format!(
            "HEAD is not detached at {sha} after checkout"
        )));
    }
    Ok(())
}

/// Remove a linked worktree (`git worktree remove`).
pub fn worktree_remove(repo_root: &Path, worktree_path: &Path) -> Result<(), WorktreeCliError> {
    let status = crate::sandbox::git_worktree_command(repo_root)
        .arg("-C")
        .arg(repo_root)
        .arg("worktree")
        .arg("remove")
        .arg("--force")
        .arg(worktree_path)
        .pass_pinned_roots()
        .redacted_status()?;

    if !status.success() {
        return Err(WorktreeCliError::CommandFailed(format!(
            "git worktree remove failed: {status}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_transport::test_forge::git as run;
    use std::fs;
    use std::process::Command;
    use tempfile::tempdir;

    fn init_repo() -> tempfile::TempDir {
        let dir = tempdir().unwrap();
        Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .arg("init")
            .status()
            .unwrap();
        Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["config", "user.email", "t@t.c"])
            .status()
            .unwrap();
        Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["config", "user.name", "t"])
            .status()
            .unwrap();
        // Override any global commit.gpgsign — parallel gpg signing fails under
        // load, and a fixture whose commit failed has no HEAD, so every later
        // `git worktree add <path> HEAD` in that test dies with exit 128.
        for key in ["commit.gpgsign", "tag.gpgsign"] {
            Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(["config", key, "false"])
                .status()
                .unwrap();
        }
        fs::write(dir.path().join("f.txt"), "a").unwrap();
        Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["add", "f.txt"])
            .status()
            .unwrap();
        Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["commit", "-m", "init"])
            .status()
            .unwrap();
        dir
    }

    /// A store holding `main`, `shared` and a second commit on `origin/next`,
    /// with the folder its agents' workdirs go in.
    fn init_store() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let bare = root.join("bucket.git");
        let main = init_repo();
        run(main.path(), &["branch", "-M", "main"]);
        run(
            main.path(),
            &["clone", "-q", "--bare", ".", bare.to_str().unwrap()],
        );
        run(&bare, &["config", "commit.gpgsign", "false"]);
        let tree = run(&bare, &["rev-parse", "main^{tree}"]);
        let next = run(&bare, &["commit-tree", &tree, "-p", "main", "-m", "next"]);
        for (name, commit) in [
            ("refs/heads/shared", "main"),
            ("refs/remotes/origin/shared", "main"),
            ("refs/remotes/origin/main", "main"),
            ("refs/remotes/origin/next", &next),
        ] {
            run(&bare, &["update-ref", name, commit]);
        }
        (dir, bare, root.join("worktrees/bucket"))
    }

    /// Start `branch` at `path` in each way a start creates, resets or keeps
    /// one, through the functions the engine calls.
    fn start(bare: &Path, path: &Path, branch: &str, kind: &str) -> Result<(), WorktreeCliError> {
        seed_branch(bare, branch, kind);
        start_seeded(bare, path, branch, kind)
    }

    fn seed_branch(bare: &Path, branch: &str, kind: &str) {
        let full = format!("refs/heads/{branch}");
        if ["new", "exact"].contains(&kind) {
            run(bare, &["update-ref", "-d", &full]);
        } else {
            run(bare, &["update-ref", &full, "main"]);
        }
    }

    fn start_seeded(
        bare: &Path,
        path: &Path,
        branch: &str,
        kind: &str,
    ) -> Result<(), WorktreeCliError> {
        let sha = run(bare, &["rev-parse", "main"]);
        let full = format!("refs/heads/{branch}");
        let policy = |start, preserve| {
            worktree_add_branch_with_eviction_policy(
                bare, path, branch, start, preserve, false, true,
            )
        };
        match kind {
            "new" | "reset" => policy("origin/next", false),
            "preserved" => policy(&sha, true),
            "exact" => worktree_add_exact_start_branch(bare, path, branch, &sha, false),
            "remote" => {
                checkout_remote_branch(bare, path, branch, None, None, Some(&sha)).map(drop)
            }
            _ => {
                let pin = crate::safe_remove::PinnedRoot::admit(path, true).unwrap();
                let pinned = pin.descriptor_path();
                let pinned = Some((pinned.as_path(), None));
                add_branch_at_destination(bare, path, branch, "origin/next", false, pinned)
            }
        }?;
        assert_eq!(run(path, &["symbolic-ref", "HEAD"]), full, "{kind}");
        let expected = match kind {
            "new" | "reset" | "pinned" => run(bare, &["rev-parse", "origin/next"]),
            _ => sha,
        };
        assert_eq!(run(path, &["rev-parse", "HEAD"]), expected, "{kind}");
        assert_eq!(run(path, &["status", "--porcelain"]), "", "{kind}");
        Ok(())
    }

    const STARTS: [&str; 6] = ["new", "reset", "preserved", "exact", "remote", "pinned"];

    fn assert_in_use(result: Result<(), WorktreeCliError>, holder: &Path, label: &str) {
        assert!(
            matches!(&result, Err(WorktreeCliError::RemoteBranchInUse(detail))
                if detail.contains(holder.to_str().unwrap())),
            "{label}: {result:?}"
        );
    }

    /// Register a worktree at `path` whose `HEAD` is `branch`.
    fn add_worktree_on(bare: &Path, path: &Path, branch: &str) -> PathBuf {
        run(
            bare,
            &[
                "worktree",
                "add",
                "--detach",
                path.to_str().unwrap(),
                "main",
            ],
        );
        run(
            path,
            &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
        );
        run(path, &["rev-parse", "--absolute-git-dir"]).into()
    }

    #[test]
    fn worktrees_that_are_not_agent_workdirs_never_affect_a_start() {
        let (dir, bare, workdirs) = init_store();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(&workdirs).unwrap();
        let mut heads = Vec::new();
        for state in ["whole", "deleted", "malformed"] {
            for (number, place) in [
                root.join("elsewhere"),
                bare.join("inside"),
                root.join("worktrees/other"),
                workdirs.clone(),
            ]
            .into_iter()
            .enumerate()
            {
                let name = if place == workdirs {
                    format!("feature-{state}")
                } else {
                    format!("{}", 100 + number)
                };
                let path = place.join(state).join(&name);
                let path = if place == workdirs {
                    workdirs.join(&name)
                } else {
                    path
                };
                let registration = add_worktree_on(&bare, &path, "shared");
                if number == 0 {
                    let link = workdirs.join(format!("90{}", heads.len()));
                    std::os::unix::fs::symlink(&path, link).unwrap();
                }
                match state {
                    "deleted" => fs::remove_dir_all(&path).unwrap(),
                    "malformed" => fs::write(registration.join("HEAD"), "ref:\n").unwrap(),
                    _ => {}
                }
                let head = fs::read(registration.join("HEAD")).unwrap();
                heads.push((registration, head));
            }
        }
        for (id, kind) in STARTS.iter().enumerate() {
            let path = workdirs.join((id + 1).to_string());
            start(&bare, &path, "shared", kind).unwrap();
            // Release the branch for the next start.
            run(&path, &["checkout", "-q", "--detach"]);
        }
        for (registration, head) in heads {
            assert_eq!(fs::read(registration.join("HEAD")).unwrap(), head);
        }

        // The bucket folder itself leads elsewhere, so nothing in it counts.
        let (dir, bare, workdirs) = init_store();
        let real = dir.path().join("real");
        fs::create_dir_all(&real).unwrap();
        fs::create_dir_all(workdirs.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&real, &workdirs).unwrap();
        add_worktree_on(&bare, &workdirs.join("1"), "shared");
        require_branch_start(&bare, &workdirs.join("2"), "shared", false).unwrap();
    }

    #[test]
    fn an_agent_workdir_blocks_only_the_branch_it_holds() {
        type Damage = fn(&Path, &Path);
        let cases: [(&str, Damage); 5] = [
            ("whole", |_, _| {}),
            ("deleted", |_, path| fs::remove_dir_all(path).unwrap()),
            ("deleted, relative backlink", |registration, path| {
                fs::remove_dir_all(path).unwrap();
                let link = "../../../worktrees/bucket/20/.git\n";
                fs::write(registration.join("gitdir"), link).unwrap();
            }),
            ("empty backlink", |registration, _| {
                fs::write(registration.join("gitdir"), "").unwrap();
            }),
            ("no backlink", |registration, _| {
                fs::remove_file(registration.join("gitdir")).unwrap();
            }),
        ];
        for (label, damage) in cases {
            let (_dir, bare, workdirs) = init_store();
            let holder = workdirs.join("20");
            let registration = add_worktree_on(&bare, &holder, "shared");
            damage(&registration, &holder);
            for (id, kind) in STARTS.iter().enumerate() {
                let path = workdirs.join((id + 1).to_string());
                assert_in_use(start(&bare, &path, "shared", kind), &holder, label);
                if *kind != "pinned" {
                    assert!(!path.exists(), "{label}: {kind}");
                }
            }
            start(&bare, &workdirs.join("30"), "unrelated", "new").unwrap();
            // Its own registration never blocks an agent.
            require_branch_start(&bare, &holder, "shared", false).unwrap();
            // An unreadable `HEAD` could name any branch.
            for head in ["ref:\n".to_owned(), format!("{}\n", "a".repeat(64))] {
                fs::write(registration.join("HEAD"), head).unwrap();
                let result = require_branch_start(&bare, &workdirs.join("31"), "unborn", false);
                assert_in_use(result.map(drop), &holder, label);
            }
            // A `git worktree add` that never got to write it holds nothing.
            fs::remove_file(registration.join("HEAD")).unwrap();
            require_branch_start(&bare, &workdirs.join("31"), "shared", false).unwrap();
        }
    }

    #[test]
    fn a_refused_reset_leaves_the_branch_and_both_checkouts() {
        let (_dir, bare, workdirs) = init_store();
        let own = workdirs.join("1");
        start(&bare, &own, "own", "reset").unwrap();
        fs::write(own.join("unsaved"), "keep").unwrap();
        run(&bare, &["update-ref", "refs/heads/HEAD", "main"]);
        // Another agent's rebase will move `shared` when it finishes.
        let holder = workdirs.join("2");
        let registration = add_worktree_on(&bare, &holder, "rebasing");
        fs::create_dir(registration.join("rebase-merge")).unwrap();
        let queued = registration.join("rebase-merge/update-refs");
        let main = run(&bare, &["rev-parse", "main"]);
        fs::write(&queued, format!("refs/heads/shared\n{main}\n{main}\n")).unwrap();
        let state = || {
            (
                run(&bare, &["for-each-ref"]),
                run(&bare, &["worktree", "list", "--porcelain"]),
                fs::read_to_string(own.join("unsaved")).unwrap(),
                fs::read_to_string(&queued).unwrap(),
            )
        };
        let before = state();
        let reset = |branch, path: &Path| {
            worktree_add_branch_with_eviction_policy(
                &bare,
                path,
                branch,
                "origin/next",
                false,
                false,
                true,
            )
        };
        assert_in_use(reset("shared", &own), &holder, "queued");
        assert_in_use(reset("shared", &workdirs.join("3")), &holder, "queued");
        for (branch, reason) in [
            ("HEAD", "invalid name for a new branch"),
            ("own/nested", "namespace conflict"),
        ] {
            let error = reset(branch, &own).unwrap_err().to_string();
            assert!(error.contains(reason), "{error}");
        }
        assert_eq!(state(), before);
        // Attaching a queued branch moves nothing, so the rebase allows it.
        require_branch_start(&bare, &own, "shared", true).unwrap();
        // An existing branch may have a name that Git refuses to create.
        worktree_add_branch_with_eviction_policy(&bare, &own, "HEAD", "main", true, false, true)
            .unwrap();
        assert_eq!(run(&own, &["symbolic-ref", "HEAD"]), "refs/heads/HEAD");
    }

    #[test]
    fn a_start_attaches_the_exact_branch_when_a_tag_has_its_name() {
        let (_dir, bare, workdirs) = init_store();
        run(&bare, &["update-ref", "refs/tags/shared", "origin/next"]);
        start(&bare, &workdirs.join("1"), "shared", "reset").unwrap();
        run(&bare, &["update-ref", "refs/tags/shared", "main"]);
        start(&bare, &workdirs.join("1"), "shared", "preserved").unwrap();
    }

    fn install_hook(folder: &Path, name: &str, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(folder).unwrap();
        fs::write(folder.join(name), script).unwrap();
        fs::set_permissions(folder.join(name), fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn files_and_hooks_of_a_start_see_its_branch() {
        let (_dir, bare, workdirs) = init_store();
        // A filter that only applies on `task/` branches.
        let filter = bare.join("task-config");
        fs::write(
            &filter,
            "[filter \"mark\"]\nsmudge = sed s/a/filtered/\nclean = sed s/filtered/a/\n",
        )
        .unwrap();
        let filter = filter.to_str().unwrap();
        run(
            &bare,
            &["config", "includeIf.onbranch:task/**.path", filter],
        );
        fs::create_dir_all(bare.join("info")).unwrap();
        fs::write(bare.join("info/attributes"), "f.txt filter=mark\n").unwrap();
        // Git finds a relative path from the store and runs a script without `#!`.
        run(&bare, &["config", "core.hooksPath", ".githooks"]);
        let fetch = "+refs/heads/*:refs/remotes/origin/*";
        run(&bare, &["config", "remote.origin.fetch", fetch]);
        let log = bare.join("hook-log");
        let script = format!(
            "echo \"$PWD $(git symbolic-ref --short HEAD) $(cat f.txt) $* \\\n\
             ${{GIT_DIR-unset}} ${{PATH%%:*}} \\\n\
             $(git for-each-ref --format='%(upstream:short)' $(git symbolic-ref HEAD))\" >>{}\n",
            log.display()
        );
        install_hook(&bare.join(".githooks"), "post-checkout", &script);
        let exec_path = run(&bare, &["--exec-path"]);
        run(
            &bare,
            &["update-ref", "refs/remotes/origin/task/remote", "main"],
        );
        for (id, kind) in STARTS.iter().enumerate() {
            let path = workdirs.join((id + 1).to_string());
            let branch = format!("task/{kind}");
            start(&bare, &path, &branch, kind).unwrap();
            assert_eq!(fs::read(path.join("f.txt")).unwrap(), b"filtered", "{kind}");
            // As in Git, a branch that starts at a remote one tracks it.
            let upstream = match *kind {
                "new" | "reset" | "pinned" => "origin/next",
                _ => "",
            };
            let expected = format!(
                "{} {branch} filtered {} {} 1 unset {exec_path} {upstream}\n",
                path.display(),
                "0".repeat(40),
                run(&path, &["rev-parse", "HEAD"]),
            );
            assert_eq!(fs::read_to_string(&log).unwrap(), expected, "{kind}");
            fs::remove_file(&log).unwrap();
        }
    }

    #[test]
    fn a_failed_start_leaves_no_checkout_and_a_refused_one_keeps_the_branch() {
        for kind in STARTS {
            let (dir, bare, workdirs) = init_store();
            let holder = workdirs.join("20");
            let registration = add_worktree_on(&bare, &holder, "other");
            let path = workdirs.join("1");
            seed_branch(&bare, "shared", kind);
            let state = || {
                (
                    run(&bare, &["for-each-ref"]),
                    run(&bare, &["worktree", "list", "--porcelain"]),
                )
            };
            let fails = |label: &str| {
                let error = start_seeded(&bare, &path, "shared", kind).unwrap_err();
                let left = fs::read_dir(&path).map_or(0, |entries| entries.count());
                assert_eq!(left, 0, "{kind}: {label}");
                error
            };

            // The path is still registered to a checkout that was moved away.
            add_worktree_on(&bare, &path, "own");
            let moved = dir.path().join("moved");
            fs::rename(&path, &moved).unwrap();
            let before = state();
            fails("moved");
            assert_eq!(state(), before, "{kind}: moved");
            assert_eq!(run(&moved, &["symbolic-ref", "HEAD"]), "refs/heads/own");
            run(&moved, &["worktree", "repair"]);

            // Another agent takes the branch after the start was admitted.
            let before = state();
            let head = registration.join("HEAD");
            let take = format!("echo ref: refs/heads/shared >'{}'\n", head.display());
            install_hook(&bare.join("hooks"), "reference-transaction", &take);
            assert_in_use(Err(fails("taken")), &holder, kind);
            fs::remove_file(bare.join("hooks/reference-transaction")).unwrap();
            assert_eq!(fs::read(&head).unwrap(), b"ref: refs/heads/shared\n");
            fs::write(&head, "ref: refs/heads/other\n").unwrap();
            assert_eq!(state(), before, "{kind}: taken");

            // The store's hook protects the branch.
            let protect = "[ \"$1\" != prepared ] || ! grep -q ' refs/heads/shared$'\n";
            install_hook(&bare.join("hooks"), "reference-transaction", protect);
            if ["preserved", "remote"].contains(&kind) {
                start_seeded(&bare, &path, "shared", kind).unwrap();
            } else {
                fails("protected");
                assert_eq!(state(), before, "{kind}: protected");
            }
            fs::remove_file(bare.join("hooks/reference-transaction")).unwrap();

            start_seeded(&bare, &path, "shared", kind).unwrap();
            fs::remove_dir_all(&path).unwrap();
            run(&bare, &["worktree", "prune"]);

            // The files cannot be checked out, or the hook refuses them.
            fs::create_dir_all(bare.join("info")).unwrap();
            fs::write(bare.join("info/attributes"), "f.txt filter=broken\n").unwrap();
            run(&bare, &["config", "filter.broken.required", "true"]);
            run(&bare, &["config", "filter.broken.smudge", "false"]);
            seed_branch(&bare, "shared", kind);
            let worktrees = state().1;
            fails("filter");
            assert_eq!(state().1, worktrees, "{kind}: filter");
            fs::remove_file(bare.join("info/attributes")).unwrap();
            install_hook(&bare.join("hooks"), "post-checkout", "exit 1\n");
            seed_branch(&bare, "shared", kind);
            fails("hook");
            assert_eq!(state().1, worktrees, "{kind}: hook");
        }
    }

    #[test]
    fn a_commit_made_while_the_files_are_written_survives() {
        let (dir, bare, workdirs) = init_store();
        let hand_made = dir.path().join("hand-made");
        add_worktree_on(&bare, &hand_made, "other");
        let commit = |content: &str| {
            fs::write(hand_made.join("f.txt"), content).unwrap();
            run(&hand_made, &["commit", "-qam", content]);
            run(&hand_made, &["rev-parse", "HEAD"])
        };
        let published = commit("published");
        let concurrent = commit("concurrent");
        // The filter runs while Git writes the files.
        fs::create_dir_all(bare.join("info")).unwrap();
        fs::write(bare.join("info/attributes"), "f.txt filter=commit\n").unwrap();
        let smudge = format!(
            "git --git-dir='{}' update-ref refs/heads/shared {concurrent}; cat",
            bare.display()
        );
        let survives = |result: Result<(), WorktreeCliError>, label: &str| {
            run(&bare, &["config", "--unset", "filter.commit.smudge"]);
            assert!(result.is_err(), "{label}");
            assert_eq!(run(&bare, &["rev-parse", "shared"]), concurrent, "{label}");
        };
        let path = workdirs.join("1");
        for kind in STARTS {
            run(&bare, &["config", "filter.commit.smudge", &smudge]);
            survives(start(&bare, &path, "shared", kind), kind);
        }

        // The same for a remote head adopted by the checkout that is there.
        start(&bare, &path, "shared", "reset").unwrap();
        let local = run(&bare, &["rev-parse", "shared"]);
        run(
            &bare,
            &["update-ref", "refs/remotes/origin/shared", &published],
        );
        let adopt =
            || checkout_remote_branch(&bare, &path, "shared", None, Some(&local), Some(&local));
        run(&bare, &["config", "filter.commit.smudge", &smudge]);
        survives(adopt().map(drop), "adopted in place");
        assert_eq!(run(&path, &["status", "--porcelain"]), "");
    }

    #[test]
    fn a_refused_adoption_in_place_can_be_retried() {
        let (_dir, bare, workdirs) = init_store();
        let path = workdirs.join("1");
        start(&bare, &path, "shared", "preserved").unwrap();
        let local = run(&bare, &["rev-parse", "shared"]);
        fs::write(path.join("f.txt"), "published").unwrap();
        fs::write(path.join("new.txt"), "new").unwrap();
        run(&path, &["add", "."]);
        let tree = run(&path, &["write-tree"]);
        let published = run(
            &path,
            &["commit-tree", &tree, "-p", &local, "-m", "published"],
        );
        run(&path, &["reset", "-q", "--hard"]);
        for branch in ["shared", "unborn"] {
            let remote = format!("refs/remotes/origin/{branch}");
            run(&bare, &["update-ref", &remote, &published]);
        }
        let adopt = |branch: &str, local: Option<&str>| {
            checkout_remote_branch(&bare, &path, branch, None, local, local)
        };
        let refused = |label: &str| {
            adopt("shared", Some(&local)).expect_err(label);
            assert_eq!(run(&bare, &["rev-parse", "shared"]), local, "{label}");
        };
        let adopted = |branch: &str| {
            assert_eq!(run(&bare, &["rev-parse", branch]), published, "{branch}");
            assert_eq!(fs::read(path.join("f.txt")).unwrap(), b"published");
            assert_eq!(run(&path, &["status", "--porcelain"]), "", "{branch}");
        };

        // A Git command that was killed left its lock.
        let lock = PathBuf::from(run(
            &path,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "index.lock",
            ],
        ));
        fs::write(&lock, "").unwrap();
        refused("locked index");
        fs::remove_file(&lock).unwrap();
        // The store's hook protects the branch.
        let protect = "[ \"$1\" != prepared ] || ! grep -q ' refs/heads/shared$'\n";
        install_hook(&bare.join("hooks"), "reference-transaction", protect);
        refused("protected");
        fs::remove_file(bare.join("hooks/reference-transaction")).unwrap();
        adopt("shared", Some(&local)).unwrap();
        adopted("shared");

        // A clean checkout can name a branch that does not exist yet.
        run(&path, &["switch", "-q", "--orphan", "unborn"]);
        let protect = protect.replace("shared", "unborn");
        install_hook(&bare.join("hooks"), "reference-transaction", &protect);
        adopt("unborn", None).unwrap_err();
        assert!(!branch_ref_exists(&bare, "unborn"));
        fs::remove_file(bare.join("hooks/reference-transaction")).unwrap();
        adopt("unborn", None).unwrap();
        adopted("unborn");
    }

    #[test]
    fn remote_head_checkout_refuses_symlink_alias_before_mutation() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo.git");
        git2::Repository::init_bare(&repo).unwrap();
        let target = dir.path().join("target");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("retained"), "keep").unwrap();
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&target, &alias).unwrap();
        let error =
            require_branch_available(&repo, &alias, "feature/x", BranchUse::Write).unwrap_err();
        assert!(matches!(error, WorktreeCliError::RemoteBranchInUse(_)));
        assert_eq!(fs::read_to_string(target.join("retained")).unwrap(), "keep");
    }

    #[test]
    fn command_status_redacts_inherited_child_output() {
        const CHILD: &str = "UNC_REDACTION_COMMAND_PROBE";
        if std::env::var_os(CHILD).is_some() {
            let secret = "command-first-probe\ncommand-last-probe\"command-quote\\command-slash";
            crate::redaction::register(secret.as_bytes()).unwrap();
            crate::timing::begin_job();
            let status = std::process::Command::new("sh")
                .args([
                    "-c",
                    "printf '%s' \"$1\"; printf '%s' \"$1\" >&2; exit 7",
                    "probe",
                    secret,
                ])
                .redacted_status()
                .unwrap();
            assert_eq!(crate::timing::end_job().spawns, 1);
            assert_eq!(status.code(), Some(7));
            return;
        }
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "worktree::tests::command_status_redacts_inherited_child_output",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .output()
            .unwrap();
        assert!(output.status.success());
        for bytes in [&output.stdout, &output.stderr] {
            let text = String::from_utf8_lossy(bytes);
            assert!(text.contains("[redacted]"), "{text}");
            for fragment in [
                "command-first-probe",
                "command-last-probe",
                "command-quote",
                "command-slash",
            ] {
                assert!(!text.contains(fragment), "{text}");
            }
        }
    }

    #[test]
    fn start_point_sha_creation_refusal_and_resume_preserve_work() {
        let main = init_repo();
        let bare_dir = tempdir().unwrap();
        let bare = bare_dir.path().join("repo.git");
        let repo = git2::build::RepoBuilder::new()
            .bare(true)
            .clone(main.path().to_str().unwrap(), &bare)
            .unwrap();
        let initial = repo.head().unwrap().peel_to_commit().unwrap();
        let sha = initial.id().to_string();
        let dir = tempdir().unwrap();
        let wt = dir.path().join("replacement");
        worktree_add_exact_start_branch(&bare, &wt, "replacement", &sha, false).unwrap();
        let checkout = git2::Repository::open(&wt).unwrap();
        assert_eq!(checkout.head().unwrap().target(), Some(initial.id()));
        // Existing destinations refuse before touching tracked or untracked files.
        fs::write(wt.join("f.txt"), "uncommitted").unwrap();
        fs::write(wt.join("untracked"), "keep").unwrap();
        let error =
            worktree_add_exact_start_branch(&bare, &wt, "replacement", &sha, false).unwrap_err();
        assert!(error.to_string().contains("StartPointShaMismatch"));
        assert_eq!(fs::read_to_string(wt.join("f.txt")).unwrap(), "uncommitted");
        assert_eq!(fs::read_to_string(wt.join("untracked")).unwrap(), "keep");
        let sig = git2::Signature::now("test", "test@example.com").unwrap();
        let checkout_initial = checkout.find_commit(initial.id()).unwrap();
        let advanced = checkout
            .commit(
                Some("HEAD"),
                &sig,
                &sig,
                "advance",
                &checkout_initial.tree().unwrap(),
                &[&checkout_initial],
            )
            .unwrap();
        worktree_add_exact_start_branch(&bare, &wt, "replacement", &sha, true).unwrap();
        assert_eq!(checkout.head().unwrap().target(), Some(advanced));
        assert_eq!(fs::read_to_string(wt.join("f.txt")).unwrap(), "uncommitted");
        worktree_add_exact_start_branch(&bare, &wt, "replacement", &advanced.to_string(), true)
            .unwrap();
        assert_eq!(checkout.head().unwrap().target(), Some(advanced));
        assert!(worktree_add_exact_start_branch(
            &bare,
            &dir.path().join("missing"),
            "missing",
            &sha,
            true
        )
        .is_err());
        assert!(repo.find_reference("refs/heads/missing").is_err());
        let blob = repo.blob(b"not a commit").unwrap();
        assert!(worktree_add_exact_start_branch(
            &bare,
            &dir.path().join("invalid"),
            "invalid",
            &blob.to_string(),
            false
        )
        .is_err());
        assert!(repo.find_reference("refs/heads/invalid").is_err());
    }

    #[test]
    fn add_and_remove_worktree() {
        let main = init_repo();
        let wt_parent = tempdir().unwrap();
        let wt = wt_parent.path().join("worktree");
        // Second worktree must use a branch name not already checked out elsewhere.
        Command::new("git")
            .arg("-C")
            .arg(main.path())
            .args(["branch", "wt-agent", "HEAD"])
            .status()
            .unwrap();
        worktree_add(main.path(), &wt, "wt-agent").unwrap();
        assert!(wt.join(".git").exists() || wt.join("f.txt").exists());
        worktree_remove(main.path(), &wt).unwrap();
    }

    #[test]
    fn descriptor_reclaim_retry_prunes_registration_for_same_path_reuse() {
        let main = init_repo();
        let owned = tempdir().unwrap();
        let worktrees = owned.path().join("worktrees");
        let relative = PathBuf::from("repo-a").join("agent-1");
        let path = worktrees.join(&relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        Command::new("git")
            .arg("-C")
            .arg(main.path())
            .args(["worktree", "add", "-b", "first-agent"])
            .arg(&path)
            .arg("HEAD")
            .status()
            .unwrap();
        let pinned = crate::safe_remove::PinnedRoot::admit(&worktrees, false).unwrap();

        let displaced = owned.path().join("displaced-worktree");
        fs::rename(&path, &displaced).unwrap();
        fs::write(&path, b"transient blocker").unwrap();
        assert!(reclaim_worktree_beneath(main.path(), &pinned, &relative).is_err());
        fs::remove_file(&path).unwrap();
        fs::rename(&displaced, &path).unwrap();

        reclaim_worktree_beneath(main.path(), &pinned, &relative).unwrap();
        let status = Command::new("git")
            .arg("-C")
            .arg(main.path())
            .args(["worktree", "add", "-b", "replacement-agent"])
            .arg(&path)
            .arg("HEAD")
            .status()
            .unwrap();
        assert!(
            status.success(),
            "pruned registration must permit same-path add"
        );
    }

    #[test]
    fn resume_reuses_healthy_worktree_without_wiping_changes() {
        let bare = init_repo();
        let wt_parent = tempdir().unwrap();
        let wt = wt_parent.path().join("worktree");

        worktree_add_branch(
            &bare.path().join(".git"),
            &wt,
            "resume-agent",
            "HEAD",
            false,
            false,
        )
        .unwrap();

        // Simulate in-flight work: modify a tracked file and add an untracked one.
        fs::write(wt.join("f.txt"), "modified-by-agent").unwrap();
        fs::write(wt.join("untracked.txt"), "scratch work").unwrap();

        assert!(worktree_is_healthy_on_branch(wt.as_path(), "resume-agent"));
        assert!(!worktree_is_healthy_on_branch(wt.as_path(), "wrong-branch"));
        assert!(!worktree_is_healthy_on_branch(
            Path::new("/nonexistent/path/does-not-exist"),
            "resume-agent"
        ));

        // Engine guard: reuse == true, so the clean+add path is skipped.
        let reuse = worktree_is_healthy_on_branch(wt.as_path(), "resume-agent");
        assert!(reuse);
        if !reuse {
            let _ = force_clean_worktree(bare.path(), wt.as_path());
            worktree_add_branch(
                &bare.path().join(".git"),
                wt.as_path(),
                "resume-agent",
                "HEAD",
                true,
                false,
            )
            .unwrap();
        }

        // Both the modified tracked file and the untracked file must survive.
        assert_eq!(
            fs::read_to_string(wt.join("f.txt")).unwrap(),
            "modified-by-agent"
        );
        assert_eq!(
            fs::read_to_string(wt.join("untracked.txt")).unwrap(),
            "scratch work"
        );
    }

    #[test]
    fn review_checkout_detaches_at_sha_and_survives_resume_health() {
        let bare = init_repo();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(bare.path())
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        let first = git(&["rev-parse", "HEAD"]);
        fs::write(bare.path().join("f.txt"), "reviewed").unwrap();
        git(&["commit", "-qam", "reviewed"]);
        let reviewed = git(&["rev-parse", "HEAD"]);
        let wt_parent = tempdir().unwrap();
        let wt = wt_parent.path().join("worktree");
        worktree_add_branch(
            &bare.path().join(".git"),
            &wt,
            "validator",
            &first,
            false,
            false,
        )
        .unwrap();
        fs::write(wt.join("f.txt"), "validator edit").unwrap();
        fs::write(wt.join("untracked.txt"), "kept").unwrap();
        assert!(!review_head_matches(&wt, &reviewed));

        checkout_review_commit(&wt, &reviewed.to_ascii_uppercase()).unwrap();

        assert!(review_head_matches(&wt, &reviewed));
        assert!(!review_head_matches(&wt, &first));
        assert_eq!(fs::read_to_string(wt.join("f.txt")).unwrap(), "reviewed");
        assert_eq!(
            fs::read_to_string(wt.join("untracked.txt")).unwrap(),
            "kept"
        );
        assert!(!worktree_is_healthy_on_branch(&wt, "validator"));
        assert!(worktree_is_healthy_for_review(&wt, "validator"));
        assert!(!worktree_is_healthy_for_review(
            Path::new("/nonexistent/path/does-not-exist"),
            "validator"
        ));

        let missing = "0123456789abcdef0123456789abcdef01234567";
        let error = checkout_review_commit(&wt, missing).unwrap_err();
        assert!(
            error.to_string().starts_with("ReviewCheckoutFailed: "),
            "{error}"
        );
        assert!(review_head_matches(&wt, &reviewed));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cross_mount_preflight_checks_exact_source_and_branch_conflicts() {
        let (_dir, bare, workdirs) = init_store();
        let repo = git2::Repository::open_bare(&bare).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        let path = workdirs.join("1");
        let select = |start, branch| preflight_cross_mount(&bare, &path, start, branch);
        repo.branch("origin/missing", &head, false).unwrap();
        assert!(select("origin/missing", None).is_err());
        let sha = head.id().to_string();
        repo.branch("scope/nested", &head, false).unwrap();
        for invalid in [
            "scope",
            "scope/nested/child",
            "HEAD",
            "-invalid",
            "bad..name",
        ] {
            assert!(select(&sha, Some((invalid, false))).is_err(), "{invalid}");
        }
        let preserved = select("origin/missing", Some(("scope/nested", true))).unwrap();
        assert!(preserved.usage == Some(BranchUse::Attach));
        assert_eq!(preserved.commit, sha);
        assert!(!path.try_exists().unwrap());
        add_detached_to_absent_path(&bare, &path, &sha).unwrap();
        fs::rename(&path, workdirs.join("moved")).unwrap();
        assert!(select(&sha, None).is_err());
        assert!(!path.try_exists().unwrap());
    }

    #[test]
    fn local_start_point_reuses_existing_branch_without_reset() {
        let bare = init_repo();
        let wt_parent = tempdir().unwrap();
        let wt = wt_parent.path().join("worktree");

        // First "spawn": branch doesn't exist yet — a local-start-point
        // create behaves like a normal fresh checkout from start_point.
        worktree_add_branch(
            &bare.path().join(".git"),
            &wt,
            "goal-branch",
            "HEAD",
            false,
            true,
        )
        .unwrap();
        assert!(branch_ref_exists(bare.path(), "goal-branch"));

        // Simulate the goal branch accumulating a commit elsewhere (e.g. the
        // parent task committed to it) between spawns.
        fs::write(wt.as_path().join("goal.txt"), "goal work").unwrap();
        Command::new("git")
            .arg("-C")
            .arg(wt.as_path())
            .args(["add", "goal.txt"])
            .status()
            .unwrap();
        Command::new("git")
            .arg("-C")
            .arg(wt.as_path())
            .args(["commit", "-m", "goal work"])
            .status()
            .unwrap();
        worktree_remove(bare.path(), wt.as_path()).unwrap();

        // Second "spawn" onto the same local-start-point branch: must NOT
        // `-B`-reset it back to `start_point` — the commit must survive.
        worktree_add_branch(
            &bare.path().join(".git"),
            wt.as_path(),
            "goal-branch",
            "HEAD",
            false,
            true,
        )
        .unwrap();
        assert!(
            wt.as_path().join("goal.txt").exists(),
            "local_start_point must not -B-reset an existing branch"
        );

        #[cfg(target_os = "linux")]
        for separate in [false, true] {
            worktree_remove(bare.path(), &wt).unwrap();
            let git = bare.path().join(".git");
            let selected = separate.then(|| {
                preflight_cross_mount(&git, &wt, "origin/missing", Some(("goal-branch", true)))
                    .unwrap()
            });
            let pin = crate::safe_remove::PinnedRoot::admit(&wt, true).unwrap();
            add_branch_at_destination(
                &git,
                &wt,
                "goal-branch",
                "HEAD",
                true,
                Some((&pin.descriptor_path(), selected)),
            )
            .unwrap();
            assert!(worktree_is_healthy_on_branch(&wt, "goal-branch"));
            assert!(wt.join("goal.txt").exists());
        }
    }

    #[test]
    fn resolve_local_branch_commit_distinguishes_commit_missing_and_git_failure() {
        let repo = init_repo();
        let expected = Command::new("git")
            .arg("-C")
            .arg(repo.path())
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap();
        assert!(expected.status.success());
        let expected = String::from_utf8(expected.stdout)
            .unwrap()
            .trim()
            .to_string();
        let branch_status = Command::new("git")
            .arg("-C")
            .arg(repo.path())
            .args(["branch", "goal/source", "HEAD"])
            .status()
            .unwrap();
        assert!(branch_status.success());

        assert_eq!(
            resolve_local_branch_commit(repo.path(), "goal/source").unwrap(),
            Some(expected)
        );
        assert_eq!(
            resolve_local_branch_commit(repo.path(), "missing").unwrap(),
            None
        );

        let not_a_repo = tempdir().unwrap();
        assert!(resolve_local_branch_commit(not_a_repo.path(), "goal/source").is_err());
    }

    /// Make `dir` non-writable so that removing entries inside it fails.
    /// Returns false when the process can still write through it (running as
    /// root, or a filesystem that ignores the mode) — callers skip the
    /// assertion in that case rather than fail spuriously.
    #[cfg(unix)]
    fn make_unwritable(dir: &Path) -> bool {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(dir).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(dir, perms).unwrap();
        // Probe: if we can still create a file, the mode isn't being enforced.
        let probe = dir.join(".probe");
        if fs::write(&probe, b"x").is_ok() {
            let _ = fs::remove_file(&probe);
            return false;
        }
        true
    }

    #[cfg(unix)]
    fn make_writable(dir: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(dir).unwrap().permissions();
        perms.set_mode(0o755);
        let _ = fs::set_permissions(dir, perms);
    }

    /// (a) An *orphaned* worktree — its `<repo>/.git/worktrees/<id>` metadata
    /// directory has been deleted, so git can no longer see it — is still
    /// fully reclaimed. This is the case that left 180 directories (~GBs) on
    /// disk when cleanup used a bare `git worktree remove`.
    #[test]
    fn reclaim_removes_orphaned_worktree_with_dangling_gitdir() {
        let main = init_repo();
        let parent = tempdir().unwrap();
        let wt_path = parent.path().join("orphan-wt");

        worktree_add_branch(
            &main.path().join(".git"),
            &wt_path,
            "orphan-branch",
            "HEAD",
            false,
            false,
        )
        .unwrap();
        assert!(wt_path.join("f.txt").exists());

        // Simulate the orphaning: wipe the bare-side worktree metadata. The
        // worktree's `.git` file now points at a directory that doesn't exist.
        let meta = main.path().join(".git").join("worktrees");
        assert!(meta.exists(), "expected worktree metadata to exist");
        fs::remove_dir_all(&meta).unwrap();

        // Precondition: git itself can no longer clean this up.
        assert!(
            worktree_remove(main.path(), &wt_path).is_err(),
            "git worktree remove should fail on an orphan — that's the whole problem"
        );
        assert!(wt_path.exists(), "orphan survives the git-only removal");

        // The fallback reclaims it.
        reclaim_worktree(main.path(), &wt_path).unwrap();
        assert!(
            !wt_path.exists(),
            "orphaned worktree directory must be reclaimed via the remove_dir_all fallback"
        );
    }

    /// (b) A directory that git never registered as a worktree (so
    /// `git worktree remove` fails) is still reclaimed by the fallback.
    #[test]
    fn reclaim_removes_unregistered_directory_via_fallback() {
        let main = init_repo();
        let parent = tempdir().unwrap();
        let wt_path = parent.path().join("never-registered");
        fs::create_dir_all(wt_path.join("node_modules")).unwrap();
        fs::write(
            wt_path.join("node_modules").join("big.bin"),
            vec![0u8; 4096],
        )
        .unwrap();
        fs::write(wt_path.join(".git"), "gitdir: /nowhere/at/all").unwrap();

        assert!(worktree_remove(main.path(), &wt_path).is_err());

        reclaim_worktree(main.path(), &wt_path).unwrap();
        assert!(!wt_path.exists());
    }

    /// Reclaiming an already-absent path is a success, not an error — the
    /// disk is free either way, and cleanup must stay idempotent.
    #[test]
    fn reclaim_missing_path_is_ok() {
        let main = init_repo();
        let gone = Path::new("/nonexistent/path/never-existed");
        reclaim_worktree(main.path(), gone).unwrap();
    }

    /// (c) When the directory genuinely cannot be removed, the failure is
    /// returned rather than swallowed — callers turn this into a rejected
    /// CommandAck so the control plane can retry instead of recording a
    /// success for a removal that freed nothing.
    #[cfg(unix)]
    #[test]
    fn reclaim_surfaces_genuine_failure() {
        let main = init_repo();
        let parent = tempdir().unwrap();
        let wt_path = parent.path().join("locked-wt");
        fs::create_dir_all(&wt_path).unwrap();
        fs::write(wt_path.join("file.txt"), b"data").unwrap();

        if !make_unwritable(parent.path()) {
            // Running as root (or perms not enforced) — can't stage the failure.
            return;
        }

        let result = reclaim_worktree(main.path(), &wt_path);
        make_writable(parent.path());

        let err = result.expect_err("unremovable worktree must surface an error");
        assert!(
            err.to_string().contains("failed to reclaim worktree"),
            "error should name the failure, got: {err}"
        );
        assert!(
            wt_path.exists(),
            "precondition: the directory really survived"
        );
    }

    /// A respawn over a stale worktree a container left a closed dir in (the
    /// postgres socket dir shape) reclaims it instead of failing the spawn.
    /// An own `0000` dir is repaired in-process; one owned by another uid goes
    /// to the owned daemon's helper, which only the live docker test can stage.
    #[cfg(unix)]
    #[test]
    fn respawn_reclaims_a_stale_worktree_with_a_closed_dir() {
        use std::os::unix::fs::PermissionsExt;
        if rustix::process::geteuid().is_root() {
            return;
        }
        let bare = init_repo();
        let wt_parent = tempdir().unwrap();
        let wt = wt_parent.path().join("bucket").join("agent");
        worktree_add_branch(
            &bare.path().join(".git"),
            &wt,
            "stale-agent",
            "HEAD",
            false,
            false,
        )
        .unwrap();
        let pg = wt.join("tmp/pg");
        fs::create_dir_all(&pg).unwrap();
        fs::write(pg.join(".s.PGSQL.5432.lock"), b"1").unwrap();
        fs::set_permissions(&pg, fs::Permissions::from_mode(0o000)).unwrap();

        worktree_add_branch(
            &bare.path().join(".git"),
            &wt,
            "stale-agent",
            "HEAD",
            false,
            false,
        )
        .unwrap();
        assert!(!wt.join("tmp").exists(), "the stale tree was replaced");
        assert!(worktree_is_healthy_on_branch(&wt, "stale-agent"));
    }

    #[test]
    fn branch_ref_exists_true_only_for_known_branches() {
        let bare = init_repo();
        assert!(branch_ref_exists(bare.path(), "master") || branch_ref_exists(bare.path(), "main"));
        assert!(!branch_ref_exists(bare.path(), "does-not-exist"));
    }

    #[test]
    fn set_branch_upstream_tracks_the_parent_where_it_exists() {
        let repo = init_repo();
        let dir = repo.path();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        let upstream = |branch: &str| {
            git(&[
                "for-each-ref",
                "--format=%(upstream)",
                &format!("refs/heads/{branch}"),
            ])
        };
        // The bare-clone shape `repo::normalize_bare_config` guarantees.
        git(&[
            "remote",
            "add",
            "origin",
            "https://example.invalid/repo.git",
        ]);
        git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
        git(&["branch", "goalie"]);
        for branch in ["coord", "child", "fork", "orphan"] {
            git(&["branch", branch]);
        }

        // Origin start: the remote-tracking parent.
        assert_eq!(
            set_branch_upstream(dir, "coord", "main", false).unwrap(),
            Some("refs/remotes/origin/main".into())
        );
        assert_eq!(upstream("coord"), "refs/remotes/origin/main");
        // Local start: the local parent, even where origin has the same name.
        git(&["update-ref", "refs/remotes/origin/goalie", "HEAD"]);
        assert_eq!(
            set_branch_upstream(dir, "child", "goalie", true).unwrap(),
            Some("refs/heads/goalie".into())
        );
        assert_eq!(upstream("child"), "refs/heads/goalie");
        git(&["update-ref", "-d", "refs/remotes/origin/goalie"]);
        // A fork carries no local flag: an unpushed parent falls back to local,
        // overwriting the upstream recorded before.
        set_branch_upstream(dir, "fork", "main", false).unwrap();
        assert_eq!(
            set_branch_upstream(dir, "fork", "goalie", false).unwrap(),
            Some("refs/heads/goalie".into())
        );
        assert_eq!(upstream("fork"), "refs/heads/goalie");
        // No parent anywhere, or the branch itself: nothing is recorded.
        assert_eq!(
            set_branch_upstream(dir, "orphan", "absent", false).unwrap(),
            None
        );
        assert_eq!(
            set_branch_upstream(dir, "orphan", "orphan", false).unwrap(),
            None
        );
        assert_eq!(upstream("orphan"), "");
        // A branch that is its own parent tracks its remote, never itself.
        git(&["update-ref", "refs/remotes/origin/orphan", "HEAD"]);
        assert_eq!(
            set_branch_upstream(dir, "orphan", "orphan", true).unwrap(),
            None
        );
        assert_eq!(upstream("orphan"), "");
        assert_eq!(
            set_branch_upstream(dir, "orphan", "orphan", false).unwrap(),
            Some("refs/remotes/origin/orphan".into())
        );
        assert_eq!(upstream("orphan"), "refs/remotes/origin/orphan");
    }

    // -----------------------------------------------------------------------
    // ensure_within_worktrees_root
    // -----------------------------------------------------------------------
}
