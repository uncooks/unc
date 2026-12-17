use super::{ci, logs, transport::*, ProviderOperation};
use futures_util::{stream, StreamExt, TryStreamExt};
use reqwest::Method;
use serde_json::{json, Value};

const HOOK_EVENTS: &[&str] = &[
    "merge_requests_events",
    "note_events",
    "pipeline_events",
    "job_events",
    "push_events",
    "issues_events",
    "confidential_issues_events",
    "confidential_note_events",
    "releases_events",
    "tag_push_events",
    "deployment_events",
];
fn hook_body(webhook_url: String) -> Value {
    let mut body = json!({"url":webhook_url});
    for event in HOOK_EVENTS {
        body[*event] = json!(true);
    }
    body
}

fn register_hook_secret(secret: &str) -> Result<()> {
    crate::redaction::register(secret.as_bytes()).map_err(|_| {
        ProviderError::class(
            crate::redaction::CAPACITY_ERROR_CODE,
            crate::redaction::CAPACITY_ERROR_MESSAGE,
        )
    })
}

fn set_hook_secret(body: &mut Value, secret: &str) {
    let field = if secret.starts_with("whsec_") {
        "signing_token"
    } else {
        "token"
    };
    body[field] = json!(secret);
}

async fn delete_registration_hook(
    t: &Transport,
    hook_id: &str,
    bound_callback: Option<&str>,
) -> Result<()> {
    let path = format!("/hooks/{}", segment(hook_id)?);
    if let Some(callback) = bound_callback {
        super::assert_hook_callback(t, &path, callback).await?;
    }
    let reply = t
        .request(Method::DELETE, &path, &[], None, false, None, false)
        .await?;
    if reply.status.as_u16() == 404 {
        if bound_callback.is_some() {
            return Err(reply.error("ambiguous", "Hook deletion is unconfirmed".into()));
        }
        return Ok(());
    }
    reply.check()
}

async fn cleanup_registration(
    t: &Transport,
    bound_callback: Option<&str>,
    hook_id: Option<&str>,
    mut error: ProviderError,
) -> ProviderError {
    let cleanup = t.webhook_cleanup();
    let result = match hook_id {
        Some(id) => delete_registration_hook(&cleanup, id, bound_callback).await,
        None => {
            tracing::warn!(
                "webhook create outcome unknown; no owned hook id available for cleanup"
            );
            error
                .message
                .push_str("; webhook create outcome unknown, remote hook ownership unconfirmed");
            return error;
        }
    };
    if let Err(cleanup_error) = result {
        if cleanup_error.class == super::HOOK_CALLBACK_MISMATCH {
            return cleanup_error;
        }
        let identity = hook_id.unwrap_or("unknown");
        tracing::warn!(
            hook_id = identity,
            "webhook registration cleanup unconfirmed; owned hook requires reconciliation"
        );
        if bound_callback.is_some() {
            return ProviderError::class(
                "ambiguous",
                "Webhook registration cleanup is unconfirmed",
            );
        }
        error.message = format!(
            "{}; webhook cleanup unconfirmed for hook {identity}: {}",
            error.message, cleanup_error.message
        );
    }
    error
}

fn merge_status(data: &Value) -> &'static str {
    match data["detailed_merge_status"].as_str().unwrap_or("") {
        "mergeable"
        | "ci_still_running"
        | "ci_must_pass"
        | "draft_status"
        | "blocked_status"
        | "external_status_checks"
        | "approvals_syncing"
        | "discussions_not_resolved"
        | "not_approved"
        | "need_rebase" => "mergeable",
        "conflict" => "conflict",
        "checking" | "unchecked" | "preparing" => "checking",
        "not_open" | "not_mergeable" => "unknown",
        _ => match data["merge_status"].as_str() {
            Some("can_be_merged") => "mergeable",
            Some("cannot_be_merged") => "conflict",
            Some("cannot_be_merged_recheck" | "checking" | "unchecked") => "checking",
            _ => "unknown",
        },
    }
}
fn head(data: &Value) -> Result<String> {
    data["diff_refs"]["head_sha"]
        .as_str()
        .or_else(|| data["sha"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| ProviderError::invalid("merge request has no head SHA"))
}
fn state(data: &Value) -> &'static str {
    match data["state"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "merged" => "merged",
        "closed" => "closed",
        _ => "open",
    }
}
pub(super) fn status(data: &Value) -> Result<Value> {
    let state = state(data);
    let mut result = json!({"id":id(data,"id")?,"number":data["iid"],"state":state,"webUrl":string(data,"web_url")?,
        "mergeable":match merge_status(data) {"mergeable"=>json!(true),"conflict"=>json!(false),_=>Value::Null},
        "mergeabilityState":match data["detailed_merge_status"].as_str() {
            Some("checking") => "checking",
            None if data["merge_status"] == "checking" => "checking",
            _ if matches!(merge_status(data), "mergeable" | "conflict") => "settled",
            _ => "unknown",
        },
        "targetBranch":string(data,"target_branch")?,"headBranch":string(data,"source_branch")?,"headSha":head(data)?,
        "mergeCommitSha":if state=="merged" {data["merge_commit_sha"].clone()} else {Value::Null},
        "mergedAt":if state=="merged" {data["merged_at"].clone()} else {Value::Null}});
    result["sourceRepositoryId"] = json!(id(data, "source_project_id").ok());
    result["targetRepositoryId"] = json!(id(data, "target_project_id").ok());
    if let Some(closed_at) = data["closed_at"].as_str() {
        result["closedAt"] = json!(closed_at);
    }
    Ok(result)
}
/// Upper bound for one optional target-head read around a merge.
pub(super) const MERGE_RACE_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
/// Best-effort head of `branch` on a capped deadline; `None` is no evidence.
async fn branch_head(t: &Transport, branch: &str) -> Option<String> {
    let probe = t.capped(MERGE_RACE_PROBE_TIMEOUT).ok()?;
    let path = format!("/repository/branches/{}", segment(branch).ok()?);
    let data = probe.get(&path, &[]).await.ok()?;
    data["commit"]["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}
async fn resolve_branch(t: &Transport, branch: &str) -> Result<String> {
    let data = t
        .get(&format!("/repository/branches/{}", segment(branch)?), &[])
        .await?;
    if string(&data, "name")? != branch {
        return Err(ProviderError::invalid(
            "provider returned a different source branch",
        ));
    }
    super::branch_source_commit(&data["commit"], "id")
}
async fn get_status(t: &Transport, number: u64) -> Result<Value> {
    status(
        &t.get(
            &format!("/merge_requests/{number}"),
            &[("with_merge_status_recheck", "true")],
        )
        .await?,
    )
}
async fn paged(
    t: &Transport,
    path: &str,
    query: &[(&str, &str)],
    key: Option<&str>,
    max: usize,
) -> Result<Vec<Value>> {
    let mut page = 1;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..max {
        if !seen.insert(page) {
            return Err(ProviderError::invalid("provider pagination cycle"));
        }
        let page_s = page.to_string();
        let mut query = query.to_vec();
        query.push(("page", &page_s));
        let reply = t
            .request(Method::GET, path, &query, None, false, None, false)
            .await?;
        let next = reply.next_page()?;
        let data = reply.json()?;
        let items = if let Some(key) = key {
            array(&data[key])?
        } else {
            array(&data)?
        };
        out.extend(items.iter().cloned());
        let Some(next) = next else { return Ok(out) };
        page = next;
    }
    if max == 10 {
        Ok(out)
    } else {
        Err(ProviderError::invalid("provider pagination limit exceeded"))
    }
}
fn job_names(jobs: &[Value], keep: impl Fn(&str) -> bool) -> Vec<Value> {
    jobs.iter()
        .filter(|j| keep(j["status"].as_str().unwrap_or("")))
        .filter_map(|j| {
            j["name"]
                .as_str()
                .filter(|n| !n.is_empty())
                .map(|n| json!(n))
        })
        .collect()
}
fn active(status: &str) -> bool {
    matches!(
        status,
        "created"
            | "waiting_for_resource"
            | "preparing"
            | "pending"
            | "running"
            | "scheduled"
            | "canceling"
    )
}
pub(super) fn synthetic_pipeline_ref(pipeline: &Value, number: u64) -> bool {
    let reference = pipeline["ref"].as_str().unwrap_or("");
    [
        format!("refs/merge-requests/{number}/merge"),
        format!("refs/merge-requests/{number}/train"),
    ]
    .contains(&reference.to_owned())
}

/// Pipeline retry and allowed-failure semantics shared by every read-fed settlement.
pub(super) fn pipeline_settlement(pipeline: &Value, jobs: &mut [Value]) -> Option<Value> {
    let status = pipeline["status"].as_str().unwrap_or("");
    let terminal = matches!(status, "success" | "failed" | "canceled" | "skipped");
    if terminal
        && jobs
            .iter()
            .any(|j| active(j["status"].as_str().unwrap_or("")))
    {
        return Some(
            json!({"kind":"running","running":job_names(jobs,active),"progress":ci::gitlab_progress(jobs, &pipeline["id"])}),
        );
    }
    let mut ignored_failure = false;
    for job in jobs.iter_mut() {
        if job["status"] == "failed" && (status == "success" || job["allow_failure"] == true) {
            ignored_failure = true;
            job["status"] = json!("skipped");
            job["ignored_failure"] = json!(true);
        }
    }
    let settlement = match status {
        "success" | "failed" => {
            let succeeded = job_names(jobs, |s| s == "success");
            let failed = job_names(jobs, |s| s == "failed");
            if succeeded.is_empty() && failed.is_empty() && !ignored_failure {
                None
            } else {
                let failed_jobs=jobs.iter().filter(|j|j["status"]=="failed").filter_map(|j|Some(json!({"name":j["name"].as_str().filter(|n|!n.is_empty())?,"id":id(j,"id").ok()?}))).collect::<Vec<_>>();
                Some(
                    json!({"kind":"completed","succeeded":succeeded,"failed":failed,"failedJobs":failed_jobs,"cleared":job_names(jobs,|s|s!="success"&&s!="failed")}),
                )
            }
        }
        "running" | "pending" => {
            let names = job_names(jobs, |s| matches!(s, "running" | "pending" | "created"));
            if names.is_empty() {
                None
            } else {
                Some(json!({"kind":"running","running":names}))
            }
        }
        "canceled" | "skipped" => {
            let names = job_names(jobs, |_| true);
            if names.is_empty() {
                None
            } else {
                Some(json!({"kind":"cleared","cleared":names}))
            }
        }
        _ => None,
    };
    if let Some(mut settlement) = settlement {
        settlement["progress"] = ci::gitlab_progress(jobs, &pipeline["id"]);
        return Some(settlement);
    }
    None
}
async fn failed_tests(t: &Transport, job: &str) -> Result<Vec<Value>> {
    let data = t.get(&format!("/jobs/{}", segment(job)?), &[]).await?;
    let pipeline = id(&data["pipeline"], "id")?;
    let base = format!("/pipelines/{}", segment(&pipeline)?);
    let summary = paged(
        t,
        &format!("{base}/test_report_summary"),
        &[],
        Some("test_suites"),
        10,
    )
    .await?;
    let job_number = job
        .parse::<u64>()
        .map_err(|_| ProviderError::invalid("invalid job id"))?;
    let mut counts = std::collections::HashMap::new();
    for suite in summary {
        let ids = array(&suite["build_ids"])?;
        if ids.iter().any(|v| v.as_u64() == Some(job_number)) {
            counts.insert(string(&suite, "name")?, ids.len());
        }
    }
    if counts.is_empty() {
        return Ok(vec![]);
    }
    let report = paged(
        t,
        &format!("{base}/test_report"),
        &[],
        Some("test_suites"),
        10,
    )
    .await?;
    let mut out = Vec::new();
    for suite in report {
        let name = string(&suite, "name")?;
        let Some(count) = counts.get(&name) else {
            continue;
        };
        for case in array(&suite["test_cases"])? {
            if !matches!(case["status"].as_str(), Some("failed" | "error")) {
                continue;
            }
            let raw = case["system_output"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| case["stack_trace"].as_str())
                .unwrap_or("");
            let mut item =
                json!({"name":string(case,"name")?,"suite":name,"message":logs::test_message(raw)});
            if let Some(file) = case["file"].as_str().filter(|s| !s.is_empty()) {
                item["file"] = json!(file);
            }
            if *count > 1 {
                item["suiteJobCount"] = json!(count);
            }
            out.push(item);
        }
    }
    Ok(out)
}
async fn tree_page(
    t: &Transport,
    reference: &str,
    page: usize,
) -> Result<(Vec<Value>, Option<usize>, Option<usize>)> {
    let page = page.to_string();
    let res = t
        .request(
            Method::GET,
            "/repository/tree",
            &[
                ("ref", reference),
                ("recursive", "true"),
                ("per_page", "100"),
                ("page", &page),
            ],
            None,
            false,
            None,
            false,
        )
        .await?;
    let next = res.next_page()?;
    let total = res
        .headers
        .get("x-total-pages")
        .and_then(|h| h.to_str().ok())
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.parse::<usize>()
                .map_err(|_| ProviderError::invalid("invalid total page count"))
        })
        .transpose()?;
    let data = res.json()?;
    let files = array(&data)?
        .iter()
        .filter(|v| matches!(v["type"].as_str(), Some("tree" | "blob")))
        .map(|v| Ok(json!({"path":string(v,"path")?,"type":v["type"]})))
        .collect::<Result<Vec<_>>>()?;
    Ok((files, next, total))
}
/// Ask for the first page of the remaining IDs. Advancing offsets can skip
/// continuously visible projects when earlier memberships disappear.
async fn held_listing(
    t: &Transport,
    path: &str,
    query: &[(&str, &str)],
    cap: usize,
    mut observations: Option<&mut BotObservations>,
) -> Result<Vec<Value>> {
    let bad = || ProviderError::invalid("incomplete GitLab cutover inventory");
    let mut out = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    let mut paths = std::collections::HashSet::new();
    let mut total = None;
    let projects = path == "/projects";
    let mut high = 0u64;
    for _ in 0..MAX_PAGES {
        let mut params = query.to_vec();
        params.push(("page", "1"));
        if projects {
            if let Some(after) = ids.last() {
                params.push(("id_after", after.as_str()));
            }
        } else {
            for id in &ids {
                params.push(("skip_groups[]", id.as_str()));
            }
        }
        // Only a project page can hide a repository observation. Failures
        // during token and group prerequisites have no such outstanding read.
        if let Some(scan) = observations.as_deref_mut() {
            scan.pending_page = true;
        }
        let reply = t.inventory_page(path, &params).await?;
        if reply.status.as_u16() != 200 {
            if reply.status.is_client_error() || reply.status.is_server_error() {
                if let Some(scan) = observations.as_deref_mut() {
                    scan.pending_page = false;
                }
            }
            reply.check()?;
            return Err(bad());
        }
        let headers = reply.headers.clone();
        let data = reply.json()?;
        let rows = array(&data)?;
        if let Some(scan) = observations.as_deref_mut() {
            for row in rows {
                scan.observe(t, row, true)?;
                // Missing classification is not evidence of indirect access.
                if !row["permissions"]
                    .get("project_access")
                    .is_some_and(|access| {
                        access.is_null() || matches!(access["access_level"].as_u64(), Some(1..=100))
                    })
                {
                    scan.incomplete = true;
                }
            }
            scan.pending_page = false;
            if scan.incomplete {
                return Err(bad());
            }
        }
        let header = |key: &str| {
            let mut values = headers.get_all(key).iter();
            let first = values.next().ok_or_else(bad)?.to_str().map_err(|_| bad())?;
            if values.next().is_some() {
                return Err(bad());
            }
            Ok(first)
        };
        let remaining = header("x-total")?.parse::<usize>().map_err(|_| bad())?;
        if remaining > cap - out.len()
            || *total.get_or_insert(remaining) != out.len() + remaining
            || rows.len() != remaining.min(100)
            || header("x-page")? != "1"
            || header("x-next-page")? != if remaining > 100 { "2" } else { "" }
        {
            return Err(bad());
        }
        for row in rows {
            let key = row["id"].as_u64().filter(|n| *n > high).ok_or_else(bad)?;
            let route = string(
                row,
                if projects {
                    "path_with_namespace"
                } else {
                    "full_path"
                },
            )?;
            if route.is_empty() || !paths.insert(route.to_owned()) {
                return Err(bad());
            }
            high = key;
            ids.push(key.to_string());
            out.push(row.clone());
        }
        if remaining <= 100 {
            return Ok(out);
        }
    }
    Err(bad())
}

/// Root-path listing with GitLab offset pagination, refusing more than `cap` rows.
async fn root_listing(
    t: &Transport,
    path: &str,
    query: &[(&str, &str)],
    cap: usize,
    over_cap: &str,
    strict: bool,
    mut observations: Option<&mut BotObservations>,
) -> Result<Vec<Value>> {
    if strict {
        return held_listing(t, path, query, cap, observations).await;
    }
    let mut page = 1;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..MAX_PAGES {
        if !seen.insert(page) {
            return Err(ProviderError::invalid("provider pagination cycle"));
        }
        let page_s = page.to_string();
        let mut query = query.to_vec();
        query.push(("page", &page_s));
        let reply = t
            .request(Method::GET, path, &query, None, true, None, false)
            .await?;
        if reply.status.as_u16() != 200 {
            reply.check()?;
            return Err(ProviderError::invalid("invalid GitLab listing status"));
        }
        let next = reply.next_page();
        let data = reply.json()?;
        for entry in array(&data)? {
            if out.len() == cap {
                return Err(ProviderError::invalid(over_cap));
            }
            if let Some(scan) = observations.as_deref_mut() {
                scan.observe(t, entry, false)?;
            }
            out.push(entry.clone());
        }
        let Some(next) = next? else { return Ok(out) };
        page = next;
    }
    Err(ProviderError::invalid(over_cap))
}

fn numeric(value: &str) -> Result<&str> {
    if value.is_empty() || value.len() > 20 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ProviderError::invalid("invalid GitLab id"));
    }
    Ok(value)
}

fn access_level(value: &Value) -> Result<u64> {
    value["access_level"]
        .as_u64()
        .ok_or_else(|| ProviderError::invalid("membership has no access level"))
}

/// Direct memberships only. Inherited and shared access is dropped: the
/// direct-members lookup returns 404 for it, and `project_access` is null.
fn evidenced_member(member: &Value, user_id: &str, mut entry: Value) -> Result<Option<Value>> {
    if id(member, "id")? != user_id {
        return Err(ProviderError::invalid("unexpected bot membership"));
    }
    if member["state"] != "active"
        || member
            .get("membership_state")
            .is_some_and(|s| s != "active")
    {
        return Ok(None);
    }
    let expiry = super::pat::gitlab_date(member.get("expires_at"))
        .map_err(|_| ProviderError::invalid("missing membership deadline"))?;
    entry["membershipExpiresAt"] = json!(expiry);
    entry["accessLevel"] = json!(access_level(member)?);
    Ok(Some(entry))
}

const BOT_PROJECT_SCAN_CAP: usize = 10_000;
const BOT_OBSERVATION_BYTES_CAP: usize = 4 * 1024 * 1024;

struct BotObservations {
    entries: Vec<Value>,
    bytes: usize,
    incomplete: bool,
    pending_page: bool,
}

impl BotObservations {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            bytes: 2,
            incomplete: false,
            pending_page: false,
        }
    }

    fn observe(&mut self, t: &Transport, project: &Value, strict: bool) -> Result<()> {
        let observation = match super::pat::gitlab_observation(t, project, strict) {
            Ok(Some(observation)) => observation,
            Ok(None) => return Ok(()),
            Err(_) => {
                self.incomplete = true;
                return Ok(());
            }
        };
        let value = json!(observation);
        let bytes = value.to_string().len() + usize::from(!self.entries.is_empty());
        if self.entries.len() >= BOT_PROJECT_SCAN_CAP
            || self.bytes + bytes > BOT_OBSERVATION_BYTES_CAP
        {
            return Err(ProviderError::invalid(
                "GitLab repository observation limit exceeded",
            ));
        }
        self.bytes += bytes;
        self.entries.push(value);
        Ok(())
    }
}

async fn bot_coverage(t: &Transport, user_id: &str, evidence: bool, strict: bool) -> Result<Value> {
    let mut observations = BotObservations::new();
    if strict && !evidence {
        return Err(ProviderError::invalid("missing coverage evidence"));
    }
    let mut result = collect_bot_coverage(t, user_id, evidence, strict, &mut observations).await;
    if strict {
        if let Ok(value) = &mut result {
            value["paginationComplete"] = json!(true);
        }
    }
    let accounted =
        strict && result.is_err() && !observations.pending_page && !observations.incomplete;
    if observations.entries.is_empty() && !accounted {
        return result;
    }
    let mut value = result.unwrap_or_else(|error| {
        let denial = match super::pat::Denial::transport(error) {
            super::pat::Denial::Transient => super::pat::Denial::Transient,
            _ => super::pat::Denial::Unverified,
        };
        denial.value()
    });
    if accounted {
        value["observationsAccounted"] = json!(true);
    }
    value["repositoryObservations"] = json!(observations.entries);
    Ok(value)
}

async fn collect_bot_coverage(
    t: &Transport,
    user_id: &str,
    evidence: bool,
    strict: bool,
    observations: &mut BotObservations,
) -> Result<Value> {
    let user = numeric(user_id)?;
    let proof = if evidence {
        let (expiry, can_push) = super::pat::gitlab_token(t, user_id)
            .await
            .map_err(|denial| match denial {
                super::pat::Denial::CredentialRejected => {
                    ProviderError::class("unauthorized", "bot token rejected")
                }
                _ => ProviderError::invalid("cannot verify bot token"),
            })?;
        Some(json!({"canPush":can_push,"tokenExpiresAt":expiry.map(|d|d.date_naive().to_string())}))
    } else {
        None
    };
    let groups = root_listing(
        t,
        "/groups",
        &[
            ("min_access_level", "10"),
            ("per_page", "100"),
            ("order_by", "id"),
            ("sort", "asc"),
        ],
        2000,
        "the bot can see more than 2000 groups",
        strict,
        None,
    )
    .await?;
    let groups = groups
        .iter()
        .map(|group| Ok((id(group, "id")?, string(group, "full_path")?.to_lowercase())))
        .collect::<Result<Vec<_>>>()?;
    let mut entries = stream::iter(groups)
        .map(|(gid, path)| async move {
            let reply = t
                .request(
                    Method::GET,
                    &format!("/groups/{}/members/{user}", segment(&gid)?),
                    &[],
                    None,
                    true,
                    None,
                    false,
                )
                .await?;
            if reply.status.as_u16() == 404 {
                return Ok(None);
            }
            let member = reply.json()?;
            if evidence {
                return evidenced_member(&member, user_id, json!({"kind":"group","path":path}));
            }
            Ok(Some(
                json!({"kind":"group","path":path,"accessLevel":access_level(&member)?}),
            ))
        })
        .buffered(8)
        .try_collect::<Vec<Option<Value>>>()
        .await?
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    let projects = root_listing(
        t,
        "/projects",
        &[
            ("membership", "true"),
            ("simple", "false"),
            ("per_page", "100"),
            ("order_by", "id"),
            ("sort", "asc"),
        ],
        BOT_PROJECT_SCAN_CAP,
        "the bot can see more than 10000 projects",
        strict,
        evidence.then_some(&mut *observations),
    )
    .await?;
    if observations.incomplete {
        return Err(ProviderError::invalid(
            "cannot verify direct bot repository routes",
        ));
    }
    let projects = projects
        .into_iter()
        .filter(|p| !p["permissions"]["project_access"].is_null());
    let direct = stream::iter(projects)
        .map(|project| async move {
            let pid = id(&project, "id")?;
            let path = string(&project, "path_with_namespace")?.to_lowercase();
            let mut entry = json!({"kind":"project","projectId":pid,"path":path});
            if !evidence {
                let direct = &project["permissions"]["project_access"];
                entry["accessLevel"] = json!(access_level(direct)?);
                return Ok(Some(entry));
            }
            let route = format!("/projects/{}/members/{user}", segment(&pid)?);
            let reply = t
                .request(Method::GET, &route, &[], None, true, None, false)
                .await?;
            if reply.status.as_u16() == 404 {
                return Ok(None);
            }
            evidenced_member(&reply.json()?, user_id, entry)
        })
        .buffered(8)
        .try_collect::<Vec<Option<Value>>>()
        .await?;
    entries.extend(direct.into_iter().flatten());
    if entries.len() > 2000 {
        return Err(ProviderError::invalid(
            "the bot has more than 2000 direct memberships",
        ));
    }
    entries.sort_by(|a, b| {
        (a["path"].as_str(), a["kind"].as_str()).cmp(&(b["path"].as_str(), b["kind"].as_str()))
    });
    let mut result = json!({"memberships":entries});
    if let Some(proof) = proof {
        result["writeEvidence"] = proof;
    }
    Ok(result)
}

fn covered(entries: &[crate::types::GitlabCoverageEntry], path: &str) -> bool {
    entries.iter().any(|entry| {
        let base = entry.path.to_lowercase();
        match entry.kind {
            crate::types::GitlabNamespaceKind::Project => path == base,
            crate::types::GitlabNamespaceKind::Group => {
                path.len() > base.len()
                    && path.starts_with(&base)
                    && path.as_bytes()[base.len()] == b'/'
            }
        }
    })
}

/// Covered projects only, filtered before paginating. The cursor resumes right
/// after the last returned row, so a GitLab page boundary never skips or repeats one.
async fn bot_projects(
    t: &Transport,
    coverage: Vec<crate::types::GitlabCoverageEntry>,
    cursor: Option<crate::types::GitlabProjectsCursor>,
    page_size: Option<u32>,
) -> Result<Value> {
    let size = page_size.unwrap_or(100);
    if !(1..=100).contains(&size) {
        return Err(ProviderError::invalid("pageSize must be between 1 and 100"));
    }
    let size = size as usize;
    let (mut page, mut skip) = cursor.map_or((1, 0), |c| (c.gitlab_page as usize, c.skip as usize));
    if page == 0 || page > MAX_PAGES {
        return Err(ProviderError::invalid("invalid projects cursor"));
    }
    let mut out = Vec::new();
    for _ in 0..MAX_PAGES {
        let page_s = page.to_string();
        let reply = t
            .request(
                Method::GET,
                "/projects",
                &[
                    ("membership", "true"),
                    ("min_access_level", "30"),
                    ("simple", "true"),
                    ("per_page", "100"),
                    ("order_by", "id"),
                    ("sort", "asc"),
                    ("page", &page_s),
                ],
                None,
                true,
                None,
                false,
            )
            .await?;
        let next = reply.next_page()?;
        let data = reply.json()?;
        let items = array(&data)?;
        for (index, item) in items.iter().enumerate().skip(skip) {
            let path = string(item, "path_with_namespace")?;
            if !covered(&coverage, &path.to_lowercase()) {
                continue;
            }
            out.push(json!({
                "id":id(item, "id")?,
                "pathWithNamespace":path,
                "httpUrlToRepo":string(item, "http_url_to_repo")?,
                "defaultBranch":item["default_branch"].as_str(),
            }));
            if out.len() == size {
                let resume = if index + 1 < items.len() {
                    Some(json!({"gitlabPage":page,"skip":index + 1}))
                } else {
                    next.map(|n| json!({"gitlabPage":n,"skip":0}))
                };
                return Ok(json!({"projects":out,"nextCursor":resume}));
            }
        }
        match next {
            None => return Ok(json!({"projects":out,"nextCursor":Value::Null})),
            Some(n) if n > page => {
                page = n;
                skip = 0;
            }
            Some(_) => return Err(ProviderError::invalid("provider pagination cycle")),
        }
    }
    Ok(json!({"projects":out,"nextCursor":{"gitlabPage":page,"skip":0}}))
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
        GetCollaboratorPermission { .. } => Err(ProviderError::invalid(
            "GitHub collaborator permission operation is not supported on GitLab",
        )),
        GetMemberAccessLevel {
            user_id,
            expected_repository_id,
        } => {
            let bound = match expected_repository_id {
                Some(expected) => Some(t.bind_repository(&expected).await?),
                None => None,
            };
            let t = bound.as_ref().unwrap_or(t);
            let data = t
                .get(&format!("/members/all/{}", numeric(&user_id)?), &[])
                .await?;
            Ok(json!({"accessLevel":access_level(&data)?}))
        }
        GitlabBotIdentity => {
            let user = t
                .request(Method::GET, "/user", &[], None, true, None, false)
                .await?
                .json()?;
            let token = t
                .request(
                    Method::GET,
                    "/personal_access_tokens/self",
                    &[],
                    None,
                    true,
                    None,
                    false,
                )
                .await
                .and_then(Reply::json)
                .ok();
            Ok(json!({
                "userId":id(&user, "id")?,
                "username":string(&user, "username")?,
                "bot":user["bot"].as_bool().unwrap_or(false),
                "tokenExpiresAt":token.as_ref().and_then(|v| v["expires_at"].as_str()),
            }))
        }
        GitlabBotCoverage {
            user_id,
            include_evidence,
            cutover_pagination,
        } => {
            bot_coverage(
                t,
                &user_id,
                include_evidence == Some(true),
                cutover_pagination == Some(true),
            )
            .await
        }
        GitlabBotProjects {
            coverage,
            cursor,
            page_size,
        } => bot_projects(t, coverage, cursor, page_size).await,
        GitlabProjectLookup { path } => {
            let path = path.trim_matches('/');
            if path.split('/').count() < 2 {
                return Err(ProviderError::invalid("project path requires a namespace"));
            }
            let data = t
                .request(
                    Method::GET,
                    &format!("/projects/{}", segment(path)?),
                    &[],
                    None,
                    true,
                    None,
                    false,
                )
                .await?
                .json()?;
            Ok(json!({
                "id":id(&data, "id")?,
                "pathWithNamespace":string(&data, "path_with_namespace")?,
                "defaultBranch":data["default_branch"].as_str(),
            }))
        }
        CheckUserPushAccess { user_id, .. } => {
            let reply = t
                .request(
                    Method::GET,
                    &format!("/members/all/{}", segment(&user_id)?),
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
            let active = data["state"].as_str().is_none_or(|state| state == "active");
            let unexpired = data["expires_at"].as_str().is_none_or(|date| {
                date >= chrono::Utc::now().format("%Y-%m-%d").to_string().as_str()
            });
            Ok(
                json!({"allowed": id(&data, "id")? == user_id && active && unexpired && data["access_level"].as_u64().is_some_and(|level| level >= 30)}),
            )
        }
        RequestReviewers {
            number, user_id, ..
        } => {
            let pr = t.get(&format!("/merge_requests/{number}"), &[]).await?;
            if id(&pr["author"], "id")? == user_id || pr["state"] != "opened" {
                return Ok(Value::Null);
            }
            let owner = t
                .request(Method::GET, "/user", &[], None, true, None, false)
                .await?
                .json()?;
            if id(&owner, "id")? == user_id {
                return Ok(Value::Null);
            }
            let mut reviewers: Vec<String> = array(&pr["reviewers"])?
                .iter()
                .map(|user| id(user, "id"))
                .collect::<Result<_>>()?;
            if reviewers.contains(&user_id) {
                return Ok(Value::Null);
            }
            reviewers.push(user_id);
            t.json(
                Method::PUT,
                &format!("/merge_requests/{number}"),
                &[],
                Some(json!({"reviewer_ids":reviewers.iter().map(|id| id.parse::<u64>().map_err(|_| ProviderError::invalid("invalid reviewer id"))).collect::<Result<Vec<_>>>()?})),
            )
            .await?;
            Ok(Value::Null)
        }
        BranchRules { branch, .. } => {
            segment(&branch)?;
            let requirement = t.get("/push_rule", &[]).await.ok().and_then(|v| {
                if v.is_null() {
                    Some(false)
                } else {
                    match v.get("reject_unsigned_commits") {
                        Some(Value::Null) => Some(false),
                        Some(value) => value.as_bool(),
                        None => None,
                    }
                }
            });
            Ok(json!({"requiresSignedCommits":requirement}))
        }
        VerifyGitPatRepository {
            expected_repository_id,
            bot,
            ..
        } => {
            let mut observed = None;
            let result = super::pat::gitlab(
                t,
                expected_repository_id.as_deref(),
                bot.as_ref(),
                &mut observed,
            )
            .await;
            Ok(result.unwrap_or_else(|denial| super::pat::denied_value(denial, observed)))
        }
        Probe {
            expected_repository_id: Some(_),
        } => Err(ProviderError::invalid("unsupported probe")),
        Probe {
            expected_repository_id: None,
        } => {
            let data = t.get("", &[]).await?;
            Ok(
                json!({"gitProvider":"gitlab","defaultBranch":string(&data,"default_branch")?,"repoId":id(&data,"id")?}),
            )
        }
        ValidateCredentials { default_branch } => {
            let repo = t.get("", &[]).await?;
            t.get(
                &format!("/repository/branches/{}", segment(&default_branch)?),
                &[],
            )
            .await?;
            let user = t
                .request(Method::GET, "/user", &[], None, true, None, false)
                .await
                .and_then(Reply::json)
                .ok();
            Ok(
                json!({"repoId":id(&repo,"id")?,"login":user.as_ref().and_then(|v|v["username"].as_str()),"email":user.as_ref().and_then(|v|v["email"].as_str())}),
            )
        }
        CheckBranch { branch, .. } => {
            let res = t
                .request(
                    Method::GET,
                    &format!("/repository/branches/{}", segment(&branch)?),
                    &[],
                    None,
                    false,
                    None,
                    false,
                )
                .await?;
            if super::branch_is_missing(&res, bound.is_some(), "404 Branch Not Found") {
                return Ok(json!({"exists":false}));
            }
            res.check()?;
            if bound.is_some() {
                super::verify_branch(res, &branch, "id")?;
            }
            Ok(json!({"exists":true}))
        }
        PushBranch {
            branch_name,
            base_sha_or_ref,
            ..
        } => {
            // Resolve an explicit source by literal branch name, not GitLab's
            // generic create ref, which can also name a commit or tag.
            let source = if let Some(branch) = base_sha_or_ref
                .strip_prefix("refs/heads/")
                .filter(|_| bound.is_some())
            {
                resolve_branch(t, branch).await?
            } else {
                base_sha_or_ref
            };
            let data = t
                .json(
                    Method::POST,
                    "/repository/branches",
                    &[],
                    Some(json!({"branch":branch_name,"ref":source})),
                )
                .await?;
            Ok(json!({"branchName":string(&data,"name")?,"tipSha":string(&data["commit"],"id")?}))
        }
        RegisterWebhook {
            webhook_url,
            secret,
            signing_secret,
            defer_activation,
            registration_id,
            ..
        } => {
            register_hook_secret(&secret)?;
            if let Some(signing) = &signing_secret {
                register_hook_secret(signing)?;
            }
            let Some(signing_secret) = signing_secret else {
                let mut body = hook_body(webhook_url);
                set_hook_secret(&mut body, &secret);
                let data = t.json(Method::POST, "/hooks", &[], Some(body)).await?;
                return Ok(json!({"id":id(&data, "id")?}));
            };
            let mut body = hook_body(webhook_url.clone());
            let bound_callback = bound.is_some().then_some(webhook_url.as_str());
            for event in HOOK_EVENTS {
                body[*event] = json!(false);
            }
            set_hook_secret(&mut body, &signing_secret);
            if let Some(attempt) = registration_id {
                body["name"] = json!(format!("unc-registration:{attempt}"));
            }
            let created = t.json(Method::POST, "/hooks", &[], Some(body)).await;
            let data = match created {
                Ok(data) => data,
                Err(error) => {
                    return Err(cleanup_registration(t, bound_callback, None, error).await)
                }
            };
            let hook_id = match id(&data, "id") {
                Ok(id) => id,
                Err(error) => {
                    return Err(cleanup_registration(t, bound_callback, None, error).await)
                }
            };
            // A disabled candidate cannot emit events when a feature flag discards its key.
            let signed = data["signing_token_present"].as_bool() == Some(true);
            if defer_activation == Some(true) {
                return Ok(json!({"id":hook_id,"signed":signed,"pendingActivation":true}));
            }
            let selected_secret = if signed { &signing_secret } else { &secret };
            let registration: Result<Value> = async {
                let path = format!("/hooks/{}", segment(&hook_id)?);
                if !signed {
                    let mut body = hook_body(webhook_url.clone());
                    for event in HOOK_EVENTS {
                        body[*event] = json!(false);
                    }
                    set_hook_secret(&mut body, selected_secret);
                    if let Some(callback) = bound_callback {
                        super::assert_hook_callback(t, &path, callback).await?;
                    }
                    t.json(Method::PUT, &path, &[], Some(body)).await?;
                }
                let mut body = hook_body(webhook_url.clone());
                set_hook_secret(&mut body, selected_secret);
                if let Some(callback) = bound_callback {
                    super::assert_hook_callback(t, &path, callback).await?;
                }
                t.json(Method::PUT, &path, &[], Some(body)).await?;
                Ok(json!({"id":hook_id,"signed":signed}))
            }
            .await;
            match registration {
                Ok(value) => Ok(value),
                Err(error) if error.class == super::HOOK_CALLBACK_MISMATCH => Err(error),
                Err(error) => {
                    Err(cleanup_registration(t, bound_callback, Some(&hook_id), error).await)
                }
            }
        }
        FindWebhookRegistration {
            registration_id,
            webhook_url,
            ..
        } => {
            let marker = format!("unc-registration:{registration_id}");
            let hooks = paged(t, "/hooks", &[("per_page", "100")], None, MAX_PAGES).await?;
            let mut owned = None;
            for hook in hooks {
                if hook["name"].as_str() != Some(&marker) {
                    continue;
                }
                if hook["url"].as_str() != Some(&webhook_url) {
                    if bound.is_some() {
                        return Err(super::hook_callback_mismatch());
                    }
                    continue;
                }
                if owned.is_some() {
                    return Err(ProviderError::invalid(
                        "multiple hooks claim registration ownership",
                    ));
                }
                owned = Some(id(&hook, "id")?);
            }
            Ok(json!({"id":owned}))
        }
        UpdateWebhookEvents {
            webhook_id,
            webhook_url,
            secret,
            disabled,
            ..
        } => {
            if secret.is_empty() {
                return Err(ProviderError::invalid("missing GitLab webhook secret"));
            }
            register_hook_secret(&secret)?;
            let path = format!("/hooks/{}", segment(&webhook_id)?);
            let mut body = if bound.is_some() {
                super::assert_hook_callback(t, &path, &webhook_url).await?;
                hook_body(webhook_url)
            } else {
                let hook = t.get(&path, &[]).await?;
                hook_body(string(&hook, "url")?)
            };
            if disabled == Some(true) {
                for event in HOOK_EVENTS {
                    body[*event] = json!(false);
                }
            }
            set_hook_secret(&mut body, &secret);
            t.json(Method::PUT, &path, &[], Some(body)).await?;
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
                return Err(res.error(
                    "ambiguous",
                    "GitLab hook deletion returned 404; hook visibility is unknown".into(),
                ));
            }
            res.check()?;
            Ok(Value::Null)
        }
        ListRepoFiles { r#ref, .. } => {
            let r#ref = if bound.is_some() {
                resolve_branch(t, &r#ref).await?
            } else {
                r#ref
            };
            let (mut files, mut next, total) = tree_page(t, &r#ref, 1).await?;
            if let Some(total) = total {
                if total > MAX_PAGES {
                    return Err(ProviderError::invalid("provider pagination limit exceeded"));
                }
                let rest = stream::iter(2..=total)
                    .map(|page| tree_page(t, &r#ref, page))
                    .buffered(8)
                    .try_collect::<Vec<_>>()
                    .await?;
                for (page, _, _) in rest {
                    files.extend(page);
                }
            } else {
                let mut seen = std::collections::HashSet::from([1]);
                while let Some(page) = next {
                    if !seen.insert(page) || seen.len() > MAX_PAGES {
                        return Err(ProviderError::invalid("provider pagination limit exceeded"));
                    }
                    let (items, n, _) = tree_page(t, &r#ref, page).await?;
                    files.extend(items);
                    next = n;
                }
            }
            Ok(json!({"files":files,"truncated":false}))
        }
        FindPullRequests {
            expected_repository_id: _,
            head_branch,
            base_branch,
        } => {
            let items = paged(
                t,
                "/merge_requests",
                &[
                    ("state", "all"),
                    ("source_branch", &head_branch),
                    ("target_branch", &base_branch),
                    ("per_page", "100"),
                ],
                None,
                MAX_PAGES,
            )
            .await?;
            let mut out = Vec::new();
            for item in items {
                let number = item["iid"]
                    .as_u64()
                    .filter(|n| *n > 0)
                    .ok_or_else(|| ProviderError::invalid("missing MR number"))?;
                out.push(get_status(t, number).await?);
            }
            Ok(json!(out))
        }
        CreatePullRequest {
            expected_head_sha,
            expected_repository_id: _,
            head_branch,
            base_branch,
            title,
            body,
        } => {
            if let Some(expected) = expected_head_sha {
                let branch = t
                    .get(
                        &format!("/repository/branches/{}", segment(&head_branch)?),
                        &[],
                    )
                    .await?;
                if branch["name"] != head_branch || branch["commit"]["id"] != expected {
                    return Err(ProviderError::invalid("Pull request head changed"));
                }
            }
            let mut payload =
                json!({"source_branch":head_branch,"target_branch":base_branch,"title":title});
            if let Some(body) = body {
                payload["description"] = json!(body);
            }
            let data = t
                .json(Method::POST, "/merge_requests", &[], Some(payload))
                .await?;
            Ok(
                json!({"id":id(&data,"id")?,"number":data["iid"],"webUrl":string(&data,"web_url")?,"headSha":string(&data,"sha")?,"sourceRepositoryId":id(&data,"source_project_id").ok(),"targetRepositoryId":id(&data,"target_project_id").ok()}),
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
                payload["state_event"] = json!("close");
            }
            if let Some(title) = title {
                payload["title"] = json!(title);
            }
            if let Some(body) = body {
                payload["description"] = json!(body);
            }
            t.request(
                Method::PUT,
                &format!("/merge_requests/{number}"),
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
            // Optional race evidence; the target check right before the PUT
            // is mandatory and runs on the operation's own budget.
            let base_before = branch_head(t, &expected_base_branch).await;
            if get_status(t, number).await?["targetBranch"].as_str()
                != Some(expected_base_branch.as_str())
            {
                return Err(ProviderError::class(
                    "merge_target_changed",
                    "merge request no longer targets the authorized base branch",
                ));
            }
            let res = t
                .request(
                    Method::PUT,
                    &format!("/merge_requests/{number}/merge"),
                    &[],
                    Some(json!({"sha":expected_head_sha})),
                    false,
                    None,
                    false,
                )
                .await?;
            let status = res.status.as_u16();
            if [401, 403, 404, 405, 406, 409, 422].contains(&status) {
                // GitLab answers a lost target-branch race with the same
                // statuses as other refusals; only a moved target head shows it.
                if [405, 406, 422].contains(&status) {
                    if let Some(before) = base_before {
                        let after = branch_head(t, &expected_base_branch).await;
                        if after.is_some_and(|after| after != before) {
                            return Err(res.error(
                                "merge_raced",
                                res.message("target branch moved during merge"),
                            ));
                        }
                    }
                }
                return Err(res.error("merge_refused", res.message("provider refused merge")));
            }
            res.check().map_err(|e| t.uncertain(e))?;
            get_status(t, number).await.map_err(|e| ProviderError {
                class: "ambiguous",
                ..e
            })
        }
        ListOpenMergeRequests { target_branch } => {
            let items = paged(
                t,
                "/merge_requests",
                &[
                    ("state", "opened"),
                    ("target_branch", &target_branch),
                    ("per_page", "100"),
                    ("with_merge_status_recheck", "true"),
                ],
                None,
                MAX_PAGES,
            )
            .await?;
            Ok(json!(items.iter().map(|i|json!({"number":i["iid"],"targetBranch":i["target_branch"],"mergeStatus":merge_status(i)})).collect::<Vec<_>>()))
        }
        ReadCommitChecks {
            separate_pipelines,
            prove_tag_exclusions,
            retained_pipeline_ids,
            verify_empty_commit,
            expected_pull_request_id,
            sha,
            pull_request_number,
            ..
        } => {
            super::commit_checks::read(
                t,
                &sha,
                pull_request_number,
                verify_empty_commit == Some(true),
                expected_pull_request_id.as_deref(),
                separate_pipelines.map(|_| prove_tag_exclusions == Some(true)),
                &retained_pipeline_ids,
            )
            .await
        }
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
        ReadFailedJobDetails { id, .. } => {
            let trace_path = format!("/jobs/{}/trace", segment(&id)?);
            let trace = t.request(
                Method::GET,
                &trace_path,
                &[],
                None,
                false,
                Some("text/plain"),
                true,
            );
            let tests = failed_tests(t, &id);
            let (trace, tests) = tokio::join!(trace, tests);
            let mut out = json!({"annotations":[]});
            let trace = trace.and_then(|trace| {
                trace.check()?;
                Ok(trace)
            });
            let mut component_errors = Vec::new();
            match (trace, tests) {
                (Err(trace), Err(_)) => return Err(trace),
                (trace, tests) => {
                    match trace {
                        Ok(trace) => {
                            for (key, value) in logs::split(trace).as_object().unwrap() {
                                out[key] = value.clone();
                            }
                        }
                        Err(error) => {
                            component_errors.push(super::ci_component_error(t, "trace", &error))
                        }
                    }
                    match tests {
                        Ok(tests) if !tests.is_empty() => out["failedTests"] = json!(tests),
                        Ok(_) => {}
                        Err(error) => component_errors.push(super::ci_component_error(
                            t,
                            "testReport",
                            &error,
                        )),
                    }
                }
            }
            if !component_errors.is_empty() {
                out["componentErrors"] = json!(component_errors);
            }
            Ok(out)
        }
    }
}
