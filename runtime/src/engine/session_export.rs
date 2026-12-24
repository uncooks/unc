//! `ExportAgentSession` — one zip per agent session, assembled on the
//! runtime's disk and streamed to the control plane over HTTP.
//!
//! # Why HTTP and not the WS wire
//!
//! `AgentArtifact.contents` is base64 capped at ~1.5 MB of raw bytes, and real
//! transcripts blow straight through it (measured: Claude JSONL p90 ≈ 2.1 MB,
//! max 17 MB; codex rollouts p90 ≈ 2.1 MB, max 16.8 MB). So the control plane
//! hands the runtime two signed URLs — one to read the session's events from,
//! one to POST the finished zip to — and the bytes never touch the socket.
//!
//! # Why nothing here consults the live agent map
//!
//! The download must work for an agent whose process exited hours ago, which is
//! the whole point of the feature. The engine admits the exact execution cwd
//! or proves the existing workspace before it hands the paths to this job.
//! A live handle is used only to *improve* two things (codex's authoritative
//! rollout path, opencode's HTTP transcript), never as a precondition.
//!
//! # Best-effort collection
//!
//! An `events.jsonl` collection failure aborts the export. Other collection
//! failures appear in `manifest.json` warnings. Invalid JSON members and
//! records become fixed redaction markers so interrupted writes remain exportable.

const EXPORT_JOB_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);

use std::io::{BufRead, Read, Write as _};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt as _;

use crate::engine::agent_supervisor::SessionExportFacts;
use crate::types::AgentId;

/// A 17 MB transcript over a slow link is normal, a 5-minute one is not.
const EXPORT_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// Header carrying the failure reason on the empty-body POST that reports a
/// failed export. The control plane keys its "export failed" state off this.
pub const EXPORT_ERROR_HEADER: &str = "X-Unc-Export-Error";

/// Zip member paths. Kept as constants because the control plane's unzip side
/// reads them by name.
const MEMBER_MANIFEST: &str = "manifest.json";
const MEMBER_EVENTS: &str = "events.jsonl";
const MEMBER_PTY: &str = "pty/session.cast";

/// Everything one export needs, captured by value so the job can outlive the
/// command handler that accepted it.
#[derive(Clone)]
pub struct ExportJob {
    pub agent_id: AgentId,
    pub adapter: String,
    pub session_id: Option<String>,
    pub export_id: String,
    pub events_url: String,
    pub upload_url: String,
    /// Verbatim control-plane JSON used as the base of `manifest.json`.
    pub manifest: String,
    /// The agent's reconstructed cwd — a git worktree or a scratch workspace.
    pub worktree_path: PathBuf,
    /// Descriptor-pinned `<repos_dir>/runtime/<agent_id>`.
    pub artifacts_root: Option<crate::safe_remove::PinnedRoot>,
    /// Directory the staging dir is created under.
    pub staging_root: PathBuf,
    /// Descriptor pinned when the runtime admitted `--repos-dir`.
    pub cleanup_root: crate::safe_remove::PinnedRoot,
    pub(super) claude: Option<ClaudeAddress>,
    /// Descriptor pinned when the runtime admitted `$CODEX_HOME`.
    pub codex_root: crate::safe_remove::PinnedRoot,
    pub(crate) durable_store: Option<std::sync::Arc<crate::ws_client::DurableSignalStore>>,
    /// Session-matched facts captured before the job started.
    pub live_facts: Option<SessionExportFacts>,
}

#[derive(Clone)]
pub(super) struct ClaudeAddress {
    pub projects: crate::safe_remove::PinnedRoot,
    pub cwd: Option<PathBuf>,
    pub historical: bool,
}

/// One file destined for the zip.
struct Member {
    /// Path inside the zip, always `/`-separated.
    name: String,
    source: std::fs::File,
}

/// Accumulates members + warnings while collectors run.
#[derive(Default)]
pub(super) struct Collected {
    members: Vec<Member>,
    warnings: Vec<String>,
    truncated_pty_recording: bool,
}

impl Collected {
    fn add(&mut self, name: impl Into<String>, source: std::fs::File) {
        self.members.push(Member {
            name: name.into(),
            source,
        });
    }

    fn warn(&mut self, message: impl Into<String>) {
        let message = message.into();
        tracing::warn!("session export: {message}");
        self.warnings.push(message);
    }
}

/// Run one export to completion. Never returns an error: the outcome is
/// reported to the control plane over HTTP, because that is the only channel
/// the browser tab waiting on the download is listening to.
pub(super) async fn run_export(
    job: ExportJob,
    members: Collected,
    claim: std::sync::Arc<super::WorkspaceClaimLease>,
    session_use: super::agent_removal::SessionUseGuard,
) {
    retry_pending_cleanups(&job).await;
    let staging = job.staging_root.join(format!("export-{}", job.export_id));
    let owner_token = match job.durable_store.as_ref() {
        Some(store) => match store.persist_export_cleanup(&job.export_id).await {
            Ok(token) => Some(token),
            Err(error) => {
                let error = format!("could not persist export cleanup intent: {error}");
                tracing::error!(export_id = %job.export_id, "{error}");
                report_failure(&job.upload_url, &error).await;
                return;
            }
        },
        None => None,
    };
    if let (Some(store), Some(token)) = (job.durable_store.as_ref(), owner_token) {
        if !store
            .advance_export_cleanup(&job.export_id, token, "building")
            .await
            .unwrap_or(false)
        {
            let error = "could not advance export cleanup to building: ownership fenced or journal unavailable".to_string();
            tracing::error!(export_id = %job.export_id, "{error}");
            report_failure(&job.upload_url, &error).await;
            return;
        }
    }
    let (renew_stop, renew_task) = if let (Some(store), Some(token)) =
        (job.durable_store.clone(), owner_token)
    {
        let export_id = job.export_id.clone();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = interval.tick() => {
                        if !store.renew_export_cleanup(&export_id, token).await.unwrap_or(false) { break; }
                    }
                    _ = &mut stop_rx => break,
                }
            }
        });
        (Some(stop_tx), Some(task))
    } else {
        (None, None)
    };
    let outcome = tokio::time::timeout(
        EXPORT_JOB_TIMEOUT,
        build_and_upload(&job, &staging, owner_token, members, (claim, session_use)),
    )
    .await
    .map_err(|_| "session export job timed out".to_string())
    .and_then(|result| result);
    if let Some(stop) = renew_stop {
        let _ = stop.send(());
    }
    if let Some(task) = renew_task {
        let _ = task.await;
    }
    let uploaded = outcome.is_ok();
    if let Err(error) = outcome {
        tracing::error!(
            agent = %job.agent_id,
            export_id = %job.export_id,
            "session export failed: {error}"
        );
        report_failure(&job.upload_url, &error).await;
    }
    if let (Some(store), Some(token)) = (job.durable_store.as_ref(), owner_token) {
        match store
            .advance_export_cleanup(&job.export_id, token, "cleaning")
            .await
        {
            Ok(true) => {}
            Ok(false) | Err(_) => {
                tracing::warn!(export_id = %job.export_id, "export cleanup ownership was fenced; stale producer will not touch staging");
                return;
            }
        }
    }
    // The staging dir holds a full copy of the transcript; never leave it
    // behind, on either path.
    // `export_id` is a runtime-generated UUID and `staging_root` is the fixed
    // runtime-owned session export root. Still use the shared no-follow
    // primitive so this cleanup cannot be redirected by a local swap.
    let cleanup_root = job.cleanup_root.clone();
    let cleanup_name = staging.file_name().map(PathBuf::from);
    let cleanup = crate::blocking::run_blocking(move || match cleanup_name {
        Some(name) => cleanup_root.remove_dir_all(&name),
        None => Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "staging dir has no name",
        )),
    })
    .await;
    if matches!(&cleanup, Ok(Ok(())))
        || matches!(&cleanup, Ok(Err(error)) if error.kind() == std::io::ErrorKind::NotFound)
    {
        if let (Some(store), Some(token)) = (job.durable_store.as_ref(), owner_token) {
            if let Err(error) = store.complete_export_cleanup(&job.export_id, token).await {
                tracing::error!(export_id = %job.export_id, "could not complete durable export cleanup: {error}");
            }
        }
    } else if let Ok(Err(e)) = cleanup {
        if e.kind() != std::io::ErrorKind::NotFound {
            let error = format!("session export staging cleanup failed: {e}");
            tracing::error!(path = %staging.display(), "{error}");
            persist_cleanup_retry(&staging, &error).await;
            if !uploaded {
                tracing::warn!(export_id = %job.export_id, "failed export also left pending staging cleanup");
            }
        }
    } else if let Err(e) = cleanup {
        let error = format!("session export cleanup task panicked: {e}");
        tracing::error!(path = %staging.display(), "{error}");
        persist_cleanup_retry(&staging, &error).await;
    }
}

const CLEANUP_PENDING: &str = ".unc-cleanup-pending";

async fn persist_cleanup_retry(staging: &Path, error: &str) {
    if let Err(marker_error) = tokio::fs::write(staging.join(CLEANUP_PENDING), error).await {
        tracing::error!(path = %staging.display(), "could not persist export cleanup retry record: {marker_error}");
    }
}

/// Retry only directories carrying our marker. Other export directories may
/// belong to concurrent jobs and must not be mistaken for crash residue.
async fn retry_pending_cleanups(job: &ExportJob) {
    if let Some(store) = job.durable_store.as_ref() {
        sweep_pending_export_cleanups(store, &job.cleanup_root).await;
    }

    // Cleanup failures also write a staging marker, including jobs without a
    // durable store. Retry marked directories only.
    let io_root = job.cleanup_root.descriptor_path();
    let Ok(mut entries) = tokio::fs::read_dir(&io_root).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let relative = PathBuf::from(&name);
        if !tokio::fs::metadata(io_root.join(&name).join(CLEANUP_PENDING))
            .await
            .map(|metadata| metadata.is_file())
            .unwrap_or(false)
        {
            continue;
        }
        let pinned = job.cleanup_root.clone();
        let retry_name = relative.clone();
        match crate::blocking::run_blocking(move || pinned.remove_dir_all(&retry_name)).await {
            Ok(Ok(())) => {
                tracing::info!(export = %relative.display(), "recovered pending export staging cleanup")
            }
            Ok(Err(error)) => {
                tracing::warn!(export = %relative.display(), "pending export staging cleanup still failed: {error}")
            }
            Err(error) => {
                tracing::warn!(export = %relative.display(), "pending export staging cleanup task panicked: {error}")
            }
        }
    }
}

pub(crate) async fn sweep_pending_export_cleanups(
    store: &crate::ws_client::DurableSignalStore,
    cleanup_root: &crate::safe_remove::PinnedRoot,
) {
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX);
    match store.claim_export_cleanups(now_ms).await {
        Ok(pending) => {
            for claim in pending {
                let export_id = claim.export_id;
                let relative = PathBuf::from(format!("export-{export_id}"));
                let pinned = cleanup_root.clone();
                let retry = relative.clone();
                let cleanup =
                    crate::blocking::run_blocking(move || pinned.remove_dir_all(&retry)).await;
                if matches!(&cleanup, Ok(Ok(())))
                    || matches!(&cleanup, Ok(Err(error)) if error.kind() == std::io::ErrorKind::NotFound)
                {
                    if let Err(error) = store
                        .complete_export_cleanup(&export_id, claim.owner_token)
                        .await
                    {
                        tracing::warn!(%export_id, "could not complete recovered export cleanup: {error}");
                    }
                }
            }
        }
        Err(error) => tracing::warn!("could not read durable export cleanup records: {error}"),
    }
}

/// Open local members while the admitted workspace owner cannot be replaced.
/// The background job reads these descriptors, not names in a reusable cwd.
pub(super) fn capture_local_members(job: &ExportJob) -> Collected {
    let mut collected = Collected::default();
    match job.adapter.as_str() {
        "claude" => collect_claude(job, &mut collected),
        "codex" => collect_codex(job, &mut collected),
        "opencode" => {}
        other => collected.warn(format!(
            "unknown adapter {other:?}: no transcript collected"
        )),
    }
    collect_spawn_snapshot(job, &mut collected);
    collect_pty_recording_sync(job, &mut collected);
    collected
}

async fn build_and_upload(
    job: &ExportJob,
    staging: &Path,
    owner_token: Option<uuid::Uuid>,
    mut collected: Collected,
    read: (
        std::sync::Arc<super::WorkspaceClaimLease>,
        super::agent_removal::SessionUseGuard,
    ),
) -> Result<(), String> {
    let staging_name = staging.file_name().ok_or("staging dir has no name")?;
    let staging_name = staging_name.to_owned();
    let cleanup_root = job.cleanup_root.clone();
    let staging_root = crate::blocking::run_blocking(move || {
        let staging_root = cleanup_root
            .child(Path::new(&staging_name), true)
            .map_err(|e| format!("create staging dir: {e}"))?;
        Ok::<_, String>(staging_root)
    })
    .await
    .map_err(|error| error.to_string())??;
    let staging = staging_root.descriptor_path();

    let client = reqwest::Client::builder()
        .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
        .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
        .timeout(EXPORT_HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("build HTTP client: {e}"))?;

    // Events are the only fatal collector.
    let events_path = staging.join("events.jsonl");
    download_events(&client, &job.events_url, &events_path).await?;
    let events = crate::blocking::run_blocking(move || secure_open_regular(&events_path))
        .await
        .map_err(|error| error.to_string())??;
    collected.members.insert(
        0,
        Member {
            name: MEMBER_EVENTS.to_owned(),
            source: events,
        },
    );
    if job.adapter == "opencode" {
        collect_opencode(job, &staging, &client, &mut collected).await;
    }

    // The manifest lists all collected members.
    let manifest_path = staging.join("manifest.json");
    write_manifest(job, &collected, &manifest_path).await?;
    let manifest = crate::blocking::run_blocking(move || secure_open_regular(&manifest_path))
        .await
        .map_err(|error| error.to_string())??;
    collected.members.insert(
        0,
        Member {
            name: MEMBER_MANIFEST.to_string(),
            source: manifest,
        },
    );

    // 6. Zip, then upload.
    let zip_path = staging.join("session.zip");
    crate::blocking::with_operation_lifetime(
        std::sync::Arc::new(read),
        build_zip(collected.members, zip_path.clone()),
    )
    .await?;
    if let (Some(store), Some(token)) = (job.durable_store.as_ref(), owner_token) {
        if !store
            .advance_export_cleanup(&job.export_id, token, "uploading")
            .await
            .map_err(|e| e.to_string())?
        {
            return Err("export ownership was fenced before upload".into());
        }
    }
    upload_zip(&client, &job.upload_url, &zip_path).await
}

fn secure_open_regular(path: &Path) -> Result<std::fs::File, String> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::CLOEXEC).bits() as i32)
        .open(path)
        .map_err(|e| format!("open export member: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("stat export member: {e}"))?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err("export member is not a singly-linked regular file".into());
    }
    Ok(file)
}

fn secure_create_regular(path: &Path) -> Result<std::fs::File, String> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::CLOEXEC).bits() as i32)
        .open(path)
        .map_err(|e| format!("create export member: {e}"))
}

async fn secure_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let output = path.to_owned();
    let opened = crate::blocking::run_blocking(move || secure_create_regular(&output))
        .await
        .map_err(|error| error.to_string())??;
    let mut file = tokio::fs::File::from_std(opened);
    file.write_all(bytes)
        .await
        .map_err(|e| format!("write export member: {e}"))?;
    file.flush()
        .await
        .map_err(|e| format!("flush export member: {e}"))
}

// ---------------------------------------------------------------------------
// Collectors
// ---------------------------------------------------------------------------

/// Stream the control plane's NDJSON event feed to `dest`.
///
/// Streamed rather than buffered for the same reason the zip is: a long session
/// produces a lot of events and the runtime may be a small VM.
async fn download_events(
    client: &reqwest::Client,
    events_url: &str,
    dest: &Path,
) -> Result<(), String> {
    let url = reqwest::Url::parse(events_url).map_err(|e| format!("invalid events URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("unsupported events URL scheme {:?}", url.scheme()));
    }
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("events download failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("events download failed: HTTP {status}"));
    }

    let output = dest.to_owned();
    let opened = crate::blocking::run_blocking(move || secure_create_regular(&output))
        .await
        .map_err(|error| error.to_string())??;
    let mut file = tokio::fs::File::from_std(opened);
    let mut body = response.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|e| format!("read events body: {e}"))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("write events file: {e}"))?;
    }
    file.flush()
        .await
        .map_err(|e| format!("flush events file: {e}"))?;
    Ok(())
}

fn claude_project_name(cwd: &Path) -> PathBuf {
    crate::adapter::claude_jsonl::project_dir_for_exact_cwd(cwd)
        .file_name()
        .map(PathBuf::from)
        .unwrap_or_default()
}

fn claude_source(
    address: &ClaudeAddress,
    id: &str,
) -> std::io::Result<Option<(crate::safe_remove::PinnedRoot, std::fs::File)>> {
    use std::io::{Error, ErrorKind, Seek};
    let filename = format!("{id}.jsonl");
    let open = |bucket: &Path| -> std::io::Result<_> {
        let project = address.projects.child(bucket, false)?;
        let mut file = project.open_regular(Path::new(&filename))?;
        if address.historical {
            let Some(cwd) =
                super::agent_sessions::providers::claude_conversation_cwd(file.try_clone()?, id)?
            else {
                return Ok(None);
            };
            if address
                .cwd
                .as_ref()
                .is_some_and(|expected| *expected != cwd)
                || claude_project_name(&cwd) != bucket
            {
                return Ok(None);
            }
            file.rewind()?;
        }
        Ok(Some((project, file)))
    };
    let find = |bucket: &Path| match open(bucket) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        result => result,
    };
    if let Some(cwd) = &address.cwd {
        return find(&claude_project_name(cwd));
    }
    let mut found = None;
    for entry in std::fs::read_dir(address.projects.descriptor_path())? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        if let Some(hit) = find(Path::new(&entry.file_name()))? {
            if found.replace(hit).is_some() {
                return Err(Error::other(
                    "Claude transcript omitted: multiple copies and no recorded folder",
                ));
            }
        }
    }
    Ok(found)
}

/// Include only the requested Claude transcript and its own sidecars.
fn collect_claude(job: &ExportJob, out: &mut Collected) {
    let Some(id) = job
        .session_id
        .as_deref()
        .filter(|id| crate::engine::is_safe_filename(id))
    else {
        out.warn("claude export has no safe session id");
        return;
    };
    let Some(address) = &job.claude else {
        out.warn("Claude transcript directory unavailable");
        return;
    };
    match claude_source(address, id) {
        Ok(Some((project, file))) => {
            out.add(format!("transcript/claude/{id}.jsonl"), file);
            walk_pinned(&project, Path::new(id), "transcript/claude", out);
        }
        Ok(None) => out.warn("requested Claude transcript not found"),
        Err(error) => out.warn(error.to_string()),
    }
}

/// Depth-first add of every regular file under `root`, mapped to
/// `<prefix>/<path relative to root>`.
///
/// Symlinks are skipped on purpose: the project dir is writable by the agent,
/// so a link is a way to make the export read something outside it.
fn walk_pinned(
    root: &crate::safe_remove::PinnedRoot,
    relative: &Path,
    prefix: &str,
    out: &mut Collected,
) {
    let dir = if relative.as_os_str().is_empty() {
        root.clone()
    } else {
        match root.child(relative, false) {
            Ok(dir) => dir,
            Err(_) => return,
        }
    };
    let Ok(entries) = std::fs::read_dir(dir.descriptor_path()) else {
        out.warn("cannot read pinned transcript directory".to_string());
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    // Stable member order makes the zip reproducible and the tests readable.
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let child_relative = relative.join(entry.file_name());
        if file_type.is_dir() {
            walk_pinned(root, &child_relative, prefix, out);
        } else if file_type.is_file() {
            let rel = child_relative
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            match root
                .open_regular(&child_relative)
                .map_err(|e| e.to_string())
            {
                Ok(file) => out.add(format!("{prefix}/{rel}"), file),
                Err(error) => out.warn(error),
            }
        }
    }
}

/// Codex writes one rollout JSONL per thread under `$CODEX_HOME`. A live agent
/// knows the exact path (the provider returned it on thread start/resume); with
/// no live agent we search Codex's own session roots for the file whose name
/// ends in `<session_id>.jsonl` — never a caller-supplied path.
fn collect_codex(job: &ExportJob, out: &mut Collected) {
    let Some(session_id) = job.session_id.as_deref() else {
        out.warn("codex export has no session id".to_string());
        return;
    };
    if !crate::engine::is_safe_codex_session_id(session_id) {
        out.warn(format!("codex session id {session_id:?} is not safe"));
        return;
    }

    let live_file = job
        .live_facts
        .as_ref()
        .filter(|f| f.session_id.as_deref() == Some(session_id))
        .and_then(|f| f.codex_rollout_path.as_deref())
        .and_then(|p| {
            p.strip_prefix(job.codex_root.path())
                .ok()
                .map(Path::to_path_buf)
        })
        .and_then(|relative| {
            let mut file = job.codex_root.open_regular(&relative).ok()?;
            codex_rollout_names_session(&mut file, session_id).then_some((relative, file))
        });
    let found = live_file.or_else(|| find_codex_session_file(&job.codex_root, session_id));

    match found {
        Some((relative, file)) => {
            let name = relative
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| format!("{session_id}.jsonl"));
            out.add(format!("transcript/codex/{name}"), file);
        }
        None => out.warn(format!("codex rollout for session {session_id} not found")),
    }
}

fn find_codex_session_file(
    root: &crate::safe_remove::PinnedRoot,
    session_id: &str,
) -> Option<(PathBuf, std::fs::File)> {
    let suffix = format!("{session_id}.jsonl");
    let mut pending = vec![
        PathBuf::from("sessions"),
        PathBuf::from("archived_sessions"),
    ];
    while let Some(relative) = pending.pop() {
        let Ok(dir) = root.child(&relative, false) else {
            continue;
        };
        let Ok(entries) = std::fs::read_dir(dir.descriptor_path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            let child = relative.join(entry.file_name());
            if kind.is_dir() {
                pending.push(child);
            } else if kind.is_file() && entry.file_name().to_string_lossy().ends_with(&suffix) {
                if let Ok(mut file) = root.open_regular(&child) {
                    if codex_rollout_names_session(&mut file, session_id) {
                        return Some((child, file));
                    }
                }
            }
        }
    }
    None
}

/// A path search only nominates candidates. Read the bounded header from
/// the same open file that would be exported and require its exact thread id.
pub(super) fn codex_rollout_names_session(file: &mut std::fs::File, session_id: &str) -> bool {
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
    let mut line = Vec::new();
    let mut header = BufReader::new((&mut *file).take(1024 * 1024));
    let matches = header.read_until(b'\n', &mut line).is_ok()
        && line.last() == Some(&b'\n')
        && serde_json::from_slice::<Value>(&line).is_ok_and(|v| {
            v["type"] == "session_meta" && v["payload"]["id"].as_str() == Some(session_id)
        });
    matches && file.seek(SeekFrom::Start(0)).is_ok()
}

/// OpenCode has no per-agent file store — its transcript lives in a sqlite DB
/// behind the per-agent `opencode serve` HTTP API. So this collector only works
/// while the agent is alive; afterwards an events-only export is the expected,
/// documented outcome rather than a bug.
async fn collect_opencode(
    job: &ExportJob,
    staging: &Path,
    client: &reqwest::Client,
    out: &mut Collected,
) {
    let Some(session_id) = job
        .session_id
        .as_deref()
        .filter(|id| crate::engine::is_safe_codex_session_id(id))
    else {
        out.warn("opencode export has no safe session id");
        return;
    };
    let Some(base_url) = job
        .live_facts
        .as_ref()
        .filter(|f| f.session_id.as_deref() == Some(session_id))
        .and_then(|f| f.http_base_url.as_deref())
    else {
        out.warn(
            "opencode transcript unavailable: the agent is not running (opencode keeps no \
             durable per-agent store, so only events were exported)"
                .to_string(),
        );
        return;
    };
    let worktree = job.worktree_path.to_string_lossy().into_owned();

    match crate::adapter::opencode_http::get_session(client, base_url, &worktree, session_id).await
    {
        Ok(crate::adapter::opencode_http::SessionLookup::Found(value))
            if value["id"].as_str() == Some(session_id) =>
        {
            write_json_member(
                staging,
                "session.json",
                "opencode/session.json",
                &value,
                out,
            )
            .await;
        }
        Ok(crate::adapter::opencode_http::SessionLookup::Found(_)) => {
            out.warn("OpenCode response did not match the requested session");
            return;
        }
        Ok(crate::adapter::opencode_http::SessionLookup::NotFound) => {
            out.warn(format!(
                "opencode session {session_id} not found on its server"
            ));
            return;
        }
        Err(e) => {
            out.warn(format!("opencode session fetch failed: {e}"));
            return;
        }
    }

    match crate::adapter::opencode_http::list_messages(client, base_url, &worktree, session_id)
        .await
    {
        Ok(messages)
            if messages
                .iter()
                .all(|m| m["info"]["sessionID"].as_str() == Some(session_id)) =>
        {
            write_json_member(
                staging,
                "messages.json",
                "opencode/messages.json",
                &Value::Array(messages),
                out,
            )
            .await;
        }
        Ok(_) => out.warn("OpenCode messages did not match the requested session"),
        Err(e) => out.warn(format!("opencode messages fetch failed: {e}")),
    }
}

async fn write_json_member(
    staging: &Path,
    file_name: &str,
    member: &str,
    value: &Value,
    out: &mut Collected,
) {
    let path = staging.join(file_name);
    match serde_json::to_vec(value) {
        Ok(bytes) => match secure_write(&path, &bytes).await {
            Ok(()) => match crate::blocking::run_blocking(move || secure_open_regular(&path))
                .await
                .unwrap_or_else(|error| Err(error.to_string()))
            {
                Ok(file) => out.add(member, file),
                Err(e) => out.warn(e),
            },
            Err(e) => out.warn(format!("write {member}: {e}")),
        },
        Err(e) => out.warn(format!("serialise {member}: {e}")),
    }
}

/// Add the launch snapshot written by [`crate::engine::spawn_snapshot`] — the
/// argv, env keys, MCP servers and rendered prompt the CLI was started with.
///
/// Absent is worth a warning rather than silence: "no MCP server was
/// configured" and "this runtime predates the snapshot" look identical in a zip
/// that simply lacks the file, and those two answers send an investigation in
/// opposite directions.
fn collect_spawn_snapshot(job: &ExportJob, out: &mut Collected) {
    let Some(artifacts_root) = job.artifacts_root.as_ref() else {
        out.warn(
            "no launch snapshot for this agent (spawned by a runtime older than the snapshot, \
             or its workspace was reclaimed)"
                .to_string(),
        );
        return;
    };
    let relative = Path::new(crate::engine::spawn_snapshot::SNAPSHOT_DIR_NAME);
    let Ok(snapshot_root) = artifacts_root.child(relative, false) else {
        out.warn(
            "no launch snapshot for this agent (spawned by a runtime older than the snapshot, \
             or its workspace was reclaimed)"
                .to_string(),
        );
        return;
    };
    let before = out.members.len();
    walk_pinned(
        &snapshot_root,
        Path::new(""),
        crate::engine::spawn_snapshot::SNAPSHOT_DIR_NAME,
        out,
    );
    if out.members.len() == before {
        out.warn("launch snapshot directory is empty".to_string());
    }
}

/// Add the asciinema recording written by [`crate::pty::recorder`], and note in
/// the manifest whether it hit its size cap — a truncated recording that looks
/// complete is worse than one labelled as truncated.
fn collect_pty_recording_sync(job: &ExportJob, out: &mut Collected) {
    let Some(root) = job.artifacts_root.as_ref() else {
        return;
    };
    let relative = Path::new(crate::pty::recorder::RECORDING_FILE_NAME);
    match root.open_regular(relative) {
        Ok(mut file) => {
            out.truncated_pty_recording = recording_file_was_truncated(&mut file);
            out.add(MEMBER_PTY, file)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => out.warn(error.to_string()),
    }
}

fn recording_file_was_truncated(file: &mut std::fs::File) -> bool {
    use std::io::{Read as _, Seek as _};
    const TAIL: u64 = 512;
    let Ok(size) = file.metadata().map(|m| m.len()) else {
        return false;
    };
    if file
        .seek(std::io::SeekFrom::Start(size.saturating_sub(TAIL)))
        .is_err()
    {
        return false;
    }
    let mut bytes = Vec::with_capacity(TAIL as usize);
    if (&mut *file).take(TAIL).read_to_end(&mut bytes).is_err() {
        return false;
    }
    let truncated = String::from_utf8_lossy(&bytes).contains("[unc: recording truncated at");
    let _ = file.seek(std::io::SeekFrom::Start(0));
    truncated
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/// Merge the runtime's own findings onto the control plane's manifest.
///
/// A `manifest` that is not a JSON object is not fatal — it is preserved under
/// `controlPlane` so nothing the control plane sent is silently dropped.
pub fn merge_manifest(
    base: &str,
    files: &[String],
    warnings: &[String],
    truncated_pty_recording: bool,
) -> Value {
    let mut manifest = match serde_json::from_str::<Value>(base) {
        Ok(Value::Object(map)) => Value::Object(map),
        Ok(other) => json!({ "controlPlane": other }),
        Err(e) => json!({ "controlPlaneManifestError": e.to_string() }),
    };
    let obj = manifest
        .as_object_mut()
        .expect("manifest is always an object here");
    obj.insert("files".into(), json!(files));
    obj.insert("warnings".into(), json!(warnings));
    obj.insert(
        "truncatedPtyRecording".into(),
        Value::Bool(truncated_pty_recording),
    );
    obj.insert(
        "runtimeVersion".into(),
        Value::String(env!("CARGO_PKG_VERSION").to_string()),
    );
    manifest
}

async fn write_manifest(job: &ExportJob, collected: &Collected, dest: &Path) -> Result<(), String> {
    let files: Vec<String> = collected.members.iter().map(|m| m.name.clone()).collect();
    let manifest = merge_manifest(
        &job.manifest,
        &files,
        &collected.warnings,
        collected.truncated_pty_recording,
    );
    let bytes =
        serde_json::to_vec_pretty(&manifest).map_err(|e| format!("serialise manifest: {e}"))?;
    secure_write(dest, &bytes)
        .await
        .map_err(|e| format!("write manifest: {e}"))
}

// ---------------------------------------------------------------------------
// Zip assembly
// ---------------------------------------------------------------------------

/// Assemble the zip on the blocking pool. JSONL and terminal recordings are
/// decoded and redacted one record at a time before compression.
async fn build_zip(members: Vec<Member>, dest: PathBuf) -> Result<(), String> {
    crate::blocking::run_blocking(move || write_zip(&members, &dest))
        .await
        .map_err(|e| format!("zip task panicked: {e}"))?
}

fn write_zip(members: &[Member], dest: &Path) -> Result<(), String> {
    write_zip_with_redactor(members, dest, crate::redaction::global())
}

fn write_zip_with_redactor(
    members: &[Member],
    dest: &Path,
    redactor: &crate::redaction::Redactor,
) -> Result<(), String> {
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::CLOEXEC).bits() as i32)
        .open(dest)
        .map_err(|e| format!("create zip: {e}"))?;
    let mut zip = zip::ZipWriter::new(std::io::BufWriter::new(file));
    let options: zip::write::FileOptions<'_, ()> =
        zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    for member in members {
        let mut source = match member.source.try_clone() {
            Ok(f) => f,
            Err(e) => {
                // A file that vanished between collection and zipping is not
                // worth failing a whole export over.
                tracing::warn!(member = %member.name, "session export: skipping: {e}");
                continue;
            }
        };
        zip.start_file(member.name.as_str(), options)
            .map_err(|e| format!("zip entry {}: {e}", member.name))?;
        redact_member(&member.name, &mut source, &mut zip, redactor)
            .map_err(|e| format!("redact export member {}: {e}", member.name))?;
    }

    let mut inner = zip.finish().map_err(|e| format!("finish zip: {e}"))?;
    inner.flush().map_err(|e| format!("flush zip: {e}"))?;
    Ok(())
}

/// All export JSON string values are content. Protocol identity exemptions do
/// not apply to archived transcripts, events or manifests.
fn redact_member(
    name: &str,
    source: &mut impl Read,
    output: &mut impl std::io::Write,
    redactor: &crate::redaction::Redactor,
) -> Result<(), String> {
    let write_json = |value: &Value, output: &mut dyn std::io::Write| {
        serde_json::to_writer(output, value).map_err(|_| "encode export JSON".to_string())
    };
    if name.ends_with(".json") {
        let mut bytes = vec![];
        source
            .read_to_end(&mut bytes)
            .map_err(|_| "read export JSON")?;
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(mut value) => {
                redactor.redact_json_strings(&mut value);
                return write_json(&value, output);
            }
            Err(_) => {
                return write_json(&json!({"uncRedacted": "unparseable_record"}), output);
            }
        }
    }
    let mut streams = crate::redaction::StreamRedactor::with_redactor(redactor.clone());
    let key = crate::redaction::StreamKey::new("export", "export", name);
    if name.ends_with(".jsonl") || name.ends_with(".ndjson") || name == MEMBER_PTY {
        let mut reader = std::io::BufReader::new(source);
        let mut line = Vec::new();
        let mut last_time = json!(0);
        while reader
            .read_until(b'\n', &mut line)
            .map_err(|_| "read export record")?
            > 0
        {
            if line.iter().all(u8::is_ascii_whitespace) {
                line.clear();
                continue;
            }
            let mut value: Value = match serde_json::from_slice(&line) {
                Ok(value) => value,
                Err(_) => {
                    write_json(&json!({"uncRedacted": "unparseable_record"}), output)?;
                    output.write_all(b"\n").map_err(|_| "write export record")?;
                    line.clear();
                    continue;
                }
            };
            if name == MEMBER_PTY && value.is_array() {
                let record = value.as_array_mut().ok_or("invalid cast record")?;
                if record.len() != 3 || !record[2].is_string() {
                    return Err("invalid cast record".into());
                }
                last_time = record[0].clone();
                if record[1] == "o" {
                    let raw = record[2].as_str().ok_or("invalid cast output")?;
                    let bytes = streams.push(&key, raw.as_bytes(), std::time::Instant::now());
                    record[2] = Value::String(
                        String::from_utf8(bytes).map_err(|_| "invalid UTF-8 cast output")?,
                    );
                } else {
                    redactor.redact_json_strings(&mut record[2]);
                }
            } else {
                redactor.redact_json_strings(&mut value);
            }
            write_json(&value, output)?;
            output.write_all(b"\n").map_err(|_| "write export record")?;
            line.clear();
        }
        if name == MEMBER_PTY {
            let tail = streams.finish(&key);
            if !tail.is_empty() {
                write_json(
                    &json!([
                        last_time,
                        "o",
                        String::from_utf8(tail).map_err(|_| "invalid cast tail")?
                    ]),
                    output,
                )?;
                output.write_all(b"\n").map_err(|_| "write cast tail")?;
            }
        }
    } else {
        let mut buffer = [0; 64 * 1024];
        loop {
            let count = source.read(&mut buffer).map_err(|_| "read export member")?;
            if count == 0 {
                break;
            }
            let bytes = streams.push(&key, &buffer[..count], std::time::Instant::now());
            output
                .write_all(&bytes)
                .map_err(|_| "write export member")?;
        }
        output
            .write_all(&streams.finish(&key))
            .map_err(|_| "write export tail")?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/// POST the zip as a streaming body. `reqwest::Body::wrap_stream` over a
/// `tokio::fs::File` keeps the file off the heap.
async fn upload_zip(
    client: &reqwest::Client,
    upload_url: &str,
    zip_path: &Path,
) -> Result<(), String> {
    let url = reqwest::Url::parse(upload_url).map_err(|e| format!("invalid upload URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("unsupported upload URL scheme {:?}", url.scheme()));
    }
    let source = zip_path.to_owned();
    let opened = crate::blocking::run_blocking(move || secure_open_regular(&source))
        .await
        .map_err(|error| error.to_string())??;
    let file = tokio::fs::File::from_std(opened);
    let len = file
        .metadata()
        .await
        .map_err(|e| format!("stat zip: {e}"))?
        .len();
    let stream = tokio_util::io::ReaderStream::new(file);
    let response = client
        .post(url)
        .header(reqwest::header::CONTENT_TYPE, "application/zip")
        .header(reqwest::header::CONTENT_LENGTH, len)
        .body(reqwest::Body::wrap_stream(stream))
        .send()
        .await
        .map_err(|e| format!("upload failed: {e}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("upload rejected: HTTP {status}"));
    }
    Ok(())
}

/// Report a failed export the only way the waiting browser tab can see: an
/// empty POST to the same upload URL, with the reason in a header.
async fn report_failure(upload_url: &str, error: &str) {
    let Ok(url) = reqwest::Url::parse(upload_url) else {
        return;
    };
    let client = match crate::http_timeouts::finite_client(crate::http_timeouts::HTTP_READ_TIMEOUT)
    {
        Ok(client) => client,
        Err(error) => {
            tracing::error!(%error, "export failure-report HTTP client build failed");
            return;
        }
    };
    // Header values must be ASCII and short; the full reason is already logged.
    let short: String = error
        .chars()
        .filter(|c| c.is_ascii() && !c.is_ascii_control())
        .take(200)
        .collect();
    let result = client
        .post(url)
        .header(EXPORT_ERROR_HEADER, short)
        .header(reqwest::header::CONTENT_LENGTH, 0)
        .body(Vec::<u8>::new())
        .send()
        .await;
    if let Err(e) = result {
        tracing::warn!("session export: could not report failure: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_export_redaction_covers_every_decoded_zip_member() {
        let multiline = "EXPORT_SECRET_1202\n\"\\nonascii界";
        let token = "EXPORT_ASCII_TOKEN_1202_SPLIT";
        crate::redaction::register(multiline.as_bytes()).unwrap();
        crate::redaction::register(token.as_bytes()).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let json = serde_json::to_vec(&json!({"nested":[multiline,token]})).unwrap();
        let jsonl = format!(
            "{}\n",
            serde_json::to_string(&json!({"text":multiline})).unwrap()
        )
        .into_bytes();
        let cast = format!(
            "{}\n{}\n{}\n",
            json!({"version":2,"env":{"TERM":"xterm"}}),
            json!([0.1, "o", &token[..12]]),
            json!([0.2, "o", &token[12..]])
        )
        .into_bytes();
        let members: Vec<_> = [
            ("manifest.json", json.clone()),
            ("events.jsonl", jsonl.clone()),
            ("transcript/claude/raw.jsonl", jsonl),
            ("opencode/messages.json", json),
            (MEMBER_PTY, cast),
            (
                "spawn/prompt.md",
                format!("{multiline} {token}").into_bytes(),
            ),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (name, bytes))| {
            let path = tmp.path().join(format!("member-{i}"));
            std::fs::write(&path, bytes).unwrap();
            Member {
                name: name.into(),
                source: secure_open_regular(&path).unwrap(),
            }
        })
        .collect();
        let path = tmp.path().join("export.zip");
        write_zip(&members, &path).unwrap();
        let mut zip = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        assert_eq!(zip.len(), 6);
        for i in 0..zip.len() {
            let mut member = zip.by_index(i).unwrap();
            let name = member.name().to_string();
            let mut bytes = vec![];
            member.read_to_end(&mut bytes).unwrap();
            assert!(
                !bytes.windows(token.len()).any(|v| v == token.as_bytes()),
                "{name}"
            );
            if name.ends_with(".json") {
                let value: Value = serde_json::from_slice(&bytes).unwrap();
                assert_no_secret_strings(&value, &[multiline, token]);
            } else if name.ends_with(".jsonl") || name == MEMBER_PTY {
                let mut output = String::new();
                for line in bytes.split(|b| *b == b'\n').filter(|line| !line.is_empty()) {
                    let value: Value = serde_json::from_slice(line).unwrap();
                    assert_no_secret_strings(&value, &[multiline, token]);
                    if name == MEMBER_PTY && value[1] == "o" {
                        output.push_str(value[2].as_str().unwrap());
                    }
                }
                assert!(!output.contains(token));
            } else {
                assert!(!String::from_utf8_lossy(&bytes).contains(multiline));
            }
        }
    }

    fn assert_no_secret_strings(value: &Value, needles: &[&str]) {
        match value {
            Value::String(text) => {
                for needle in needles {
                    assert!(!text.contains(needle));
                }
            }
            Value::Array(values) => {
                for value in values {
                    assert_no_secret_strings(value, needles);
                }
            }
            Value::Object(values) => {
                for value in values.values() {
                    assert_no_secret_strings(value, needles);
                }
            }
            _ => {}
        }
    }

    #[test]
    fn session_export_redaction_keeps_malformed_json_members_available() {
        assert_malformed_json_members_redacted("EXPORT_TRUNCATED_SECRET_1202");
    }

    #[test]
    fn session_export_redaction_discards_malformed_escaped_json_members() {
        assert_malformed_json_members_redacted("EXPORT_ESCAPED_SECRET_1202\n\"tail");
    }

    fn assert_malformed_json_members_redacted(secret: &str) {
        crate::redaction::register(secret.as_bytes()).unwrap();
        let escaped = serde_json::to_string(secret).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let members: Vec<_> = [
            (
                "truncated.jsonl",
                format!("{{\"text\":\"valid\"}}\n{{\"text\":{escaped},\"pending\":"),
            ),
            ("invalid.json", format!("{{\"text\":{escaped},\"pending\":")),
        ]
        .into_iter()
        .enumerate()
        .map(|(i, (name, bytes))| {
            let path = tmp.path().join(format!("malformed-{i}"));
            std::fs::write(&path, bytes).unwrap();
            Member {
                name: name.into(),
                source: secure_open_regular(&path).unwrap(),
            }
        })
        .collect();
        let path = tmp.path().join("export.zip");
        write_zip(&members, &path).unwrap();
        let mut zip = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        assert_eq!(zip.len(), 2);
        for i in 0..zip.len() {
            let mut member = zip.by_index(i).unwrap();
            let mut contents = String::new();
            member.read_to_string(&mut contents).unwrap();
            assert!(!contents.contains(secret));
            assert!(!contents.contains(&escaped[1..escaped.len() - 1]));
            let marker = json!({"uncRedacted": "unparseable_record"});
            if member.name().ends_with(".jsonl") {
                let first: Value = serde_json::from_str(contents.lines().next().unwrap()).unwrap();
                assert_eq!(first["text"], "valid");
                let records: Vec<Value> = contents
                    .lines()
                    .map(|line| serde_json::from_str(line).unwrap())
                    .collect();
                assert_eq!(records.len(), 2);
                assert_eq!(records[1], marker);
            } else {
                assert_eq!(serde_json::from_str::<Value>(&contents).unwrap(), marker);
            }
        }
    }

    #[test]
    fn session_export_redaction_masks_terminal_multiline_values_across_cast_records() {
        let secret = "synthetic-runtime-env-42bd9a71\nsecond-line-\"quoted\"-9f03";
        let redactor = crate::redaction::Redactor::default();
        redactor.register(secret.as_bytes()).unwrap();
        for cr_count in [0, 1, 2, 7] {
            let terminal = secret.replace('\n', &format!("{}\n", "\r".repeat(cr_count)));
            let input = format!("before.{terminal}.after!");
            for split in 0..=input.len() {
                let cast = format!(
                    "{}\n{}\n{}\n",
                    json!({"version":2}),
                    json!([0.1, "o", &input[..split]]),
                    json!([0.2, "o", &input[split..]])
                );
                let mut out = vec![];
                redact_member(MEMBER_PTY, &mut cast.as_bytes(), &mut out, &redactor).unwrap();
                let decoded: Vec<Value> = out
                    .split(|b| *b == b'\n')
                    .filter(|s| !s.is_empty())
                    .map(|line| serde_json::from_slice(line).unwrap())
                    .collect();
                let output: String = decoded
                    .iter()
                    .filter(|value| value[1] == "o")
                    .map(|value| value[2].as_str().unwrap())
                    .collect();
                assert!(!output.contains(secret));
                assert!(!output.contains(&terminal));
                assert!(!output.contains("synthetic-runtime-env-42bd9a71"));
                assert!(!output.contains("second-line-\"quoted\"-9f03"));
                assert!(output.starts_with("before.[redacted]"), "{output:?}");
                assert!(output.ends_with(".after!"), "{output:?}");
            }
            for name in ["transcript.json", "transcript.jsonl", "spawn/prompt.md"] {
                let input = if name.ends_with(".md") {
                    input.clone()
                } else {
                    format!("{}\n", json!({"text": input}))
                };
                let mut out = vec![];
                redact_member(name, &mut input.as_bytes(), &mut out, &redactor).unwrap();
                let decoded = if name.ends_with(".md") {
                    String::from_utf8(out).unwrap()
                } else {
                    serde_json::from_slice::<Value>(&out).unwrap()["text"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                };
                assert_eq!(decoded, "before.[redacted].after!");
            }
        }
    }

    #[test]
    fn session_export_redaction_masks_cast_tail() {
        let redactor = crate::redaction::Redactor::default().with_min_secret_bytes(1);
        redactor.register(b"abcdef").unwrap();
        let mut out = vec![];
        redact_member(
            MEMBER_PTY,
            &mut b"{\"version\":2}\n[0.1,\"o\",\"abc\"]\n".as_slice(),
            &mut out,
            &redactor,
        )
        .unwrap();
        let decoded: Vec<Value> = out
            .split(|b| *b == b'\n')
            .filter(|s| !s.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();
        assert_eq!(decoded.last().unwrap()[2], "[redacted]");
        assert!(!String::from_utf8(out).unwrap().contains("abc"));
    }

    fn read_zip_names(path: &Path) -> Vec<String> {
        let file = std::fs::File::open(path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect()
    }

    // ── collectors ─────────────────────────────────────────────────────────

    fn job_with(worktree: PathBuf, artifacts: PathBuf, staging: PathBuf) -> ExportJob {
        let cleanup_root = crate::safe_remove::PinnedRoot::admit(&staging, true).unwrap();
        let artifacts_root = crate::safe_remove::PinnedRoot::admit(&artifacts, true).ok();
        let codex = staging.join("codex-home");
        let codex_root = crate::safe_remove::PinnedRoot::admit(&codex, true).unwrap();
        ExportJob {
            agent_id: AgentId::new("42"),
            adapter: "claude".into(),
            session_id: Some("sess-1".into()),
            export_id: "01JEXPORT".into(),
            events_url: "https://cp.example/e".into(),
            upload_url: "https://cp.example/u".into(),
            manifest: "{}".into(),
            worktree_path: worktree,
            artifacts_root,
            staging_root: staging,
            cleanup_root,
            claude: None,
            codex_root,
            durable_store: None,
            live_facts: None,
        }
    }

    #[tokio::test]
    async fn removal_waits_for_opencode_export_reads_but_not_for_upload() {
        use crate::types::Command;
        use axum::{routing, Json, Router};
        use std::{sync::Arc, time::Duration};
        use tokio::sync::Notify;

        const TEST_TIMEOUT: Duration = Duration::from_secs(5);
        let messages = Arc::new((Notify::new(), Notify::new()));
        let upload = Arc::new((Notify::new(), Notify::new()));
        let app = Router::new()
            .route("/events", routing::get(|| async { "{}\n" }))
            .route(
                "/session/sess-1",
                routing::get(|| async { Json(json!({"id": "sess-1"})) }),
            )
            .route(
                "/session/sess-1/message",
                routing::get({
                    let messages = messages.clone();
                    move || async move {
                        messages.0.notify_one();
                        messages.1.notified().await;
                        Json(json!([]))
                    }
                }),
            )
            .route(
                "/upload",
                routing::post({
                    let upload = upload.clone();
                    move |body: axum::body::Bytes| async move {
                        assert!(body.starts_with(b"PK"));
                        upload.0.notify_one();
                        upload.1.notified().await;
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let tmp = tempfile::tempdir().unwrap();
        let mut job = job_with(
            tmp.path().into(),
            tmp.path().join("artifacts"),
            tmp.path().into(),
        );
        job.adapter = "opencode".into();
        job.events_url = format!("{base}/events");
        job.upload_url = format!("{base}/upload");
        job.live_facts = Some(SessionExportFacts {
            session_id: job.session_id.clone(),
            http_base_url: Some(base),
            ..Default::default()
        });
        let engine = super::super::RuntimeEngine::new();
        let remove = Command::RemoveCheckout {
            agent_id: job.agent_id.clone(),
        };
        let read = engine.session_uses.read(&job.agent_id).unwrap();
        let claim = engine.claim_agent_operation(&job.agent_id).await;
        let export = tokio::spawn(async move {
            let staging = job.staging_root.join("export-held");
            build_and_upload(&job, &staging, None, Collected::default(), (claim, read)).await
        });

        tokio::time::timeout(TEST_TIMEOUT, messages.0.notified())
            .await
            .unwrap();
        let result = engine
            .handle_command(remove.clone())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, json!({"done": false, "retrySoon": true}));
        messages.1.notify_one();
        tokio::time::timeout(TEST_TIMEOUT, upload.0.notified())
            .await
            .unwrap();
        let result = engine.handle_command(remove).await.unwrap().unwrap();
        assert_eq!(result, json!({"done": true}));
        upload.1.notify_one();
        tokio::time::timeout(TEST_TIMEOUT, export)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn outbox_cleanup_obligation_recovers_without_a_staging_marker() {
        let tmp = tempfile::tempdir().unwrap();
        let residue = tmp.path().join("export-old");
        std::fs::create_dir_all(&residue).unwrap();
        std::fs::write(residue.join("session.zip"), b"secret").unwrap();

        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open(tmp.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let token = store.persist_export_cleanup("old").await.unwrap();
        assert!(store
            .advance_export_cleanup("old", token, "cleanup-pending")
            .await
            .unwrap());
        drop(store);
        let store = std::sync::Arc::new(
            crate::ws_client::DurableSignalStore::open(tmp.path(), "01TEST00000000000000000000")
                .await
                .unwrap(),
        );
        let mut job = job_with(
            tmp.path().join("worktree"),
            tmp.path().join("artifacts"),
            tmp.path().to_path_buf(),
        );
        job.durable_store = Some(store.clone());
        retry_pending_cleanups(&job).await;

        assert!(
            !residue.exists(),
            "the next export pass retries outbox-owned residue"
        );
        assert!(store.pending_export_cleanups().await.unwrap().is_empty());
    }

    /// The sidecar trees (`<session>/subagents/`, `<session>/tool-results/`)
    /// are the part a naive `*.jsonl` glob misses.
    #[test]
    fn claude_collector_picks_up_sidecar_trees_and_skips_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join("sess-1/subagents")).unwrap();
        std::fs::create_dir_all(project.join("sess-1/tool-results")).unwrap();
        std::fs::write(project.join("sess-1.jsonl"), b"{}\n").unwrap();
        std::fs::write(project.join("sess-1/subagents/a.jsonl"), b"{}\n").unwrap();
        std::fs::write(project.join("sess-1/tool-results/t.txt"), b"out").unwrap();

        let mut out = Collected::default();
        let pinned = crate::safe_remove::PinnedRoot::admit(&project, false).unwrap();
        walk_pinned(&pinned, Path::new(""), "transcript/claude", &mut out);
        let mut names: Vec<&str> = out.members.iter().map(|m| m.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(
            names,
            vec![
                "transcript/claude/sess-1.jsonl",
                "transcript/claude/sess-1/subagents/a.jsonl",
                "transcript/claude/sess-1/tool-results/t.txt",
            ]
        );

        #[cfg(unix)]
        {
            let outside = tmp.path().join("secret.txt");
            std::fs::write(&outside, b"nope").unwrap();
            std::os::unix::fs::symlink(&outside, project.join("link.jsonl")).unwrap();
            let mut out2 = Collected::default();
            walk_pinned(&pinned, Path::new(""), "transcript/claude", &mut out2);
            assert_eq!(
                out2.members.len(),
                3,
                "a symlink planted in the project dir must not be followed"
            );
        }
    }

    #[test]
    fn export_members_reject_hardlinks_and_hold_open_file_identity_across_swaps() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("source");
        let alias = tmp.path().join("alias");
        std::fs::write(&source, b"secret-a").unwrap();
        std::fs::hard_link(&source, &alias).unwrap();
        assert!(
            secure_open_regular(&source).is_err(),
            "hardlinked input must be rejected"
        );

        std::fs::remove_file(&alias).unwrap();
        let opened = secure_open_regular(&source).unwrap();
        std::fs::rename(&source, tmp.path().join("old")).unwrap();
        std::fs::write(&source, b"attacker-b").unwrap();
        let members = vec![Member {
            name: "source".into(),
            source: opened,
        }];
        let zip = tmp.path().join("safe.zip");
        // File identity assertions must not depend on process-global secrets.
        write_zip_with_redactor(&members, &zip, &crate::redaction::Redactor::default()).unwrap();
        let mut archive = zip::ZipArchive::new(std::fs::File::open(zip).unwrap()).unwrap();
        let mut value = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("source").unwrap(), &mut value).unwrap();
        assert_eq!(value, "secret-a");
    }

    #[test]
    fn precreated_export_symlink_cannot_redirect_staging() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("export-hostile")).unwrap();
        let pinned = crate::safe_remove::PinnedRoot::admit(root.path(), false).unwrap();
        assert!(pinned.child(Path::new("export-hostile"), true).is_err());
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[test]
    fn historical_claude_export_uses_exact_folder_or_a_unique_verified_copy() {
        let temp = tempfile::tempdir().unwrap();
        let projects = crate::safe_remove::PinnedRoot::admit(temp.path(), false).unwrap();
        let write = |cwd: &Path, id: &str| {
            let project = temp.path().join(claude_project_name(cwd));
            std::fs::create_dir_all(&project).unwrap();
            let file = project.join("sess-1.jsonl");
            std::fs::write(&file, format!("{}\n", json!({"sessionId": id, "cwd": cwd}))).unwrap();
            file
        };
        let old = PathBuf::from("/example/old");
        let later = PathBuf::from("/example/later");
        let file = write(&old, "sess-1");
        write(&later, "sess-1");
        let mut job = job_with(
            old.clone(),
            temp.path().join("artifacts"),
            temp.path().join("staging"),
        );
        job.claude = Some(ClaudeAddress {
            projects,
            cwd: Some(old.clone()),
            historical: true,
        });
        let mut selected = Collected::default();
        collect_claude(&job, &mut selected);
        assert!(selected.warnings.is_empty());
        let mut contents = String::new();
        selected.members[0]
            .source
            .read_to_string(&mut contents)
            .unwrap();
        assert!(contents.contains("/example/old"));

        job.claude.as_mut().unwrap().cwd = None;
        let mut ambiguous = Collected::default();
        collect_claude(&job, &mut ambiguous);
        assert!(ambiguous.members.is_empty());
        assert!(ambiguous.warnings[0].contains("multiple copies"));

        std::fs::remove_file(file).unwrap();
        write(&old, "later-run");
        let mut unique = Collected::default();
        collect_claude(&job, &mut unique);
        assert_eq!(unique.members.len(), 1);
        job.claude.as_mut().unwrap().cwd = Some(old);
        let mut replaced = Collected::default();
        collect_claude(&job, &mut replaced);
        assert!(replaced.members.is_empty());
    }

    /// A missing project dir is a warning, not a failed export.
    #[test]
    fn claude_collector_warns_instead_of_failing() {
        let tmp = tempfile::tempdir().unwrap();
        let mut out = Collected::default();
        let job = job_with(
            tmp.path().join("no-such-worktree"),
            tmp.path().join("arts"),
            tmp.path().to_path_buf(),
        );
        collect_claude(&job, &mut out);
        assert!(out.members.is_empty());
        assert_eq!(out.warnings.len(), 1);
        assert!(out.warnings[0].contains("Claude transcript dir"));
    }

    /// The launch snapshot ships under its own prefix, whatever the adapter
    /// wrote there.
    #[test]
    fn spawn_snapshot_collector_takes_the_whole_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let arts = tmp.path().join("arts");
        let snapshot = crate::engine::spawn_snapshot::spawn_snapshot_dir_for(&arts);
        std::fs::create_dir_all(&snapshot).unwrap();
        std::fs::write(snapshot.join("config.json"), b"{}").unwrap();
        std::fs::write(snapshot.join("prompt.md"), b"you are a worker").unwrap();

        let mut out = Collected::default();
        let job = job_with(tmp.path().join("wt"), arts, tmp.path().to_path_buf());
        collect_spawn_snapshot(&job, &mut out);

        let mut names: Vec<&str> = out.members.iter().map(|m| m.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, vec!["spawn/config.json", "spawn/prompt.md"]);
        assert!(out.warnings.is_empty());
    }

    /// A missing launch snapshot must be reported explicitly in the export.
    #[test]
    fn spawn_snapshot_collector_warns_when_absent() {
        let tmp = tempfile::tempdir().unwrap();
        let mut out = Collected::default();
        let job = job_with(
            tmp.path().join("wt"),
            tmp.path().join("no-arts"),
            tmp.path().to_path_buf(),
        );
        collect_spawn_snapshot(&job, &mut out);
        assert!(out.members.is_empty());
        assert_eq!(out.warnings.len(), 1);
        assert!(out.warnings[0].contains("launch snapshot"));
    }

    #[test]
    fn codex_collector_resolves_only_rollout_with_exact_session_header() {
        let home = tempfile::tempdir().unwrap();
        let day = home.path().join("archived_sessions/2026/08/20");
        std::fs::create_dir_all(&day).unwrap();
        let rollout = day.join("rollout-2026-08-20T10-00-00-sess-1.jsonl");
        let impostor = day.join("rollout-other-prefix-sess-1.jsonl");
        std::fs::write(
            &impostor,
            b"{\"type\":\"session_meta\",\"payload\":{\"id\":\"prefix-sess-1\"}}\n",
        )
        .unwrap();
        let pinned = crate::safe_remove::PinnedRoot::admit(home.path(), false).unwrap();
        assert!(find_codex_session_file(&pinned, "sess-1").is_none());
        std::fs::write(
            &rollout,
            b"{\"type\":\"session_meta\",\"payload\":{\"id\":\"sess-1\"}}\n",
        )
        .unwrap();

        let pinned = crate::safe_remove::PinnedRoot::admit(home.path(), false).unwrap();
        let found = find_codex_session_file(&pinned, "sess-1");
        assert_eq!(
            found.as_ref().map(|(path, _)| path.as_path()),
            Some(Path::new(
                "archived_sessions/2026/08/20/rollout-2026-08-20T10-00-00-sess-1.jsonl"
            ))
        );
    }

    #[test]
    fn codex_collection_stays_on_pinned_root_after_ancestor_swap() {
        let parent = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let home = parent.path().join("codex");
        let rollout = home.join("sessions/2026/08/20/rollout-safe-sess-1.jsonl");
        std::fs::create_dir_all(rollout.parent().unwrap()).unwrap();
        let contents = "{\"type\":\"session_meta\",\"payload\":{\"id\":\"sess-1\"}}\nsafe";
        std::fs::write(&rollout, contents).unwrap();
        let pinned = crate::safe_remove::PinnedRoot::admit(&home, false).unwrap();
        let moved = parent.path().join("codex-moved");
        std::fs::rename(&home, &moved).unwrap();
        std::fs::write(
            outside.path().join("rollout-secret-sess-1.jsonl"),
            b"secret",
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), &home).unwrap();

        let (_relative, mut file) = find_codex_session_file(&pinned, "sess-1").unwrap();
        let mut bytes = String::new();
        use std::io::Read as _;
        file.read_to_string(&mut bytes).unwrap();
        assert_eq!(bytes, contents);
    }

    #[test]
    fn codex_collector_rejects_an_unsafe_session_id() {
        let tmp = tempfile::tempdir().unwrap();
        let mut job = job_with(
            tmp.path().to_path_buf(),
            tmp.path().join("arts"),
            tmp.path().to_path_buf(),
        );
        job.adapter = "codex".into();
        job.session_id = Some("../../etc/passwd".into());
        let mut out = Collected::default();
        collect_codex(&job, &mut out);
        assert!(out.members.is_empty());
        assert!(out.warnings[0].contains("not safe"));
    }

    /// Not being live is the documented opencode outcome, and it must say so.
    #[tokio::test]
    async fn opencode_collector_warns_when_the_agent_is_gone() {
        let tmp = tempfile::tempdir().unwrap();
        let mut job = job_with(
            tmp.path().to_path_buf(),
            tmp.path().join("arts"),
            tmp.path().to_path_buf(),
        );
        job.adapter = "opencode".into();
        let client = reqwest::Client::new();
        let mut out = Collected::default();
        collect_opencode(&job, tmp.path(), &client, &mut out).await;
        assert!(out.members.is_empty());
        assert!(out.warnings[0].contains("not running"));
    }

    #[test]
    fn pty_recording_truncation_is_detected_from_the_tail() {
        let arts = tempfile::tempdir().unwrap();
        let path = crate::pty::recorder::pty_recording_path_for(arts.path());
        std::fs::write(&path, b"{\"version\":2}\n[0.1,\"o\",\"hi\"]\n").unwrap();
        let pinned = crate::safe_remove::PinnedRoot::admit(arts.path(), false).unwrap();
        let mut file = pinned
            .open_regular(Path::new(crate::pty::recorder::RECORDING_FILE_NAME))
            .unwrap();
        assert!(!recording_file_was_truncated(&mut file));

        std::fs::write(
            &path,
            b"{\"version\":2}\n[0.1,\"o\",\"\\r\\n[unc: recording truncated at 16 bytes]\\r\\n\"]\n",
        )
        .unwrap();
        let mut file = pinned
            .open_regular(Path::new(crate::pty::recorder::RECORDING_FILE_NAME))
            .unwrap();
        assert!(recording_file_was_truncated(&mut file));
    }

    #[test]
    fn pty_collection_rejects_leaf_swap_and_keeps_outside_untouched() {
        let root = tempfile::tempdir().unwrap();
        let agent = root.path().join("agent");
        std::fs::create_dir(&agent).unwrap();
        let outside = root.path().join("outside.cast");
        std::fs::write(&outside, b"outside-secret").unwrap();
        let pinned = crate::safe_remove::PinnedRoot::admit(&agent, false).unwrap();
        std::os::unix::fs::symlink(
            &outside,
            agent.join(crate::pty::recorder::RECORDING_FILE_NAME),
        )
        .unwrap();
        assert!(pinned
            .open_regular(Path::new(crate::pty::recorder::RECORDING_FILE_NAME))
            .is_err());
        assert_eq!(std::fs::read(&outside).unwrap(), b"outside-secret");
    }

    #[tokio::test]
    async fn pty_collection_stays_on_pinned_agent_dir_after_ancestor_swap() {
        let parent = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let artifacts = parent.path().join("agent-root/agent-42");
        std::fs::create_dir_all(&artifacts).unwrap();
        std::fs::write(
            artifacts.join(crate::pty::recorder::RECORDING_FILE_NAME),
            b"safe-recording",
        )
        .unwrap();
        let job = job_with(
            parent.path().join("worktree"),
            artifacts.clone(),
            parent.path().join("staging"),
        );
        let moved = parent.path().join("agent-root-moved");
        std::fs::rename(parent.path().join("agent-root"), &moved).unwrap();
        std::fs::write(
            outside
                .path()
                .join(crate::pty::recorder::RECORDING_FILE_NAME),
            b"outside-secret",
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), parent.path().join("agent-root")).unwrap();

        let mut out = Collected::default();
        collect_pty_recording_sync(&job, &mut out);
        assert_eq!(out.members.len(), 1);
        let mut bytes = String::new();
        use std::io::Read as _;
        out.members[0].source.read_to_string(&mut bytes).unwrap();
        assert_eq!(bytes, "safe-recording");
        assert_eq!(
            std::fs::read(
                outside
                    .path()
                    .join(crate::pty::recorder::RECORDING_FILE_NAME)
            )
            .unwrap(),
            b"outside-secret"
        );
    }

    // ── manifest ───────────────────────────────────────────────────────────

    #[test]
    fn manifest_merges_onto_the_control_planes_object() {
        let merged = merge_manifest(
            r#"{"taskId":7,"agentName":"ts"}"#,
            &["manifest.json".into(), "events.jsonl".into()],
            &["codex rollout not found".into()],
            true,
        );
        assert_eq!(merged["taskId"], 7);
        assert_eq!(merged["agentName"], "ts");
        assert_eq!(merged["files"][1], "events.jsonl");
        assert_eq!(merged["warnings"][0], "codex rollout not found");
        assert_eq!(merged["truncatedPtyRecording"], true);
        assert!(merged["runtimeVersion"].is_string());
    }

    /// A non-object manifest must not lose the control plane's data.
    #[test]
    fn manifest_survives_a_non_object_base() {
        let merged = merge_manifest("[1,2]", &[], &[], false);
        assert_eq!(merged["controlPlane"], json!([1, 2]));
        assert_eq!(merged["warnings"], json!([]));

        let broken = merge_manifest("not json", &[], &[], false);
        assert!(broken["controlPlaneManifestError"].is_string());
    }

    // ── zip ────────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn zip_round_trips_members_and_carries_the_manifest_warnings() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join("staging");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::write(staging.join("events.jsonl"), b"{\"t\":1}\n").unwrap();
        std::fs::write(staging.join("session.cast"), b"{\"version\":2}\n").unwrap();

        let mut collected = Collected::default();
        collected.add(
            MEMBER_EVENTS,
            secure_open_regular(&staging.join("events.jsonl")).unwrap(),
        );
        collected.add(
            MEMBER_PTY,
            secure_open_regular(&staging.join("session.cast")).unwrap(),
        );
        collected.warn("opencode transcript unavailable");

        let job = job_with(
            tmp.path().to_path_buf(),
            tmp.path().join("arts"),
            tmp.path().to_path_buf(),
        );
        let manifest_path = staging.join("manifest.json");
        write_manifest(&job, &collected, &manifest_path)
            .await
            .unwrap();
        collected.members.insert(
            0,
            Member {
                name: MEMBER_MANIFEST.into(),
                source: secure_open_regular(&manifest_path).unwrap(),
            },
        );

        let zip_path = staging.join("session.zip");
        build_zip(collected.members, zip_path.clone())
            .await
            .unwrap();

        assert_eq!(
            read_zip_names(&zip_path),
            vec!["manifest.json", "events.jsonl", "pty/session.cast"]
        );

        // The manifest inside the zip must carry the warnings and the file list.
        let file = std::fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let manifest: Value =
            serde_json::from_reader(archive.by_name("manifest.json").unwrap()).unwrap();
        assert_eq!(manifest["warnings"][0], "opencode transcript unavailable");
        assert_eq!(
            manifest["files"],
            json!(["events.jsonl", "pty/session.cast"])
        );
    }

    /// Members are pinned by descriptor before zipping, so a pathname swap or
    /// unlink cannot substitute data after validation.
    #[test]
    fn zip_skips_a_vanished_member() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("a.txt"), b"a").unwrap();
        std::fs::write(tmp.path().join("gone.txt"), b"gone").unwrap();
        let members = vec![
            Member {
                name: "a.txt".into(),
                source: secure_open_regular(&tmp.path().join("a.txt")).unwrap(),
            },
            Member {
                name: "gone.txt".into(),
                source: secure_open_regular(&tmp.path().join("gone.txt")).unwrap(),
            },
        ];
        std::fs::remove_file(tmp.path().join("gone.txt")).unwrap();
        let dest = tmp.path().join("out.zip");
        write_zip(&members, &dest).unwrap();
        assert_eq!(read_zip_names(&dest), vec!["a.txt", "gone.txt"]);
    }
}
