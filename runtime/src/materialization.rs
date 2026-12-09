//! Runtime-only MCP result materialization, fenced to one launch.

use std::collections::{HashMap, HashSet};
use std::io::{Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use tokio::sync::Mutex;

use crate::agent_files::{
    download_referenced_into, upload_destination, validate_download_url, validate_file_batch,
    MAX_FILE_BYTES,
};
use crate::agent_paths::{validate_relative_agent_path, write_agent_file_atomic};
use crate::safe_remove::PinnedRoot;
use crate::types::{Result, RuntimeError};

pub const META_KEY: &str = "unc/runtime-materialization";
pub const RESPONSE_BYTE_LIMIT: usize = 64 * 1024 * 1024;
const PREPARATION_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_UPLOAD_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_SEGMENTS: usize = 10_000;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Execution {
    pub agent_id: u64,
    pub execution_generation: u64,
    pub spawn_incarnation_id: uuid::Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    upload_id: String,
    filename: String,
    url: String,
    size_bytes: u64,
    project_slug: String,
    task_number: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct File {
    relative_path: String,
    content: Vec<FileSegment>,
}

// Option<True> accepts an absent field or true, and rejects false/null.
#[derive(Debug, Deserialize)]
#[serde(try_from = "bool")]
struct True;
impl TryFrom<bool> for True {
    type Error = &'static str;
    fn try_from(value: bool) -> std::result::Result<Self, Self::Error> {
        if value {
            Ok(Self)
        } else {
            Err("json must be true when present")
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "t", deny_unknown_fields)]
enum FileSegment {
    #[serde(rename = "text")]
    Text { value: String },
    #[serde(rename = "upload")]
    Upload {
        #[serde(rename = "uploadId")]
        upload_id: String,
        #[serde(default, deserialize_with = "optional_true")]
        json: Option<True>,
    },
}
#[derive(Debug, Deserialize)]
#[serde(tag = "t", deny_unknown_fields)]
enum TextSegment {
    #[serde(rename = "text")]
    Text { value: String },
    #[serde(rename = "upload")]
    Upload {
        #[serde(rename = "uploadId")]
        upload_id: String,
        #[serde(default, deserialize_with = "optional_true")]
        json: Option<True>,
    },
    #[serde(rename = "file")]
    File {
        index: usize,
        #[serde(default, deserialize_with = "optional_true")]
        json: Option<True>,
    },
}
fn optional_true<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<True>, D::Error> {
    True::deserialize(d).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Descriptor {
    v: u8,
    execution: Execution,
    uploads: Vec<Upload>,
    files: Vec<File>,
    text: Vec<TextSegment>,
}

#[derive(Default, Debug)]
struct GateState {
    retired: bool,
}

#[derive(Clone, Debug)]
pub struct MaterializationContext {
    pub execution: Execution,
    pub root: PinnedRoot,
    private_root: PinnedRoot,
    pub(crate) created_private_root: bool,
    gate: Arc<Mutex<GateState>>,
}

fn refuse(message: impl Into<String>) -> RuntimeError {
    RuntimeError::Other(message.into())
}

impl MaterializationContext {
    pub fn new(execution: Execution, root: PinnedRoot, private_root: PinnedRoot) -> Self {
        Self {
            execution,
            root,
            private_root,
            created_private_root: false,
            gate: Arc::new(Mutex::new(GateState::default())),
        }
    }
    pub(crate) fn with_created_private_root(mut self, created: bool) -> Self {
        self.created_private_root = created;
        self
    }

    /// Completes after every publication already admitted by this launch.
    pub async fn retire(&self) {
        self.gate.lock().await.retired = true;
    }

    async fn prepare(&self, descriptor: Descriptor) -> Result<Prepared> {
        let context = self.clone();
        let mut prepared =
            crate::blocking::run_blocking(move || context.validate_and_render(descriptor))
                .await
                .map_err(|e| refuse(format!("materialization preparation failed: {e}")))??;
        for upload in &prepared.uploads {
            let root = self.private_root.clone();
            let staged = crate::blocking::run_blocking(move || {
                tempfile::Builder::new()
                    .prefix("mcp-download-")
                    .tempfile_in(root.descriptor_path())
                    .map(|file| StagedUpload { file, _root: root })
            })
            .await
            .map_err(|e| refuse(format!("upload staging failed: {e}")))??;
            let mut writer = tokio::fs::File::from_std(staged.file.as_file().try_clone()?);
            download_referenced_into(
                "MCP materialization",
                &upload.spec.upload_id,
                &upload.spec.url,
                upload.spec.size_bytes,
                PREPARATION_TIMEOUT,
                &mut writer,
            )
            .await?;
            // flush() in the downloader completes buffered writes before publication.
            drop(writer);
            prepared.staged.push(staged);
        }
        Ok(prepared)
    }

    async fn materialize(&self, descriptor: Descriptor) -> Result<String> {
        let prepared = tokio::time::timeout(PREPARATION_TIMEOUT, self.prepare(descriptor))
            .await
            .map_err(|_| refuse("materialization preparation timed out"))??;
        let guard = self.gate.clone().lock_owned().await;
        if guard.retired {
            return Err(refuse("materialization launch is retired"));
        }
        let root = self.root.clone();
        crate::blocking::run_blocking(move || {
            // The closure retains retirement exclusion even if its caller is cancelled.
            let _guard = guard;
            publish(&root, prepared)
        })
        .await
        .map_err(|e| refuse(format!("materialization publication failed: {e}")))?
    }

    fn validate_and_render(&self, descriptor: Descriptor) -> Result<Prepared> {
        if descriptor.v != 1
            || descriptor.execution != self.execution
            || descriptor.execution.agent_id > MAX_SAFE_INTEGER
            || descriptor.execution.execution_generation > MAX_SAFE_INTEGER
        {
            return Err(refuse("materialization execution/version mismatch"));
        }
        if descriptor.files.len() > 32 || descriptor.uploads.len() > 100 {
            return Err(refuse("materialization file/upload count exceeds limit"));
        }
        let segment_count = descriptor
            .files
            .iter()
            .try_fold(descriptor.text.len(), |n, f| n.checked_add(f.content.len()))
            .ok_or_else(|| refuse("materialization segment count overflow"))?;
        if segment_count > MAX_SEGMENTS {
            return Err(refuse("materialization segment count exceeds limit"));
        }
        let mut total_upload = 0u64;
        let mut destinations = HashSet::new();
        let mut paths_by_upload = HashMap::new();
        let mut uploads = Vec::new();
        for spec in descriptor.uploads {
            if spec.size_bytes > MAX_SAFE_INTEGER || spec.task_number > MAX_SAFE_INTEGER {
                return Err(refuse("upload integer exceeds safe range"));
            }
            total_upload = total_upload
                .checked_add(spec.size_bytes)
                .filter(|n| *n <= MAX_UPLOAD_BYTES)
                .ok_or_else(|| refuse("materialization uploads exceed 1 GiB"))?;
            validate_download_url(&spec.url)?;
            let relative = upload_destination(
                &spec.project_slug,
                spec.task_number,
                &spec.upload_id,
                &spec.filename,
            )?;
            if paths_by_upload
                .insert(
                    spec.upload_id.clone(),
                    self.root
                        .path()
                        .join(&relative)
                        .to_string_lossy()
                        .into_owned(),
                )
                .is_some()
            {
                return Err(refuse("duplicate upload id"));
            }
            insert_destination(&mut destinations, relative.clone())?;
            uploads.push(PreparedUpload { spec, relative });
        }
        let mut file_paths = Vec::new();
        for file in &descriptor.files {
            let relative = validate_relative_agent_path(&file.relative_path)?;
            insert_destination(&mut destinations, relative.clone())?;
            file_paths.push(
                self.root
                    .path()
                    .join(relative)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        let mut files = Vec::new();
        for file in descriptor.files {
            let mut text = String::new();
            for segment in file.content {
                match segment {
                    FileSegment::Text { value } => append(&mut text, &value, false)?,
                    FileSegment::Upload { upload_id, json } => append(
                        &mut text,
                        upload_path(&paths_by_upload, &upload_id)?,
                        json.is_some(),
                    )?,
                }
            }
            files.push((file.relative_path, text));
        }
        validate_file_batch(
            files.iter().map(|(path, text)| (path.as_str(), text.len())),
            32,
        )?;
        let mut text = String::new();
        for segment in descriptor.text {
            match segment {
                TextSegment::Text { value } => append(&mut text, &value, false)?,
                TextSegment::Upload { upload_id, json } => append(
                    &mut text,
                    upload_path(&paths_by_upload, &upload_id)?,
                    json.is_some(),
                )?,
                TextSegment::File { index, json } => append(
                    &mut text,
                    file_paths
                        .get(index)
                        .ok_or_else(|| refuse("invalid materialization file index"))?,
                    json.is_some(),
                )?,
            }
        }
        Ok(Prepared {
            uploads,
            staged: Vec::new(),
            files,
            text,
        })
    }
}

fn insert_destination(destinations: &mut HashSet<PathBuf>, path: PathBuf) -> Result<()> {
    if destinations
        .iter()
        .any(|other| other.starts_with(&path) || path.starts_with(other))
    {
        return Err(refuse(
            "duplicate or ancestor-colliding materialization destination",
        ));
    }
    destinations.insert(path);
    Ok(())
}
fn upload_path<'a>(paths: &'a HashMap<String, String>, id: &str) -> Result<&'a str> {
    paths
        .get(id)
        .map(String::as_str)
        .ok_or_else(|| refuse("unknown materialization upload id"))
}
fn append(text: &mut String, part: &str, json: bool) -> Result<()> {
    if part.len() > MAX_FILE_BYTES {
        return Err(refuse("rendered materialization exceeds 1 MiB"));
    }
    let escaped;
    let part = if json {
        escaped = serde_json::to_string(part).map_err(|e| refuse(e.to_string()))?;
        &escaped[1..escaped.len() - 1]
    } else {
        part
    };
    if text
        .len()
        .checked_add(part.len())
        .is_none_or(|size| size > MAX_FILE_BYTES)
    {
        return Err(refuse("rendered materialization exceeds 1 MiB"));
    }
    text.push_str(part);
    Ok(())
}
struct StagedUpload {
    // Drop the file before its descriptor-relative cleanup root.
    file: tempfile::NamedTempFile,
    _root: PinnedRoot,
}
struct PreparedUpload {
    spec: Upload,
    relative: PathBuf,
}
struct Prepared {
    uploads: Vec<PreparedUpload>,
    staged: Vec<StagedUpload>,
    files: Vec<(String, String)>,
    text: String,
}
fn publish(root: &PinnedRoot, mut prepared: Prepared) -> Result<String> {
    // Refuse every pre-existing conflict before the first write, so a later
    // destination cannot fail after earlier files were replaced.
    for upload in &prepared.uploads {
        root.check_regular_destination(&upload.relative)?;
    }
    for (path, _) in &prepared.files {
        root.check_regular_destination(&validate_relative_agent_path(path)?)?;
    }
    for (upload, staged) in prepared.uploads.iter().zip(&mut prepared.staged) {
        staged.file.as_file_mut().seek(SeekFrom::Start(0))?;
        root.write_regular_atomic_from_reader(&upload.relative, staged.file.as_file_mut())?;
    }
    for (path, text) in &prepared.files {
        write_agent_file_atomic(root, path, text.as_bytes())?;
    }
    Ok(prepared.text)
}

/// Preserve bytes for responses without our private descriptor.
pub async fn process_response(
    context: Option<&MaterializationContext>,
    bytes: Vec<u8>,
) -> Result<Vec<u8>> {
    let mut envelope: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => return Ok(bytes),
    };
    let Some(descriptor) = envelope
        .pointer("/result/_meta")
        .and_then(|m| m.get(META_KEY))
        .cloned()
    else {
        return Ok(bytes);
    };
    if envelope.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || envelope.get("id").is_none()
        || envelope.get("error").is_some()
        || !valid_tool_result(&envelope["result"])
    {
        return Err(refuse("invalid materialization tools/call result"));
    }
    let descriptor: Descriptor = serde_json::from_value(descriptor)
        .map_err(|e| refuse(format!("invalid materialization descriptor: {e}")))?;
    let context = context.ok_or_else(|| refuse("materialization context unavailable"))?;
    let text = context.materialize(descriptor).await?;
    envelope["result"]["content"] = serde_json::json!([{ "type": "text", "text": text }]);
    envelope["result"]["_meta"]
        .as_object_mut()
        .unwrap()
        .remove(META_KEY);
    serde_json::to_vec(&envelope).map_err(|e| refuse(e.to_string()))
}
fn valid_tool_result(result: &Value) -> bool {
    (result.get("isError").is_none() || result.get("isError") == Some(&Value::Bool(false)))
        && result
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|content| {
                content
                    .iter()
                    .all(|item| match item.get("type").and_then(Value::as_str) {
                        Some("text") => item.get("text").is_some_and(Value::is_string),
                        Some("image" | "audio") => {
                            item.get("data").is_some_and(Value::is_string)
                                && item.get("mimeType").is_some_and(Value::is_string)
                        }
                        Some("resource") => item.get("resource").is_some_and(Value::is_object),
                        Some("resource_link") => {
                            item.get("uri").is_some_and(Value::is_string)
                                && item.get("name").is_some_and(Value::is_string)
                        }
                        _ => false,
                    })
            })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn context() -> (tempfile::TempDir, MaterializationContext) {
        let dir = tempfile::tempdir().unwrap();
        let root = PinnedRoot::admit(&dir.path().join("agents/7"), true).unwrap();
        let private = PinnedRoot::admit(&dir.path().join("runtime/7"), true).unwrap();
        let context = MaterializationContext::new(
            Execution {
                agent_id: 7,
                execution_generation: 3,
                spawn_incarnation_id: uuid::Uuid::new_v4(),
            },
            root,
            private,
        );
        (dir, context)
    }
    fn descriptor(context: &MaterializationContext) -> Value {
        json!({"v":1,"execution":{"agentId":context.execution.agent_id,"executionGeneration":context.execution.execution_generation,"spawnIncarnationId":context.execution.spawn_incarnation_id},"uploads":[],"files":[{"relativePath":"unc/todo/1/2.md","content":[{"t":"text","value":"body"}]}],"text":[{"t":"text","value":"Read "},{"t":"file","index":0}]})
    }
    fn envelope(descriptor: Value) -> Vec<u8> {
        serde_json::to_vec(&json!({"jsonrpc":"2.0","id":42,"result":{"isError":false,"content":[{"type":"text","text":"body"}],"_meta":{META_KEY:descriptor,"other":{"keep":true}}}})).unwrap()
    }
    #[tokio::test]
    async fn passthrough_and_render_preserve_unrelated_metadata() {
        let (_dir, context) = context();
        let plain = b"{ \"jsonrpc\": \"2.0\", \"id\": 42, \"result\": {\"content\":[]} }".to_vec();
        assert_eq!(process_response(None, plain.clone()).await.unwrap(), plain);
        let bytes = process_response(Some(&context), envelope(descriptor(&context)))
            .await
            .unwrap();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result["id"], 42);
        assert_eq!(result["result"]["_meta"]["other"]["keep"], true);
        assert!(result["result"]["_meta"].get(META_KEY).is_none());
        assert_eq!(
            result["result"]["content"][0]["text"],
            format!(
                "Read {}",
                context.root.path().join("unc/todo/1/2.md").display()
            )
        );
        assert_eq!(
            std::fs::read(context.root.path().join("unc/todo/1/2.md")).unwrap(),
            b"body"
        );
    }
    #[tokio::test]
    async fn json_paths_render_inside_json_text() {
        let (_dir, context) = context();
        let mut descriptor = descriptor(&context);
        descriptor["files"][0]["relativePath"] = json!("unc/quote-\"-非.md");
        descriptor["text"] = json!([{"t":"text","value":"{\"path\":\""},{"t":"file","index":0,"json":true},{"t":"text","value":"\"}"}]);
        let result: Value = serde_json::from_slice(
            &process_response(Some(&context), envelope(descriptor))
                .await
                .unwrap(),
        )
        .unwrap();
        let rendered: Value =
            serde_json::from_str(result["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(
            rendered["path"],
            context
                .root
                .path()
                .join("unc/quote-\"-非.md")
                .to_str()
                .unwrap()
        );
    }
    #[tokio::test]
    async fn validation_refuses_before_any_publication() {
        let (_dir, context) = context();
        let base = descriptor(&context);
        let cases = [
            ("/v", json!(2)),
            ("/execution/agentId", json!(8)),
            ("/execution/executionGeneration", json!(2)),
            ("/execution/spawnIncarnationId", json!(uuid::Uuid::new_v4())),
            ("/execution/extra", json!(true)),
            ("/files/0/relativePath", json!("../out")),
            ("/files/0/content", json!([{"t":"file","index":0}])),
            (
                "/files/0/content",
                json!([{"t":"text","value":"x".repeat(MAX_FILE_BYTES + 1)}]),
            ),
            (
                "/files/0/content",
                json!([{"t":"upload","uploadId":"missing"}]),
            ),
            ("/text", json!([{"t":"file","index":1}])),
            ("/text", json!([{"t":"file","index":-1}])),
            ("/text", json!([{"t":"file","index":0,"json":false}])),
            ("/text", json!([{"t":"file","index":0,"json":null}])),
            ("/text", json!([{"t":"text","value":"x","extra":1}])),
            (
                "/text",
                json!(vec![json!({"t":"text","value":""}); MAX_SEGMENTS + 1]),
            ),
            (
                "/text",
                json!([{"t":"text","value":"x".repeat(MAX_FILE_BYTES)},{"t":"text","value":"x"}]),
            ),
            (
                "/files",
                json!(vec![json!({"relativePath":"x","content":[]}); 33]),
            ),
            (
                "/files",
                json!([{"relativePath":"x","content":[]},{"relativePath":"x/a","content":[]}]),
            ),
            (
                "/files",
                json!([{"relativePath":"x","content":[]},{"relativePath":"x","content":[]}]),
            ),
        ];
        for (pointer, replacement) in cases {
            let mut value = base.clone();
            if pointer == "/execution/extra" {
                value["execution"]["extra"] = replacement;
            } else {
                *value.pointer_mut(pointer).unwrap() = replacement;
            }
            assert!(
                process_response(Some(&context), envelope(value))
                    .await
                    .is_err(),
                "accepted {pointer}"
            );
            assert!(
                !context.root.path().join("unc").exists(),
                "wrote before validating {pointer}"
            );
        }
        let mut value: Value = serde_json::from_slice(&envelope(base.clone())).unwrap();
        value["result"]["isError"] = json!(true);
        assert!(
            process_response(Some(&context), serde_json::to_vec(&value).unwrap())
                .await
                .is_err()
        );
        assert!(process_response(None, envelope(base)).await.is_err());
    }

    #[tokio::test]
    async fn a_conflicting_later_destination_refuses_before_any_write() {
        let (_dir, context) = context();
        let mut value = descriptor(&context);
        value["files"] = json!([
            {"relativePath":"unc/task/1/content.md","content":[{"t":"text","value":"new"}]},
            {"relativePath":"unc/task/1/brief.md","content":[{"t":"text","value":"new"}]}
        ]);
        let content = context.root.path().join("unc/task/1/content.md");
        std::fs::create_dir_all(context.root.path().join("unc/task/1/brief.md")).unwrap();
        assert!(process_response(Some(&context), envelope(value.clone()))
            .await
            .is_err());
        assert!(!content.exists(), "created the first file before refusing");
        std::fs::write(&content, b"old").unwrap();
        assert!(process_response(Some(&context), envelope(value))
            .await
            .is_err());
        assert_eq!(std::fs::read(&content).unwrap(), b"old");
    }

    async fn upload_server() -> (
        String,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use axum::{routing::get, Router};
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = count.clone();
        let app = Router::new().route(
            "/upload",
            get(move || {
                let seen = seen.clone();
                async move {
                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    b"upload bytes".as_slice()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/upload", listener.local_addr().unwrap());
        (
            url,
            count,
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }),
        )
    }
    fn upload(url: &str) -> Value {
        json!({"uploadId":"u1","filename":"quote-\"-非.txt","url":url,"sizeBytes":12,"projectSlug":"linked","taskNumber":2})
    }
    #[tokio::test]
    async fn downloads_each_time_rewrites_and_cleans_private_staging() {
        let (_dir, context) = context();
        let (url, count, server) = upload_server().await;
        let mut descriptor = descriptor(&context);
        descriptor["uploads"] = json!([upload(&url)]);
        descriptor["files"][0]["content"] =
            json!([{"t":"text","value":"file://"},{"t":"upload","uploadId":"u1"}]);
        descriptor["text"] = json!([{"t":"text","value":"\""},{"t":"upload","uploadId":"u1","json":true},{"t":"text","value":"\""}]);
        let destination = context
            .root
            .path()
            .join("linked/upload/2/u1/quote-\"-非.txt");
        for _ in 0..2 {
            let bytes = process_response(Some(&context), envelope(descriptor.clone()))
                .await
                .unwrap();
            let result: Value = serde_json::from_slice(&bytes).unwrap();
            let rendered: String =
                serde_json::from_str(result["result"]["content"][0]["text"].as_str().unwrap())
                    .unwrap();
            assert_eq!(rendered, destination.to_str().unwrap());
            assert_eq!(std::fs::read(&destination).unwrap(), b"upload bytes");
            assert_eq!(
                std::fs::read_to_string(context.root.path().join("unc/todo/1/2.md")).unwrap(),
                format!("file://{}", destination.display())
            );
            assert_eq!(
                std::fs::read_dir(context.private_root.path())
                    .unwrap()
                    .count(),
                0
            );
            std::fs::write(&destination, b"agent edited").unwrap();
        }
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 2);
        server.abort();
    }
    #[tokio::test]
    async fn upload_validation_and_collisions_refuse_before_network() {
        let (_dir, context) = context();
        let (url, count, server) = upload_server().await;
        for (key, value) in [
            ("uploadId", json!("..")),
            ("filename", json!("../x")),
            ("projectSlug", json!("/outside")),
            ("taskNumber", json!(0)),
            ("taskNumber", json!(MAX_SAFE_INTEGER + 1)),
            ("sizeBytes", json!(MAX_UPLOAD_BYTES + 1)),
            ("sizeBytes", json!(-1)),
            ("sizeBytes", json!(1.5)),
            ("url", json!("file:///etc/passwd")),
        ] {
            let mut descriptor = descriptor(&context);
            let mut upload = upload(&url);
            upload[key] = value;
            descriptor["uploads"] = json!([upload]);
            assert!(
                process_response(Some(&context), envelope(descriptor))
                    .await
                    .is_err(),
                "accepted {key}"
            );
        }
        for uploads in [
            json!([upload(&url), upload(&url)]),
            json!(vec![upload(&url); 101]),
        ] {
            let mut descriptor = descriptor(&context);
            descriptor["uploads"] = uploads;
            assert!(process_response(Some(&context), envelope(descriptor))
                .await
                .is_err());
        }
        for path in [
            "linked/upload/2/u1/quote-\"-非.txt",
            "linked/upload/2/u1",
            "linked/upload/2/u1/quote-\"-非.txt/child",
        ] {
            let mut descriptor = descriptor(&context);
            descriptor["uploads"] = json!([upload(&url)]);
            descriptor["files"][0]["relativePath"] = json!(path);
            assert!(process_response(Some(&context), envelope(descriptor))
                .await
                .is_err());
        }
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(std::fs::read_dir(context.root.path()).unwrap().count(), 0);
        server.abort();
    }
    #[tokio::test]
    async fn upload_size_failure_cleans_staging_and_publishes_nothing() {
        let (_dir, context) = context();
        let (url, _, server) = upload_server().await;
        let mut descriptor = descriptor(&context);
        let mut entry = upload(&url);
        entry["sizeBytes"] = json!(11);
        descriptor["uploads"] = json!([entry]);
        assert!(process_response(Some(&context), envelope(descriptor))
            .await
            .is_err());
        assert_eq!(
            std::fs::read_dir(context.private_root.path())
                .unwrap()
                .count(),
            0
        );
        assert_eq!(std::fs::read_dir(context.root.path()).unwrap().count(), 0);
        server.abort();
    }
    #[tokio::test]
    async fn retired_gate_refuses_new_publication() {
        let (_dir, context) = context();
        context.retire().await;
        assert!(
            process_response(Some(&context), envelope(descriptor(&context)))
                .await
                .unwrap_err()
                .to_string()
                .contains("retired")
        );
        assert_eq!(std::fs::read_dir(context.root.path()).unwrap().count(), 0);
    }
    #[tokio::test]
    async fn retirement_waits_for_owned_blocking_publication_even_after_caller_cancel() {
        let (_dir, context) = context();
        let guard = context.gate.clone().lock_owned().await;
        let root = context.root.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let job = tokio::spawn(async move {
            crate::blocking::run_blocking(move || {
                let _guard = guard;
                started_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                write_agent_file_atomic(&root, "published", b"complete").unwrap();
            })
            .await
            .unwrap();
        });
        started_rx.await.unwrap();
        job.abort();
        let retiring = {
            let context = context.clone();
            tokio::spawn(async move { context.retire().await })
        };
        tokio::task::yield_now().await;
        assert!(!retiring.is_finished());
        release_tx.send(()).unwrap();
        retiring.await.unwrap();
        assert_eq!(
            std::fs::read(context.root.path().join("published")).unwrap(),
            b"complete"
        );
        assert!(context.gate.lock().await.retired);
    }
}
