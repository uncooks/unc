//! CI progress follows the control plane's ci-settlement and ci-status contracts.
use chrono::{DateTime, Utc};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

fn timestamp(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    let parsed = DateTime::parse_from_rfc3339(value).or_else(|_| {
        let value = value
            .strip_suffix(" UTC")
            .map(|value| format!("{value} +0000"))
            .unwrap_or_else(|| value.to_owned());
        DateTime::parse_from_str(&value, "%Y-%m-%d %H:%M:%S %z")
    });
    parsed.ok().map(|date| {
        date.with_timezone(&Utc)
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string()
    })
}

fn job_progress(job: &Value, name: &str, key: String, status: &str, finished: &str) -> Value {
    let mut value = json!({"key":key,"name":name,"status":status});
    if job["id"].is_number() {
        value["id"] = job["id"].clone();
    }
    if let Some(start) = timestamp(&job["started_at"]) {
        value["startedAt"] = json!(start);
    }
    if let Some(finish) = timestamp(&job[finished]) {
        value["finishedAt"] = json!(finish);
    }
    value
}

pub(super) fn github_progress(run: &Value) -> Value {
    static ACTIONS_RUN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"/actions/runs/([0-9]+)/job/[0-9]+").unwrap());
    let name = run["name"].as_str().unwrap_or("CI");
    let key = if let Some(capture) = ACTIONS_RUN.captures(run["details_url"].as_str().unwrap_or(""))
    {
        format!("{}/{name}", &capture[1])
    } else if let Some(suite) = run["check_suite"]["id"].as_number() {
        format!("suite:{suite}/{name}")
    } else {
        name.to_owned()
    };
    let status = match run["status"].as_str() {
        Some("in_progress") => "running",
        Some("completed") => match run["conclusion"].as_str() {
            Some("success") => "success",
            Some("failure" | "timed_out" | "action_required") => "failure",
            _ => "cleared",
        },
        _ => "queued",
    };
    let mut job = job_progress(run, name, key, status, "completed_at");
    if status == "queued" {
        job.as_object_mut().unwrap().remove("startedAt");
    }
    // A GitHub re-run is a new check run, so a cleared one never resumes.
    if status == "cleared" {
        job["final"] = json!(true);
    }
    json!({"jobs":[job]})
}

pub(super) fn gitlab_progress(jobs: &[Value], pipeline_id: &Value) -> Value {
    let jobs = jobs
        .iter()
        .filter_map(|job| {
            let name = job["name"].as_str().filter(|name| !name.is_empty())?;
            let raw = job["status"].as_str()?;
            let status = match raw {
                "created" | "pending" | "waiting_for_resource" | "preparing" | "scheduled" => {
                    "queued"
                }
                "running" | "canceling" => "running",
                "success" => "success",
                "failed" if job["allow_failure"] == true => "cleared",
                "failed" => "failure",
                "skipped" | "canceled" | "manual" => "cleared",
                _ => return None,
            };
            let mut value = job_progress(job, name, name.into(), status, "finished_at");
            // GitLab resumes skipped/manual jobs under the same id; a canceled
            // job or an ignored failure only comes back as a retry with a new id.
            if status == "cleared"
                && (matches!(raw, "canceled" | "failed") || job["ignored_failure"] == true)
            {
                value["final"] = json!(true);
            }
            Some(value)
        })
        .collect::<Vec<_>>();
    let mut value = json!({"jobs":jobs});
    if pipeline_id.is_number() {
        value["pipelineId"] = pipeline_id.clone();
    }
    value
}
