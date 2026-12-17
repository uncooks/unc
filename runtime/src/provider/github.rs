use super::{ci, logs, transport::*, ProviderOperation};
use reqwest::Method;
use serde_json::{json, Value};

const HOOK_EVENTS: &[&str] = &[
    "pull_request",
    "issue_comment",
    "pull_request_review_comment",
    "check_run",
    "check_suite",
    "workflow_run",
    "workflow_job",
    "push",
    "issues",
    "release",
    "create",
    "deployment",
    "deployment_status",
    "status",
    "pull_request_review",
];

fn repository_id(data: &Value) -> Result<String> {
    let value = id(data, "id")?;
    if value.is_empty()
        || !value.bytes().all(|b| b.is_ascii_digit())
        || value.bytes().all(|b| b == b'0')
    {
        return Err(ProviderError::invalid("invalid repository id"));
    }
    Ok(value)
}

enum CollaboratorPermissionMode {
    BaseRole,
    PushAccess,
}

fn parse_collaborator_permission(
    data: &Value,
    mode: CollaboratorPermissionMode,
) -> Result<(String, String)> {
    let permission = match mode {
        CollaboratorPermissionMode::BaseRole => {
            let permission = string(data, "permission")?;
            if !matches!(permission.as_str(), "admin" | "write" | "read" | "none") {
                return Err(ProviderError::invalid("invalid collaborator permission"));
            }
            permission
        }
        CollaboratorPermissionMode::PushAccess => {
            data["permission"].as_str().unwrap_or("").to_owned()
        }
    };
    Ok((permission, id(&data["user"], "id")?))
}

pub(super) fn status(data: &Value, listed: bool) -> Result<Value> {
    let head = data
        .get("head")
        .ok_or_else(|| ProviderError::invalid("missing pull head"))?;
    let base = data
        .get("base")
        .ok_or_else(|| ProviderError::invalid("missing pull base"))?;
    let merged = if listed {
        data["state"] == "closed" && data.get("merged_at").is_some_and(|v| !v.is_null())
    } else {
        data["merged"] == true
    };
    let state = if merged {
        "merged"
    } else if data["state"] == "closed" {
        "closed"
    } else {
        "open"
    };
    let number = data["number"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or_else(|| ProviderError::invalid("missing pull number"))?;
    let mut result = json!({"id":id(data,"id")?,"number":number,"state":state,"webUrl":string(data,"html_url")?,
        "mergeable":if listed {Value::Null} else {data["mergeable"].clone()},
        "mergeabilityState": if listed {"unknown"} else if data.get("mergeable").is_some_and(Value::is_null) {"checking"} else if data["mergeable"].is_boolean() {"settled"} else {"unknown"},
        "targetBranch":string(base,"ref")?,"headBranch":string(head,"ref")?,"headSha":string(head,"sha")?,
        "mergeCommitSha":if merged {data["merge_commit_sha"].clone()} else {Value::Null},
        "mergedAt":if merged {data["merged_at"].clone()} else {Value::Null}});

    result["sourceRepositoryId"] = json!(id(&data["head"]["repo"], "id").ok());
    result["targetRepositoryId"] = json!(id(&data["base"]["repo"], "id").ok());
    if let Some(closed_at) = data["closed_at"].as_str() {
        result["closedAt"] = json!(closed_at);
    }
    Ok(result)
}
/// GitHub refuses a merge with this 405 when another push moved the base
/// branch while the merge was in flight. Nothing merged, and other 405
/// refusals carry their own messages.
fn base_branch_moved(res: &Reply) -> bool {
    serde_json::from_slice::<Value>(&res.bytes).is_ok_and(|body| {
        body["message"]
            .as_str()
            .is_some_and(|message| message.starts_with("Base branch was modified"))
    })
}
async fn get_status(t: &Transport, number: u64) -> Result<Value> {
    status(&t.get(&format!("/pulls/{number}"), &[]).await?, false)
}
async fn resolve(t: &Transport, value: &str, exact_branch: bool) -> Result<String> {
    if value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(value.to_ascii_lowercase());
    }
    let reference = if let Some(value) = value.strip_prefix("refs/") {
        value.into()
    } else {
        format!("heads/{value}")
    };
    let data = t
        .get(&format!("/git/ref/{}", path_segments(&reference)?), &[])
        .await?;
    if data["object"]["type"] != "commit" {
        return Err(ProviderError::invalid(
            "reference does not point to a commit",
        ));
    }
    if exact_branch {
        if string(&data, "ref")? != value {
            return Err(ProviderError::invalid(
                "provider returned a different source branch",
            ));
        }
        return super::branch_source_commit(&data["object"], "sha");
    }
    string(&data["object"], "sha")
}
pub(super) fn settlement(run: &Value) -> Value {
    let mut value = gate_settlement(run);
    value["progress"] = ci::github_progress(run);
    value
}
fn gate_settlement(run: &Value) -> Value {
    let name = run["name"].as_str().unwrap_or("CI");
    if run["status"] != "completed" {
        return json!({"kind":"running","running":[name]});
    }
    match run["conclusion"].as_str() {
        Some("failure" | "timed_out" | "action_required") => {
            let mut value = json!({"kind":"completed","succeeded":[],"failed":[name],"failedJobs":[],"cleared":[]});
            if let Ok(id) = id(run, "id") {
                value["failedJobs"] = json!([{"name":name,"id":id}]);
            }
            if let Some(title) = run["output"]["title"].as_str().filter(|s| !s.is_empty()) {
                value["errorByCheck"] = json!({name:title});
            }
            if let Some(summary) = run["output"]["summary"].as_str() {
                value["outputSummary"] = json!(summary);
            }
            value
        }
        Some("success") => {
            json!({"kind":"completed","succeeded":[name],"failed":[],"failedJobs":[],"cleared":[]})
        }
        _ => json!({"kind":"cleared","cleared":[name]}),
    }
}
pub(super) async fn execute(t: &Transport, op: ProviderOperation) -> Result<Value> {
    use ProviderOperation::*;
    let bound = if matches!(op, VerifyGitPatRepository { .. }) {
        None
    } else {
        super::bind_operation(t, &op).await?
    };
    let t = bound.as_ref().unwrap_or(t);
    match op {
        ResolveUser { login } => super::resolve_user(t, &login).await,
        ListForgeItems { .. } | ReadForgeItem { .. } => super::forge_items::execute(t, op).await,
        GetPostingIdentity { .. }
        | ReadConversation { .. }
        | GetCommentTarget { .. }
        | PostComment { .. }
        | UpdateComment { .. }
        | DeleteComment { .. }
        | AddReaction { .. }
        | RemoveReaction { .. }
        | FindCommentByMarker { .. }
        | ResolveTagCommit { .. }
        | ListOpenPullRequestsByHead { .. }
        | GetPullRequestTarget { .. } => super::routing::execute(t, op).await,
        GetMemberAccessLevel { .. } => Err(ProviderError::invalid(
            "GitLab member access operation is not supported on GitHub",
        )),
        GetCollaboratorPermission {
            login,
            expected_repository_id,
            ..
        } => {
            let bound = match expected_repository_id {
                Some(expected) => Some(t.bind_repository(&expected).await?),
                None => None,
            };
            let t = bound.as_ref().unwrap_or(t);
            let data = t
                .get(
                    &format!("/collaborators/{}/permission", segment(&login)?),
                    &[],
                )
                .await?;
            let (permission, user_id) =
                parse_collaborator_permission(&data, CollaboratorPermissionMode::BaseRole)?;
            Ok(json!({"permission":permission,"userId":user_id}))
        }
        FindWebhookRegistration { .. }
        | GitlabBotIdentity
        | GitlabBotCoverage { .. }
        | GitlabBotProjects { .. }
        | GitlabProjectLookup { .. } => Err(ProviderError::invalid(
            "GitLab host operation is not supported on GitHub",
        )),
        CheckUserPushAccess { user_id, login, .. } => {
            let reply = t
                .request(
                    Method::GET,
                    &format!("/collaborators/{}/permission", segment(&login)?),
                    &[],
                    None,
                    false,
                    None,
                    false,
                )
                .await?;
            if reply.status.as_u16() == 404 {
                return Ok(json!({"allowed":false}));
            }
            let data = reply.json()?;
            let (permission, response_user_id) =
                parse_collaborator_permission(&data, CollaboratorPermissionMode::PushAccess)?;
            Ok(
                json!({"allowed": response_user_id == user_id && matches!(permission.as_str(), "write" | "admin" | "maintain")}),
            )
        }
        RequestReviewers {
            number,
            user_id,
            login,
            ..
        } => {
            let pr = t.get(&format!("/pulls/{number}"), &[]).await?;
            if id(&pr["user"], "id")? == user_id || pr["state"] != "open" {
                return Ok(Value::Null);
            }
            let owner = t
                .request(Method::GET, "/user", &[], None, true, None, false)
                .await?;
            // Installation tokens have no authenticated user endpoint.
            if owner.status.as_u16() != 403 && id(&owner.json()?, "id")? == user_id {
                return Ok(Value::Null);
            }
            if array(&pr["requested_reviewers"])?
                .iter()
                .any(|user| id(user, "id").ok().as_deref() == Some(user_id.as_str()))
            {
                return Ok(Value::Null);
            }
            for page in 1..=MAX_PAGES {
                let reviews = t
                    .get(
                        &format!("/pulls/{number}/reviews"),
                        &[("per_page", "100"), ("page", &page.to_string())],
                    )
                    .await?;
                let reviews = array(&reviews)?;
                if reviews.iter().any(|review| {
                    id(&review["user"], "id").ok().as_deref() == Some(user_id.as_str())
                }) {
                    return Ok(Value::Null);
                }
                if reviews.len() < 100 {
                    break;
                }
                if page == MAX_PAGES {
                    return Err(ProviderError::invalid("review history exceeds page limit"));
                }
            }
            let reviewer = t
                .request(
                    Method::GET,
                    &format!("/users/{}", segment(&login)?),
                    &[],
                    None,
                    true,
                    None,
                    false,
                )
                .await?
                .json()?;
            if id(&reviewer, "id")? != user_id {
                return Ok(Value::Null);
            }
            t.json(
                Method::POST,
                &format!("/pulls/{number}/requested_reviewers"),
                &[],
                Some(json!({"reviewers":[login]})),
            )
            .await?;
            Ok(Value::Null)
        }
        BranchRules {
            branch,
            expected_repository_id,
            branch_policy_evidence,
        } => {
            branch_rules(
                t,
                &branch,
                expected_repository_id.as_deref(),
                branch_policy_evidence,
            )
            .await
        }
        VerifyGitPatRepository { bot: Some(_), .. } => Ok(super::pat::Denial::Unverified.value()),
        VerifyGitPatRepository {
            bot: None,
            expected_repository_id,
            cutover_expiry,
        } => {
            let mut observed = None;
            let mut deadline = None;
            let result = super::pat::github(
                t,
                expected_repository_id.as_deref(),
                super::pat::GITHUB_PUBLIC_PROOF_ENABLED,
                &mut observed,
                (cutover_expiry == Some(true)).then_some(&mut deadline),
            )
            .await;
            Ok(result.unwrap_or_else(|denial| {
                let mut value = super::pat::denied_value(denial, observed);
                if let Some(expiry) = deadline {
                    value["cutoverExpiresAt"] = expiry;
                }
                value
            }))
        }
        Probe {
            expected_repository_id: Some(expected),
        } => {
            use super::pat::{denied_value, verified_repository, Denial};
            let reply = t
                .request(Method::GET, "", &[], None, false, None, false)
                .await?;
            if reply.status.as_u16() != 200 {
                reply.check()?;
                return Ok(Denial::Unverified.value());
            }
            let data = reply.json()?;
            let mut observed = None;
            let (repo_id, repo_url) = match verified_repository(
                t,
                &data,
                Some(&expected),
                "html_url",
                "full_name",
                &mut observed,
            ) {
                Ok(route) => route,
                Err(denial) => return Ok(denied_value(denial, observed)),
            };
            let Ok(default_branch) = string(&data, "default_branch") else {
                return Ok(denied_value(Denial::Unverified, observed));
            };
            if data["archived"] != false || data["disabled"] != false {
                return Ok(denied_value(Denial::Unverified, observed));
            }
            Ok(json!({
                "gitProvider":"github", "defaultBranch":default_branch, "repoId":repo_id,
                "repoUrl":repo_url
            }))
        }
        Probe {
            expected_repository_id: None,
        } => {
            let data = t.get("", &[]).await?;
            Ok(
                json!({"gitProvider":"github","defaultBranch":string(&data,"default_branch")?,"repoId":repository_id(&data)?}),
            )
        }
        ValidateCredentials { default_branch } => {
            let repo = t.get("", &[]).await?;
            let repo_id = repository_id(&repo)?;
            t.get(&format!("/branches/{}", segment(&default_branch)?), &[])
                .await?;
            let owner = t
                .request(Method::GET, "/user", &[], None, true, None, false)
                .await
                .and_then(Reply::json)
                .ok();
            Ok(
                json!({"repoId":repo_id,"login":owner.as_ref().and_then(|v|v["login"].as_str()),"email":owner.as_ref().and_then(|v|v["email"].as_str())}),
            )
        }
        CheckBranch { branch, .. } => {
            let response = t
                .request(
                    Method::GET,
                    &format!("/branches/{}", segment(&branch)?),
                    &[],
                    None,
                    false,
                    None,
                    false,
                )
                .await?;
            if super::branch_is_missing(&response, bound.is_some(), "Branch not found") {
                // Private repository access loss can also produce a 404.
                if bound.is_some() {
                    array(&t.get("/branches", &[("per_page", "1")]).await?)?;
                }
                return Ok(json!({"exists":false}));
            }
            response.check()?;
            if bound.is_some() {
                super::verify_branch(response, &branch, "sha")?;
            }
            Ok(json!({"exists":true}))
        }
        PushBranch {
            branch_name,
            base_sha_or_ref,
            ..
        } => {
            let exact_branch = bound.is_some() && base_sha_or_ref.starts_with("refs/heads/");
            let sha = resolve(t, &base_sha_or_ref, exact_branch).await?;
            t.json(
                Method::POST,
                "/git/refs",
                &[],
                Some(json!({"ref":format!("refs/heads/{branch_name}"),"sha":sha})),
            )
            .await?;
            Ok(json!({"branchName":branch_name,"tipSha":sha}))
        }
        RegisterWebhook {
            webhook_url,
            secret,
            ..
        } => {
            let data=t.json(Method::POST,"/hooks",&[],Some(json!({"config":{"url":webhook_url,"content_type":"json","secret":secret},"events":HOOK_EVENTS,"active":true}))).await?;
            Ok(json!({"id":id(&data,"id")?}))
        }
        UpdateWebhookEvents {
            webhook_id,
            webhook_url,
            ..
        } => {
            let path = format!("/hooks/{}", segment(&webhook_id)?);
            if bound.is_some() {
                super::assert_hook_callback(t, &path, &webhook_url).await?;
            }
            t.json(
                Method::PATCH,
                &path,
                &[],
                Some(json!({"add_events":HOOK_EVENTS})),
            )
            .await?;
            Ok(Value::Null)
        }
        DeleteWebhook {
            webhook_id, url, ..
        } => {
            let path = format!("/hooks/{}", segment(&webhook_id)?);
            if bound.is_some() {
                super::assert_hook_callback(t, &path, url.as_deref().unwrap_or_default()).await?;
            }
            let res = t
                .request(Method::DELETE, &path, &[], None, false, None, false)
                .await?;
            if res.status.as_u16() == 404 {
                if bound.is_some() {
                    return Err(res.error("ambiguous", "Hook deletion is unconfirmed".into()));
                }
                return Ok(json!({"notFound":true}));
            }
            res.check()?;
            Ok(Value::Null)
        }
        ListRepoFiles { r#ref, .. } => {
            let sha = if bound.is_some() {
                resolve(t, &format!("refs/heads/{}", r#ref), true).await?
            } else {
                resolve(t, &r#ref, false).await?
            };
            let data = t
                .get(
                    &format!("/git/trees/{}", segment(&sha)?),
                    &[("recursive", "true")],
                )
                .await?;
            let mut files = Vec::new();
            for item in array(&data["tree"])? {
                if matches!(item["type"].as_str(), Some("tree" | "blob"))
                    && item["path"].as_str().is_some_and(|s| !s.is_empty())
                {
                    files.push(json!({"path":item["path"],"type":item["type"]}));
                }
            }
            Ok(json!({"files":files,"truncated":data["truncated"].as_bool().unwrap_or(false)}))
        }
        FindPullRequests {
            expected_repository_id: _,
            head_branch,
            base_branch,
        } => {
            let head = format!("{}:{head_branch}", t.owner);
            let mut out = Vec::new();
            for page in 1..=MAX_PAGES {
                let page_s = page.to_string();
                let res = t
                    .request(
                        Method::GET,
                        "/pulls",
                        &[
                            ("state", "all"),
                            ("head", &head),
                            ("base", &base_branch),
                            ("per_page", "100"),
                            ("page", &page_s),
                        ],
                        None,
                        false,
                        None,
                        false,
                    )
                    .await?;
                let next = has_next(&res);
                let data = res.json()?;
                for item in array(&data)? {
                    out.push(status(item, true)?);
                }
                if !next {
                    return Ok(json!(out));
                }
            }
            Err(ProviderError::invalid("provider pagination limit exceeded"))
        }
        CreatePullRequest {
            expected_head_sha,
            expected_repository_id: _,
            head_branch,
            base_branch,
            title,
            body,
        } => {
            if let Some(expected) = expected_head_sha.as_deref() {
                let branch = t
                    .get(&format!("/branches/{}", segment(&head_branch)?), &[])
                    .await?;
                if branch["name"] != head_branch || branch["commit"]["sha"] != expected {
                    return Err(ProviderError::invalid("Pull request head changed"));
                }
            }
            let mut payload = json!({"head":head_branch,"base":base_branch,"title":title});
            if let Some(body) = body {
                payload["body"] = json!(body);
            }
            let reply = t
                .request(
                    Method::POST,
                    "/pulls",
                    &[],
                    Some(payload),
                    false,
                    None,
                    false,
                )
                .await?;
            if expected_head_sha.is_some()
                && reply.status.as_u16() == 422
                && !reply.truncated
                && super::error_body::github_no_commits(&reply.bytes, &base_branch, &head_branch)
            {
                return Err(reply.error("create_refused", "Pull request has no commits".into()));
            }
            let data = reply.json()?;
            Ok(
                json!({"id":id(&data,"id")?,"number":data["number"],"webUrl":string(&data,"html_url")?,"headSha":string(&data["head"],"sha")?,"sourceRepositoryId":id(&data["head"]["repo"],"id").ok(),"targetRepositoryId":id(&data["base"]["repo"],"id").ok()}),
            )
        }
        UpdatePullRequest {
            expected_repository_id: _,
            number,
            title,
            body,
            state,
        } => {
            let mut payload = json!({});
            if state.is_some() {
                payload["state"] = json!("closed");
            }
            if let Some(title) = title {
                payload["title"] = json!(title);
            }
            if let Some(body) = body {
                payload["body"] = json!(body);
            }
            t.request(
                Method::PATCH,
                &format!("/pulls/{number}"),
                &[],
                Some(payload),
                false,
                None,
                false,
            )
            .await?
            .check()?;
            Ok(Value::Null)
        }
        GetPullRequest { number, .. } => get_status(t, number).await,
        MergePullRequest {
            number,
            expected_head_sha,
            expected_base_branch,
            ..
        } => {
            let mut before = get_status(t, number).await?;
            if before["targetBranch"].as_str() != Some(expected_base_branch.as_str()) {
                return Err(ProviderError::class(
                    "merge_target_changed",
                    "pull request no longer targets the authorized base branch",
                ));
            }
            let res = t
                .request(
                    Method::PUT,
                    &format!("/pulls/{number}/merge"),
                    &[],
                    Some(json!({"sha":expected_head_sha})),
                    false,
                    None,
                    false,
                )
                .await?;
            if res.is_rate_limited() {
                res.check()?;
            }
            if res.status.as_u16() == 405 && base_branch_moved(&res) {
                return Err(res.error("merge_raced", res.message("base branch moved during merge")));
            }
            if [401, 403, 404, 405, 409, 422].contains(&res.status.as_u16()) {
                return Err(res.error("merge_refused", res.message("provider refused merge")));
            }
            res.check().map_err(|e| t.uncertain(e))?;
            let data = res.json().map_err(|e| ProviderError {
                class: "ambiguous",
                ..e
            })?;
            if data["merged"] != true || data["sha"].as_str().is_none_or(|s| s.is_empty()) {
                let refusal_message = data["message"].as_str().filter(|_| data["merged"] == false);
                return Err(ProviderError {
                    class: "merge_refused",
                    message: data["message"]
                        .as_str()
                        .unwrap_or("provider did not merge pull request")
                        .chars()
                        .take(300)
                        .collect(),
                    http_status: refusal_message.is_none().then_some(409),
                    diagnostic: refusal_message.map(|message| {
                        crate::redaction_policy::provider_diagnostic(
                            crate::redaction::global(),
                            message,
                        )
                    }),
                    public_code_override: None,
                });
            }
            before["state"] = json!("merged");
            before["mergeCommitSha"] = data["sha"].clone();
            Ok(before)
        }
        ListOpenMergeRequests { .. } => Ok(json!([])),
        ReadCommitChecks {
            sha,
            pull_request_number,
            ..
        } => super::commit_checks::read(t, &sha, pull_request_number, false, None, None, &[]).await,
        ListCiJobArtifacts { id, .. } => super::artifacts::list(t, &id).await,
        UploadCiArtifacts {
            id,
            scope,
            artifact_ids,
            upload_url,
            filename,
            max_bytes,
            ..
        } => {
            super::artifacts::upload(
                t,
                super::artifacts::UploadRequest {
                    id: &id,
                    scope: &scope,
                    artifact_ids: &artifact_ids,
                    upload_url: &upload_url,
                    filename: &filename,
                    max_bytes,
                },
            )
            .await
        }
        ReadFailedJobDetails { id: check_id, .. } => {
            let mut details = match annotations(t, &check_id).await {
                Ok(details) => details,
                Err(error) if checks_forbidden(&error) => json!({"annotations":[]}),
                Err(error) => return Err(error),
            };
            match job_logs(t, &check_id).await {
                Ok(Some(log)) => {
                    if let Some(map) = log.as_object() {
                        for (k, v) in map {
                            details[k] = v.clone();
                        }
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(
                        error_class = error.class,
                        http_status = error.http_status,
                        "GitHub job logs unavailable; returning annotations"
                    );
                    details["componentErrors"] =
                        json!([super::ci_component_error(t, "logs", &error)]);
                }
            }
            Ok(details)
        }
    }
}
fn has_next(res: &Reply) -> bool {
    res.headers
        .get("link")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| h.contains("rel=\"next\""))
}
async fn annotations(t: &Transport, check_id: &str) -> Result<Value> {
    let path = format!("/check-runs/{}/annotations", segment(check_id)?);
    let mut page = 1;
    let mut seen = std::collections::HashSet::new();
    let mut annotations = Vec::new();
    for request in 1..=MAX_PAGES {
        if !seen.insert(page) {
            return Err(ProviderError::invalid("annotation pagination cycle"));
        }
        let res = t
            .request(
                Method::GET,
                &path,
                &[("per_page", "100"), ("page", &page.to_string())],
                None,
                false,
                None,
                false,
            )
            .await?;
        res.check()?;
        let next = link_next_page(&res)?;
        let data = res.json()?;
        annotations.extend(array(&data)?.iter().map(|a| json!({"path":a["path"],"line":a["start_line"],"message":a["message"].as_str().unwrap_or("")})));
        match next {
            None => return Ok(json!({"annotations":annotations})),
            Some(next) if request < MAX_PAGES => page = next,
            Some(_) => return Ok(json!({"annotations":annotations,"annotationsTruncated":true})),
        }
    }
    unreachable!()
}
pub(super) fn link_next_page(res: &Reply) -> Result<Option<usize>> {
    let Some(link) = res.headers.get("link").and_then(|v| v.to_str().ok()) else {
        return Ok(None);
    };
    for part in link.split(',') {
        let mut fields = part.trim().split(';');
        let target = fields.next().unwrap_or("").trim();
        if !fields.any(|field| field.trim() == "rel=\"next\"") {
            continue;
        }
        // Only the page number is used. Requests keep the admitted origin and endpoint.
        let page = target
            .strip_prefix('<')
            .and_then(|s| s.strip_suffix('>'))
            .and_then(|s| url::Url::parse(s).ok())
            .and_then(|url| {
                url.query_pairs()
                    .find(|(key, _)| key == "page")
                    .and_then(|(_, page)| page.parse::<usize>().ok())
            })
            .filter(|page| *page > 0)
            .ok_or_else(|| ProviderError::invalid("invalid annotation pagination link"))?;
        return Ok(Some(page));
    }
    Ok(None)
}
pub(super) fn checks_forbidden(error: &ProviderError) -> bool {
    error.class == "forbidden" && error.http_status == Some(403)
}

/// Actions job IDs must refer to the same check run to share the wire identity.
pub(super) fn actions_check_id(job: &Value) -> Option<u64> {
    let id = job["id"].as_u64().filter(|id| *id > 0)?;
    let (_, tail) = job["check_run_url"].as_str()?.rsplit_once("/check-runs/")?;
    (tail == id.to_string()).then_some(id)
}

/// Called only after a repository-bound Checks lookup was forbidden.
pub(super) async fn actions_job_for_check(t: &Transport, id: &str) -> Result<Option<Value>> {
    let job = match t.get(&format!("/actions/jobs/{}", segment(id)?), &[]).await {
        Ok(job) => job,
        Err(error) if error.http_status == Some(404) => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(actions_check_id(&job)
        .filter(|job_id| job_id.to_string() == id)
        .map(|_| job))
}

async fn job_logs(t: &Transport, id: &str) -> Result<Option<Value>> {
    let job_id = match t.get(&format!("/check-runs/{}", segment(id)?), &[]).await {
        Ok(check) => {
            let url = check["details_url"].as_str().unwrap_or("");
            let re = regex::Regex::new(r"/actions/runs/\d+/job/(\d+)").unwrap();
            let Some(captures) = re.captures(url) else {
                // Third-party checks and checks without a job URL have no Actions logs.
                return Ok(None);
            };
            captures[1].to_owned()
        }
        Err(error) if checks_forbidden(&error) => {
            if actions_job_for_check(t, id).await?.is_none() {
                return Ok(None);
            }
            id.to_owned()
        }
        Err(error) => return Err(error),
    };
    let reply = t
        .request(
            Method::GET,
            &format!("/actions/jobs/{job_id}/logs"),
            &[],
            None,
            false,
            Some("application/vnd.github+json"),
            true,
        )
        .await?;
    let reply = if reply.status.is_redirection() {
        let location = reply
            .headers
            .get("location")
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| ProviderError::invalid("missing Actions log location"))?;
        t.public_log(location)
            .await
            .map_err(|error| ProviderError {
                diagnostic: Some("GitHub Actions log download failed".into()),
                ..error
            })?
    } else {
        reply.check()?;
        reply
    };
    Ok(Some(logs::split(reply)))
}

/// How long the classic branch-protection inventory may take. It runs on a
/// clone capped to at most a third of what remains, so the operation's own
/// reads keep the rest of the budget.
pub(super) const BRANCH_POLICY_INVENTORY_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(4);

const BRANCH_POLICY_INVENTORY_QUERY: &str = "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){databaseId viewerCanAdminister branchProtectionRules(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{pattern requiresCommitSignatures}}}}";

/// What the classic per-branch protection read says about signatures.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ClassicRead {
    /// The branch is protected; `true` when the rule requires signatures.
    Enabled(bool),
    /// `404 Branch not protected`: the branch exists and no classic rule
    /// covers it, if the token can read protection at all.
    NotProtected,
    /// Refused, missing branch, or no answer.
    Unknown,
}

/// What the classic rules inventory says about one branch name.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ClassicSigning {
    /// A rule naming exactly this branch requires signatures.
    Applies,
    /// Every signing rule names another branch.
    Unrelated,
    /// A signing rule may cover the branch; only GitHub's matcher can tell.
    Unknown,
}

/// A wildcard-free pattern applies to the one branch it names. A pattern
/// equal only ignoring ASCII case, or any wildcard, needs GitHub's matcher.
fn classic_rule_reach(pattern: &str, branch: &str) -> ClassicSigning {
    if pattern.contains(['*', '?', '[', ']', '{', '}', '\\']) {
        ClassicSigning::Unknown
    } else if pattern == branch {
        ClassicSigning::Applies
    } else if pattern.eq_ignore_ascii_case(branch) {
        ClassicSigning::Unknown
    } else {
        ClassicSigning::Unrelated
    }
}

fn classify_classic_rules(rules: &[(String, bool)], branch: &str) -> ClassicSigning {
    let reach = rules
        .iter()
        .filter(|(_, signing)| *signing)
        .map(|(pattern, _)| classic_rule_reach(pattern, branch));
    let mut result = ClassicSigning::Unrelated;
    for reach in reach {
        match reach {
            ClassicSigning::Applies => return ClassicSigning::Applies,
            ClassicSigning::Unknown => result = ClassicSigning::Unknown,
            ClassicSigning::Unrelated => {}
        }
    }
    result
}

/// Owner and name from the repository URL the transport was built for.
fn repository_path(t: &Transport) -> Option<(String, String)> {
    let path = t.repository_url.path().trim_matches('/');
    let path = if path.to_ascii_lowercase().ends_with(".git") {
        &path[..path.len() - 4]
    } else {
        path
    };
    let mut parts = path.split('/');
    let owner = parts.next().filter(|p| !p.is_empty())?;
    let name = parts.next().filter(|p| !p.is_empty())?;
    Some((owner.to_owned(), name.to_owned()))
}

/// Every classic protection rule of the bound repository, read with a
/// read-only GraphQL query. `None` when the answer is incomplete or refused:
/// a non-200 reply, `errors`, a missing `databaseId`, more than `MAX_PAGES`
/// pages, fewer nodes than `totalCount`, or (for an account token) no
/// proof the viewer administers the repository. A 401 and an authenticated
/// answer naming another repository fail the operation.
async fn classic_rules_inventory(
    t: &Transport,
    expected: &str,
    authority: crate::types::BranchPolicyAuthority,
) -> Result<Option<Vec<(String, bool)>>> {
    let Some((owner, name)) = repository_path(t) else {
        return Ok(None);
    };
    let mut after = Value::Null;
    let mut rules = Vec::new();
    let mut total = None;
    for _ in 0..MAX_PAGES {
        let Ok(reply) = t
            .graphql_read(json!({
                "query": BRANCH_POLICY_INVENTORY_QUERY,
                "variables": {"owner": owner, "name": name, "after": after},
            }))
            .await
        else {
            return Ok(None);
        };
        if reply.status.as_u16() == 401 {
            reply.check()?;
        }
        if reply.status.as_u16() != 200 || reply.truncated {
            return Ok(None);
        }
        let Ok(body) = serde_json::from_slice::<Value>(&reply.bytes) else {
            return Ok(None);
        };
        if body.get("errors").is_some_and(|errors| !errors.is_null()) {
            return Ok(None);
        }
        let repository = &body["data"]["repository"];
        let Some(id) = repository["databaseId"].as_u64().filter(|id| *id > 0) else {
            return Ok(None);
        };
        if id.to_string() != expected {
            return Err(ProviderError::class(
                "repository_identity_mismatch",
                "repository identity does not match frozen authority",
            ));
        }
        if authority == crate::types::BranchPolicyAuthority::Account
            && repository["viewerCanAdminister"] != true
        {
            return Ok(None);
        }
        let page = &repository["branchProtectionRules"];
        let Some(count) = page["totalCount"].as_u64() else {
            return Ok(None);
        };
        if total.is_some_and(|total| total != count) {
            return Ok(None);
        }
        total = Some(count);
        let Some(nodes) = page["nodes"].as_array() else {
            return Ok(None);
        };
        for node in nodes {
            let (Some(pattern), Some(signing)) = (
                node["pattern"].as_str(),
                node["requiresCommitSignatures"].as_bool(),
            ) else {
                return Ok(None);
            };
            rules.push((pattern.to_owned(), signing));
        }
        match page["pageInfo"]["hasNextPage"].as_bool() {
            Some(false) => {
                return Ok((Some(rules.len() as u64) == total).then_some(rules));
            }
            Some(true) => match page["pageInfo"]["endCursor"].as_str() {
                Some(cursor) if !cursor.is_empty() => after = json!(cursor),
                _ => return Ok(None),
            },
            None => return Ok(None),
        }
    }
    Ok(None)
}

/// The per-branch classic read under the evidence flag: a 401 fails the
/// operation; `404 Branch not protected` names an existing, unprotected
/// branch.
async fn classic_branch_read(t: &Transport, branch: &str) -> Result<ClassicRead> {
    let Ok(reply) = t
        .request(
            Method::GET,
            &format!("/branches/{branch}/protection/required_signatures"),
            &[],
            None,
            false,
            None,
            false,
        )
        .await
    else {
        return Ok(ClassicRead::Unknown);
    };
    match reply.status.as_u16() {
        401 => reply.check().map(|()| ClassicRead::Unknown),
        200 => Ok(reply
            .json()
            .ok()
            .and_then(|value| value["enabled"].as_bool())
            .map_or(ClassicRead::Unknown, ClassicRead::Enabled)),
        404 if super::branch_is_missing(&reply, true, "Branch not protected") => {
            Ok(ClassicRead::NotProtected)
        }
        _ => Ok(ClassicRead::Unknown),
    }
}

fn signing_verdict(rules: Option<bool>, classic: Option<bool>) -> Option<bool> {
    if rules == Some(true) || classic == Some(true) {
        Some(true)
    } else if rules == Some(false) && classic == Some(false) {
        Some(false)
    } else {
        None
    }
}

async fn branch_rules(
    t: &Transport,
    branch: &str,
    expected: Option<&str>,
    evidence: Option<crate::types::BranchPolicyAuthority>,
) -> Result<Value> {
    let name = branch;
    let branch = segment(branch)?;
    let rules = async {
        for page in 1..=MAX_PAGES {
            let page = page.to_string();
            let data = t
                .get(
                    &format!("/rules/branches/{branch}"),
                    &[("per_page", "100"), ("page", &page)],
                )
                .await?;
            let rules = array(&data)?;
            if rules
                .iter()
                .any(|rule| rule["type"] == "required_signatures")
            {
                return Ok::<_, ProviderError>(true);
            }
            if rules.len() < 100 {
                return Ok(false);
            }
        }
        Err(ProviderError::invalid(
            "branch rules pagination limit exceeded",
        ))
    }
    .await;
    let Some(authority) = evidence else {
        // A denied classic-protection read cannot prove the absence of a signature rule.
        let classic = t
            .get(
                &format!("/branches/{branch}/protection/required_signatures"),
                &[],
            )
            .await;
        // A credential refusal and a positive from the other endpoint are independent.
        let rejected = rules.as_ref().is_err_and(|e| e.class == "unauthorized")
            || classic.as_ref().is_err_and(|e| e.class == "unauthorized");
        let classic = classic.ok().and_then(|v| v["enabled"].as_bool());
        let mut reply = json!({"requiresSignedCommits":signing_verdict(rules.ok(), classic)});
        if rejected
            && expected.is_some()
            && t.result_features
                .contains(&crate::types::ProviderResultFeature::BranchRuleCredentials)
        {
            reply["credentialRejected"] = json!(true);
        }
        return Ok(reply);
    };
    let rules = match rules {
        Ok(rules) => Some(rules),
        Err(error) if error.class == "unauthorized" => return Err(error),
        Err(_) => None,
    };
    let classic = classic_branch_read(t, &branch).await?;
    let required = signing_verdict(
        rules,
        match classic {
            ClassicRead::Enabled(enabled) => Some(enabled),
            _ => None,
        },
    );
    use crate::types::BranchPolicyAuthority::Installation;
    let decided = rules == Some(true)
        || matches!(classic, ClassicRead::Enabled(_))
        || (classic == ClassicRead::NotProtected && authority == Installation);
    // The inventory proves an account token's Administration read for an
    // unprotected branch, and decides a branch the per-branch read cannot.
    let inventory = match (decided, expected) {
        (false, Some(expected)) => match t.capped(BRANCH_POLICY_INVENTORY_TIMEOUT) {
            Ok(capped) => classic_rules_inventory(&capped, expected, authority).await?,
            Err(_) => None,
        },
        _ => None,
    };
    let classic_source = match classic {
        ClassicRead::Enabled(enabled) => Some(enabled),
        ClassicRead::NotProtected if authority == Installation => Some(false),
        ClassicRead::NotProtected => inventory.is_some().then_some(false),
        ClassicRead::Unknown => match inventory.map(|rules| classify_classic_rules(&rules, name)) {
            Some(ClassicSigning::Applies) => Some(true),
            Some(ClassicSigning::Unrelated) => Some(false),
            Some(ClassicSigning::Unknown) | None => None,
        },
    };
    // The operation's own deadline still bounds the answer.
    t.remaining()?;
    let mut value = json!({"requiresSignedCommits":required});
    if let Some(policy) = signing_verdict(rules, classic_source) {
        value["branchPolicy"] = json!({"requiresSignedCommits":policy});
    }
    Ok(value)
}
