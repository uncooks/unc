//! Who else might write `auth.json`.
//!
//! unc's own credential writes take the commit lock, so they exclude each
//! other. A live opencode process does not: its OAuth refresh rewrites the
//! whole map with no lock, and the rotation invalidates the token pair it
//! replaced. A mutation that renames a snapshot over such a refresh costs the
//! user a re-login.
//!
//! Two mechanisms find those writers, and neither is sufficient alone:
//!
//! - **The registry.** Every opencode process unc launches leaves a record in
//!   `auth.json.unc-writers.d/` beside the store. Because the directory lives
//!   on the same filesystem as the store, it is exactly as wide as the
//!   sharing problem: it sees agents owned by another runtime process or
//!   another PID namespace, which `/proc` cannot.
//! - **The `/proc` scan.** A human running `opencode` in a terminal on the
//!   host registers nothing. The scan can prove such a process is present but
//!   never that none is, so it refuses on anything it cannot classify.
//!
//! Liveness is decided conservatively. A stale heartbeat is not death: a
//! runtime paused in another namespace keeps a live agent whose heartbeat
//! stops, and nothing observable here distinguishes the two. So an entry is
//! swept only when death is provable, and one that is merely unverifiable
//! keeps blocking until `ClearWriter` removes it deliberately.

use std::collections::HashMap;
use std::io;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::opencode_auth_store::{self as store, StoreError};

/// Identity of one opencode process unc launched.
///
/// The execution generation and spawn incarnation are part of it on purpose.
/// Keyed on runtime and agent alone, a replacement spawn after a crash would
/// collide with its predecessor's surviving record, leaving only two bad
/// options: run unregistered, or overwrite a record whose process may still
/// be alive. With both ids in the name the replacement registers cleanly and
/// the predecessor stays as its own entry until its death is provable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriterIdentity {
    pub runtime_id: String,
    pub agent_id: String,
    pub execution_generation: u64,
    pub spawn_incarnation_id: Uuid,
}

impl WriterIdentity {
    /// The record's file stem, and the opaque id a blocked mutation hands the
    /// UI for `ClearWriter`. Sanitized because both halves come from ids the
    /// control plane minted and an agent id is free-form enough to carry a
    /// path separator.
    pub fn entry_id(&self) -> String {
        format!(
            "{}-{}-{}-{}",
            sanitize(&self.runtime_id),
            sanitize(&self.agent_id),
            self.execution_generation,
            self.spawn_incarnation_id
        )
    }
}

/// Reduce an id to characters that are safe as one filename component. `.`
/// is not among them: an id ending up as `..` or `.` would name a directory
/// rather than a record, and the only `.` in a record's name is the one this
/// module puts before `json`.
fn sanitize(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(96)
        .collect()
}

/// An entry id is used as a filename, so it is validated before it is ever
/// joined onto the registry directory. No `.` and no separator can survive
/// this, so `..`, an absolute path and a nested path are all impossible by
/// construction rather than by a traversal check that has to be right.
pub fn valid_entry_id(entry_id: &str) -> bool {
    !entry_id.is_empty()
        && entry_id.len() <= 256
        && entry_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// One registry record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriterRecord {
    pub runtime_id: String,
    pub agent_id: String,
    pub execution_generation: u64,
    pub spawn_incarnation_id: Uuid,
    /// Absent between phase one and phase two: the reservation exists before
    /// the child does. A record with no pid blocks mutations by itself, which
    /// is what covers the fork window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// Kernel boot id. A record from another boot describes a process that
    /// cannot exist.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_id: Option<String>,
    /// `/proc/<pid>/stat` field 22. Distinguishes the process from a later
    /// one that recycled its pid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_time: Option<u64>,
    /// Inode of the writer's PID namespace. Without it, a pid from another
    /// namespace read against this `/proc` names an unrelated process, and a
    /// live agent elsewhere would look provably dead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid_namespace: Option<u64>,
    /// Unix seconds of the last heartbeat. Kept for the view, never used to
    /// decide death.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heartbeat: Option<u64>,
}

impl WriterRecord {
    fn identity(&self) -> WriterIdentity {
        WriterIdentity {
            runtime_id: self.runtime_id.clone(),
            agent_id: self.agent_id.clone(),
            execution_generation: self.execution_generation,
            spawn_incarnation_id: self.spawn_incarnation_id,
        }
    }
}

/// What can be said about a registered writer's process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Liveness {
    /// Same boot and namespace, and the pid is gone or has been recycled.
    /// Safe to sweep without asking.
    ProvablyDead,
    /// The process is there. A mutation must not proceed and `ClearWriter`
    /// must refuse.
    Alive,
    /// Nothing here can decide: a reservation with no pid yet, a record from
    /// another PID namespace, or a `/proc` that would not answer. Keeps
    /// blocking until an operator clears it.
    Unverifiable,
}

impl Liveness {
    pub fn as_str(self) -> &'static str {
        match self {
            Liveness::ProvablyDead => "dead",
            Liveness::Alive => "alive",
            Liveness::Unverifiable => "unverifiable",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RegistryError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("writer registry {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("a writer record for this exact spawn already exists")]
    AlreadyRegistered,
    #[error("the writer reservation is gone")]
    ReservationGone,
    #[error("invalid writer entry id")]
    InvalidEntryId,
}

impl RegistryError {
    fn io(path: &Path, source: io::Error) -> Self {
        Self::Io {
            path: path.to_path_buf(),
            source,
        }
    }
}

/// A registered writer, from the registry's point of view.
#[derive(Debug, Clone)]
pub struct WriterEntry {
    pub entry_id: String,
    pub record: WriterRecord,
    pub liveness: Liveness,
}

/// This host's kernel boot id, `None` when `/proc` will not answer.
pub fn boot_id() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// This process's PID namespace inode.
pub fn pid_namespace() -> Option<u64> {
    use std::os::unix::fs::MetadataExt as _;
    std::fs::metadata("/proc/self/ns/pid").ok().map(|m| m.ino())
}

/// `/proc/<pid>/stat` field 22 (`starttime`, clock ticks since boot).
///
/// The comm field is parenthesised and may itself contain spaces and
/// parentheses, so the split is anchored on the LAST `)` rather than
/// whitespace.
pub fn start_time(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(19)?.parse().ok()
}

/// `/proc/<pid>/stat` field 5 (`pgrp`).
fn process_group(pid: u32) -> Option<i32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(2)?.parse().ok()
}

/// Whether `pgid` names a live process group made up only of opencode
/// processes.
///
/// The orphan sweep uses this before signalling a group whose leader is
/// already gone. A process group keeps its id while any member lives, but the
/// leader's pid becomes reusable once it is reaped, so a bare `kill(-pgid)`
/// could in principle reach an unrelated group that happens to have taken
/// that number. Checking every member's executable first removes that: a
/// group with a member that is not opencode is left alone.
pub fn pgroup_is_opencode(pgid: i32) -> bool {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return false;
    };
    let mut members = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(|n| n.parse::<u32>().ok()) else {
            continue;
        };
        if process_group(pid) != Some(pgid) {
            continue;
        }
        let Ok(cmdline) = std::fs::read(format!("/proc/{pid}/cmdline")) else {
            // It exited between the listing and the read, or it is not ours to
            // look at. Either way this group cannot be shown to be opencode.
            continue;
        };
        if !mentions_opencode(&cmdline) {
            return false;
        }
        members += 1;
    }
    members > 0
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn create_reservation(path: &Path) -> io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

/// Phase one of registration: an `O_EXCL` reservation carrying the identity
/// and no process fields, created BEFORE opencode launches.
///
/// A reservation blocks mutations on its own, so the window between fork and
/// a completed record is covered rather than open. Every failure here fails
/// the spawn, because an opencode process with no record is one no mutation
/// guard can see.
///
/// An `O_EXCL` collision is normally a duplicate spawn of one incarnation,
/// but it is also what a crashed runtime leaves behind: the record's guard
/// never ran, and the identity is reused on respawn. So a colliding record
/// whose process is provably dead is swept and the reservation retried, or
/// that agent could never start again on this host.
pub fn reserve(auth_path: &Path, identity: &WriterIdentity) -> Result<PathBuf, RegistryError> {
    let dir = store::writers_dir(auth_path)?;
    std::fs::create_dir_all(&dir).map_err(|e| RegistryError::io(&dir, e))?;
    let path = dir.join(format!("{}.json", identity.entry_id()));
    let record = WriterRecord {
        runtime_id: identity.runtime_id.clone(),
        agent_id: identity.agent_id.clone(),
        execution_generation: identity.execution_generation,
        spawn_incarnation_id: identity.spawn_incarnation_id,
        pid: None,
        boot_id: boot_id(),
        start_time: None,
        pid_namespace: pid_namespace(),
        heartbeat: Some(now_secs()),
    };
    let bytes =
        serde_json::to_vec(&record).map_err(|e| RegistryError::io(&path, io::Error::other(e)))?;
    let mut file = match create_reservation(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            // Sweep only what can be proven dead. `Alive` is a real duplicate
            // spawn and `Unverifiable` is a record nobody here may judge, and
            // both keep blocking until an operator clears them.
            match read_record(&path) {
                Ok(Some(existing)) if classify(&existing) == Liveness::ProvablyDead => {}
                Ok(_) => return Err(RegistryError::AlreadyRegistered),
                Err(e) => return Err(e),
            }
            std::fs::remove_file(&path).map_err(|e| RegistryError::io(&path, e))?;
            create_reservation(&path).map_err(|e| {
                if e.kind() == io::ErrorKind::AlreadyExists {
                    RegistryError::AlreadyRegistered
                } else {
                    RegistryError::io(&path, e)
                }
            })?
        }
        Err(e) => return Err(RegistryError::io(&path, e)),
    };
    use std::io::Write as _;
    file.write_all(&bytes)
        .map_err(|e| RegistryError::io(&path, e))?;
    Ok(path)
}

/// Phase two: fill in the process fields once the child exists.
///
/// Call with the commit lock held. The lock is what makes this safe against
/// `ClearWriter`: serialized, either the clear sees a live pid and refuses,
/// or this call finds its reservation gone and the caller kills the child.
pub fn complete(path: &Path, pid: u32) -> Result<(), RegistryError> {
    let mut record = match read_record(path) {
        Ok(Some(record)) => record,
        Ok(None) => return Err(RegistryError::ReservationGone),
        Err(e) => return Err(e),
    };
    record.pid = Some(pid);
    record.boot_id = boot_id();
    record.start_time = start_time(pid);
    record.pid_namespace = pid_namespace();
    record.heartbeat = Some(now_secs());
    write_record(path, &record)
}

/// Refresh a record's heartbeat. Best-effort: the heartbeat informs the view
/// and never decides liveness, so a failure here is not worth failing a
/// running agent over.
pub fn touch(path: &Path) {
    if let Ok(Some(mut record)) = read_record(path) {
        record.heartbeat = Some(now_secs());
        let _ = write_record(path, &record);
    }
}

/// Remove a record. Called when the opencode process exits.
pub fn unregister(path: &Path) {
    let _ = std::fs::remove_file(path);
}

fn read_record(path: &Path) -> Result<Option<WriterRecord>, RegistryError> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(RegistryError::io(path, e)),
    };
    match serde_json::from_str::<WriterRecord>(&text) {
        Ok(record) => Ok(Some(record)),
        Err(e) => Err(RegistryError::io(path, io::Error::other(e))),
    }
}

fn write_record(path: &Path, record: &WriterRecord) -> Result<(), RegistryError> {
    let bytes =
        serde_json::to_vec(record).map_err(|e| RegistryError::io(path, io::Error::other(e)))?;
    let tmp = path.with_extension(format!("json.unc-{}.tmp", Uuid::new_v4()));
    let result = (|| -> io::Result<()> {
        use std::io::Write as _;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&bytes)?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| RegistryError::io(path, e))
}

/// Classify a record's process. See [`Liveness`].
pub fn classify(record: &WriterRecord) -> Liveness {
    let current_boot = boot_id();
    match (record.boot_id.as_deref(), current_boot.as_deref()) {
        // A record from an earlier boot describes a process that cannot be
        // running now, whatever its pid says.
        (Some(recorded), Some(current)) if recorded != current => return Liveness::ProvablyDead,
        // With no boot id on either side there is no way to tell a live pid
        // from a recycled one across a restart.
        (None, _) | (_, None) => return Liveness::Unverifiable,
        _ => {}
    }
    // A pid only means something inside its own namespace. Read against the
    // wrong one it names an unrelated process, and a live agent in another
    // container would look dead.
    if record.pid_namespace != pid_namespace() {
        return Liveness::Unverifiable;
    }
    let Some(pid) = record.pid else {
        // A phase-one reservation. Unverifiable by construction, and that is
        // the point: it blocks until phase two completes or the spawn fails.
        return Liveness::Unverifiable;
    };
    if !Path::new(&format!("/proc/{pid}")).exists() {
        return Liveness::ProvablyDead;
    }
    match (start_time(pid), record.start_time) {
        (Some(current), Some(recorded)) if current != recorded => Liveness::ProvablyDead,
        (Some(_), Some(_)) => Liveness::Alive,
        // `/proc/<pid>` is there but would not tell us whose it is.
        _ => Liveness::Unverifiable,
    }
}

/// Read the registry, sweeping records whose death is provable.
///
/// Call with the commit lock held: a sweep that unlinks a record racing a
/// phase-two completion would leave a running agent invisible.
pub fn scan(auth_path: &Path) -> Result<Vec<WriterEntry>, RegistryError> {
    let dir = store::writers_dir(auth_path)?;
    let iter = match std::fs::read_dir(&dir) {
        Ok(iter) => iter,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(RegistryError::io(&dir, e)),
    };
    let mut entries = Vec::new();
    for dir_entry in iter {
        let dir_entry = dir_entry.map_err(|e| RegistryError::io(&dir, e))?;
        let path = dir_entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let record = match read_record(&path) {
            Ok(Some(record)) => record,
            // A record removed under us is a writer that exited. A record
            // that will not parse is removed: it names no process anyone can
            // verify, and leaving it would block every mutation forever with
            // nothing an operator could act on.
            Ok(None) => continue,
            Err(_) => {
                let _ = std::fs::remove_file(&path);
                continue;
            }
        };
        let liveness = classify(&record);
        if liveness == Liveness::ProvablyDead {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        let entry_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_string)
            .unwrap_or_else(|| record.identity().entry_id());
        entries.push(WriterEntry {
            entry_id,
            record,
            liveness,
        });
    }
    entries.sort_by(|a, b| a.entry_id.cmp(&b.entry_id));
    Ok(entries)
}

/// Resolve an entry id to its record path inside this store's registry.
///
/// The id is validated as a bare filename and joined onto the registry
/// directory, so nothing a client sends can name a file elsewhere.
pub fn entry_path(auth_path: &Path, entry_id: &str) -> Result<PathBuf, RegistryError> {
    if !valid_entry_id(entry_id) {
        return Err(RegistryError::InvalidEntryId);
    }
    Ok(store::writers_dir(auth_path)?.join(format!("{entry_id}.json")))
}

/// Remove one registry entry on an operator's instruction.
///
/// Call with the commit lock held. Refuses a writer that is or has become
/// verifiably alive: the point of clearing is to release a blocker whose
/// process nothing can check, not to hide a running agent.
pub fn clear(auth_path: &Path, entry_id: &str) -> Result<ClearOutcome, RegistryError> {
    let path = entry_path(auth_path, entry_id)?;
    let Some(record) = read_record(&path)? else {
        return Ok(ClearOutcome::Absent);
    };
    match classify(&record) {
        Liveness::Alive => Ok(ClearOutcome::Alive),
        Liveness::ProvablyDead | Liveness::Unverifiable => {
            std::fs::remove_file(&path).map_err(|e| RegistryError::io(&path, e))?;
            Ok(ClearOutcome::Cleared)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClearOutcome {
    Cleared,
    /// The writer is running. Nothing was removed.
    Alive,
    /// Already gone, which is the state the caller wanted.
    Absent,
}

/// Where the foreign-writer scan enumerates processes in production. Tests
/// hand `scan_foreign` a synthetic tree instead, because the real one holds
/// whatever else runs on the host.
pub const PROC_ROOT: &str = "/proc";

/// An opencode process on this host that unc did not launch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignWriter {
    pub pid: u32,
}

#[derive(Debug, thiserror::Error)]
pub enum ScanError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("cannot enumerate /proc, so an opencode process outside unc cannot be ruled out: {0}")]
    ProcUnreadable(io::Error),
    #[error("cannot read the environment of opencode process {pid}, so its credential store cannot be ruled out")]
    CandidateUnreadable { pid: u32 },
}

/// Look for opencode processes unc did not launch that resolve to the same
/// `auth.json`.
///
/// Presence is provable, absence is not, so every candidate that cannot be
/// classified is an error and the caller refuses the mutation. `ours` holds
/// the pids the registry already accounts for, which are handled by the
/// registry's own liveness rules instead. `proc_root` is [`PROC_ROOT`]
/// outside tests.
pub fn scan_foreign(
    proc_root: &Path,
    auth_path: &Path,
    ours: &std::collections::HashSet<u32>,
) -> Result<Vec<ForeignWriter>, ScanError> {
    let iter = std::fs::read_dir(proc_root).map_err(ScanError::ProcUnreadable)?;
    let mut found = Vec::new();
    for entry in iter {
        let entry = entry.map_err(ScanError::ProcUnreadable)?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == std::process::id() || ours.contains(&pid) {
            continue;
        }
        let process = entry.path();
        let cmdline = match std::fs::read(process.join("cmdline")) {
            Ok(bytes) => bytes,
            // Gone between the listing and the read, or never ours to see.
            // `cmdline` is world-readable, so an unreadable one is a process
            // that has exited.
            Err(_) => continue,
        };
        if !mentions_opencode(&cmdline) {
            continue;
        }
        let environ = match std::fs::read(process.join("environ")) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            // An opencode process whose environment is closed to us. It may
            // or may not share this store; refusing is the only honest
            // answer.
            Err(_) => return Err(ScanError::CandidateUnreadable { pid }),
        };
        let env = parse_environ(&environ);
        let Ok(their_store) = store::auth_file(&env) else {
            // An opencode process with neither HOME nor XDG_DATA_HOME cannot
            // resolve a store at all, so it cannot be writing ours.
            continue;
        };
        if same_file(&their_store, auth_path) {
            found.push(ForeignWriter { pid });
        }
    }
    Ok(found)
}

/// Whether an argv is an opencode process.
///
/// Matched on the EXECUTABLE, not on any argument that happens to contain the
/// word: a `grep opencode`, or this test binary run with an
/// `adapter::opencode_auth` filter, is not a credential writer, and treating
/// it as one would refuse every mutation on a busy host. opencode ships as a
/// launcher, so a node/bun/deno argv0 is followed by the script path, which
/// is checked the same way.
fn mentions_opencode(cmdline: &[u8]) -> bool {
    let args: Vec<String> = cmdline
        .split(|b| *b == 0)
        .filter(|arg| !arg.is_empty())
        .map(|arg| String::from_utf8_lossy(arg).to_string())
        .collect();
    let Some(argv0) = args.first() else {
        return false;
    };
    if is_opencode_executable(argv0) {
        return true;
    }
    let launcher = basename(argv0);
    if !matches!(launcher, "node" | "bun" | "deno" | "node.exe" | "bun.exe") {
        return false;
    }
    // Only the script path, which is the first argument that is a path, not
    // every flag the launcher took.
    args.iter().skip(1).any(|arg| is_opencode_executable(arg))
}

fn is_opencode_executable(arg: &str) -> bool {
    matches!(
        basename(arg),
        "opencode" | "opencode.js" | "opencode.mjs" | "opencode.cjs"
    )
}

fn basename(arg: &str) -> &str {
    arg.rsplit('/').next().unwrap_or(arg)
}

fn parse_environ(bytes: &[u8]) -> HashMap<String, String> {
    bytes
        .split(|b| *b == 0)
        .filter(|pair| !pair.is_empty())
        .filter_map(|pair| {
            let text = String::from_utf8_lossy(pair);
            let (key, value) = text.split_once('=')?;
            Some((key.to_string(), value.to_string()))
        })
        .collect()
}

/// Whether two paths name the same store. Compared textually after
/// normalisation, plus by inode when both exist: a store that does not exist
/// yet has no inode, and that is the common case on a host nobody has logged
/// in on.
fn same_file(a: &Path, b: &Path) -> bool {
    if normalize(a) == normalize(b) {
        return true;
    }
    use std::os::unix::fs::MetadataExt as _;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(ma), Ok(mb)) => ma.dev() == mb.dev() && ma.ino() == mb.ino(),
        _ => false,
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// A `Value` for the ack: identity and liveness, never a path.
pub fn entry_json(entry: &WriterEntry) -> Value {
    serde_json::json!({
        "entryId": entry.entry_id,
        "runtimeId": entry.record.runtime_id,
        "agentId": entry.record.agent_id,
        "liveness": entry.liveness.as_str(),
    })
}

/// A synthetic `/proc` for `scan_foreign`, so a test sees only the processes
/// it planted.
#[cfg(test)]
pub(super) mod fake_proc {
    use std::path::Path;

    /// A process whose `cmdline` is `argv` and whose environment holds
    /// `env`. `env: None` leaves an `environ` the scan cannot read: a
    /// directory fails with `EISDIR`, which holds even for a root test run
    /// that file permissions would not stop.
    pub fn plant(proc_root: &Path, pid: u32, argv: &[&str], env: Option<&[(&str, &str)]>) {
        let dir = proc_root.join(pid.to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let mut cmdline = Vec::new();
        for arg in argv {
            cmdline.extend_from_slice(arg.as_bytes());
            cmdline.push(0);
        }
        std::fs::write(dir.join("cmdline"), cmdline).unwrap();
        match env {
            Some(pairs) => {
                let mut environ = Vec::new();
                for (key, value) in pairs {
                    environ.extend_from_slice(format!("{key}={value}").as_bytes());
                    environ.push(0);
                }
                std::fs::write(dir.join("environ"), environ).unwrap();
            }
            None => std::fs::create_dir(dir.join("environ")).unwrap(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(agent: &str, generation: u64) -> WriterIdentity {
        WriterIdentity {
            runtime_id: "01RUNTIME".into(),
            agent_id: agent.into(),
            execution_generation: generation,
            spawn_incarnation_id: Uuid::from_u128(generation as u128 + 1),
        }
    }

    #[test]
    fn entry_ids_are_filename_safe_and_incarnation_scoped() {
        let mut messy = identity("../../etc/passwd", 3);
        messy.runtime_id = "rt/../x".into();
        let id = messy.entry_id();
        assert!(valid_entry_id(&id), "{id}");
        assert!(!id.contains('/'));
        assert!(!id.contains('.'));

        // A replacement spawn must not collide with its predecessor.
        assert_ne!(identity("a", 1).entry_id(), identity("a", 2).entry_id());
    }

    #[test]
    fn entry_id_validation_rejects_traversal() {
        assert!(!valid_entry_id(""));
        assert!(!valid_entry_id(".."));
        assert!(!valid_entry_id("."));
        assert!(!valid_entry_id("../secrets"));
        assert!(!valid_entry_id("a/b"));
        assert!(!valid_entry_id("/etc/shadow"));
        assert!(!valid_entry_id("a\0b"));
        assert!(valid_entry_id("rt-agent-0-0f0f"));
    }

    #[test]
    fn entry_path_refuses_to_escape_the_registry() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        assert!(matches!(
            entry_path(&auth, "../../auth.json"),
            Err(RegistryError::InvalidEntryId)
        ));
        let ok = entry_path(&auth, "rt-a-0-1").unwrap();
        assert!(ok.starts_with(dir.path().join("opencode")));
    }

    #[test]
    fn a_reservation_blocks_by_itself_and_completion_fills_the_process_in() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let id = identity("agent-1", 0);
        let path = reserve(&auth, &id).unwrap();

        let entries = scan(&auth).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].record.pid, None);
        assert_eq!(
            entries[0].liveness,
            Liveness::Unverifiable,
            "a reservation must keep blocking until its spawn resolves"
        );

        complete(&path, std::process::id()).unwrap();
        let entries = scan(&auth).unwrap();
        assert_eq!(entries[0].record.pid, Some(std::process::id()));
        assert_eq!(entries[0].liveness, Liveness::Alive);
    }

    #[test]
    fn a_duplicate_spawn_of_one_incarnation_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let id = identity("agent-1", 0);
        reserve(&auth, &id).unwrap();
        assert!(matches!(
            reserve(&auth, &id),
            Err(RegistryError::AlreadyRegistered)
        ));
    }

    #[test]
    fn a_crashed_runtimes_record_does_not_wall_off_the_respawn() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let id = identity("agent-1", 0);
        let path = reserve(&auth, &id).unwrap();
        // What a runtime that died without running the guard leaves: a
        // completed record whose process is gone. The respawn reuses the same
        // identity, so without a sweep the O_EXCL collision would refuse this
        // agent forever.
        let mut record = read_record(&path).unwrap().unwrap();
        record.pid = Some(std::process::id());
        record.start_time = start_time(std::process::id()).map(|t| t + 1);
        write_record(&path, &record).unwrap();
        assert_eq!(classify(&record), Liveness::ProvablyDead);

        let again = reserve(&auth, &id).unwrap();
        assert_eq!(again, path);
        let entries = scan(&auth).unwrap();
        assert_eq!(entries.len(), 1, "the sweep must not leave a second record");
        assert_eq!(
            entries[0].record.pid, None,
            "the surviving record is the new reservation, not the corpse"
        );
    }

    #[test]
    fn a_replacement_spawn_registers_beside_its_predecessor() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let first = reserve(&auth, &identity("agent-1", 0)).unwrap();
        complete(&first, std::process::id()).unwrap();
        reserve(&auth, &identity("agent-1", 1)).unwrap();
        assert_eq!(scan(&auth).unwrap().len(), 2);
    }

    #[test]
    fn completion_after_the_reservation_is_cleared_reports_it() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let path = reserve(&auth, &identity("agent-1", 0)).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(matches!(
            complete(&path, std::process::id()),
            Err(RegistryError::ReservationGone)
        ));
    }

    #[test]
    fn a_record_from_another_boot_is_provably_dead() {
        let record = WriterRecord {
            runtime_id: "rt".into(),
            agent_id: "a".into(),
            execution_generation: 0,
            spawn_incarnation_id: Uuid::nil(),
            pid: Some(std::process::id()),
            boot_id: Some("00000000-0000-0000-0000-000000000000".into()),
            start_time: start_time(std::process::id()),
            pid_namespace: pid_namespace(),
            heartbeat: Some(0),
        };
        assert_eq!(classify(&record), Liveness::ProvablyDead);
    }

    #[test]
    fn a_record_from_another_pid_namespace_is_unverifiable() {
        let record = WriterRecord {
            runtime_id: "rt".into(),
            agent_id: "a".into(),
            execution_generation: 0,
            spawn_incarnation_id: Uuid::nil(),
            pid: Some(std::process::id()),
            boot_id: boot_id(),
            start_time: start_time(std::process::id()),
            // Never a real inode, so it cannot accidentally match.
            pid_namespace: Some(1),
            heartbeat: Some(0),
        };
        assert_eq!(classify(&record), Liveness::Unverifiable);
    }

    #[test]
    fn a_recycled_pid_is_not_the_process_that_registered() {
        let record = WriterRecord {
            runtime_id: "rt".into(),
            agent_id: "a".into(),
            execution_generation: 0,
            spawn_incarnation_id: Uuid::nil(),
            pid: Some(std::process::id()),
            boot_id: boot_id(),
            start_time: start_time(std::process::id()).map(|t| t + 1),
            pid_namespace: pid_namespace(),
            heartbeat: Some(now_secs()),
        };
        assert_eq!(classify(&record), Liveness::ProvablyDead);
    }

    #[test]
    fn a_stale_heartbeat_alone_never_sweeps() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let path = reserve(&auth, &identity("agent-1", 0)).unwrap();
        complete(&path, std::process::id()).unwrap();
        let mut record = read_record(&path).unwrap().unwrap();
        record.heartbeat = Some(1);
        write_record(&path, &record).unwrap();

        let entries = scan(&auth).unwrap();
        assert_eq!(
            entries.len(),
            1,
            "a live process with an old heartbeat stays"
        );
        assert_eq!(entries[0].liveness, Liveness::Alive);
    }

    #[test]
    fn clear_removes_an_unverifiable_entry_and_refuses_a_live_one() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");

        let reservation = identity("agent-1", 0);
        reserve(&auth, &reservation).unwrap();
        assert_eq!(
            clear(&auth, &reservation.entry_id()).unwrap(),
            ClearOutcome::Cleared
        );
        assert!(scan(&auth).unwrap().is_empty());

        let live = identity("agent-2", 0);
        let path = reserve(&auth, &live).unwrap();
        complete(&path, std::process::id()).unwrap();
        assert_eq!(clear(&auth, &live.entry_id()).unwrap(), ClearOutcome::Alive);
        assert_eq!(scan(&auth).unwrap().len(), 1);

        assert_eq!(clear(&auth, "not-there").unwrap(), ClearOutcome::Absent);
    }

    #[test]
    fn two_runtimes_registering_concurrently_lose_no_entries() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let mut handles = Vec::new();
        for n in 0..8 {
            let auth = auth.clone();
            handles.push(std::thread::spawn(move || {
                let id = WriterIdentity {
                    runtime_id: format!("rt{n}"),
                    agent_id: format!("agent{n}"),
                    execution_generation: 0,
                    spawn_incarnation_id: Uuid::from_u128(n),
                };
                let path = reserve(&auth, &id).unwrap();
                complete(&path, std::process::id()).unwrap();
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(scan(&auth).unwrap().len(), 8);
    }

    #[test]
    fn an_unparsable_record_is_removed_rather_than_blocking_forever() {
        let dir = tempfile::tempdir().unwrap();
        let auth = dir.path().join("opencode/auth.json");
        let writers = store::writers_dir(&auth).unwrap();
        std::fs::create_dir_all(&writers).unwrap();
        std::fs::write(writers.join("junk.json"), "not json").unwrap();
        assert!(scan(&auth).unwrap().is_empty());
        assert!(!writers.join("junk.json").exists());
    }

    #[test]
    fn only_an_opencode_executable_counts_as_a_candidate() {
        assert!(mentions_opencode(
            b"/usr/bin/node\0/opt/opencode/bin/opencode\0serve\0"
        ));
        assert!(mentions_opencode(b"opencode\0auth\0login\0"));
        assert!(mentions_opencode(b"/usr/local/bin/opencode\0serve\0"));
        assert!(!mentions_opencode(b"/usr/bin/codex\0serve\0"));
        // A path whose DIRECTORY mentions opencode is not the binary.
        assert!(!mentions_opencode(b"/opt/opencode/bin/node\0server.js\0"));
        // The word in an ARGUMENT is not a credential writer. This test
        // binary run with a filter is exactly that, and treating it as a
        // writer would refuse every mutation on a busy host.
        assert!(!mentions_opencode(b"/usr/bin/grep\0opencode\0/etc/hosts\0"));
        let mine = std::fs::read(format!("/proc/{}/cmdline", std::process::id())).unwrap();
        assert!(
            !mentions_opencode(&mine),
            "the test binary, filters and all, must not look like opencode"
        );
    }

    #[test]
    fn the_scan_ignores_opencode_processes_pointed_at_another_store() {
        let dir = tempfile::tempdir().unwrap();
        let ours = dir.path().join("a/opencode/auth.json");
        let theirs = dir.path().join("b/opencode/auth.json");
        assert!(!same_file(&ours, &theirs));
        assert!(same_file(&ours, &dir.path().join("a/./opencode/auth.json")));
    }

    #[test]
    fn environ_parsing_keeps_values_with_equals_signs() {
        let env = parse_environ(b"HOME=/home/u\0XDG_DATA_HOME=/d\0A=b=c\0");
        assert_eq!(env.get("HOME").unwrap(), "/home/u");
        assert_eq!(env.get("A").unwrap(), "b=c");
    }

    /// A store under `<dir>/data` plus an empty synthetic `/proc`.
    fn scan_fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let auth = data.join("opencode/auth.json");
        let proc_root = dir.path().join("proc");
        std::fs::create_dir_all(&proc_root).unwrap();
        (dir, auth, proc_root)
    }

    fn data_home(auth: &Path) -> String {
        auth.parent()
            .and_then(Path::parent)
            .unwrap()
            .display()
            .to_string()
    }

    #[test]
    fn an_opencode_process_on_our_store_is_a_foreign_writer() {
        let (_dir, auth, proc_root) = scan_fixture();
        let data = data_home(&auth);
        fake_proc::plant(
            &proc_root,
            41,
            &["/usr/local/bin/opencode", "serve"],
            Some(&[("XDG_DATA_HOME", data.as_str())]),
        );
        let found = scan_foreign(&proc_root, &auth, &Default::default()).unwrap();
        assert_eq!(found, vec![ForeignWriter { pid: 41 }]);
    }

    #[test]
    fn the_scan_skips_other_stores_and_other_programs() {
        let (dir, auth, proc_root) = scan_fixture();
        let data = data_home(&auth);
        let elsewhere = dir.path().join("elsewhere").display().to_string();
        fake_proc::plant(
            &proc_root,
            41,
            &["opencode", "serve"],
            Some(&[("XDG_DATA_HOME", elsewhere.as_str())]),
        );
        // Not opencode, so its environment is never read, readable or not.
        fake_proc::plant(&proc_root, 42, &["/usr/bin/grep", "opencode"], None);
        fake_proc::plant(
            &proc_root,
            43,
            &["/usr/bin/codex"],
            Some(&[("XDG_DATA_HOME", data.as_str())]),
        );
        // Not a pid at all.
        std::fs::create_dir(proc_root.join("self")).unwrap();
        assert!(scan_foreign(&proc_root, &auth, &Default::default())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn an_opencode_process_with_a_closed_environment_is_inconclusive() {
        let (_dir, auth, proc_root) = scan_fixture();
        fake_proc::plant(
            &proc_root,
            41,
            &["node", "/opt/opencode/bin/opencode"],
            None,
        );
        assert!(matches!(
            scan_foreign(&proc_root, &auth, &Default::default()),
            Err(ScanError::CandidateUnreadable { pid: 41 })
        ));
    }

    #[test]
    fn our_own_pids_are_left_to_the_registry() {
        let (_dir, auth, proc_root) = scan_fixture();
        let data = data_home(&auth);
        // Both would count as a foreign writer if they were not ours, and the
        // second would fail the scan outright.
        fake_proc::plant(
            &proc_root,
            41,
            &["opencode", "serve"],
            Some(&[("XDG_DATA_HOME", data.as_str())]),
        );
        fake_proc::plant(&proc_root, std::process::id(), &["opencode"], None);
        let ours = std::collections::HashSet::from([41]);
        assert!(scan_foreign(&proc_root, &auth, &ours).unwrap().is_empty());
    }

    #[test]
    fn a_missing_proc_root_is_inconclusive() {
        let (dir, auth, _proc_root) = scan_fixture();
        assert!(matches!(
            scan_foreign(&dir.path().join("absent"), &auth, &Default::default()),
            Err(ScanError::ProcUnreadable(_))
        ));
    }

    #[test]
    fn start_time_survives_a_comm_field_with_spaces() {
        // Field 22 of a synthetic stat line whose comm holds both a space
        // and a closing paren.
        let fields: Vec<String> = (4..=52).map(|n| n.to_string()).collect();
        let stat = format!("7 (od (d) th) S {}", fields.join(" "));
        let rest = &stat[stat.rfind(')').unwrap() + 1..];
        assert_eq!(
            rest.split_whitespace().nth(19).unwrap(),
            "22",
            "starttime is the 22nd field overall"
        );
    }
}
