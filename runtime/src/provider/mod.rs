//! Credentialed forge REST requests stay inside the runtime process.
mod artifacts;
mod ci;
mod commit_checks;
mod error_body;
mod forge_items;
mod github;
mod gitlab;
mod logs;
mod pat;
mod routing;
#[cfg(test)]
mod tests;
mod transport;

use crate::{
    kbs::SecretString,
    types::{GitProviderKind, ProviderOperation, ProviderResultFeature, StartBranchCredentialMode},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Instant;
use transport::{ProviderError, Transport};

pub(crate) const HOOK_CALLBACK_MISMATCH: &str = "HOOK_CALLBACK_MISMATCH";

fn verify_branch(reply: transport::Reply, branch: &str, commit_key: &str) -> transport::Result<()> {
    if reply.truncated {
        return Err(ProviderError::invalid("incomplete branch response"));
    }
    let data = reply.json()?;
    if data["name"] != branch {
        return Err(ProviderError::invalid("unexpected branch name"));
    }
    branch_source_commit(&data["commit"], commit_key)?;
    Ok(())
}

fn hook_callback_mismatch() -> ProviderError {
    // Keep an internal discriminator so a provider error body cannot forge the marker.
    ProviderError::class(HOOK_CALLBACK_MISMATCH, HOOK_CALLBACK_MISMATCH)
}

async fn assert_hook_callback(t: &Transport, path: &str, expected: &str) -> transport::Result<()> {
    let hook = t.get(path, &[]).await.map_err(|mut error| {
        if error.http_status == Some(404) {
            error.class = "ambiguous";
            error.message = "Hook visibility is unknown".into();
        }
        error
    })?;
    let actual = match t.provider {
        GitProviderKind::Github => hook["config"]["url"].as_str(),
        GitProviderKind::Gitlab => hook["url"].as_str(),
    };
    if actual != Some(expected) {
        return Err(hook_callback_mismatch());
    }
    Ok(())
}

fn branch_is_missing(reply: &transport::Reply, bound: bool, message: &str) -> bool {
    // Repository metadata may be visible even when the branch endpoint is not.
    reply.status.as_u16() == 404
        && (!bound
            || (!reply.truncated
                && serde_json::from_slice::<Value>(&reply.bytes)
                    .is_ok_and(|body| body["message"] == message)))
}

fn branch_source_commit(value: &Value, field: &str) -> transport::Result<String> {
    let sha = transport::string(value, field)?;
    if !matches!(sha.len(), 40 | 64)
        || !sha.bytes().all(|b| b.is_ascii_hexdigit())
        || sha.bytes().all(|b| b == b'0')
    {
        return Err(ProviderError::invalid(
            "branch source has no full commit SHA",
        ));
    }
    Ok(sha)
}

#[allow(
    clippy::too_many_arguments,
    reason = "This boundary accepts the admitted provider command and its runtime transport policy."
)]
pub async fn execute(
    provider: GitProviderKind,
    repo_url: &str,
    token: SecretString,
    existence_token: Option<SecretString>,
    auth_scheme: crate::types::GitAuthScheme,
    deadline_ms: u64,
    admitted_at: Instant,
    op: ProviderOperation,
    result_features: Vec<ProviderResultFeature>,
    ca_bundle: Option<&std::path::Path>,
) -> Value {
    let merge = matches!(op, ProviderOperation::MergePullRequest { .. });
    let (verifies_pat, pinned_probe, observes_bot) = (
        matches!(op, ProviderOperation::VerifyGitPatRepository { .. }),
        provider == GitProviderKind::Github
            && matches!(
                op,
                ProviderOperation::Probe {
                    expected_repository_id: Some(_)
                }
            ),
        matches!(
            op,
            ProviderOperation::GitlabBotCoverage {
                include_evidence: Some(true),
                ..
            }
        ),
    );
    let pr_mutation = matches!(
        op,
        ProviderOperation::CreatePullRequest { .. }
            | ProviderOperation::UpdatePullRequest { state: Some(_), .. }
    );
    let bound_hook_operation = matches!(
        op,
        ProviderOperation::RegisterWebhook {
            expected_repository_id: Some(_),
            ..
        } | ProviderOperation::UpdateWebhookEvents {
            expected_repository_id: Some(_),
            ..
        } | ProviderOperation::DeleteWebhook {
            expected_repository_id: Some(_),
            ..
        } | ProviderOperation::FindWebhookRegistration {
            expected_repository_id: Some(_),
            ..
        }
    );
    let mut mutation_started = false;
    let result = async {
        if !op.valid_existence_token(provider, existence_token.is_some()) {
            return Err(ProviderError::invalid(
                "invalid Start branch credential mode",
            ));
        }
        let proof_target = match &op {
            ProviderOperation::VerifyGitPatRepository {
                expected_repository_id,
                ..
            } => Some(expected_repository_id.as_deref()),
            ProviderOperation::Probe {
                expected_repository_id: Some(expected),
            } if pinned_probe => Some(Some(expected.as_str())),
            _ => None,
        };
        if let Some(expected) = proof_target {
            if let Err(denial) = pat::validate_target(repo_url, provider, auth_scheme, expected) {
                return Ok(denial.value());
            }
        }
        let origin = crate::kbs::envelope::canonical_origin(repo_url)
            .map_err(|_| ProviderError::invalid("invalid repository origin"))?;
        let mut transport = Transport::new(
            provider,
            repo_url,
            &origin,
            token,
            auth_scheme,
            admitted_at,
            deadline_ms,
            ca_bundle,
            op.is_host_op(),
        )?;
        transport.result_features = result_features;
        if let ProviderOperation::CheckStartBranch {
            branch,
            expected_repository_id,
            credential_mode,
        } = op
        {
            // Each lane checks the original deadline at completion. A later
            // timeout in its peer must not erase a timely observation.
            return check_start_branch(
                &transport,
                &branch,
                &expected_repository_id,
                credential_mode,
                existence_token,
            )
            .await;
        }
        let result = match provider {
            GitProviderKind::Github => github::execute(&transport, op).await,
            GitProviderKind::Gitlab => gitlab::execute(&transport, op).await,
        };
        mutation_started = transport.mutation_started();
        if let Ok(value) = result.as_ref() {
            if let Err(error) = transport.remaining() {
                if verifies_pat
                    || pinned_probe
                    || (observes_bot && value.get("repositoryObservations").is_some())
                {
                    return Ok(observation_deadline(value, observes_bot));
                }
                return Err(error);
            }
        }
        result
    }
    .await;
    let mut value = match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(mut error) => {
            // A malformed successful response after PR mutation is not a
            // definitive HTTP refusal. The owner must reconcile by identity.
            if pr_mutation
                && mutation_started
                && error.class == "invalid"
                && error.http_status.is_none()
            {
                error.class = "ambiguous";
            }
            if error.class == HOOK_CALLBACK_MISMATCH {
                error = ProviderError::invalid(HOOK_CALLBACK_MISMATCH);
            } else if error.message == HOOK_CALLBACK_MISMATCH {
                error.message = "Provider operation failed".into();
            }
            let mut value = error_result(error);
            // Only a failure before any mutating request can release admission as unsent.
            if (merge || pr_mutation || bound_hook_operation) && !mutation_started {
                value["error"]["unsent"] = json!(true);
            }
            value
        }
    };
    crate::redaction_policy::redact_provider_result(crate::redaction::global(), &mut value);
    value
}

async fn start_signing(t: &Transport, branch: &str, expected: &str) -> transport::Result<Value> {
    let value = match t.provider {
        GitProviderKind::Github => {
            github::branch_rules(t, branch, Some(expected), None, true).await
        }
        GitProviderKind::Gitlab => gitlab::branch_rules(t, branch).await,
    };
    t.remaining()?;
    value
}

async fn start_existence(t: &Transport, branch: &str) -> transport::Result<Value> {
    let value = match t.provider {
        GitProviderKind::Github => github::check_branch(t, branch, true).await,
        GitProviderKind::Gitlab => gitlab::check_branch(t, branch, true).await,
    };
    t.remaining()?;
    value
}

async fn check_start_branch(
    t: &Transport,
    branch: &str,
    expected: &str,
    mode: Option<StartBranchCredentialMode>,
    existence_token: Option<SecretString>,
) -> transport::Result<Value> {
    use StartBranchCredentialMode::*;
    if branch.encode_utf16().count() > 256 {
        return Err(ProviderError::invalid("invalid Start branch name"));
    }
    transport::segment(branch)?;
    let (signing, existence) = match mode {
        Some(Split) => {
            let token = existence_token
                .ok_or_else(|| ProviderError::invalid("missing Start branch existence token"))?;
            let existence = t.with_token(token);
            let (signing, existence) = tokio::join!(
                async {
                    let bound = t.bind_repository(expected).await?;
                    start_signing(&bound, branch, expected).await
                },
                async {
                    let bound = existence.bind_repository(expected).await?;
                    start_existence(&bound, branch).await
                },
            );
            (Some(signing), Some(existence))
        }
        mode => {
            let bound = t.bind_repository(expected).await?;
            match mode {
                Some(SigningOnly) => (Some(start_signing(&bound, branch, expected).await), None),
                Some(ExistenceOnly) => (None, Some(start_existence(&bound, branch).await)),
                None => {
                    let (signing, existence) = tokio::join!(
                        start_signing(&bound, branch, expected),
                        start_existence(&bound, branch),
                    );
                    (Some(signing), Some(existence))
                }
                Some(Split) => unreachable!("split lanes use independent repository binding"),
            }
        }
    };
    fn component(result: Option<transport::Result<Value>>) -> Value {
        match result {
            Some(Ok(value)) => json!({"ok":true,"value":value}),
            Some(Err(error)) => error_result(error),
            None => Value::Null,
        }
    }
    Ok(json!({"signing":component(signing),"existence":component(existence)}))
}

/// A completed observation can fence the route, but an overdue operation cannot
/// publish eligibility or renew coverage.
fn observation_deadline(value: &Value, bot_inventory: bool) -> Value {
    let mut denied = pat::Denial::Transient.value();
    if bot_inventory {
        denied["repositoryObservations"] = value["repositoryObservations"]
            .as_array()
            .map_or_else(|| json!([]), |observations| json!(observations));
    } else if let Some(observation) = value.get("repositoryObservation") {
        denied["repositoryObservation"] = observation.clone();
    } else if let (Some(provider), Some(url), Some(id)) = (
        value.get("gitProvider"),
        value.get("repoUrl"),
        value.get("repoId"),
    ) {
        denied["repositoryObservation"] = json!({"gitProvider":provider,"repoUrl":url,"repoId":id});
    }
    denied
}

fn error_result(error: ProviderError) -> Value {
    let code = error.public_code();
    let mut value = json!({"ok":false,"error":error});
    value["error"]["publicCode"] = json!(code);
    value
}

pub(crate) fn is_public_error_code(value: &Value) -> bool {
    error_body::PublicCode::deserialize(value).is_ok()
}

fn ci_component_error(t: &Transport, component: &str, error: &ProviderError) -> Value {
    let mut item = json!({"component":component,"publicCode":error.public_code()});
    if t.result_features
        .contains(&ProviderResultFeature::ComponentDetail)
    {
        if let Some(status) = error.http_status {
            item["httpStatus"] = json!(status);
        }
        if let Some(diagnostic) = &error.diagnostic {
            item["message"] = json!(crate::redaction_policy::provider_diagnostic(
                crate::redaction::global(),
                diagnostic,
            ));
        }
    }
    item
}

/// Enforce read bounds again after result redaction expands secret matches.
pub(crate) fn enforce_forge_item_result_caps(result: &mut Value) {
    if let Some(value) = result
        .pointer_mut("/value")
        .filter(|v| v["item"].get("targetKind").is_some() && v["truncated"].is_boolean())
    {
        if let Err(error) = forge_items::enforce_read_caps(value) {
            *result = error_result(error);
        }
    }
}

/// Verify repository authority for operations that carry an expected ID.
async fn bind_operation(
    t: &Transport,
    op: &ProviderOperation,
) -> transport::Result<Option<Transport>> {
    use ProviderOperation::*;
    let expected = match op {
        CheckUserPushAccess {
            expected_repository_id: Some(expected),
            ..
        }
        | CheckBranch {
            expected_repository_id: Some(expected),
            ..
        }
        | ListRepoFiles {
            expected_repository_id: Some(expected),
            ..
        }
        | BranchRules {
            expected_repository_id: Some(expected),
            ..
        }
        | MergePullRequest {
            expected_repository_id: Some(expected),
            ..
        }
        | PushBranch {
            expected_repository_id: Some(expected),
            ..
        }
        | RegisterWebhook {
            expected_repository_id: Some(expected),
            ..
        }
        | FindWebhookRegistration {
            expected_repository_id: Some(expected),
            ..
        }
        | UpdateWebhookEvents {
            expected_repository_id: Some(expected),
            ..
        } => expected,
        DeleteWebhook {
            expected_repository_id: Some(expected),
            url,
            ..
        } => {
            if !url
                .as_deref()
                .is_some_and(|url| url::Url::parse(url).is_ok())
            {
                return Err(ProviderError::invalid(
                    "invalid or missing bound hook callback",
                ));
            }
            expected
        }
        FindPullRequests {
            expected_repository_id,
            ..
        }
        | CreatePullRequest {
            expected_repository_id,
            ..
        }
        | UpdatePullRequest {
            expected_repository_id,
            ..
        }
        | GetPullRequest {
            expected_repository_id,
            ..
        }
        | RequestReviewers {
            expected_repository_id,
            ..
        }
        | ReadFailedJobDetails {
            expected_repository_id,
            ..
        }
        | ListCiJobArtifacts {
            expected_repository_id,
            ..
        }
        | UploadCiArtifacts {
            expected_repository_id,
            ..
        } => expected_repository_id,
        ReadCommitChecks {
            separate_pipelines,
            prove_tag_exclusions,
            retained_pipeline_ids,
            verify_empty_commit,
            expected_pull_request_id,
            expected_repository_id,
            sha,
            pull_request_number,
        } => {
            if (!retained_pipeline_ids.is_empty()
                && (*separate_pipelines != Some(true)
                    || (expected_pull_request_id.is_none() && prove_tag_exclusions.is_none())
                    || retained_pipeline_ids.len() > 100
                    || retained_pipeline_ids.iter().any(|id| {
                        !id.parse::<u64>()
                            .is_ok_and(|n| n > 0 && n.to_string() == *id)
                    })))
                || prove_tag_exclusions.is_some()
                    && (*prove_tag_exclusions != Some(true) || *separate_pipelines != Some(true))
                || separate_pipelines.is_some()
                    && (*separate_pipelines != Some(true) || *verify_empty_commit != Some(true))
            {
                return Err(transport::ProviderError::invalid(
                    "invalid scoped pipeline proof",
                ));
            }
            if expected_pull_request_id.is_some()
                != (verify_empty_commit == &Some(true) && pull_request_number.is_some())
            {
                return Err(transport::ProviderError::invalid("invalid MR witness"));
            }
            if verify_empty_commit.is_some()
                && (*verify_empty_commit != Some(true) || t.provider != GitProviderKind::Gitlab)
            {
                return Err(transport::ProviderError::invalid(
                    "invalid commit proof request",
                ));
            }
            commit_checks::validate_sha(sha)?;
            if *pull_request_number == Some(0) {
                return Err(transport::ProviderError::invalid(
                    "invalid pull request number",
                ));
            }
            expected_repository_id
        }
        _ => return Ok(None),
    };
    Ok(Some(t.bind_repository(expected).await?))
}

/// Resolve a user without repository authority, under the admitted host credential.
async fn resolve_user(t: &Transport, login: &str) -> transport::Result<Value> {
    use transport::*;
    fn validate_login(login: &str) -> Result<()> {
        if login.is_empty() || login.len() > 256 || login.chars().any(char::is_control) {
            return Err(ProviderError::invalid("invalid user login"));
        }
        Ok(())
    }
    fn identity(data: &Value, key: &str) -> Result<Value> {
        let user_id = id(data, "id")?;
        if user_id.len() > 20
            || user_id.starts_with('0')
            || !user_id.bytes().all(|c| c.is_ascii_digit())
        {
            return Err(ProviderError::invalid("invalid provider user id"));
        }
        let login = string(data, key)?;
        validate_login(&login)?;
        Ok(json!({"userId":user_id,"login":login}))
    }
    validate_login(login)?;
    if t.provider == GitProviderKind::Github {
        let data = t
            .request(
                reqwest::Method::GET,
                &format!("/users/{}", segment(login)?),
                &[],
                None,
                true,
                None,
                false,
            )
            .await?
            .json()?;
        return identity(&data, "login");
    }
    let reply = t
        .request(
            reqwest::Method::GET,
            "/users",
            &[("username", login)],
            None,
            true,
            None,
            false,
        )
        .await?;
    reply.check()?;
    if reply.next_page()?.is_some() {
        return Err(ProviderError::invalid("incomplete user lookup response"));
    }
    let data = reply.json()?;
    let mut found = None;
    for user in array(&data)? {
        let user = identity(user, "username")?;
        if user["login"]
            .as_str()
            .is_some_and(|name| name.eq_ignore_ascii_case(login))
        {
            if found.is_some() {
                return Err(ProviderError::class(
                    "ambiguous",
                    "multiple matching provider users",
                ));
            }
            found = Some(user);
        }
    }
    found.ok_or_else(|| ProviderError::class("not_found", "provider user not found"))
}

/// Probe inside the caller's owned blocking operation. The Git path is mutable,
/// so a separate REST request does not guarantee identity during transfer:
/// operators must exclude repository path reassignment while transfers run.
pub(crate) fn verify_git_repository(
    binding: &crate::repo::RepoBinding,
    token: crate::kbs::SecretString,
    auth: crate::types::GitAuthScheme,
    ca: Option<&std::path::Path>,
    budget: std::time::Duration,
    shared_write_token: bool,
    control: Option<&crate::git_transport::OperationControl>,
) -> Result<(), git2::Error> {
    let handle = tokio::runtime::Handle::try_current().map_err(|_| {
        git2::Error::from_str("repository identity probe requires the runtime executor")
    })?;
    handle
        .block_on(async {
            let probe = transport::verify_git_repository(binding, token, auth, ca, budget);
            tokio::pin!(probe);
            loop {
                if control.is_some_and(|control| !control.active()) {
                    return Err(transport::ProviderError::class(
                        "deadline",
                        "repository identity probe cancelled",
                    ));
                }
                tokio::select! {
                    result = &mut probe => return result,
                    () = tokio::time::sleep(std::time::Duration::from_millis(50)) => {}
                }
            }
        })
        .map_err(|error| {
            let mismatch = error.class == "repository_identity_mismatch";
            if shared_write_token && matches!(error.http_status, Some(401 | 403)) {
                return git2::Error::new(
                    git2::ErrorCode::Auth,
                    git2::ErrorClass::Http,
                    crate::git_transport::TOKEN_REJECTED_MESSAGE,
                );
            }
            if matches!(error.class, "deadline" | "transient")
                && !error
                    .http_status
                    .is_some_and(|s| s < 500 && !matches!(s, 408 | 429))
            {
                return git2::Error::new(
                    git2::ErrorCode::Timeout,
                    git2::ErrorClass::Net,
                    "repository identity probe timed out or connection reset",
                );
            }
            git2::Error::new(
                git2::ErrorCode::Auth,
                git2::ErrorClass::Callback,
                if mismatch {
                    "repository identity or path differs from frozen authority"
                } else {
                    "repository identity could not be verified using the authorized probe"
                },
            )
        })
}
