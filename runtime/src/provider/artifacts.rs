//! CI job artifacts: provider listing, bounded download, redacted repack and
//! streamed upload to a control-plane capability URL.
use super::{github, transport::*};
use crate::types::GitProviderKind;
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::HashSet,
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    rc::Rc,
    time::Instant,
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

/// Listed artifacts of one GitHub run; `totalCount` reports the rest.
pub(super) const MAX_LISTED: usize = 100;
/// Members admitted across one scope, nested archives included.
pub(super) const MAX_MEMBERS: usize = 10_000;
/// Uncompressed bytes actually read across one scope, nested archives included.
pub(super) const MAX_INFLATED_BYTES: u64 = 1 << 30;
/// The provider archive is depth 1; a trace zip inside it is depth 2.
pub(super) const MAX_DEPTH: u8 = 3;
const MAX_UPLOAD_BYTES: u64 = 1 << 30;
const NAME_MAX: usize = 100;
pub(super) const OMITTED_MANIFEST: &str = "_unc-omitted.txt";

fn run_id(details_url: &str) -> Option<String> {
    regex::Regex::new(r"/actions/runs/(\d+)(?:/|$)")
        .expect("constant run regex")
        .captures(details_url)
        .map(|c| c[1].to_owned())
}

fn bounded_name(value: &str) -> String {
    value.chars().take(256).collect()
}

/// `{scope, artifacts:[{id,name,sizeBytes,expired}], totalCount, truncated}`.
pub(super) async fn list(t: &Transport, id: &str) -> Result<Value> {
    match t.provider {
        GitProviderKind::Github => {
            let run = match t.get(&format!("/check-runs/{}", segment(id)?), &[]).await {
                Ok(check) => run_id(check["details_url"].as_str().unwrap_or("")),
                Err(error) if github::checks_forbidden(&error) => {
                    github::actions_job_for_check(t, id).await?.and_then(|job| {
                        job["run_id"]
                            .as_u64()
                            .filter(|id| *id > 0)
                            .map(|id| id.to_string())
                    })
                }
                Err(error) => return Err(error),
            };
            let Some(run) = run else {
                return Ok(
                    json!({"scope":format!("check:{id}"),"artifacts":[],"totalCount":0,"truncated":false}),
                );
            };
            let data = t
                .get(
                    &format!("/actions/runs/{run}/artifacts"),
                    &[("per_page", "100"), ("page", "1")],
                )
                .await?;
            let mut artifacts = Vec::new();
            for item in array(&data["artifacts"])?.iter().take(MAX_LISTED) {
                artifacts.push(json!({
                    "id": super::transport::id(item, "id")?,
                    "name": bounded_name(item["name"].as_str().unwrap_or("artifact")),
                    "sizeBytes": item["size_in_bytes"].as_u64().unwrap_or(0),
                    "expired": item["expired"].as_bool().unwrap_or(false),
                }));
            }
            let total = data["total_count"]
                .as_u64()
                .unwrap_or(artifacts.len() as u64)
                .max(artifacts.len() as u64);
            Ok(json!({
                "scope": format!("run:{run}"),
                "truncated": total > artifacts.len() as u64,
                "totalCount": total,
                "artifacts": artifacts,
            }))
        }
        GitProviderKind::Gitlab => {
            let job = t.get(&format!("/jobs/{}", segment(id)?), &[]).await?;
            let expired = job["artifacts_expire_at"]
                .as_str()
                .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok())
                .is_some_and(|at| at < chrono::Utc::now());
            let artifacts = job["artifacts"]
                .as_array()
                .and_then(|items| items.iter().find(|a| a["file_type"] == "archive"))
                .map(|archive| {
                    vec![json!({
                        "id": id,
                        "name": bounded_name(job["name"].as_str().unwrap_or("artifacts")),
                        "sizeBytes": archive["size"].as_u64().unwrap_or(0),
                        "expired": expired,
                    })]
                })
                .unwrap_or_default();
            let count = artifacts.len();
            Ok(json!({
                "scope": format!("job:{id}"),
                "artifacts": artifacts,
                "totalCount": count,
                "truncated": false,
            }))
        }
    }
}

pub(super) struct Source {
    pub id: String,
    pub name: String,
    pub path: String,
}

fn omitted(id: &str, name: &str, reason: &str) -> Value {
    json!({"id":id,"name":name,"reason":reason})
}

fn safe_filename(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value != "."
        && value != ".."
        && !value
            .chars()
            .any(|c| c == '/' || c == '\\' || c.is_control())
}

pub(super) struct UploadRequest<'a> {
    pub id: &'a str,
    pub scope: &'a str,
    pub artifact_ids: &'a [String],
    pub upload_url: &'a str,
    pub filename: &'a str,
    pub max_bytes: u64,
}

/// `{sizeBytes, included:[id], omitted:[{id,name,reason}]}`; reasons are
/// `expired`, `too_large`, `download_failed`, `not_inspected` and `partial`. Nothing is
/// uploaded when no artifact is included.
pub(super) async fn upload(t: &Transport, request: UploadRequest<'_>) -> Result<Value> {
    let UploadRequest {
        id,
        scope,
        artifact_ids,
        upload_url,
        filename,
        max_bytes,
    } = request;
    if max_bytes == 0 || max_bytes > MAX_UPLOAD_BYTES {
        return Err(ProviderError::invalid("invalid artifact upload size bound"));
    }
    if artifact_ids.is_empty()
        || artifact_ids.len() > MAX_LISTED
        || artifact_ids.iter().collect::<HashSet<_>>().len() != artifact_ids.len()
    {
        return Err(ProviderError::invalid("invalid artifact ids"));
    }
    if !safe_filename(filename) {
        return Err(ProviderError::invalid("invalid artifact filename"));
    }
    let url = crate::agent_files::validate_download_url(upload_url)
        .map_err(|_| ProviderError::invalid("invalid artifact upload URL"))?;
    let mut omissions = Vec::new();
    let mut sources = Vec::new();
    match t.provider {
        GitProviderKind::Github => {
            let run = scope
                .strip_prefix("run:")
                .filter(|run| !run.is_empty() && run.bytes().all(|b| b.is_ascii_digit()))
                .ok_or_else(|| ProviderError::invalid("invalid artifact scope"))?;
            for artifact in artifact_ids {
                let path = format!("/actions/artifacts/{}", segment(artifact)?);
                // A vanished artifact is an omission; credential and transport failures fail the op.
                let meta = match t.get(&path, &[]).await {
                    Ok(meta) => meta,
                    Err(error) if matches!(error.http_status, Some(404 | 410)) => {
                        omissions.push(omitted(artifact, artifact, "download_failed"));
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                let name = bounded_name(meta["name"].as_str().unwrap_or(artifact));
                let owner = meta["workflow_run"]["id"].as_u64().map(|v| v.to_string());
                if owner.as_deref() != Some(run) {
                    omissions.push(omitted(artifact, &name, "download_failed"));
                } else if meta["expired"] == true {
                    omissions.push(omitted(artifact, &name, "expired"));
                } else if meta["size_in_bytes"].as_u64().unwrap_or(0) > max_bytes {
                    omissions.push(omitted(artifact, &name, "too_large"));
                } else {
                    sources.push(Source {
                        id: artifact.clone(),
                        name,
                        path: format!("{path}/zip"),
                    });
                }
            }
        }
        GitProviderKind::Gitlab => {
            if scope != format!("job:{id}") || artifact_ids != [id.to_owned()] {
                return Err(ProviderError::invalid("invalid artifact scope"));
            }
            let job = t.get(&format!("/jobs/{}", segment(id)?), &[]).await?;
            sources.push(Source {
                id: id.to_owned(),
                name: bounded_name(job["name"].as_str().unwrap_or("artifacts")),
                path: format!("/jobs/{}/artifacts", segment(id)?),
            });
        }
    }
    let accept = match t.provider {
        GitProviderKind::Github => "application/vnd.github+json",
        GitProviderKind::Gitlab => "*/*",
    };
    let mut downloaded = Vec::new();
    for source in sources {
        let staging = tempfile::tempfile()
            .map_err(|_| ProviderError::invalid("artifact staging unavailable"))?;
        let mut staging = tokio::fs::File::from_std(staging);
        match t
            .download(&source.path, accept, max_bytes, &mut staging)
            .await
        {
            Ok(Some(_)) => downloaded.push((source, staging.into_std().await)),
            Ok(None) => omissions.push(omitted(&source.id, &source.name, "too_large")),
            Err(error) if error.class == "deadline" => return Err(error),
            Err(_) => omissions.push(omitted(&source.id, &source.name, "download_failed")),
        }
    }
    let repacked = tokio::task::spawn_blocking(move || repack(downloaded, max_bytes))
        .await
        .map_err(|_| ProviderError::invalid("artifact repack failed"))?
        .map_err(|_| ProviderError::invalid("artifact repack failed"))?;
    let Repacked {
        file,
        size,
        included,
        omitted: repack_omissions,
    } = repacked;
    omissions.extend(repack_omissions);
    if included.is_empty() {
        return Ok(json!({"sizeBytes":0,"included":[],"omitted":omissions}));
    }
    if size > max_bytes {
        let ids = included
            .iter()
            .map(|(id, name)| omitted(id, name, "too_large"));
        omissions.extend(ids);
        return Ok(json!({"sizeBytes":0,"included":[],"omitted":omissions}));
    }
    let remaining = t.remaining()?;
    tokio::time::timeout(
        remaining,
        crate::agent_files::post_exact_file(
            url,
            tokio::fs::File::from_std(file),
            size,
            filename,
            "application/zip",
        ),
    )
    .await
    .map_err(|_| ProviderError::class("deadline", "artifact upload deadline elapsed"))?
    .map_err(|_| ProviderError::class("transient", "artifact upload refused"))?;
    Ok(json!({
        "sizeBytes": size,
        "included": included.iter().map(|(id, _)| id).collect::<Vec<_>>(),
        "omitted": omissions,
    }))
}

/// File writer that shares its position, so a repack can measure itself and
/// truncate bytes left behind by an aborted member.
struct Counted {
    file: File,
    pos: Rc<Cell<u64>>,
}
impl Write for Counted {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.file.write(buf)?;
        self.pos.set(self.pos.get() + n as u64);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}
impl Seek for Counted {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let pos = self.file.seek(pos)?;
        self.pos.set(pos);
        Ok(pos)
    }
}
struct Output {
    writer: ZipWriter<Counted>,
    pos: Rc<Cell<u64>>,
}
impl Output {
    fn new() -> io::Result<Self> {
        let pos = Rc::new(Cell::new(0));
        let file = tempfile::tempfile()?;
        Ok(Self {
            writer: ZipWriter::new(Counted {
                file,
                pos: pos.clone(),
            }),
            pos,
        })
    }
    /// Bytes written so far, compressor buffers included.
    fn len(&mut self) -> io::Result<u64> {
        self.writer.flush()?;
        Ok(self.pos.get())
    }
    /// The finished archive, cut at its end of central directory.
    fn finish(self) -> io::Result<(File, u64)> {
        let mut counted = self.writer.finish().map_err(io::Error::other)?;
        let end = counted.pos.get();
        counted.file.set_len(end)?;
        counted.file.seek(SeekFrom::Start(0))?;
        Ok((counted.file, end))
    }
    fn abort(&mut self) -> io::Result<()> {
        self.writer.abort_file().map_err(io::Error::other)
    }
}

pub(super) struct Repacked {
    pub file: File,
    pub size: u64,
    pub included: Vec<(String, String)>,
    pub omitted: Vec<Value>,
}

struct Budget {
    members: usize,
    inflated: u64,
    exhausted: bool,
    lines: Vec<String>,
}
impl Budget {
    fn omit(&mut self, path: &str, reason: &str) {
        self.lines.push(format!("{path}: {reason}"));
    }
}

const NOT_INSPECTED: &str = "compressed content not inspected";

fn folder(name: &str, used: &mut HashSet<String>) -> String {
    let base: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ') {
                c
            } else {
                '-'
            }
        })
        .take(NAME_MAX)
        .collect();
    let base = base.trim_matches(|c| c == '.' || c == ' ' || c == '-');
    let base = if base.is_empty() { "artifact" } else { base };
    let mut candidate = base.to_owned();
    let mut n = 2;
    while !used.insert(candidate.clone()) {
        candidate = format!("{base}-{n}");
        n += 1;
    }
    candidate
}

fn redact_path(path: &str) -> String {
    String::from_utf8_lossy(&crate::redaction::redact_bytes(path.as_bytes())).into_owned()
}

/// Headroom kept for the central directory and the omission manifest.
fn reserve(max_bytes: u64) -> u64 {
    (1 << 20).min(max_bytes / 4)
}

pub(super) fn repack(sources: Vec<(Source, File)>, max_bytes: u64) -> io::Result<Repacked> {
    let mut output = Output::new()?;
    let limit = max_bytes.saturating_sub(reserve(max_bytes));
    let mut budget = Budget {
        members: 0,
        inflated: 0,
        exhausted: false,
        lines: Vec::new(),
    };
    let mut used = HashSet::from([OMITTED_MANIFEST.to_owned()]);
    let mut included = Vec::new();
    let mut omissions = Vec::new();
    for (source, file) in sources {
        let prefix = folder(&source.name, &mut used);
        let Ok(mut archive) = ZipArchive::new(file) else {
            omissions.push(omitted(&source.id, &source.name, "download_failed"));
            continue;
        };
        let before = budget.lines.len();
        let scope = Scope {
            prefix: Some(&prefix),
            label: &prefix,
            depth: 1,
            limit: Some(limit),
        };
        let written = copy_members(&mut archive, &mut output, scope, &mut budget)?;
        if written == 0 && budget.lines.len() > before {
            let sized = budget.lines[before..]
                .iter()
                .any(|line| line.ends_with(": size budget"));
            let reason = if sized { "too_large" } else { "not_inspected" };
            omissions.push(omitted(&source.id, &source.name, reason));
            continue;
        }
        if budget.lines.len() > before {
            omissions.push(omitted(&source.id, &source.name, "partial"));
        }
        included.push((source.id, source.name));
    }
    if !budget.lines.is_empty() && !included.is_empty() {
        output
            .writer
            .start_file(OMITTED_MANIFEST, SimpleFileOptions::default())
            .map_err(io::Error::other)?;
        let mut text = budget.lines.join("\n");
        text.push('\n');
        output.writer.write_all(text.as_bytes())?;
    }
    let (file, size) = output.finish()?;
    Ok(Repacked {
        file,
        size,
        included,
        omitted: omissions,
    })
}

enum Kind {
    Zip,
    Opaque,
    Plain,
}
fn classify(head: &[u8]) -> Kind {
    const OPAQUE: [&[u8]; 6] = [
        b"\x1f\x8b",
        b"BZh",
        b"\xfd7zXZ\x00",
        b"\x28\xb5\x2f\xfd",
        b"7z\xbc\xaf\x27\x1c",
        b"Rar!\x1a\x07",
    ];
    if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") {
        Kind::Zip
    } else if OPAQUE.iter().any(|magic| head.starts_with(magic)) {
        Kind::Opaque
    } else {
        Kind::Plain
    }
}

/// Reads through `input` counting against the scope-wide inflated budget.
struct Inflating<'a, R> {
    input: R,
    budget: &'a mut Budget,
}
impl<R: Read> Read for Inflating<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.input.read(buf)?;
        self.budget.inflated += n as u64;
        if self.budget.inflated > MAX_INFLATED_BYTES {
            self.budget.exhausted = true;
            return Err(io::Error::other("inflated size limit"));
        }
        Ok(n)
    }
}

fn read_head(input: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut head = vec![0u8; 8];
    let mut filled = 0;
    while filled < head.len() {
        let n = input.read(&mut head[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    head.truncate(filled);
    Ok(head)
}

#[derive(Clone, Copy)]
struct Scope<'a> {
    /// Entry-name prefix in the archive being written; nested archives keep
    /// their own member names.
    prefix: Option<&'a str>,
    /// Path naming members in the omission manifest.
    label: &'a str,
    depth: u8,
    /// Byte bound of the top-level output; nested outputs count when copied.
    limit: Option<u64>,
}

/// Copies every inspectable member of `archive`, redacted. Returns how many
/// members were written. Errors are fatal to the whole repack.
fn copy_members<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    output: &mut Output,
    scope: Scope<'_>,
    budget: &mut Budget,
) -> io::Result<usize> {
    let mut written = 0;
    for index in 0..archive.len() {
        let (path, is_dir, symlink, encrypted, compressed) = {
            let Ok(raw) = archive.by_index_raw(index) else {
                budget.omit(&format!("{}/#{index}", scope.label), "unreadable entry");
                continue;
            };
            (
                raw.enclosed_name(),
                raw.is_dir(),
                raw.is_symlink(),
                raw.encrypted(),
                raw.compressed_size(),
            )
        };
        if is_dir {
            continue;
        }
        let Some(path) = path else {
            budget.omit(&format!("{}/#{index}", scope.label), "unsafe path");
            continue;
        };
        let relative = path
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let relative = redact_path(&relative);
        let label = format!("{}/{relative}", scope.label);
        let name = match scope.prefix {
            Some(prefix) => format!("{prefix}/{relative}"),
            None => relative,
        };
        if budget.exhausted {
            budget.omit(&label, "inflated size limit");
            continue;
        }
        if budget.members >= MAX_MEMBERS {
            budget.omit(&label, "member limit");
            continue;
        }
        budget.members += 1;
        if symlink {
            budget.omit(&label, "symlink");
            continue;
        }
        if encrypted {
            budget.omit(&label, &format!("{NOT_INSPECTED} (encrypted)"));
            continue;
        }
        if let Some(limit) = scope.limit {
            if output.len()?.saturating_add(compressed) > limit {
                budget.omit(&label, "size budget");
                continue;
            }
        }
        let Ok(member) = archive.by_index(index) else {
            budget.omit(&label, &format!("{NOT_INSPECTED} (unsupported method)"));
            continue;
        };
        let target = Target {
            name: &name,
            label: &label,
            depth: scope.depth,
        };
        if !copy_member(member, target, output, budget)? {
            continue;
        }
        if let Some(limit) = scope.limit {
            if output.len()? > limit {
                output.abort()?;
                budget.omit(&label, "size budget");
                continue;
            }
        }
        written += 1;
    }
    Ok(written)
}

#[derive(Clone, Copy)]
struct Target<'a> {
    name: &'a str,
    label: &'a str,
    depth: u8,
}

/// Writes one member; `false` when it was omitted, with nothing left in the
/// output. Only output failures are errors.
fn copy_member(
    member: impl Read,
    target: Target<'_>,
    output: &mut Output,
    budget: &mut Budget,
) -> io::Result<bool> {
    let mut input = Inflating {
        input: member,
        budget,
    };
    let head = match read_head(&mut input) {
        Ok(head) => head,
        Err(_) => return Ok(unreadable(input.budget, target.label)),
    };
    match classify(&head) {
        Kind::Opaque => {
            input.budget.omit(target.label, NOT_INSPECTED);
            Ok(false)
        }
        Kind::Zip if target.depth >= MAX_DEPTH => {
            input.budget.omit(target.label, "nested archive depth");
            Ok(false)
        }
        Kind::Zip => {
            let mut nested = tempfile::tempfile()?;
            nested.write_all(&head)?;
            if io::copy(&mut input, &mut nested).is_err() {
                return Ok(unreadable(input.budget, target.label));
            }
            let budget = input.budget;
            nested.seek(SeekFrom::Start(0))?;
            let archive = ZipArchive::new(nested.try_clone()?);
            let Ok(mut archive) = archive else {
                // Not a readable archive after all: redact it as plain bytes.
                nested.seek(SeekFrom::Start(0))?;
                return write_plain(&[], &mut nested, target, output, budget);
            };
            let mut inner = Output::new()?;
            let scope = Scope {
                prefix: None,
                label: target.label,
                depth: target.depth + 1,
                limit: None,
            };
            copy_members(&mut archive, &mut inner, scope, budget)?;
            let (mut repacked, _) = inner.finish()?;
            let stored = SimpleFileOptions::default()
                .compression_method(CompressionMethod::Stored)
                .large_file(true);
            output
                .writer
                .start_file(target.name, stored)
                .map_err(io::Error::other)?;
            io::copy(&mut repacked, &mut output.writer)?;
            Ok(true)
        }
        Kind::Plain => {
            let written = {
                let mut chained = io::Cursor::new(head).chain(&mut input);
                write_plain_from(&mut chained, target, output)?
            };
            Ok(written || unreadable(input.budget, target.label))
        }
    }
}

fn unreadable(budget: &mut Budget, label: &str) -> bool {
    let reason = if budget.exhausted {
        "inflated size limit"
    } else {
        "unreadable"
    };
    budget.omit(label, reason);
    false
}

fn write_plain(
    head: &[u8],
    input: &mut impl Read,
    target: Target<'_>,
    output: &mut Output,
    budget: &mut Budget,
) -> io::Result<bool> {
    let mut chained = io::Cursor::new(head).chain(input);
    let written = write_plain_from(&mut chained, target, output)?;
    Ok(written || unreadable(budget, target.label))
}

/// Streams `input` through the redactor into a deflated entry. A read
/// failure aborts the entry and returns `false`.
fn write_plain_from(
    input: &mut impl Read,
    target: Target<'_>,
    output: &mut Output,
) -> io::Result<bool> {
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(true);
    output
        .writer
        .start_file(target.name, options)
        .map_err(io::Error::other)?;
    let mut redactor = crate::redaction::StreamRedactor::new();
    let key = crate::redaction::StreamKey::new("ci-artifact", "finite", target.name);
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let n = match input.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => {
                output.abort()?;
                return Ok(false);
            }
        };
        output
            .writer
            .write_all(&redactor.push(&key, &buffer[..n], Instant::now()))?;
    }
    output.writer.write_all(&redactor.finish(&key))?;
    Ok(true)
}
