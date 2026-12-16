//! Bounded, repository-bound CI inventory for one immutable commit.
use super::{github, gitlab, transport::*};
use crate::types::{GitProviderKind, ProviderResultFeature};
use reqwest::Method;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

const REQUEST_CAP: usize = 100;
const ITEM_CAP: usize = 10_000;
const NAME_CAP: usize = 256;
const MISSING_COMMIT_CLASS: &str = "ci_missing_commit";

pub(super) fn validate_sha(sha: &str) -> Result<()> {
    if sha.len() != 40 || !sha.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(ProviderError::invalid("invalid CI commit SHA"));
    }
    Ok(())
}
fn missing_commit(reply: &Reply, allowed: bool) -> Result<()> {
    if allowed
        && reply.status.as_u16() == 422
        && serde_json::from_slice::<Value>(&reply.bytes)
            .ok()
            .is_some_and(|body| {
                body["message"]
                    .as_str()
                    .is_some_and(|message| message.starts_with("No commit found for SHA"))
            })
    {
        return Err(ProviderError::class(
            MISSING_COMMIT_CLASS,
            "commit not found",
        ));
    }
    Ok(())
}
fn incomplete() -> ProviderError {
    ProviderError::class("ci_inventory_unknown", "CI inventory incomplete")
}
fn bounded_to(s: &str, limit: usize) -> String {
    let mut units = 0;
    s.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= limit
        })
        .collect()
}
fn bounded(s: &str) -> String {
    bounded_to(s, NAME_CAP)
}
fn name(data: &Value) -> String {
    bounded(
        data["name"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("CI"),
    )
}
fn numeric_id(data: &Value) -> Result<u64> {
    id(data, "id")?
        .parse::<u64>()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(incomplete)
}
fn item(
    kind: &str,
    data: &Value,
    attempt: Option<u64>,
    status: &str,
    conclusion: Option<&str>,
) -> Result<Value> {
    Ok(
        json!({"kind":kind,"id":numeric_id(data)?.to_string(),"attempt":attempt,
        "name":name(data),"status":status,"conclusion":conclusion}),
    )
}
fn github_state(data: &Value) -> (&'static str, Option<&'static str>) {
    match data["status"].as_str() {
        Some("queued" | "requested" | "waiting" | "pending") => ("queued", None),
        Some("in_progress") => ("in_progress", None),
        Some("completed") => (
            "completed",
            Some(match data["conclusion"].as_str() {
                Some("success") => "success",
                Some("failure") => "failure",
                Some("timed_out") => "timed_out",
                Some("cancelled") => "cancelled",
                Some("action_required") => "action_required",
                Some("neutral") => "neutral",
                Some("skipped") => "skipped",
                _ => "unknown",
            }),
        ),
        _ => ("unknown", Some("unknown")),
    }
}
fn gitlab_state(data: &Value) -> (&'static str, Option<&'static str>) {
    match data["status"].as_str() {
        Some(
            "created"
            | "pending"
            | "waiting_for_resource"
            | "waiting_for_callback"
            | "preparing"
            | "scheduled",
        ) => ("queued", None),
        Some("running" | "canceling") => ("in_progress", None),
        Some("success") => ("completed", Some("success")),
        Some("failed") if data["allow_failure"] == true => ("completed", Some("skipped")),
        Some("failed") => ("completed", Some("failure")),
        Some("canceled") => ("completed", Some("cancelled")),
        Some("skipped" | "manual") => ("completed", Some("skipped")),
        _ => ("unknown", Some("unknown")),
    }
}
struct Inventory<'a> {
    t: &'a Transport,
    requests: usize,
    observed: usize,
    items: Vec<Value>,
    settlements: Vec<Value>,
    failed_jobs: Vec<Value>,
    // Only bound MR reads emit evidence. JSON null proves an explicit absence.
    mr_pipeline_id: Option<Value>,
    common_pipeline_ids: Option<Vec<String>>,
    common_replacements: Vec<Value>,
    excluded_tags: Option<Vec<String>>,
}
impl<'a> Inventory<'a> {
    fn new(t: &'a Transport) -> Self {
        // Repository binding consumes the first request in the operation's budget.
        Self {
            t,
            requests: 1,
            observed: 0,
            items: vec![],
            settlements: vec![],
            failed_jobs: vec![],
            mr_pipeline_id: None,
            common_pipeline_ids: None,
            common_replacements: vec![],
            excluded_tags: None,
        }
    }
    async fn request(&mut self, path: &str, query: &[(&str, &str)]) -> Result<Reply> {
        if self.requests >= REQUEST_CAP {
            return Err(incomplete());
        }
        self.requests += 1;
        self.t
            .request(Method::GET, path, query, None, false, None, false)
            .await
    }
    async fn get(&mut self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        self.request(path, query).await?.json()
    }
    async fn pages(
        &mut self,
        path: &str,
        query: &[(&str, &str)],
        key: Option<&str>,
    ) -> Result<Vec<Value>> {
        self.pages_allow_missing_commit(path, query, key, false)
            .await
    }

    async fn pages_allow_missing_commit(
        &mut self,
        path: &str,
        query: &[(&str, &str)],
        key: Option<&str>,
        allow_missing_commit: bool,
    ) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        let mut page = 1;
        let mut seen = HashSet::new();
        loop {
            if !seen.insert(page) {
                return Err(incomplete());
            }
            let page_s = page.to_string();
            let mut query = query.to_vec();
            query.extend([("per_page", "100"), ("page", &page_s)]);
            let reply = self.request(path, &query).await?;
            missing_commit(&reply, allow_missing_commit)?;
            reply.check()?;
            let next = if self.t.provider == GitProviderKind::Github {
                github::link_next_page(&reply)?
            } else {
                reply.next_page().map_err(|_| incomplete())?
            };
            let data = reply.json()?;
            let values = array(key.map(|key| &data[key]).unwrap_or(&data))?;
            self.observed += values.len();
            if self.observed > ITEM_CAP {
                return Err(incomplete());
            }
            out.extend(values.iter().cloned());
            match next {
                Some(next) => page = next,
                None => {
                    // JSON totals also fence silently incomplete list responses.
                    if let Some(total) = data["total_count"].as_u64() {
                        if total > out.len() as u64 {
                            return Err(incomplete());
                        }
                    }
                    return Ok(out);
                }
            }
        }
    }
    // Reached only after every required collection completed successfully.
    fn finish(self) -> Value {
        if self.items.len() > ITEM_CAP {
            return json!({"status":"unknown"});
        }
        let mut result = json!({"status":"ok","items":self.items,"settlements":self.settlements,"failedJobs":self.failed_jobs});
        if let Some(ids) = self.common_pipeline_ids {
            result["commonPipelineIds"] = json!(ids);
            if !self.common_replacements.is_empty() {
                result["commonReplacements"] = json!(self.common_replacements);
            }
        }
        if let Some(tags) = self.excluded_tags {
            result["excludedTagPipelineIds"] = json!(tags);
        }
        if let Some(id) = self.mr_pipeline_id {
            result["mrPipelineId"] = id;
        }
        result
    }
}

pub(super) async fn read(
    t: &Transport,
    sha: &str,
    pr: Option<u64>,
    verify_empty: bool,
    expected_mr_id: Option<&str>,
    scoped_tag_proof: Option<bool>,
    retained: &[String],
) -> Result<Value> {
    validate_sha(sha)?;
    let sha = sha.to_ascii_lowercase();
    let mut inventory = Inventory::new(t);
    if let Some(prove_tags) = scoped_tag_proof {
        inventory.excluded_tags = prove_tags.then(Vec::new);
        inventory.common_pipeline_ids = Some(vec![]);
    }
    let result = match t.provider {
        GitProviderKind::Github => read_github(&mut inventory, &sha).await,
        GitProviderKind::Gitlab => {
            read_gitlab(
                &mut inventory,
                &sha,
                pr,
                verify_empty,
                expected_mr_id,
                retained,
            )
            .await
        }
    };
    match result {
        Ok(()) => Ok(inventory.finish()),
        Err(error) if error.class == MISSING_COMMIT_CLASS => Ok(json!({"status":"missing_commit"})),
        Err(error) if matches!(error.class, "ci_inventory_unknown" | "invalid") => {
            Ok(json!({"status":"unknown"}))
        }
        Err(error) => Err(error),
    }
}

async fn read_github(i: &mut Inventory<'_>, sha: &str) -> Result<()> {
    let workflows = i
        .pages("/actions/runs", &[("head_sha", sha)], Some("workflow_runs"))
        .await?;
    // A new workflow invocation on the same SHA supersedes its previous invocation,
    // but independent workflow/event/branch lanes remain part of the inventory.
    let mut latest_workflows: BTreeMap<(String, String, String), Value> = BTreeMap::new();
    let mut workflow_suites = HashSet::new();
    for run in workflows {
        if run["head_sha"] != sha {
            return Err(incomplete());
        }
        if let Ok(suite) = id(&run, "check_suite_id") {
            workflow_suites.insert(suite);
        }
        let key = (
            id(&run, "workflow_id")?,
            string(&run, "event")?,
            run["head_branch"].as_str().unwrap_or("").into(),
        );
        let rank = (numeric_id(&run)?, run["run_attempt"].as_u64().unwrap_or(0));
        if latest_workflows.get(&key).is_none_or(|old| {
            rank > (
                numeric_id(old).unwrap_or(0),
                old["run_attempt"].as_u64().unwrap_or(0),
            )
        }) {
            latest_workflows.insert(key, run);
        }
    }
    let mut current_suites = HashSet::new();
    let mut suite_attempts = BTreeMap::new();
    for run in latest_workflows.values() {
        let attempt = run["run_attempt"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(incomplete)?;
        let suite = id(run, "check_suite_id")?;
        current_suites.insert(suite.clone());
        suite_attempts.insert(suite, attempt);
        let (status, conclusion) = github_state(run);
        i.items.push(item(
            "workflow_run",
            run,
            Some(attempt),
            status,
            conclusion,
        )?);
    }
    let allow_missing_commit =
        i.t.result_features
            .contains(&ProviderResultFeature::MissingCommit);
    let checks = async {
        let suites = i
            .pages_allow_missing_commit(
                &format!("/commits/{sha}/check-suites"),
                &[],
                Some("check_suites"),
                allow_missing_commit,
            )
            .await?;
        let mut suite_items = Vec::new();
        for suite in suites {
            if suite["head_sha"] != sha {
                return Err(incomplete());
            }
            let id = numeric_id(&suite)?.to_string();
            if workflow_suites.contains(&id) && !current_suites.contains(&id) {
                continue;
            }
            let (status, conclusion) = github_state(&suite);
            suite_items.push(item(
                "suite",
                &suite,
                suite_attempts.get(&id).copied(),
                status,
                conclusion,
            )?);
        }
        let runs = i
            .pages(
                &format!("/commits/{sha}/check-runs"),
                &[("filter", "latest")],
                Some("check_runs"),
            )
            .await?;
        Ok::<_, ProviderError>((suite_items, runs))
    }
    .await;
    match checks {
        Ok((suite_items, runs)) => {
            i.items.extend(suite_items);
            for run in runs {
                if run["head_sha"] != sha {
                    return Err(incomplete());
                }
                let suite = id(&run["check_suite"], "id").ok();
                if suite
                    .as_ref()
                    .is_some_and(|id| workflow_suites.contains(id) && !current_suites.contains(id))
                {
                    continue;
                }
                let attempt = suite
                    .as_ref()
                    .and_then(|id| suite_attempts.get(id))
                    .copied();
                append_github_run(i, run, attempt)?;
            }
        }
        Err(error) if github::checks_forbidden(&error) => {
            // Verify the commit even when the visible Actions and status inventories are empty.
            let reply = i
                .request(&format!("/commits/{sha}"), &[("per_page", "1")])
                .await?;
            missing_commit(&reply, allow_missing_commit)?;
            if reply.json()?["sha"] != sha {
                return Err(incomplete());
            }
            read_github_jobs(i, sha, latest_workflows.values()).await?;
        }
        Err(error) => return Err(error),
    }
    let statuses = i
        .pages(&format!("/commits/{sha}/status"), &[], Some("statuses"))
        .await?;
    let mut latest = BTreeMap::new();
    for status in statuses {
        let context = string(&status, "context")?;
        let revision = numeric_id(&status)?;
        if revision > 9_007_199_254_740_991 {
            return Err(incomplete());
        }
        if latest
            .get(&context)
            .is_none_or(|old| revision > numeric_id(old).unwrap_or(0))
        {
            latest.insert(context, status);
        }
    }
    let mut keys = HashSet::new();
    for (context, mut data) in latest {
        let key = format!("status:{}", bounded_to(&context, NAME_CAP - 7));
        if !keys.insert(key.clone()) {
            return Err(incomplete());
        }
        data["name"] = json!(bounded(&context));
        let revision = numeric_id(&data)?;
        let (status, conclusion, kind, progress) = match data["state"].as_str() {
            Some("error" | "failure") => ("completed", Some("failure"), "completed", "failure"),
            Some("success") => ("completed", Some("success"), "completed", "success"),
            Some("pending") => ("queued", None, "running", "queued"),
            _ => ("unknown", Some("unknown"), "running", "queued"),
        };
        i.items
            .push(item("status", &data, None, status, conclusion)?);
        let mut settlement = json!({"kind":kind,"statusRevision":revision,
            "progress":{"jobs":[{"key":key,"id":revision,"name":key,"status":progress}]}});
        if kind == "running" {
            settlement["running"] = json!([key]);
        } else {
            settlement["succeeded"] = if conclusion == Some("success") {
                json!([key])
            } else {
                json!([])
            };
            settlement["failed"] = if conclusion == Some("failure") {
                json!([key])
            } else {
                json!([])
            };
            settlement["failedJobs"] = json!([]);
            settlement["cleared"] = json!([]);
        }
        i.settlements.push(settlement);
    }
    Ok(())
}

fn append_github_run(i: &mut Inventory<'_>, mut run: Value, attempt: Option<u64>) -> Result<()> {
    run["name"] = json!(name(&run));
    let (status, conclusion) = github_state(&run);
    i.items
        .push(item("run", &run, attempt, status, conclusion)?);
    if matches!(
        conclusion,
        Some("failure" | "timed_out" | "action_required" | "cancelled")
    ) {
        i.failed_jobs.push(
            json!({"checkName":name(&run),"jobId":numeric_id(&run)?.to_string(),"name":name(&run)}),
        );
    }
    if let Some(output) = run["output"].as_object_mut() {
        for key in ["title", "summary"] {
            if let Some(text) = output.get(key).and_then(Value::as_str) {
                output.insert(
                    key.into(),
                    json!(text.chars().take(16_384).collect::<String>()),
                );
            }
        }
    }
    i.settlements.push(github::settlement(&run));
    Ok(())
}

/// Actions jobs and commit statuses are the visible inventory when Checks is denied.
async fn read_github_jobs<'a>(
    i: &mut Inventory<'_>,
    sha: &str,
    workflows: impl Iterator<Item = &'a Value>,
) -> Result<()> {
    let mut seen = HashSet::new();
    for run in workflows {
        let run_id = numeric_id(run)?;
        let attempt = run["run_attempt"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or_else(incomplete)?;
        let jobs = i
            .pages(
                &format!("/actions/runs/{run_id}/jobs"),
                &[("filter", "latest")],
                Some("jobs"),
            )
            .await?;
        for job in jobs {
            let job_id = github::actions_check_id(&job).ok_or_else(incomplete)?;
            if job["run_id"].as_u64() != Some(run_id)
                || job["head_sha"] != sha
                || job
                    .get("run_attempt")
                    .is_some_and(|n| !n.as_u64().is_some_and(|n| n > 0 && n <= attempt))
                || !seen.insert(job_id)
            {
                return Err(incomplete());
            }
            let check = json!({
                "id":job_id,
                "name":job["name"],
                "status":job["status"],
                "conclusion":job["conclusion"],
                "started_at":job["started_at"],
                "completed_at":job["completed_at"],
                "details_url":format!("/actions/runs/{run_id}/job/{job_id}"),
            });
            append_github_run(i, check, Some(attempt))?;
        }
    }
    Ok(())
}

async fn read_gitlab(
    i: &mut Inventory<'_>,
    sha: &str,
    pr: Option<u64>,
    verify_empty: bool,
    expected_mr_id: Option<&str>,
    retained: &[String],
) -> Result<()> {
    let pipelines = i
        .pages(
            "/pipelines",
            &[("sha", sha), ("order_by", "id"), ("sort", "desc")],
            None,
        )
        .await?;
    let mut latest = BTreeMap::new();
    let mut pipeline_sources = BTreeMap::new();
    let mut retained_branches = vec![];
    let mut optional = vec![];
    let scoped = i.common_pipeline_ids.is_some();
    let mut bound = None;
    for pipeline in pipelines {
        if pipeline["sha"] != sha {
            return Err(incomplete());
        }
        pipeline_sources.insert(numeric_id(&pipeline)?, string(&pipeline, "source")?);
        // Detached MR pipelines can share a ref and SHA with other requests.
        // Partition before applying latest-per-source selection.
        if scoped {
            if pipeline["source"] == "merge_request_event" {
                continue;
            }
            // A tag and branch can share ref, source and SHA. Check the
            // immutable pipeline's ref kind before reducing by (ref, source);
            // scope=branches alone collapses different sources on that ref.
            let id = numeric_id(&pipeline)?;
            let key = (string(&pipeline, "ref")?, string(&pipeline, "source")?);
            // Verify retained clocks even when they lose the reduction. A
            // higher id alone cannot distinguish a different lane or a tag.
            let requested = retained.contains(&id.to_string());
            if (!requested || i.excluded_tags.is_some())
                && latest
                    .get(&key)
                    .is_some_and(|p| numeric_id(p).is_ok_and(|newer| newer > id))
            {
                if requested {
                    optional.push((key, id));
                }
                continue;
            }
            let detail = i.get(&format!("/pipelines/{id}"), &[]).await?;
            if numeric_id(&detail)? != id
                || detail["sha"] != sha
                || detail["ref"] != pipeline["ref"]
                || detail["source"] != pipeline["source"]
            {
                return Err(incomplete());
            }
            if detail["tag"].as_bool().ok_or_else(incomplete)? {
                if requested {
                    if let Some(tags) = &mut i.excluded_tags {
                        tags.push(id.to_string());
                    }
                }
                continue;
            }
            if requested {
                retained_branches.push((key, id));
            }
        }
        select_pipeline(&mut latest, pipeline)?;
    }
    for (key, previous) in retained_branches {
        let current = numeric_id(latest.get(&key).ok_or_else(incomplete)?)?;
        if current > previous {
            i.common_replacements
                .push(json!({"previous":previous.to_string(),"current":current.to_string()}));
        }
    }
    if let Some(number) = pr {
        let mr = i.get(&format!("/merge_requests/{number}"), &[]).await?;
        let head = mr["diff_refs"]["head_sha"]
            .as_str()
            .or_else(|| mr["sha"].as_str());
        // The target may advance between witness discovery and this inventory read.
        if let Some(expected) = expected_mr_id {
            if numeric_id(&mr)?.to_string() != expected
                || mr["iid"].as_u64() != Some(number)
                || head != Some(sha)
                || (!mr["sha"].is_null() && mr["sha"] != sha)
            {
                return Err(incomplete());
            }
        }
        let pipeline = &mr["head_pipeline"];
        if expected_mr_id.is_some() && pipeline.is_null() {
            if mr.get("head_pipeline").is_none() {
                return Err(incomplete());
            }
            i.mr_pipeline_id = Some(Value::Null);
        }
        // A stale PR witness cannot lend authority to another head's pipeline.
        if head == Some(sha) && !pipeline.is_null() {
            let accepted = if pipeline["sha"] == sha {
                true
            } else if gitlab::synthetic_pipeline_ref(pipeline, number) {
                let pipeline_sha = string(pipeline, "sha")?;
                validate_sha(&pipeline_sha)?;
                let commit = i
                    .get(&format!("/repository/commits/{pipeline_sha}"), &[])
                    .await?;
                let parents = array(&commit["parent_ids"])?;
                parents.len() == 2 && parents[1] == sha
            } else {
                false
            };
            if expected_mr_id.is_some() {
                if !accepted {
                    return Err(incomplete());
                }
                i.mr_pipeline_id = Some(json!(numeric_id(pipeline)?.to_string()));
            }
            if accepted {
                let mut pipeline = pipeline.clone();
                // The MR snapshot can omit source. Reuse list evidence or read
                // the immutable pipeline rather than inventing a grouping lane.
                if !pipeline["source"].is_string() {
                    let pipeline_id = numeric_id(&pipeline)?;
                    if let Some(source) = pipeline_sources.get(&pipeline_id) {
                        pipeline["source"] = json!(source);
                    } else {
                        let detail = i.get(&format!("/pipelines/{pipeline_id}"), &[]).await?;
                        if numeric_id(&detail)? != pipeline_id || detail["sha"] != pipeline["sha"] {
                            return Err(incomplete());
                        }
                        pipeline = detail;
                    }
                }
                if scoped {
                    if pipeline["source"] != "merge_request_event"
                        && !latest.values().any(|p| p["id"] == pipeline["id"])
                    {
                        return Err(incomplete());
                    }
                    bound = Some(pipeline);
                } else {
                    select_pipeline(&mut latest, pipeline)?;
                }
            }
        }
    }
    if let Some(ids) = i.common_pipeline_ids.as_mut() {
        for p in latest.values() {
            ids.push(numeric_id(p)?.to_string());
        }
        if let Some(p) = bound {
            let id = numeric_id(&p)?.to_string();
            if !ids.contains(&id) {
                latest.insert((String::new(), id), p);
            }
        }
    }
    // A newer SHA lane can displace the MR snapshot. Retry rather than certify
    // a pipeline whose jobs and bridges will not be collected.
    if let Some(Value::String(id)) = &i.mr_pipeline_id {
        if !latest
            .values()
            .any(|pipeline| numeric_id(pipeline).is_ok_and(|n| n.to_string() == *id))
        {
            return Err(incomplete());
        }
    }
    for pipeline in latest.values() {
        let pipeline_id = numeric_id(pipeline)?.to_string();
        let start = i.items.len();
        let mut jobs = i
            .pages(
                &format!("/pipelines/{pipeline_id}/jobs"),
                &[("include_retried", "false")],
                None,
            )
            .await?;
        let mut bridges = i
            .pages(&format!("/pipelines/{pipeline_id}/bridges"), &[], None)
            .await?;
        jobs.retain(|job| job["retried"] != true);
        bridges.retain(|job| job["retried"] != true);
        // Names must agree across items, settlements and the progress identity.
        for job in jobs.iter_mut().chain(bridges.iter_mut()) {
            if let Some(text) = job["name"].as_str().filter(|s| !s.is_empty()) {
                job["name"] = json!(bounded(text));
            }
        }
        let bridge_ids: HashSet<_> = bridges.iter().map(numeric_id).collect::<Result<_>>()?;
        jobs.extend(bridges);
        // A terminal pipeline can contain an active retry; its items must not
        // claim settlement before the retry's current job is terminal.
        let mut effective = pipeline.clone();
        if jobs
            .iter()
            .any(|job| matches!(gitlab_state(job).0, "queued" | "in_progress"))
            && matches!(gitlab_state(pipeline).0, "completed")
        {
            effective["status"] = json!("running");
        }
        effective["name"] = json!(bounded(pipeline["ref"].as_str().unwrap_or("Pipeline")));
        let (status, conclusion) = if effective["status"] == "manual" {
            ("queued", None)
        } else {
            gitlab_state(&effective)
        };
        i.items
            .push(item("pipeline", &effective, None, status, conclusion)?);
        // The helper normalizes allow_failure and terminal pipeline allowances.
        let mut settlement = gitlab::pipeline_settlement(pipeline, &mut jobs);
        for job in &jobs {
            let job_id = numeric_id(job)?;
            let bridge = bridge_ids.contains(&job_id);
            let (status, conclusion) = gitlab_state(job);
            i.items.push(item(
                if bridge { "bridge" } else { "job" },
                job,
                None,
                status,
                conclusion,
            )?);
            if !bridge && matches!(conclusion, Some("failure" | "cancelled")) {
                i.failed_jobs.push(
                    json!({"checkName":name(job),"jobId":job_id.to_string(),"name":name(job)}),
                );
            }
        }
        if let Some(settlement) = settlement.as_mut() {
            if let Some(jobs) = settlement
                .get_mut("failedJobs")
                .and_then(Value::as_array_mut)
            {
                jobs.retain(|job| {
                    !job["id"]
                        .as_str()
                        .and_then(|id| id.parse::<u64>().ok())
                        .is_some_and(|id| bridge_ids.contains(&id))
                });
            }
        }
        if scoped {
            for entry in &mut i.items[start..] {
                entry["pipelineId"] = json!(pipeline_id);
            }
        }
        if let Some(settlement) = settlement {
            i.settlements.push(settlement);
        }
    }
    // A SHA filter on pipelines does not prove that the commit exists.
    if verify_empty && i.items.is_empty() {
        let reply = i
            .request(&format!("/repository/commits/{sha}"), &[])
            .await?;
        if reply.status.as_u16() == 404
            && serde_json::from_slice::<Value>(&reply.bytes)
                .ok()
                .is_some_and(|body| body["message"] == "404 Commit Not Found")
        {
            if i.t
                .result_features
                .contains(&ProviderResultFeature::MissingCommit)
            {
                return Err(ProviderError::class(
                    MISSING_COMMIT_CLASS,
                    "commit not found",
                ));
            }
            return Err(incomplete());
        }
        if reply.json()?["id"] != sha {
            return Err(incomplete());
        }
    }
    // Spend remaining budget only after every required inventory read.
    // Unavailable historical detail proves neither replacement nor exclusion.
    for (key, previous) in optional {
        let Ok(detail) = i.get(&format!("/pipelines/{previous}"), &[]).await else {
            continue;
        };
        if numeric_id(&detail).ok() != Some(previous)
            || detail["sha"] != sha
            || detail["ref"] != key.0
            || detail["source"] != key.1
        {
            continue;
        }
        match detail["tag"].as_bool() {
            Some(true) => {
                if let Some(tags) = &mut i.excluded_tags {
                    tags.push(previous.to_string());
                }
            }
            Some(false) => {
                let current = numeric_id(latest.get(&key).ok_or_else(incomplete)?)?;
                i.common_replacements
                    .push(json!({"previous":previous.to_string(),"current":current.to_string()}));
            }
            None => {}
        }
    }
    Ok(())
}
fn select_pipeline(latest: &mut BTreeMap<(String, String), Value>, pipeline: Value) -> Result<()> {
    let key = (string(&pipeline, "ref")?, string(&pipeline, "source")?);
    let revision = numeric_id(&pipeline)?;
    if latest
        .get(&key)
        .is_none_or(|old| revision >= numeric_id(old).unwrap_or(0))
    {
        latest.insert(key, pipeline);
    }
    Ok(())
}
