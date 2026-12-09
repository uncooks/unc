//! Shared validation and HTTP downloads for agent-owned files.

use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::time::Duration;

use futures_util::StreamExt;
use tokio::io::{AsyncWrite, AsyncWriteExt};

use crate::agent_paths::{validate_project_slug, validate_relative_agent_path};
use crate::safe_remove::PinnedRoot;
use crate::types::{AgentFile, Result, RuntimeError};

pub const MAX_FILE_BYTES: usize = 1024 * 1024;

pub fn validate_file_batch<'a>(
    files: impl IntoIterator<Item = (&'a str, usize)>,
    maximum: usize,
) -> Result<()> {
    let mut destinations = HashSet::new();
    for (path, size) in files {
        let path = validate_relative_agent_path(path)?;
        if size > MAX_FILE_BYTES || !destinations.insert(path) {
            return Err(RuntimeError::Other(
                "invalid agent file size or duplicate path".into(),
            ));
        }
        if destinations.len() > maximum {
            return Err(RuntimeError::Other(format!(
                "agent files exceeds {maximum} entries"
            )));
        }
    }
    Ok(())
}

/// Mirrored by the control plane's WriteAgentFiles command schema.
pub const MAX_MEMORY_CONFLICT_FILES: usize = 64;
pub const MAX_MEMORY_CONFLICT_CONTENT_BYTES: usize = 6 * 1024 * 1024;
pub const MAX_MEMORY_VERSION_TOKEN_BYTES: usize = 64;

/// Shared versions and staged versions are opaque transport tokens.
pub fn valid_memory_version_token(token: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if token.is_empty() || token.len() > MAX_MEMORY_VERSION_TOKEN_BYTES {
        return false;
    }
    if digits(token) {
        return true;
    }
    token
        .strip_prefix('s')
        .and_then(|s| s.split_once('.'))
        .is_some_and(|(id, revision)| {
            !id.is_empty()
                && id.len() <= 40
                && id.bytes().all(|b| b.is_ascii_alphanumeric())
                && digits(revision)
        })
}

/// Validate every destination and pair before publishing any conflict bytes.
fn memory_conflict_pairs(project: &str, files: &[AgentFile]) -> Result<Vec<(usize, usize)>> {
    validate_project_slug(project)?;
    if files.is_empty() {
        return Err(RuntimeError::Other(
            "WriteAgentFiles: empty file batch".into(),
        ));
    }
    validate_file_batch(
        files
            .iter()
            .map(|f| (f.relative_path.as_str(), f.content.len())),
        MAX_MEMORY_CONFLICT_FILES,
    )?;
    let total: usize = files.iter().map(|f| f.content.len()).sum();
    if total > MAX_MEMORY_CONFLICT_CONTENT_BYTES {
        return Err(RuntimeError::Other(
            "WriteAgentFiles: content exceeds 6 MiB".into(),
        ));
    }
    let mut pairs = BTreeMap::<&str, (Option<usize>, Option<usize>)>::new();
    let prefix = format!("{project}/mem/");
    for (index, file) in files.iter().enumerate() {
        let invalid = || {
            RuntimeError::Other("WriteAgentFiles: invalid memory body/sidecar path or token".into())
        };
        let name = file
            .relative_path
            .strip_prefix(&prefix)
            .ok_or_else(invalid)?;
        let (seq, sidecar) = if let Some(seq) = name
            .strip_prefix('.')
            .and_then(|s| s.strip_suffix(".md.version"))
        {
            (seq, true)
        } else {
            (name.strip_suffix(".md").ok_or_else(invalid)?, false)
        };
        if seq.is_empty() || seq.starts_with('0') || !seq.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid());
        }
        let pair = pairs.entry(seq).or_default();
        if sidecar {
            if !valid_memory_version_token(&file.content) {
                return Err(invalid());
            }
            pair.1 = Some(index);
        } else {
            pair.0 = Some(index);
        }
    }
    pairs
        .into_values()
        .map(|(body, sidecar)| match (body, sidecar) {
            (Some(body), Some(sidecar)) => Ok((body, sidecar)),
            _ => Err(RuntimeError::Other(
                "WriteAgentFiles: unpaired memory body/sidecar".into(),
            )),
        })
        .collect()
}

/// Each file is atomic; a failed batch never produces a successful ACK.
/// Sidecars follow their bodies so a token never advertises unpublished bytes.
pub fn write_memory_conflict_files(
    root: &PinnedRoot,
    project: &str,
    files: &[AgentFile],
) -> Result<Vec<PathBuf>> {
    let pairs = memory_conflict_pairs(project, files)?;
    for (body, sidecar) in pairs {
        for index in [body, sidecar] {
            let file = &files[index];
            crate::agent_paths::write_agent_file_atomic(
                root,
                &file.relative_path,
                file.content.as_bytes(),
            )?;
        }
    }
    Ok(files
        .iter()
        .map(|f| root.path().join(&f.relative_path))
        .collect())
}

pub fn is_safe_filename(s: &str) -> bool {
    !s.is_empty()
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains('\0')
        && s != ".."
        && s != "."
        && std::path::Path::new(s).components().count() == 1
}

pub fn upload_destination(project: &str, task: u64, id: &str, filename: &str) -> Result<PathBuf> {
    validate_project_slug(project)?;
    if task == 0 || !is_safe_filename(id) || !is_safe_filename(filename) {
        return Err(RuntimeError::Other(
            "unsafe upload project/task/id/filename".into(),
        ));
    }
    Ok(PathBuf::from(format!(
        "{project}/upload/{task}/{id}/{filename}"
    )))
}

pub fn validate_download_url(url: &str) -> Result<reqwest::Url> {
    let parsed = reqwest::Url::parse(url)
        .map_err(|e| RuntimeError::Other(format!("invalid download URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(RuntimeError::Other("unsupported URL scheme".into()));
    }
    Ok(parsed)
}

/// POST a staged file with its exact length to a capability URL. Redirects are
/// refused so the capability never leaves its admitted origin.
pub async fn post_exact_file(
    url: reqwest::Url,
    file: tokio::fs::File,
    len: u64,
    filename: &str,
    mime: &str,
) -> std::result::Result<(), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
        .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("upload HTTP client: {e}"))?;
    let response = client
        .post(url)
        .header(reqwest::header::CONTENT_LENGTH, len)
        .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
        .header("X-Unc-Filename", filename)
        .header("X-Unc-Mime-Type", mime)
        .body(reqwest::Body::wrap_stream(
            tokio_util::io::ReaderStream::new(file),
        ))
        .send()
        .await
        .map_err(|e| format!("upload: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("upload rejected: HTTP {}", response.status()));
    }
    Ok(())
}

/// Stream a size-checked response to private staging or an in-memory writer.
pub async fn download_referenced_into<W: AsyncWrite + Unpin>(
    operation: &str,
    subject: &str,
    url: &str,
    size_bytes: u64,
    timeout: Duration,
    writer: &mut W,
) -> Result<()> {
    let parsed = validate_download_url(url)?;
    let client = reqwest::Client::builder()
        .connect_timeout(crate::http_timeouts::HTTP_CONNECT_TIMEOUT)
        .read_timeout(crate::http_timeouts::HTTP_READ_TIMEOUT)
        .timeout(timeout)
        .build()
        .map_err(|e| RuntimeError::Other(format!("{operation}: HTTP client: {e}")))?;
    let response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| RuntimeError::Other(format!("{operation}: download {subject}: {e}")))?
        .error_for_status()
        .map_err(|e| RuntimeError::Other(format!("{operation}: download {subject}: {e}")))?;
    if response
        .content_length()
        .is_some_and(|length| length != size_bytes)
    {
        return Err(RuntimeError::Other(format!(
            "{operation}: {subject} length mismatch"
        )));
    }
    let mut received = 0u64;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| RuntimeError::Other(format!("{operation}: body: {e}")))?;
        received = received
            .checked_add(chunk.len() as u64)
            .filter(|length| *length <= size_bytes)
            .ok_or_else(|| {
                RuntimeError::Other(format!("{operation}: {subject} exceeded expected size"))
            })?;
        writer.write_all(&chunk).await?;
    }
    if received != size_bytes {
        return Err(RuntimeError::Other(format!(
            "{operation}: {subject} length mismatch"
        )));
    }
    writer.flush().await?;
    Ok(())
}

/// Transfer allowance shared with the control plane: startup plus 5 MiB/s.
pub fn task_ref_download_timeout(size_bytes: u64) -> Duration {
    Duration::from_secs(120 + size_bytes.div_ceil(5 * 1024 * 1024).min(480))
}

/// Keep incomplete downloads private; only publish after exact-size validation.
pub async fn download_task_ref(
    root: &PinnedRoot,
    relative: &str,
    subject: &str,
    url: &str,
    size_bytes: u64,
) -> Result<PathBuf> {
    download_agent_file(
        "AttachTaskRef",
        root,
        relative,
        subject,
        url,
        size_bytes,
        task_ref_download_timeout(size_bytes),
    )
    .await
}

/// Streams one capability download into private staging, then publishes it
/// atomically at `relative` under `root`, all within `budget`.
pub async fn download_agent_file(
    operation: &str,
    root: &PinnedRoot,
    relative: &str,
    subject: &str,
    url: &str,
    size_bytes: u64,
    budget: Duration,
) -> Result<PathBuf> {
    let relative = validate_relative_agent_path(relative)?;
    // An unnamed 0600 file has no agent-visible partially downloaded pathname.
    let staging = root.staging_file()?;
    let mut staging = tokio::fs::File::from_std(staging);
    tokio::time::timeout(budget, async {
        download_referenced_into(operation, subject, url, size_bytes, budget, &mut staging).await?;
        use tokio::io::AsyncSeekExt;
        staging.rewind().await?;
        let mut staging = staging.into_std().await;
        let root = root.clone();
        let path = root.path().join(&relative);
        let operation = operation.to_owned();
        tokio::task::spawn_blocking(move || {
            root.write_regular_atomic_from_reader(&relative, &mut staging)
        })
        .await
        .map_err(|error| RuntimeError::Other(format!("{operation}: publish: {error}")))??;
        Ok(path)
    })
    .await
    .map_err(|_| RuntimeError::Other(format!("{operation}: download deadline exceeded")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn task_ref_budgets_scale_and_cap() {
        assert_eq!(task_ref_download_timeout(0).as_secs(), 120);
        assert_eq!(task_ref_download_timeout(50 * 1024 * 1024).as_secs(), 130);
        assert_eq!(task_ref_download_timeout(u64::MAX).as_secs(), 600);
    }

    #[tokio::test]
    async fn task_ref_streams_large_body_and_preserves_destination_on_mismatch() {
        use axum::{routing::get, Router};
        let size = 9 * 1024 * 1024;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route("/file", get(move || async move { vec![b'x'; size] })),
            )
            .await
            .unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let path = download_task_ref(&root, "unc/artifact/1/a.bin", "test", &url, size as u64)
            .await
            .unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), size as u64);
        assert!(
            download_task_ref(&root, "unc/artifact/1/a.bin", "test", &url, size as u64 + 1)
                .await
                .is_err()
        );
        assert_eq!(std::fs::metadata(&path).unwrap().len(), size as u64);
        assert!(
            download_task_ref(&root, "unc/artifact/2/a.bin", "test", &url, size as u64 - 1)
                .await
                .is_err()
        );
        assert!(!dir.path().join("unc/artifact/2").exists());
        server.abort();
    }

    #[test]
    fn file_batch_policies() {
        assert!(validate_file_batch([], 4).is_ok());
        assert!(validate_file_batch([("a", 1), ("b", 1)], 1).is_err());
        assert!(validate_file_batch([("a", 1), ("a", 1)], 4).is_err());
        assert!(validate_file_batch([("../x", 1)], 4).is_err());
        assert!(validate_file_batch([("a", MAX_FILE_BYTES + 1)], 4).is_err());
    }

    fn conflict_file(path: &str, content: &str) -> AgentFile {
        AgentFile {
            relative_path: path.into(),
            content: content.into(),
        }
    }

    fn conflict_pair(seq: u32) -> Vec<AgentFile> {
        vec![
            conflict_file(
                &format!("unc/mem/{seq}.md"),
                "<<<<<<< current\ncurrent\n=======\nproposed\n>>>>>>> proposed\n",
            ),
            conflict_file(&format!("unc/mem/.{seq}.md.version"), "sAb123.4"),
        ]
    }

    #[test]
    fn write_agent_files_validates_tokens_pairs_paths_and_limits() {
        assert!(memory_conflict_pairs("unc", &conflict_pair(42)).is_ok());
        for token in [
            "0",
            "42",
            "sA.1",
            "s0123456789abcdefghijklmnopqrstuvwxyzABCD.0",
        ] {
            assert!(valid_memory_version_token(token), "{token}");
        }
        for token in [
            "", "s.1", "sA.", "sA.1.2", "sA-1.2", "sA.１", "42\n", "-1", "1 2",
        ] {
            assert!(!valid_memory_version_token(token), "{token}");
        }
        assert!(!valid_memory_version_token(&"1".repeat(65)));
        assert!(!valid_memory_version_token(&format!(
            "s{}.1",
            "a".repeat(41)
        )));
        for path in [
            "other/mem/42.md",
            "unc/mem/042.md",
            "unc/mem/0.md",
            "unc/mem/-1.md",
            "unc/mem/nested/42.md",
            "unc/mem/../42.md",
            "/unc/mem/42.md",
            "unc/mem/42.md/extra",
            "unc/mem/42\\.md",
            "unc/mem/42\0.md",
        ] {
            let mut files = conflict_pair(42);
            files[0].relative_path = path.into();
            assert!(memory_conflict_pairs("unc", &files).is_err(), "{path:?}");
        }
        assert!(memory_conflict_pairs("unc", &[]).is_err());
        assert!(memory_conflict_pairs("..", &conflict_pair(42)).is_err());
        assert!(memory_conflict_pairs("unc", &conflict_pair(42)[..1]).is_err());
        assert!(memory_conflict_pairs("unc", &conflict_pair(42)[1..]).is_err());
        let mut files = conflict_pair(42);
        files.push(files[0].clone());
        assert!(memory_conflict_pairs("unc", &files).is_err());
        let mut files = conflict_pair(42);
        files[1].content = "not-a-token".into();
        assert!(memory_conflict_pairs("unc", &files).is_err());
        files = conflict_pair(42);
        files[0].content = "a".repeat(MAX_FILE_BYTES + 1);
        assert!(memory_conflict_pairs("unc", &files).is_err());
        let mut files: Vec<_> = (1..=32).flat_map(conflict_pair).collect();
        assert!(memory_conflict_pairs("unc", &files).is_ok());
        files.extend(conflict_pair(33));
        assert!(memory_conflict_pairs("unc", &files).is_err());
        let mut files: Vec<_> = (1..=6).flat_map(conflict_pair).collect();
        for file in files.iter_mut().step_by(2) {
            file.content = "a".repeat(MAX_FILE_BYTES);
        }
        assert!(
            memory_conflict_pairs("unc", &files).is_err(),
            "tokens count toward 6 MiB"
        );
        files[0].content.truncate(MAX_FILE_BYTES - 128);
        assert!(memory_conflict_pairs("unc", &files).is_ok());
    }

    #[test]
    fn write_agent_files_validates_entire_batch_before_publication() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let mut files = conflict_pair(1);
        files.extend(conflict_pair(2));
        files[3].content.clear();
        assert!(write_memory_conflict_files(&root, "unc", &files).is_err());
        assert!(!dir.path().join("unc").exists());
    }

    #[cfg(unix)]
    #[test]
    fn write_agent_files_does_not_follow_symlinked_parents_or_leaves() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        symlink(outside.path(), dir.path().join("unc")).unwrap();
        assert!(write_memory_conflict_files(&root, "unc", &conflict_pair(42)).is_err());
        assert!(!outside.path().join("mem").exists());
        std::fs::remove_file(dir.path().join("unc")).unwrap();
        std::fs::create_dir_all(dir.path().join("unc/mem")).unwrap();
        let target = outside.path().join("secret");
        std::fs::write(&target, "secret").unwrap();
        symlink(&target, dir.path().join("unc/mem/42.md")).unwrap();
        let _ = write_memory_conflict_files(&root, "unc", &conflict_pair(42));
        assert_eq!(std::fs::read_to_string(target).unwrap(), "secret");
    }

    #[test]
    fn write_agent_files_writes_body_before_sidecar_even_for_reversed_input() {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        std::fs::create_dir_all(dir.path().join("unc/mem/42.md")).unwrap();
        let mut files = conflict_pair(42);
        files.reverse();
        assert!(write_memory_conflict_files(&root, "unc", &files).is_err());
        assert!(!dir.path().join("unc/mem/.42.md.version").exists());
    }
}
