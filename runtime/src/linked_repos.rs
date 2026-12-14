//! Read-only linked-repo checkouts inside a repo-less agent's scratch workspace.
//!
//! A collab superproject's manager spawns with no `gitConfig` and lands in
//! `<repos_dir>/agents/<agent_id>/scratch` (see
//! [`crate::repo::scratch_workspace_dir_for`]). When that project links
//! repo-backed projects, the control plane sends one [`LinkedRepo`] per link and
//! this module puts a detached-HEAD checkout of each at `<scratch>/<dir_name>`.
//!
//! **The scratch workspace belongs to the AGENT, and it is reused across
//! respawns.** So the question this module has to answer before it deletes
//! anything is: did *this runtime* create that directory, or did the agent? Two
//! independent pieces of evidence must agree, and neither is enough alone:
//!
//! 1. **The manifest** — `<repos_dir>/runtime/<agent_id>/linked-repos.json`, recording
//!    the directory name and the repo URL of every checkout this runtime made.
//!    It lives in runtime-owned space, NOT in the workspace: a record kept in
//!    the agent's own writable cwd is a record the agent can rewrite, and this
//!    one authorises deletion.
//! 2. **Git's own account of the directory** — its `.git` file must resolve to
//!    a worktree registration inside the bare clone of exactly the repo the
//!    manifest names. A directory the agent created has no such registration,
//!    so a manifest entry alone can never condemn it.
//!
//! The record is keyed by agent id and rewritten on every spawn: entries whose
//! directory no longer exists are dropped, and a reconcile that owns nothing
//! deletes the file. What it does NOT do is disappear when an agent is retired
//! for good — a few hundred bytes per agent that ever had a linked checkout,
//! inert and self-healing if that id is ever spawned again. Threading its
//! deletion through both teardown paths buys less than it risks.
//!
//! Both together are what make revocation safe. The incoming list says what
//! SHOULD be there; only the manifest says what IS; only git says whether the
//! thing on disk is really ours. An empty incoming list is an ordinary
//! reconcile that clears everything — which is why the caller runs this even
//! when there is nothing to check out.
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::engine::is_safe_filename;
use crate::repo;
use crate::types::LinkedRepo;
use crate::worktree;

#[derive(Debug, Serialize, Deserialize)]
struct ManifestEntry {
    dir: String,
    repo_url: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct Manifest {
    version: u32,
    repos: Vec<ManifestEntry>,
}

/// Read what this runtime last recorded: directory name → repo URL. Absent,
/// unreadable or malformed all mean "own nothing", which is the safe answer —
/// an unowned directory is refused rather than clobbered.
fn read_manifest(path: &Path) -> std::io::Result<HashMap<String, String>> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(error) => return Err(error),
    };
    let manifest = serde_json::from_str::<Manifest>(&text).map_err(std::io::Error::other)?;
    Ok(manifest
        .repos
        .into_iter()
        .filter(|entry| is_safe_filename(&entry.dir))
        .map(|entry| (entry.dir, entry.repo_url))
        .collect())
}

fn write_manifest(path: &Path, entries: &[(String, String)]) -> std::io::Result<()> {
    if entries.is_empty() {
        return match std::fs::remove_file(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        };
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let manifest = Manifest {
        version: 1,
        repos: entries
            .iter()
            .map(|(dir, repo_url)| ManifestEntry {
                dir: dir.clone(),
                repo_url: repo_url.clone(),
            })
            .collect(),
    };
    std::fs::write(
        path,
        serde_json::to_vec_pretty(&manifest).map_err(std::io::Error::other)?,
    )
}

/// Resolve the bare repo a linked worktree points at, from its `.git` file.
///
/// `None` for anything that is not a linked worktree — a plain directory, a
/// file, a `.git` the agent wrote by hand that points nowhere real. This is the
/// evidence git itself provides, and it is the half of ownership the agent
/// cannot fabricate by editing a record.
fn bare_repo_of(worktree_path: &Path) -> Option<PathBuf> {
    let contents = std::fs::read_to_string(worktree_path.join(".git")).ok()?;
    let target = contents
        .lines()
        .find_map(|l| l.trim().strip_prefix("gitdir:"))?
        .trim();
    // `<bare>/worktrees/<id>` — two levels up is the bare repo. Relative
    // targets (git >= 2.48 with `worktree.useRelativePaths`) resolve against
    // the worktree directory, not the process CWD.
    let gitdir = if Path::new(target).is_absolute() {
        PathBuf::from(target)
    } else {
        worktree_path.join(target)
    };
    if !gitdir.is_dir() {
        return None;
    }
    let bare = gitdir.parent()?.parent()?;
    bare.is_dir().then(|| bare.to_path_buf())
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Tracks ownership across one spawn's reconcile. See the module docs.
pub struct LinkedRepoReconciler {
    repos_dir: PathBuf,
    agent_id: String,
    scratch: PathBuf,
    manifest_path: PathBuf,
    /// What the previous spawn recorded: directory → repo URL.
    owned: HashMap<String, String>,
    /// Claimed this spawn, in order, successful or not: a half-created checkout
    /// must stay owned, or the next spawn could never clean it up.
    claimed: Vec<(String, String)>,
    failures: Vec<String>,
}

impl LinkedRepoReconciler {
    pub fn new(repos_dir: &Path, scratch: &Path, agent_id: &str) -> Self {
        let manifest_path = repo::linked_repos_manifest_for(repos_dir, agent_id);
        let mut failures = Vec::new();
        let owned = read_manifest(&manifest_path).unwrap_or_else(|error| {
            failures.push(format!(
                "could not read linked repository manifest: {error}"
            ));
            HashMap::new()
        });
        Self {
            repos_dir: repos_dir.to_path_buf(),
            agent_id: agent_id.to_string(),
            scratch: scratch.to_path_buf(),
            owned,
            manifest_path,
            claimed: Vec::new(),
            failures,
        }
    }

    /// Whether `<scratch>/<dir>` is really the checkout the manifest claims it
    /// is: a linked worktree registered in the bare clone of `repo_url`.
    ///
    /// A missing directory answers `true` — there is nothing there to protect,
    /// and the caller wants to know "may I write here", not "does this exist".
    fn is_our_checkout(&self, dir: &str, repo_url: &str) -> bool {
        let path = self.scratch.join(dir);
        match std::fs::symlink_metadata(&path) {
            Err(_) => return true,
            Ok(meta) if meta.file_type().is_symlink() => return false,
            Ok(_) => {}
        }
        let Some(bare) = bare_repo_of(&path) else {
            return false;
        };
        same_path(&bare, &repo::bare_clone_dir_for(&self.repos_dir, repo_url))
    }

    /// Delete every checkout we own that `incoming` no longer asks for at the
    /// same directory from the same repository — projects whose link was
    /// revoked, and projects whose repository changed under an unchanged slug.
    ///
    /// Repositories compare by [`repo::repo_identity`], not by the bare-clone
    /// cache key: two repositories that share a key are still different, and
    /// the old tree must go before anything is fetched.
    pub fn reclaim_stale(&mut self, incoming: &[LinkedRepo]) {
        let keep: HashMap<&str, String> = incoming
            .iter()
            .map(|r| (r.dir_name.as_str(), repo::repo_identity(&r.repo_url)))
            .collect();
        let stale: Vec<(String, String)> = self
            .owned
            .iter()
            .filter(|(dir, url)| keep.get(dir.as_str()) != Some(&repo::repo_identity(url)))
            .map(|(dir, url)| (dir.clone(), url.clone()))
            .collect();
        for (dir, repo_url) in stale {
            let path = self.scratch.join(&dir);
            if !self.is_our_checkout(&dir, &repo_url) {
                // Whatever is there now, git does not agree it is the checkout
                // we made — so it is not ours to delete. Drop the claim and
                // leave the directory alone.
                self.failures.push(format!(
                    "recorded linked checkout {dir} is no longer owned; left in place"
                ));
                self.owned.remove(&dir);
                continue;
            }
            tracing::info!(path = %path.display(), "linked repos: reclaiming revoked checkout");
            let bare = bare_repo_of(&path);
            if let Err(e) = self.remove_checkout(&dir) {
                // Keep the claim, and the git registration that proves it, so
                // the next spawn retries instead of forgetting the checkout.
                self.failures.push(format!(
                    "could not remove revoked linked checkout {dir}: {e}"
                ));
                continue;
            }
            // Gone; prune so the bare clone forgets the worktree.
            if let Some(error) = bare.and_then(|bare| worktree::force_clean_worktree(&bare, &path))
            {
                self.failures.push(format!(
                    "could not prune the revoked checkout {dir}: {error}"
                ));
            }
            self.owned.remove(&dir);
        }
    }

    /// Delete `<scratch>/<dir>` through descriptors pinned from the
    /// runtime-owned agents root. The scratch dir and everything in it belong
    /// to the agent, so no component below `agents/` is resolved by pathname:
    /// a symlink swapped in anywhere is refused, never followed, and read-only
    /// directories inside the checkout (a Go module cache) are made writable
    /// before their entries go (`safe_remove`).
    fn remove_checkout(&self, dir: &str) -> std::io::Result<()> {
        let agents = crate::agent_paths::agent_dir_for(&self.repos_dir, &self.agent_id);
        let agents = agents.parent().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "agent dir has no root")
        })?;
        let scratch = crate::safe_remove::PinnedRoot::admit(agents, false)?
            .child(&Path::new(&self.agent_id).join("scratch"), false)?;
        if !same_path(scratch.path(), &self.scratch) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "reconciled workspace is not the agent's scratch dir",
            ));
        }
        // `.git` goes last. It is the only proof the next spawn has that this
        // directory is our checkout (`is_our_checkout`), so a removal that
        // fails partway must leave it in place for that spawn to retry.
        let checkout = Path::new(dir);
        match scratch.clear_dir_except(checkout, std::ffi::OsStr::new(".git")) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            other => other?,
        }
        match scratch.remove_dir_all(checkout) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    /// The path to check `dir_name` out at, or `None` when the workspace holds
    /// something there that this runtime did not put there.
    pub fn claim(&mut self, entry: &LinkedRepo) -> Option<PathBuf> {
        let dir_name = entry.dir_name.as_str();
        if !is_safe_filename(dir_name) {
            // Validated on the ack path; belt and braces, because this is the
            // one place a wire string becomes a path component.
            self.failures
                .push("refusing unsafe linked repository directory name".into());
            return None;
        }
        let path = self.scratch.join(dir_name);
        // Occupied by anything we cannot prove is a checkout of THIS repo — the
        // agent's own work, or a checkout of a different one — the agent keeps
        // it. `worktree_add_detached` would delete it otherwise.
        //
        // Note this asks git, not the manifest. Re-checking-out over an
        // existing worktree of the same repo is safe whatever the record says,
        // and deciding it here means a lost or truncated manifest costs a
        // refresh, not a workspace that can never be updated again.
        if !self.is_our_checkout(dir_name, &entry.repo_url) {
            self.failures.push(format!(
                "linked checkout {dir_name} is occupied by an unowned directory"
            ));
            return None;
        }
        // The bare store is keyed by a flattened URL that distinct
        // repositories can share. An existing store is reused only when its
        // recorded origin is this repository; one that names another
        // repository, or cannot name any (a clone interrupted before its
        // origin was written), is refused rather than shown as this one. Only
        // an absent store goes on to a fresh clone.
        let bare = repo::bare_clone_dir_for(&self.repos_dir, &entry.repo_url);
        if std::fs::symlink_metadata(&bare).is_ok() {
            match repo::bare_origin_url(&bare) {
                Some(origin)
                    if repo::repo_identity(&origin) == repo::repo_identity(&entry.repo_url) => {}
                Some(_) => {
                    self.failures.push(format!(
                        "linked checkout {dir_name} shares a bare clone cache key with a different repository; not checked out"
                    ));
                    return None;
                }
                None => {
                    self.failures.push(format!(
                        "linked checkout {dir_name}: bare clone has no readable origin; not checked out"
                    ));
                    return None;
                }
            }
        }
        self.claimed
            .push((dir_name.to_string(), entry.repo_url.clone()));
        Some(path)
    }

    /// Persist ownership of everything still on disk: what we claimed this
    /// spawn plus anything we owned and never got to (a cancelled spawn).
    pub fn finish(mut self) -> Vec<String> {
        let mut entries: Vec<(String, String)> = Vec::new();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let remaining = self.owned.iter().map(|(d, u)| (d.clone(), u.clone()));
        for (dir, repo_url) in self.claimed.iter().cloned().chain(remaining) {
            if !seen.insert(dir.clone()) {
                continue;
            }
            if self.scratch.join(&dir).exists() {
                entries.push((dir, repo_url));
            }
        }
        entries.sort();
        if let Err(error) = write_manifest(&self.manifest_path, &entries) {
            self.failures.push(format!(
                "could not write linked repository manifest: {error}"
            ));
        }
        self.failures
    }
}
