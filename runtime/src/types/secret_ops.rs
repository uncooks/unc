//! Structured secret-consuming operations admitted by the runtime.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::kbs::SecretString;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "lowercase")]
pub enum GitProviderKind {
    Github,
    Gitlab,
}

/// Verified forge identity of the repository, independent of the selected Git URL.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerifiedRepoOwner {
    pub provider: GitProviderKind,
    pub forge_origin: String,
    pub repository_id: String,
}

/// Retention decisions are keyed by both the URL and the verified repository
/// identity until the runtime resolves them against its physical stores.
pub type RepoRetentionPolicies =
    std::collections::BTreeMap<(String, VerifiedRepoOwner), Option<u32>>;

/// A read credential used only to probe the immutable repository ID.
#[derive(Clone)]
pub struct RepoProbeCredential {
    pub git_token: SecretString,
    pub auth_scheme: GitAuthScheme,
}

/// Authentication selected by the control plane for one forge credential.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GitAuthScheme {
    GithubToken,
    GitlabPrivateToken,
    GitlabOauth,
}

impl GitAuthScheme {
    pub fn matches_provider(self, provider: GitProviderKind) -> bool {
        matches!(
            (self, provider),
            (Self::GithubToken, GitProviderKind::Github)
                | (
                    Self::GitlabPrivateToken | Self::GitlabOauth,
                    GitProviderKind::Gitlab
                )
        )
    }

    pub fn git_username(self) -> &'static str {
        match self {
            Self::GitlabOauth => "oauth2",
            Self::GithubToken | Self::GitlabPrivateToken => "x-access-token",
        }
    }
}

/// Repository-scoped conversation; `pr` denotes a GitLab merge request IID.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ForgeCommentTarget {
    pub kind: ForgeCommentKind,
    pub number: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ForgeCommentKind {
    Issue,
    Pr,
}

/// Shared list-state filter: closed includes merged change requests.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ForgeItemListState {
    Open,
    Closed,
    All,
}

/// Portable reaction vocabulary, serialized using GitHub's content names.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ForgeReaction {
    #[serde(rename = "+1")]
    PlusOne,
    #[serde(rename = "-1")]
    MinusOne,
    #[serde(rename = "laugh")]
    Laugh,
    #[serde(rename = "confused")]
    Confused,
    #[serde(rename = "heart")]
    Heart,
    #[serde(rename = "hooray")]
    Hooray,
    #[serde(rename = "rocket")]
    Rocket,
    #[serde(rename = "eyes")]
    Eyes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderResultFeature {
    MissingCommit,
    ComponentDetail,
    BranchRuleCredentials,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PullRequestUpdateState {
    Closed,
}

/// Whose GitHub Administration read backs branch-policy evidence: an App
/// installation token minted with it, or an account token that must prove it
/// per repository.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BranchPolicyAuthority {
    Installation,
    Account,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum StartBranchCredentialMode {
    SigningOnly,
    ExistenceOnly,
    Split,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ProviderOperation {
    /// Host-scoped lookup of an arbitrary provider user login.
    ResolveUser {
        login: String,
    },
    GetPostingIdentity {
        expected_repository_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app_slug: Option<String>,
    },
    ListForgeItems {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recovery_branch: Option<String>,
        expected_repository_id: String,
        target_kind: ForgeCommentKind,
        state: ForgeItemListState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        page: Option<u32>,
    },
    ReadForgeItem {
        expected_repository_id: String,
        target_kind: ForgeCommentKind,
        number: u64,
        include_conversation: bool,
        allow_confidential: bool,
    },
    ReadConversation {
        expected_repository_id: String,
        target: ForgeCommentTarget,
    },
    GetCommentTarget {
        expected_repository_id: String,
        target: ForgeCommentTarget,
    },
    PostComment {
        expected_repository_id: String,
        target: ForgeCommentTarget,
        body: String,
    },
    UpdateComment {
        expected_repository_id: String,
        target: ForgeCommentTarget,
        comment_id: String,
        body: String,
    },
    DeleteComment {
        expected_repository_id: String,
        target: ForgeCommentTarget,
        comment_id: String,
    },
    AddReaction {
        expected_repository_id: String,
        target: ForgeCommentTarget,
        comment_id: String,
        reaction: ForgeReaction,
        author_id: String,
    },
    RemoveReaction {
        expected_repository_id: String,
        target: ForgeCommentTarget,
        comment_id: String,
        reaction_id: String,
    },
    FindCommentByMarker {
        expected_repository_id: String,
        target: ForgeCommentTarget,
        marker: String,
        author_id: String,
    },
    ResolveTagCommit {
        expected_repository_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tag: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        object_sha: Option<String>,
    },
    ListOpenPullRequestsByHead {
        expected_repository_id: String,
        head_branch: String,
    },
    GetPullRequestTarget {
        expected_repository_id: String,
        number: u64,
    },
    #[serde(rename = "request_reviewers")]
    RequestReviewers {
        expected_repository_id: String,
        number: u64,
        user_id: String,
        login: String,
    },
    CheckUserPushAccess {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        user_id: String,
        login: String,
    },
    #[serde(rename = "branch_rules")]
    BranchRules {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        branch: String,
        #[serde(
            default,
            deserialize_with = "present_branch_policy_authority",
            skip_serializing_if = "Option::is_none"
        )]
        branch_policy_evidence: Option<BranchPolicyAuthority>,
    },
    Probe {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
    },
    ValidateCredentials {
        default_branch: String,
    },
    VerifyGitPatRepository {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bot: Option<ExpectedBotGrant>,
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
    },
    CheckBranch {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        branch: String,
    },
    CheckStartBranch {
        #[serde(deserialize_with = "required_repository_id")]
        expected_repository_id: String,
        branch: String,
        #[serde(
            default,
            deserialize_with = "present_start_branch_credential_mode",
            skip_serializing_if = "Option::is_none"
        )]
        credential_mode: Option<StartBranchCredentialMode>,
    },
    PushBranch {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        branch_name: String,
        base_sha_or_ref: String,
    },
    RegisterWebhook {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        webhook_url: String,
        secret: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signing_secret: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        defer_activation: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        registration_id: Option<String>,
    },
    FindWebhookRegistration {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        registration_id: String,
        webhook_url: String,
    },
    UpdateWebhookEvents {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        webhook_id: String,
        webhook_url: String,
        secret: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        disabled: Option<bool>,
    },
    DeleteWebhook {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        webhook_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    ListRepoFiles {
        #[serde(
            default,
            deserialize_with = "present_repository_id",
            skip_serializing_if = "Option::is_none"
        )]
        expected_repository_id: Option<String>,
        r#ref: String,
    },
    FindPullRequests {
        expected_repository_id: String,
        head_branch: String,
        base_branch: String,
    },
    CreatePullRequest {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_head_sha: Option<String>,
        expected_repository_id: String,
        head_branch: String,
        base_branch: String,
        title: String,
        body: Option<String>,
    },
    UpdatePullRequest {
        expected_repository_id: String,
        number: u64,
        title: Option<String>,
        body: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<PullRequestUpdateState>,
    },
    GetPullRequest {
        expected_repository_id: String,
        number: u64,
    },
    MergePullRequest {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_repository_id: Option<String>,
        number: u64,
        expected_head_sha: String,
        /// The branch the merge was authorized into. The adapter refuses to
        /// send the merge when the pull request targets another branch.
        expected_base_branch: String,
        trace_id: Option<String>,
    },
    ListOpenMergeRequests {
        target_branch: String,
    },
    GetCollaboratorPermission {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_repository_id: Option<String>,
        login: String,
        user_id: String,
    },
    GetMemberAccessLevel {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_repository_id: Option<String>,
        user_id: String,
    },
    ReadCommitChecks {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        separate_pipelines: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prove_tag_exclusions: Option<bool>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        retained_pipeline_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        verify_empty_commit: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expected_pull_request_id: Option<String>,
        expected_repository_id: String,
        sha: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pull_request_number: Option<u64>,
    },
    ReadFailedJobDetails {
        expected_repository_id: String,
        id: String,
    },
    /// Lists the provider artifacts of one failed job: the workflow run's
    /// artifacts on GitHub, the job archive on GitLab.
    ListCiJobArtifacts {
        expected_repository_id: String,
        id: String,
    },
    /// Downloads the listed artifacts of one scope, redacts and repacks them
    /// into one zip, and streams it to the control plane's capability URL.
    UploadCiArtifacts {
        expected_repository_id: String,
        id: String,
        scope: String,
        artifact_ids: Vec<String>,
        upload_url: String,
        filename: String,
        max_bytes: u64,
    },
    /// Host-scoped: `GET /user` and the token's own expiry.
    GitlabBotIdentity,
    /// Host-scoped: the bot's direct group and project memberships.
    GitlabBotCoverage {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        include_evidence: Option<bool>,
        user_id: String,
    },
    /// Host-scoped: Developer+ projects inside `coverage`, filtered before paginating.
    GitlabBotProjects {
        coverage: Vec<GitlabCoverageEntry>,
        cursor: Option<GitlabProjectsCursor>,
        page_size: Option<u32>,
    },
    /// Host-scoped: one project's numeric id by full path.
    GitlabProjectLookup {
        path: String,
    },
}

pub(crate) fn valid_git_pat_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 20
        && !id.starts_with('0')
        && id.bytes().all(|byte| byte.is_ascii_digit())
}

fn present_repository_id<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    required_repository_id(deserializer).map(Some)
}

fn required_repository_id<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    if !valid_git_pat_id(&id) {
        return Err(serde::de::Error::custom("invalid expected repository id"));
    }
    Ok(id)
}

fn present_start_branch_credential_mode<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<StartBranchCredentialMode>, D::Error> {
    StartBranchCredentialMode::deserialize(deserializer).map(Some)
}

fn present_branch_policy_authority<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<BranchPolicyAuthority>, D::Error> {
    BranchPolicyAuthority::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedBotGrant {
    pub user_id: String,
    pub kind: GitlabNamespaceKind,
    pub path: String,
}

impl ProviderOperation {
    pub(crate) fn valid_existence_token(
        &self,
        provider: GitProviderKind,
        has_existence_token: bool,
    ) -> bool {
        match self {
            Self::CheckStartBranch {
                credential_mode: Some(StartBranchCredentialMode::Split),
                ..
            } => provider == GitProviderKind::Github && has_existence_token,
            _ => !has_existence_token,
        }
    }

    /// Host operations run against a bare origin and root API paths only.
    pub fn is_host_op(&self) -> bool {
        matches!(
            self,
            Self::ResolveUser { .. }
                | Self::GitlabBotIdentity
                | Self::GitlabBotCoverage { .. }
                | Self::GitlabBotProjects { .. }
                | Self::GitlabProjectLookup { .. }
        )
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GitlabNamespaceKind {
    Group,
    Project,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitlabCoverageEntry {
    pub kind: GitlabNamespaceKind,
    pub path: String,
}

/// Resumes a filtered listing right after the last returned row.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitlabProjectsCursor {
    pub gitlab_page: u32,
    pub skip: u32,
}

/// These headers remain inside the runtime proxy.
#[derive(Debug, Clone, Default)]
pub struct McpUpstreamAuth {
    pub bearer: Option<SecretString>,
    pub headers: HashMap<String, SecretString>,
    pub oauth_access: Option<SecretString>,
    pub oauth_expires_at: Option<String>,
    pub credential_revision: Option<u64>,
}
#[derive(Debug, Clone)]
pub enum McpUpstreamServer {
    Http(McpHttpUpstreamServer),
    Stdio(McpStdioUpstreamServer),
}
impl McpUpstreamServer {
    pub fn integration_id(&self) -> &str {
        match self {
            Self::Http(server) => &server.integration_id,
            Self::Stdio(server) => &server.integration_id,
        }
    }
    pub fn http(&self) -> Option<&McpHttpUpstreamServer> {
        match self {
            Self::Http(server) => Some(server),
            Self::Stdio(_) => None,
        }
    }
}
#[derive(Debug, Clone)]
pub struct McpHttpUpstreamServer {
    pub url: String,
    pub integration_id: String,
    pub auth: McpUpstreamAuth,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpStdioCommand {
    Npx,
    Uvx,
}
impl McpStdioCommand {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Npx => "npx",
            Self::Uvx => "uvx",
        }
    }
}
/// Fixed diagnostics only: process errors cannot carry package output or secrets.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum McpStdioError {
    #[serde(rename = "launcher not found")]
    LauncherNotFound,
    #[serde(rename = "spawn failed")]
    SpawnFailed,
    #[serde(rename = "initialize timed out")]
    InitializeTimedOut,
    #[serde(rename = "stdout message exceeded limit")]
    StdoutMessageExceededLimit,
    #[serde(rename = "malformed stdout")]
    MalformedStdout,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpStdioUpstreamServer {
    pub integration_id: String,
    pub command: McpStdioCommand,
    pub package: String,
    pub args: Vec<String>,
    pub env: HashMap<String, SecretString>,
}

impl McpStdioUpstreamServer {
    pub fn validate(&self) -> Result<(), String> {
        validate_stdio_config(
            &self.integration_id,
            &self.package,
            &self.args,
            self.env.keys().map(String::as_str),
        )?;
        for value in self.env.values() {
            validate_stdio_env_value(value.as_str())?;
        }
        Ok(())
    }
}
pub(crate) fn validate_stdio_config<'a>(
    integration_id: &str,
    package: &str,
    args: &[String],
    mut names: impl ExactSizeIterator<Item = &'a str>,
) -> Result<(), String> {
    if integration_id.is_empty()
        || integration_id.len() > 256
        || !integration_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        || package.is_empty()
        || package.len() > 256
        || package.starts_with('-')
        || package.chars().any(|c| c.is_whitespace() || c.is_control())
        || args.len() > 64
        || args
            .iter()
            .any(|arg| arg.len() > 1024 || arg.chars().any(char::is_control))
        || names.len() > 32
        || names.any(|name| !valid_stdio_env_name(name))
    {
        return Err("invalid stdio MCP configuration".into());
    }
    Ok(())
}
fn valid_stdio_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    if name.len() > 128
        || !bytes
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        || !bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return false;
    }
    let upper = name.to_ascii_uppercase();
    !matches!(upper.as_str(), "PATH" | "HOME" | "NODE_OPTIONS")
        && !["XDG_", "UNC_", "LD_", "DYLD_"]
            .iter()
            .any(|prefix| upper.starts_with(prefix))
}
pub(crate) fn validate_stdio_env_value(value: &str) -> Result<(), String> {
    if value.len() > 8192 || value.contains('\0') {
        return Err("invalid stdio MCP environment value".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpCallStatus {
    Ok,
    Error,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpCredentialsStaleReason {
    Expiring,
    Unauthorized,
}

#[cfg(test)]
mod tests {
    use super::ProviderOperation;
    use serde_json::json;

    #[test]
    fn bound_hook_repository_id_is_validated_when_present() {
        for legacy in [
            json!({"type":"registerWebhook","webhookUrl":"https://control.example/hook","secret":"test"}),
            json!({"type":"findWebhookRegistration","webhookUrl":"https://control.example/hook","registrationId":"attempt"}),
            json!({"type":"updateWebhookEvents","webhookUrl":"https://control.example/hook","webhookId":"17","secret":"test"}),
            json!({"type":"deleteWebhook","webhookId":"17"}),
        ] {
            let op = serde_json::from_value::<ProviderOperation>(legacy.clone()).unwrap();
            assert_eq!(serde_json::to_value(op).unwrap(), legacy);
            for bad in [
                json!(null),
                json!(7),
                json!(""),
                json!("0"),
                json!("01"),
                json!("123456789012345678901"),
            ] {
                let mut wire = legacy.clone();
                wire["expectedRepositoryId"] = bad;
                assert!(serde_json::from_value::<ProviderOperation>(wire).is_err());
            }
        }
    }

    #[test]
    fn removed_review_read_operations_are_rejected() {
        for operation in [
            json!({"type":"getBlob","ref":"main","path":"src/lib.rs"}),
            json!({"type":"compareCommits","base":"main","head":"feature"}),
        ] {
            assert!(serde_json::from_value::<ProviderOperation>(operation).is_err());
        }
    }
}
