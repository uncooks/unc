//! Bounded, exact-revision wireframe bundle downloads.

use std::future::Future;
use std::io::Cursor;
use std::path::PathBuf;
use std::time::Duration;

use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::time::Instant;

use crate::types::{Result, RuntimeError};

pub(super) const MAX_JSON_BYTES: u64 = 1024 * 1024;
pub(super) const MAX_PNG_BYTES: u64 = 32 * 1024 * 1024;
pub(super) const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

fn error(message: impl std::fmt::Display) -> RuntimeError {
    RuntimeError::Other(format!("AttachWireframeBundle: {message}"))
}

fn source_url(raw: &str) -> Result<reqwest::Url> {
    let url = reqwest::Url::parse(raw).map_err(error)?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err(error("source URL must be HTTP(S)"));
    }
    Ok(url)
}

/// Fetch one source, retrying only the bounded admission/capture refusals.
pub(super) async fn fetch_source<F, Fut>(
    client: &reqwest::Client,
    raw_url: &str,
    max_bytes: u64,
    deadline: Instant,
    check_live: F,
) -> Result<Vec<u8>>
where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let url = source_url(raw_url)?;
    let mut retries = 0;
    loop {
        check_live().await?;
        let response = tokio::time::timeout_at(deadline, client.get(url.clone()).send())
            .await
            .map_err(|_| error("source request timed out"))?
            .map_err(error)?;
        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS
            || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
        {
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|seconds| (1..=5).contains(seconds));
            if retries >= 2 || retry_after.is_none() {
                return Err(error(format!(
                    "source returned {status}; retry exhausted or invalid Retry-After"
                )));
            }
            retries += 1;
            let jitter_ms = (uuid::Uuid::new_v4().as_u128() % 251) as u64;
            let delay =
                Duration::from_secs(retry_after.unwrap()) + Duration::from_millis(jitter_ms);
            if Instant::now() + delay >= deadline {
                return Err(error("source retry exceeds command deadline"));
            }
            tokio::time::sleep(delay).await;
            continue;
        }
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(error(format!("source capability denied: {status}")));
        }
        if !status.is_success() {
            return Err(error(format!("source returned {status}")));
        }
        if response
            .content_length()
            .is_some_and(|length| length > max_bytes)
        {
            return Err(error("source Content-Length exceeds byte cap"));
        }
        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        loop {
            let chunk = tokio::time::timeout_at(deadline, stream.next())
                .await
                .map_err(|_| error("source body timed out"))?;
            match chunk {
                Some(Ok(chunk)) => {
                    if (bytes.len() as u64).saturating_add(chunk.len() as u64) > max_bytes {
                        return Err(error("source body exceeds byte cap"));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Some(Err(cause)) => return Err(error(format!("source body failed: {cause}"))),
                None => break,
            }
        }
        check_live().await?;
        return Ok(bytes);
    }
}

pub(super) fn verify_json(
    bytes: &[u8],
    expected_size: u64,
    expected_sha256: &str,
) -> Result<(u32, u32)> {
    if expected_size == 0 || expected_size > MAX_JSON_BYTES || bytes.len() as u64 != expected_size {
        return Err(error("JSON size mismatch"));
    }
    if expected_sha256.len() != 64
        || !expected_sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        || crate::wire::lowercase_hex(&Sha256::digest(bytes)) != expected_sha256
    {
        return Err(error("JSON SHA-256 mismatch"));
    }
    let document: serde_json::Value = serde_json::from_slice(bytes).map_err(error)?;
    let root_id = document
        .get("rootId")
        .and_then(|value| value.as_str())
        .ok_or_else(|| error("JSON rootId missing"))?;
    let elements = document
        .get("elements")
        .and_then(|value| value.as_array())
        .ok_or_else(|| error("JSON elements missing"))?;
    let root = elements
        .iter()
        .find(|value| value.get("id").and_then(|id| id.as_str()) == Some(root_id))
        .ok_or_else(|| error("JSON root missing"))?;
    let width = root
        .get("w")
        .and_then(|value| value.as_u64())
        .ok_or_else(|| error("JSON root width missing"))?;
    let height = root
        .get("h")
        .and_then(|value| value.as_u64())
        .ok_or_else(|| error("JSON root height missing"))?;
    if !(1..=2048).contains(&width) || !(1..=2048).contains(&height) {
        return Err(error("JSON root dimensions out of range"));
    }
    Ok((width as u32, height as u32))
}

pub(super) fn verify_png(bytes: &[u8], expected_dimensions: (u32, u32)) -> Result<()> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_PNG_BYTES {
        return Err(error("PNG size out of range"));
    }
    let decoder = png::Decoder::new(Cursor::new(bytes));
    let mut reader = decoder.read_info().map_err(error)?;
    let info = reader.info();
    if info.animation_control.is_some() {
        return Err(error("animated PNG is not a wireframe screenshot"));
    }
    if (info.width, info.height) != expected_dimensions {
        return Err(error(format!(
            "PNG dimensions {}x{} differ from JSON {}x{}",
            info.width, info.height, expected_dimensions.0, expected_dimensions.1
        )));
    }
    let buffer_size = reader
        .output_buffer_size()
        .ok_or_else(|| error("PNG output buffer size overflow"))?;
    let mut decoded = vec![0; buffer_size];
    reader.next_frame(&mut decoded).map_err(error)?;
    reader.finish().map_err(error)?;
    Ok(())
}

pub(super) async fn publish(
    root: &crate::safe_remove::PinnedRoot,
    source_project: &str,
    sequence: u32,
    revision: u32,
    json: &[u8],
    png: &[u8],
) -> Result<(PathBuf, PathBuf)> {
    let root = root.clone();
    let source_project = source_project.to_owned();
    let json = json.to_vec();
    let png = png.to_vec();
    crate::blocking::run_blocking(move || {
        crate::agent_paths::validate_project_slug(&source_project).map_err(error)?;
        let parent = PathBuf::from(&source_project).join("wireframe");
        let json_final = parent.join(format!("{sequence}-{revision}.wireframe.json"));
        let png_final = parent.join(format!("{sequence}-{revision}.png"));
        let id = uuid::Uuid::new_v4();
        let json_temp = parent.join(format!(".{sequence}-{revision}.{id}.json.tmp"));
        let png_temp = parent.join(format!(".{sequence}-{revision}.{id}.png.tmp"));
        let result = (|| -> Result<()> {
            root.write_regular_atomic(&json_temp, &json)
                .map_err(error)?;
            root.write_regular_atomic(&png_temp, &png).map_err(error)?;
            root.rename_regular(&json_temp, &json_final)
                .map_err(error)?;
            if let Err(cause) = root.rename_regular(&png_temp, &png_final) {
                let _ = root.remove_regular(&json_final);
                return Err(error(cause));
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = root.remove_regular(&json_temp);
            let _ = root.remove_regular(&png_temp);
        }
        result?;
        Ok((root.path().join(json_final), root.path().join(png_final)))
    })
    .await
    .map_err(error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn png_publish_failure_removes_the_json_file() {
        let repos = tempfile::tempdir().unwrap();
        let agent_dir = repos.path().join("agents/1");
        let bundle_dir = agent_dir.join("unc/wireframe");
        std::fs::create_dir_all(&bundle_dir).unwrap();
        std::fs::create_dir(bundle_dir.join("12-3.png")).unwrap();
        assert!(publish(
            &crate::safe_remove::PinnedRoot::admit(&agent_dir, false).unwrap(),
            "unc",
            12,
            3,
            b"json",
            b"png"
        )
        .await
        .is_err());
        assert!(!bundle_dir.join("12-3.wireframe.json").exists());
        assert_eq!(std::fs::read_dir(&bundle_dir).unwrap().count(), 1);
    }
}
