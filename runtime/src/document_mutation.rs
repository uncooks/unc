use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub const DOCUMENT_INVOCATION_HEADER: &str = "x-unc-doc-invocation-id";
pub const DOCUMENT_CLIENT_HEADER: &str = "x-unc-client";
pub const DOCUMENT_CLIENT_NAME: &str = "doc";
pub const PENDING_MUTATION_FILE: &str = ".doc-pending-mutation.json";
pub const MUTATION_LOCK_FILE: &str = ".doc-mutation.lock";

#[derive(Debug, thiserror::Error)]
pub enum PendingMutationError {
    #[error("document working directory must be an absolute path")]
    RelativeWorkingDirectory,
    #[error("document working directory is not a directory: {0}")]
    InvalidWorkingDirectory(PathBuf),
    #[error("another doc mutation is already in progress")]
    Busy,
    #[error("document mutation state error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid pending document mutation: {0}")]
    InvalidPending(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NormalizedDocumentMutationRequest {
    pub path: String,
    pub tool: String,
    pub arguments: Value,
}

impl NormalizedDocumentMutationRequest {
    pub fn new(path: impl Into<String>, tool: impl Into<String>, arguments: Value) -> Self {
        Self {
            path: path.into(),
            tool: tool.into(),
            arguments: normalize_json(arguments),
        }
    }

    pub fn is_supported_tool(&self) -> bool {
        matches!(self.tool.as_str(), "create_document" | "update_document")
    }

    pub fn fingerprint(&self) -> [u8; 32] {
        let bytes = serde_json::to_vec(self)
            .expect("normalized document mutation request must always serialize");
        Sha256::digest(bytes).into()
    }

    pub fn fingerprint_hex(&self) -> String {
        self.fingerprint()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PendingDocumentMutation {
    pub version: u8,
    pub invocation_id: uuid::Uuid,
    pub request_sha256: String,
    pub request: NormalizedDocumentMutationRequest,
}

impl PendingDocumentMutation {
    fn new(request: NormalizedDocumentMutationRequest) -> Self {
        let request_sha256 = request.fingerprint_hex();
        Self {
            version: 1,
            invocation_id: uuid::Uuid::new_v4(),
            request_sha256,
            request,
        }
    }

    fn validate(self) -> Result<Self, PendingMutationError> {
        if self.version != 1 {
            return Err(PendingMutationError::InvalidPending(format!(
                "unsupported version {}",
                self.version
            )));
        }
        if !self.request.is_supported_tool() {
            return Err(PendingMutationError::InvalidPending(
                "tool must be create_document or update_document".to_string(),
            ));
        }
        let expected = self.request.fingerprint_hex();
        if self.request_sha256 != expected {
            return Err(PendingMutationError::InvalidPending(
                "request SHA-256 does not match the saved request".to_string(),
            ));
        }
        Ok(self)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PreparedDocumentMutation {
    pub envelope: PendingDocumentMutation,
    /// True when a saved request takes precedence over the request supplied to
    /// [`PendingMutationLock::prepare`]. The caller must dispatch the envelope's
    /// request, not the newly supplied one.
    pub replaying: bool,
}

/// Exclusive access to one agent's pending document mutation.
///
/// Keep this value alive until response handling finishes. Dropping it releases
/// the nonblocking OS lock. Call [`Self::complete`] only after a conclusive MCP
/// response; dropping it after a transport ambiguity retains the pending file.
#[derive(Debug)]
pub struct PendingMutationLock {
    working_dir: PathBuf,
    pending_path: PathBuf,
    _lock_file: File,
}

impl Drop for PendingMutationLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self._lock_file);
    }
}

impl PendingMutationLock {
    pub fn acquire(working_dir: &Path) -> Result<Self, PendingMutationError> {
        if !working_dir.is_absolute() {
            return Err(PendingMutationError::RelativeWorkingDirectory);
        }
        let metadata = std::fs::symlink_metadata(working_dir)?;
        if !metadata.file_type().is_dir() {
            return Err(PendingMutationError::InvalidWorkingDirectory(
                working_dir.to_path_buf(),
            ));
        }

        let lock_path = working_dir.join(MUTATION_LOCK_FILE);
        let lock_file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&lock_path)?;
        lock_file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        match lock_file.try_lock_exclusive() {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                return Err(PendingMutationError::Busy)
            }
            Err(error) => return Err(PendingMutationError::Io(error)),
        }

        Ok(Self {
            working_dir: working_dir.to_path_buf(),
            pending_path: working_dir.join(PENDING_MUTATION_FILE),
            _lock_file: lock_file,
        })
    }

    /// Load the saved mutation if one exists. A saved mutation always wins,
    /// even when `requested` contains different bytes.
    pub fn prepare(
        &self,
        requested: NormalizedDocumentMutationRequest,
    ) -> Result<PreparedDocumentMutation, PendingMutationError> {
        if !requested.is_supported_tool() {
            return Err(PendingMutationError::InvalidPending(
                "tool must be create_document or update_document".to_string(),
            ));
        }
        if let Some(envelope) = self.load()? {
            return Ok(PreparedDocumentMutation {
                envelope,
                replaying: true,
            });
        }

        let envelope = PendingDocumentMutation::new(requested);
        let serialized = serde_json::to_vec(&envelope).map_err(|error| {
            PendingMutationError::InvalidPending(format!("cannot serialize request: {error}"))
        })?;
        atomic_write_private(&self.working_dir, &self.pending_path, &serialized)?;
        Ok(PreparedDocumentMutation {
            envelope,
            replaying: false,
        })
    }

    pub fn load(&self) -> Result<Option<PendingDocumentMutation>, PendingMutationError> {
        let metadata = match std::fs::symlink_metadata(&self.pending_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(PendingMutationError::Io(error)),
        };
        if !metadata.file_type().is_file() {
            return Err(PendingMutationError::InvalidPending(format!(
                "{} is not a regular file",
                self.pending_path.display()
            )));
        }
        std::fs::set_permissions(&self.pending_path, std::fs::Permissions::from_mode(0o600))?;
        let mut bytes = Vec::new();
        File::open(&self.pending_path)?.read_to_end(&mut bytes)?;
        let envelope: PendingDocumentMutation =
            serde_json::from_slice(&bytes).map_err(|error| {
                PendingMutationError::InvalidPending(format!("state is not valid JSON: {error}"))
            })?;
        envelope.validate().map(Some)
    }

    /// Remove a conclusive request's envelope. The exact identity and hash must
    /// still match, so a caller cannot clear a request it did not dispatch.
    pub fn complete(
        &self,
        completed: &PendingDocumentMutation,
    ) -> Result<(), PendingMutationError> {
        let saved = self.load()?.ok_or_else(|| {
            PendingMutationError::InvalidPending("pending state is missing".to_string())
        })?;
        if saved.invocation_id != completed.invocation_id
            || saved.request_sha256 != completed.request_sha256
        {
            return Err(PendingMutationError::InvalidPending(
                "pending state does not match the completed request".to_string(),
            ));
        }
        std::fs::remove_file(&self.pending_path)?;
        sync_directory(&self.working_dir)?;
        Ok(())
    }
}

fn atomic_write_private(
    directory: &Path,
    destination: &Path,
    bytes: &[u8],
) -> Result<(), PendingMutationError> {
    let temporary = directory.join(format!(
        ".doc-pending-mutation.tmp.{}",
        uuid::Uuid::new_v4()
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&temporary, destination)?;
        sync_directory(directory)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(PendingMutationError::Io)
}

fn sync_directory(directory: &Path) -> std::io::Result<()> {
    File::open(directory)?.sync_all()
}

fn normalize_json(value: Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.into_iter().map(normalize_json).collect()),
        Value::Object(values) => {
            let mut entries: Vec<_> = values.into_iter().collect();
            entries.sort_unstable_by(|(left, _), (right, _)| left.cmp(right));
            let mut normalized = Map::new();
            for (key, value) in entries {
                normalized.insert(key, normalize_json(value));
            }
            Value::Object(normalized)
        }
        scalar => scalar,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn semantic_fingerprint_ignores_object_key_order() {
        let left = NormalizedDocumentMutationRequest::new(
            "/mcp",
            "update_document",
            json!({ "ref": "unc://p/document/1-1", "change": { "body": "x", "title": "t" } }),
        );
        let right: Value = serde_json::from_str(
            r#"{"change":{"title":"t","body":"x"},"ref":"unc://p/document/1-1"}"#,
        )
        .unwrap();
        let right = NormalizedDocumentMutationRequest::new("/mcp", "update_document", right);
        assert_eq!(left, right);
        assert_eq!(left.fingerprint(), right.fingerprint());
    }

    #[test]
    fn pending_request_is_private_durable_and_replayed_before_changed_bytes() {
        let scratch = tempfile::tempdir().unwrap();
        let first = NormalizedDocumentMutationRequest::new(
            "/mcp",
            "create_document",
            json!({ "title": "first", "body": "one" }),
        );
        let changed = NormalizedDocumentMutationRequest::new(
            "/mcp",
            "create_document",
            json!({ "title": "changed", "body": "two" }),
        );

        let lock = PendingMutationLock::acquire(scratch.path()).unwrap();
        let prepared = lock.prepare(first.clone()).unwrap();
        assert!(!prepared.replaying);
        assert_eq!(prepared.envelope.request, first);
        let mode = std::fs::metadata(scratch.path().join(PENDING_MUTATION_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let invocation = prepared.envelope.invocation_id;
        drop(lock);

        let replay_lock = PendingMutationLock::acquire(scratch.path()).unwrap();
        let replay = replay_lock.prepare(changed).unwrap();
        assert!(replay.replaying);
        assert_eq!(replay.envelope.invocation_id, invocation);
        assert_eq!(replay.envelope.request, first);
        replay_lock.complete(&replay.envelope).unwrap();
        assert!(!scratch.path().join(PENDING_MUTATION_FILE).exists());
    }

    #[test]
    fn mutation_lock_refuses_a_concurrent_dispatcher() {
        let scratch = tempfile::tempdir().unwrap();
        let first = PendingMutationLock::acquire(scratch.path()).unwrap();
        assert!(matches!(
            PendingMutationLock::acquire(scratch.path()),
            Err(PendingMutationError::Busy)
        ));
        drop(first);
        PendingMutationLock::acquire(scratch.path()).unwrap();
    }

    #[test]
    fn duplicated_descriptor_cannot_extend_lock_past_guard_lifetime() {
        let scratch = tempfile::tempdir().unwrap();
        let lock = PendingMutationLock::acquire(scratch.path()).unwrap();
        let inherited = lock._lock_file.try_clone().unwrap();

        drop(lock);
        PendingMutationLock::acquire(scratch.path()).unwrap();

        drop(inherited);
    }
}
