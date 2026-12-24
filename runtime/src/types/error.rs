use super::AgentId;
use std::path::PathBuf;

/// Retry classification carried with a failed runtime operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ErrorClass {
    Transient,
    Permanent,
    #[serde(rename = "auth_rejected")]
    AuthRejected,
    #[serde(rename = "remote_head_moved")]
    RemoteHeadMoved,
    /// Terminal runtime shutdown cancelled an in-flight spawn. Nothing about
    /// the spawn itself failed; the control plane retries it on the next
    /// connection without charging a retry budget.
    #[serde(rename = "shutdown_cancelled")]
    ShutdownCancelled,
    /// The remote accepted the credential but refused the operation for a
    /// missing permission (for example GitHub's workflow scope). Retrying
    /// with the same credential cannot succeed.
    #[serde(rename = "permission_denied")]
    PermissionDenied,
    #[serde(rename = "worktree_git_failed")]
    WorktreeGitFailed,
}

#[derive(Debug, thiserror::Error)]
pub enum SpawnError {
    #[error("binary not found: {0}")]
    BinaryNotFound(String),
    #[error("CLI version unsupported: {0}")]
    VersionUnsupported(String),
    #[error("invalid config: {0}")]
    ConfigInvalid(String),
    #[error("PTY allocation failed: {0}")]
    PtyAllocationFailed(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Other(String),
}

#[derive(Debug, thiserror::Error)]
pub enum AdapterError {
    #[error("agent not found")]
    AgentNotFound,
    #[error("process dead")]
    ProcessDead,
    #[error("I/O error: {0}")]
    IoError(String),
    #[error("{0}")]
    Other(String),
}

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error(transparent)]
    McpPrewarm(#[from] crate::mcp_proxy::PrewarmError),
    #[error(transparent)]
    Spawn(#[from] SpawnError),
    #[error(transparent)]
    Adapter(#[from] AdapterError),
    #[error(transparent)]
    WorktreeCli(#[from] WorktreeCliError),
    #[error("{source}")]
    RepoAuthRejected {
        repo_url: String,
        source: WorktreeCliError,
    },
    #[error("StopAgent {0}: terminal publication timed out")]
    StopTerminalPublicationTimedOut(AgentId),
    #[error("workspace cleanup is in progress")]
    WorkspaceCleanupInProgress,
    #[error("agent already exists: {0}")]
    AgentExists(String),
    #[error("WorktreeStatus: {diagnostic}")]
    WorktreeGitFailed {
        cause: super::RuntimeFailureCause,
        diagnostic: String,
    },
    #[error("worktree: {0}")]
    Worktree(String),
    #[error("I/O: {0}")]
    Io(#[from] std::io::Error),
    #[error("git: {0}")]
    Git(#[from] git2::Error),
    /// A cleanup the runtime cannot finish because a directory in the tree
    /// belongs to another uid (a container wrote it) and could not be handed
    /// back. Permanent: acked with [`CLEANUP_PERMISSION_DENIED`], which the
    /// control plane settles instead of retrying.
    #[error("{0}")]
    CleanupPermissionDenied(String),
    #[error("{0}")]
    Other(String),
}

/// `errorCode` of a command rejected with
/// [`RuntimeError::CleanupPermissionDenied`].
pub const CLEANUP_PERMISSION_DENIED: &str = "cleanup_permission_denied";

impl RuntimeError {
    /// Machine-readable rejection code for the command ack, if any.
    pub fn error_code(&self) -> Option<&'static str> {
        match self {
            Self::CleanupPermissionDenied(_) => Some(CLEANUP_PERMISSION_DENIED),
            Self::WorkspaceCleanupInProgress => Some("workspace_cleanup_in_progress"),
            _ => None,
        }
    }

    pub fn attempted_push_head_sha(&self) -> Option<&str> {
        match self {
            Self::WorktreeCli(WorktreeCliError::PushUnconfirmed {
                attempted_head_sha, ..
            }) => Some(attempted_head_sha),
            _ => None,
        }
    }

    pub fn error_class(&self) -> ErrorClass {
        match self {
            Self::WorkspaceCleanupInProgress => ErrorClass::Transient,
            Self::WorktreeGitFailed { .. } => ErrorClass::WorktreeGitFailed,
            Self::McpPrewarm(error) => error.error_class(),
            Self::WorktreeCli(error) | Self::RepoAuthRejected { source: error, .. } => {
                error.error_class()
            }
            _ => ErrorClass::Permanent,
        }
    }

    pub fn with_failed_repo(self, repo_url: &str) -> Self {
        match self {
            Self::WorktreeCli(source) if source.error_class() == ErrorClass::AuthRejected => {
                let mut destination = repo_url.to_owned();
                if let Ok(mut url) = url::Url::parse(repo_url) {
                    if !url.username().is_empty() || url.password().is_some() {
                        let _ = url.set_username("");
                        let _ = url.set_password(None);
                        destination = url.to_string();
                    }
                }
                Self::RepoAuthRejected {
                    repo_url: destination,
                    source,
                }
            }
            error => error,
        }
    }

    pub fn failed_repo_url(&self) -> Option<&str> {
        match self {
            Self::RepoAuthRejected { repo_url, .. } => Some(repo_url),
            _ => None,
        }
    }

    /// A push refused because its head conflicts with the merge-check base.
    pub fn is_merge_conflict(&self) -> bool {
        matches!(
            self,
            Self::WorktreeCli(WorktreeCliError::MergeConflict { .. })
        )
    }
}

impl From<std::io::Error> for AdapterError {
    fn from(e: std::io::Error) -> Self {
        AdapterError::IoError(e.to_string())
    }
}

impl AdapterError {
    pub fn from_io(e: std::io::Error) -> Self {
        AdapterError::IoError(e.to_string())
    }
}

/// Result of git worktree CLI operations.
#[derive(Debug, thiserror::Error)]
pub enum WorktreeCliError {
    /// The branch a checkout starts from is not among the fetched remote branches.
    #[error("Branch \"{0}\" does not exist on the remote")]
    BaseBranchMissing(String),
    /// The target remote refused or could not supply the frozen creation commit.
    #[error("StartPointShaFetchFailed: target remote could not supply commit {0}")]
    StartPointShaFetchFailed(String),
    /// The fetched object or destination baseline does not match the request.
    #[error("StartPointShaMismatch: {0}")]
    StartPointShaMismatch(String),
    #[error("{source}")]
    PushUnconfirmed {
        attempted_head_sha: String,
        source: Box<WorktreeCliError>,
    },
    #[error(
        "ExpectedRemoteRefMoved: remote branch '{branch}' is at {actual:?}, expected {expected}"
    )]
    ExpectedRemoteHeadMoved {
        branch: String,
        expected: String,
        actual: Option<String>,
    },
    #[error("ExpectedRemoteLocalRefMoved: local branch '{branch}' {detail}")]
    ExpectedRemoteLocalRefMoved { branch: String, detail: String },
    #[error("ExpectedRemoteRefAbsent: remote branch '{0}' does not exist")]
    ExpectedRemoteRefAbsent(String),
    #[error("ExpectedRemoteRefResolveFailed: {0}")]
    ExpectedRemoteRefResolveFailed(String),
    #[error("RemoteAdoptLocalUnpushed: {0}")]
    RemoteAdoptLocalUnpushed(String),
    #[error("RemoteBranchInUse: {0}")]
    RemoteBranchInUse(String),
    /// A validator worktree could not be detached at the reviewed commit.
    #[error("ReviewCheckoutFailed: {0}")]
    ReviewCheckoutFailed(String),
    #[error("git command failed: {0}")]
    AuthRejected(String),
    /// The credential authenticated but lacks a permission the push needs.
    #[error("git command failed: {0}")]
    PermissionDenied(String),
    #[error("git command failed: {message}")]
    Transport { message: String, transient: bool },
    #[error("git command failed: {0}")]
    CommandFailed(String),
    #[error("I/O: {0}")]
    Io(#[from] std::io::Error),
    /// The commit a push would send does not merge cleanly into
    /// `origin/<base_branch>`. `paths` is sorted and deduplicated.
    #[error(
        "branch {branch} conflicts with origin/{base_branch} in {}; push refused",
        conflict_paths_summary(paths)
    )]
    MergeConflict {
        branch: String,
        base_branch: String,
        paths: Vec<String>,
    },
}

/// Conflicting paths listed in a [`WorktreeCliError::MergeConflict`] message.
pub const MAX_LISTED_CONFLICT_PATHS: usize = 50;

fn conflict_paths_summary(paths: &[String]) -> String {
    let noun = if paths.len() == 1 { "path" } else { "paths" };
    let listed = paths
        .iter()
        .take(MAX_LISTED_CONFLICT_PATHS)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    let rest = paths.len().saturating_sub(MAX_LISTED_CONFLICT_PATHS);
    if rest == 0 {
        format!("{} {noun}: {listed}", paths.len())
    } else {
        format!("{} {noun}: {listed}, and {rest} more", paths.len())
    }
}

impl WorktreeCliError {
    pub fn error_class(&self) -> ErrorClass {
        match self {
            Self::ExpectedRemoteHeadMoved { .. } | Self::ExpectedRemoteLocalRefMoved { .. } => {
                ErrorClass::RemoteHeadMoved
            }
            Self::PushUnconfirmed { source, .. } => source.error_class(),
            Self::AuthRejected(_) => ErrorClass::AuthRejected,
            Self::PermissionDenied(_) => ErrorClass::PermissionDenied,
            Self::Transport {
                transient: true, ..
            } => ErrorClass::Transient,
            _ => ErrorClass::Permanent,
        }
    }
}

/// Extract a status from libgit2 or git CLI transport diagnostics.
pub(crate) fn git_http_status(message: &str) -> Option<u16> {
    [
        "unexpected http status code:",
        "requested url returned error:",
    ]
    .iter()
    .find_map(|prefix| {
        let (_, rest) = message.split_once(prefix)?;
        let rest = rest.trim_start();
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits != 3 {
            return None;
        }
        rest[..digits].parse().ok()
    })
}

#[derive(Debug, Clone)]
pub struct WorktreePaths {
    pub main_repo: PathBuf,
    pub worktree_path: PathBuf,
    pub branch: String,
}

#[cfg(test)]
mod repo_auth_tests {
    use super::*;
    #[test]
    fn failed_repo_attribution_strips_userinfo_and_keeps_auth_class() {
        let error = RuntimeError::from(WorktreeCliError::AuthRejected("rejected".into()))
            .with_failed_repo("https://user:ghs_secret@github.com/o/r.git");
        assert_eq!(error.error_class(), ErrorClass::AuthRejected);
        assert_eq!(error.failed_repo_url(), Some("https://github.com/o/r.git"));
        let other =
            RuntimeError::Other("failure".into()).with_failed_repo("https://github.com/o/r");
        assert!(other.failed_repo_url().is_none());
    }
}
