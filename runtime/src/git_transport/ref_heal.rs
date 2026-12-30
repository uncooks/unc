//! Repair of unreadable loose refs in a runtime bare clone.
//!
//! A VM killed before writeback can leave a ref that git renamed into place
//! with no data: libgit2 then fails every operation that reads it with
//! `corrupted loose reference file: <ref>`. A ref is rewritten here only from
//! a source that names its value, under git's own `<ref>.lock` protocol, so a
//! concurrent git or libgit2 writer either wins the lock or is refused.
//!
//! A fetch that fails on a corrupt ref repairs every loose ref with
//! [`heal_corrupt_refs`]. A corrupt local branch does not reliably fail one: a
//! fetch skips it or only warns. So an agent start repairs the refs it is about
//! to use with [`heal_named_refs`]. While those are sound, its cost does not
//! grow with the clone; a repair may search `packed-refs`.
//!
//! Remote-tracking refs are dropped: git falls back to `packed-refs` and the
//! next fetch recreates them. Other refs come back from their newest reflog
//! entry whose object exists, then from `packed-refs`; a local branch also
//! from `refs/remotes/origin/<branch>`. A tag without either source is dropped
//! only when the failing fetch named it, since libgit2 reads a tag's old value
//! only when the remote advertises it and the fetch is about to write it. A
//! ref with no source stays as it is.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use git2::{Oid, Repository};

use crate::safe_remove::PinnedRoot;

/// What happened to one corrupt ref.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HealAction {
    /// The loose file was removed; `source` says what now supplies the ref.
    Unlinked { source: &'static str },
    /// The loose file was rewritten with `oid` taken from `source`.
    Restored { oid: String, source: &'static str },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Healed {
    pub name: String,
    pub action: HealAction,
}

#[derive(Debug, Default)]
pub struct HealReport {
    pub healed: Vec<Healed>,
    /// Corrupt refs with no recovery source, left in place.
    pub unrecoverable: Vec<String>,
    /// Corrupt refs whose `<ref>.lock` another writer held.
    pub locked: Vec<String>,
}

/// Repair every unreadable loose ref under `<git_dir>/refs/`.
/// `fetch_named` is the ref a failed fetch reported.
pub fn heal_corrupt_refs(git_dir: &Path, fetch_named: &str) -> HealReport {
    let mut refs = Vec::new();
    collect_loose_refs(&git_dir.join("refs"), "refs", &mut refs);
    heal_refs(git_dir, refs, Some(fetch_named))
}

/// Repair those of the named refs that are unreadable loose files. No other ref
/// is checked or changed; a repair may read the reflog, `packed-refs` and the
/// origin copy of a named ref as its source. A ref behind a symlinked folder is
/// skipped: its file may lie outside the clone whose lock the caller holds.
pub fn heal_named_refs(bare: &PinnedRoot, names: &[impl AsRef<str>]) -> HealReport {
    let mut folders = Vec::new();
    let mut refs = Vec::new();
    for name in names.iter().map(AsRef::as_ref) {
        let Some((folder, leaf)) = name.rsplit_once('/') else {
            continue;
        };
        if !git2::Reference::is_valid_name(name) {
            continue;
        }
        let Ok(folder) = bare.child(Path::new(folder), false) else {
            continue;
        };
        let path = folder.descriptor_path().join(leaf);
        if fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file()) {
            refs.push((name.to_owned(), path));
            // The path is valid only while its folder is held.
            folders.push(folder);
        }
    }
    heal_refs(&bare.descriptor_path(), refs, None)
}

/// Remote-tracking refs go first, so a local branch's origin fallback sees
/// them repaired.
fn heal_refs(
    git_dir: &Path,
    refs: Vec<(String, PathBuf)>,
    fetch_named: Option<&str>,
) -> HealReport {
    let mut report = HealReport::default();
    let corrupt: Vec<(String, PathBuf)> = refs
        .into_iter()
        .filter(|(_, path)| matches!(fs::read(path), Ok(content) if !loose_ref_is_valid(&content)))
        .collect();
    if corrupt.is_empty() {
        return report;
    }
    let repo = match Repository::open_bare(git_dir) {
        Ok(repo) => repo,
        Err(error) => {
            tracing::warn!(git_dir = %git_dir.display(), %error, "corrupt refs left unhealed: repository did not open");
            return report;
        }
    };
    let (remotes, others): (Vec<_>, Vec<_>) = corrupt
        .into_iter()
        .partition(|(name, _)| name.starts_with("refs/remotes/"));
    for (name, path) in remotes.into_iter().chain(others) {
        match heal_one(&repo, git_dir, &name, &path, fetch_named) {
            Ok(Outcome::Healed(action)) => {
                tracing::warn!(reference = %name, ?action, "healed corrupt loose ref");
                report.healed.push(Healed { name, action });
            }
            Ok(Outcome::Unrecoverable) => {
                tracing::error!(reference = %name, "corrupt loose ref has no recovery source; left in place");
                report.unrecoverable.push(name);
            }
            Ok(Outcome::Locked) => {
                tracing::warn!(reference = %name, "corrupt loose ref is locked by another writer; skipped");
                report.locked.push(name);
            }
            Ok(Outcome::NoLongerCorrupt) => {}
            Err(error) => {
                tracing::warn!(reference = %name, %error, "corrupt loose ref could not be healed");
                report.unrecoverable.push(name);
            }
        }
    }
    report
}

/// libgit2's loose ref rule (`refdb_fs.c`): after trimming trailing
/// whitespace, either `ref: <target>` or a hex object id followed by the end
/// of the file or whitespace.
pub(crate) fn loose_ref_is_valid(content: &[u8]) -> bool {
    let end = content
        .iter()
        .rposition(|byte| !byte.is_ascii_whitespace())
        .map_or(0, |last| last + 1);
    let content = &content[..end];
    if let Some(target) = content.strip_prefix(b"ref: ") {
        return !target.is_empty();
    }
    [40, 64].into_iter().any(|len| {
        content.len() >= len
            && content[..len].iter().all(u8::is_ascii_hexdigit)
            && content.get(len).is_none_or(u8::is_ascii_whitespace)
    })
}

enum Outcome {
    Healed(HealAction),
    Unrecoverable,
    Locked,
    NoLongerCorrupt,
}

enum Plan {
    Unlink(&'static str),
    Write(Oid, &'static str),
}

fn heal_one(
    repo: &Repository,
    git_dir: &Path,
    name: &str,
    path: &Path,
    fetch_named: Option<&str>,
) -> std::io::Result<Outcome> {
    let Some(lock) = RefLock::acquire(path)? else {
        return Ok(Outcome::Locked);
    };
    match fs::read(path) {
        Ok(content) if !loose_ref_is_valid(&content) => {}
        Ok(_) => return Ok(Outcome::NoLongerCorrupt),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Outcome::NoLongerCorrupt),
        Err(error) => return Err(error),
    }
    let Some(plan) = recovery(repo, git_dir, name, fetch_named) else {
        return Ok(Outcome::Unrecoverable);
    };
    let action = match plan {
        Plan::Unlink(source) => {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            sync_parent(path)?;
            HealAction::Unlinked { source }
        }
        Plan::Write(oid, source) => {
            lock.commit(path, oid)?;
            return Ok(Outcome::Healed(HealAction::Restored {
                oid: oid.to_string(),
                source,
            }));
        }
    };
    drop(lock);
    Ok(Outcome::Healed(action))
}

fn recovery(
    repo: &Repository,
    git_dir: &Path,
    name: &str,
    fetch_named: Option<&str>,
) -> Option<Plan> {
    if name.starts_with("refs/remotes/") {
        return Some(Plan::Unlink("packed-refs or next fetch"));
    }
    let branch = name.strip_prefix("refs/heads/");
    let usable = |oid: Oid| {
        if branch.is_some() {
            repo.find_commit(oid).is_ok()
        } else {
            repo.find_object(oid, None).is_ok()
        }
    };
    if let Some(oid) = newest_reflog_oid(&git_dir.join("logs").join(name), usable) {
        return Some(Plan::Write(oid, "reflog"));
    }
    if packed_ref_exists(&git_dir.join("packed-refs"), name) {
        return Some(Plan::Unlink("packed-refs"));
    }
    if let Some(branch) = branch {
        if let Ok(oid) = repo.refname_to_id(&format!("refs/remotes/origin/{branch}")) {
            if usable(oid) {
                return Some(Plan::Write(oid, "origin tracking ref"));
            }
        }
    }
    if name.starts_with("refs/tags/") && fetch_named == Some(name) {
        return Some(Plan::Unlink("fetch"));
    }
    None
}

/// The newest reflog entry whose new value is a usable object. Lines are
/// `<old> <new> <identity>\t<message>`; a torn or zeroed tail is skipped.
fn newest_reflog_oid(path: &Path, usable: impl Fn(Oid) -> bool) -> Option<Oid> {
    let content = fs::read(path).ok()?;
    content.split(|byte| *byte == b'\n').rev().find_map(|line| {
        let line = std::str::from_utf8(line).ok()?;
        let new = line.split(' ').nth(1)?;
        if !loose_ref_is_valid(new.as_bytes()) || new.bytes().all(|byte| byte == b'0') {
            return None;
        }
        Oid::from_str(new).ok().filter(|oid| usable(*oid))
    })
}

fn packed_ref_exists(path: &Path, name: &str) -> bool {
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    content
        .lines()
        .filter(|line| !line.starts_with('#') && !line.starts_with('^'))
        .any(|line| {
            line.split_once(' ')
                .is_some_and(|(oid, packed)| packed == name && loose_ref_is_valid(oid.as_bytes()))
        })
}

fn collect_loose_refs(dir: &Path, name: &str, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(child) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let child_name = format!("{name}/{child}");
        if kind.is_dir() {
            collect_loose_refs(&entry.path(), &child_name, out);
        } else if kind.is_file() && !child.ends_with(".lock") {
            out.push((child_name, entry.path()));
        }
    }
}

fn sync_parent(path: &Path) -> std::io::Result<()> {
    match path.parent() {
        Some(parent) => File::open(parent)?.sync_all(),
        None => Ok(()),
    }
}

/// `<ref>.lock`, created exclusively as git does, removed on drop unless
/// renamed over the ref.
struct RefLock {
    path: PathBuf,
    file: File,
    renamed: bool,
}

impl RefLock {
    fn acquire(reference: &Path) -> std::io::Result<Option<Self>> {
        let mut path = reference.as_os_str().to_owned();
        path.push(".lock");
        let path = PathBuf::from(path);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => Ok(Some(Self {
                path,
                file,
                renamed: false,
            })),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn commit(mut self, reference: &Path, oid: Oid) -> std::io::Result<()> {
        self.file.write_all(format!("{oid}\n").as_bytes())?;
        self.file.sync_all()?;
        fs::rename(&self.path, reference)?;
        self.renamed = true;
        sync_parent(reference)
    }
}

impl Drop for RefLock {
    fn drop(&mut self) {
        if !self.renamed {
            let _ = fs::remove_file(&self.path);
        }
    }
}
