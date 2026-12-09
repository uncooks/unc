//! Finite-file redaction, HTTP transfer, and engine-owned artifact jobs.
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::{
    future::{BoxFuture, Shared},
    FutureExt,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::redaction::{StreamKey, StreamRedactor};
use crate::safe_remove::PinnedRoot;
use crate::types::AgentId;

#[derive(Default)]
pub(super) struct UploadJobs(Mutex<State>);
/// Upload futures of one artifact, each with the token that cancels it.
type JobHandles = Vec<(CancellationToken, Shared<BoxFuture<'static, ()>>)>;

#[derive(Default)]
struct State {
    closed: HashSet<(AgentId, Uuid)>,
    shutdown: bool,
    jobs: HashMap<(AgentId, Uuid), JobHandles>,
}
impl UploadJobs {
    pub(super) fn register(
        &self,
        agent: AgentId,
        incarnation: Uuid,
        start: impl FnOnce(CancellationToken) -> tokio::task::JoinHandle<()>,
    ) -> Result<(), String> {
        let mut state = self.0.lock().unwrap();
        if state.shutdown || state.closed.contains(&(agent.clone(), incarnation)) {
            return Err("PresentFile: agent has stopped".into());
        }
        let jobs = state.jobs.entry((agent, incarnation)).or_default();
        jobs.retain(|(_, job)| job.peek().is_none());
        let cancel = CancellationToken::new();
        let job = start(cancel.clone());
        jobs.push((
            cancel,
            async move {
                let _ = job.await;
            }
            .boxed()
            .shared(),
        ));
        Ok(())
    }

    pub(super) async fn cancel_agent(&self, agent: &AgentId, incarnation: Uuid) {
        let jobs = {
            let mut state = self.0.lock().unwrap();
            state.closed.insert((agent.clone(), incarnation));
            state
                .jobs
                .get(&(agent.clone(), incarnation))
                .cloned()
                .unwrap_or_default()
        };
        Self::join(jobs).await;
    }

    pub(super) async fn shutdown(&self) {
        let jobs = {
            let mut state = self.0.lock().unwrap();
            state.shutdown = true;
            state
                .jobs
                .values()
                .flat_map(|jobs| jobs.iter().cloned())
                .collect()
        };
        Self::join(jobs).await;
    }

    async fn join(jobs: Vec<(CancellationToken, Shared<BoxFuture<'static, ()>>)>) {
        for (cancel, _) in &jobs {
            cancel.cancel();
        }
        for (_, job) in jobs {
            job.await;
        }
    }
}

pub(super) fn upload_budget(size: u64) -> Duration {
    Duration::from_secs(30 + size.saturating_mul(2).div_ceil(5 * 1024 * 1024).min(570))
}

pub(super) async fn upload(
    source: std::fs::File,
    staging_root: PinnedRoot,
    url: &str,
    filename: &str,
    mime: &str,
    max_bytes: u64,
) -> Result<(), String> {
    let url = crate::agent_files::validate_download_url(url).map_err(|e| e.to_string())?;
    let mut source = tokio::fs::File::from_std(source);
    let staging = staging_root
        .staging_file()
        .map_err(|e| format!("staging: {e}"))?;
    let mut staging = tokio::fs::File::from_std(staging);
    let mut redactor = StreamRedactor::new();
    let key = StreamKey::new("artifact", "upload", "file");
    let mut buffer = vec![0; 64 * 1024];
    let mut read = 0u64;
    let mut written = 0u64;
    loop {
        let count = source
            .read(&mut buffer)
            .await
            .map_err(|e| format!("read: {e}"))?;
        if count == 0 {
            break;
        }
        read = read
            .checked_add(count as u64)
            .filter(|n| *n <= max_bytes)
            .ok_or("file exceeds maxBytes")?;
        let bytes = redactor.push(&key, &buffer[..count], std::time::Instant::now());
        write_bounded(&mut staging, &bytes, &mut written, max_bytes).await?;
    }
    write_bounded(
        &mut staging,
        &redactor.finish(&key),
        &mut written,
        max_bytes,
    )
    .await?;
    staging.flush().await.map_err(|e| format!("flush: {e}"))?;
    let len = staging
        .metadata()
        .await
        .map_err(|e| format!("stat staging: {e}"))?
        .len();
    if len > max_bytes {
        return Err("staged file exceeds maxBytes".into());
    }
    staging.rewind().await.map_err(|e| format!("rewind: {e}"))?;
    crate::agent_files::post_exact_file(url, staging, len, filename, mime).await
}

async fn write_bounded(
    file: &mut tokio::fs::File,
    bytes: &[u8],
    written: &mut u64,
    cap: u64,
) -> Result<(), String> {
    *written = written
        .checked_add(bytes.len() as u64)
        .filter(|n| *n <= cap)
        .ok_or("redacted file exceeds maxBytes")?;
    file.write_all(bytes)
        .await
        .map_err(|e| format!("write staging: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Bytes,
        http::{HeaderMap, StatusCode},
        routing::post,
        Router,
    };

    #[test]
    fn size_scaled_budget() {
        assert_eq!(upload_budget(50 * 1024 * 1024).as_secs(), 50);
        assert_eq!(upload_budget(u64::MAX).as_secs(), 600);
    }

    #[tokio::test]
    async fn streams_multiple_chunks_redacted_with_exact_length_and_reports_http_failure() {
        // Exercise many 64 KiB reads and 16 KiB redaction scans without a large fixture.
        const PAYLOAD_SIZE: usize = 2 * 1024 * 1024;
        let secret = b"artifact-upload-test-super-secret";
        crate::redaction::register(secret).unwrap();
        let received = std::sync::Arc::new(Mutex::new(None));
        let captured = received.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/upload", listener.local_addr().unwrap());
        let router = Router::new()
            .route(
                "/upload",
                post(move |headers: HeaderMap, body: Bytes| async move {
                    assert_eq!(
                        headers["content-length"]
                            .to_str()
                            .unwrap()
                            .parse::<usize>()
                            .unwrap(),
                        body.len()
                    );
                    assert_eq!(headers["x-unc-filename"], "large.txt");
                    assert_eq!(headers["x-unc-mime-type"], "text/plain");
                    assert!(!body.windows(secret.len()).any(|w| w == secret));
                    assert!(body.windows(10).any(|w| w == b"[redacted]"));
                    *captured.lock().unwrap() = Some(body.len());
                    StatusCode::CREATED
                }),
            )
            .route(
                "/failure",
                post(|_: Bytes| async { StatusCode::INTERNAL_SERVER_ERROR }),
            )
            .layer(axum::extract::DefaultBodyLimit::max(PAYLOAD_SIZE + 1024));
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(dir.path(), false).unwrap();
        let mut source = root.staging_file().unwrap();
        use std::io::{Seek, Write};
        source.write_all(&vec![b'x'; PAYLOAD_SIZE]).unwrap();
        source.write_all(secret).unwrap();
        source.rewind().unwrap();
        let cap = (PAYLOAD_SIZE + 1024) as u64;
        upload(
            source.try_clone().unwrap(),
            root.clone(),
            &url,
            "large.txt",
            "text/plain",
            cap,
        )
        .await
        .unwrap();
        assert!(received.lock().unwrap().unwrap() >= PAYLOAD_SIZE);
        source.rewind().unwrap();
        assert!(upload(
            source.try_clone().unwrap(),
            root.clone(),
            &url.replace("upload", "failure"),
            "large.txt",
            "text/plain",
            cap
        )
        .await
        .unwrap_err()
        .contains("500"));
        source.rewind().unwrap();
        assert!(upload(source, root, &url, "large.txt", "text/plain", 1)
            .await
            .unwrap_err()
            .contains("maxBytes"));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        server.abort();
    }

    #[tokio::test]
    async fn cancellation_joins_and_closes_incarnation() {
        let jobs = std::sync::Arc::new(UploadJobs::default());
        let agent = AgentId("upload-agent".into());
        let incarnation = Uuid::new_v4();
        let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done = finished.clone();
        jobs.register(agent.clone(), incarnation, move |cancel| {
            tokio::spawn(async move {
                cancel.cancelled().await;
                done.store(true, std::sync::atomic::Ordering::SeqCst);
            })
        })
        .unwrap();
        tokio::join!(jobs.cancel_agent(&agent, incarnation), jobs.shutdown());
        assert!(finished.load(std::sync::atomic::Ordering::SeqCst));
        assert!(jobs
            .register(agent, incarnation, |_| panic!("closed registry"))
            .is_err());
    }
}
