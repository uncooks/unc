//! Bounded, object-backed review captures. Worktree bytes enter git only once.
use super::Context;
use crate::timing::TimedCommand;
use crate::worktree::monitor::{self, ChangeKind};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, BufRead, Read, Seek, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, PermissionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const MAX_MANIFEST: u64 = 64 * 1024 * 1024;
pub const MAX_FILES: usize = 100_000;
fn err(s: &str) -> io::Error {
    io::Error::other(s)
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFile {
    pub path: String,
    pub old_path: Option<String>,
    pub kind: ChangeKind,
    pub binary: bool,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
    pub size: Option<u64>,
    pub mime_type: Option<String>,
    pub diff: Option<String>,
    pub old: Option<String>,
    pub new: Option<String>,
    pub omitted: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u8,
    pub scope: String,
    pub commit_sha: Option<String>,
    pub base: Option<String>,
    pub head: Option<String>,
    pub base_ref: Option<String>,
    pub uncommitted_included: bool,
    pub captured_at: String,
    pub content_hash: String,
    pub files_omitted: usize,
    pub files: Vec<SnapshotFile>,
}
struct Git {
    root: PathBuf,
    index: Option<PathBuf>,
    capture_worktree: Option<PathBuf>,
    /// Pathspec magic is honored (`GIT_LITERAL_PATHSPECS=0`). Every pathspec
    /// passed while it is set must carry its own `:(literal,…)` magic.
    pathspec_magic: bool,
    objects: Option<PathBuf>,
    alternates: PathBuf,
    deadline: Instant,
    redactor: crate::redaction::Redactor,
}
impl Git {
    fn cmd(&self, args: &[&str]) -> Command {
        let mut cmd = crate::sandbox::git_worktree_command(&self.root);
        // Captures select their repository and scratch index explicitly; inherited
        // git routing/configuration must not redirect either of them.
        for (key, _) in std::env::vars_os() {
            if key.as_encoded_bytes().starts_with(b"GIT_") {
                cmd.env_remove(key);
            }
        }
        cmd.arg("-C").arg(&self.root);
        if self.index.is_some() {
            cmd.args(monitor::PRIVATE_INDEX_STAT);
        }
        cmd.args(args)
            .env(
                "GIT_LITERAL_PATHSPECS",
                if self.pathspec_magic { "0" } else { "1" },
            )
            .env("GIT_TERMINAL_PROMPT", "0")
            // The GIT_* strip above must not drop git_command's optional-lock opt-out.
            .env("GIT_OPTIONAL_LOCKS", "0")
            .process_group(0);
        if let Some(worktree) = &self.capture_worktree {
            cmd.env("GIT_WORK_TREE", worktree);
        }
        if let Some(index) = &self.index {
            cmd.env("GIT_INDEX_FILE", index);
        }
        if let Some(objects) = &self.objects {
            cmd.env("GIT_OBJECT_DIRECTORY", objects).env(
                "GIT_ALTERNATE_OBJECT_DIRECTORIES",
                quote_alternate(&self.alternates),
            );
        }
        cmd
    }
    fn output(&self, args: &[&str], cap: u64) -> io::Result<Vec<u8>> {
        let file = tempfile::tempfile()?;
        self.run_to(args, &file)?;
        let len = file.metadata()?.len();
        if len > cap {
            return Err(err("snapshot metadata exceeds cap"));
        }
        let mut bytes = Vec::with_capacity(len as usize);
        (&file).rewind()?;
        (&file).read_to_end(&mut bytes)?;
        Ok(bytes)
    }
    fn text(&self, args: &[&str]) -> io::Result<String> {
        let b = self.output(args, MAX_MANIFEST)?;
        String::from_utf8(b)
            .map(|s| s.trim_end().to_owned())
            .map_err(|_| err("non UTF-8 git metadata"))
    }
    fn command_error(&self, args: &[&str], mut stderr: &File) -> io::Error {
        let mut bytes = Vec::new();
        let detail = stderr
            .rewind()
            .and_then(|_| stderr.take(4096).read_to_end(&mut bytes));
        let message = if detail.is_ok() {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            "stderr unavailable".into()
        };
        err(&redacted(
            &self.redactor,
            &format!(
                "snapshot git command failed: git -C {:?} {:?}: {}",
                self.root,
                args,
                message.trim_end()
            ),
        ))
    }
    fn run_to(&self, args: &[&str], file: &File) -> io::Result<()> {
        if Instant::now() >= self.deadline {
            return Err(err("snapshot capture deadline"));
        }
        let stderr = tempfile::tempfile()?;
        let mut child = self
            .cmd(args)
            .stdin(Stdio::null())
            .stderr(stderr.try_clone()?)
            .stdout(file.try_clone()?)
            .timed_spawn()?;
        loop {
            if let Some(status) = child.try_wait()? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(self.command_error(args, &stderr))
                };
            }
            if Instant::now() >= self.deadline || file.metadata()?.len() > MAX_MANIFEST {
                let _ = nix::sys::signal::killpg(
                    nix::unistd::Pid::from_raw(child.id() as i32),
                    nix::sys::signal::Signal::SIGKILL,
                );
                let _ = child.wait();
                return Err(err("snapshot capture deadline"));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    fn member_with_copy(
        &self,
        args: &[&str],
        dest: &Path,
        cap: u64,
        copy: Option<&CopyHeader>,
    ) -> io::Result<Option<(u64, String, bool, u64)>> {
        if Instant::now() >= self.deadline {
            return Err(err("snapshot capture deadline"));
        }
        let stderr = tempfile::tempfile()?;
        let mut child = self
            .cmd(args)
            .stdin(Stdio::null())
            .stderr(stderr.try_clone()?)
            .stdout(Stdio::piped())
            .spawn()?;
        let (tx, watcher) = watch_deadline(&mut child, self.deadline)?;
        let result = (|| {
            let mut input = child
                .stdout
                .take()
                .ok_or_else(|| err("missing git stdout"))?;
            if let Some(copy) = copy {
                let mut input = io::BufReader::new(input);
                // Blob diffs supply only the hunks. All extended headers refer
                // to repository paths and the captured tree's actual modes.
                let mut line = Vec::new();
                loop {
                    line.clear();
                    if input.read_until(b'\n', &mut line)? == 0 || line.starts_with(b"@@ ") {
                        break;
                    }
                    if line.len() as u64 > MAX_MANIFEST {
                        return Err(err("snapshot diff header exceeds cap"));
                    }
                }
                let header = copy.render(!line.is_empty());
                let mut rewritten = io::Cursor::new(header.into_bytes())
                    .chain(io::Cursor::new(line))
                    .chain(input);
                redact_member(&mut rewritten, dest, cap, &self.redactor)
            } else {
                redact_member(&mut input, dest, cap, &self.redactor)
            }
        })();
        if !matches!(result, Ok(Some(_))) {
            let _ = child.kill();
        }
        let _ = tx.send(());
        let killed = watcher.join().unwrap_or(false);
        let status = child.wait()?;
        if killed {
            let _ = fs::remove_file(dest);
            return Err(err("snapshot capture deadline"));
        }
        if matches!(result, Ok(Some(_))) && !status.success() {
            return Err(self.command_error(args, &stderr));
        }
        if !matches!(result, Ok(Some(_))) {
            let _ = fs::remove_file(dest);
        }
        result
    }
}
// Git splits alternates on ':' unless the entry is C-quoted. Repository
// paths can contain provider host:port names, quotes, or non-UTF-8 bytes.
fn quote_alternate(path: &Path) -> String {
    let mut quoted = String::from("\"");
    for &b in path.as_os_str().as_bytes() {
        match b {
            b'"' => quoted.push_str("\\\""),
            b'\\' => quoted.push_str("\\\\"),
            32..=126 => quoted.push(b as char),
            _ => quoted.push_str(&format!("\\{b:03o}")),
        }
    }
    quoted.push('"');
    quoted
}

/// Git's default core.quotePath encoding, including octal UTF-8 bytes.
fn quote_patch_path(path: &str) -> String {
    if !path
        .bytes()
        .any(|b| !(32..127).contains(&b) || b == b'"' || b == b'\\')
    {
        return path.into();
    }
    let mut quoted = String::from("\"");
    for b in path.bytes() {
        match b {
            b'"' => quoted.push_str("\\\""),
            b'\\' => quoted.push_str("\\\\"),
            b'\n' => quoted.push_str("\\n"),
            b'\t' => quoted.push_str("\\t"),
            b'\r' => quoted.push_str("\\r"),
            7 => quoted.push_str("\\a"),
            8 => quoted.push_str("\\b"),
            11 => quoted.push_str("\\v"),
            12 => quoted.push_str("\\f"),
            32..=126 => quoted.push(b as char),
            _ => quoted.push_str(&format!("\\{b:03o}")),
        }
    }
    quoted.push('"');
    quoted
}
struct CopyHeader {
    source: String,
    target: String,
    similarity: u8,
    old_oid: String,
    new_oid: String,
    old_mode: String,
    new_mode: String,
}
impl CopyHeader {
    fn render(&self, hunks: bool) -> String {
        let a = quote_patch_path(&format!("a/{}", self.source));
        let b = quote_patch_path(&format!("b/{}", self.target));
        let mut header = format!(
            "diff --git {a} {b}\nsimilarity index {}%\ncopy from {}\ncopy to {}\n",
            self.similarity,
            quote_patch_path(&self.source),
            quote_patch_path(&self.target)
        );
        if self.old_mode != self.new_mode {
            header.push_str(&format!(
                "old mode {}\nnew mode {}\n",
                self.old_mode, self.new_mode
            ));
        }
        if hunks {
            header.push_str(&format!("index {}..{}", self.old_oid, self.new_oid));
            if self.old_mode == self.new_mode {
                header.push_str(&format!(" {}", self.old_mode));
            }
            header.push_str(&format!("\n--- {a}\n+++ {b}\n"));
        }
        header
    }
}

/// Each finite member has an independent redaction tail and bounded staging.
fn redact_member(
    input: &mut impl Read,
    dest: &Path,
    cap: u64,
    registry: &crate::redaction::Redactor,
) -> io::Result<Option<(u64, String, bool, u64)>> {
    let mut output = File::create(dest)?;
    let mut redactor = crate::redaction::StreamRedactor::with_redactor(registry.clone());
    let key = crate::redaction::StreamKey::new("snapshot", "finite", dest.to_string_lossy());
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut raw = 0u64;
    let mut binary = false;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read_limit = (cap.saturating_sub(raw).saturating_add(1)).min(buf.len() as u64) as usize;
        let n = input.read(&mut buf[..read_limit])?;
        if n == 0 {
            break;
        }
        raw = raw.saturating_add(n as u64);
        if raw > cap {
            return Ok(None);
        }
        binary |= buf[..n].contains(&0);
        let bytes = redactor.push(&key, &buf[..n], Instant::now());
        size += bytes.len() as u64;
        if size > cap {
            return Ok(None);
        }
        hash.update(&bytes);
        output.write_all(&bytes)?;
    }
    let tail = redactor.finish(&key);
    size += tail.len() as u64;
    if size > cap {
        return Ok(None);
    }
    hash.update(&tail);
    output.write_all(&tail)?;
    Ok(Some((size, super::hex(&hash.finalize()), binary, raw)))
}

/// Keep the child unreaped until the watcher joins so its pid cannot be reused.
/// A deadline kill takes precedence over errors from the interrupted pipes.
fn watch_deadline(
    child: &mut std::process::Child,
    deadline: Instant,
) -> io::Result<(std::sync::mpsc::Sender<()>, std::thread::JoinHandle<bool>)> {
    let pid = nix::unistd::Pid::from_raw(child.id() as i32);
    let kill_group = move || nix::sys::signal::killpg(pid, nix::sys::signal::Signal::SIGKILL);
    let (done, cancel) = std::sync::mpsc::channel();
    let watcher = std::thread::Builder::new()
        .spawn(move || {
            if cancel
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .is_ok()
            {
                return false;
            }
            let _ = kill_group();
            true
        })
        .inspect_err(|_| {
            // Thread exhaustion must leave no unsupervised Git process.
            if kill_group().is_err() {
                let _ = child.kill();
            }
            let _ = child.wait();
        })?;
    Ok((done, watcher))
}

/// One object reader per build, so file count does not multiply process launch cost.
struct BlobBatch {
    redactor: crate::redaction::Redactor,
    child: std::process::Child,
    input: std::process::ChildStdin,
    output: io::BufReader<std::process::ChildStdout>,
    done: std::sync::mpsc::Sender<()>,
    watcher: Option<std::thread::JoinHandle<bool>>,
}
impl BlobBatch {
    fn open(git: &Git) -> io::Result<Self> {
        if Instant::now() >= git.deadline {
            return Err(err("snapshot capture deadline"));
        }
        let mut child = git
            .cmd(&["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let input = child.stdin.take().unwrap();
        let output = io::BufReader::new(child.stdout.take().unwrap());
        let (done, watcher) = watch_deadline(&mut child, git.deadline)?;
        Ok(Self {
            redactor: git.redactor.clone(),
            child,
            input,
            output,
            done,
            watcher: Some(watcher),
        })
    }
    fn stop_watcher(&mut self) -> bool {
        let _ = self.done.send(());
        self.watcher
            .take()
            .is_some_and(|watcher| watcher.join().unwrap_or(false))
    }

    fn member(
        &mut self,
        oid: &str,
        size: u64,
        dest: &Path,
        cap: u64,
    ) -> io::Result<Option<(u64, String, bool, u64)>> {
        self.read_member(oid, size, dest, cap).map_err(|error| {
            if self.stop_watcher() {
                err("snapshot capture deadline")
            } else {
                error
            }
        })
    }

    fn read_member(
        &mut self,
        oid: &str,
        size: u64,
        dest: &Path,
        cap: u64,
    ) -> io::Result<Option<(u64, String, bool, u64)>> {
        if size > cap {
            return Ok(None);
        }
        writeln!(self.input, "{oid}")?;
        self.input.flush()?;
        let mut header = String::new();
        self.output.read_line(&mut header)?;
        if header.trim_end() != format!("{oid} blob {size}") {
            return Err(err("snapshot object header mismatch"));
        }
        let mut source = (&mut self.output).take(size);
        let result = redact_member(&mut source, dest, cap, &self.redactor)?;
        // Redaction expansion can omit output early. Drain only the admitted
        // remainder of this object, preserving the next batch response boundary.
        io::copy(&mut source, &mut io::sink())?;
        if source.limit() != 0 {
            return Err(err("snapshot object truncated"));
        }
        let mut newline = [0];
        self.output.read_exact(&mut newline)?;
        if newline != *b"\n" {
            return Err(err("snapshot object boundary mismatch"));
        }
        if result.is_none() {
            let _ = fs::remove_file(dest);
        }
        Ok(result)
    }
}
impl Drop for BlobBatch {
    fn drop(&mut self) {
        // Keep the pid unreaped until its deadline watcher has been cancelled.
        let _ = self.child.kill();
        self.stop_watcher();
        let _ = self.child.wait();
    }
}

/// `git status` of the live worktree. It reads against the observation's kept
/// index when that copy is current, so racily-clean entries are not hashed
/// again on every call, and never prepares one: the refresh would spend this
/// caller's deadline. Otherwise the real index is read without writing it.
fn live_status(git: &mut Git, worktree: &Path) -> io::Result<Vec<u8>> {
    const ARGS: [&str; 4] = ["status", "--porcelain=v2", "-z", "--untracked-files=all"];
    #[cfg(test)]
    if monitor::throwaway_observation() {
        return git.output(&ARGS, MAX_MANIFEST);
    }
    if git.index.is_none() {
        let kept = monitor::with_kept_observation_index(worktree, |index| {
            git.index = Some(index.to_path_buf());
            let status = git.output(&ARGS, MAX_MANIFEST);
            git.index = None;
            status
        });
        if let Some(status) = kept {
            return status;
        }
    }
    git.output(&ARGS, MAX_MANIFEST)
}
/// Full status bytes and nanosecond metadata detect same-numstat edits too.
pub fn change_key(ctx: &Context) -> io::Result<String> {
    let mut git = Git {
        root: ctx.worktree.clone(),
        index: None,
        capture_worktree: None,
        pathspec_magic: false,
        objects: None,
        alternates: ctx.repository.join("objects"),
        deadline: Instant::now() + Duration::from_secs(10),
        redactor: crate::redaction::global().clone(),
    };
    let status = live_status(&mut git, &ctx.worktree)?;
    let mut hash = Sha256::new();
    hash.update(&status);
    hash.update(git.text(&["rev-parse", "HEAD"])?);
    if let Some(base) = &ctx.base_ref {
        for rev in [
            format!("refs/heads/{base}"),
            format!("refs/remotes/origin/{base}"),
        ] {
            if let Ok(value) = git.text(&["rev-parse", "--verify", &rev]) {
                hash.update(value);
            }
        }
    }
    // Every status path, valid UTF-8 or not: an edit to a file the capture
    // cannot name still changes the key.
    for path in status_raw_paths(&status) {
        if let Ok(m) = fs::symlink_metadata(ctx.worktree.join(std::ffi::OsStr::from_bytes(path))) {
            for value in [
                m.len(),
                m.mtime() as u64,
                m.mtime_nsec() as u64,
                m.ctime() as u64,
                m.ctime_nsec() as u64,
                m.ino(),
                m.mode() as u64,
            ] {
                hash.update(value.to_be_bytes());
            }
        }
    }
    Ok(super::hex(&hash.finalize()))
}
/// Each `git status --porcelain=v2 -z` record's paths as raw bytes: its own
/// path, then a rename's source. Git writes paths unquoted and unconverted
/// under `-z`.
fn status_records(bytes: &[u8]) -> Vec<Vec<&[u8]>> {
    let mut records = bytes.split(|b| *b == 0);
    let mut out = Vec::new();
    while let Some(record) = records.next() {
        let fields = |n: usize| record.splitn(n, |b| *b == b' ').nth(n - 1);
        let path = match record.first() {
            Some(b'1') => fields(9),
            Some(b'2') => fields(10),
            Some(b'u') => fields(11),
            Some(b'?') => record.get(2..),
            _ => None,
        };
        let mut paths: Vec<&[u8]> = path.into_iter().collect();
        if record.first() == Some(&b'2') {
            paths.extend(records.next());
        }
        if !paths.is_empty() {
            out.push(paths);
        }
    }
    out
}
/// Every path the status names, rename sources included.
fn status_raw_paths(bytes: &[u8]) -> BTreeSet<&[u8]> {
    status_records(bytes).into_iter().flatten().collect()
}
/// The status paths live admission stages, and the raw paths it leaves out.
///
/// A path that is not UTF-8 cannot be a manifest entry; it is left out, so
/// one such file does not stop every other edit from being seen. A record is
/// admitted or left out whole: admitting one endpoint of a rename alone
/// would publish half of it as a deletion or an addition.
///
/// A left-out path that HEAD has (`in_head`) must stay at HEAD in the
/// HEAD-seeded scratch index. Staging a path nested in it, or one it is
/// nested in, swaps a file for a directory and evicts it, publishing its
/// deletion. One tree cannot hold both, so such a record is left out too,
/// and its own HEAD paths join the protected set; this repeats until stable.
fn status_paths(
    bytes: &[u8],
    in_head: impl Fn(&[u8]) -> bool,
) -> (BTreeSet<String>, BTreeSet<Vec<u8>>) {
    let records = status_records(bytes);
    let mut skipped: Vec<bool> = records
        .iter()
        .map(|record| record.iter().any(|p| std::str::from_utf8(p).is_err()))
        .collect();
    let mut protected: Vec<&[u8]> = Vec::new();
    let mut fresh: Vec<usize> = (0..records.len()).filter(|i| skipped[*i]).collect();
    while !fresh.is_empty() {
        for i in fresh.drain(..) {
            protected.extend(records[i].iter().copied().filter(|p| in_head(p)));
        }
        for (i, record) in records.iter().enumerate() {
            let evicts = !skipped[i]
                && record
                    .iter()
                    .any(|p| protected.iter().any(|s| nested_in(p, s) || nested_in(s, p)));
            if evicts {
                skipped[i] = true;
                fresh.push(i);
            }
        }
    }
    let mut paths = BTreeSet::new();
    let mut left_out = BTreeSet::new();
    for (record, skipped) in records.into_iter().zip(skipped) {
        for path in record {
            match std::str::from_utf8(path) {
                Ok(name) if !skipped => {
                    paths.insert(name.to_owned());
                }
                _ => {
                    left_out.insert(path.to_vec());
                }
            }
        }
    }
    (paths, left_out)
}
fn status_pairs(bytes: &[u8]) -> io::Result<BTreeMap<String, (String, ChangeKind)>> {
    let mut out = BTreeMap::new();
    let mut records = bytes.split(|b| *b == 0);
    while let Some(record) = records.next() {
        if record.first() != Some(&b'2') {
            continue;
        }
        let parts: Vec<_> = record.splitn(10, |b| *b == b' ').collect();
        if parts.len() != 10 {
            return Err(err("invalid rename status"));
        }
        let old = records.next().ok_or_else(|| err("missing old path"))?;
        let (Ok(new), Ok(old)) = (std::str::from_utf8(parts[9]), std::str::from_utf8(old)) else {
            continue;
        };
        out.insert(
            new.into(),
            (
                old.into(),
                if parts[8].starts_with(b"C") {
                    ChangeKind::Copied
                } else {
                    ChangeKind::Renamed
                },
            ),
        );
    }
    Ok(out)
}
/// What [`utf8_name_status`] splits a name-status listing into: the kept
/// records re-joined, the dropped records' raw paths, and every endpoint.
type NameStatusSplit = (Vec<u8>, BTreeSet<Vec<u8>>, Vec<Vec<u8>>);

/// `git diff --name-status -z` records whose paths are all UTF-8, re-joined,
/// plus the raw paths of the dropped records and every endpoint of every
/// record (dropped ones included).
fn utf8_name_status(bytes: &[u8]) -> io::Result<NameStatusSplit> {
    let mut kept = Vec::new();
    let mut dropped = BTreeSet::new();
    let mut endpoints = Vec::new();
    let mut records = bytes.split(|b| *b == 0).filter(|r| !r.is_empty());
    while let Some(status) = records.next() {
        let mut paths = vec![records.next().ok_or_else(|| err("missing diff path"))?];
        if matches!(status.first(), Some(b'C' | b'R')) {
            paths.push(records.next().ok_or_else(|| err("missing diff target"))?);
        }
        endpoints.extend(paths.iter().map(|p| p.to_vec()));
        if paths.iter().all(|p| std::str::from_utf8(p).is_ok()) {
            for field in std::iter::once(status).chain(paths) {
                kept.extend_from_slice(field);
                kept.push(0);
            }
        } else {
            dropped.extend(
                paths
                    .into_iter()
                    .filter(|p| std::str::from_utf8(p).is_err())
                    .map(<[u8]>::to_vec),
            );
        }
    }
    Ok((kept, dropped, endpoints))
}
/// `git diff --numstat -z` records whose paths are all UTF-8. A lossy key for
/// a non-UTF-8 name can equal a valid name and overwrite its counts.
fn utf8_numstat(bytes: &[u8]) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut records = bytes.split(|b| *b == 0).filter(|r| !r.is_empty());
    while let Some(record) = records.next() {
        let path = record.splitn(3, |b| *b == b'\t').nth(2).unwrap_or_default();
        let mut fields = vec![record];
        if path.is_empty() {
            // A rename or copy: `adds\tdels\t`, then the source and the target.
            fields.extend(records.next());
            fields.extend(records.next());
        }
        let utf8 = std::iter::once(path)
            .chain(fields.iter().skip(1).copied())
            .all(|p| std::str::from_utf8(p).is_ok());
        if utf8 {
            for field in fields {
                kept.extend_from_slice(field);
                kept.push(0);
            }
        }
    }
    kept
}
/// `path` lies below the directory `ancestor`.
fn nested_in(path: &[u8], ancestor: &[u8]) -> bool {
    path.len() > ancestor.len() && path.starts_with(ancestor) && path[ancestor.len()] == b'/'
}
/// Most literal exclusions one patch member's pathspec may carry.
const MAX_MEMBER_EXCLUSIONS: usize = 1000;
/// Pathspecs that select exactly `endpoints` (a target and its rename
/// source). A plain pathspec also selects everything under the path, which
/// after a directory/file swap is another entry's change. Each endpoint's
/// descendants are excluded as a whole unless the other endpoint is one of
/// them; then every other changed path below it is excluded by name. `None`
/// when that list is too long for an argv or names a non-UTF-8 path.
fn member_pathspecs(endpoints: &[&str], changed: &[Vec<u8>]) -> Option<Vec<String>> {
    let mut specs: Vec<String> = endpoints
        .iter()
        .map(|e| format!(":(literal,top){e}"))
        .collect();
    for endpoint in endpoints {
        let prefix = format!("{endpoint}/");
        let nested = endpoints.iter().any(|other| other.starts_with(&prefix));
        if !nested {
            specs.push(format!(":(literal,top,exclude){prefix}"));
            continue;
        }
        let mut excluded = BTreeSet::new();
        for path in changed {
            if !path.starts_with(prefix.as_bytes()) {
                continue;
            }
            let path = std::str::from_utf8(path).ok()?;
            if !endpoints.contains(&path) {
                excluded.insert(path);
            }
        }
        if excluded.len() > MAX_MEMBER_EXCLUSIONS {
            return None;
        }
        specs.extend(
            excluded
                .into_iter()
                .map(|p| format!(":(literal,top,exclude){p}")),
        );
    }
    Some(specs)
}
fn redacted(redactor: &crate::redaction::Redactor, s: &str) -> String {
    String::from_utf8_lossy(&redactor.redact_bytes(s.as_bytes())).into_owned()
}
fn tree_objects(git: &Git, tree: &str) -> io::Result<BTreeMap<String, (String, u64)>> {
    let data = git.output(&["ls-tree", "-r", "-l", "-z", tree], MAX_MANIFEST)?;
    let mut out = BTreeMap::new();
    for entry in data.split(|b| *b == 0).filter(|e| !e.is_empty()) {
        let tab = entry
            .iter()
            .position(|b| *b == b'\t')
            .ok_or_else(|| err("bad tree entry"))?;
        let header = std::str::from_utf8(&entry[..tab]).map_err(|_| err("bad tree metadata"))?;
        let parts: Vec<_> = header.split_whitespace().collect();
        if parts.len() != 4 {
            return Err(err("bad tree metadata"));
        }
        // A non-UTF-8 path cannot be a manifest entry, so nothing looks it up.
        let Ok(path) = std::str::from_utf8(&entry[tab + 1..]) else {
            continue;
        };
        if parts[1] == "blob" {
            out.insert(
                path.to_owned(),
                (
                    parts[2].to_owned(),
                    parts[3].parse().map_err(|_| err("bad blob size"))?,
                ),
            );
        }
    }
    Ok(out)
}
/// How long one capture may run, all of its git commands together.
const CAPTURE_DEADLINE: Duration = Duration::from_secs(55);

/// Capture and build into a private directory; its private ODB is removed on every return path.
pub fn build(
    ctx: &Context,
    scope: &str,
    sha: Option<&str>,
    cap: u64,
    dir: &Path,
) -> io::Result<(PathBuf, Manifest)> {
    build_with_redactor(
        ctx,
        scope,
        sha,
        cap,
        dir,
        crate::redaction::global(),
        CAPTURE_DEADLINE,
    )
}

fn build_with_redactor(
    ctx: &Context,
    scope: &str,
    sha: Option<&str>,
    cap: u64,
    dir: &Path,
    redactor: &crate::redaction::Redactor,
    deadline: Duration,
) -> io::Result<(PathBuf, Manifest)> {
    if scope != "commit" {
        ctx.verify()?;
    }
    // Sandboxed git cannot read runtime-private .unc storage. This mode-0700
    // scratch directory contains only capture inputs/objects, never credentials;
    // TempDir removes it on success and every error path. ZIPs stay in `dir`.
    let private = tempfile::Builder::new().prefix("unc-snapshot-").tempdir()?;
    let mut git = Git {
        root: if scope == "commit" {
            ctx.repository.clone()
        } else {
            ctx.worktree.clone()
        },
        index: None,
        capture_worktree: None,
        pathspec_magic: false,
        objects: None,
        alternates: ctx.repository.join("objects"),
        deadline: Instant::now() + deadline,
        redactor: redactor.clone(),
    };
    let head = if let Some(sha) = sha {
        sha.to_owned()
    } else {
        git.text(&["rev-parse", "HEAD"])?
    };
    // `HEAD` when detached: a validator reviews a Result commit detached in its
    // own Branch worktree, which is still that agent's work to capture.
    let branch = if scope != "commit" {
        Some(git.text(&["rev-parse", "--symbolic-full-name", "HEAD"])?)
    } else {
        None
    };
    if branch
        .as_ref()
        .is_some_and(|b| b != "HEAD" && b != &format!("refs/heads/{}", ctx.branch))
    {
        return Err(err("snapshot worktree switched branch"));
    }
    let base = if scope == "commit" {
        git.text(&["rev-parse", &format!("{head}^1")])
            .unwrap_or_else(|_| monitor::EMPTY_TREE_OID.into())
    } else if scope == "task" {
        monitor::fork_point(
            &ctx.worktree,
            ctx.base_ref
                .as_deref()
                .ok_or_else(|| err("missing task base"))?,
            &head,
        )
        .ok_or_else(|| err("missing fork point"))?
    } else {
        head.clone()
    };
    let mut excluded = BTreeMap::new();
    let mut pairs = BTreeMap::new();
    let mut excluded_sources = BTreeSet::new();
    // Raw paths no manifest entry can name (not UTF-8), counted as omitted.
    let mut unnamed: BTreeSet<Vec<u8>> = BTreeSet::new();
    let tree = if scope == "commit" {
        head.clone()
    } else {
        let status = live_status(&mut git, &ctx.worktree)?;
        let repo = git2::Repository::open(&ctx.worktree).map_err(io::Error::other)?;
        let head_tree = git2::Oid::from_str(&head)
            .and_then(|oid| repo.find_commit(oid)?.tree())
            .map_err(io::Error::other)?;
        let in_head = |path: &[u8]| {
            head_tree
                .get_path(Path::new(std::ffi::OsStr::from_bytes(path)))
                .is_ok()
        };
        let (paths, skipped) = status_paths(&status, in_head);
        unnamed = skipped;
        pairs = status_pairs(&status)?;
        let mut sizes: Vec<_> = paths
            .into_iter()
            .filter(|p| !crate::worktree::is_internal_path(Path::new(p)))
            .map(|p| {
                let size = fs::symlink_metadata(ctx.worktree.join(&p))
                    .map(|m| m.len())
                    .unwrap_or(0);
                (size, p)
            })
            .collect();
        sizes.sort();
        let blocked = monitor::internal_pair_paths(&ctx.worktree);
        sizes.retain(|(_, p)| !blocked.iter().any(|b| b == Path::new(p)));
        let mut admitted = Vec::new();
        let mut used = 0u64;
        for (size, path) in sizes {
            if size <= cap && used.saturating_add(size) <= cap {
                used += size;
                admitted.push((path, size));
            } else {
                excluded.insert(path, size);
            }
        }
        for (new, (old, kind)) in &pairs {
            if *kind == ChangeKind::Renamed && excluded.contains_key(new) {
                excluded_sources.insert(old.clone());
            }
        }
        admitted.retain(|(path, _)| !excluded_sources.contains(path));
        let objects = private.path().join("objects");
        fs::create_dir(&objects)?;
        git.objects = Some(objects);
        git.index = Some(private.path().join("index"));
        git.text(&["read-tree", &head])?;
        if !admitted.is_empty() {
            // Freeze admitted source bytes under their admission sizes. A writer
            // growing a file cannot make git consume unbounded worktree input.
            // Git resolves attributes from the seeded index when an unchanged
            // .gitattributes is absent here; admitted attribute edits are copied.
            let capture = private.path().join("capture");
            fs::create_dir(&capture)?;
            let root = crate::safe_remove::PinnedRoot::admit(&ctx.worktree, false)?;
            let list = private.path().join("paths");
            let mut file = File::create(&list)?;
            for (p, size) in admitted {
                let source = ctx.worktree.join(&p);
                let dest = capture.join(&p);
                // A path whose parent became a file (`NotADirectory`) is as
                // gone as a missing one, and so is a tracked file replaced by
                // a plain directory: status lists that directory's files on
                // their own. Only a directory with a `.git` is a submodule.
                let meta = match fs::symlink_metadata(&source) {
                    Ok(meta)
                        if meta.is_dir() && fs::symlink_metadata(source.join(".git")).is_err() =>
                    {
                        None
                    }
                    Ok(meta) => Some(meta),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                        ) =>
                    {
                        None
                    }
                    Err(e) => return Err(e),
                };
                if let Some(meta) = meta {
                    fs::create_dir_all(dest.parent().unwrap())?;
                    if meta.is_file() {
                        let mut input = root.open_regular(Path::new(&p))?;
                        let mut output = File::create(&dest)?;
                        let copied =
                            io::copy(&mut (&mut input).take(size.saturating_add(1)), &mut output)?;
                        if copied > size {
                            drop(output);
                            fs::remove_file(&dest)?;
                            excluded.insert(p, meta.len().max(copied));
                            continue;
                        }
                        output.set_permissions(fs::Permissions::from_mode(meta.mode() & 0o777))?;
                    } else if meta.file_type().is_symlink() {
                        let target = fs::read_link(&source)?;
                        if target.as_os_str().len() as u64 > size {
                            excluded.insert(p, target.as_os_str().len() as u64);
                            continue;
                        }
                        std::os::unix::fs::symlink(target, &dest)?;
                    } else if meta.is_dir() {
                        // Submodules contribute only their gitlink, not their
                        // working files. Their existing object directory supplies HEAD.
                        let sub = git2::Repository::open(&source).map_err(io::Error::other)?;
                        fs::create_dir(&dest)?;
                        fs::write(
                            dest.join(".git"),
                            format!("gitdir: {}\n", sub.path().display()),
                        )?;
                    } else {
                        return Err(err("unsupported snapshot source type"));
                    }
                }
                file.write_all(p.as_bytes())?;
                file.write_all(&[0])?;
            }
            drop(file);
            if fs::metadata(&list)?.len() > 0 {
                git.capture_worktree = Some(capture);
                git.text(&[
                    "add",
                    "-A",
                    &format!("--pathspec-from-file={}", list.display()),
                    "--pathspec-file-nul",
                ])?;
                git.capture_worktree = None;
            }
        }
        git.text(&["write-tree"])?
    };
    #[cfg(test)]
    AFTER_CAPTURE.with(|hook| {
        if let Some(hook) = hook.borrow_mut().take() {
            hook();
        }
    });
    let names = git.output(
        &[
            "diff",
            "--no-ext-diff",
            "--name-status",
            "-M",
            "-C",
            "-z",
            &base,
            &tree,
        ],
        MAX_MANIFEST,
    )?;
    let (names, dropped, changed) = utf8_name_status(&names)?;
    unnamed.extend(dropped);
    let mut copy_scores = BTreeMap::new();
    let mut records = names.split(|b| *b == 0).filter(|r| !r.is_empty());
    while let Some(status) = records.next() {
        records.next().ok_or_else(|| err("missing diff path"))?;
        if matches!(status.first(), Some(b'C' | b'R')) {
            let target = records.next().ok_or_else(|| err("missing diff target"))?;
            if status[0] == b'C' {
                copy_scores.insert(
                    String::from_utf8_lossy(target).into_owned(),
                    String::from_utf8_lossy(&status[1..])
                        .parse::<u8>()
                        .map_err(|_| err("invalid copy score"))?,
                );
            }
        }
    }
    let stats = monitor::numstat_by_path(&String::from_utf8_lossy(&utf8_numstat(&git.output(
        &[
            "diff",
            "--no-ext-diff",
            "--numstat",
            "-M",
            "-C",
            "-z",
            &base,
            &tree,
        ],
        MAX_MANIFEST,
    )?)));
    let conflicts = if scope == "commit" {
        monitor::merge_conflict_paths(&ctx.repository, &head)
    } else {
        None
    };
    let mut entries = monitor::parse_name_status_z(&String::from_utf8_lossy(&names));
    entries.retain(|(_, p, o)| {
        conflicts.as_ref().is_none_or(|allow| {
            allow.contains(p) || o.as_ref().is_some_and(|old| allow.contains(old))
        })
    });
    entries.retain(|(_, path, old)| {
        !crate::worktree::is_internal_path(path)
            && old
                .as_ref()
                .is_none_or(|p| !crate::worktree::is_internal_path(p))
            && !excluded.contains_key(&path.to_string_lossy().to_string())
            && !excluded_sources.contains(path.to_string_lossy().as_ref())
    });
    let old_objects = tree_objects(&git, &base)?;
    let new_objects = tree_objects(&git, &tree)?;
    // Estimate patch input sizes before extraction: patches have priority and the
    // largest original inputs are omitted first when the cap is tight.
    entries.sort_by_key(|(_, path, old)| {
        let old = old_objects
            .get(old.as_deref().unwrap_or(path).to_string_lossy().as_ref())
            .map_or(0, |o| o.1);
        let new = new_objects
            .get(path.to_string_lossy().as_ref())
            .map_or(0, |o| o.1);
        (old.saturating_add(new), path.clone())
    });
    let total_files = entries.len() + excluded.len();
    entries.truncate(MAX_FILES);
    let mut manifest = Manifest {
        version: 1,
        scope: scope.into(),
        commit_sha: sha.map(str::to_owned),
        base: Some(base.clone()),
        head: if scope == "commit" {
            Some(head.clone())
        } else {
            None
        },
        base_ref: ctx.base_ref.as_ref().map(|b| redacted(redactor, b)),
        uncommitted_included: scope != "commit",
        captured_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        content_hash: String::new(),
        files_omitted: total_files.saturating_sub(MAX_FILES) + unnamed.len(),
        files: Vec::new(),
    };
    let members = private.path().join("members");
    fs::create_dir(&members)?;
    let mut staged: BTreeMap<String, (PathBuf, u64, String)> = BTreeMap::new();
    let mut used = 0u64;
    let mut original_sizes = BTreeMap::new();
    let mut blobs = Vec::new();
    // Diffs have admission priority over old/new content. Extraction is bounded even when a patch expands.
    for (kind, path, old_path) in entries {
        let path = path.to_str().ok_or_else(|| err("non UTF-8 path"))?;
        let old_path = old_path
            .as_deref()
            .map(|p| p.to_str().ok_or_else(|| err("non UTF-8 path")))
            .transpose()?;
        let stat = stats.get(Path::new(path)).copied().unwrap_or_default();
        let n = manifest.files.len();
        let mut f = SnapshotFile {
            path: redacted(redactor, path),
            old_path: old_path.map(|path| redacted(redactor, path)),
            kind,
            binary: stat.binary,
            additions: Some(stat.additions),
            deletions: Some(stat.deletions),
            size: None,
            mime_type: None,
            diff: None,
            old: None,
            new: None,
            omitted: Vec::new(),
        };
        let old = old_objects.get(old_path.unwrap_or(path)).cloned();
        let new = new_objects.get(path).cloned();
        f.size = new
            .as_ref()
            .map(|o| o.1)
            .or_else(|| old.as_ref().map(|o| o.1));
        if !f.binary {
            let name = format!("f/{n}.diff");
            let dest = members.join(format!("{n}.diff"));
            // A copy's source is not part of its patch: selecting it would
            // also select the source's own edit.
            let source = old_path.filter(|_| kind != ChangeKind::Copied);
            let endpoints: Vec<&str> = std::iter::once(path).chain(source).collect();
            let pathspecs = member_pathspecs(&endpoints, &changed);
            let mut args = vec![
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "-p",
                "-M",
                "-C",
                &base,
                &tree,
                "--",
            ];
            args.extend(pathspecs.iter().flatten().map(String::as_str));
            let mut copy_header = None;
            if kind == ChangeKind::Copied {
                // A pathspec containing a copy's source can also select that
                // source's independent edit. Compare this file's object pair
                // directly; the manifest supplies its source/target names.
                if let (Some((old, _)), Some((new, _))) = (&old, &new) {
                    args = vec![
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-color",
                        "-p",
                        old,
                        new,
                    ];
                    let source = old_path.ok_or_else(|| err("missing copy source"))?;
                    let mode = |tree: &str, path: &str| -> io::Result<String> {
                        let entry = git.text(&["ls-tree", tree, "--", path])?;
                        Ok(entry
                            .split(' ')
                            .next()
                            .ok_or_else(|| err("missing copy mode"))?
                            .into())
                    };
                    copy_header = Some(CopyHeader {
                        source: source.into(),
                        target: path.into(),
                        similarity: *copy_scores
                            .get(path)
                            .ok_or_else(|| err("missing copy score"))?,
                        old_oid: old.clone(),
                        new_oid: new.clone(),
                        old_mode: mode(&base, source)?,
                        new_mode: mode(&tree, path)?,
                    });
                }
            }
            git.pathspec_magic = copy_header.is_none();
            let member = if copy_header.is_none() && pathspecs.is_none() {
                None
            } else {
                git.member_with_copy(&args, &dest, cap.saturating_sub(used), copy_header.as_ref())?
            };
            git.pathspec_magic = false;
            match member {
                Some((len, hash, _, raw)) => {
                    original_sizes.insert(name.clone(), raw);
                    used += len;
                    staged.insert(name.clone(), (dest, len, hash));
                    f.diff = Some(name);
                }
                None => f.omitted.push("diff".into()),
            }
        }
        for (side, source) in [("old", old), ("new", new)] {
            if let Some((oid, size)) = source {
                blobs.push((size, n, side, oid));
            }
        }
        manifest.files.push(f);
    }
    for (path, size) in excluded {
        if manifest.files.len() >= MAX_FILES {
            break;
        }
        let index = manifest.files.len();
        let pair = pairs.get(&path);
        let old_path = pair.map(|(old, _)| old.as_str()).unwrap_or(&path);
        if let Some((oid, size)) = old_objects.get(old_path) {
            blobs.push((*size, index, "old", oid.clone()));
        }
        let has_old = old_objects.contains_key(old_path);
        manifest.files.push(SnapshotFile {
            path: redacted(redactor, &path),
            old_path: pair.map(|(old, _)| redacted(redactor, old)),
            kind: pair.map(|(_, kind)| *kind).unwrap_or(if has_old {
                ChangeKind::Modified
            } else {
                ChangeKind::Added
            }),
            binary: false,
            additions: None,
            deletions: None,
            size: Some(size),
            mime_type: None,
            diff: None,
            old: None,
            new: None,
            omitted: vec!["diff".into(), "new".into()],
        });
    }
    blobs.sort();
    let mut batch = BlobBatch::open(&git)?;
    for (size, n, side, oid) in blobs {
        let name = format!("f/{n}.{side}");
        let dest = members.join(format!("{n}.{side}"));
        let f = &mut manifest.files[n];
        if size > cap.saturating_sub(used) {
            f.omitted.push(side.into());
            continue;
        }
        match batch.member(&oid, size, &dest, cap.saturating_sub(used))? {
            Some((len, hash, binary, _)) => {
                original_sizes.insert(name.clone(), size);
                used += len;
                f.binary |= binary;
                staged.insert(name.clone(), (dest, len, hash));
                if side == "old" {
                    f.old = Some(name);
                } else {
                    f.new = Some(name);
                }
            }
            None => f.omitted.push(side.into()),
        }
    }
    drop(batch);
    if scope != "commit"
        && (git.text(&["rev-parse", "HEAD"])? != head
            || Some(git.text(&["rev-parse", "--symbolic-full-name", "HEAD"])?) != branch)
    {
        return Err(err("snapshot HEAD changed during capture"));
    }
    if scope != "commit" {
        ctx.verify()?;
    }
    let artifact = tempfile::Builder::new().suffix(".zip").tempfile_in(dir)?;
    let archive = artifact.path().to_owned();
    loop {
        manifest.content_hash.clear();
        let mut canonical = serde_json::to_value(&manifest)?;
        canonical.as_object_mut().unwrap().remove("capturedAt");
        canonical.as_object_mut().unwrap().remove("contentHash");
        let mut hash = Sha256::new();
        hash.update(serde_json::to_vec(&canonical)?);
        for f in &manifest.files {
            for name in [&f.diff, &f.old, &f.new].into_iter().flatten() {
                hash.update(staged[name].2.as_bytes());
            }
        }
        manifest.content_hash = super::hex(&hash.finalize());
        let json = serde_json::to_vec(&manifest)?;
        if json.len() as u64 > cap.min(MAX_MANIFEST) {
            return Err(err("snapshot manifest exceeds cap"));
        }
        if used + json.len() as u64 <= cap {
            let mut zip = zip::ZipWriter::new(io::BufWriter::new(File::create(&archive)?));
            let options =
                zip::write::SimpleFileOptions::default().large_file(cap > u32::MAX as u64);
            zip.start_file(
                "manifest.json",
                options.compression_method(zip::CompressionMethod::Deflated),
            )?;
            zip.write_all(&json)?;
            for f in &manifest.files {
                for name in [&f.diff, &f.old, &f.new].into_iter().flatten() {
                    let (path, _, _) = &staged[name];
                    let method = if f.binary && !name.ends_with(".diff") {
                        zip::CompressionMethod::Stored
                    } else {
                        zip::CompressionMethod::Deflated
                    };
                    zip.start_file(name, options.compression_method(method))?;
                    io::copy(&mut File::open(path)?, &mut zip)?;
                }
            }
            let mut file = zip.finish()?;
            file.flush()?;
            file.get_ref().sync_all()?;
            if fs::metadata(&archive)?.len() <= cap {
                let (_, archive) = artifact.keep().map_err(|e| e.error)?;
                return Ok((archive, manifest));
            }
        }
        // Omit original-size largest content first, then patches, until both caps fit.
        let candidate = staged
            .iter()
            .filter(|(name, _)| !name.ends_with(".diff"))
            .max_by_key(|(name, _)| original_sizes[*name])
            .or_else(|| staged.iter().max_by_key(|(name, _)| original_sizes[*name]))
            .map(|(name, _)| name.clone());
        let Some(name) = candidate else {
            let _ = fs::remove_file(&archive);
            return Err(err("snapshot archive exceeds cap"));
        };
        let (path, size, _) = staged.remove(&name).unwrap();
        let _ = fs::remove_file(path);
        used -= size;
        for f in &mut manifest.files {
            for (side, slot) in [
                ("diff", &mut f.diff),
                ("old", &mut f.old),
                ("new", &mut f.new),
            ] {
                if slot.as_ref() == Some(&name) {
                    *slot = None;
                    f.omitted.push(side.into());
                }
            }
        }
    }
}

#[cfg(test)]
thread_local! { static AFTER_CAPTURE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = std::cell::RefCell::new(None); }
#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use uuid::Uuid;
    // Finite stream tails conservatively mask secret prefixes. Keep fixture
    // bytes independent of secrets registered by concurrent runtime tests.
    fn build(
        ctx: &Context,
        scope: &str,
        sha: Option<&str>,
        cap: u64,
        dir: &Path,
    ) -> io::Result<(PathBuf, Manifest)> {
        build_with_redactor(
            ctx,
            scope,
            sha,
            cap,
            dir,
            &crate::redaction::Redactor::default(),
            CAPTURE_DEADLINE,
        )
    }
    #[test]
    fn live_capture_with_landlock_and_protected_queue() {
        const CHILD: &str = "UNC_SNAPSHOT_LANDLOCK_TEST";
        if std::env::var_os(CHILD).is_none() {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "snapshot::builder::tests::live_capture_with_landlock_and_protected_queue",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        if crate::sandbox::kernel_abi().is_none_or(|abi| abi < crate::sandbox::MIN_ABI) {
            return;
        }
        let (dir, ctx, _) = fixture();
        let sandbox = crate::sandbox::install(&dir.path().join("repos"), dir.path()).unwrap();
        assert!(sandbox.abi().is_some());
        let output = dir.path().join(".unc/snapshots/queue");
        fs::create_dir_all(&output).unwrap();
        fs::write(ctx.worktree.join("a.txt"), "sandbox capture\n").unwrap();
        let (archive, manifest) = build(&ctx, "task", None, 1024 * 1024, &output).unwrap();
        assert!(archive.starts_with(&output));
        assert_eq!(manifest.files[0].path, "a.txt");
        assert!(manifest.files[0].new.is_some());
    }

    #[test]
    fn batch_distinguishes_a_deadline_kill_from_a_bad_object_header() {
        let (dir, ctx, _) = fixture();
        let git = Git {
            root: ctx.worktree,
            index: None,
            capture_worktree: None,
            pathspec_magic: false,
            objects: None,
            alternates: ctx.repository.join("objects"),
            deadline: Instant::now() + CAPTURE_DEADLINE,
            redactor: crate::redaction::Redactor::default(),
        };
        let dest = dir.path().join("blob");
        let mut batch = BlobBatch::open(&git).unwrap();
        let error = batch.member("missing-object", 1, &dest, 10).unwrap_err();
        assert_eq!(error.to_string(), "snapshot object header mismatch");

        let mut batch = BlobBatch::open(&git).unwrap();
        assert!(!batch.stop_watcher());
        let (done, watcher) = watch_deadline(&mut batch.child, Instant::now()).unwrap();
        batch.done = done;
        batch.watcher = Some(watcher);
        // Wait for EOF without reaping the child or racing the watchdog.
        assert!(batch.output.fill_buf().unwrap().is_empty());
        let error = batch.member("missing-object", 1, &dest, 10).unwrap_err();
        assert_eq!(error.to_string(), "snapshot capture deadline");
    }

    #[test]
    fn git_failure_identifies_command_and_bounded_redacted_stderr() {
        let (_dir, ctx, _) = fixture();
        let redactor = crate::redaction::Redactor::default();
        redactor.register(b"snapshot-secret-value").unwrap();
        let git = Git {
            root: ctx.worktree,
            index: None,
            capture_worktree: None,
            pathspec_magic: false,
            objects: None,
            alternates: ctx.repository.join("objects"),
            deadline: Instant::now() + Duration::from_secs(10),
            redactor,
        };
        let error = git
            .text(&["rev-parse", "--verify", "missing-snapshot-ref"])
            .unwrap_err()
            .to_string();
        assert!(error.contains("rev-parse"));
        assert!(error.contains("fatal:"));
        let mut stderr = tempfile::tempfile().unwrap();
        stderr.write_all(b"snapshot-secret-value\n").unwrap();
        stderr.write_all(&vec![b'x'; 8000]).unwrap();
        let error = git.command_error(&["show"], &stderr).to_string();
        assert!(!error.contains("snapshot-secret-value"));
        assert!(error.contains("[redacted]"));
        assert!(error.len() < 4500);
    }

    fn git(root: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().into()
    }
    fn fixture() -> (tempfile::TempDir, Context, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("snapshot:fixture-\"-")
            .tempdir()
            .unwrap();
        let wt = dir.path().join("wt");
        fs::create_dir(&wt).unwrap();
        git(&wt, &["init", "-b", "main"]);
        git(&wt, &["config", "user.email", "snapshot@example.test"]);
        git(&wt, &["config", "user.name", "snapshot"]);
        // A developer's global signing setting must not reach fixture commits.
        git(&wt, &["config", "commit.gpgsign", "false"]);
        fs::write(wt.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        git(&wt, &["add", "."]);
        git(&wt, &["commit", "-qm", "base"]);
        git(&wt, &["branch", "base"]);
        let metadata = fs::metadata(&wt).unwrap();
        let ctx = Context {
            agent_id: "1".into(),
            execution_generation: 1,
            spawn_incarnation_id: Uuid::new_v4(),
            worktree: wt.clone(),
            repository: wt.join(".git"),
            branch: "main".into(),
            base_ref: Some("base".into()),
            device: metadata.dev(),
            inode: metadata.ino(),
        };
        let output = dir.path().join("build");
        fs::create_dir(&output).unwrap();
        (dir, ctx, output)
    }
    fn member(zip: &Path, name: &str) -> Vec<u8> {
        let mut zip = zip::ZipArchive::new(File::open(zip).unwrap()).unwrap();
        let mut bytes = Vec::new();
        zip.by_name(name).unwrap().read_to_end(&mut bytes).unwrap();
        bytes
    }
    fn diff_headers(zip: &Path, f: &SnapshotFile) -> Vec<String> {
        let diff = String::from_utf8(member(zip, f.diff.as_ref().unwrap())).unwrap();
        diff.lines()
            .filter(|l| l.starts_with("diff --git "))
            .map(str::to_owned)
            .collect()
    }
    fn file<'a>(m: &'a Manifest, path: &str) -> &'a SnapshotFile {
        m.files
            .iter()
            .find(|f| f.path == path)
            .unwrap_or_else(|| panic!("{path} missing from {:?}", m.files))
    }
    fn tree_listing(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
            for entry in fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.file_name().is_some_and(|n| n == ".git") {
                    continue;
                }
                if path.is_dir() {
                    walk(root, &path, out);
                } else {
                    let rel = path.strip_prefix(root).unwrap().to_path_buf();
                    out.insert(rel, fs::read(&path).unwrap());
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(root, root, &mut out);
        out
    }
    /// Every patch member, concatenated in manifest order the way review
    /// serves them, applied to a checkout of the base reproduces the worktree.
    fn assert_members_apply(ctx: &Context, zip: &Path, m: &Manifest) {
        let scratch = tempfile::tempdir().unwrap();
        let checkout = scratch.path().join("checkout");
        let out = Command::new("git")
            .arg("clone")
            .arg("-q")
            .arg(&ctx.worktree)
            .arg(&checkout)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        git(&checkout, &["checkout", "-q", m.base.as_deref().unwrap()]);
        let mut patch = Vec::new();
        for f in &m.files {
            patch.extend(member(zip, f.diff.as_ref().unwrap()));
        }
        let patch_file = scratch.path().join("members.diff");
        fs::write(&patch_file, &patch).unwrap();
        git(&checkout, &["apply", patch_file.to_str().unwrap()]);
        assert_eq!(
            tree_listing(&checkout),
            tree_listing(&ctx.worktree),
            "{}",
            String::from_utf8_lossy(&patch)
        );
    }
    fn commit_all(ctx: &Context, message: &str) {
        git(&ctx.worktree, &["add", "-A"]);
        git(&ctx.worktree, &["commit", "-qm", message]);
    }
    const LINES: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";

    #[test]
    fn a_directory_replaced_by_a_file_keeps_each_patch_member_to_its_own_path() {
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("child"), LINES).unwrap();
        fs::write(folder.join(".mcp.json"), "{\"internal\":true}\n").unwrap();
        commit_all(&ctx, "folder");
        fs::remove_dir_all(&folder).unwrap();
        fs::write(&folder, "now a file\n").unwrap();

        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(file(&m, "folder/child").kind, ChangeKind::Deleted);
        assert_eq!(file(&m, "folder").kind, ChangeKind::Added);
        assert!(m.files.iter().all(|f| !f.path.contains(".mcp.json")));
        assert_eq!(
            diff_headers(&zip, file(&m, "folder")),
            vec!["diff --git a/folder b/folder"]
        );
        assert_eq!(
            diff_headers(&zip, file(&m, "folder/child")),
            vec!["diff --git a/folder/child b/folder/child"]
        );
        for f in &m.files {
            let diff = member(&zip, f.diff.as_ref().unwrap());
            assert!(!String::from_utf8_lossy(&diff).contains(".mcp.json"));
        }
    }

    #[test]
    fn directory_and_file_swaps_produce_members_that_apply_to_the_base() {
        // A tracked directory replaced by a file.
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("child"), LINES).unwrap();
        commit_all(&ctx, "folder");
        fs::remove_dir_all(&folder).unwrap();
        fs::write(&folder, "now a file\n").unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(
            diff_headers(&zip, file(&m, "folder")),
            vec!["diff --git a/folder b/folder"]
        );
        assert_members_apply(&ctx, &zip, &m);

        // A tracked file replaced by a directory.
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::write(&folder, "a file\n").unwrap();
        commit_all(&ctx, "folder");
        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("child"), "now in a directory\n").unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(file(&m, "folder").kind, ChangeKind::Deleted);
        assert_eq!(
            diff_headers(&zip, file(&m, "folder")),
            vec!["diff --git a/folder b/folder"]
        );
        assert_eq!(
            diff_headers(&zip, file(&m, "folder/child")),
            vec!["diff --git a/folder/child b/folder/child"]
        );
        assert_members_apply(&ctx, &zip, &m);
    }

    #[test]
    fn a_rename_into_or_out_of_its_own_directory_keeps_both_endpoints() {
        // `folder` moves to `folder/child`, next to an unrelated new file.
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::write(&folder, LINES).unwrap();
        commit_all(&ctx, "folder");
        let moved = ctx.worktree.join("moved");
        fs::rename(&folder, &moved).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::rename(&moved, folder.join("child")).unwrap();
        fs::write(folder.join("new"), "sibling\n").unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let renamed = file(&m, "folder/child");
        assert_eq!(renamed.kind, ChangeKind::Renamed);
        assert_eq!(renamed.old_path.as_deref(), Some("folder"));
        assert_eq!(
            diff_headers(&zip, renamed),
            vec!["diff --git a/folder b/folder/child"]
        );
        assert_eq!(
            diff_headers(&zip, file(&m, "folder/new")),
            vec!["diff --git a/folder/new b/folder/new"]
        );
        assert_members_apply(&ctx, &zip, &m);

        // `folder/child` moves up to `folder`.
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("child"), LINES).unwrap();
        commit_all(&ctx, "folder");
        let moved = ctx.worktree.join("moved");
        fs::rename(folder.join("child"), &moved).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::rename(&moved, &folder).unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let renamed = file(&m, "folder");
        assert_eq!(renamed.kind, ChangeKind::Renamed);
        assert_eq!(renamed.old_path.as_deref(), Some("folder/child"));
        assert_eq!(
            diff_headers(&zip, renamed),
            vec!["diff --git a/folder/child b/folder"]
        );
        assert_members_apply(&ctx, &zip, &m);
    }

    /// The change key reads the copy the dirty observation keeps, so its
    /// racily-clean entries are not hashed again on every tick, and never
    /// prepares one itself: the refresh would spend its deadline.
    #[test]
    fn the_change_key_reuses_the_kept_observation_index() {
        let (_dir, ctx, _output) = fixture();
        let wt = &ctx.worktree;
        git(wt, &["config", "core.trustctime", "false"]);
        git(wt, &["config", "core.checkStat", "minimal"]);
        change_key(&ctx).unwrap();
        assert_eq!(monitor::kept_index_path(wt), None);

        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        let mtime = |path: &Path| {
            File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(past)
                .unwrap()
        };
        mtime(&wt.join("a.txt"));
        git(wt, &["update-index", "-q", "--refresh"]);
        mtime(&wt.join(".git/index"));
        let index = fs::read(wt.join(".git/index")).unwrap();
        monitor::build_changed_files_dirty_counts(wt, |_| true, 10);
        let hits = monitor::kept_index_hits(wt).expect("the dirty observation keeps a copy");

        let key = change_key(&ctx).unwrap();
        assert_eq!(monitor::kept_index_hits(wt), Some(hits + 1));
        assert_eq!(change_key(&ctx).unwrap(), key);
        // A same-size replacement keeping the mtime, under a stat config that
        // ignores ctime and inode.
        let staged = wt.join("a.txt.new");
        fs::write(&staged, "one\ntwo\nthrex\n").unwrap();
        mtime(&staged);
        fs::rename(&staged, wt.join("a.txt")).unwrap();
        let edited = change_key(&ctx).unwrap();
        assert_ne!(edited, key, "a same-size replacement moves the key");
        assert_eq!(fs::read(wt.join(".git/index")).unwrap(), index);

        // A replaced real index is read directly until the dirty observation
        // keeps a copy of it.
        let hits = monitor::kept_index_hits(wt).unwrap();
        git(wt, &["add", "a.txt"]);
        assert_ne!(change_key(&ctx).unwrap(), edited, "staging moves the key");
        assert_eq!(monitor::kept_index_hits(wt), Some(hits));
    }

    /// Observation over live worktrees: the kept index against the throwaway
    /// strategy (a throwaway copy per dirty read, the change key on the real
    /// index). Each matched worktree runs both every 5 s, in alternating order,
    /// with the snapshot change key then the supervisors' dirty workload. Neither
    /// strategy writes a real index. A worktree counts as active when its real
    /// index, HEAD or dirty set changed during the window.
    ///
    /// `cargo build --release --bin runtime && UNC_SANDBOX_HELPER=$PWD/../target/release/runtime
    /// UNC_OBSERVATION_BENCH_GLOB='/home/unc/repos/worktrees/*/*' cargo test --release
    /// --lib observation_strategies_over_live_worktrees -- --ignored --nocapture`
    #[ignore = "live benchmark, run by hand in release"]
    #[test]
    fn observation_strategies_over_live_worktrees() {
        use std::collections::BTreeMap;
        use std::os::unix::fs::MetadataExt;
        const TICK: Duration = Duration::from_secs(5);
        const SLOW: Duration = Duration::from_secs(1);

        let pattern = std::env::var("UNC_OBSERVATION_BENCH_GLOB")
            .expect("UNC_OBSERVATION_BENCH_GLOB names the worktrees");
        let window = Duration::from_secs(
            std::env::var("UNC_OBSERVATION_BENCH_SECS")
                .ok()
                .and_then(|secs| secs.parse().ok())
                .unwrap_or(900),
        );
        crate::sandbox::exec_helper::set_helper(
            std::env::var_os("UNC_SANDBOX_HELPER").map(PathBuf::from),
        );
        if let (Some((repos, _)), Some(home)) =
            (pattern.split_once("/worktrees/"), std::env::var_os("HOME"))
        {
            let layout =
                crate::sandbox::Layout::prepare(Path::new(repos), Path::new(&home)).unwrap();
            crate::sandbox::set(Some(std::sync::Arc::new(crate::sandbox::Sandbox::new(
                layout,
            ))));
        }
        let worktrees: Vec<PathBuf> = expand(Path::new(&pattern))
            .into_iter()
            .filter(|path| path.join(".git").exists())
            .collect();
        assert!(!worktrees.is_empty(), "no worktree matches {pattern}");

        struct Run {
            dirty: Duration,
            key: Duration,
            files: Vec<(PathBuf, ChangeKind, u32, u32)>,
            change_key: Option<String>,
        }
        struct Worktree {
            path: PathBuf,
            entries: usize,
            racy: usize,
            throwaway: Vec<Run>,
            kept: Vec<Run>,
            disagreements: usize,
            persistent: usize,
            index_writes: usize,
            head_moves: usize,
            dirty_changes: usize,
        }
        // Supervisor order: the snapshot change key runs before the dirty
        // observation, so a replaced index reaches the key before its copy.
        let observe = |ctx: &Context| {
            let started = Instant::now();
            let change_key = change_key(ctx).ok();
            let key = started.elapsed();
            let (files, _) = monitor::build_changed_files_dirty_counts(
                &ctx.worktree,
                |p| !crate::worktree::is_internal_path(p),
                monitor::MAX_WORKTREE_CHANGED_FILES,
            );
            Run {
                dirty: started.elapsed() - key,
                key,
                files: files
                    .into_iter()
                    .map(|f| (f.path, f.kind, f.additions, f.deletions))
                    .collect(),
                change_key,
            }
        };
        let ends = Instant::now() + window;
        let count = worktrees.len() as u32;
        let results: Vec<Worktree> = std::thread::scope(|scope| {
            let threads: Vec<_> = worktrees
                .iter()
                .enumerate()
                .map(|(i, path)| {
                    scope.spawn(move || {
                        std::thread::sleep(TICK * i as u32 / count);
                        let ctx = live_context(path);
                        let source = ctx.worktree.join(git_text(
                            &ctx.worktree,
                            &["rev-parse", "--git-path", "index"],
                        ));
                        let (entries, racy) = racy_entries(&ctx.worktree, &source);
                        let mut result = Worktree {
                            path: path.clone(),
                            entries,
                            racy,
                            throwaway: Vec::new(),
                            kept: Vec::new(),
                            disagreements: 0,
                            persistent: 0,
                            index_writes: 0,
                            head_moves: 0,
                            dirty_changes: 0,
                        };
                        let identity = |source: &Path| {
                            fs::metadata(source)
                                .map(|m| (m.ino(), m.len(), m.mtime(), m.mtime_nsec()))
                                .ok()
                        };
                        let head = |wt: &Path| git_text(wt, &["rev-parse", "HEAD"]);
                        let (mut index, mut at) = (identity(&source), head(&ctx.worktree));
                        let mut files = None;
                        let mut sample = 0usize;
                        while Instant::now() < ends {
                            let tick = Instant::now();
                            let throwaway_first = sample.is_multiple_of(2);
                            let first = if throwaway_first {
                                monitor::with_throwaway_observation(|| observe(&ctx))
                            } else {
                                observe(&ctx)
                            };
                            let second = if throwaway_first {
                                observe(&ctx)
                            } else {
                                monitor::with_throwaway_observation(|| observe(&ctx))
                            };
                            let (throwaway, kept) = if throwaway_first {
                                (first, second)
                            } else {
                                (second, first)
                            };
                            let differ = |a: &Run, b: &Run| {
                                a.files != b.files || a.change_key != b.change_key
                            };
                            if differ(&throwaway, &kept) {
                                result.disagreements += 1;
                                // An edit landing between the two reads differs
                                // once; a stale copy differs again right away.
                                let again = observe(&ctx);
                                let base = monitor::with_throwaway_observation(|| observe(&ctx));
                                result.persistent += usize::from(differ(&base, &again));
                            }
                            if files.as_ref().is_some_and(|f| *f != kept.files) {
                                result.dirty_changes += 1;
                            }
                            files = Some(kept.files.clone());
                            let now_index = identity(&source);
                            result.index_writes += usize::from(now_index != index);
                            index = now_index;
                            let now_at = head(&ctx.worktree);
                            result.head_moves += usize::from(now_at != at);
                            at = now_at;
                            result.throwaway.push(throwaway);
                            result.kept.push(kept);
                            sample += 1;
                            std::thread::sleep(TICK.saturating_sub(tick.elapsed()));
                        }
                        result
                    })
                })
                .collect();
            threads.into_iter().map(|t| t.join().unwrap()).collect()
        });

        fn stats(mut values: Vec<Duration>) -> String {
            values.sort();
            let at = |q: f64| {
                values
                    .get(((values.len() as f64 - 1.0) * q).round() as usize)
                    .map_or(0, |d| d.as_millis())
            };
            format!(
                "n={} p50={}ms p95={}ms max={}ms >=1s={}",
                values.len(),
                at(0.5),
                at(0.95),
                at(1.0),
                values.iter().filter(|d| **d >= SLOW).count()
            )
        }
        let pick = |kept: bool, part: fn(&Run) -> Duration| -> Vec<Duration> {
            results
                .iter()
                .flat_map(|w| if kept { &w.kept } else { &w.throwaway })
                .map(part)
                .collect()
        };
        println!(
            "window {}s over {} worktrees",
            window.as_secs(),
            results.len()
        );
        for (name, kept) in [("throwaway", false), ("kept", true)] {
            println!("{name} total  {}", stats(pick(kept, |r| r.dirty + r.key)));
            println!("{name} dirty  {}", stats(pick(kept, |r| r.dirty)));
            println!("{name} key    {}", stats(pick(kept, |r| r.key)));
        }
        let mut by_path = BTreeMap::new();
        for w in &results {
            by_path.insert(&w.path, w);
        }
        for (path, w) in by_path {
            let total = |runs: &[Run]| stats(runs.iter().map(|r| r.dirty + r.key).collect());
            let active = w.index_writes + w.head_moves + w.dirty_changes > 0;
            println!(
                "{} entries={} racy={} active={active} index_writes={} head_moves={} dirty_changes={} disagreements={} persistent={}\n  throwaway {}\n  kept      {}",
                path.display(),
                w.entries,
                w.racy,
                w.index_writes,
                w.head_moves,
                w.dirty_changes,
                w.disagreements,
                w.persistent,
                total(&w.throwaway),
                total(&w.kept),
            );
        }
    }

    /// The paths matching `pattern`, whose components may hold `*`.
    fn expand(pattern: &Path) -> Vec<PathBuf> {
        let mut found = vec![PathBuf::from("/")];
        for part in pattern.components().skip(1) {
            let part = part.as_os_str().to_string_lossy();
            found = found
                .into_iter()
                .flat_map(|dir| {
                    if !part.contains('*') {
                        return vec![dir.join(&*part)];
                    }
                    let mut matched: Vec<PathBuf> = fs::read_dir(&dir)
                        .into_iter()
                        .flatten()
                        .flatten()
                        .filter(|e| wildcard(&part, &e.file_name().to_string_lossy()))
                        .map(|e| e.path())
                        .collect();
                    matched.sort();
                    matched
                })
                .filter(|path| path.exists())
                .collect();
        }
        found
    }

    fn wildcard(pattern: &str, name: &str) -> bool {
        match pattern.split_once('*') {
            None => pattern == name,
            Some((head, tail)) => {
                name.starts_with(head)
                    && (0..=name.len() - head.len()).any(|skip| {
                        name.is_char_boundary(head.len() + skip)
                            && wildcard(tail, &name[head.len() + skip..])
                    })
            }
        }
    }

    /// Read-only git, for the benchmark's own bookkeeping.
    fn git_text(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    }

    /// A snapshot context over a live worktree, based on origin's default branch.
    fn live_context(worktree: &Path) -> Context {
        let common = git_text(
            worktree,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        );
        let base = git_text(
            worktree,
            &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        );
        let metadata = fs::metadata(worktree).unwrap();
        Context {
            agent_id: worktree.display().to_string(),
            execution_generation: 1,
            spawn_incarnation_id: Uuid::new_v4(),
            worktree: worktree.to_path_buf(),
            repository: PathBuf::from(common),
            branch: git_text(worktree, &["rev-parse", "--abbrev-ref", "HEAD"]),
            base_ref: Some(
                base.strip_prefix("origin/")
                    .filter(|b| !b.is_empty())
                    .unwrap_or("main")
                    .to_owned(),
            ),
            device: metadata.dev(),
            inode: metadata.ino(),
        }
    }

    /// The index's entry count and how many entries are racily clean: modified
    /// in or after the second the index file was written.
    fn racy_entries(worktree: &Path, index: &Path) -> (usize, usize) {
        let written = fs::metadata(index).map_or(0, |m| m.mtime());
        let listing = git_text(worktree, &["ls-files", "--debug"]);
        let mtimes: Vec<i64> = listing
            .lines()
            .filter_map(|line| line.trim_start().strip_prefix("mtime: "))
            .filter_map(|value| value.split(':').next()?.parse().ok())
            .collect();
        let racy = mtimes.iter().filter(|mtime| **mtime >= written).count();
        (mtimes.len(), racy)
    }

    #[test]
    fn a_non_utf8_file_name_does_not_block_other_edits() {
        let (_dir, ctx, output) = fixture();
        let bad = ctx
            .worktree
            .join(std::ffi::OsStr::from_bytes(b"bad\xff.txt"));
        fs::write(&bad, "unnamed\n").unwrap();
        fs::write(ctx.worktree.join("a.txt"), "one\nedited\nthree\n").unwrap();

        let key = change_key(&ctx).unwrap();
        fs::write(&bad, "unnamed, edited\n").unwrap();
        assert_ne!(change_key(&ctx).unwrap(), key, "its edits still count");

        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let edited = file(&m, "a.txt");
        assert!(
            String::from_utf8(member(&zip, edited.diff.as_ref().unwrap()))
                .unwrap()
                .contains("+edited")
        );
        assert_eq!(m.files.len(), 1, "{:?}", m.files);
        assert_eq!(m.files_omitted, 1);

        // Committed, it is in every tree the capture lists.
        commit_all(&ctx, "unnamed");
        fs::write(ctx.worktree.join("a.txt"), "one\nagain\nthree\n").unwrap();
        let (_, m) = build(&ctx, "task", None, 1024 * 1024, &output).unwrap();
        assert!(m.files.iter().any(|f| f.path == "a.txt"));
        assert_eq!(m.files_omitted, 1);
    }

    #[test]
    fn a_non_utf8_name_cannot_overwrite_the_counts_of_its_lossy_twin() {
        let (_dir, ctx, output) = fixture();
        // `x` + U+FFFD is a valid name; `x` + 0xff decodes lossily to it and
        // sorts after it in git's output.
        fs::write(ctx.worktree.join("x\u{FFFD}"), "text\nlines\n").unwrap();
        fs::write(
            ctx.worktree.join(std::ffi::OsStr::from_bytes(b"x\xff")),
            [0u8, 1, 2, 3],
        )
        .unwrap();
        commit_all(&ctx, "twins");

        let (zip, m) = build(&ctx, "task", None, 1024 * 1024, &output).unwrap();
        let text = file(&m, "x\u{FFFD}");
        assert!(!text.binary);
        assert_eq!(text.additions, Some(2));
        assert!(String::from_utf8(member(&zip, text.diff.as_ref().unwrap()))
            .unwrap()
            .contains("+lines"));
        assert_eq!(m.files.len(), 1, "{:?}", m.files);
        assert_eq!(m.files_omitted, 1);
    }

    #[test]
    fn a_rename_to_a_non_utf8_name_is_left_out_whole() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("readme"), LINES).unwrap();
        commit_all(&ctx, "readme");
        let out = Command::new("git")
            .arg("-C")
            .arg(&ctx.worktree)
            .arg("mv")
            .arg("readme")
            .arg(std::ffi::OsStr::from_bytes(b"readme\xff"))
            .output()
            .unwrap();
        assert!(out.status.success());
        fs::write(ctx.worktree.join("a.txt"), "one\nedited\nthree\n").unwrap();

        let (_, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(
            m.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            vec!["a.txt"],
            "half of the rename is not published as a deletion"
        );
        assert_eq!(m.files_omitted, 2);
    }

    /// `folder` is renamed to a non-UTF-8 name inside a directory that took
    /// its place, and a sibling is created there. One tree cannot hold the
    /// skipped `folder` and the sibling, so the sibling is left out too.
    fn omitted_nested_rename_with_sibling(sibling: &str) -> Manifest {
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::write(&folder, LINES).unwrap();
        commit_all(&ctx, "folder");
        let moved = ctx.worktree.join("moved");
        fs::rename(&folder, &moved).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::rename(
            &moved,
            folder.join(std::ffi::OsStr::from_bytes(b"readme\xff")),
        )
        .unwrap();
        git(&ctx.worktree, &["add", "-A"]);
        fs::write(folder.join("new"), sibling).unwrap();
        fs::write(ctx.worktree.join("a.txt"), "one\nedited\nthree\n").unwrap();
        build(&ctx, "uncommitted", None, 1024 * 1024, &output)
            .unwrap()
            .1
    }

    #[test]
    fn a_sibling_of_an_omitted_nested_rename_does_not_publish_its_source_deletion() {
        for sibling in ["sibling\n", LINES] {
            let m = omitted_nested_rename_with_sibling(sibling);
            assert_eq!(
                m.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
                vec!["a.txt"],
                "neither the source deletion nor a rename onto the sibling ({sibling:?})"
            );
            assert_eq!(m.files_omitted, 3, "rename endpoints and the sibling");
        }
    }

    #[test]
    fn an_untracked_non_utf8_file_does_not_hold_back_a_real_deletion_above_it() {
        let (_dir, ctx, output) = fixture();
        let folder = ctx.worktree.join("folder");
        fs::write(&folder, LINES).unwrap();
        commit_all(&ctx, "folder");
        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        fs::write(
            folder.join(std::ffi::OsStr::from_bytes(b"raw\xff")),
            "raw\n",
        )
        .unwrap();
        fs::write(folder.join("new"), "sibling\n").unwrap();

        // HEAD has no `folder/raw…` to keep, so the deletion of `folder` and
        // the new sibling are real work and nothing is evicted.
        let (_, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(file(&m, "folder").kind, ChangeKind::Deleted);
        assert_eq!(file(&m, "folder/new").kind, ChangeKind::Added);
        assert_eq!(m.files.len(), 2, "{:?}", m.files);
        assert_eq!(m.files_omitted, 1);
    }

    #[test]
    fn a_rename_onto_a_path_nested_in_an_omitted_one_is_left_out_whole() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("folder"), LINES).unwrap();
        fs::write(
            ctx.worktree.join("elsewhere"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n",
        )
        .unwrap();
        commit_all(&ctx, "two files");
        let out = Command::new("git")
            .arg("-C")
            .arg(&ctx.worktree)
            .arg("mv")
            .arg("folder")
            .arg(std::ffi::OsStr::from_bytes(b"raw\xff"))
            .output()
            .unwrap();
        assert!(out.status.success());
        fs::create_dir(ctx.worktree.join("folder")).unwrap();
        git(&ctx.worktree, &["mv", "elsewhere", "folder/new"]);
        fs::write(ctx.worktree.join("a.txt"), "one\nedited\nthree\n").unwrap();

        let (_, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(
            m.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            vec!["a.txt"],
            "neither rename is published in part"
        );
        assert_eq!(m.files_omitted, 4);
    }

    #[test]
    fn an_omitted_live_rename_keeps_the_committed_edit_in_the_task_diff() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("a.txt"), "one\ncommitted\nthree\n").unwrap();
        commit_all(&ctx, "edit");
        let out = Command::new("git")
            .arg("-C")
            .arg(&ctx.worktree)
            .arg("mv")
            .arg("a.txt")
            .arg(std::ffi::OsStr::from_bytes(b"a\xff.txt"))
            .output()
            .unwrap();
        assert!(out.status.success());

        let (zip, m) = build(&ctx, "task", None, 1024 * 1024, &output).unwrap();
        let edited = file(&m, "a.txt");
        assert_eq!(edited.kind, ChangeKind::Modified);
        assert!(
            String::from_utf8(member(&zip, edited.diff.as_ref().unwrap()))
                .unwrap()
                .contains("+committed")
        );
        assert_eq!(m.files_omitted, 2);
    }

    #[test]
    fn an_internal_rename_of_a_non_utf8_name_does_not_hide_its_lossy_twin() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("x\u{FFFD}"), "valid\n").unwrap();
        fs::write(
            ctx.worktree.join(std::ffi::OsStr::from_bytes(b"x\xff")),
            LINES,
        )
        .unwrap();
        commit_all(&ctx, "twins");
        fs::create_dir(ctx.worktree.join(".claude")).unwrap();
        let out = Command::new("git")
            .arg("-C")
            .arg(&ctx.worktree)
            .arg("mv")
            .arg(std::ffi::OsStr::from_bytes(b"x\xff"))
            .arg(".claude/moved")
            .output()
            .unwrap();
        assert!(out.status.success());
        fs::write(ctx.worktree.join("x\u{FFFD}"), "valid, edited\n").unwrap();

        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let edited = file(&m, "x\u{FFFD}");
        assert!(
            String::from_utf8(member(&zip, edited.diff.as_ref().unwrap()))
                .unwrap()
                .contains("+valid, edited")
        );
    }

    #[test]
    fn object_backed_snapshot_contains_rename_binary_untracked_and_symlink() {
        let (_dir, ctx, output) = fixture();
        git(&ctx.worktree, &["mv", "a.txt", "renamed.txt"]);
        fs::write(ctx.worktree.join("renamed.txt"), "one\nchanged\nthree\n").unwrap();
        fs::write(ctx.worktree.join("pic.bin"), [0, 1, 2, 255]).unwrap();
        symlink("renamed.txt", ctx.worktree.join("link")).unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 2 * 1024 * 1024, &output).unwrap();
        let renamed = m.files.iter().find(|f| f.path == "renamed.txt").unwrap();
        assert_eq!(renamed.old_path.as_deref(), Some("a.txt"));
        let diff = String::from_utf8(member(&zip, renamed.diff.as_ref().unwrap())).unwrap();
        assert!(diff.contains("rename from a.txt"));
        assert_eq!(
            member(&zip, renamed.new.as_ref().unwrap()),
            b"one\nchanged\nthree\n"
        );
        let binary = m.files.iter().find(|f| f.path == "pic.bin").unwrap();
        assert!(binary.binary);
        assert_eq!(member(&zip, binary.new.as_ref().unwrap()), [0, 1, 2, 255]);
        let link = m.files.iter().find(|f| f.path == "link").unwrap();
        assert_eq!(member(&zip, link.new.as_ref().unwrap()), b"renamed.txt");
        assert!(fs::read_dir(output).unwrap().all(|e| e
            .unwrap()
            .path()
            .extension()
            .is_some_and(|e| e == "zip")));
    }
    #[test]
    fn oversized_untracked_path_is_not_staged_or_written_to_repository() {
        let (_dir, ctx, output) = fixture();
        let huge = vec![42u8; 65536];
        fs::write(ctx.worktree.join("large.bin"), huge).unwrap();
        let hash = git(&ctx.worktree, &["hash-object", "large.bin"]);
        let (_, m) = build(&ctx, "uncommitted", None, 8192, &output).unwrap();
        let f = m.files.iter().find(|f| f.path == "large.bin").unwrap();
        assert!(f.omitted.contains(&"new".into()));
        let result = Command::new("git")
            .arg("-C")
            .arg(&ctx.worktree)
            .args(["cat-file", "-e", &hash])
            .status()
            .unwrap();
        assert!(!result.success());
    }
    #[test]
    fn captured_objects_do_not_change_when_worktree_changes_after_capture() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("a.txt"), "captured\n").unwrap();
        let wt = ctx.worktree.clone();
        AFTER_CAPTURE.with(|h| {
            *h.borrow_mut() = Some(Box::new(move || {
                fs::write(wt.join("a.txt"), "later\n").unwrap()
            }))
        });
        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let f = &m.files[0];
        assert_eq!(member(&zip, f.new.as_ref().unwrap()), b"captured\n");
        assert!(String::from_utf8(member(&zip, f.diff.as_ref().unwrap()))
            .unwrap()
            .contains("+captured"));
        assert_eq!(fs::read(ctx.worktree.join("a.txt")).unwrap(), b"later\n");
    }
    #[test]
    fn content_hash_excludes_timestamp_and_same_numstat_edit_changes_key() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("a.txt"), "first\n").unwrap();
        let key = change_key(&ctx).unwrap();
        let (_, one) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let (_, two) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(one.content_hash, two.content_hash);
        fs::write(ctx.worktree.join("a.txt"), "other\n").unwrap();
        assert_ne!(key, change_key(&ctx).unwrap());
    }
    #[test]
    fn clean_filters_are_applied_to_both_patch_and_new_member() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join(".gitattributes"), "*.txt text eol=lf\n").unwrap();
        git(&ctx.worktree, &["add", "."]);
        git(&ctx.worktree, &["commit", "-qm", "attributes"]);
        fs::write(ctx.worktree.join("a.txt"), "one\r\nchanged\r\n").unwrap();
        let (zip, m) = build(&ctx, "task", None, 1024 * 1024, &output).unwrap();
        let f = m.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!(member(&zip, f.new.as_ref().unwrap()), b"one\nchanged\n");
        assert!(!member(&zip, f.diff.as_ref().unwrap()).contains(&b'\r'));
    }
    #[test]
    fn commit_snapshot_has_no_256k_body_cliff() {
        let (_dir, ctx, output) = fixture();
        let text = (0..40000)
            .map(|n| format!("changed line {n}\n"))
            .collect::<String>();
        fs::write(ctx.worktree.join("big.txt"), text.as_bytes()).unwrap();
        git(&ctx.worktree, &["add", "."]);
        git(&ctx.worktree, &["commit", "-qm", "big"]);
        let sha = git(&ctx.worktree, &["rev-parse", "HEAD"]);
        let (zip, m) = build(&ctx, "commit", Some(&sha), 8 * 1024 * 1024, &output).unwrap();
        let f = &m.files[0];
        assert!(member(&zip, f.diff.as_ref().unwrap()).len() > 256 * 1024);
        assert_eq!(member(&zip, f.new.as_ref().unwrap()), text.as_bytes());
    }
    #[test]
    fn secret_is_redacted_in_patch_and_new_content() {
        let (_dir, ctx, output) = fixture();
        let secret = "snapshot-test-token-9fea84cfe6a1";
        let redactor = crate::redaction::Redactor::default();
        redactor.register(secret.as_bytes()).unwrap();
        fs::write(ctx.worktree.join("a.txt"), format!("{secret}\n")).unwrap();
        let (zip, m) = build_with_redactor(
            &ctx,
            "uncommitted",
            None,
            1024 * 1024,
            &output,
            &redactor,
            CAPTURE_DEADLINE,
        )
        .unwrap();
        for name in [m.files[0].diff.as_ref(), m.files[0].new.as_ref()]
            .into_iter()
            .flatten()
        {
            let body = member(&zip, name);
            assert!(!body.windows(secret.len()).any(|b| b == secret.as_bytes()));
            assert!(body.windows(10).any(|b| b == b"[redacted]"));
        }
    }
    #[test]
    #[ignore = "2001 git diffs exceed the 55s capture deadline under full-suite CI load"]
    fn captures_more_than_two_thousand_dirty_paths() {
        let (_dir, ctx, output) = fixture();
        for n in 0..2001 {
            fs::write(ctx.worktree.join(format!("file-{n:04}.txt")), b"new\n").unwrap();
        }
        // One git process per path: under a loaded test runner the production
        // deadline measures runner speed, and this test measures the count.
        let (zip, m) = build_with_redactor(
            &ctx,
            "uncommitted",
            None,
            8 * 1024 * 1024,
            &output,
            &crate::redaction::Redactor::default(),
            Duration::from_secs(600),
        )
        .unwrap();
        assert_eq!(m.files.len(), 2001);
        assert_eq!(m.files_omitted, 0);
        assert!(m.files.iter().all(|f| f.diff.is_some() && f.new.is_some()));
        assert_eq!(member(&zip, m.files[2000].new.as_ref().unwrap()), b"new\n");
    }
    #[test]
    fn root_commit_delete_and_copy_shapes() {
        let (_dir, ctx, output) = fixture();
        let root = git(&ctx.worktree, &["rev-list", "--max-parents=0", "HEAD"]);
        let (zip, m) = build(&ctx, "commit", Some(&root), 1024 * 1024, &output).unwrap();
        assert_eq!(m.base.as_deref(), Some(monitor::EMPTY_TREE_OID));
        assert_eq!(m.files[0].kind, ChangeKind::Added);
        assert!(m.files[0].old.is_none());
        assert_eq!(
            member(&zip, m.files[0].new.as_ref().unwrap()),
            b"one\ntwo\nthree\n"
        );
        fs::rename(ctx.worktree.join("a.txt"), ctx.worktree.join("copy.txt")).unwrap();
        git(&ctx.worktree, &["add", "-A"]);
        git(&ctx.worktree, &["commit", "-qm", "rename"]);
        fs::remove_file(ctx.worktree.join("copy.txt")).unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        let f = &m.files[0];
        assert_eq!(f.kind, ChangeKind::Deleted);
        assert!(f.new.is_none());
        assert_eq!(member(&zip, f.old.as_ref().unwrap()), b"one\ntwo\nthree\n");
    }
    #[test]
    fn cap_omits_larger_original_content_before_small_content() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("small.bin"), vec![0; 100]).unwrap();
        fs::write(ctx.worktree.join("large.bin"), vec![0; 5000]).unwrap();
        let (zip, m) = build(&ctx, "uncommitted", None, 5400, &output).unwrap();
        let small = m.files.iter().find(|f| f.path == "small.bin").unwrap();
        let large = m.files.iter().find(|f| f.path == "large.bin").unwrap();
        assert!(small.new.is_some());
        assert!(large.new.is_none());
        assert!(large.omitted.contains(&"new".into()));
        let mut archive = zip::ZipArchive::new(File::open(zip).unwrap()).unwrap();
        let total: u64 = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().size())
            .sum();
        assert!(total <= 5400);
    }
    #[test]
    fn copy_and_rename_members_apply_to_base_tree() {
        for special_paths in [false, true] {
            for scope in ["commit", "uncommitted"] {
                let (dir, ctx, output) = fixture();
                let source = if special_paths {
                    "a\t\"é\n.txt"
                } else {
                    "a.txt"
                };
                let copied = if special_paths {
                    "copied\t\"é\n.txt"
                } else {
                    "copied.txt"
                };
                let identical = if special_paths {
                    "identical\t\"é\n.txt"
                } else {
                    "identical.txt"
                };
                let renamed = if special_paths {
                    "renamed\t\"é\n.txt"
                } else {
                    "renamed.txt"
                };
                let original: String = (0..100).map(|i| format!("source line {i}\n")).collect();
                let rename_original: String =
                    (0..100).map(|i| format!("rename line {i}\n")).collect();
                fs::remove_file(ctx.worktree.join("a.txt")).unwrap();
                fs::write(ctx.worktree.join(source), &original).unwrap();
                fs::set_permissions(ctx.worktree.join(source), fs::Permissions::from_mode(0o755))
                    .unwrap();
                fs::write(ctx.worktree.join("rename-source.txt"), &rename_original).unwrap();
                git(&ctx.worktree, &["add", "-A"]);
                git(&ctx.worktree, &["commit", "-qm", "patch base"]);
                let base = git(&ctx.worktree, &["rev-parse", "HEAD"]);
                fs::write(
                    ctx.worktree.join(copied),
                    original.replace("source line 50\n", "copy edit\n"),
                )
                .unwrap();
                fs::write(ctx.worktree.join(identical), &original).unwrap();
                fs::write(
                    ctx.worktree.join(source),
                    original.replace("source line 75\n", "independent source edit\n"),
                )
                .unwrap();
                git(&ctx.worktree, &["mv", "rename-source.txt", renamed]);
                fs::write(
                    ctx.worktree.join(renamed),
                    rename_original.replace("rename line 50\n", "rename edit\n"),
                )
                .unwrap();
                git(&ctx.worktree, &["add", "-A"]);
                let expected_tree = git(&ctx.worktree, &["write-tree"]);
                let sha = if scope == "commit" {
                    git(&ctx.worktree, &["commit", "-qm", "copies and rename"]);
                    Some(git(&ctx.worktree, &["rev-parse", "HEAD"]))
                } else {
                    None
                };
                let (zip, manifest) =
                    build(&ctx, scope, sha.as_deref(), 1024 * 1024, &output).unwrap();
                let mut patch = Vec::new();
                for file in &manifest.files {
                    let diff = member(&zip, file.diff.as_ref().unwrap());
                    if file.path == copied || file.path == identical {
                        assert_eq!(file.kind, ChangeKind::Copied);
                        let text = String::from_utf8_lossy(&diff);
                        assert!(
                            text.contains(&format!("copy from {}\n", quote_patch_path(source))),
                            "{text}"
                        );
                        assert!(!text.contains("independent source edit"));
                        if file.path == identical {
                            assert!(text.contains("similarity index 100%"));
                            assert!(!text.contains("@@"));
                        }
                    }
                    if file.path == renamed {
                        assert_eq!(file.kind, ChangeKind::Renamed);
                    }
                    patch.extend(diff);
                }
                let patch_file = dir.path().join("snapshot.patch");
                fs::write(&patch_file, patch).unwrap();
                let check = dir.path().join("apply");
                git(
                    &ctx.worktree,
                    &[
                        "worktree",
                        "add",
                        "--detach",
                        check.to_str().unwrap(),
                        &base,
                    ],
                );
                git(&check, &["apply", "--check", patch_file.to_str().unwrap()]);
                git(&check, &["apply", patch_file.to_str().unwrap()]);
                git(&check, &["add", "-A"]);
                assert_eq!(git(&check, &["write-tree"]), expected_tree);
            }
        }
    }

    #[test]
    fn copy_and_conflict_resolution_merge_use_object_sides() {
        let (_dir, ctx, output) = fixture();
        fs::copy(ctx.worktree.join("a.txt"), ctx.worktree.join("copied.txt")).unwrap();
        fs::write(ctx.worktree.join("a.txt"), "one\ntwo\nmodified\n").unwrap();
        git(&ctx.worktree, &["add", "-A"]);
        git(&ctx.worktree, &["commit", "-qm", "copy"]);
        let sha = git(&ctx.worktree, &["rev-parse", "HEAD"]);
        let (_, m) = build(&ctx, "commit", Some(&sha), 1024 * 1024, &output).unwrap();
        assert!(m
            .files
            .iter()
            .any(|f| f.kind == ChangeKind::Copied && f.old_path.as_deref() == Some("a.txt")));
        let (copy_zip, copy_manifest) =
            build(&ctx, "commit", Some(&sha), 1024 * 1024, &output).unwrap();
        let copy = copy_manifest
            .files
            .iter()
            .find(|f| f.kind == ChangeKind::Copied)
            .unwrap();
        assert!(
            !String::from_utf8_lossy(&member(&copy_zip, copy.diff.as_ref().unwrap()))
                .contains("modified")
        );
        git(&ctx.worktree, &["checkout", "-b", "other", "base"]);
        fs::write(ctx.worktree.join("a.txt"), "their resolution\n").unwrap();
        fs::write(ctx.worktree.join("clean-merge.txt"), "theirs\n").unwrap();
        git(&ctx.worktree, &["add", "."]);
        git(&ctx.worktree, &["commit", "-qm", "other"]);
        git(&ctx.worktree, &["checkout", "main"]);
        let failed = Command::new("git")
            .arg("-C")
            .arg(&ctx.worktree)
            .args(["merge", "--no-ff", "other"])
            .output()
            .unwrap();
        assert!(!failed.status.success());
        fs::write(ctx.worktree.join("a.txt"), "our conflict resolution\n").unwrap();
        git(&ctx.worktree, &["add", "."]);
        git(&ctx.worktree, &["commit", "-qm", "resolve"]);
        let sha = git(&ctx.worktree, &["rev-parse", "HEAD"]);
        let (zip, m) = build(&ctx, "commit", Some(&sha), 1024 * 1024, &output).unwrap();
        assert_eq!(m.files.len(), 1);
        assert_eq!(m.files[0].path, "a.txt");
        assert_eq!(
            member(&zip, m.files[0].new.as_ref().unwrap()),
            b"our conflict resolution\n"
        );
    }
    #[test]
    fn internal_committed_paths_are_not_review_members_detached_head_builds_and_branch_switch_discards_build(
    ) {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join(".mcp.json"), "runtime config\n").unwrap();
        fs::write(ctx.worktree.join("a.txt"), "review text\n").unwrap();
        git(&ctx.worktree, &["add", "."]);
        git(&ctx.worktree, &["commit", "-qm", "change"]);
        let sha = git(&ctx.worktree, &["rev-parse", "HEAD"]);
        let (_, m) = build(&ctx, "commit", Some(&sha), 1024 * 1024, &output).unwrap();
        assert_eq!(m.files.len(), 1);
        assert_eq!(m.files[0].path, "a.txt");
        // A validator's worktree detached at the reviewed commit stays capturable.
        git(&ctx.worktree, &["checkout", "-q", "--detach", &sha]);
        fs::write(ctx.worktree.join("a.txt"), "reviewer scratch\n").unwrap();
        let (_, m) = build(&ctx, "uncommitted", None, 1024 * 1024, &output).unwrap();
        assert_eq!(m.base.as_deref(), Some(sha.as_str()));
        assert_eq!(m.files[0].path, "a.txt");
        let wt = ctx.worktree.clone();
        AFTER_CAPTURE.with(|h| {
            *h.borrow_mut() = Some(Box::new(move || {
                git(&wt, &["symbolic-ref", "HEAD", "refs/heads/base"]);
            }))
        });
        assert!(build(&ctx, "uncommitted", None, 1024 * 1024, &output).is_err());
    }
    #[test]
    fn excluded_rename_retains_its_source_manifest_without_staging_destination() {
        let (_dir, ctx, output) = fixture();
        fs::write(ctx.worktree.join("large.bin"), vec![0; 16384]).unwrap();
        git(&ctx.worktree, &["add", "."]);
        git(&ctx.worktree, &["commit", "-qm", "large"]);
        git(&ctx.worktree, &["mv", "large.bin", "renamed.bin"]);
        let (_, m) = build(&ctx, "uncommitted", None, 4096, &output).unwrap();
        assert_eq!(m.files.len(), 1);
        let f = &m.files[0];
        assert_eq!(f.kind, ChangeKind::Renamed);
        assert_eq!(f.old_path.as_deref(), Some("large.bin"));
        assert!(f.new.is_none());
        assert!(f.omitted.contains(&"new".into()));
    }
}
