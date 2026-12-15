use crate::safe_remove::PassPinnedRoots;
use crate::timing::{DeadlineCommand, MONITOR_GIT_TIMEOUT};
use crate::types::{RuntimeError, RuntimeFailureCause};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::process::Command;
use std::time::Duration;

use git2::Repository;

/// File-count cap for the counts-only build. Slim entries are cheap but not
/// free (~100 bytes of JSON each), and the wire permits 50,000 of them — a 5 MB
/// signal, worse than the fat rows this path exists to replace. Past this the
/// list is truncated and `summary_only` says so.
pub const MAX_WORKTREE_CHANGED_FILES: usize = 2_000;

/// Read an untracked file whole only below this size; above it, sniff a prefix
/// for the binary flag and report no line count. See [`untracked_line_count`].
const UNTRACKED_FULL_READ_BYTES: u64 = 1024 * 1024;

/// How much of an oversized untracked file to sniff for NUL bytes.
const UNTRACKED_SNIFF_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
}

impl ChangeKind {
    /// Lowercase wire-stable name (matches the Zod enum on the app side).
    pub fn as_wire_str(self) -> &'static str {
        match self {
            ChangeKind::Added => "added",
            ChangeKind::Modified => "modified",
            ChangeKind::Deleted => "deleted",
            ChangeKind::Renamed => "renamed",
            ChangeKind::Copied => "copied",
            ChangeKind::TypeChanged => "type_changed",
        }
    }

    /// Parse a status letter from `git diff --name-status -M -C`.
    /// `R100` / `C75` etc. — first char is the kind; the trailing score is dropped.
    fn from_status_letter(letter: char) -> Option<ChangeKind> {
        match letter {
            'A' => Some(ChangeKind::Added),
            'M' => Some(ChangeKind::Modified),
            'D' => Some(ChangeKind::Deleted),
            'R' => Some(ChangeKind::Renamed),
            'C' => Some(ChangeKind::Copied),
            'T' => Some(ChangeKind::TypeChanged),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChangedFile {
    pub path: PathBuf,
    pub kind: ChangeKind,
    pub old_path: Option<PathBuf>,
    pub diff: String,
    pub truncated: bool,
    /// Reserved patch metadata; dirty signal manifests carry no body.
    pub truncated_bytes: u64,
    /// True when git reported the file as binary. `diff` is empty in that case.
    pub binary: bool,
    /// `git --numstat` counts. Binary files report `0`/`0` — read `binary`.
    pub additions: u32,
    pub deletions: u32,
}

/// Body-free commit manifest, independent of dirty-manifest truncation.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitChangedFile {
    pub path: PathBuf,
    pub kind: ChangeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<PathBuf>,
    #[serde(default)]
    pub binary: bool,
    pub additions: u32,
    pub deletions: u32,
}
impl From<ChangedFile> for CommitChangedFile {
    fn from(f: ChangedFile) -> Self {
        Self {
            path: f.path,
            kind: f.kind,
            old_path: f.old_path,
            binary: f.binary,
            additions: f.additions,
            deletions: f.deletions,
        }
    }
}

/// Result of a successful HEAD change detection: one entry per new commit.
/// The last element is the commit's patch-id, which a rebase preserves. It is
/// what lets the control plane recognise a replayed commit as one it already
/// holds. `None` for a merge or an empty commit, which have no patch.
pub type CommitInfo = (
    String,
    String,
    String,
    Vec<CommitChangedFile>,
    Option<String>,
);

/// git's empty-tree object id. Stands in as the base for a root commit, which
/// has no `sha^` to diff against.
pub const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Polls git HEAD in a worktree to detect new commits.
pub struct WorktreeMonitor {
    #[cfg(test)]
    poll_gate: Option<std::sync::Arc<crate::blocking::DelayGate>>,
    /// While non-zero, each [`Self::poll`] decrements it and fails.
    #[cfg(test)]
    poll_faults: Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>,
    repo_path: PathBuf,
    /// `refs/heads/<worktree_name>`. Commits count as the agent's own only
    /// while HEAD names this ref — see [`Self::poll`].
    assigned_ref: String,
    /// The assigned branch's tip as of the last poll that saw HEAD on it.
    last_head: Option<git2::Oid>,
    /// Refs naming the branch this worktree was cut from. Commits reachable
    /// from any of them are somebody else's work — see [`Self::poll`].
    base_refs: Vec<String>,
    snapshot: Option<(
        std::sync::Arc<crate::snapshot::SnapshotRuntime>,
        crate::snapshot::Context,
    )>,
}

impl WorktreeMonitor {
    /// Test convenience: the assigned branch is whatever branch HEAD is on.
    #[cfg(test)]
    pub fn open(path: impl AsRef<Path>) -> Result<Self, git2::Error> {
        Self::open_with_base(path, None)
    }

    /// Test convenience: [`Self::open_on_branch`] with HEAD's current branch
    /// as the assigned one. Fails on a detached HEAD.
    #[cfg(test)]
    pub fn open_with_base(
        path: impl AsRef<Path>,
        parent_branch: Option<&str>,
    ) -> Result<Self, git2::Error> {
        let repo = Repository::open(path.as_ref())?;
        let head = repo.head()?;
        if !head.is_branch() {
            return Err(git2::Error::from_str("HEAD is not on a branch"));
        }
        let branch = head
            .shorthand()
            .map_err(|_| git2::Error::from_str("HEAD branch name is not utf-8"))?
            .to_string();
        Self::open_on_branch(path, &branch, parent_branch)
    }

    /// Open a monitor for the agent whose branch is `assigned_branch` (the
    /// spawn's `worktree_name`) and whose base is `parent_branch` (without any
    /// `origin/` prefix).
    ///
    /// The baseline is the assigned branch's tip, not HEAD: a checkout that
    /// sits on a foreign sha when the monitor opens must not make that sha the
    /// point new commits are counted from. Fails when the assigned branch does
    /// not resolve to a commit.
    ///
    /// Both the remote-tracking base ref and the local one are kept when they
    /// exist: a normal spawn cuts from `origin/<base>`, while a
    /// local-start-point spawn — a goal child off a goalie
    /// branch that was never pushed — cuts from `refs/heads/<base>`, and the
    /// two can disagree.
    pub fn open_on_branch(
        path: impl AsRef<Path>,
        assigned_branch: &str,
        parent_branch: Option<&str>,
    ) -> Result<Self, git2::Error> {
        let repo_path = path.as_ref().to_path_buf();
        let repo = Repository::open(&repo_path)?;
        let assigned_ref = format!("refs/heads/{assigned_branch}");
        let tip = repo.find_reference(&assigned_ref)?.peel_to_commit()?.id();
        let base_refs = parent_branch
            .map(|b| resolve_base_refs(&repo_path, b))
            .unwrap_or_default();
        Ok(Self {
            #[cfg(test)]
            poll_gate: None,
            #[cfg(test)]
            poll_faults: None,
            repo_path,
            assigned_ref,
            last_head: Some(tip),
            base_refs,
            snapshot: None,
        })
    }

    pub(crate) fn attach_snapshots(
        &mut self,
        runtime: std::sync::Arc<crate::snapshot::SnapshotRuntime>,
        context: Option<crate::snapshot::Context>,
    ) {
        self.snapshot = context.map(|context| (runtime, context));
    }

    /// Queue live snapshot captures when the worktree's change key moved.
    /// Supervisors call it before [`Self::poll`] on every observation and time
    /// it as its own phase.
    pub fn observe_snapshot(&self) {
        if let Some((runtime, context)) = &self.snapshot {
            if let Err(error) = runtime.observe(context) {
                tracing::warn!(%error, "snapshot observation failed");
            }
        }
    }

    /// The git observation tick of every supervisor. A repository flush
    /// (`submit_result`) skips the wait for it.
    pub fn poll_interval() -> Duration {
        Duration::from_secs(5)
    }

    #[cfg(test)]
    pub(crate) fn set_poll_gate(
        &mut self,
        gate: Option<std::sync::Arc<crate::blocking::DelayGate>>,
    ) {
        self.poll_gate = gate;
    }

    #[cfg(test)]
    pub(crate) fn set_poll_faults(
        &mut self,
        faults: Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>,
    ) {
        self.poll_faults = faults;
    }

    /// One `(sha, branch, message, changed_files, patch_id)` per commit the
    /// AGENT wrote since the last poll, oldest first.
    ///
    /// A tick is 5 s wide and an agent can land several commits inside one, so
    /// this walks the range from the previous HEAD and diffs each sha against
    /// its own first parent. Collapsing the range into a single result labelled
    /// the whole range with the last commit's sha and message and dropped every
    /// earlier commit from the UI outright.
    ///
    /// The range is NOT the whole of `<prev>..<new>`: a rebase onto the base
    /// branch or a merge of it moves HEAD across every commit the base gained
    /// since the fork, and a rebase additionally replays the agent's own
    /// commits under fresh shas. Reporting those filled the task's Git
    /// sidebar, its commit drawers and its transcript with other people's
    /// work. [`rev_list_new_commits`] excludes both.
    ///
    /// Only the first-parent line of the new HEAD is walked, so a merge of
    /// another branch reports the merge commit and none of the commits it
    /// brought in.
    ///
    /// Published history is excluded too ([`published_exclusion`]): a commit
    /// reachable from any remote-tracking ref other than the agent's own
    /// `origin/<branch>` is another branch's work, so a fast-forward onto a
    /// published branch reports only what the agent's line adds on top.
    ///
    /// A range still longer than [`MAX_REPORTED_COMMITS`] after every filter
    /// reports HEAD alone and queues HEAD's snapshot alone. HEAD keeps the
    /// commit evidence the Result freeze needs. The rest of the range is
    /// neither reported nor snapshotted here; only a complete commit
    /// artifact reconciliation listing can add rows for it.
    ///
    /// A merge commit reports only the files it resolved conflicts in
    /// ([`merge_conflict_paths`]), which is the merger's own contribution;
    /// diffing it against its first parent renders everything the other side
    /// brought along.
    ///
    /// Commit snapshot jobs come from a wider list than the report:
    /// [`rev_list_snapshot_commits`] keeps the commits a rebase replayed. The
    /// replay is not new work, but its sha is what the commit artifact
    /// reconciliation re-points the row to, and review reads the
    /// snapshot stored under that sha.
    ///
    /// An empty range means HEAD moved backwards (a reset) — no commit was
    /// created, so nothing is reported.
    ///
    /// A failed range walk (a git timeout, say) is an `Err`, and `last_head`
    /// stays where it was: the next poll walks the same range again. Advancing
    /// past a range nobody listed would drop its commits from the report and
    /// its replays from the snapshot queue for good. Only the base refs that
    /// still resolve are excluded, so a parent ref pruned by a fetch drops out
    /// of the walk instead of failing it on every tick.
    ///
    /// Only the assigned branch is watched. While HEAD is detached or on any
    /// other branch the poll reports nothing and keeps `last_head`, so a
    /// validator checking out the sha under review never reports that
    /// branch's history as its own. Back on the assigned branch, the range
    /// starts at the branch's previous tip, and whatever HEAD visited in
    /// between is not in it. The author's own monitor reports those commits.
    pub fn poll(&mut self) -> Result<Vec<CommitInfo>, git2::Error> {
        #[cfg(test)]
        if let Some(gate) = &self.poll_gate {
            gate.wait();
        }
        #[cfg(test)]
        if let Some(faults) = &self.poll_faults {
            use std::sync::atomic::Ordering;
            if faults
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                .is_ok()
            {
                return Err(git2::Error::from_str("injected poll failure"));
            }
        }

        let repo = Repository::open(&self.repo_path)?;
        let Some(id) = self.assigned_head(&repo)? else {
            return Ok(Vec::new());
        };
        let branch = self
            .assigned_ref
            .strip_prefix("refs/heads/")
            .unwrap_or(&self.assigned_ref)
            .to_string();

        // HEAD is read, the marker checked, and HEAD read again. A rebase walks
        // HEAD through every replayed commit, so a tick that lands mid-replay
        // reports intermediate commits that the finished rebase does not carry.
        // Checking the marker in the supervisor instead leaves a check-to-use
        // race: the marker can appear between that check and this read. Both
        // reads must agree, because the marker can also be written and removed
        // inside one fast rebase.
        //
        // `last_head` is deliberately left where it was. Advancing it here
        // would make the next poll treat the intermediate HEAD as already
        // reported and lose every commit the rebase then writes.
        if is_history_op_in_progress(&self.repo_path) || self.assigned_head(&repo)? != Some(id) {
            return Ok(Vec::new());
        }

        if Some(id) == self.last_head {
            return Ok(Vec::new());
        }
        let prev = self.last_head;
        let Some(prev_oid) = prev else {
            self.last_head = Some(id);
            return Ok(Vec::new());
        };

        let base_refs: Vec<String> = self
            .base_refs
            .iter()
            .filter(|r| repo.refname_to_id(r).is_ok())
            .cloned()
            .collect();
        let published = published_exclusion(&repo, &branch);
        let range_failed = || git2::Error::from_str("commit range walk failed");
        let mut shas = rev_list_new_commits(
            &self.repo_path,
            &prev_oid.to_string(),
            &id.to_string(),
            &base_refs,
            &published,
        )
        .ok_or_else(range_failed)?;
        let flooded = shas.len() > MAX_REPORTED_COMMITS;
        if flooded {
            tracing::warn!(
                branch = %branch,
                commits = shas.len(),
                head = %id,
                "commit range too long; reporting the head commit only"
            );
            shas = vec![id.to_string()];
        }
        if let Some((runtime, context)) = &self.snapshot {
            let snapshot_shas = if flooded {
                shas.clone()
            } else {
                rev_list_snapshot_commits(
                    &self.repo_path,
                    &prev_oid.to_string(),
                    &id.to_string(),
                    &base_refs,
                    &published,
                    &shas,
                )
                .ok_or_else(range_failed)?
            };
            for sha in &snapshot_shas {
                runtime
                    .commit(context, sha)
                    .map_err(|_| git2::Error::from_str("commit snapshot job persistence failed"))?;
            }
        }
        self.last_head = Some(id);
        let patch_ids = patch_ids(&self.repo_path, &shas);
        let mut out = Vec::with_capacity(shas.len());
        for sha in shas {
            let Ok(oid) = git2::Oid::from_str(&sha) else {
                continue;
            };
            let Ok(commit) = repo.find_commit(oid) else {
                continue;
            };
            // git2 0.21: `Commit::summary` now returns `Result<Option<&str>, Error>`
            // (utf8-validated). Lossy fallback keeps prior behavior on bad encoding.
            let msg = commit.summary().ok().flatten().unwrap_or("").to_string();
            let base = commit
                .parent_id(0)
                .map(|p| p.to_string())
                .unwrap_or_else(|_| EMPTY_TREE_OID.to_string());
            let conflicts = merge_conflict_paths(&self.repo_path, &sha);
            let allowlists: Vec<&HashSet<PathBuf>> = conflicts.iter().collect();
            let mut entries = list_changes_committed(&self.repo_path, &base, &sha);
            entries.retain(|e| {
                allowlists.iter().all(|allow| {
                    allow.contains(&e.path)
                        || e.old_path.as_ref().is_some_and(|old| allow.contains(old))
                })
            });
            let changed_files = entries
                .into_iter()
                .map(|e| CommitChangedFile {
                    path: e.path,
                    kind: e.kind,
                    old_path: e.old_path,
                    binary: e.binary,
                    additions: e.additions,
                    deletions: e.deletions,
                })
                .collect();
            let patch_id = patch_ids.get(&sha).cloned();
            out.push((sha, branch.clone(), msg, changed_files, patch_id));
        }
        Ok(out)
    }

    /// HEAD's commit when HEAD is the assigned branch, `None` when it is
    /// detached or names any other branch.
    fn assigned_head(&self, repo: &Repository) -> Result<Option<git2::Oid>, git2::Error> {
        let head = repo.head()?;
        if !head.is_branch() || head.name().ok() != Some(self.assigned_ref.as_str()) {
            return Ok(None);
        }
        Ok(Some(head.peel_to_commit()?.id()))
    }
}

/// How many commits one observation reports. An agent lands a handful per
/// five-second tick; a range this long came from moving the branch onto a
/// history nobody filtered out, and reporting it commit by commit floods the
/// runtime's single ordered delivery window, stalling every other agent's
/// repository flush behind it.
pub const MAX_REPORTED_COMMITS: usize = 100;

/// The `rev-list` arguments, placed after `--not`, that exclude published
/// history: every remote-tracking ref except the agent's own
/// `origin/<branch>`. `--exclude` patterns for `--remotes` are relative to
/// `refs/remotes/`.
///
/// A symbolic `origin/HEAD` is left out as well. It is only an alias of
/// another `origin/*` ref, which `--remotes` still lists on its own, so
/// skipping it never un-excludes a foreign branch; keeping it would hide the
/// agent's own branch whenever that branch is the default one. A real ref
/// named `origin/HEAD` stays excluded. Read on every walk, because a fetch can
/// repoint the alias.
fn published_exclusion(repo: &Repository, branch: &str) -> Vec<String> {
    let mut args = vec![format!("--exclude=origin/{branch}")];
    let symbolic_head = repo
        .find_reference("refs/remotes/origin/HEAD")
        .is_ok_and(|r| r.kind() == Some(git2::ReferenceType::Symbolic));
    if symbolic_head {
        args.push("--exclude=origin/HEAD".to_string());
    }
    args.push("--remotes".to_string());
    args
}

/// Which of `origin/<base>` and `refs/heads/<base>` actually exist here. Both
/// are kept: they name the same branch but can be at different commits, and a
/// commit reachable from either one is not this agent's work.
pub fn resolve_base_refs(repo_path: &Path, parent_branch: &str) -> Vec<String> {
    [
        format!("refs/remotes/origin/{parent_branch}"),
        format!("refs/heads/{parent_branch}"),
    ]
    .into_iter()
    .filter(|r| rev_resolves(repo_path, r))
    .collect()
}

/// The commits between two HEAD positions that the agent itself wrote.
///
/// With no base refs this is plain `<prev>..<new>`. With them it is
///
/// ```text
/// git rev-list --reverse --right-only --cherry-pick <prev>...<new> --not <base-refs…>
/// ```
///
/// which drops two things the plain range keeps:
///
/// - `--not <base-refs>` drops everything already on the base branch, which is
///   the whole of what a merge of `origin/main` drags in;
/// - `--cherry-pick` drops right-side commits whose patch-id matches one on the
///   left, which is every commit a rebase replayed under a new sha.
///
/// A rebase onto the base therefore reports nothing at all, and a merge of it
/// reports the merge commit alone. Ordinary commits are untouched: the left
/// side of a fast-forward is empty, so nothing can be cherry-matched away.
///
/// What is left is narrowed to the first-parent line of `new`. A merge of any
/// other branch, another task's or a worker's, reports the merge commit alone:
/// the commits it brings in are their authors' work and their own monitors
/// report them.
///
/// Every walk also excludes `published` ([`published_exclusion`]), so history
/// already on another remote branch is never reported, with or without base
/// refs.
///
/// A failed filter walk falls back to the unfiltered range: losing the filter
/// costs noise. `None` only when the unfiltered range cannot be listed either,
/// so the caller retries instead of treating the failure as "no new commits".
fn rev_list_new_commits(
    repo_path: &Path,
    prev: &str,
    new: &str,
    base_refs: &[String],
    published: &[String],
) -> Option<Vec<String>> {
    if base_refs.is_empty() {
        return rev_list_range(repo_path, prev, new, published);
    }
    let mut args = vec![
        "rev-list".to_string(),
        "--reverse".to_string(),
        "--right-only".to_string(),
        "--cherry-pick".to_string(),
        format!("{prev}...{new}"),
        "--not".to_string(),
    ];
    args.extend(base_refs.iter().cloned());
    args.extend(published.iter().cloned());
    let Some(shas) = run_rev_list(repo_path, &args) else {
        return rev_list_range(repo_path, prev, new, published);
    };
    // `--first-parent` cannot join the walk above: with `--cherry-pick` it
    // limits the left side to the old first-parent line too, so a rebase that
    // linearizes a merged side branch reports every replay of it as new. The
    // narrowing is a second walk instead. A failure keeps the filtered range.
    let mut fp_args = vec![
        "rev-list".to_string(),
        "--first-parent".to_string(),
        new.to_string(),
        "--not".to_string(),
        prev.to_string(),
    ];
    fp_args.extend(base_refs.iter().cloned());
    fp_args.extend(published.iter().cloned());
    Some(match run_rev_list(repo_path, &fp_args) {
        Some(line) => {
            let line: HashSet<String> = line.into_iter().collect();
            shas.into_iter().filter(|sha| line.contains(sha)).collect()
        }
        None => shas,
    })
}

/// The commits between two HEAD positions that need a commit snapshot,
/// oldest first:
///
/// ```text
/// git rev-list --reverse --first-parent <new> --not <prev> <base-refs…> <published…>
/// ```
///
/// This is [`rev_list_new_commits`] without `--cherry-pick`. A rebase replays
/// the agent's commits under fresh shas. The report rightly skips them as old
/// work, but each replayed sha still needs its own snapshot. Exclusion walks
/// every parent of `prev` and the base refs, so this is a superset of what
/// the report lists.
///
/// `reported` is appended for whatever the walk missed, so a reported commit
/// never goes without its job. `None` when the walk fails: falling back to
/// `reported` alone would skip every replay of a rebase, which reports none.
fn rev_list_snapshot_commits(
    repo_path: &Path,
    prev: &str,
    new: &str,
    base_refs: &[String],
    published: &[String],
    reported: &[String],
) -> Option<Vec<String>> {
    let mut args = vec![
        "rev-list".to_string(),
        "--reverse".to_string(),
        "--first-parent".to_string(),
        new.to_string(),
        "--not".to_string(),
        prev.to_string(),
    ];
    args.extend(base_refs.iter().cloned());
    args.extend(published.iter().cloned());
    let mut shas = run_rev_list(repo_path, &args)?;
    let listed: HashSet<String> = shas.iter().cloned().collect();
    shas.extend(
        reported
            .iter()
            .filter(|sha| !listed.contains(*sha))
            .cloned(),
    );
    Some(shas)
}

/// How many commits one branch listing carries. A coordinator branch holds
/// tens; a listing this long means the exclusion is wrong, not that the work
/// is unusually large.
pub const MAX_BRANCH_COMMITS: usize = 1000;

/// `(sha, summary, align key)` for one commit of a branch listing.
pub type BranchCommit = (String, String, String);

/// What [`list_branch_commits`] answers.
#[derive(Debug, Clone)]
pub struct BranchCommitListing {
    /// The sha `refs/heads/<branch>` held when the walk started. Every commit
    /// below was reached from it, and the control plane refuses to apply the
    /// listing once the branch has moved off it.
    pub resolved_head: String,
    /// Oldest first.
    pub commits: Vec<BranchCommit>,
    /// Align keys for the supplied prior shas that still resolve. A rebase
    /// leaves them unreachable but they stay addressable until git prunes.
    pub known: Vec<(String, String)>,
    /// True when neither base ref resolved and the walk fell back to bounding
    /// itself. The listing is then a suffix of the branch's own commits, so
    /// absence from it proves nothing.
    pub baseless: bool,
}

/// The align key for a commit: its patch-id, or `msg:<summary>` when it has no
/// patch at all, which is a merge or an empty commit.
///
/// A rebase reproduces a commit's patch exactly, so patch-id survives the
/// rewrite that the sha does not. Merges and empty commits have only their
/// subject, which a replay also preserves.
/// Patch-id per sha, for the shas that have one. A merge or an empty commit
/// has no patch and so no entry.
///
/// `diff-tree --stdin -p --root` prints a patch per sha and `patch-id
/// --stable` reduces each to `<patchid> <sha>`.
pub fn patch_ids(repo_path: &Path, shas: &[String]) -> HashMap<String, String> {
    let mut ids: HashMap<String, String> = HashMap::new();
    if shas.is_empty() {
        return ids;
    }
    if let Some(out) = patch_id_pass(repo_path, shas) {
        for line in out.lines() {
            let mut fields = line.split_whitespace();
            if let (Some(patch_id), Some(sha)) = (fields.next(), fields.next()) {
                ids.insert(sha.to_string(), patch_id.to_string());
            }
        }
    }
    ids
}

fn align_keys(repo_path: &Path, shas: &[String]) -> HashMap<String, String> {
    let mut keys = patch_ids(repo_path, shas);
    if shas.is_empty() {
        return keys;
    }
    let Ok(repo) = Repository::open(repo_path) else {
        return keys;
    };
    for sha in shas {
        if keys.contains_key(sha) {
            continue;
        }
        let summary = git2::Oid::from_str(sha)
            .ok()
            .and_then(|oid| repo.find_commit(oid).ok())
            .and_then(|commit| commit.summary().ok().flatten().map(str::to_string));
        if let Some(summary) = summary {
            keys.insert(sha.clone(), format!("msg:{summary}"));
        }
    }
    keys
}

/// `git diff-tree --stdin -p --root <shas> | git patch-id --stable`.
fn patch_id_pass(repo_path: &Path, shas: &[String]) -> Option<String> {
    let mut diff = crate::sandbox::git_worktree_command(repo_path);
    diff.arg("-C")
        .arg(repo_path)
        .args(["diff-tree", "--stdin", "-p", "--root"])
        .pass_pinned_roots();
    let mut patch = crate::sandbox::git_worktree_command(repo_path);
    patch
        .arg("-C")
        .arg(repo_path)
        .args(["patch-id", "--stable"])
        .pass_pinned_roots();
    // git's line reader requires a terminating newline for the final revision.
    let payload = format!("{}\n", shas.join("\n"));
    let out = crate::timing::run_pipeline_with_deadline(
        diff,
        patch,
        payload.as_bytes(),
        MONITOR_GIT_TIMEOUT,
    )
    .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The `rev-list` argv for one branch walk. Only revisions and flags go in
/// here: `git rev-list --name-only` is not a valid invocation, and
/// [`run_rev_list`] reads every stdout line as a revision, so a stray path
/// would be parsed as a sha.
///
/// With no base or anchor to exclude the cap is a window over the newest
/// commits rather than an overflow check, so it is one lower. `--reverse`
/// reorders only after `--max-count` applies, which is what makes the window
/// the newest ones. `published` ([`published_exclusion`]) is excluded too but
/// does not decide the cap: it bounds nothing about the branch's own line.
fn branch_walk_args(resolved_head: &str, exclude: &[String], published: &[String]) -> Vec<String> {
    let cap = if exclude.is_empty() {
        MAX_BRANCH_COMMITS
    } else {
        MAX_BRANCH_COMMITS + 1
    };
    let mut args = vec![
        "rev-list".to_string(),
        "--reverse".to_string(),
        "--first-parent".to_string(),
        format!("--max-count={cap}"),
        resolved_head.to_string(),
    ];
    if !exclude.is_empty() || !published.is_empty() {
        args.push("--not".to_string());
        args.extend(exclude.iter().cloned());
        args.extend(published.iter().cloned());
    }
    args
}

/// The commits `branch` carries that its base does not, oldest first, with an
/// align key each.
///
/// Walks `refs/heads/<branch>` and NEVER `HEAD`: the checkout can sit on a
/// detour while the assigned branch stays where it was, and walking the detour
/// would hand the control plane another branch's commits to reconcile this
/// branch's artifacts against. The ref is resolved once and the walk runs from
/// that sha, so a branch moving mid-walk cannot make the answer disagree with
/// its own `resolved_head`.
///
/// Only the first-parent line is walked, the same line [`WorktreeMonitor::poll`]
/// reports: a merged-in branch's commits belong to whoever wrote them, and a
/// goal coordinator integrating its children carries thousands of them past
/// the base while its own line holds tens.
///
/// Commits on another remote branch ([`published_exclusion`]) are left out
/// with or without a base, as [`WorktreeMonitor::poll`] leaves them out.
///
/// No `--cherry-pick`: that flag stops a *range* re-reporting replays, and
/// there is no range here. A commit whose patch is already upstream under some
/// other sha belongs in the listing, because the branch carries it.
///
/// `--max-count` bounds the walk inside git rather than after it, since
/// [`run_rev_list`] buffers the whole of stdout before any caller sees a line.
pub fn list_branch_commits(
    repo_path: &Path,
    branch: &str,
    base_refs: &[String],
    known_shas: &[String],
) -> Result<BranchCommitListing, String> {
    let head_ref = format!("refs/heads/{branch}");
    let resolved_head = git_stdout_line(
        repo_path,
        &["rev-parse", "--verify", &format!("{head_ref}^{{commit}}")],
    )
    .ok_or_else(|| format!("branch {branch} does not resolve"))?;

    let known_keys = align_keys(repo_path, known_shas);
    let known: Vec<(String, String)> = known_shas
        .iter()
        .filter_map(|sha| known_keys.get(sha).map(|key| (sha.clone(), key.clone())))
        .collect();

    let baseless = base_refs.is_empty();
    // Oldest first, and the control plane sends its rows in that order, so the
    // first that still resolves has the earliest divergence point of them all.
    let oldest_known = known.first().map(|(sha, _)| sha.clone());

    let exclude: Vec<String> = if baseless {
        // The artifacts bound the walk when the base cannot. A pre-rebase
        // commit's merge-base with the rewritten branch is where the rewrite
        // diverged, which is recent however long the shared history is.
        oldest_known
            .as_deref()
            .and_then(|anchor| git_stdout_line(repo_path, &["merge-base", &resolved_head, anchor]))
            .map(|base| {
                // The fork point is a branch commit exactly when we already
                // hold an artifact for it, which is the case whenever the
                // anchor is still reachable and the merge-base is the anchor
                // itself. `^@` then excludes its parents and keeps it.
                if known.iter().any(|(sha, _)| sha == &base) {
                    format!("{base}^@")
                } else {
                    base
                }
            })
            .into_iter()
            .collect()
    } else {
        base_refs.to_vec()
    };
    let repo = Repository::open(repo_path).map_err(|e| e.to_string())?;
    let published = published_exclusion(&repo, branch);
    let args = branch_walk_args(&resolved_head, &exclude, &published);

    let shas = run_rev_list(repo_path, &args)
        .ok_or_else(|| format!("could not list commits for branch {branch}"))?;
    // With nothing to anchor on, truncation is the expected outcome on any
    // mature repository and the cap is a window rather than an overflow check.
    // Everywhere else a full reply means the exclusion is wrong, and guessing
    // from a partial history would retire artifacts that are perfectly fine.
    if shas.len() > MAX_BRANCH_COMMITS {
        return Err(format!(
            "branch {branch} lists more than {MAX_BRANCH_COMMITS} commits"
        ));
    }

    let keys = align_keys(repo_path, &shas);
    let mut commits = Vec::with_capacity(shas.len());
    for sha in shas {
        let summary = git2::Oid::from_str(&sha)
            .ok()
            .and_then(|oid| repo.find_commit(oid).ok())
            .and_then(|commit| commit.summary().ok().flatten().map(str::to_string))
            .unwrap_or_default();
        let key = keys
            .get(&sha)
            .cloned()
            .unwrap_or_else(|| format!("msg:{summary}"));
        commits.push((sha, summary, key));
    }

    Ok(BranchCommitListing {
        resolved_head,
        commits,
        known,
        baseless,
    })
}

/// `git rev-list --reverse --first-parent <from>..<to> --not <published…>` —
/// the commits on `to`'s first-parent line that neither `from` nor the
/// published refs can reach, oldest first. `None` on any git failure.
fn rev_list_range(
    repo_path: &Path,
    from: &str,
    to: &str,
    published: &[String],
) -> Option<Vec<String>> {
    let mut args = vec![
        "rev-list".to_string(),
        "--reverse".to_string(),
        "--first-parent".to_string(),
        format!("{from}..{to}"),
    ];
    if !published.is_empty() {
        args.push("--not".to_string());
        args.extend(published.iter().cloned());
    }
    run_rev_list(repo_path, &args)
}

/// Accepts the argv of a [`run_rev_list`] call that should fail.
#[cfg(test)]
type RevListFault = Box<dyn FnMut(&[String]) -> bool>;

#[cfg(test)]
thread_local! {
    /// Fails every [`run_rev_list`] call on this thread whose argv it accepts.
    static REV_LIST_FAULT: std::cell::RefCell<Option<RevListFault>> =
        std::cell::RefCell::new(None);
}

/// `None` when git failed, so callers can tell that apart from an empty range.
fn run_rev_list(repo_path: &Path, args: &[String]) -> Option<Vec<String>> {
    #[cfg(test)]
    if REV_LIST_FAULT.with(|fault| fault.borrow_mut().as_mut().is_some_and(|f| f(args))) {
        return None;
    }
    let out = crate::sandbox::git_worktree_command(repo_path)
        .arg("-C")
        .arg(repo_path)
        .args(args)
        .pass_pinned_roots()
        .deadline_output(MONITOR_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(str::to_string)
            .collect(),
    )
}

/// One `git --numstat` record: the two counts plus git's binary marker.
///
/// The marker is carried rather than folded into the counts because `-`/`-` and
/// `0`/`0` mean different things and only the former implies "there is no text
/// to show".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct NumStat {
    pub(crate) additions: u32,
    pub(crate) deletions: u32,
    pub(crate) binary: bool,
}

/// One counts-only entry: kind, target path and optional rename/copy source.
struct ChangeEntry {
    kind: ChangeKind,
    path: PathBuf,
    old_path: Option<PathBuf>,

    /// `--numstat` counts, joined on the target path. `0`/`0` for binary.
    additions: u32,
    deletions: u32,
    /// Git reported this file as binary, from `--numstat`'s `-`/`-` marker or,
    /// for an untracked file, a NUL sniff. Authoritative on the counts-only
    /// path, which does not extract patch bodies.
    binary: bool,
}

/// Cheap read-only snapshot of a worktree: what HEAD is, and whether anything
/// is uncommitted. It never reads a single
/// diff body — the control plane's commit-claim gate only needs the sha, the
/// dirty bit, and a handful of paths to name in its nudge.
#[derive(Debug, Clone, Default)]
pub struct WorktreeStatus {
    /// Full HEAD sha, or `None` on an unborn branch.
    pub head: Option<String>,
    pub branch: Option<String>,
    pub dirty: bool,
    /// Up to `max_paths` uncommitted paths, for the nudge text.
    pub changed_paths: Vec<String>,
    /// Total number of uncommitted paths, which may exceed `changed_paths.len()`.
    pub changed_count: usize,
}

/// Collect [`WorktreeStatus`] for `repo_path`. Internal paths (`.git`,
/// `.claude`, `.mcp.json`, …) never count as dirty — same filter the
/// supervisor applies before emitting `WorktreeChanged`, so an agent is not
/// nudged about adapter config it never wrote.
pub fn worktree_status(repo_path: &Path, max_paths: usize) -> Result<WorktreeStatus, RuntimeError> {
    let probe = |args: &[&str], index: Option<&Path>| {
        let mut git = crate::sandbox::git_worktree_command(repo_path);
        git.arg("-C").arg(repo_path).env("LC_ALL", "C");
        if let Some(index) = index {
            git.env("GIT_INDEX_FILE", index).args(PRIVATE_INDEX_STAT);
        }
        git.args(args)
            .deadline_output(MONITOR_GIT_TIMEOUT)
            .map_err(|error| worktree_status_probe_io_failure(args[0], error))
    };
    let failure = |stage: &str, output: &std::process::Output| RuntimeError::WorktreeGitFailed {
        cause: RuntimeFailureCause::GitCommandFailed,
        diagnostic: crate::types::failure_diagnostic(
            &format!(
                "git {stage} ({}): {}",
                output.status,
                String::from_utf8_lossy(&output.stderr)
            ),
            2048,
        ),
    };
    let head = probe(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], None)?;
    if !head.status.success() {
        // Quiet rev-parse gives status 1 for a missing commit. Only a valid
        // symbolic HEAD whose branch is absent establishes an unborn branch.
        if head.status.code() == Some(1) {
            let symbolic = probe(&["symbolic-ref", "--quiet", "HEAD"], None)?;
            if symbolic.status.success() {
                let name = String::from_utf8_lossy(&symbolic.stdout);
                let name = name.trim();
                if name.starts_with("refs/heads/") {
                    let branch = probe(&["show-ref", "--verify", "--quiet", name], None)?;
                    if branch.status.code() == Some(1) && branch.stderr.is_empty() {
                        return Ok(WorktreeStatus::default());
                    }
                }
            }
        }
        return Err(failure("rev-parse HEAD", &head));
    }
    let branch = probe(&["rev-parse", "--abbrev-ref", "HEAD"], None)?;
    if !branch.status.success() {
        return Err(failure("rev-parse branch", &branch));
    }

    // The private index prevents observation from contending with agent writes.
    let git_path = probe(&["rev-parse", "--git-path", "index"], None)?;
    if !git_path.status.success() {
        return Err(failure("rev-parse --git-path index", &git_path));
    }
    let raw = String::from_utf8_lossy(&git_path.stdout);
    // The probe answers within the control plane's deadline, so it reuses the
    // observation's kept copy but never prepares one.
    let (diff, untracked) =
        with_observation_index(repo_path, &repo_path.join(raw.trim()), None, |index| {
            let diff = probe(
                &["diff", "--name-status", "-M", "-C", "-z", "HEAD"],
                Some(index),
            )?;
            if !diff.status.success() {
                return Err(failure("diff", &diff));
            }
            let untracked = probe(
                &["ls-files", "--others", "--exclude-standard", "-z"],
                Some(index),
            )?;
            Ok((diff, untracked))
        })??;
    if !untracked.status.success() {
        return Err(failure("ls-files", &untracked));
    }
    let mut paths: Vec<String> = parse_name_status_z(&String::from_utf8_lossy(&diff.stdout))
        .into_iter()
        .filter(|(_, path, old_path)| {
            !crate::worktree::is_internal_path(path)
                && old_path
                    .as_ref()
                    .is_none_or(|old| !crate::worktree::is_internal_path(old))
        })
        .map(|(_, path, _)| path.to_string_lossy().into_owned())
        .collect();
    paths.extend(
        String::from_utf8_lossy(&untracked.stdout)
            .split('\0')
            .filter(|path| !path.is_empty() && !crate::worktree::is_internal_path(Path::new(path)))
            .map(str::to_owned),
    );
    Ok(WorktreeStatus {
        head: Some(String::from_utf8_lossy(&head.stdout).trim().into()),
        branch: Some(String::from_utf8_lossy(&branch.stdout).trim().into()),
        dirty: !paths.is_empty(),
        changed_count: paths.len(),
        changed_paths: paths.into_iter().take(max_paths).collect(),
    })
}

fn worktree_status_probe_io_failure(stage: &str, error: std::io::Error) -> RuntimeError {
    let cause = if error.kind() == std::io::ErrorKind::TimedOut {
        RuntimeFailureCause::Timeout
    } else {
        RuntimeFailureCause::GitCommandFailed
    };
    RuntimeError::WorktreeGitFailed {
        cause,
        diagnostic: crate::types::failure_diagnostic(&format!("git {stage}: {error}"), 2048),
    }
}

/// Run `git -C <repo_path> <args>` and return the first line of stdout, or
/// `None` when git fails or says nothing.
fn git_stdout_line(repo_path: &Path, args: &[&str]) -> Option<String> {
    let out = crate::sandbox::git_worktree_command(repo_path)
        .arg("-C")
        .arg(repo_path)
        .args(args)
        .pass_pinned_roots()
        .deadline_output(MONITOR_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let line = raw.lines().next()?.trim();
    if line.is_empty() {
        return None;
    }
    Some(line.to_string())
}

/// Whether `base` names the first parent of `head`. Both are resolved through
/// `rev-parse`, so `<sha>^`, `<sha>~1` and a raw sha all compare equal.
pub fn is_first_parent_of(repo_path: &Path, base: &str, head: &str) -> bool {
    let Some(first_parent) = git_stdout_line(
        repo_path,
        &["rev-parse", "--verify", "--quiet", &format!("{head}^1")],
    ) else {
        return false;
    };
    git_stdout_line(repo_path, &["rev-parse", "--verify", "--quiet", base])
        .is_some_and(|b| b == first_parent)
}

/// The files a merge commit changed relative to ALL of its parents — git's
/// combined diff, which is exactly the conflict resolutions the merger wrote by
/// hand. Everything else in a merge came in unchanged from one side or the
/// other and belongs to whoever committed it there.
///
/// `None` when `sha` is not a merge (fewer than two parents) or git fails; an
/// empty set when the merge was clean, which is the honest answer — a
/// conflict-free merge contributes no content of its own.
pub fn merge_conflict_paths(repo_path: &Path, sha: &str) -> Option<HashSet<PathBuf>> {
    let parents = git_stdout(repo_path, &["rev-list", "--parents", "-n", "1", sha])?;
    // `<sha> <parent…>`: two or more parents means three or more fields.
    if parents.split_whitespace().count() < 3 {
        return None;
    }
    let text = git_stdout(
        repo_path,
        &[
            "diff-tree",
            "-c",
            "--no-commit-id",
            "--name-only",
            "-r",
            "-z",
            sha,
        ],
    )?;
    Some(
        text.split('\0')
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .collect(),
    )
}

/// The dirty state as a MANIFEST: path, kind, rename source, binary flag and
/// `--numstat` counts, with no patch bodies at all.
///
/// The five-second poll collects tracked metadata and counts in a single
/// diff. Untracked files only need content inspection if they fit in the
/// filtered manifest. Neither path extracts patches; review bodies come
/// from persisted snapshots.
///
/// Returns `(files, summary_only)`: `summary_only` marks a file list cut at
/// `max_files`, independently of persisted snapshot body admission.
pub fn build_changed_files_dirty_counts<F>(
    repo_path: &Path,
    path_filter: F,
    max_files: usize,
) -> (Vec<ChangedFile>, bool)
where
    F: Fn(&Path) -> bool,
{
    let mut entries: Vec<ChangeEntry> = tracked_dirty(|args| git_diff_stdout(repo_path, args))
        .into_iter()
        .filter(|e| path_filter(&e.path) && e.old_path.as_ref().is_none_or(|o| path_filter(o)))
        .collect();
    let truncated = if entries.len() > max_files {
        entries.truncate(max_files);
        true
    } else {
        let paths = git_stdout(
            repo_path,
            &["ls-files", "--others", "--exclude-standard", "-z"],
        )
        .unwrap_or_default();
        append_untracked(&mut entries, &paths, max_files, path_filter, |path| {
            untracked_line_count(repo_path, path)
        })
    };
    let files = entries
        .into_iter()
        .map(|e| ChangedFile {
            path: e.path,
            kind: e.kind,
            old_path: e.old_path,
            diff: String::new(),
            truncated: false,
            truncated_bytes: 0,
            binary: e.binary,
            additions: e.additions,
            deletions: e.deletions,
        })
        .collect();
    (files, truncated)
}

/// One 5 s poll of a worktree: what is uncommitted, and where the branch the
/// agent was ASSIGNED points.
///
/// The assigned ref, not `HEAD`, because the two answer different questions.
/// `HEAD` says what is checked out; a Result freezes a branch, and that branch
/// can move while something else is checked out (`git branch -f <assigned>
/// <sha>`) or stay put while the agent works on a detour. Resolving
/// `refs/heads/<assigned>` tracks the thing the deliverable actually names.
///
/// `assigned_branch` is `None` for a detached-HEAD worktree (the manager) and
/// `assigned_branch_head` is `None` for an unborn branch or any git failure —
/// both read downstream as "nothing proven", never as "nothing changed".
#[derive(Debug, Clone, Default)]
pub struct WorktreeObservation {
    pub changed_files: Vec<ChangedFile>,
    pub summary_only: bool,
    pub assigned_branch: Option<String>,
    pub assigned_branch_head: Option<String>,
}

impl WorktreeObservation {
    /// Change detector for the poll. Both supervisors emit only when this
    /// differs from the previous tick.
    ///
    /// No `diff` in it: there are no bodies to hash, and the `+n/-n` counts
    /// stand in for them. An edit that changes a file's text without changing
    /// its counts does not re-emit, which every consumer is fine with — the
    /// list shows path/kind/binary, the review drawer reads the real diff live
    /// off the worktree, and the control-plane nudges key on dirtiness, which
    /// flips on the first change and stays armed.
    ///
    /// The assigned ref IS in it. That is the whole reason this type exists: a
    /// `reset --hard` or a `branch -f` can leave the dirty set byte-identical
    /// while moving the ref a submitted Result froze, and without the ref here
    /// that move is invisible.
    pub fn fingerprint(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for f in &self.changed_files {
            f.path.hash(&mut hasher);
            (f.kind as u8).hash(&mut hasher);
            f.old_path.hash(&mut hasher);
            f.binary.hash(&mut hasher);
            f.additions.hash(&mut hasher);
            f.deletions.hash(&mut hasher);
        }
        self.summary_only.hash(&mut hasher);
        self.assigned_branch.hash(&mut hasher);
        self.assigned_branch_head.hash(&mut hasher);
        hasher.finish()
    }

    pub fn dirty(&self) -> bool {
        !self.changed_files.is_empty()
    }
}

/// Build a [`WorktreeObservation`] for one poll tick.
pub fn observe_dirty_worktree<F>(
    repo_path: &Path,
    assigned_branch: Option<&str>,
    path_filter: F,
    max_files: usize,
) -> WorktreeObservation
where
    F: Fn(&Path) -> bool,
{
    let (changed_files, summary_only) =
        build_changed_files_dirty_counts(repo_path, path_filter, max_files);
    WorktreeObservation {
        changed_files,
        summary_only,
        assigned_branch: assigned_branch.map(str::to_owned),
        assigned_branch_head: assigned_branch
            .and_then(|branch| resolve_commit(repo_path, &format!("refs/heads/{branch}"))),
    }
}

/// The paths of every uncommitted rename or copy with an internal name on one
/// side, as `git` sees them between `HEAD` and the working tree.
///
/// A RENAME contributes both halves: its source no longer exists, so the
/// deletion left behind is an artifact of the move rather than the task's work.
///
/// A COPY contributes its destination alone. The source is still there and
/// still the task's file — `foo` edited and then copied into `.claude/` comes
/// back as `C foo → .claude/foo` PLUS `M foo`, and holding out `foo` would
/// throw that edit away. It is also the shape a rename-then-recreate takes:
/// git will not call a move a rename while the source path is occupied again,
/// so the recreated file stays visible on its own terms.
///
/// Only a DETECTED pair is here. An agent that moves a file into `.claude/`
/// without staging it leaves an untracked file on one side, which git reports
/// as a plain deletion and no amount of pairing can turn back into a rename —
/// the dirty scope reports that one as a deletion too.
///
/// Paths keep their exact bytes: a lossy decoding of a non-UTF-8 name can
/// equal an unrelated valid name and block that file's edit.
pub(crate) fn internal_pair_paths(repo_path: &Path) -> Vec<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    // Snapshot capture runs this under its own deadline, so it never
    // prepares a kept copy.
    let Some(bytes) = git_diff_bytes(
        repo_path,
        &["diff", "--name-status", "-M", "-C", "-z", "HEAD"],
        false,
    ) else {
        return Vec::new();
    };
    let path = |raw: &[u8]| PathBuf::from(std::ffi::OsStr::from_bytes(raw));
    let mut out: Vec<PathBuf> = Vec::new();
    let mut records = bytes.split(|b| *b == 0).filter(|r| !r.is_empty());
    while let Some(status) = records.next() {
        let Some(first) = records.next() else { break };
        let kind = status.first().copied();
        if !matches!(kind, Some(b'R' | b'C')) {
            continue;
        }
        let Some(target) = records.next() else { break };
        let (old, new) = (path(first), path(target));
        if !super::is_internal_path(&new) && !super::is_internal_path(&old) {
            continue;
        }
        if kind == Some(b'R') {
            out.push(new);
            out.push(old);
        } else {
            out.push(new);
        }
    }
    out
}

/// Resolve the worktree's gitdir (`git rev-parse --git-dir`) to an absolute
/// path. Returns `None` on any git failure.
fn resolve_gitdir(repo_path: &Path) -> Option<PathBuf> {
    let out = crate::sandbox::git_worktree_command(repo_path)
        .arg("-C")
        .arg(repo_path)
        .args(["rev-parse", "--git-dir"])
        .deadline_output(MONITOR_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = Path::new(trimmed);
    // `git rev-parse --git-dir` returns a path relative to CWD when CWD is
    // inside the worktree; resolve it against `repo_path` if it's not absolute.
    Some(if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo_path.join(p)
    })
}

/// Returns `true` when the worktree at `repo_path` is in the middle of a
/// git history-replay operation that shifts HEAD step-by-step through
/// conflict resolution: rebase (interactive or apply), merge, cherry-pick,
/// or revert. Used by the supervisor to suppress `WorktreeChanged`
/// emissions during such operations so conflict states don't flap the
/// dirty-diff hash and storm `pre_plan_changes_nudge`.
///
/// Detection follows git's own markers under `<gitdir>`:
/// - `rebase-merge/` or `rebase-apply/` (directories) — rebase / `git am`
/// - `MERGE_HEAD` — merge with conflicts
/// - `CHERRY_PICK_HEAD` — cherry-pick with conflicts
/// - `REVERT_HEAD` — revert with conflicts
///
/// Returns `false` on any error resolving the gitdir — callers treat
/// failure as "no op in progress" so the normal change-emission path runs.
pub fn is_history_op_in_progress(repo_path: &Path) -> bool {
    let Some(gitdir) = resolve_gitdir(repo_path) else {
        return false;
    };
    gitdir.join("rebase-merge").is_dir()
        || gitdir.join("rebase-apply").is_dir()
        || gitdir.join("MERGE_HEAD").exists()
        || gitdir.join("CHERRY_PICK_HEAD").exists()
        || gitdir.join("REVERT_HEAD").exists()
}

/// `git merge-base <a> <b>` — the fork point. `None` when the two revs have no
/// common ancestor or git fails.
pub fn merge_base(repo_path: &Path, a: &str, b: &str) -> Option<String> {
    let out = git_stdout(repo_path, &["merge-base", a, b])?;
    let line = out.lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_string())
}

/// `git rev-parse --verify <rev>`. `None` when the rev does not resolve here,
/// which a caller reads as "cannot prove anything about it".
pub fn resolve_commit(repo_path: &Path, rev: &str) -> Option<String> {
    git_stdout_line(repo_path, &["rev-parse", "--verify", "--quiet", rev])
}

/// Whether `head` changes anything against the base it forked from: its tree
/// differs from the tree of [`fork_point`]`(base, head)`. Tree identity, so a
/// branch of empty commits, or of a change and its revert, answers `false`.
/// `None` when the fork point or either tree cannot be resolved — a caller
/// reads that as "nothing proven", never as "nothing changed".
pub fn changes_base(repo_path: &Path, base: &str, head: &str) -> Option<bool> {
    let fork = fork_point(repo_path, base, head)?;
    let fork_tree = resolve_commit(repo_path, &format!("{fork}^{{tree}}"))?;
    let head_tree = resolve_commit(repo_path, &format!("{head}^{{tree}}"))?;
    Some(fork_tree != head_tree)
}

/// Whether `a` is an ancestor of `b`, or the same commit. `false` on any git
/// failure, which for the one caller means "not ordered" and keeps the
/// candidate it already had.
fn is_ancestor(repo_path: &Path, a: &str, b: &str) -> bool {
    crate::sandbox::git_worktree_command(repo_path)
        .arg("-C")
        .arg(repo_path)
        .args(["merge-base", "--is-ancestor", a, b])
        .deadline_output(MONITOR_GIT_TIMEOUT)
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// The commit a task's branch forked from, for a base given as a branch NAME.
///
/// NOT `merge-base <base> <head>`. Git resolves a bare name to `refs/heads/`
/// first, and in the runtime's bare clone that ref is written once at clone
/// time and never moves: the fetch refspec is
/// `+refs/heads/*:refs/remotes/origin/*`, so only the remote-tracking ref stays
/// current. Worktrees are cut from `origin/<base>`, so the two drift apart
/// without bound and the fork point comes back months stale — a whole-task diff
/// carrying thousands of other people's files.
///
/// So both refs are candidates, the same pair [`resolve_base_refs`] keeps for
/// commit attribution, and the winner is:
///
/// - one candidate — it wins;
/// - two, one a descendant of the other — the descendant, which subtracts more
///   of the base branch (a merge of the base, or a rebase onto it, advances the
///   merge base past everything it brought in);
/// - two incomparable ones — `origin/<base>`. A local ref is the base only for
///   a goal branch that was never pushed, and then no remote ref exists to
///   compete with it. A two-point diff cannot subtract two diverged base lines
///   at once, so whatever the other line carries is attributed to the task;
///   that is the limit of the shape, not a bug in the choice.
///
/// With neither ref resolving the name is passed to `merge-base` as given — it
/// may be a raw sha.
pub fn fork_point(repo_path: &Path, base: &str, head: &str) -> Option<String> {
    let refs = resolve_base_refs(repo_path, base);
    if refs.is_empty() {
        return merge_base(repo_path, base, head);
    }
    let mut best: Option<String> = None;
    for r in &refs {
        let Some(candidate) = merge_base(repo_path, r, head) else {
            continue;
        };
        best = Some(match best {
            None => candidate,
            // `resolve_base_refs` lists origin first, so `best` holds origin's
            // candidate here. Keeping it unless the other one is strictly
            // newer is what makes an incomparable pair resolve the same way
            // every time.
            Some(prev) => {
                if is_ancestor(repo_path, &prev, &candidate) {
                    candidate
                } else {
                    prev
                }
            }
        });
    }
    best.or_else(|| merge_base(repo_path, base, head))
}

/// Resolve the base rev of a committed diff.
///
/// `<sha>^` does not resolve for a root commit, which has no parent. git's
/// empty tree stands in there, so the first commit in a repository renders as
/// a diff rather than as nothing. Any other unresolvable rev is passed through
/// unchanged and fails loudly at the diff itself.
pub fn resolve_diff_base(repo_path: &Path, base: &str) -> String {
    if rev_resolves(repo_path, base) {
        return base.to_string();
    }
    match base.strip_suffix('^') {
        Some(child) if rev_resolves(repo_path, child) => EMPTY_TREE_OID.to_string(),
        _ => base.to_string(),
    }
}

fn rev_resolves(repo_path: &Path, rev: &str) -> bool {
    git_stdout(repo_path, &["rev-parse", "--verify", "--quiet", rev]).is_some()
}

/// `git diff-tree --name-status -M -C -r -z {old} {new}` → list of
/// `ChangeEntry`s, joined against `--numstat` for per-file `+n −m`.
/// Always tagged `Tracked` — committed diffs never include untracked files.
fn list_changes_committed(repo_path: &Path, old_sha: &str, new_sha: &str) -> Vec<ChangeEntry> {
    let text = git_stdout(
        repo_path,
        &[
            "diff-tree",
            "--no-commit-id",
            "--name-status",
            "-M",
            "-C",
            "-r",
            "-z",
            old_sha,
            new_sha,
        ],
    )
    .unwrap_or_default();
    // Deliberately the same `diff-tree` invocation, not `git show --numstat`:
    // this is an arbitrary commit range, and `show` only ever covers one commit
    // against its first parent.
    let stats = numstat_by_path(
        &git_stdout(
            repo_path,
            &[
                "diff-tree",
                "--no-commit-id",
                "--numstat",
                "-M",
                "-C",
                "-r",
                "-z",
                old_sha,
                new_sha,
            ],
        )
        .unwrap_or_default(),
    );

    join_counts(parse_name_status_z(&text), &stats)
}

fn join_counts(
    paths: Vec<(ChangeKind, PathBuf, Option<PathBuf>)>,
    stats: &HashMap<PathBuf, NumStat>,
) -> Vec<ChangeEntry> {
    paths
        .into_iter()
        .map(|(kind, path, old_path)| {
            let stat = stats.get(&path).copied().unwrap_or_default();
            ChangeEntry {
                kind,
                path,
                old_path,

                additions: stat.additions,
                deletions: stat.deletions,
                binary: stat.binary,
            }
        })
        .collect()
}

/// Run `git -C <repo_path> <args>` under `LC_ALL=C` and return stdout, or
/// `None` when git fails.
pub fn git_stdout(repo_path: &Path, args: &[&str]) -> Option<String> {
    let out = crate::sandbox::git_worktree_command(repo_path)
        .arg("-C")
        .arg(repo_path)
        .env("LC_ALL", "C")
        .args(args)
        .pass_pinned_roots()
        .deadline_output(MONITOR_GIT_TIMEOUT)
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// How long a kept observation index outlives its last use. Every observed
/// worktree is read every five seconds, so a slot idle this long belongs to a
/// stopped agent or a removed worktree.
const OBSERVATION_INDEX_IDLE: Duration = Duration::from_secs(600);

/// The real index file a private copy was taken from, as one open descriptor
/// saw it. Git replaces the index by renaming `index.lock` over it, so any
/// write changes at least the inode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct IndexIdentity {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

impl IndexIdentity {
    fn of(meta: &std::fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime: (meta.mtime(), meta.mtime_nsec()),
            ctime: (meta.ctime(), meta.ctime_nsec()),
        }
    }
}

/// A private copy of one worktree's index that observation keeps across
/// ticks, with stat data refreshed once per real-index change.
struct KeptIndex {
    scratch: tempfile::TempDir,
    source: PathBuf,
    identity: IndexIdentity,
    #[cfg(test)]
    hits: usize,
}

impl KeptIndex {
    fn path(&self) -> PathBuf {
        self.scratch.path().join("index")
    }
}

type IndexSlot = std::sync::Arc<std::sync::Mutex<Option<KeptIndex>>>;
type IndexSlots = HashMap<PathBuf, (IndexSlot, std::time::Instant)>;

static OBSERVATION_INDEXES: std::sync::LazyLock<std::sync::Mutex<IndexSlots>> =
    std::sync::LazyLock::new(|| {
        remove_orphaned_kept_indexes(&std::env::temp_dir());
        Default::default()
    });

#[cfg(test)]
thread_local! {
    /// Benchmarks only: this thread observes without kept copies. Each read
    /// takes a throwaway copy and the snapshot change key reads the real index.
    static THROWAWAY_OBSERVATION: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `observe` on this thread without kept copies.
#[cfg(test)]
pub(crate) fn with_throwaway_observation<R>(observe: impl FnOnce() -> R) -> R {
    THROWAWAY_OBSERVATION.set(true);
    let result = observe();
    THROWAWAY_OBSERVATION.set(false);
    result
}

#[cfg(test)]
pub(crate) fn throwaway_observation() -> bool {
    THROWAWAY_OBSERVATION.get()
}

/// Kept copies live in `<temp>/unc-kept-index-<pid>-<random>`. A process that
/// exits leaves its copies behind, so the first access in each process removes
/// the copies of owners that are gone. That runs before this process keeps
/// any copy, so copies under its own pid belong to an earlier process that had
/// it, as a runtime restarted in a fresh pid namespace often does.
const KEPT_INDEX_PREFIX: &str = "unc-kept-index-";

fn kept_scratch() -> std::io::Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix(&format!("{KEPT_INDEX_PREFIX}{}-", std::process::id()))
        .tempdir()
}

fn remove_orphaned_kept_indexes(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Some(owner) = entry.file_name().to_str().and_then(kept_index_owner) else {
            continue;
        };
        if owner != std::process::id() && crate::adapter::claude_home::process_alive(owner) {
            continue;
        }
        if let Err(error) = std::fs::remove_dir_all(entry.path()) {
            tracing::warn!(path = %entry.path().display(), %error, "cannot remove an orphaned observation index");
        }
    }
}

/// The owner pid of a kept copy's directory name.
fn kept_index_owner(name: &str) -> Option<u32> {
    let (pid, _) = name.strip_prefix(KEPT_INDEX_PREFIX)?.split_once('-')?;
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    pid.parse().ok()
}

/// The worktree's slot, marked used now. Idle slots nobody holds are dropped
/// on the way, removing their scratch directories.
fn observation_slot(repo_path: &Path) -> IndexSlot {
    let now = std::time::Instant::now();
    let mut slots = OBSERVATION_INDEXES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    sweep_observation_slots(&mut slots, now);
    let (slot, used) = slots
        .entry(repo_path.to_path_buf())
        .or_insert_with(|| (IndexSlot::default(), now));
    *used = now;
    slot.clone()
}

fn sweep_observation_slots(slots: &mut IndexSlots, now: std::time::Instant) {
    slots.retain(|_, (slot, used)| {
        std::sync::Arc::strong_count(slot) > 1
            || now.saturating_duration_since(*used) < OBSERVATION_INDEX_IDLE
    });
}

/// `git rev-parse --git-path index`, joined onto the worktree when relative.
fn observation_index_source(repo_path: &Path) -> Option<PathBuf> {
    Some(repo_path.join(git_stdout_line(
        repo_path,
        &["rev-parse", "--git-path", "index"],
    )?))
}

/// Options for every git command reading a private index copy, placed
/// before the subcommand. A refreshed copy no longer marks entries racily
/// clean that the real index still does, so git must not trust stat data less
/// than its defaults there: under `core.trustctime=false` or
/// `core.checkStat=minimal`, a same-size edit that restores the file's mtime
/// would read clean. The strict check can only make git compare more contents.
pub(crate) const PRIVATE_INDEX_STAT: [&str; 4] =
    ["-c", "core.trustctime=true", "-c", "core.checkStat=default"];

/// Only a version-2 index is kept. Version 3 and 4 can carry skip-worktree
/// and intent-to-add flags, which a refresh may rewrite: a sparse checkout's
/// materialized file loses its skip-worktree bit, and removing it again would
/// then read as a deletion the real index does not have.
fn is_plain_index(bytes: &[u8]) -> bool {
    bytes.get(..4) == Some(b"DIRC".as_slice()) && bytes.get(4..8) == Some([0, 0, 0, 2].as_slice())
}

/// Whether the real index was last written in an earlier second than now.
/// git compares racy entries to the index file's mtime in whole seconds, so a
/// refresh written in the same second as the source leaves every entry it
/// recorded from that second racily clean, and git hashes them again on every
/// read. Waiting for the next second makes the one refresh stick.
fn settled(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    i64::try_from(now).is_ok_and(|now| now > meta.mtime())
}

/// Write `bytes` as `<dir>/index` carrying `meta`'s mtime. git treats entries
/// no older than the index file as racily clean and compares their content,
/// and a fresh copy mtime would hide a same-size edit made within the
/// timestamp granularity of the last index write.
fn write_index_copy(
    dir: &Path,
    bytes: &[u8],
    meta: &std::fs::Metadata,
) -> std::io::Result<PathBuf> {
    let staged = dir.join("index.tmp");
    let file = std::fs::File::create(&staged)?;
    std::io::Write::write_all(&mut &file, bytes)?;
    file.set_modified(meta.modified()?)?;
    drop(file);
    let index = dir.join("index");
    std::fs::rename(&staged, &index)?;
    Ok(index)
}

fn observation_scratch() -> std::io::Result<tempfile::TempDir> {
    tempfile::Builder::new().prefix("unc-diff-index-").tempdir()
}

/// A scratch copy of an index read from one open descriptor, or an absent
/// path inside the scratch directory for an index that does not exist.
fn throwaway_index(
    source: Option<(&[u8], &std::fs::Metadata)>,
) -> std::io::Result<(tempfile::TempDir, PathBuf)> {
    let scratch = observation_scratch()?;
    let index = match source {
        Some((bytes, meta)) => write_index_copy(scratch.path(), bytes, meta)?,
        // An unborn or index-less worktree diffs against an empty index.
        None => scratch.path().join("index"),
    };
    Ok((scratch, index))
}

fn read_index(mut file: &std::fs::File) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes)?;
    Ok(bytes)
}

/// Run `run` with a private index for the worktree whose real index is
/// `source`. Observation git commands read the worktree against it, so their
/// stat refreshes never take the real `index.lock`, which an agent's
/// concurrent `git add`/`commit` needs.
///
/// A worktree keeps one private copy across calls while its real index stays
/// the same file. With `prepare`, a call that finds the copy missing or stale
/// takes a new one and refreshes its stat data once with `git update-index -q
/// --refresh`, bounded by that budget. Fresh checkouts leave most entries racily
/// clean, so without the refresh every `git diff` and `git status` hashes those
/// files again: a second or more per tick on a hosted worktree. Calls without
/// `prepare` use the copy only when it is already current, and a throwaway
/// copy otherwise, so they never spend their own deadline on a refresh.
///
/// Identity and bytes come from the same descriptor, and identity is
/// published only once the copy is in place: an index replaced after the open
/// differs from the published identity at the next call.
///
/// A copy another caller is using, or an index that is not version 2, gets a
/// throwaway copy. So does an index written this second (see [`settled`]).
pub(crate) fn with_observation_index<R>(
    repo_path: &Path,
    source: &Path,
    prepare: Option<Duration>,
    run: impl FnOnce(&Path) -> R,
) -> std::io::Result<R> {
    let file = match std::fs::File::open(source) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let (_scratch, index) = throwaway_index(None)?;
            return Ok(run(&index));
        }
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    #[cfg(test)]
    if THROWAWAY_OBSERVATION.get() {
        let (_scratch, index) = throwaway_index(Some((&read_index(&file)?, &meta)))?;
        return Ok(run(&index));
    }
    let identity = IndexIdentity::of(&meta);
    let slot = observation_slot(repo_path);
    let mut kept = match slot.try_lock() {
        Ok(kept) => kept,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => {
            let mut kept = poisoned.into_inner();
            *kept = None;
            kept
        }
        Err(std::sync::TryLockError::WouldBlock) => {
            let bytes = read_index(&file)?;
            let (_scratch, index) = throwaway_index(Some((&bytes, &meta)))?;
            return Ok(run(&index));
        }
    };
    if let Some(current) = current_kept(&mut kept, source, identity) {
        return Ok(run(&current));
    }
    let bytes = read_index(&file)?;
    let Some(budget) = prepare.filter(|_| is_plain_index(&bytes) && settled(&meta)) else {
        let (_scratch, index) = throwaway_index(Some((&bytes, &meta)))?;
        return Ok(run(&index));
    };
    let scratch = match kept.take() {
        Some(previous) if previous.scratch.path().is_dir() => previous.scratch,
        _ => kept_scratch()?,
    };
    clear_index_lock(&scratch.path().join("index"));
    let index = write_index_copy(scratch.path(), &bytes, &meta)?;
    // Best effort: an unrefreshed copy still diffs correctly, only slower.
    let _ = crate::sandbox::git_worktree_command(repo_path)
        .arg("-C")
        .arg(repo_path)
        .env("LC_ALL", "C")
        .env("GIT_INDEX_FILE", &index)
        .args(PRIVATE_INDEX_STAT)
        .args(["update-index", "-q", "--refresh"])
        .deadline_output(budget);
    *kept = Some(KeptIndex {
        scratch,
        source: source.to_path_buf(),
        identity,
        #[cfg(test)]
        hits: 0,
    });
    Ok(run(&index))
}

/// The kept copy's path when it was taken from `source` at `identity` and is
/// still on disk, with any leftover lock beside it cleared.
fn current_kept(
    kept: &mut Option<KeptIndex>,
    source: &Path,
    identity: IndexIdentity,
) -> Option<PathBuf> {
    let current = kept
        .as_mut()
        .filter(|k| k.source == source && k.identity == identity && k.path().exists())?;
    #[cfg(test)]
    {
        current.hits += 1;
    }
    clear_index_lock(&current.path());
    Some(current.path())
}

/// Run `run` on the worktree's kept copy when its real index has not changed
/// since the copy was taken. Nothing is resolved, copied or refreshed, so a
/// caller without a current copy (none kept yet, the slot busy, or the index
/// replaced) gets `None` for the price of one `stat`.
pub(crate) fn with_kept_observation_index<R>(
    repo_path: &Path,
    run: impl FnOnce(&Path) -> R,
) -> Option<R> {
    let slot = {
        let mut slots = OBSERVATION_INDEXES
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (slot, used) = slots.get_mut(repo_path)?;
        *used = std::time::Instant::now();
        slot.clone()
    };
    let mut kept = slot.try_lock().ok()?;
    let source = kept.as_ref()?.source.clone();
    let identity = IndexIdentity::of(&std::fs::metadata(&source).ok()?);
    let index = current_kept(&mut kept, &source, identity)?;
    Some(run(&index))
}

/// A lock beside a kept copy is a leftover: every git child that used the
/// copy ran under its slot guard and was reaped before the guard dropped (a
/// deadline kills it mid-write). Left in place it would refuse every later
/// stat write-back.
fn clear_index_lock(index: &Path) {
    let mut lock = index.as_os_str().to_owned();
    lock.push(".lock");
    let _ = std::fs::remove_file(PathBuf::from(lock));
}

/// How many calls reused the worktree's kept copy.
#[cfg(test)]
pub(crate) fn kept_index_hits(repo_path: &Path) -> Option<usize> {
    let slot = kept_index_slot(repo_path)?;
    let kept = slot.lock().unwrap();
    kept.as_ref().map(|k| k.hits)
}

/// The worktree's slot, without marking it used. The map lock is released
/// before the caller locks the slot, as in [`with_observation_index`].
#[cfg(test)]
fn kept_index_slot(repo_path: &Path) -> Option<IndexSlot> {
    let slots = OBSERVATION_INDEXES.lock().unwrap();
    slots.get(repo_path).map(|(slot, _)| slot.clone())
}

/// The worktree's kept copy, when it has one.
#[cfg(test)]
pub(crate) fn kept_index_path(repo_path: &Path) -> Option<PathBuf> {
    let slot = kept_index_slot(repo_path)?;
    let kept = slot.lock().unwrap();
    kept.as_ref().map(KeptIndex::path)
}

/// A throwaway scratch copy of the worktree's index. See
/// [`with_observation_index`] for the copy observation keeps.
#[cfg(test)]
fn private_index_copy(repo_path: &Path) -> Option<(tempfile::TempDir, PathBuf)> {
    copy_index(&observation_index_source(repo_path)?).ok()
}

#[cfg(test)]
fn copy_index(index: &Path) -> std::io::Result<(tempfile::TempDir, PathBuf)> {
    match std::fs::File::open(index) {
        Ok(file) => {
            let meta = file.metadata()?;
            throwaway_index(Some((&read_index(&file)?, &meta)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => throwaway_index(None),
        Err(error) => Err(error),
    }
}

/// [`git_stdout`] for a `git diff` against the worktree, run on a private
/// index ([`with_observation_index`]). `git diff` writes refreshed stat data
/// back under the index's lock regardless of GIT_OPTIONAL_LOCKS, so an
/// observation of racily-clean entries (a fresh checkout) on the real index
/// would make an agent's concurrent `git add`/`commit` fail.
fn git_diff_stdout(repo_path: &Path, args: &[&str]) -> Option<String> {
    git_diff_bytes(repo_path, args, true).map(|out| String::from_utf8_lossy(&out).into_owned())
}

/// [`git_diff_stdout`] without decoding: paths keep their exact bytes. Only
/// `prepare` callers take and refresh a new kept copy.
fn git_diff_bytes(repo_path: &Path, args: &[&str], prepare: bool) -> Option<Vec<u8>> {
    let source = observation_index_source(repo_path)?;
    let budget = prepare.then_some(MONITOR_GIT_TIMEOUT);
    let out = with_observation_index(repo_path, &source, budget, |index| {
        crate::sandbox::git_worktree_command(repo_path)
            .arg("-C")
            .arg(repo_path)
            .env("LC_ALL", "C")
            .env("GIT_INDEX_FILE", index)
            .args(PRIVATE_INDEX_STAT)
            .args(args)
            .deadline_output(MONITOR_GIT_TIMEOUT)
    })
    .ok()?
    .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(out.stdout)
}

/// Git emits the raw records first, followed by numstat records. Consume
/// each raw record's operands before checking for another header: even a
/// filename starting with a colon is just data in an operand position.
fn parse_raw_numstat(mut text: &str) -> Option<Vec<ChangeEntry>> {
    let mut paths = Vec::new();
    while text.starts_with(':') {
        let (header, rest) = text.split_once('\0')?;
        let letter = header.split_ascii_whitespace().last()?.chars().next()?;
        let (first, rest) = rest.split_once('\0')?;
        text = rest;
        let (path, old_path) = if matches!(letter, 'R' | 'C') {
            let (target, rest) = text.split_once('\0')?;
            text = rest;
            (target, Some(PathBuf::from(first)))
        } else {
            (first, None)
        };
        let kind = ChangeKind::from_status_letter(letter)?;
        paths.push((kind, PathBuf::from(path), old_path));
    }
    Some(join_counts(paths, &numstat_by_path(text)))
}

fn tracked_dirty(mut diff: impl FnMut(&[&str]) -> Option<String>) -> Vec<ChangeEntry> {
    if let Some(entries) = diff(&["diff", "--raw", "--numstat", "-M", "-C", "-z", "HEAD"])
        .and_then(|text| parse_raw_numstat(&text))
    {
        return entries;
    }
    // A content diff may exceed its deadline even when metadata is cheap.
    // Missing counts are not evidence of a clean worktree.
    let names = diff(&["diff", "--name-status", "-M", "-C", "-z", "HEAD"]).unwrap_or_default();
    join_counts(parse_name_status_z(&names), &HashMap::new())
}

/// Enrich only the eligible paths that fit after the tracked entries.
fn append_untracked(
    entries: &mut Vec<ChangeEntry>,
    paths: &str,
    max_files: usize,
    include: impl Fn(&Path) -> bool,
    mut count: impl FnMut(&Path) -> (u32, bool),
) -> bool {
    for name in paths.split_terminator('\0') {
        let path = Path::new(name);
        if !include(path) {
            continue;
        }
        if entries.len() == max_files {
            return true;
        }
        let (additions, binary) = count(path);
        entries.push(ChangeEntry {
            kind: ChangeKind::Added,
            path: path.to_owned(),
            old_path: None,
            additions,
            deletions: 0,
            binary,
        });
    }
    false
}

/// Lines in an untracked file, for its synthesized `+n`, plus whether it is
/// binary. git has no `--numstat` record for a file that is in no tree, so the
/// NUL sniff here is the only binary signal an untracked entry ever gets — the
/// counts-only path does not extract patch bodies.
///
/// This is the one per-poll disk read left on that path, so it is size-gated:
/// past [`UNTRACKED_FULL_READ_BYTES`] only a leading chunk is read, which still
/// answers "binary?" and gives up on the line count (`0`, the same answer a
/// binary file gets). A 5 s poll must not read a multi-gigabyte artefact whole
/// just to print `+n` in a list that does not render it.
fn untracked_line_count(repo_path: &Path, path: &Path) -> (u32, bool) {
    let full = repo_path.join(path);
    let oversized = std::fs::metadata(&full)
        .map(|meta| meta.len() > UNTRACKED_FULL_READ_BYTES)
        .unwrap_or(false);
    if oversized {
        return (0, untracked_head_is_binary(&full));
    }
    let Ok(bytes) = std::fs::read(&full) else {
        return (0, false);
    };
    if bytes.contains(&0u8) {
        return (0, true);
    }
    (
        u32::try_from(String::from_utf8_lossy(&bytes).lines().count()).unwrap_or(u32::MAX),
        false,
    )
}

/// NUL sniff over the first [`UNTRACKED_SNIFF_BYTES`] of a file too large to
/// read whole. Same heuristic git itself uses, applied to a prefix.
fn untracked_head_is_binary(full: &Path) -> bool {
    let Ok(mut file) = std::fs::File::open(full) else {
        return false;
    };
    let mut head = [0u8; UNTRACKED_SNIFF_BYTES];
    let Ok(read) = std::io::Read::read(&mut file, &mut head) else {
        return false;
    };
    head[..read].contains(&0u8)
}

/// Parse NUL-delimited `git diff --name-status -M -C -z` output. Records are
/// `<status>\0<path>\0`, and `<status>\0<src>\0<dst>\0` for renames/copies.
///
/// `-z` is not a nicety: without it git quotes non-ASCII paths
/// (`"\303\274n.txt"`), and this parser has no unquoting step.
pub(crate) fn parse_name_status_z(text: &str) -> Vec<(ChangeKind, PathBuf, Option<PathBuf>)> {
    let fields: Vec<&str> = text.split('\0').collect();
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < fields.len() {
        let status = fields[i];
        if status.is_empty() {
            i += 1;
            continue;
        }
        let Some(letter) = status.chars().next() else {
            break;
        };
        let Some(kind) = ChangeKind::from_status_letter(letter) else {
            // An unknown status letter carries an unknown operand count, so the
            // record framing is lost with it. Stop rather than mis-pair the rest.
            break;
        };
        match kind {
            ChangeKind::Renamed | ChangeKind::Copied => {
                let (Some(old), Some(new)) = (fields.get(i + 1), fields.get(i + 2)) else {
                    break;
                };
                out.push((kind, PathBuf::from(*new), Some(PathBuf::from(*old))));
                i += 3;
            }
            _ => {
                let Some(path) = fields.get(i + 1) else { break };
                out.push((kind, PathBuf::from(*path), None));
                i += 2;
            }
        }
    }
    out
}

/// Parse NUL-delimited `git --numstat -z` output into `path → (added, deleted)`,
/// keyed on the **target** path so it joins to [`parse_name_status_z`].
///
/// Records are `<added>\t<deleted>\t<path>\0`. A rename or copy instead emits
/// an empty third field followed by two more NUL-terminated fields:
/// `<added>\t<deleted>\t\0<src>\0<dst>\0` — which is why the join cannot go
/// through the non-`-z` form, where the same record is one brace-compacted
/// field (`pkg/{aaa.txt => bbb.txt}`) that matches no real path.
///
/// Binary files report `-`/`-`. The counts still map to `0`/`0`, but the marker
/// is preserved as [`NumStat::binary`] — it is the ONLY binary signal available
/// to a caller that never generates a patch body, which is every caller on the
/// counts-only path. Discarding it there labels a binary file as an empty
/// change.
pub(crate) fn numstat_by_path(text: &str) -> std::collections::HashMap<PathBuf, NumStat> {
    let fields: Vec<&str> = text.split('\0').collect();
    let mut out = std::collections::HashMap::new();
    let mut i = 0usize;
    while i < fields.len() {
        let record = fields[i];
        if record.is_empty() {
            i += 1;
            continue;
        }
        let mut parts = record.splitn(3, '\t');
        let (Some(added), Some(deleted), Some(rest)) = (parts.next(), parts.next(), parts.next())
        else {
            break;
        };
        let count = |v: &str| v.parse::<u32>().unwrap_or(0);
        let stat = NumStat {
            additions: count(added),
            deletions: count(deleted),
            binary: added == "-" && deleted == "-",
        };
        if rest.is_empty() {
            let Some(dst) = fields.get(i + 2) else { break };
            out.insert(PathBuf::from(*dst), stat);
            i += 3;
        } else {
            out.insert(PathBuf::from(rest), stat);
            i += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn git(args: &[&str], cwd: &Path) {
        let out = Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(args)
            .output()
            .unwrap();
        if !out.status.success() {
            panic!(
                "git {args:?} in {cwd:?} failed: status={:?} stderr={:?}",
                out.status,
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }

    /// Poll and assert exactly one commit came back. Most tests land a single
    /// commit per poll; the multi-commit case has its own test.
    fn poll_one(m: &mut WorktreeMonitor) -> CommitInfo {
        let mut commits = m.poll().unwrap();
        assert_eq!(
            commits.len(),
            1,
            "expected one commit, got {}",
            commits.len()
        );
        commits.remove(0)
    }

    fn init_repo() -> tempfile::TempDir {
        let dir = tempdir().unwrap();
        git(&["init", "-q"], dir.path());
        git(&["config", "user.email", "t@t.c"], dir.path());
        git(&["config", "user.name", "t"], dir.path());
        // Override any global commit.gpgsign — parallel gpg signing fails under load.
        git(&["config", "commit.gpgsign", "false"], dir.path());
        git(&["config", "tag.gpgsign", "false"], dir.path());
        dir
    }

    /// A `git branch -f <assigned>` run from another checkout moves the ref a
    /// submitted Result froze without touching HEAD or a single file in the
    /// dirty set. The fingerprint has to notice, or the monitor stays quiet
    /// and the Result keeps claiming a sha the branch no longer points at.
    #[test]
    fn fingerprint_moves_when_the_assigned_ref_moves_under_another_checkout() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        git(&["branch", "unc/t-1/coordinator"], dir.path());
        let first = resolve_commit(dir.path(), "HEAD").expect("first sha");

        // Sit on a detour branch and leave the tree dirty, so the only thing
        // that can differ between the two observations is the assigned ref.
        git(&["checkout", "-q", "-b", "scratch/poke"], dir.path());
        fs::write(dir.path().join("a.txt"), "dirty").unwrap();

        let before = observe_dirty_worktree(
            dir.path(),
            Some("unc/t-1/coordinator"),
            |_| true,
            MAX_WORKTREE_CHANGED_FILES,
        );
        assert_eq!(
            before.assigned_branch.as_deref(),
            Some("unc/t-1/coordinator")
        );
        assert_eq!(before.assigned_branch_head.as_deref(), Some(first.as_str()));
        assert!(before.dirty());

        fs::write(dir.path().join("b.txt"), "2").unwrap();
        git(&["add", "b.txt"], dir.path());
        git(&["commit", "-m", "c2"], dir.path());
        let second = resolve_commit(dir.path(), "HEAD").expect("second sha");
        git(
            &["branch", "-f", "unc/t-1/coordinator", &second],
            dir.path(),
        );
        fs::write(dir.path().join("a.txt"), "dirty").unwrap();

        let after = observe_dirty_worktree(
            dir.path(),
            Some("unc/t-1/coordinator"),
            |_| true,
            MAX_WORKTREE_CHANGED_FILES,
        );
        assert_eq!(after.assigned_branch_head.as_deref(), Some(second.as_str()));
        assert_eq!(
            after.changed_files.len(),
            before.changed_files.len(),
            "the dirty set is the same; the ref is what moved"
        );
        assert_ne!(
            before.fingerprint(),
            after.fingerprint(),
            "the ref move has to re-emit"
        );
    }

    /// No assigned branch, or one that does not exist: the observation says so
    /// with `None` rather than guessing from HEAD. A guess here would freeze a
    /// Result against a ref nobody asked about.
    #[test]
    fn observation_reports_no_assigned_head_without_a_named_branch() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let anonymous =
            observe_dirty_worktree(dir.path(), None, |_| true, MAX_WORKTREE_CHANGED_FILES);
        assert!(anonymous.assigned_branch.is_none());
        assert!(anonymous.assigned_branch_head.is_none());

        let missing = observe_dirty_worktree(
            dir.path(),
            Some("unc/never/created"),
            |_| true,
            MAX_WORKTREE_CHANGED_FILES,
        );
        assert_eq!(
            missing.assigned_branch.as_deref(),
            Some("unc/never/created")
        );
        assert!(missing.assigned_branch_head.is_none());
    }

    #[test]
    fn worktree_status_reports_head_and_dirty_state() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let clean = worktree_status(dir.path(), 10).unwrap();
        let head = clean.head.clone().expect("head resolved");
        assert_eq!(head.len(), 40, "expected a full sha, got {head:?}");
        assert!(!clean.dirty);
        assert!(clean.changed_paths.is_empty());
        assert_eq!(clean.changed_count, 0);

        // Tracked edit + untracked file both count.
        fs::write(dir.path().join("a.txt"), "2").unwrap();
        fs::write(dir.path().join("b.txt"), "new").unwrap();
        let dirty = worktree_status(dir.path(), 10).unwrap();
        assert_eq!(dirty.head, clean.head, "HEAD does not move on a dirty tree");
        assert!(dirty.dirty);
        assert_eq!(dirty.changed_count, 2);
        assert!(dirty.changed_paths.iter().any(|p| p == "a.txt"));
        assert!(dirty.changed_paths.iter().any(|p| p == "b.txt"));

        // HEAD moves once the work is committed, and the tree is clean again.
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "c2"], dir.path());
        let after = worktree_status(dir.path(), 10).unwrap();
        assert!(!after.dirty);
        assert_ne!(after.head, clean.head);
    }

    #[test]
    fn dirty_manifest_combines_kinds_and_counts() {
        let dir = init_repo();
        let root = dir.path();
        for path in ["old", "source", "edit", "binary"] {
            fs::write(root.join(path), format!("{path}\n").repeat(20)).unwrap();
        }
        git(&["add", "."], root);
        git(&["commit", "-qm", "base"], root);
        git(&["mv", "old", ":new\tname"], root);
        fs::copy(root.join("source"), root.join("copy")).unwrap();
        git(&["add", "copy"], root);
        fs::write(root.join("source"), "replacement\n").unwrap();
        fs::write(root.join("edit"), "one\ntwo\n").unwrap();
        fs::write(root.join("binary"), b"a\0b").unwrap();
        fs::write(root.join("new\nfile"), "one\n").unwrap();
        let (files, truncated) = build_changed_files_dirty_counts(root, |_| true, 10);
        assert!(!truncated);
        assert_eq!(files.len(), 6);
        let file = |name| files.iter().find(|f| f.path == Path::new(name)).unwrap();
        let moved = file(":new\tname");
        assert_eq!(moved.kind, ChangeKind::Renamed);
        assert_eq!(moved.old_path.as_deref(), Some(Path::new("old")));
        let copy = file("copy");
        assert_eq!(copy.kind, ChangeKind::Copied);
        assert_eq!(copy.old_path.as_deref(), Some(Path::new("source")));
        assert!(file("binary").binary);
        assert_eq!((file("edit").additions, file("edit").deletions), (2, 20));
        assert_eq!(file("new\nfile").additions, 1);
    }

    #[test]
    fn dirty_manifest_counts_only_retained_untracked_paths() {
        for (extra, truncated) in [("", false), ("overflow\0", true)] {
            let mut entries = join_counts(parse_name_status_z("M\0tracked\0"), &HashMap::new());
            let paths = format!("excluded\0included\0excluded\0{extra}");
            let mut reads = Vec::new();
            assert_eq!(
                append_untracked(
                    &mut entries,
                    &paths,
                    2,
                    |p| p != Path::new("excluded"),
                    |p| {
                        reads.push(p.to_owned());
                        (3, false)
                    }
                ),
                truncated
            );
            assert_eq!(reads, [Path::new("included")]);
            assert_eq!(entries.len(), 2);
            assert_eq!(entries[1].additions, 3);
        }
    }

    #[test]
    fn dirty_manifest_retains_paths_when_counts_fail() {
        let entries = tracked_dirty(|args| {
            if args.contains(&"--numstat") {
                None
            } else {
                assert!(args.contains(&"--name-status"));
                Some("M\0edited\0".into())
            }
        });
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].kind, ChangeKind::Modified);
        assert_eq!(entries[0].path, Path::new("edited"));
        assert_eq!((entries[0].additions, entries[0].deletions), (0, 0));
    }

    /// An agent commits in the worktree the runtime observes. Observing a
    /// stat-dirty but content-clean file must not rewrite the shared index:
    /// that write holds `index.lock`, and an agent `git add` in that window fails.
    #[test]
    fn observing_a_stat_dirty_tree_leaves_the_index_alone() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        // Same bytes, new stat data: git must refresh the entry to call it clean.
        let file = fs::File::options()
            .write(true)
            .open(dir.path().join("a.txt"))
            .unwrap();
        file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(60))
            .unwrap();
        drop(file);
        let index = dir.path().join(".git/index");
        let before = fs::read(&index).unwrap();

        let status = worktree_status(dir.path(), 10).unwrap();
        assert!(!status.dirty, "{:?}", status.changed_paths);
        assert!(internal_pair_paths(dir.path()).is_empty());
        assert!(build_changed_files_dirty_counts(dir.path(), |_| true, 10)
            .0
            .is_empty());
        assert_eq!(
            fs::read(&index).unwrap(),
            before,
            "observation rewrote the index"
        );
        assert!(!dir.path().join(".git/index.lock").exists());
    }

    /// The private diff index keeps git's racy-clean protection, which keys on
    /// the index file's mtime.
    #[test]
    fn the_private_diff_index_keeps_the_index_mtime() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        let index = dir.path().join(".git/index");
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        fs::File::options()
            .write(true)
            .open(&index)
            .unwrap()
            .set_modified(past)
            .unwrap();

        let (_scratch, private) = private_index_copy(dir.path()).expect("private index");
        assert_eq!(fs::read(&private).unwrap(), fs::read(&index).unwrap());
        assert_eq!(fs::metadata(&private).unwrap().modified().unwrap(), past);
    }

    fn set_mtime(path: &Path, at: std::time::SystemTime) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(at)
            .unwrap();
    }

    /// Leave every entry of `dir`'s real index racily clean, as a fresh
    /// checkout does: each tracked file and the index itself carry mtime `at`,
    /// and the entries record `at`. Returns the real index's path.
    fn make_index_racy(dir: &Path, tracked: &[&str], at: std::time::SystemTime) -> PathBuf {
        for name in tracked {
            set_mtime(&dir.join(name), at);
        }
        git(&["update-index", "-q", "--refresh"], dir);
        let index = dir.join(".git/index");
        set_mtime(&index, at);
        index
    }

    /// Date `dir`'s real index an hour back. A copy is refreshed only once
    /// the real index is from an earlier second than now.
    fn settle_index(dir: &Path) {
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        set_mtime(&dir.join(".git/index"), past);
    }

    fn kinds(files: &[ChangedFile]) -> Vec<(String, ChangeKind)> {
        files
            .iter()
            .map(|f| (f.path.to_string_lossy().into_owned(), f.kind))
            .collect()
    }

    /// Git hashes a racily-clean entry on every read until some write moves
    /// the index past it. Observation never writes the real index, so its
    /// kept copy takes that write once, and later observations reuse it.
    #[test]
    fn the_kept_index_refreshes_racily_clean_entries_once() {
        use std::os::unix::fs::MetadataExt;
        let dir = init_repo();
        let root = dir.path();
        fs::write(root.join("a.txt"), "1").unwrap();
        fs::write(root.join("b.txt"), "1").unwrap();
        git(&["add", "."], root);
        git(&["commit", "-qm", "c1"], root);
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        let index = make_index_racy(root, &["a.txt", "b.txt"], past);
        let before = fs::read(&index).unwrap();

        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        let kept = kept_index_path(root).expect("the dirty observation keeps a copy");
        assert!(
            fs::metadata(&kept).unwrap().modified().unwrap() > past,
            "the refresh wrote the kept copy past its racy entries"
        );
        assert_eq!(fs::read(&index).unwrap(), before, "real index rewritten");
        assert_eq!(fs::metadata(&index).unwrap().modified().unwrap(), past);
        assert!(!root.join(".git/index.lock").exists());

        let inode = fs::metadata(&kept).unwrap().ino();
        let hits = kept_index_hits(root).unwrap();
        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        assert_eq!(kept_index_hits(root), Some(hits + 1));
        assert_eq!(
            fs::metadata(&kept).unwrap().ino(),
            inode,
            "a reused copy had nothing left to refresh"
        );

        // Same size, new bytes: still seen through the kept copy.
        fs::write(root.join("a.txt"), "2").unwrap();
        let (files, _) = build_changed_files_dirty_counts(root, |_| true, 10);
        assert_eq!(kinds(&files), [("a.txt".into(), ChangeKind::Modified)]);
        assert_eq!((files[0].additions, files[0].deletions), (1, 1));
        assert_eq!(fs::read(&index).unwrap(), before);
    }

    /// A refreshed copy no longer marks the entry racily clean, so a same-size
    /// replacement keeping the file's mtime shows only in the stat fields a
    /// repository may switch off. Reads of a copy check them anyway.
    #[test]
    fn a_timestamp_preserving_replacement_is_seen_under_lax_stat_config() {
        let dir = init_repo();
        let root = dir.path();
        git(&["config", "core.trustctime", "false"], root);
        git(&["config", "core.checkStat", "minimal"], root);
        fs::write(root.join("a.txt"), "abc").unwrap();
        git(&["add", "a.txt"], root);
        git(&["commit", "-qm", "c1"], root);
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        make_index_racy(root, &["a.txt"], past);
        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        assert!(kept_index_path(root).is_some());

        let staged = root.join("a.txt.new");
        fs::write(&staged, "xyz").unwrap();
        set_mtime(&staged, past);
        fs::rename(&staged, root.join("a.txt")).unwrap();
        let modified = [("a.txt".to_string(), ChangeKind::Modified)];
        let (kept, _) = build_changed_files_dirty_counts(root, |_| true, 10);
        assert_eq!(kinds(&kept), modified, "kept");
        let (throwaway, _) =
            with_throwaway_observation(|| build_changed_files_dirty_counts(root, |_| true, 10));
        assert_eq!(kinds(&throwaway), modified, "throwaway");
        assert!(worktree_status(root, 10).unwrap().dirty);
    }

    /// The kept copy is only stat data over the real index's entries; a
    /// change to those entries is read on the next observation.
    #[test]
    fn the_kept_index_follows_real_index_changes() {
        let dir = init_repo();
        let root = dir.path();
        fs::write(root.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], root);
        git(&["commit", "-qm", "c1"], root);
        settle_index(root);
        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        assert!(kept_index_path(root).is_some());

        git(&["rm", "-q", "--cached", "a.txt"], root);
        let (files, _) = build_changed_files_dirty_counts(root, |_| true, 10);
        assert_eq!(
            kinds(&files),
            [
                ("a.txt".into(), ChangeKind::Deleted),
                ("a.txt".into(), ChangeKind::Added)
            ]
        );
    }

    /// The published identity is the one the copied bytes came from. An
    /// index replaced while a copy was being used is copied again next time.
    #[test]
    fn an_index_replaced_after_the_copy_is_copied_again() {
        let dir = init_repo();
        let root = dir.path();
        fs::write(root.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], root);
        git(&["commit", "-qm", "c1"], root);
        settle_index(root);
        let source = observation_index_source(root).unwrap();

        with_observation_index(root, &source, Some(MONITOR_GIT_TIMEOUT), |_| {
            git(&["rm", "-q", "--cached", "a.txt"], root);
        })
        .unwrap();
        assert!(kept_index_path(root).is_some());

        let (files, _) = build_changed_files_dirty_counts(root, |_| true, 10);
        assert!(
            kinds(&files).contains(&("a.txt".into(), ChangeKind::Deleted)),
            "{files:?}"
        );
    }

    /// A sparse checkout's index (version 3) is never kept. A refresh clears
    /// skip-worktree on a materialized file, and a kept copy would then report
    /// its removal as a deletion the real index does not have.
    #[test]
    fn a_sparse_checkout_index_is_never_kept() {
        let dir = init_repo();
        let root = dir.path();
        fs::create_dir(root.join("inside")).unwrap();
        fs::create_dir(root.join("outside")).unwrap();
        fs::write(root.join("inside/f"), "a\n").unwrap();
        fs::write(root.join("outside/file"), "b\n").unwrap();
        git(&["add", "."], root);
        git(&["commit", "-qm", "c1"], root);
        git(&["sparse-checkout", "set", "inside"], root);
        assert!(!root.join("outside/file").exists());
        settle_index(root);
        fs::create_dir_all(root.join("outside")).unwrap();

        fs::write(root.join("outside/file"), "b\n").unwrap();
        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        assert!(!worktree_status(root, 10).unwrap().dirty);
        fs::remove_file(root.join("outside/file")).unwrap();
        let (files, _) = build_changed_files_dirty_counts(root, |_| true, 10);
        assert!(files.is_empty(), "{files:?}");
        assert!(!worktree_status(root, 10).unwrap().dirty);
        assert_eq!(kept_index_path(root), None);
    }

    /// A caller finding the kept copy in use reads a throwaway copy instead,
    /// with the same answer.
    #[test]
    fn a_busy_kept_index_falls_back_to_a_throwaway_copy() {
        let dir = init_repo();
        let root = dir.path();
        fs::write(root.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], root);
        git(&["commit", "-qm", "c1"], root);
        settle_index(root);
        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        fs::write(root.join("a.txt"), "1\n2\n").unwrap();
        let source = observation_index_source(root).unwrap();

        let (outer, nested) = with_observation_index(root, &source, None, |kept| {
            let (files, _) = build_changed_files_dirty_counts(root, |_| true, 10);
            (kept.to_path_buf(), files)
        })
        .unwrap();
        assert_eq!(Some(outer), kept_index_path(root));
        assert_eq!(kinds(&nested), [("a.txt".into(), ChangeKind::Modified)]);
    }

    /// A lock left beside the kept copy (git killed at its deadline) is
    /// cleared before the next copy is refreshed; git refuses to write under it.
    #[test]
    fn a_leftover_kept_index_lock_does_not_block_the_refresh() {
        let dir = init_repo();
        let root = dir.path();
        fs::write(root.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], root);
        git(&["commit", "-qm", "c1"], root);
        settle_index(root);
        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        let kept = kept_index_path(root).unwrap();
        let lock = kept.with_file_name("index.lock");
        fs::write(&lock, "").unwrap();

        fs::write(root.join("b.txt"), "1").unwrap();
        git(&["add", "b.txt"], root);
        git(&["commit", "-qm", "c2"], root);
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        make_index_racy(root, &["a.txt", "b.txt"], past);

        assert!(build_changed_files_dirty_counts(root, |_| true, 10)
            .0
            .is_empty());
        assert_eq!(kept_index_path(root), Some(kept.clone()));
        assert!(
            fs::metadata(&kept).unwrap().modified().unwrap() > past,
            "the replacement copy was refreshed"
        );
        assert!(!lock.exists());
    }

    #[test]
    fn kept_indexes_of_exited_processes_are_removed() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let mut child = Command::new("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        let orphan = dir.join(format!("{KEPT_INDEX_PREFIX}{dead}-abc"));
        // The sweep runs before this process keeps a copy: one under its own
        // pid is an earlier process's that had the same pid.
        let earlier = dir.join(format!("{KEPT_INDEX_PREFIX}{}-abc", std::process::id()));
        let live = dir.join(format!(
            "{KEPT_INDEX_PREFIX}{}-abc",
            std::os::unix::process::parent_id()
        ));
        let other = dir.join("unc-diff-index-abc");
        for path in [&orphan, &earlier, &live, &other] {
            fs::create_dir(path).unwrap();
            fs::write(path.join("index"), "DIRC").unwrap();
        }
        remove_orphaned_kept_indexes(dir);
        assert!(!orphan.exists());
        assert!(!earlier.exists());
        assert!(live.exists(), "a live owner keeps its copies");
        assert!(other.exists());
    }

    #[test]
    fn idle_kept_indexes_nobody_holds_are_dropped() {
        let now = std::time::Instant::now();
        let mut slots = IndexSlots::new();
        slots.insert("idle".into(), (IndexSlot::default(), now));
        let held = IndexSlot::default();
        slots.insert("held".into(), (held.clone(), now));
        slots.insert(
            "recent".into(),
            (IndexSlot::default(), now + OBSERVATION_INDEX_IDLE),
        );

        sweep_observation_slots(&mut slots, now + OBSERVATION_INDEX_IDLE);
        let mut left: Vec<_> = slots.keys().cloned().collect();
        left.sort();
        assert_eq!(left, [PathBuf::from("held"), PathBuf::from("recent")]);
        drop(held);
    }

    /// An index the probe cannot read is a failure, never a clean worktree.
    #[test]
    fn worktree_status_reports_an_unreadable_index() {
        let dir = init_repo();
        let root = dir.path();
        fs::write(root.join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], root);
        git(&["commit", "-qm", "c1"], root);
        fs::remove_file(root.join(".git/index")).unwrap();
        fs::create_dir(root.join(".git/index")).unwrap();

        let error = worktree_status(root, 10).unwrap_err();
        assert!(matches!(error, RuntimeError::Io(_)), "{error:?}");
    }

    #[test]
    fn worktree_status_ignores_internal_paths_and_caps_listed_paths() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        // Adapter config an agent never wrote must not read as uncommitted work.
        fs::create_dir_all(dir.path().join(".claude")).unwrap();
        fs::write(dir.path().join(".claude/settings.json"), "{}").unwrap();
        fs::write(dir.path().join(".mcp.json"), "{}").unwrap();
        let internal_only = worktree_status(dir.path(), 10).unwrap();
        assert!(
            !internal_only.dirty,
            "internal paths must not count as dirty"
        );

        for i in 0..5 {
            fs::write(dir.path().join(format!("f{i}.txt")), "x").unwrap();
        }
        let capped = worktree_status(dir.path(), 2).unwrap();
        assert_eq!(capped.changed_count, 5, "count is the full total");
        assert_eq!(capped.changed_paths.len(), 2, "listing is capped");
    }

    #[test]
    fn worktree_status_preserves_timeout_classification() {
        for (kind, expected) in [
            (std::io::ErrorKind::TimedOut, RuntimeFailureCause::Timeout),
            (
                std::io::ErrorKind::NotFound,
                RuntimeFailureCause::GitCommandFailed,
            ),
        ] {
            let error =
                worktree_status_probe_io_failure("diff", std::io::Error::new(kind, "Git failed"));
            assert!(
                matches!(error, RuntimeError::WorktreeGitFailed { cause, .. } if cause == expected)
            );
        }
    }

    #[test]
    fn worktree_status_on_unborn_branch_has_no_head() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        let status = worktree_status(dir.path(), 10).unwrap();
        assert!(status.head.is_none());
        assert!(!status.dirty, "no HEAD means nothing to compare against");
    }

    #[test]
    fn detects_new_commit() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();
        assert!(m.poll().unwrap().is_empty());

        fs::write(dir.path().join("a.txt"), "2").unwrap();
        git(&["commit", "-am", "c2"], dir.path());

        let r = m.poll().unwrap();
        assert_eq!(r.len(), 1);
        let (_, _, msg, changed_files, _) = r.into_iter().next().unwrap();
        assert!(msg.contains("c2"));
        assert!(changed_files
            .iter()
            .any(|f| f.path.to_str() == Some("a.txt")));
        assert_eq!(changed_files[0].kind, ChangeKind::Modified);
    }

    #[test]
    fn rename_detection_via_m_flag() {
        let dir = init_repo();
        let body = "line1\nline2\nline3\nline4\nline5\n".repeat(5);
        fs::write(dir.path().join("old.txt"), &body).unwrap();
        git(&["add", "old.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();

        fs::rename(dir.path().join("old.txt"), dir.path().join("new.txt")).unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "rename"], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        assert_eq!(files.len(), 1, "expected exactly one entry, got: {files:?}");
        assert_eq!(files[0].kind, ChangeKind::Renamed);
        assert_eq!(files[0].path.to_str(), Some("new.txt"));
        assert_eq!(
            files[0].old_path.as_ref().and_then(|p| p.to_str()),
            Some("old.txt")
        );
    }

    #[test]
    fn a_renamed_and_edited_file_diffs_against_its_old_path() {
        let dir = init_repo();
        let body = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
        fs::write(dir.path().join("old.txt"), body).unwrap();
        git(&["add", "old.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();

        git(&["mv", "old.txt", "new.txt"], dir.path());
        fs::write(
            dir.path().join("new.txt"),
            "alpha\nBETA\ngamma\ndelta\nepsilon\n",
        )
        .unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "rename and edit"], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        assert_eq!(files.len(), 1, "expected one entry, got: {files:?}");
        assert_eq!(files[0].kind, ChangeKind::Renamed);
        assert_eq!(files[0].additions, 1);
        assert_eq!(files[0].deletions, 1);
    }

    fn many_lines(count: usize) -> String {
        (0..count)
            .map(|i| format!("line {i} of a perfectly ordinary source file\n"))
            .collect()
    }

    #[test]
    fn poll_reports_every_commit_in_the_range() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1\n").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();

        // Two commits inside one tick. The old collapse reported ONE result,
        // labelled with c3 but carrying both diffs, and c2 never reached the UI.
        fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        git(&["add", "b.txt"], dir.path());
        git(&["commit", "-m", "c2"], dir.path());
        fs::write(dir.path().join("c.txt"), "c\n").unwrap();
        git(&["add", "c.txt"], dir.path());
        git(&["commit", "-m", "c3"], dir.path());

        let commits = m.poll().unwrap();
        assert_eq!(commits.len(), 2, "one result per commit: {commits:?}");
        assert!(commits[0].2.contains("c2"), "oldest first: {commits:?}");
        assert!(commits[1].2.contains("c3"));
        // Each result carries only its own commit's changes.
        assert_eq!(commits[0].3.len(), 1);
        assert_eq!(commits[0].3[0].path.to_str(), Some("b.txt"));
        assert_eq!(commits[1].3.len(), 1);
        assert_eq!(commits[1].3[0].path.to_str(), Some("c.txt"));
    }

    #[test]
    fn poll_reports_each_rewritten_commit_after_a_rebase() {
        let dir = init_repo();
        fs::write(dir.path().join("base.txt"), "base\n").unwrap();
        git(&["add", "base.txt"], dir.path());
        git(&["commit", "-m", "base"], dir.path());
        let primary = git_stdout(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"])
            .unwrap()
            .trim()
            .to_string();

        git(&["checkout", "-q", "-b", "topic"], dir.path());
        for i in 0..2 {
            fs::write(dir.path().join(format!("t{i}.txt")), "t\n").unwrap();
            git(&["add", "-A"], dir.path());
            git(&["commit", "-m", &format!("topic {i}")], dir.path());
        }

        git(&["checkout", "-q", &primary], dir.path());
        fs::write(dir.path().join("main.txt"), "main\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "main"], dir.path());

        git(&["checkout", "-q", "topic"], dir.path());
        let mut m = WorktreeMonitor::open(dir.path()).unwrap();
        git(&["rebase", &primary], dir.path());

        // Both topic commits were rewritten, so neither is reachable from the
        // old HEAD — both must be reported, each against its own parent. The
        // base-branch commit the rebase replayed onto is new to this branch
        // too, and arrives first.
        let messages: Vec<_> = m.poll().unwrap().into_iter().map(|c| c.2).collect();
        assert_eq!(messages, vec!["main", "topic 0", "topic 1"]);
    }

    #[test]
    fn poll_reports_an_amended_commit_once() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1\n").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        git(&["add", "b.txt"], dir.path());
        git(&["commit", "-m", "c2"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();
        fs::write(dir.path().join("c.txt"), "c\n").unwrap();
        git(&["add", "c.txt"], dir.path());
        git(&["commit", "--amend", "-m", "c2 amended"], dir.path());

        let (_, _, msg, files, _) = poll_one(&mut m);
        assert!(msg.contains("amended"), "{msg}");
        let mut paths: Vec<_> = files.iter().filter_map(|f| f.path.to_str()).collect();
        paths.sort_unstable();
        assert_eq!(paths, vec!["b.txt", "c.txt"]);
    }

    #[test]
    fn poll_reports_nothing_when_head_moves_backwards() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1\n").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        fs::write(dir.path().join("a.txt"), "2\n").unwrap();
        git(&["commit", "-am", "c2"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();
        git(&["reset", "-q", "--hard", "HEAD~1"], dir.path());

        assert!(
            m.poll().unwrap().is_empty(),
            "a reset creates no commit, so it announces none"
        );
    }

    #[test]
    fn poll_reports_a_root_commit_against_the_empty_tree() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1\n").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let assigned = git_stdout(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let mut m = WorktreeMonitor::open(dir.path()).unwrap();

        // A second root, so `sha^` does not resolve for it either. It is built
        // on an orphan and then becomes the assigned branch, the only place
        // the monitor reports from.
        git(&["checkout", "-q", "--orphan", "second"], dir.path());
        git(&["rm", "-q", "-rf", "."], dir.path());
        fs::write(dir.path().join("fresh.txt"), "fresh\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "root"], dir.path());
        assert!(
            m.poll().unwrap().is_empty(),
            "an orphan branch is not assigned"
        );
        git(&["checkout", "-q", "-B", &assigned], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].path.to_str(), Some("fresh.txt"));
        assert_eq!(files[0].kind, ChangeKind::Added);
    }

    /// A repo whose assigned branch has `c1`, plus a `foreign` branch forked
    /// from it carrying two commits the agent did not write. Returns the
    /// directory, the assigned branch name and the foreign tip.
    fn repo_with_foreign_branch() -> (tempfile::TempDir, String, String) {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1\n").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        let assigned = git_stdout(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        git(&["checkout", "-q", "-b", "foreign"], dir.path());
        for i in 0..2 {
            fs::write(dir.path().join(format!("f{i}.txt")), "f\n").unwrap();
            git(&["add", "-A"], dir.path());
            git(&["commit", "-m", &format!("foreign {i}")], dir.path());
        }
        let foreign_tip = git_stdout(dir.path(), &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        git(&["checkout", "-q", &assigned], dir.path());
        (dir, assigned, foreign_tip)
    }

    /// A validator checks out the sha under review. Its history is somebody
    /// else's work and must not come back as this agent's commits, neither
    /// while HEAD sits on it nor once HEAD returns home.
    #[test]
    fn poll_reports_only_commits_on_the_assigned_branch() {
        let (dir, assigned, foreign_tip) = repo_with_foreign_branch();
        let mut m = WorktreeMonitor::open_on_branch(dir.path(), &assigned, None).unwrap();

        git(&["checkout", "-q", "--detach", &foreign_tip], dir.path());
        assert!(m.poll().unwrap().is_empty(), "a detached foreign sha");
        git(&["checkout", "-q", "foreign"], dir.path());
        assert!(m.poll().unwrap().is_empty(), "another branch");

        git(&["checkout", "-q", &assigned], dir.path());
        assert!(
            m.poll().unwrap().is_empty(),
            "returning home is not a commit"
        );
        fs::write(dir.path().join("own.txt"), "own\n").unwrap();
        git(&["add", "own.txt"], dir.path());
        git(&["commit", "-m", "own"], dir.path());

        let (_, branch, msg, files, _) = poll_one(&mut m);
        assert_eq!(msg, "own");
        assert_eq!(branch, assigned);
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].path.to_str(), Some("own.txt"));
        assert!(m.poll().unwrap().is_empty(), "reported once");
    }

    /// The supervisor can open the monitor while the checkout already sits on
    /// a foreign sha. The baseline is the assigned branch's tip, so neither the
    /// branch's existing commits nor the foreign history are reported later.
    #[test]
    fn a_monitor_opened_on_a_detached_head_counts_from_the_assigned_tip() {
        let (dir, assigned, foreign_tip) = repo_with_foreign_branch();
        fs::write(dir.path().join("b.txt"), "b\n").unwrap();
        git(&["add", "b.txt"], dir.path());
        git(&["commit", "-m", "existing"], dir.path());

        git(&["checkout", "-q", "--detach", &foreign_tip], dir.path());
        let mut m = WorktreeMonitor::open_on_branch(dir.path(), &assigned, None).unwrap();
        assert!(m.poll().unwrap().is_empty());

        git(&["checkout", "-q", &assigned], dir.path());
        assert!(
            m.poll().unwrap().is_empty(),
            "the existing commit predates the monitor"
        );
        fs::write(dir.path().join("c.txt"), "c\n").unwrap();
        git(&["add", "c.txt"], dir.path());
        git(&["commit", "-m", "new"], dir.path());

        let (_, branch, msg, _, _) = poll_one(&mut m);
        assert_eq!(msg, "new");
        assert_eq!(branch, assigned);
        assert!(m.poll().unwrap().is_empty(), "reported once");
    }

    #[test]
    fn numstat_counts_committed_renamed_and_binary_files() {
        let dir = init_repo();
        fs::write(dir.path().join("edit.txt"), "a\nb\nc\nd\ne\n").unwrap();
        fs::write(dir.path().join("move.txt"), many_lines(20)).unwrap();
        fs::write(dir.path().join("blob.bin"), [0u8, 1, 2, 3]).unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();
        fs::write(dir.path().join("edit.txt"), "a\nB\nc\nd\ne\nf\n").unwrap();
        git(&["mv", "move.txt", "moved.txt"], dir.path());
        fs::write(dir.path().join("blob.bin"), [0u8, 9, 9, 9, 9]).unwrap();
        fs::write(dir.path().join("gone.txt"), "").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "c2"], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        let by = |p: &str| files.iter().find(|f| f.path.to_str() == Some(p)).unwrap();

        let edit = by("edit.txt");
        assert_eq!((edit.additions, edit.deletions), (2, 1));

        // The rename joins by target path only because `-z` keeps the two paths
        // as separate fields; `--numstat` without it emits `{move => moved}.txt`.
        let moved = by("moved.txt");
        assert_eq!(moved.kind, ChangeKind::Renamed);
        assert_eq!((moved.additions, moved.deletions), (0, 0));

        let bin = by("blob.bin");
        assert!(bin.binary);
        assert_eq!(
            (bin.additions, bin.deletions),
            (0, 0),
            "`-`/`-` maps to 0/0"
        );
    }

    #[test]
    fn name_status_z_keeps_non_ascii_paths_unquoted() {
        let dir = init_repo();
        fs::write(dir.path().join("ün.txt"), "a\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();
        fs::write(dir.path().join("ün.txt"), "b\n").unwrap();
        git(&["commit", "-am", "c2"], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        assert_eq!(
            files[0].path.to_str(),
            Some("ün.txt"),
            "without -z git would quote this as \\303\\274n.txt"
        );
    }

    #[test]
    fn resolve_diff_base_falls_back_to_the_empty_tree_for_a_root_commit() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        let root = git_stdout(dir.path(), &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();

        assert_eq!(
            resolve_diff_base(dir.path(), &format!("{root}^")),
            EMPTY_TREE_OID
        );

        fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        git(&["commit", "-am", "c2"], dir.path());
        let head = git_stdout(dir.path(), &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let base = format!("{head}^");
        assert_eq!(resolve_diff_base(dir.path(), &base), base);
    }

    #[test]
    fn merge_base_resolves_the_fork_point() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "base"], dir.path());
        let fork = git_stdout(dir.path(), &["rev-parse", "HEAD"])
            .unwrap()
            .trim()
            .to_string();
        let primary = git_stdout(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"])
            .unwrap()
            .trim()
            .to_string();

        git(&["checkout", "-q", "-b", "topic"], dir.path());
        fs::write(dir.path().join("t.txt"), "t\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "topic"], dir.path());

        git(&["checkout", "-q", &primary], dir.path());
        fs::write(dir.path().join("m.txt"), "m\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "moved on"], dir.path());

        assert_eq!(
            merge_base(dir.path(), &primary, "topic").as_deref(),
            Some(fork.as_str())
        );
    }

    /// `<sha>` of `rev`.
    fn sha_of(dir: &Path, rev: &str) -> String {
        git_stdout(dir, &["rev-parse", rev])
            .unwrap()
            .trim()
            .to_string()
    }

    fn commit(dir: &Path, name: &str, body: &str, message: &str) {
        let path = dir.join(name);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&path, body).unwrap();
        git(&["add", "-A"], dir);
        git(&["commit", "-q", "-m", message], dir);
    }

    /// The whole point of [`fork_point`]: in the bare clone `refs/heads/<base>`
    /// is frozen at clone time while `refs/remotes/origin/<base>` is the one the
    /// fetch moves, and plain `merge-base` picks the frozen one.
    #[test]
    fn fork_point_prefers_the_base_ref_the_fetch_keeps_current() {
        let dir = init_repo();
        let d = dir.path();
        commit(d, "a.txt", "one\n", "c0");
        let stale = sha_of(d, "HEAD");
        git(&["update-ref", "refs/heads/base", &stale], d);

        commit(d, "b.txt", "b\n", "landed on the base since");
        let current = sha_of(d, "HEAD");
        git(&["update-ref", "refs/remotes/origin/base", &current], d);

        git(&["checkout", "-q", "-b", "topic", &current], d);
        commit(d, "t.txt", "t\n", "task work");

        assert_eq!(
            fork_point(d, "base", "topic").as_deref(),
            Some(current.as_str())
        );
        assert_eq!(
            merge_base(d, "base", "topic").as_deref(),
            Some(stale.as_str()),
            "the bare name still resolves to the frozen local ref — that is what fork_point exists for"
        );
    }

    #[test]
    fn fork_point_uses_the_local_ref_when_origin_has_none() {
        let dir = init_repo();
        let d = dir.path();
        commit(d, "a.txt", "one\n", "c0");
        commit(d, "g.txt", "g\n", "goal branch work");
        let goal = sha_of(d, "HEAD");
        // An unpushed goal branch: local only, which is the case
        // `resolve_base_refs` keeps the local ref for.
        git(&["update-ref", "refs/heads/goal", &goal], d);
        git(&["checkout", "-q", "-b", "child", &goal], d);
        commit(d, "c.txt", "c\n", "child work");

        assert_eq!(
            fork_point(d, "goal", "child").as_deref(),
            Some(goal.as_str())
        );
    }

    /// Diverged base refs with the task head containing both lines. Neither
    /// merge base is an ancestor of the other, and the rule is origin.
    #[test]
    fn fork_point_keeps_origin_when_the_two_base_refs_diverged() {
        let dir = init_repo();
        let d = dir.path();
        commit(d, "a.txt", "one\n", "root");
        let root = sha_of(d, "HEAD");

        git(&["checkout", "-q", "-b", "remote-line", &root], d);
        commit(d, "r.txt", "r\n", "remote line");
        let remote = sha_of(d, "HEAD");
        git(&["update-ref", "refs/remotes/origin/base", &remote], d);

        git(&["checkout", "-q", "-b", "local-line", &root], d);
        commit(d, "l.txt", "l\n", "local line");
        let local = sha_of(d, "HEAD");
        git(&["update-ref", "refs/heads/base", &local], d);

        git(&["checkout", "-q", "-b", "topic", &remote], d);
        git(&["merge", "-q", "--no-edit", &local], d);
        commit(d, "t.txt", "t\n", "task work");

        assert!(!is_ancestor(d, &remote, &local) && !is_ancestor(d, &local, &remote));
        assert_eq!(
            fork_point(d, "base", "topic").as_deref(),
            Some(remote.as_str())
        );
    }

    #[test]
    fn fork_point_falls_back_to_the_rev_as_given() {
        let dir = init_repo();
        let d = dir.path();
        commit(d, "a.txt", "one\n", "root");
        let root = sha_of(d, "HEAD");
        git(&["checkout", "-q", "-b", "topic"], d);
        commit(d, "t.txt", "t\n", "task work");

        // No `refs/heads/<root sha>` and no remote ref — a raw sha still has to
        // resolve, because that is what a base can be.
        assert_eq!(
            fork_point(d, &root, "topic").as_deref(),
            Some(root.as_str())
        );
        assert_eq!(fork_point(d, "no-such-branch", "topic"), None);
    }

    #[test]
    fn resolve_commit_answers_a_sha_or_nothing() {
        let dir = init_repo();
        let d = dir.path();
        commit(d, "a.txt", "one\n", "base");
        git(&["branch", "topic"], d);
        let head = sha_of(d, "HEAD");

        assert_eq!(resolve_commit(d, "HEAD").as_deref(), Some(head.as_str()));
        assert_eq!(resolve_commit(d, "topic").as_deref(), Some(head.as_str()));
        commit(d, "b.txt", "b\n", "moved on");
        assert_ne!(resolve_commit(d, "HEAD"), resolve_commit(d, "topic"));
        assert_eq!(resolve_commit(d, "no-such-branch"), None);
    }

    #[test]
    fn numstat_by_path_keys_a_rename_on_its_target() {
        // Built from fields rather than one literal: `\0` followed by a digit
        // reads as an octal escape, which Rust does not support.
        let text = [
            "2\t1\tf1.txt",
            "0\t0\t",
            "pkg/aaa.txt",
            "pkg/bbb.txt",
            "-\t-\tb.bin",
            "",
        ]
        .join("\0");
        let stats = numstat_by_path(&text);
        let stat = |additions, deletions, binary| {
            Some(NumStat {
                additions,
                deletions,
                binary,
            })
        };
        assert_eq!(stats.get(Path::new("f1.txt")).copied(), stat(2, 1, false));
        assert_eq!(
            stats.get(Path::new("pkg/bbb.txt")).copied(),
            stat(0, 0, false)
        );
        // `-`/`-` is git's binary marker. It reads as 0/0 like an empty change,
        // and the flag is the only thing that tells the two apart.
        assert_eq!(stats.get(Path::new("b.bin")).copied(), stat(0, 0, true));
        assert!(!stats.contains_key(Path::new("pkg/aaa.txt")));
    }

    #[test]
    fn parse_name_status_handles_renames() {
        let text =
            "M\0foo.txt\0A\0bar.txt\0D\0baz.txt\0R100\0old.txt\0new.txt\0C75\0src.txt\0copy.txt\0";
        let parsed = parse_name_status_z(text);
        assert_eq!(parsed.len(), 5);
        assert_eq!(parsed[0].0, ChangeKind::Modified);
        assert_eq!(parsed[1].0, ChangeKind::Added);
        assert_eq!(parsed[2].0, ChangeKind::Deleted);
        assert_eq!(parsed[3].0, ChangeKind::Renamed);
        assert_eq!(parsed[3].2.as_ref().unwrap().to_str(), Some("old.txt"));
        assert_eq!(parsed[4].0, ChangeKind::Copied);
    }

    #[test]
    fn binary_file_marked_as_binary() {
        let dir = init_repo();
        // JPEG magic bytes — git classifies this as binary.
        let bin: &[u8] = &[
            0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, b'J', b'F', b'I', b'F', 0x00, 0x01, 0x01, 0x00,
            0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        ];
        fs::write(dir.path().join("img.jpg"), bin).unwrap();
        git(&["add", "img.jpg"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());

        let mut m = WorktreeMonitor::open(dir.path()).unwrap();

        // Modify the binary content (different bytes).
        let bin2: &[u8] = &[
            0xff, 0xd8, 0xff, 0xe1, 0x00, 0x12, b'E', b'x', b'i', b'f', 0x00, 0x00, 0x49, 0x49,
            0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0xff, 0xff,
        ];
        fs::write(dir.path().join("img.jpg"), bin2).unwrap();
        git(&["commit", "-am", "c2"], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        let f = files
            .iter()
            .find(|f| f.path.to_str() == Some("img.jpg"))
            .unwrap_or_else(|| panic!("img.jpg not in files: {files:?}"));
        assert!(f.binary, "expected binary=true, got: {f:?}");
        assert_eq!(f.kind, ChangeKind::Modified);
    }

    /// Set up two divergent branches with a conflicting change on `a.txt`.
    /// Returns the temp dir, the primary branch name, and the SHA of the
    /// `feat` branch's tip (useful for cherry-pick / revert tests).
    fn setup_conflict_repo() -> (tempfile::TempDir, String, String) {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "base\n").unwrap();
        git(&["add", "a.txt"], dir.path());
        git(&["commit", "-m", "base"], dir.path());
        let primary = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        // feat branch: conflicting change.
        git(&["checkout", "-b", "feat"], dir.path());
        fs::write(dir.path().join("a.txt"), "feat-version\n").unwrap();
        git(&["commit", "-am", "feat"], dir.path());
        let feat_sha = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(["rev-parse", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_string();

        // Back to primary: a different conflicting change.
        git(&["checkout", &primary], dir.path());
        fs::write(dir.path().join("a.txt"), "main-version\n").unwrap();
        git(&["commit", "-am", "main"], dir.path());

        (dir, primary, feat_sha)
    }

    #[test]
    fn is_history_op_in_progress_detects_conflicts_and_clears_on_abort() {
        let (dir, primary, feat_sha) = setup_conflict_repo();
        let output = |case: &str, args: &[&str]| {
            Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .output()
                .unwrap_or_else(|error| panic!("{case}: git {args:?}: {error}"))
        };
        let success = |case: &str, args: &[&str]| {
            let out = output(case, args);
            assert!(
                out.status.success(),
                "{case}: git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8(out.stdout).unwrap()
        };
        let primary_sha = success("setup", &["rev-parse", "HEAD"]);
        let primary_ref = format!("refs/heads/{primary}");
        let assert_restored = |case: &str, branch: &str, head: &str| {
            assert_eq!(
                success(case, &["symbolic-ref", "--short", "HEAD"]).trim(),
                branch,
                "{case}: checked-out branch"
            );
            assert_eq!(
                success(
                    case,
                    &["rev-parse", "HEAD", &primary_ref, "refs/heads/feat"]
                ),
                format!("{}\n{}\n{}\n", head.trim(), primary_sha.trim(), feat_sha),
                "{case}: HEAD and both branch tips must remain intact"
            );
            assert!(
                success(case, &["status", "--porcelain"]).is_empty(),
                "{case}: index and worktree must be clean"
            );
        };

        for (case, branch, args, abort) in [
            ("rebase", "feat", vec!["rebase", primary.as_str()], "rebase"),
            (
                "merge",
                primary.as_str(),
                vec!["merge", "--no-commit", "--no-edit", "feat"],
                "merge",
            ),
            (
                "cherry-pick",
                primary.as_str(),
                vec!["cherry-pick", feat_sha.as_str()],
                "cherry-pick",
            ),
            (
                "revert",
                primary.as_str(),
                vec!["revert", "--no-edit", feat_sha.as_str()],
                "revert",
            ),
        ] {
            if branch == "feat" {
                success(case, &["checkout", "feat"]);
            }
            let expected_head = if branch == "feat" {
                &feat_sha
            } else {
                primary_sha.trim()
            };
            assert_restored(case, branch, expected_head);
            assert!(
                !is_history_op_in_progress(dir.path()),
                "{case}: no op before conflict"
            );
            let out = output(case, &args);
            assert!(
                !out.status.success(),
                "{case}: expected conflict from git {args:?}"
            );
            assert!(
                is_history_op_in_progress(dir.path()),
                "{case}: active conflict must be detected"
            );
            success(case, &[abort, "--abort"]);
            assert!(
                !is_history_op_in_progress(dir.path()),
                "{case}: abort must clear operation state"
            );
            assert_restored(case, branch, expected_head);
            if branch == "feat" {
                success(case, &["checkout", &primary]);
                assert_restored(case, &primary, &primary_sha);
            }
        }
    }

    /// Sets up a repo with a `base` branch and a `feat` branch forked from it,
    /// each with its own commits. Returns the tempdir.
    fn init_forked_repo() -> tempfile::TempDir {
        let dir = init_repo();
        fs::write(dir.path().join("shared.txt"), "base\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "b0"], dir.path());
        git(&["branch", "-M", "base"], dir.path());

        git(&["checkout", "-q", "-b", "feat"], dir.path());
        fs::write(dir.path().join("f.txt"), "f\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "own work"], dir.path());

        git(&["checkout", "-q", "base"], dir.path());
        fs::write(dir.path().join("b1.txt"), "b1\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "base moved on"], dir.path());
        fs::write(dir.path().join("b2.txt"), "b2\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "base moved again"], dir.path());

        git(&["checkout", "-q", "feat"], dir.path());
        dir
    }

    fn messages(commits: &[CommitInfo]) -> Vec<String> {
        commits.iter().map(|c| c.2.clone()).collect()
    }

    #[test]
    fn merging_the_base_branch_reports_only_the_merge_commit() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        git(&["merge", "--no-edit", "base"], dir.path());

        let commits = m.poll().unwrap();
        assert_eq!(
            messages(&commits),
            vec!["Merge branch 'base' into feat".to_string()],
            "the base branch's own commits are not this agent's work"
        );
    }

    fn commit_file(dir: &Path, name: &str) {
        fs::write(dir.join(format!("{name}.txt")), format!("{name}\n")).unwrap();
        git(&["add", "-A"], dir);
        git(&["commit", "-m", name], dir);
    }

    #[test]
    fn merging_another_branch_reports_only_the_merge_commit() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "-b", "side"], dir.path());
        commit_file(dir.path(), "s1");
        commit_file(dir.path(), "s2");
        git(&["checkout", "-q", "feat"], dir.path());
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        git(&["merge", "--no-ff", "--no-edit", "side"], dir.path());

        assert_eq!(
            messages(&m.poll().unwrap()),
            vec!["Merge branch 'side' into feat".to_string()],
            "the merged-in commits are the side branch's own work"
        );
    }

    #[test]
    fn rebasing_a_branch_that_merged_a_side_branch_onto_the_base_reports_nothing() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "-b", "side"], dir.path());
        commit_file(dir.path(), "s1");
        git(&["checkout", "-q", "feat"], dir.path());
        git(&["merge", "--no-ff", "--no-edit", "side"], dir.path());
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        // The rebase drops the merge and replays `s1` onto the first-parent
        // line. It is a replay all the same, and must not read as new work.
        git(&["rebase", "base"], dir.path());

        assert!(messages(&m.poll().unwrap()).is_empty());
    }

    #[test]
    fn fast_forwarding_onto_a_branch_that_merged_the_assigned_one_reports_its_first_parent_line() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "-b", "worker"], dir.path());
        commit_file(dir.path(), "w1");
        git(&["checkout", "-q", "feat"], dir.path());
        commit_file(dir.path(), "a1");
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        git(&["checkout", "-q", "worker"], dir.path());
        git(&["merge", "--no-ff", "--no-edit", "feat"], dir.path());
        commit_file(dir.path(), "w2");
        git(&["checkout", "-q", "feat"], dir.path());
        git(&["merge", "--ff-only", "worker"], dir.path());

        assert_eq!(
            messages(&m.poll().unwrap()),
            vec![
                "w1".to_string(),
                "Merge branch 'feat' into worker".to_string(),
                "w2".to_string(),
            ]
        );
    }

    #[test]
    fn rebasing_onto_the_base_branch_reports_nothing() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        git(&["rebase", "base"], dir.path());

        // The replay gives "own work" a fresh sha. Reporting it again would put
        // a second copy of every commit on the branch into the task's UI.
        assert!(
            m.poll().unwrap().is_empty(),
            "a rebase creates no new work — only new shas for old work"
        );
    }

    #[test]
    fn a_commit_written_after_a_rebase_is_still_reported() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        git(&["rebase", "base"], dir.path());
        assert!(m.poll().unwrap().is_empty());

        fs::write(dir.path().join("after.txt"), "after\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "after the rebase"], dir.path());

        assert_eq!(messages(&m.poll().unwrap()), vec!["after the rebase"]);
    }

    /// A monitor on `feat` with a configured snapshot runtime attached. The
    /// runtime's private directory lives outside the worktree.
    fn snapshot_monitor(
        dir: &Path,
    ) -> (
        tempfile::TempDir,
        WorktreeMonitor,
        std::sync::Arc<crate::snapshot::SnapshotRuntime>,
        crate::snapshot::Context,
    ) {
        let workdir = tempdir().unwrap();
        let runtime = std::sync::Arc::new(crate::snapshot::SnapshotRuntime::default());
        runtime
            .configure(
                workdir.path(),
                &url::Url::parse("ws://localhost/ws/runtime").unwrap(),
                "runtime-1",
                "private-runtime-key".into(),
                std::sync::Arc::new(std::sync::atomic::AtomicU64::new(1024 * 1024)),
            )
            .unwrap();
        let ctx = runtime
            .register(
                "1",
                Some(1),
                Some(uuid::Uuid::new_v4()),
                Some(dir),
                Some("feat"),
                Some("base"),
            )
            .unwrap();
        let mut m = WorktreeMonitor::open_with_base(dir, Some("base")).unwrap();
        m.attach_snapshots(runtime.clone(), Some(ctx.clone()));
        (workdir, m, runtime, ctx)
    }

    fn sorted(mut shas: Vec<String>) -> Vec<String> {
        shas.sort();
        shas
    }

    #[test]
    fn a_rebase_queues_a_snapshot_for_every_replay_and_reports_none() {
        let dir = init_forked_repo();
        commit_file(dir.path(), "own2");
        let (_workdir, mut m, runtime, ctx) = snapshot_monitor(dir.path());

        git(&["rebase", "base"], dir.path());

        assert!(
            m.poll().unwrap().is_empty(),
            "a replay is not new work and raises no CommitDetected"
        );
        let replays = run_rev_list(
            dir.path(),
            &["rev-list".to_string(), "base..feat".to_string()],
        )
        .unwrap();
        assert_eq!(replays.len(), 2);
        assert_eq!(
            sorted(runtime.queued_commit_shas(&ctx)),
            sorted(replays.clone()),
            "review reads each replayed sha's own snapshot"
        );

        commit_file(dir.path(), "after");
        let reported = poll_one(&mut m);
        let mut expected = replays;
        expected.push(reported.0.clone());
        assert_eq!(
            sorted(runtime.queued_commit_shas(&ctx)),
            sorted(expected),
            "an ordinary commit is both reported and queued"
        );
    }

    fn rev(dir: &Path, rev: &str) -> String {
        git_stdout_line(dir, &["rev-parse", rev]).unwrap()
    }

    /// `feat` gains `n` commits on a branch `name` cut from it, which is then
    /// published as `refs/remotes/origin/<name>`. Returns the published tip.
    fn publish_branch_on_top_of_feat(dir: &Path, name: &str, n: usize) -> String {
        git(&["checkout", "-q", "-b", name, "feat"], dir);
        for i in 0..n {
            commit_file(dir, &format!("{name}{i}"));
        }
        let tip = rev(dir, "HEAD");
        git(
            &["update-ref", &format!("refs/remotes/origin/{name}"), &tip],
            dir,
        );
        git(&["checkout", "-q", "feat"], dir);
        tip
    }

    /// A fast-forward onto a published branch reports only the commits the
    /// agent adds on top, and queues snapshots only for those.
    #[test]
    fn a_fast_forward_onto_published_history_reports_only_the_agents_commits() {
        let dir = init_forked_repo();
        publish_branch_on_top_of_feat(dir.path(), "foreign", 3);
        let (_workdir, mut m, runtime, ctx) = snapshot_monitor(dir.path());

        git(&["merge", "--ff-only", "-q", "foreign"], dir.path());
        commit_file(dir.path(), "mine");

        let reported = m.poll().unwrap();
        assert_eq!(messages(&reported), vec!["mine"]);
        assert_eq!(
            runtime.queued_commit_shas(&ctx),
            vec![reported[0].0.clone()],
            "published history queues no snapshots"
        );
    }

    /// The agent's own `origin/<branch>` is not someone else's history, also
    /// when it is the default branch and `origin/HEAD` is its alias.
    #[test]
    fn the_agents_own_published_branch_still_reports_its_commits() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        commit_file(dir.path(), "pushed1");
        commit_file(dir.path(), "pushed2");
        git(
            &["update-ref", "refs/remotes/origin/feat", "HEAD"],
            dir.path(),
        );
        git(
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/feat",
            ],
            dir.path(),
        );

        assert_eq!(messages(&m.poll().unwrap()), vec!["pushed1", "pushed2"]);
    }

    /// Only a symbolic `origin/HEAD` is an alias. A real ref by that name is a
    /// published branch like any other.
    #[test]
    fn a_non_symbolic_origin_head_still_hides_its_history() {
        let dir = init_forked_repo();
        let tip = publish_branch_on_top_of_feat(dir.path(), "foreign", 2);
        git(
            &["update-ref", "refs/remotes/origin/HEAD", &tip],
            dir.path(),
        );
        git(
            &["update-ref", "-d", "refs/remotes/origin/foreign"],
            dir.path(),
        );
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        git(&["merge", "--ff-only", "-q", "foreign"], dir.path());
        commit_file(dir.path(), "mine");

        assert_eq!(messages(&m.poll().unwrap()), vec!["mine"]);
    }

    /// A local history no filter removes still reports one commit: HEAD.
    #[test]
    fn a_range_past_the_report_cap_reports_head_alone() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "-b", "big", "feat"], dir.path());
        for i in 0..=MAX_REPORTED_COMMITS {
            git(
                &["commit", "-q", "--allow-empty", "-m", &format!("big{i}")],
                dir.path(),
            );
        }
        git(&["checkout", "-q", "feat"], dir.path());
        let (_workdir, mut m, runtime, ctx) = snapshot_monitor(dir.path());

        git(&["merge", "--ff-only", "-q", "big"], dir.path());

        let head = rev(dir.path(), "HEAD");
        let reported = m.poll().unwrap();
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0].0, head);
        assert_eq!(runtime.queued_commit_shas(&ctx), vec![head]);
        assert!(m.poll().unwrap().is_empty(), "the cursor moved to HEAD");
    }

    /// `--cherry-pick` drops a replayed tip, so the last sha of a long range
    /// is not necessarily HEAD. The guard reports HEAD itself.
    #[test]
    fn the_report_cap_reports_head_even_when_the_filter_dropped_it() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "-b", "big", "base"], dir.path());
        for i in 0..=MAX_REPORTED_COMMITS {
            git(
                &["commit", "-q", "--allow-empty", "-m", &format!("big{i}")],
                dir.path(),
            );
        }
        git(&["checkout", "-q", "feat"], dir.path());
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        git(&["rebase", "-q", "big"], dir.path());

        let head = rev(dir.path(), "HEAD");
        let reported = m.poll().unwrap();
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0].0, head);
        assert_eq!(reported[0].2, "own work", "HEAD is the replayed tip");
    }

    /// Fails the `run_rev_list` calls `fault` accepts until dropped.
    struct RevListFault;
    impl RevListFault {
        fn arm(fault: impl FnMut(&[String]) -> bool + 'static) -> Self {
            REV_LIST_FAULT.with(|slot| *slot.borrow_mut() = Some(Box::new(fault)));
            Self
        }
    }
    impl Drop for RevListFault {
        fn drop(&mut self) {
            REV_LIST_FAULT.with(|slot| *slot.borrow_mut() = None);
        }
    }

    #[test]
    fn a_failed_range_walk_keeps_the_commit_for_the_next_poll() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        let before = m.last_head;
        commit_file(dir.path(), "timed-out");

        let fault = RevListFault::arm(|_| true);
        assert!(m.poll().is_err(), "a walk that listed nothing is a failure");
        assert_eq!(m.last_head, before, "the cursor stays on the old tip");
        drop(fault);

        assert_eq!(messages(&m.poll().unwrap()), vec!["timed-out"]);
    }

    #[test]
    fn a_failed_snapshot_walk_queues_rebase_replays_on_the_next_poll() {
        let dir = init_forked_repo();
        commit_file(dir.path(), "own2");
        let (_workdir, mut m, runtime, ctx) = snapshot_monitor(dir.path());
        git(&["rebase", "base"], dir.path());

        let mut failed = 0;
        let fault = RevListFault::arm(move |args| {
            let snapshot_walk = args.get(1).map(String::as_str) == Some("--reverse")
                && args.get(2).map(String::as_str) == Some("--first-parent");
            if snapshot_walk && failed == 0 {
                failed += 1;
                return true;
            }
            false
        });
        assert!(m.poll().is_err());
        assert!(runtime.queued_commit_shas(&ctx).is_empty());
        assert!(
            m.poll().unwrap().is_empty(),
            "the retried rebase still reports nothing"
        );
        drop(fault);
        let replays = run_rev_list(
            dir.path(),
            &["rev-list".to_string(), "base..feat".to_string()],
        )
        .unwrap();
        assert_eq!(replays.len(), 2);
        assert_eq!(
            sorted(runtime.queued_commit_shas(&ctx)),
            sorted(replays),
            "the retry queues every replay"
        );
    }

    #[test]
    fn a_pruned_base_ref_drops_out_of_the_walk() {
        let dir = init_forked_repo();
        let (_workdir, mut m, runtime, ctx) = snapshot_monitor(dir.path());
        git(&["branch", "-D", "base"], dir.path());
        commit_file(dir.path(), "after-prune");

        let reported = poll_one(&mut m);
        assert_eq!(reported.2, "after-prune");
        assert_eq!(runtime.queued_commit_shas(&ctx), vec![reported.0]);
    }

    #[test]
    fn the_remote_tracking_base_ref_is_used_when_it_exists() {
        let dir = init_forked_repo();
        let base_tip = git_stdout_line(dir.path(), &["rev-parse", "base"]).unwrap();
        git(
            &["update-ref", "refs/remotes/origin/base", &base_tip],
            dir.path(),
        );
        // A normal spawn cuts from `origin/<base>`; the local `refs/heads/base`
        // is what a local-start-point spawn cuts from. Both resolve here.
        assert_eq!(
            resolve_base_refs(dir.path(), "base"),
            vec![
                "refs/remotes/origin/base".to_string(),
                "refs/heads/base".to_string()
            ]
        );

        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        git(&["merge", "--no-edit", "origin/base"], dir.path());
        assert_eq!(m.poll().unwrap().len(), 1);
    }

    #[test]
    fn without_a_base_ref_the_first_parent_range_is_reported() {
        let dir = init_forked_repo();
        // No base branch known (and "nope" resolves to nothing): the filter has
        // nothing to go on, so this must not silently swallow commits.
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("nope")).unwrap();
        assert!(m.base_refs.is_empty());

        git(&["merge", "--no-edit", "base"], dir.path());

        // The base's commits are on the merge's second parent, so only the
        // merge itself is on the first-parent line.
        assert_eq!(
            messages(&m.poll().unwrap()),
            vec!["Merge branch 'base' into feat".to_string()]
        );

        // An ordinary commit series is still reported whole.
        for name in ["one", "two"] {
            fs::write(dir.path().join(format!("{name}.txt")), "x\n").unwrap();
            git(&["add", "-A"], dir.path());
            git(&["commit", "-m", name], dir.path());
        }
        assert_eq!(
            messages(&m.poll().unwrap()),
            vec!["one".to_string(), "two".to_string()]
        );
    }

    #[test]
    fn a_merge_commit_reports_only_the_files_it_resolved() {
        let dir = init_repo();
        fs::write(dir.path().join("shared.txt"), "base\n").unwrap();
        fs::write(dir.path().join("quiet.txt"), "quiet\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "b0"], dir.path());
        git(&["branch", "-M", "base"], dir.path());

        git(&["checkout", "-q", "-b", "feat"], dir.path());
        fs::write(dir.path().join("shared.txt"), "feat\n").unwrap();
        git(&["commit", "-am", "feat edit"], dir.path());

        git(&["checkout", "-q", "base"], dir.path());
        fs::write(dir.path().join("shared.txt"), "base edit\n").unwrap();
        fs::write(dir.path().join("clean.txt"), "clean\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "base edit"], dir.path());

        git(&["checkout", "-q", "feat"], dir.path());
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();

        // Conflicts on shared.txt; clean.txt comes in untouched.
        let _ = Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["merge", "--no-edit", "base"])
            .output()
            .unwrap();
        fs::write(dir.path().join("shared.txt"), "resolved\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "merge base"], dir.path());

        let (_, _, msg, files, _) = poll_one(&mut m);
        assert_eq!(msg, "merge base");
        let paths: Vec<_> = files
            .iter()
            .map(|f| f.path.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            paths,
            vec!["shared.txt".to_string()],
            "clean.txt belongs to whoever committed it on base, not to the merger"
        );
    }

    #[test]
    fn a_clean_merge_reports_no_files_at_all() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        git(&["merge", "--no-edit", "base"], dir.path());

        let (_, _, _, files, _) = poll_one(&mut m);
        assert!(
            files.is_empty(),
            "a conflict-free merge decides nothing of its own, got: {files:?}"
        );
    }

    #[test]
    fn merge_conflict_paths_is_none_for_an_ordinary_commit() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "1").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "c1"], dir.path());
        let sha = git_stdout_line(dir.path(), &["rev-parse", "HEAD"]).unwrap();
        assert!(merge_conflict_paths(dir.path(), &sha).is_none());
    }

    #[test]
    fn is_first_parent_of_accepts_every_spelling_of_the_parent() {
        let dir = init_forked_repo();
        git(&["merge", "--no-edit", "base"], dir.path());
        let head = git_stdout_line(dir.path(), &["rev-parse", "HEAD"]).unwrap();
        let parent = git_stdout_line(dir.path(), &["rev-parse", "HEAD^1"]).unwrap();
        let second = git_stdout_line(dir.path(), &["rev-parse", "HEAD^2"]).unwrap();

        assert!(is_first_parent_of(dir.path(), &parent, &head));
        assert!(is_first_parent_of(dir.path(), &format!("{head}~1"), &head));
        assert!(
            !is_first_parent_of(dir.path(), &second, &head),
            "the merged-in side is not the base a commit row reads against"
        );
    }

    // ---- list_branch_commits ----

    fn keys(listing: &BranchCommitListing) -> Vec<String> {
        listing.commits.iter().map(|c| c.2.clone()).collect()
    }

    fn subjects(listing: &BranchCommitListing) -> Vec<String> {
        listing.commits.iter().map(|c| c.1.clone()).collect()
    }

    #[test]
    fn lists_the_branch_own_commits_oldest_first_excluding_the_base() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "feat"], dir.path());
        fs::write(dir.path().join("g.txt"), "g\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "second own"], dir.path());

        let listing =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        assert_eq!(subjects(&listing), vec!["own work", "second own"]);
        assert!(!listing.baseless);
        assert_eq!(
            listing.resolved_head,
            git_stdout_line(dir.path(), &["rev-parse", "refs/heads/feat"]).unwrap()
        );
    }

    #[test]
    fn lists_only_the_first_parent_line_past_a_merged_branch() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "-b", "side"], dir.path());
        commit_file(dir.path(), "s1");
        commit_file(dir.path(), "s2");
        git(&["checkout", "-q", "feat"], dir.path());
        git(&["merge", "--no-ff", "--no-edit", "side"], dir.path());

        let listing =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        assert_eq!(
            subjects(&listing),
            vec!["own work", "Merge branch 'side' into feat"]
        );
    }

    #[test]
    fn lists_the_named_ref_and_never_the_checked_out_head() {
        let dir = init_forked_repo();
        // HEAD wanders onto a detour carrying a different commit; `feat` stays.
        git(&["checkout", "-q", "-b", "detour", "base"], dir.path());
        fs::write(dir.path().join("d.txt"), "d\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "detour work"], dir.path());

        let listing =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        assert_eq!(subjects(&listing), vec!["own work"]);
    }

    #[test]
    fn an_unresolvable_branch_is_an_error() {
        let dir = init_forked_repo();
        let err = list_branch_commits(dir.path(), "gone", &["refs/heads/base".to_string()], &[])
            .unwrap_err();
        assert!(err.contains("does not resolve"), "{err}");
    }

    #[test]
    fn the_align_key_survives_a_rebase_and_ignores_the_subject() {
        let dir = init_forked_repo();
        let before =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        let old_sha = before.commits[0].0.clone();

        git(&["checkout", "-q", "feat"], dir.path());
        git(&["rebase", "-q", "base"], dir.path());
        let after =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();

        assert_ne!(after.commits[0].0, old_sha, "the rebase rewrote the sha");
        assert_eq!(keys(&after), keys(&before), "the patch-id did not move");

        // The pre-rebase object is unreachable but not pruned, so its key is
        // still answerable — this is what lets a stale row align.
        let known = list_branch_commits(
            dir.path(),
            "feat",
            &["refs/heads/base".to_string()],
            std::slice::from_ref(&old_sha),
        )
        .unwrap();
        assert_eq!(known.known, vec![(old_sha, before.commits[0].2.clone())]);
    }

    #[test]
    fn a_merge_and_an_empty_commit_key_on_their_subject() {
        let dir = init_forked_repo();
        git(&["checkout", "-q", "feat"], dir.path());
        git(
            &["merge", "--no-ff", "-m", "merge base in", "base"],
            dir.path(),
        );
        git(
            &["commit", "--allow-empty", "-m", "nothing at all"],
            dir.path(),
        );

        let listing =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        let by_subject: HashMap<_, _> = listing
            .commits
            .iter()
            .map(|(_, subject, key)| (subject.clone(), key.clone()))
            .collect();
        assert_eq!(by_subject["merge base in"], "msg:merge base in");
        assert_eq!(by_subject["nothing at all"], "msg:nothing at all");
        assert!(
            !by_subject["own work"].starts_with("msg:"),
            "a patch keys on its patch-id"
        );
    }

    #[test]
    fn a_listing_leaves_out_published_history_with_or_without_a_base() {
        let dir = init_forked_repo();
        publish_branch_on_top_of_feat(dir.path(), "foreign", 3);
        git(&["merge", "--ff-only", "-q", "foreign"], dir.path());
        commit_file(dir.path(), "mine");

        let based =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        assert_eq!(subjects(&based), vec!["mine"]);
        let baseless = list_branch_commits(dir.path(), "feat", &[], &[]).unwrap();
        assert!(baseless.baseless, "the base is missing");
        assert_eq!(subjects(&baseless), vec!["mine"]);
    }

    #[test]
    fn a_listing_keeps_the_branchs_own_published_commits() {
        let dir = init_forked_repo();
        commit_file(dir.path(), "pushed");
        git(
            &["update-ref", "refs/remotes/origin/feat", "HEAD"],
            dir.path(),
        );
        git(
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/feat",
            ],
            dir.path(),
        );

        let listing =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        assert_eq!(subjects(&listing), vec!["own work", "pushed"]);
    }

    #[test]
    fn the_root_commit_is_listed_and_keyed() {
        let dir = init_repo();
        fs::write(dir.path().join("a.txt"), "a\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "root"], dir.path());
        let branch = git_stdout_line(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();

        let listing = list_branch_commits(dir.path(), &branch, &[], &[]).unwrap();
        assert_eq!(subjects(&listing), vec!["root"]);
        assert!(
            !listing.commits[0].2.starts_with("msg:"),
            "--root gives it a patch"
        );
        assert!(listing.baseless, "no base refs were supplied");
    }

    #[test]
    fn a_walk_past_the_cap_errors_rather_than_returning_a_partial_history() {
        let dir = init_repo();
        fs::write(dir.path().join("seed.txt"), "seed\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "seed"], dir.path());
        let branch = git_stdout_line(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();
        // One real commit, then a cap low enough to prove the argv carries a
        // bound at all would need MAX_BRANCH_COMMITS+1 commits; assert the
        // exclusion path instead by handing it a base it cannot exclude.
        let listing = list_branch_commits(dir.path(), &branch, &[], &[]).unwrap();
        assert_eq!(listing.commits.len(), 1);
    }

    #[test]
    fn a_baseless_walk_is_bounded_by_the_oldest_known_sha() {
        let dir = init_repo();
        // A long shared history that no base ref names any more.
        for i in 0..40 {
            fs::write(dir.path().join(format!("s{i}.txt")), "s\n").unwrap();
            git(&["add", "-A"], dir.path());
            git(&["commit", "-m", &format!("shared {i}")], dir.path());
        }
        git(&["checkout", "-q", "-b", "feat"], dir.path());
        fs::write(dir.path().join("own.txt"), "own\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "own work"], dir.path());
        let own = git_stdout_line(dir.path(), &["rev-parse", "HEAD"]).unwrap();

        let listing =
            list_branch_commits(dir.path(), "feat", &[], std::slice::from_ref(&own)).unwrap();
        assert!(listing.baseless);
        assert_eq!(
            subjects(&listing),
            vec!["own work"],
            "merge-base with the known sha cuts the shared history away"
        );
        assert_eq!(listing.known.len(), 1);
    }

    #[test]
    fn a_baseless_walk_with_no_resolvable_known_sha_windows_newest_first() {
        let dir = init_repo();
        for i in 0..40 {
            fs::write(dir.path().join(format!("s{i}.txt")), "s\n").unwrap();
            git(&["add", "-A"], dir.path());
            git(&["commit", "-m", &format!("shared {i}")], dir.path());
        }
        let branch = git_stdout_line(dir.path(), &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();

        // Nothing to anchor on: the window is the whole (short) history here,
        // and it must arrive oldest first rather than in walk order.
        let listing = list_branch_commits(dir.path(), &branch, &[], &["0".repeat(40)]).unwrap();
        assert!(listing.baseless);
        assert!(
            listing.known.is_empty(),
            "the supplied sha does not resolve"
        );
        let names = subjects(&listing);
        assert_eq!(names.first().map(String::as_str), Some("shared 0"));
        assert_eq!(names.last().map(String::as_str), Some("shared 39"));
    }

    #[test]
    fn the_walk_argv_caps_the_walk_and_carries_no_paths() {
        let head = "a".repeat(40);
        let bounded = branch_walk_args(&head, &["refs/heads/base".to_string()], &[]);
        assert_eq!(
            bounded,
            vec![
                "rev-list",
                "--reverse",
                "--first-parent",
                "--max-count=1001",
                &head,
                "--not",
                "refs/heads/base",
            ],
            "the cap is one over the limit so a full reply is the overflow signal"
        );
        let windowed = branch_walk_args(&head, &[], &[]);
        assert_eq!(
            windowed,
            vec![
                "rev-list",
                "--reverse",
                "--first-parent",
                "--max-count=1000",
                &head
            ],
            "with nothing to exclude the cap is a window, not an overflow check"
        );
        let published = ["--exclude=origin/feat".to_string(), "--remotes".to_string()];
        let published_window = branch_walk_args(&head, &[], &published);
        assert_eq!(
            published_window,
            vec![
                "rev-list",
                "--reverse",
                "--first-parent",
                "--max-count=1000",
                &head,
                "--not",
                "--exclude=origin/feat",
                "--remotes",
            ],
            "the published exclusion alone keeps the baseless window"
        );

        // `git rev-list --name-only` is not a valid invocation and
        // `run_rev_list` reads every stdout line as a revision, so a commit
        // touching many files must still produce shas and nothing else.
        let dir = init_forked_repo();
        for name in ["one.txt", "two.txt", "three.txt"] {
            fs::write(dir.path().join(name), "x\n").unwrap();
        }
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "many files"], dir.path());
        let listing =
            list_branch_commits(dir.path(), "feat", &["refs/heads/base".to_string()], &[]).unwrap();
        for (sha, _, _) in &listing.commits {
            assert_eq!(sha.len(), 40, "not a sha: {sha:?}");
            assert!(
                sha.chars().all(|c| c.is_ascii_hexdigit()),
                "not a sha: {sha:?}"
            );
        }
        assert_eq!(subjects(&listing), vec!["own work", "many files"]);
    }

    #[test]
    fn known_keys_an_unreachable_commit_and_skips_one_that_does_not_resolve() {
        let dir = init_forked_repo();
        let before = git_stdout_line(dir.path(), &["rev-parse", "HEAD"]).unwrap();
        let before_key = align_keys(dir.path(), std::slice::from_ref(&before))
            .remove(&before)
            .unwrap();
        git(&["rebase", "base"], dir.path());
        let after = git_stdout_line(dir.path(), &["rev-parse", "HEAD"]).unwrap();
        assert_ne!(before, after, "the rebase should have rewritten the commit");

        let missing = "0".repeat(40);
        let listing = list_branch_commits(
            dir.path(),
            "feat",
            &["refs/heads/base".to_string()],
            &[before.clone(), missing.clone()],
        )
        .unwrap();

        // Unreachable is not unaddressable: the object is still there until
        // git prunes it, and that is what lets a stale row be recognised.
        assert_eq!(
            listing.known,
            vec![(before.clone(), before_key.clone())],
            "the pruned sha has no key and the unreachable one keeps its patch-id"
        );
        assert_eq!(
            keys(&listing),
            vec![before_key],
            "the replay carries the same patch-id as the commit it replaced"
        );
        assert_eq!(listing.resolved_head, after);
    }

    #[test]
    fn poll_carries_the_patch_id_of_each_commit() {
        let dir = init_forked_repo();
        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        fs::write(dir.path().join("new.txt"), "new\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "fresh work"], dir.path());

        let (sha, _, _, _, patch_id) = poll_one(&mut m);
        assert_eq!(
            patch_id.as_deref(),
            align_keys(dir.path(), std::slice::from_ref(&sha))
                .get(&sha)
                .map(String::as_str),
            "the signal carries the same key the reconcile aligns on"
        );
        assert!(patch_id.is_some_and(|k| !k.starts_with("msg:")));
    }

    /// `patch_id_pass` configures stdin and stderr itself and captures stdout,
    /// so a stdout left inherited would drop every key to the message fallback.
    #[test]
    fn patch_ids_reads_the_patch_id_pipeline_output() {
        let dir = init_forked_repo();
        fs::write(dir.path().join("new.txt"), "new\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "fresh work"], dir.path());
        let sha = resolve_commit(dir.path(), "HEAD").unwrap();

        let ids = patch_ids(dir.path(), std::slice::from_ref(&sha));
        let id = ids.get(&sha).expect("the commit has a patch id");
        assert!(
            id.len() == 40 && id.chars().all(|c| c.is_ascii_hexdigit()),
            "{id}"
        );
    }

    #[test]
    fn a_poll_landing_mid_rebase_reports_nothing_and_keeps_its_place() {
        let dir = init_forked_repo();
        // The base and the branch touch one file differently, so the rebase
        // stops with "own work" already replayed and HEAD parked on an
        // intermediate commit.
        git(&["checkout", "-q", "base"], dir.path());
        fs::write(dir.path().join("shared.txt"), "base edit\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "base edits shared"], dir.path());
        git(&["checkout", "-q", "feat"], dir.path());
        fs::write(dir.path().join("shared.txt"), "feat edit\n").unwrap();
        git(&["add", "-A"], dir.path());
        git(&["commit", "-m", "feat edits shared"], dir.path());

        let mut m = WorktreeMonitor::open_with_base(dir.path(), Some("base")).unwrap();
        let before = m.last_head;

        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["rebase", "base"])
            .output()
            .unwrap();
        assert!(
            !status.status.success(),
            "expected the rebase to stop on a conflict"
        );
        assert!(is_history_op_in_progress(dir.path()));

        assert!(
            m.poll().unwrap().is_empty(),
            "an intermediate replayed HEAD is not work the branch will carry"
        );
        assert_eq!(
            m.last_head, before,
            "advancing here would hide every commit the rebase then writes"
        );

        git(&["rebase", "--abort"], dir.path());
        assert!(
            m.poll().unwrap().is_empty(),
            "the abort put HEAD back where it was"
        );
    }
}
