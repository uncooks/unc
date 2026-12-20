use super::{transport::*, *};
use crate::types::GitAuthScheme;
use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{Response, StatusCode},
    Router,
};
use reqwest::Method;
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Debug, Clone)]
struct Event {
    method: String,
    uri: String,
    auth: Option<String>,
    authorization: Option<String>,
    private_token: Option<String>,
    api_version: Option<String>,
    accept: Option<String>,
    body: Value,
}
type Handler = Arc<dyn Fn(Event) -> Response<Body> + Send + Sync>;
fn response(status: u16, value: Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Body::from(value.to_string()))
        .unwrap()
}
fn raw(status: u16, body: impl Into<Body>) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(body.into())
        .unwrap()
}
async fn serve(State(handler): State<Handler>, req: Request) -> Response<Body> {
    let (parts, body) = req.into_parts();
    let bytes = to_bytes(body, 1024 * 1024).await.unwrap();
    handler(Event {
        method: parts.method.to_string(),
        uri: parts.uri.to_string(),
        auth: parts
            .headers
            .get("private-token")
            .or_else(|| parts.headers.get("authorization"))
            .map(|v| v.to_str().unwrap().into()),
        authorization: parts
            .headers
            .get("authorization")
            .map(|v| v.to_str().unwrap().into()),
        private_token: parts
            .headers
            .get("private-token")
            .map(|v| v.to_str().unwrap().into()),
        api_version: parts
            .headers
            .get("x-github-api-version")
            .map(|v| v.to_str().unwrap().into()),
        accept: parts
            .headers
            .get("accept")
            .map(|v| v.to_str().unwrap().into()),
        body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    })
}
async fn fake(
    provider: GitProviderKind,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    let scheme = match provider {
        GitProviderKind::Github => GitAuthScheme::GithubToken,
        GitProviderKind::Gitlab => GitAuthScheme::GitlabPrivateToken,
    };
    fake_with_scheme(provider, scheme, handler).await
}
async fn fake_with_scheme(
    provider: GitProviderKind,
    scheme: GitAuthScheme,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    fake_with_token(provider, scheme, "runtime-secret", handler).await
}
async fn fake_with_token(
    provider: GitProviderKind,
    scheme: GitAuthScheme,
    token: &str,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new()
        .fallback(serve)
        .with_state(Arc::new(handler) as Handler);
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let (repo, bound) = match provider {
        GitProviderKind::Github => ("https://github.com/o/r".into(), "https://github.com".into()),
        _ => (format!("{origin}/g/p"), origin.clone()),
    };
    let mut t = Transport::new(
        provider,
        &repo,
        &bound,
        token.into(),
        scheme,
        Instant::now(),
        120000,
        None,
        false,
    )
    .unwrap();
    // Test-only routing: production always derives this value from the bound origin.
    if provider == GitProviderKind::Github {
        t.base = url::Url::parse(&origin).unwrap();
    }
    (t, task)
}
#[tokio::test]
async fn frozen_clock_preserves_loopback_budget_until_explicit_advance() {
    crate::test_clock::frozen(async {
        let (mut t, task) = fake(GitProviderKind::Gitlab, |_| response(200, json!({}))).await;
        t.clock = crate::test_clock::now;
        let start = crate::test_clock::now();
        let budget = Duration::from_secs(1);
        t.deadline = start + budget;
        assert_eq!(t.get("", &[]).await.unwrap(), json!({}));
        assert_eq!(crate::test_clock::now(), start);
        assert_eq!(t.remaining().unwrap(), budget);

        let timer = tokio::time::timeout(budget, std::future::pending::<()>());
        tokio::pin!(timer);
        assert!(futures_util::poll!(timer.as_mut()).is_pending());
        // Cross the deadline and Tokio's millisecond timer rounding.
        tokio::time::advance(budget * 2).await;
        assert!(timer.await.is_err());
        assert_eq!(t.remaining().unwrap_err().class, "deadline");
        task.abort();
    })
    .await;
}

#[tokio::test]
async fn frozen_clock_releases_on_panic_and_cancellation() {
    use futures_util::FutureExt;
    let panic = std::panic::AssertUnwindSafe(crate::test_clock::frozen(async {
        panic!("clock cleanup probe")
    }))
    .catch_unwind()
    .await;
    assert!(panic.is_err());
    // pause() rejects an already paused clock.
    tokio::time::pause();
    tokio::time::resume();

    let mut cancelled = Box::pin(crate::test_clock::frozen(std::future::pending::<()>()));
    assert!(futures_util::poll!(cancelled.as_mut()).is_pending());
    drop(cancelled);
    tokio::time::pause();
    tokio::time::resume();
}

#[tokio::test]
async fn transport_origin_paths_auth_and_redirects() {
    assert!(Transport::new(
        GitProviderKind::Gitlab,
        "https://forge.example/g/p",
        "https://evil.example",
        "provider-mismatch-sentinel".into(),
        GitAuthScheme::GitlabPrivateToken,
        Instant::now(),
        100,
        None,
        false
    )
    .is_err());
    for value in [".", "..", "../evil", "a/../evil", "a\\..\\evil"] {
        assert!(segment(value).is_err(), "{value}");
    }
    assert_eq!(segment("g/sub/p.ext").unwrap(), "g%2Fsub%2Fp%2Eext");
    let (t, task) = fake(GitProviderKind::Gitlab, |e| {
        assert_eq!(e.auth.as_deref(), Some("runtime-secret"));
        assert!(e.uri.starts_with("/api/v4/projects/g%2Fp/"));
        Response::builder()
            .status(302)
            .header("location", "http://127.0.0.1:1/secret")
            .body(Body::empty())
            .unwrap()
    })
    .await;
    assert!(t.url("/%2E%2E", &[], false).is_err());
    assert!(t.url("/x?redirect=http://evil", &[], false).is_err());
    let r = t
        .request(
            Method::GET,
            "/repository/branches",
            &[],
            None,
            false,
            None,
            false,
        )
        .await
        .unwrap();
    assert_eq!(r.status, StatusCode::FOUND);
    assert_eq!(r.json().unwrap_err().class, "invalid");
    task.abort();
}
#[tokio::test]
async fn transport_error_classes_and_body_cap() {
    for (status, class) in [
        (401, "unauthorized"),
        (403, "forbidden"),
        (404, "not_found"),
        (409, "conflict"),
        (429, "rate_limited"),
        (503, "transient"),
        (422, "invalid"),
    ] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |_| {
            response(status, json!({"message":"runtime-secret"}))
        })
        .await;
        let error = t.get("", &[]).await.unwrap_err();
        assert_eq!(error.class, class);
        assert_eq!(error.http_status, Some(status));
        assert!(!error.message.contains("runtime-secret"));
        task.abort();
    }
    let (t, task) = fake(GitProviderKind::Gitlab, |_| {
        raw(200, "x".repeat(16 * 1024 * 1024 + 1))
    })
    .await;
    assert_eq!(t.get("", &[]).await.unwrap_err().class, "invalid");
    task.abort();
}
#[tokio::test]
async fn transport_deadline_counts_queue_and_mutation() {
    crate::test_clock::frozen(async {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = calls.clone();
        let (mut expired, task) = fake(GitProviderKind::Gitlab, move |_| {
            observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            response(200, json!({}))
        })
        .await;
        expired = Transport::new(
            GitProviderKind::Gitlab,
            &format!("{}/g/p", expired.base.origin().ascii_serialization()),
            &expired.base.origin().ascii_serialization(),
            "runtime-secret".into(),
            GitAuthScheme::GitlabPrivateToken,
            crate::test_clock::now() - Duration::from_secs(1),
            1,
            None,
            false,
        )
        .unwrap();
        expired.clock = crate::test_clock::now;
        assert_eq!(expired.get("", &[]).await.unwrap_err().class, "deadline");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        task.abort();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let started = Arc::new(tokio::sync::Notify::new());
        let (release, release_rx) = tokio::sync::watch::channel(false);
        let task = tokio::spawn({
            let started = started.clone();
            let release_rx = release_rx.clone();
            async move {
                axum::serve(
                    listener,
                    Router::new().fallback(move |request: Request| {
                        let started = started.clone();
                        let mut release_rx = release_rx.clone();
                        async move {
                            assert_eq!(request.method(), Method::POST);
                            started.notify_one();
                            // Sender drop also releases the response on test failure.
                            let _ = release_rx.wait_for(|released| *released).await;
                            "late"
                        }
                    }),
                )
                .await
                .unwrap();
            }
        });
        let mut t = Transport::new(
            GitProviderKind::Gitlab,
            &format!("{origin}/g/p"),
            &origin,
            "provider-timeout-sentinel".into(),
            GitAuthScheme::GitlabPrivateToken,
            crate::test_clock::now(),
            120000,
            None,
            false,
        )
        .unwrap();
        t.clock = crate::test_clock::now;
        let budget = Duration::from_millis(500);
        t.deadline = crate::test_clock::now() + budget;
        let request = t.json(Method::POST, "", &[], Some(json!({})));
        tokio::pin!(request);
        assert!(futures_util::poll!(request.as_mut()).is_pending());
        tokio::select! {
            _ = started.notified() => {}
            result = &mut request => panic!("mutation finished before POST admission: {result:?}"),
        }
        tokio::time::advance(budget / 2).await;
        assert!(futures_util::poll!(request.as_mut()).is_pending());
        // Cross the registered request deadline, including timer rounding.
        tokio::time::advance(budget * 2).await;
        assert_eq!(request.await.unwrap_err().class, "ambiguous");
        release.send_replace(true);
        task.abort();
    })
    .await;
}

fn pull() -> Value {
    json!({"id":1,"number":2,"iid":2,"state":"open","html_url":"https://github.com/o/r/pull/2","web_url":"https://forge.example/g/p/-/merge_requests/2","head":{"ref":"feature","sha":"b".repeat(40),"repo":{"id":17}},"base":{"ref":"main","repo":{"id":17}},"source_project_id":17,"target_project_id":17,"mergeable":true,"source_branch":"feature","target_branch":"main","sha":"b".repeat(40),"detailed_merge_status":"mergeable"})
}
// Shared REST payload fixtures expose both repository-path and immutable-id aliases.
// Identity tests use `fake` directly to inspect the unmodified request paths.
async fn fake_repository_aliases(
    provider: GitProviderKind,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    let scheme = match provider {
        GitProviderKind::Github => GitAuthScheme::GithubToken,
        GitProviderKind::Gitlab => GitAuthScheme::GitlabPrivateToken,
    };
    fake_repository_aliases_with_token(provider, scheme, "runtime-secret", handler).await
}
async fn fake_repository_aliases_with_token(
    provider: GitProviderKind,
    scheme: GitAuthScheme,
    token: &str,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    fake_with_token(provider, scheme, token, move |mut event| {
        if event.uri == "/repos/o/r" || event.uri == "/api/v4/projects/g%2Fp" {
            return response(200, json!({"id":17,"default_branch":"main"}));
        }
        event.uri = event
            .uri
            .replace("/repositories/17", "/repos/o/r")
            .replace("/api/v4/projects/17", "/api/v4/projects/g%2Fp");
        if event.uri.contains("/actions/runs?") {
            return response(200, json!({"workflow_runs":[]}));
        }
        if event.uri.contains("/check-suites?") {
            return response(200, json!({"check_suites":[]}));
        }
        if event.uri.contains("/commits/") && event.uri.contains("/status?") {
            return response(200, json!({"statuses":[]}));
        }
        if event.uri.contains("/pipelines?sha=") {
            return response(200, json!([]));
        }
        handler(event)
    })
    .await
}
fn check_runs_response(status: u16, mut data: Value) -> Response<Body> {
    for run in data["check_runs"].as_array_mut().unwrap() {
        if run.get("head_sha").is_none() {
            run["head_sha"] = json!("b".repeat(40));
        }
    }
    response(status, data)
}
async fn gh(t: &Transport, op: Value) -> Result<Value> {
    super::github::execute(t, serde_json::from_value(op).unwrap()).await
}
async fn gl(t: &Transport, op: Value) -> Result<Value> {
    super::gitlab::execute(t, serde_json::from_value(op).unwrap()).await
}
#[tokio::test]
async fn github_every_operation_and_payload() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let (t,task)=fake_repository_aliases(GitProviderKind::Github,move |e|{
        assert_eq!(e.auth.as_deref(),Some("Bearer runtime-secret"));
        let path=e.uri.split('?').next().unwrap().to_owned();let method=e.method.clone();
        sink.lock().unwrap().push(e);
        match (method.as_str(),path.as_str()) {
            ("GET","/repos/o/r")=>response(200,json!({"id":17,"default_branch":"main"})),
            ("GET","/user")=>response(200,json!({"login":"owner","email":null})),
            ("GET",p) if p.starts_with("/repos/o/r/branches/")=>response(200,json!({})),
            ("GET",p) if p.starts_with("/repos/o/r/git/ref/")=>response(200,json!({"object":{"type":"commit","sha":"a".repeat(40)}})),
            ("POST","/repos/o/r/git/refs")=>response(201,json!({})),
            ("POST","/repos/o/r/hooks")=>response(201,json!({"id":123})),
            ("DELETE","/repos/o/r/hooks/123")=>raw(204,Body::empty()),
            ("GET",p) if p.starts_with("/repos/o/r/git/trees/")=>response(200,json!({"tree":[{"path":"a","type":"blob"},{"path":"sub","type":"commit"},{"path":"dir","type":"tree"}],"truncated":true})),
            ("GET","/repos/o/r/pulls")=>response(200,json!([pull()])),
            ("GET","/repos/o/r/pulls/2")|("POST","/repos/o/r/pulls")=>response(200,pull()),
            ("PUT","/repos/o/r/pulls/2/merge")=>response(200,json!({"merged":true,"sha":"c".repeat(40)})),
            ("PATCH","/repos/o/r/pulls/2")|("POST","/repos/o/r/issues/2/comments")=>raw(204,Body::empty()),
            ("GET",p) if p.ends_with("/check-runs")=>check_runs_response(200,json!({"check_runs":[]})),
            ("GET","/repos/o/r/check-runs/99/annotations")=>response(200,json!([])),
            ("GET","/repos/o/r/check-runs/99")=>response(200,json!({"details_url":"https://circle.example/check"})),
            _=>panic!("unexpected {method} {path}")
        }
    }).await;
    for (op, expected) in [
        (
            json!({"type":"probe"}),
            json!({"gitProvider":"github","defaultBranch":"main","repoId":"17"}),
        ),
        (
            json!({"type":"validateCredentials","defaultBranch":"main"}),
            json!({"login":"owner","email":null,"repoId":"17"}),
        ),
        (
            json!({"type":"checkBranch","branch":"main"}),
            json!({"exists":true}),
        ),
        (
            json!({"type":"pushBranch","branchName":"new","baseShaOrRef":"main"}),
            json!({"branchName":"new","tipSha":"a".repeat(40)}),
        ),
        (
            json!({"type":"registerWebhook","webhookUrl":"https://unc.example/hook","secret":"unc-owned"}),
            json!({"id":"123"}),
        ),
        (
            json!({"type":"deleteWebhook","webhookId":"123"}),
            Value::Null,
        ),
        (
            json!({"type":"listRepoFiles","ref":"a".repeat(40)}),
            json!({"files":[{"path":"a","type":"blob"},{"path":"dir","type":"tree"}],"truncated":true}),
        ),
        (
            json!({"type":"findPullRequests","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main"}),
            json!([super::github::status(&pull(), true).unwrap()]),
        ),
        (
            json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main","title":"title","body":"body"}),
            json!({"id":"1","number":2,"webUrl":"https://github.com/o/r/pull/2","headSha":"b".repeat(40),"sourceRepositoryId":"17","targetRepositoryId":"17"}),
        ),
        (
            json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"title":"edit","body":"edit body"}),
            Value::Null,
        ),
        (
            json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"state":"closed"}),
            Value::Null,
        ),
        (
            json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
            super::github::status(&pull(), false).unwrap(),
        ),
        (
            json!({"type":"listOpenMergeRequests","targetBranch":"main"}),
            json!([]),
        ),
        (
            json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}),
            json!({"status":"ok","items":[],"settlements":[],"failedJobs":[]}),
        ),
        (
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"99"}),
            json!({"annotations":[]}),
        ),
    ] {
        assert_eq!(gh(&t, op.clone()).await.unwrap(), expected, "{op}");
    }
    let merged = gh(
        &t,
        json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"}),
    )
    .await
    .unwrap();
    assert_eq!(merged["state"], "merged");
    assert_eq!(merged["mergeCommitSha"], "c".repeat(40));
    let events = events.lock().unwrap();
    assert!(events
        .iter()
        .any(|e| e.body == json!({"ref":"refs/heads/new","sha":"a".repeat(40)})));
    assert!(events
        .iter()
        .any(|e| e.body == json!({"sha":"b".repeat(40)})));
    assert!(events
        .iter()
        .any(|e| e.method == "PATCH" && e.body == json!({"title":"edit","body":"edit body"})));
    assert!(events
        .iter()
        .any(|e| e.method == "PATCH" && e.body == json!({"state":"closed"})));
    task.abort();
}
#[tokio::test]
async fn github_webhook_delete_distinguishes_missing_from_deleted() {
    for status in [200, 204, 404, 401, 403] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            assert_eq!(e.method, "DELETE");
            assert_eq!(e.uri, "/repos/o/r/hooks/123");
            raw(status, Body::empty())
        })
        .await;
        let result = gh(&t, json!({"type":"deleteWebhook","webhookId":"123"})).await;
        match status {
            200 | 204 => assert_eq!(result.unwrap(), Value::Null),
            404 => assert_eq!(result.unwrap(), json!({"notFound":true})),
            _ => {
                let error = result.unwrap_err();
                assert_eq!(error.http_status, Some(status));
                assert_eq!(
                    error.class,
                    if status == 401 {
                        "unauthorized"
                    } else {
                        "forbidden"
                    }
                );
            }
        }
        task.abort();
    }
}
#[tokio::test]
async fn github_merge_refusal_ambiguity_and_webhook_404() {
    for status in [401, 403, 404, 405, 409, 422, 500] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.method == "PUT" {
                response(status, json!({"message":"refusal"}))
            } else {
                response(200, pull())
            }
        })
        .await;
        let error = gh(
            &t,
            json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"}),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.class,
            if status == 500 {
                "ambiguous"
            } else {
                "merge_refused"
            }
        );
        task.abort();
    }
    let (t, task) = fake(GitProviderKind::Github, |_| response(404, json!({}))).await;
    assert_eq!(
        gh(&t, json!({"type":"deleteWebhook","webhookId":"1"}))
            .await
            .unwrap(),
        json!({"notFound":true})
    );
    assert_eq!(
        gh(&t, json!({"type":"checkBranch","branch":"missing"}))
            .await
            .unwrap(),
        json!({"exists":false})
    );
    task.abort();
}

#[tokio::test]
async fn github_merge_refusal_diagnostic_distinguishes_body_http_and_proxy_failures() {
    for status in [200, 405, 409, 503] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.method != "PUT" {
                return response(200, pull());
            }
            if status == 503 {
                return raw(503, "<html>unselected proxy details</html>");
            }
            response(
                status,
                json!({"merged":false,"message":"Merge refused at https://private.example/path runtime-secret","private":"unselected"}),
            )
        })
        .await;
        let error = gh(
            &t,
            json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"}),
        )
        .await
        .unwrap_err();
        let result = super::error_result(error);
        assert_eq!(result["ok"], false);
        let error = &result["error"];
        assert_eq!(
            error.get("httpStatus"),
            (status != 200).then(|| json!(status)).as_ref()
        );
        assert_eq!(
            error["publicCode"],
            match status {
                409 => "merge_conflict",
                503 => "provider_unavailable",
                _ => "unknown",
            }
        );
        if status == 503 {
            assert!(error.get("diagnostic").is_none());
        } else {
            assert_eq!(error["class"], "merge_refused");
            assert_eq!(error["diagnostic"], "Merge refused at [url] [redacted]");
        }
        task.abort();
    }
}
#[tokio::test]
async fn github_paginated_checks_and_logs_redact_opened_token() {
    let (t,task)=fake_repository_aliases(GitProviderKind::Github,|e|{
        if e.uri=="/repos/o/r/pulls/2" {return response(200,pull());}
        if e.uri.contains("/commits/") {
            assert!(e.uri.contains("filter=latest"));
            let second=e.uri.contains("page=2");
            let mut res=check_runs_response(200,json!({"check_runs":[{"id":if second {2} else {1},"name":if second {"lint"} else {"test"},"status":"completed","conclusion":if second {"success"} else {"failure"},"output":{"title":"tests failed","summary":"summary"}}]}));
            if !second {res.headers_mut().insert("link","<https://api.github.com/ignored?page=2>; rel=\"next\"".parse().unwrap());}
            return res;
        }
        if e.uri.contains("/annotations?") {return response(200,json!([{"path":"a.ts","start_line":5,"message":"bad"}]));}
        if e.uri.ends_with("/check-runs/9") {return response(200,json!({"details_url":"https://github.com/o/r/actions/runs/123/job/456?pr=2"}));}
        if e.uri.ends_with("/actions/jobs/456/logs") {
            return raw(200,"2026-01-01T01:02:03.123Z ##[group]Run test\n2026-01-01T01:02:03.123Z test\n2026-01-01T01:02:03.123Z shell: bash\n##[endgroup]\n##[error]runtime-secret token=other ghp_abcdef\n##[error]Process completed with exit code 1.\n");
        }
        panic!("{}",e.uri);
    }).await;
    let checks = gh(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
        .await
        .unwrap();
    assert_eq!(checks["settlements"].as_array().unwrap().len(), 2);
    assert_eq!(checks["settlements"][0]["failedJobs"][0]["id"], "1");
    assert_eq!(checks["status"], "ok");
    let details = gh(
        &t,
        json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
    )
    .await
    .unwrap();
    assert_eq!(details["annotations"][0]["line"], 5);
    let text = details["logText"].as_str().unwrap();
    assert!(!text.contains("runtime-secret"));
    assert!(!text.contains("ghp_"));
    assert!(!text.contains("token=other"));
    assert_eq!(details["failedStep"]["command"], "test");
    task.abort();
}
#[tokio::test]
async fn github_public_log_redirect_refuses_private_http_and_credentials() {
    let (t, task) = fake(GitProviderKind::Github, |_| response(200, json!({}))).await;
    for url in [
        "http://public.example/log",
        "https://127.0.0.1/log",
        "https://user:secret@example.com/log",
        "https://[::1]/log",
        "https://169.254.169.254/log",
    ] {
        assert!(t.public_log(url).await.is_err(), "{url}");
    }
    task.abort();
}

#[tokio::test]
async fn github_job_logs_distinguish_missing_actions_job_from_check_lookup_failure() {
    for (status, check, expected) in [
        (200, json!({"details_url":null}), json!({"annotations":[]})),
        (
            200,
            json!({"details_url":"https://ci.example/check"}),
            json!({"annotations":[]}),
        ),
        (
            503,
            json!({"message":"temporarily unavailable"}),
            json!({"annotations":[],
                "componentErrors":[{"component":"logs","publicCode":"provider_unavailable"}]}),
        ),
    ] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if e.uri.contains("/annotations?") {
                return response(200, json!([]));
            }
            assert!(e.uri.ends_with("/check-runs/9"));
            response(status, check.clone())
        })
        .await;
        let details = gh(
            &t,
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
        )
        .await
        .unwrap();
        assert_eq!(details, expected);
        task.abort();
    }
}

#[tokio::test]
async fn github_failed_job_details_and_artifacts_when_checks_are_forbidden() {
    for case in [
        "actions",
        "wrong-id",
        "wrong-url",
        "missing",
        "rate-limited-annotations",
        "rate-limited-check",
        "rate-limited-job",
        "ordinary-check-404",
    ] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            assert!(e.uri.starts_with("/repositories/17/"));
            if e.uri.contains("/check-runs/9/annotations?") {
                let mut res = response(403,json!({}));
                if case == "rate-limited-annotations" {
                    res.headers_mut().insert("retry-after","60".parse().unwrap());
                }
                return res;
            }
            if e.uri.ends_with("/check-runs/9") {
                assert!(case != "rate-limited-annotations");
                if case == "ordinary-check-404" {
                    return response(404,json!({}));
                }
                let mut res = response(403,json!({}));
                if case == "rate-limited-check" {
                    res.headers_mut().insert("retry-after","60".parse().unwrap());
                }
                return res;
            }
            if e.uri.ends_with("/actions/jobs/9") {
                assert!(!["rate-limited-annotations","rate-limited-check","ordinary-check-404"].contains(&case));
                let mut job = github_actions_job(9,77);
                return match case {
                    "wrong-id" => response(200,github_actions_job(10,77)),
                    "wrong-url" => {
                        job["check_run_url"] = json!("https://api.github.com/repos/o/r/check-runs/10");
                        response(200,job)
                    }
                    "missing" => response(404,json!({})),
                    "rate-limited-job" => response(403,json!({"message":"secondary rate limit"})),
                    _ => response(200,job),
                };
            }
            assert_eq!(case,"actions");
            if e.uri.ends_with("/actions/jobs/9/logs") {
                return raw(200,"2026-01-01T01:02:03.123Z ##[error]job failed token=sentinel");
            }
            assert!(e.uri.contains("/actions/runs/77/artifacts?"), "{}", e.uri);
            response(200,json!({"artifacts":[{"id":5,"name":"report","size_in_bytes":20,"expired":false}],"total_count":1}))
        }).await;
        let details = gh(
            &t,
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
        )
        .await;
        if case == "rate-limited-annotations" {
            assert_eq!(details.unwrap_err().class, "rate_limited");
            task.abort();
            continue;
        }
        let details = details.unwrap();
        if case == "actions" {
            assert_eq!(details["annotations"], json!([]));
            assert!(details["logText"].as_str().unwrap().contains("job failed"));
            assert!(!details["logText"].as_str().unwrap().contains("sentinel"));
        } else if case == "ordinary-check-404" {
            assert_eq!(
                details["componentErrors"][0]["publicCode"],
                "provider_not_found"
            );
        } else if case.starts_with("rate-limited") {
            assert_eq!(
                details["componentErrors"][0]["publicCode"],
                "provider_rate_limited"
            );
        } else {
            assert_eq!(details, json!({"annotations":[]}));
        }
        let artifacts = gh(
            &t,
            json!({"type":"listCiJobArtifacts","expectedRepositoryId":"17","id":"9"}),
        )
        .await;
        if case == "ordinary-check-404" {
            assert_eq!(artifacts.unwrap_err().class, "not_found");
        } else if case.starts_with("rate-limited") {
            assert_eq!(artifacts.unwrap_err().class, "rate_limited");
        } else if case == "actions" {
            assert_eq!(
                artifacts.unwrap(),
                json!({"scope":"run:77","artifacts":[{"id":"5","name":"report","sizeBytes":20,"expired":false}],"totalCount":1,"truncated":false})
            );
        } else {
            assert_eq!(
                artifacts.unwrap(),
                json!({"scope":"check:9","artifacts":[],"totalCount":0,"truncated":false})
            );
        }
        task.abort();
    }
}

#[tokio::test]
async fn github_log_failures_are_optional_and_redirect_never_gets_credentials() {
    for status in [200, 302, 403, 404] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if e.uri.contains("/annotations?") {
                return response(200, json!([]));
            }
            if e.uri.ends_with("/check-runs/9") {
                return response(
                    200,
                    json!({"details_url":"https://github.com/o/r/actions/runs/1/job/2"}),
                );
            }
            assert!(e.uri.ends_with("/actions/jobs/2/logs"));
            let mut res = raw(status, "");
            if status == 302 {
                res.headers_mut()
                    .insert("location", "https://127.0.0.1/steal".parse().unwrap());
            }
            res
        })
        .await;
        assert_eq!(
            gh(
                &t,
                json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"})
            )
            .await
            .unwrap(),
            match status {
                200 => json!({"annotations":[]}),
                status =>
                    json!({"annotations":[],"componentErrors":[{"component":"logs","publicCode": match status {
                        403 => "permission_denied",
                        404 => "provider_not_found",
                        _ => "unknown",
                    }}]}),
            }
        );
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_every_operation_and_payload() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let merged = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let changed = merged.clone();
    let (t,task)=fake_repository_aliases(GitProviderKind::Gitlab,move |e|{
        assert_eq!(e.auth.as_deref(),Some("runtime-secret"));
        let path=e.uri.split('?').next().unwrap().to_owned();let method=e.method.clone();sink.lock().unwrap().push(e);
        if path=="/api/v4/user" {return response(200,json!({"username":"owner","email":null}));}
        let path=path.strip_prefix("/api/v4/projects/g%2Fp").unwrap();
        match (method.as_str(),path) {
            ("GET","")=>response(200,json!({"id":91,"default_branch":"main"})),
            ("GET",p) if p.starts_with("/repository/branches/")=>response(200,json!({})),
            ("POST","/repository/branches")=>response(201,json!({"name":"new","commit":{"id":"a".repeat(40)}})),
            ("POST","/hooks")=>response(201,json!({"id":123})),
            ("DELETE","/hooks/123")=>raw(204,Body::empty()),
            ("GET","/repository/tree")=>response(200,json!([{"path":"a","type":"blob"},{"path":"sub","type":"commit"},{"path":"dir","type":"tree"}])),
            ("GET","/merge_requests")=>response(200,json!([pull()])),
            ("GET","/merge_requests/2")=> {
                let mut data=pull();
                if changed.load(std::sync::atomic::Ordering::Relaxed) {
                    data["state"]=json!("merged");data["merge_commit_sha"]=json!("c".repeat(40));data["merged_at"]=json!("2026-01-01T00:00:00Z");
                }
                response(200,data)
            },
            ("POST","/merge_requests")=>response(201,pull()),
            ("PUT","/merge_requests/2")|("POST","/merge_requests/2/notes")=>raw(204,Body::empty()),
            ("PUT","/merge_requests/2/merge")=>{changed.store(true,std::sync::atomic::Ordering::Relaxed);response(200,json!({}))},
            ("GET","/jobs/99/trace")=>raw(200,"trace"),
            ("GET","/jobs/99")=>response(200,json!({"pipeline":{"id":55}})),
            ("GET","/pipelines/55/test_report_summary")=>response(200,json!({"test_suites":[]})),
            _=>panic!("unexpected {method} {path}"),
        }
    }).await;
    let expected_status = json!({"id":"1","number":2,"state":"open","webUrl":"https://forge.example/g/p/-/merge_requests/2","mergeable":true,"mergeabilityState":"settled","targetBranch":"main","headBranch":"feature","headSha":"b".repeat(40),"mergeCommitSha":null,"mergedAt":null,"sourceRepositoryId":"17","targetRepositoryId":"17"});
    for (op, expected) in [
        (
            json!({"type":"probe"}),
            json!({"gitProvider":"gitlab","defaultBranch":"main","repoId":"17"}),
        ),
        (
            json!({"type":"validateCredentials","defaultBranch":"main"}),
            json!({"login":"owner","email":null,"repoId":"17"}),
        ),
        (
            json!({"type":"checkBranch","branch":"main"}),
            json!({"exists":true}),
        ),
        (
            json!({"type":"pushBranch","branchName":"new","baseShaOrRef":"main"}),
            json!({"branchName":"new","tipSha":"a".repeat(40)}),
        ),
        (
            json!({"type":"registerWebhook","webhookUrl":"https://unc.example/hook","secret":"unc-owned"}),
            json!({"id":"123"}),
        ),
        (
            json!({"type":"deleteWebhook","webhookId":"123"}),
            Value::Null,
        ),
        (
            json!({"type":"listRepoFiles","ref":"main"}),
            json!({"files":[{"path":"a","type":"blob"},{"path":"dir","type":"tree"}],"truncated":false}),
        ),
        (
            json!({"type":"findPullRequests","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main"}),
            json!([expected_status.clone()]),
        ),
        (
            json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main","title":"title","body":"body"}),
            json!({"id":"1","number":2,"webUrl":"https://forge.example/g/p/-/merge_requests/2","headSha":"b".repeat(40),"sourceRepositoryId":"17","targetRepositoryId":"17"}),
        ),
        (
            json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"title":"edit","body":"edit body"}),
            Value::Null,
        ),
        (
            json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"state":"closed"}),
            Value::Null,
        ),
        (
            json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
            expected_status,
        ),
        (
            json!({"type":"listOpenMergeRequests","targetBranch":"main"}),
            json!([{"number":2,"targetBranch":"main","mergeStatus":"mergeable"}]),
        ),
        (
            json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}),
            json!({"status":"ok","items":[],"settlements":[],"failedJobs":[]}),
        ),
        (
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"99"}),
            json!({"annotations":[],"logText":"trace"}),
        ),
    ] {
        assert_eq!(gl(&t, op.clone()).await.unwrap(), expected, "{op}");
    }
    let value = gl(
        &t,
        json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"}),
    )
    .await
    .unwrap();
    assert_eq!(value["state"], "merged");
    assert_eq!(value["mergeCommitSha"], "c".repeat(40));
    assert_eq!(value["mergedAt"], "2026-01-01T00:00:00Z");
    let events = events.lock().unwrap();
    assert!(events
        .iter()
        .any(|e| e.body == json!({"branch":"new","ref":"main"})));
    assert!(events.iter().any(|e|e.body==json!({"source_branch":"feature","target_branch":"main","title":"title","description":"body"})));
    assert!(events
        .iter()
        .any(|e| e.body == json!({"title":"edit","description":"edit body"})));
    assert!(events
        .iter()
        .any(|e| e.method == "PUT" && e.body == json!({"state_event":"close"})));
    assert!(events
        .iter()
        .any(|e| e.body == json!({"sha":"b".repeat(40)})));
    task.abort();
}
#[tokio::test]
async fn gitlab_list_reads_fresh_heads_and_target_pages() {
    let (t, task) = fake_forge(GitProviderKind::Gitlab, |e| {
        if e.uri.contains("/merge_requests?") {
            if e.uri.contains("state=all") {
                return response(200, json!([pull()]));
            }
            let second = e.uri.contains("page=2");
            let mut data = pull();
            data["iid"] = json!(if second { 3 } else { 2 });
            data["detailed_merge_status"] = json!(if second { "checking" } else { "conflict" });
            let mut r = response(200, json!([data]));
            if !second {
                r.headers_mut().insert("x-next-page", "2".parse().unwrap());
            }
            return r;
        }
        assert!(e
            .uri
            .contains("/merge_requests/2?with_merge_status_recheck=true"));
        let mut data = pull();
        data["sha"] = json!("a".repeat(40));
        data["diff_refs"] = json!({"head_sha":"c".repeat(40)});
        response(200, data)
    })
    .await;
    assert_eq!(
        gl(
            &t,
            json!({"type":"findPullRequests","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main"})
        )
        .await
        .unwrap()[0]["headSha"],
        "c".repeat(40)
    );
    let list = gl(
        &t,
        json!({"type":"listOpenMergeRequests","targetBranch":"main"}),
    )
    .await
    .unwrap();
    assert_eq!(
        list,
        json!([{"number":2,"targetBranch":"main","mergeStatus":"conflict"},{"number":3,"targetBranch":"main","mergeStatus":"checking"}])
    );
    task.abort();
}
#[tokio::test]
async fn gitlab_tree_fans_out_in_page_order_and_chases_missing_total() {
    for total in [true, false] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            let url = url::Url::parse(&format!("http://fake{}", e.uri)).unwrap();
            let page = url
                .query_pairs()
                .find(|(k, _)| k == "page")
                .unwrap()
                .1
                .parse::<usize>()
                .unwrap();
            let mut r = response(
                200,
                json!([{"path":format!("{page}.ts"),"type":"blob"},{"path":"sub","type":"commit"}]),
            );
            if total {
                r.headers_mut()
                    .insert("x-total-pages", "3".parse().unwrap());
            }
            if page < 3 {
                r.headers_mut()
                    .insert("x-next-page", (page + 1).to_string().parse().unwrap());
            }
            if page == 2 {
                let body = std::mem::replace(r.body_mut(), Body::empty());
                *r.body_mut() = Body::from_stream(futures_util::stream::once(async move {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    Ok::<_, std::io::Error>(to_bytes(body, 1024).await.unwrap())
                }));
            }
            r
        })
        .await;
        assert_eq!(
            gl(&t, json!({"type":"listRepoFiles","ref":"feature/branch"}))
                .await
                .unwrap(),
            json!({"files":[{"path":"1.ts","type":"blob"},{"path":"2.ts","type":"blob"},{"path":"3.ts","type":"blob"}],"truncated":false})
        );
        task.abort();
    }
    let (t, task) = fake(GitProviderKind::Gitlab, |_| {
        let mut r = response(200, json!([]));
        r.headers_mut().insert("x-next-page", "1".parse().unwrap());
        r
    })
    .await;
    assert_eq!(
        gl(&t, json!({"type":"listRepoFiles","ref":"main"}))
            .await
            .unwrap_err()
            .class,
        "invalid"
    );
    task.abort();
}
fn merge_op(base: &str) -> Value {
    json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":base})
}
fn pull_targeting(base: &str) -> Value {
    let mut pull = pull();
    pull["base"]["ref"] = json!(base);
    pull["target_branch"] = json!(base);
    pull
}
type Events = Arc<Mutex<Vec<(String, String)>>>;
/// A forge whose answers come from `handler`, recording method and path.
async fn recorded(
    provider: GitProviderKind,
    handler: impl Fn(&Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>, Events) {
    let events: Events = Arc::default();
    let sink = events.clone();
    let (t, task) = fake(provider, move |e| {
        sink.lock().unwrap().push((e.method.clone(), e.uri.clone()));
        handler(&e)
    })
    .await;
    (t, task, events)
}
fn puts(events: &Events) -> usize {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|(m, _)| m == "PUT")
        .count()
}
#[tokio::test]
async fn github_merge_classifies_base_branch_race_from_its_refusal() {
    for (message, class) in [
        (
            "Base branch was modified. Review and try the merge again.",
            "merge_raced",
        ),
        ("Pull Request is not mergeable", "merge_refused"),
    ] {
        let (t, task, events) = recorded(GitProviderKind::Github, move |e| {
            if e.method == "PUT" {
                response(405, json!({"message":message}))
            } else {
                response(200, pull())
            }
        })
        .await;
        let error = gh(&t, merge_op("main")).await.unwrap_err();
        assert_eq!(error.class, class, "{message}");
        assert_eq!(error.http_status, Some(405));
        // The refusal itself names the race: no ref reads.
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .all(|(_, uri)| !uri.contains("/git/ref")));
        task.abort();
    }
}
#[tokio::test]
async fn merge_bound_status_and_put_survive_path_replacement() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let github = provider == GitProviderKind::Github;
        let (root, request) = if github {
            ("/repos/o/r", "/repositories/17/pulls/2")
        } else {
            (
                "/api/v4/projects/g%2Fp",
                "/api/v4/projects/17/merge_requests/2",
            )
        };
        let changed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let path_replaced = changed.clone();
        let merged = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let updated = merged.clone();
        use std::sync::atomic::Ordering::SeqCst;
        let (t, task) = fake(provider, move |event| {
            match (event.method.as_str(), event.uri.as_str()) {
                ("GET", path) if path == root => {
                    response(200, json!({"id":if path_replaced.load(SeqCst){18}else{17}}))
                }
                ("GET", "/api/v4/projects/17/repository/branches/main") => {
                    response(200, json!({"commit":{"id":"a".repeat(40)}}))
                }
                ("GET", path)
                    if path == request
                        || path == format!("{request}?with_merge_status_recheck=true") =>
                {
                    path_replaced.store(true, SeqCst);
                    let mut data = pull();
                    if updated.load(SeqCst) {
                        data["state"] = json!("merged");
                        data["merge_commit_sha"] = json!("c".repeat(40));
                        data["merged_at"] = json!("2026-01-01T00:00:00Z");
                    }
                    response(200, data)
                }
                ("PUT", path) if path == format!("{request}/merge") => {
                    assert!(path_replaced.load(SeqCst));
                    assert!(!updated.swap(true, SeqCst));
                    response(200, json!({"merged":true,"sha":"c".repeat(40)}))
                }
                _ => panic!("unbound request {}", event.uri),
            }
        })
        .await;
        let mut op = merge_op("main");
        op["expectedRepositoryId"] = json!("17");
        let value = if github {
            gh(&t, op).await
        } else {
            gl(&t, op).await
        }
        .unwrap();
        assert_eq!(value["state"], "merged");
        assert!(merged.load(SeqCst));
        task.abort();
    }
}

#[tokio::test]
async fn merge_refuses_to_send_into_a_retargeted_base() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task, events) = recorded(provider, |e| {
            if e.uri.contains("/repository/branches/") {
                response(200, json!({"commit":{"id":"1".repeat(40)}}))
            } else {
                response(200, pull_targeting("release"))
            }
        })
        .await;
        let error = match provider {
            GitProviderKind::Github => gh(&t, merge_op("main")).await,
            GitProviderKind::Gitlab => gl(&t, merge_op("main")).await,
        }
        .unwrap_err();
        assert_eq!(error.class, "merge_target_changed");
        assert_eq!(puts(&events), 0);
        assert!(!t.mutation_started());
        task.abort();
    }
}
#[tokio::test]
async fn gitlab_merge_race_needs_a_moved_target_head() {
    for status in [405, 406, 409, 422] {
        for moved in [false, true] {
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let (t, task, events) = recorded(GitProviderKind::Gitlab, move |e| {
                if e.method == "PUT" {
                    return response(status, json!({"message":"Branch cannot be merged"}));
                }
                if e.uri.contains("/repository/branches/") {
                    let read = reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let head = if moved && read > 0 { "2" } else { "1" };
                    return response(200, json!({"commit":{"id":head.repeat(40)}}));
                }
                response(200, pull_targeting("release/1.x"))
            })
            .await;
            let error = gl(&t, merge_op("release/1.x")).await.unwrap_err();
            let raced = moved && status != 409;
            assert_eq!(
                error.class,
                if raced {
                    "merge_raced"
                } else {
                    "merge_refused"
                },
                "{status} moved={moved}"
            );
            assert_eq!(error.http_status, Some(status));
            assert_eq!(puts(&events), 1);
            // A slash-containing base stays one encoded path segment.
            assert!(events
                .lock()
                .unwrap()
                .iter()
                .any(|(_, uri)| uri.ends_with("/repository/branches/release%2F1%2Ex")));
            task.abort();
        }
    }
    // Without the pre-PUT head there is no race evidence.
    let (t, task, events) = recorded(GitProviderKind::Gitlab, |e| {
        if e.method == "PUT" {
            response(422, json!({"message":"Branch cannot be merged"}))
        } else if e.uri.contains("/repository/branches/") {
            response(503, json!({}))
        } else {
            response(200, pull())
        }
    })
    .await;
    assert_eq!(
        gl(&t, merge_op("main")).await.unwrap_err().class,
        "merge_refused"
    );
    assert_eq!(puts(&events), 1);
    task.abort();
}
#[tokio::test]
async fn merge_race_probe_leaves_most_of_the_budget_to_the_merge() {
    crate::test_clock::frozen(async {
        let (mut t, task) = fake(GitProviderKind::Gitlab, |_| response(200, json!({}))).await;
        t.clock = crate::test_clock::now;
        let now = crate::test_clock::now();
        for (budget, probe) in [(20, 3), (6, 2)] {
            t.deadline = now + Duration::from_secs(budget);
            let capped = t.capped(super::gitlab::MERGE_RACE_PROBE_TIMEOUT).unwrap();
            assert_eq!(capped.deadline, now + Duration::from_secs(probe));
        }
        task.abort();
    })
    .await;
}
/// A GitLab forge whose target-head reads hang until released; `head_reads`
/// counts them and `stall_from` names the first read that hangs.
async fn gitlab_with_stalled_head_read(
    put_status: u16,
    stall_from: usize,
    target: &'static str,
) -> (
    Transport,
    tokio::task::JoinHandle<()>,
    Arc<tokio::sync::Notify>,
    Arc<std::sync::atomic::AtomicUsize>,
    tokio::sync::watch::Sender<bool>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let stalled = Arc::new(tokio::sync::Notify::new());
    let put_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let head_reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (release, release_rx) = tokio::sync::watch::channel(false);
    let task = tokio::spawn({
        let (stalled, put_count) = (stalled.clone(), put_count.clone());
        async move {
            let app = Router::new().fallback(move |request: Request| {
                let (stalled, put_count, head_reads) =
                    (stalled.clone(), put_count.clone(), head_reads.clone());
                let mut release_rx = release_rx.clone();
                async move {
                    if request.method() == Method::PUT {
                        put_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        return response(put_status, json!({"message":"Branch cannot be merged"}));
                    }
                    if request.uri().path().contains("/repository/branches/") {
                        let read = head_reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if read >= stall_from {
                            stalled.notify_one();
                            // Sender drop also releases the response on test failure.
                            let _ = release_rx.wait_for(|released| *released).await;
                        }
                        return response(200, json!({"commit":{"id":"1".repeat(40)}}));
                    }
                    response(200, pull_targeting(target))
                }
            });
            axum::serve(listener, app).await.unwrap();
        }
    });
    let mut t = Transport::new(
        GitProviderKind::Gitlab,
        &format!("{origin}/g/p"),
        &origin,
        "runtime-secret".into(),
        GitAuthScheme::GitlabPrivateToken,
        crate::test_clock::now(),
        120000,
        None,
        false,
    )
    .unwrap();
    t.clock = crate::test_clock::now;
    t.deadline = crate::test_clock::now() + Duration::from_secs(20);
    (t, task, stalled, put_count, release)
}
#[tokio::test]
async fn gitlab_stalled_race_probes_never_decide_the_merge() {
    crate::test_clock::frozen(async {
        // A hung pre-PUT probe still lets the target check and the PUT run.
        let (t, task, stalled, puts, release) = gitlab_with_stalled_head_read(422, 0, "main").await;
        let merge = gl(&t, merge_op("main"));
        tokio::pin!(merge);
        tokio::select! {
            _ = stalled.notified() => {}
            result = &mut merge => panic!("merge finished before the probe stalled: {result:?}"),
        }
        tokio::time::advance(super::gitlab::MERGE_RACE_PROBE_TIMEOUT * 2).await;
        assert_eq!(merge.await.unwrap_err().class, "merge_refused");
        assert_eq!(puts.load(std::sync::atomic::Ordering::SeqCst), 1);
        release.send_replace(true);
        task.abort();

        // A hung pre-PUT probe cannot skip the target check.
        let (t, task, stalled, puts, release) =
            gitlab_with_stalled_head_read(422, 0, "release").await;
        let merge = gl(&t, merge_op("main"));
        tokio::pin!(merge);
        tokio::select! {
            _ = stalled.notified() => {}
            result = &mut merge => panic!("merge finished before the probe stalled: {result:?}"),
        }
        tokio::time::advance(super::gitlab::MERGE_RACE_PROBE_TIMEOUT * 2).await;
        assert_eq!(merge.await.unwrap_err().class, "merge_target_changed");
        assert_eq!(puts.load(std::sync::atomic::Ordering::SeqCst), 0);
        release.send_replace(true);
        task.abort();

        // A hung post-refusal probe keeps the refusal.
        let (t, task, stalled, puts, release) = gitlab_with_stalled_head_read(422, 1, "main").await;
        let merge = gl(&t, merge_op("main"));
        tokio::pin!(merge);
        tokio::select! {
            _ = stalled.notified() => {}
            result = &mut merge => panic!("merge finished before the probe stalled: {result:?}"),
        }
        tokio::time::advance(super::gitlab::MERGE_RACE_PROBE_TIMEOUT * 2).await;
        assert_eq!(merge.await.unwrap_err().class, "merge_refused");
        assert_eq!(puts.load(std::sync::atomic::Ordering::SeqCst), 1);
        release.send_replace(true);
        task.abort();
    })
    .await;
}
#[tokio::test]
async fn merge_failures_before_the_put_are_certified_unsent() {
    for (pre_read, put, unsent, class) in [
        (503, 200, true, "transient"),
        (200, 500, false, "ambiguous"),
        (200, 405, false, "merge_refused"),
    ] {
        let (t, task, events) = recorded(GitProviderKind::Gitlab, move |e| {
            if e.method == "PUT" {
                response(put, json!({"message":"no"}))
            } else if e.uri.contains("/merge_requests/2") {
                response(pre_read, pull())
            } else {
                response(404, json!({}))
            }
        })
        .await;
        let value = super::execute(
            GitProviderKind::Gitlab,
            &format!("{}/g/p", t.base.origin().ascii_serialization()),
            "runtime-secret".into(),
            None,
            GitAuthScheme::GitlabPrivateToken,
            5000,
            Instant::now(),
            serde_json::from_value(merge_op("main")).unwrap(),
            Vec::new(),
            None,
        )
        .await;
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["class"], class);
        assert_eq!(value["error"].get("unsent"), unsent.then_some(&json!(true)));
        assert_eq!(puts(&events), usize::from(!unsent));
        task.abort();
    }
    // GitHub's own pre-PUT read failure starts no mutation either.
    let (t, task, events) = recorded(GitProviderKind::Github, |_| response(503, json!({}))).await;
    assert_eq!(
        gh(&t, merge_op("main")).await.unwrap_err().class,
        "transient"
    );
    assert!(!t.mutation_started());
    assert_eq!(puts(&events), 0);
    task.abort();
}

#[tokio::test]
async fn pr_mutation_failures_preserve_the_http_send_boundary() {
    for (deadline, pre_read, mutation_status, unsent, class) in [
        (0, 200, 200, true, "deadline"),
        (5000, 503, 200, true, "transient"),
        (5000, 200, 201, false, "ambiguous"),
        (5000, 200, 422, false, "invalid"),
    ] {
        let (t, task, events) = recorded(GitProviderKind::Gitlab, move |e| {
            if e.method == "GET" {
                response(pre_read, json!({"id":17}))
            } else {
                // A 201 without request identity cannot establish that no PR
                // was created. An HTTP 422 is an explicit provider refusal.
                response(mutation_status, json!({"message":"no request identity"}))
            }
        })
        .await;
        let value = super::execute(
            GitProviderKind::Gitlab,
            &format!("{}/g/p", t.base.origin().ascii_serialization()),
            "runtime-secret".into(),
            None,
            GitAuthScheme::GitlabPrivateToken,
            deadline,
            Instant::now(),
            serde_json::from_value(json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main","title":"test"})).unwrap(),
            Vec::new(),
            None,
        ).await;
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["class"], class);
        assert_eq!(value["error"].get("unsent"), unsent.then_some(&json!(true)));
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|(method, _)| method == "POST")
                .count(),
            usize::from(!unsent)
        );
        task.abort();
    }
    let (t, task, events) = recorded(GitProviderKind::Gitlab, |_| response(503, json!({}))).await;
    let value = super::execute(
        GitProviderKind::Gitlab,
        &format!("{}/g/p", t.base.origin().ascii_serialization()),
        "runtime-secret".into(),
        None,
        GitAuthScheme::GitlabPrivateToken,
        5000,
        Instant::now(),
        serde_json::from_value(json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"state":"closed"})).unwrap(),
        Vec::new(),
        None,
    ).await;
    assert_eq!(value["error"]["unsent"], true);
    assert_eq!(puts(&events), 0);
    task.abort();
}
#[tokio::test]
async fn gitlab_merge_refusal_ambiguity_and_webhook_visibility() {
    for status in [401, 403, 404, 405, 406, 409, 422, 500] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            if e.method == "PUT" {
                response(status, json!({"message":{"details":["refused"]}}))
            } else {
                response(200, pull())
            }
        })
        .await;
        let error = gl(
            &t,
            json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"}),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.class,
            if status == 500 {
                "ambiguous"
            } else {
                "merge_refused"
            }
        );
        task.abort();
    }
    let put_seen = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let seen = put_seen.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
        if e.method == "PUT" {
            seen.store(true, std::sync::atomic::Ordering::SeqCst);
            response(200, json!({}))
        } else if seen.load(std::sync::atomic::Ordering::SeqCst) {
            response(503, json!({}))
        } else {
            response(200, pull())
        }
    })
    .await;
    assert_eq!(
        gl(
            &t,
            json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"})
        )
        .await
        .unwrap_err()
        .class,
        "ambiguous"
    );
    task.abort();
    let (t, task) = fake(GitProviderKind::Gitlab, |_| response(404, json!({}))).await;
    assert_eq!(
        gl(&t, json!({"type":"deleteWebhook","webhookId":"1"}))
            .await
            .unwrap_err()
            .class,
        "ambiguous"
    );
    assert_eq!(
        gl(&t, json!({"type":"checkBranch","branch":"gone"}))
            .await
            .unwrap(),
        json!({"exists":false})
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_pipeline_identity_settlements_and_retries() {
    for case in [
        "head",
        "old",
        "branch",
        "first-parent",
        "merge",
        "train",
        "stale-merge",
        "canceled",
        "retried",
        "no-pipeline",
    ] {
        let (t,task)=fake_repository_aliases(GitProviderKind::Gitlab,move |e|{
            if e.uri.ends_with("/merge_requests/2") {
                let mut mr=pull();
                if case!="no-pipeline" {
                    let reference=match case {"branch"=>"feature","train"=>"refs/merge-requests/2/train",_=>"refs/merge-requests/2/merge"};
                    mr["head_pipeline"]=json!({"id":55,"source":"merge_request_event","sha":if matches!(case,"head"|"canceled"|"retried") {"b".repeat(40)} else {"a".repeat(40)},"ref":if case=="old" {Value::Null} else {json!(reference)},"status":if case=="canceled" {"canceled"} else {"failed"}});
                }
                return response(200,mr);
            }
            if e.uri.contains("/repository/commits/") {
                return response(200,json!({"parent_ids":match case {
                    "first-parent"=>vec!["b".repeat(40)],
                    "stale-merge"=>vec!["c".repeat(40),"d".repeat(40)],
                    _=>vec!["c".repeat(40),"b".repeat(40)]
                }}));
            }
            if e.uri.contains("/pipelines/55/bridges?") { return response(200, json!([])); }
            assert!(e.uri.contains("/pipelines/55/jobs?"));
            if e.uri.ends_with("page=1") {
                let mut reply=response(200,json!([{"id":1,"name":"test","status":"failed"}]));
                reply.headers_mut().insert("x-next-page","2".parse().unwrap());reply
            } else {response(200,json!([{"id":2,"name":"lint","status":if case=="retried" {"running"} else {"success"}},{"id":3,"name":"manual","status":"manual"}]))}
        }).await;
        let value = gl(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
            .await
            .unwrap();
        let mut settlements = value["settlements"].as_array().cloned().unwrap_or_default();
        if let Some(settlement) = settlements.first_mut() {
            let expected_lint = if case == "retried" {
                "running"
            } else {
                "success"
            };
            assert_eq!(
                settlement["progress"],
                json!({"pipelineId":55,"jobs":[
                    {"key":"test","id":1,"name":"test","status":"failure"},
                    {"key":"lint","id":2,"name":"lint","status":expected_lint},
                    {"key":"manual","id":3,"name":"manual","status":"cleared"}
                ]}),
                "{case}"
            );
            settlement.as_object_mut().unwrap().remove("progress");
        }
        if matches!(
            case,
            "old" | "branch" | "first-parent" | "stale-merge" | "no-pipeline"
        ) {
            assert!(settlements.is_empty(), "{case}");
        } else if case == "canceled" {
            assert_eq!(
                settlements[0],
                json!({"kind":"cleared","cleared":["test","lint","manual"]})
            );
        } else if case == "retried" {
            assert_eq!(settlements[0], json!({"kind":"running","running":["lint"]}));
        } else {
            assert_eq!(
                settlements[0],
                json!({"kind":"completed","succeeded":["lint"],"failed":["test"],"failedJobs":[{"name":"test","id":"1"}],"cleared":["manual"]}),
                "{case}"
            );
        }
        task.abort();
    }
}
#[tokio::test]
async fn gitlab_trace_and_reports_fail_independently_and_map_shared_suites() {
    for case in [
        "both",
        "trace-gone",
        "report-gone",
        "both-gone",
        "unrelated",
    ] {
        let (t,task)=fake_forge(GitProviderKind::Gitlab,move |e|{
            if e.uri.ends_with("/jobs/99/trace") {
                return if matches!(case,"trace-gone"|"both-gone") {raw(404,"gone")} else {raw(200,"section_start:1:step_script\r\x1b[0Kscript\n\x1b[32;1m$ cd app\n\x1b[32;1m$ test\nfailed runtime-secret\nsection_end:2:step_script\r\x1b[0Kdone\n")};
            }
            if e.uri.ends_with("/jobs/99") {return response(200,json!({"pipeline":{"id":55}}));}
            if matches!(case,"report-gone"|"both-gone") {return response(503,json!({}));}
            if e.uri.contains("test_report_summary") {
                let mut reply=response(200,json!({"test_suites":[{"name":"suite","build_ids":if case=="unrelated" {vec![98]} else {vec![99,100]}}]}));
                if !e.uri.contains("page=2") {reply.headers_mut().insert("x-next-page","2".parse().unwrap());}
                return reply;
            }
            assert!(e.uri.contains("/test_report?page=1"));
            response(200,json!({"test_suites":[{"name":"other","test_cases":[{"name":"ignore","status":"failed"}]},{"name":"suite","test_cases":[{"name":"good","status":"success"},{"name":"bad","status":"failed","file":"src/a.rs","system_output":"\x1b[31massertion failed\x1b[0m token=private\n/tmp/report/file\ntrace","stack_trace":"unused"}]}]}))
        }).await;
        let value = gl(
            &t,
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"99"}),
        )
        .await;
        if case == "both-gone" {
            assert_eq!(
                value.unwrap_err().public_code(),
                super::error_body::PublicCode::ProviderNotFound
            );
            task.abort();
            continue;
        }
        let value = value.unwrap();
        match case {
            "trace-gone" => assert_eq!(
                value["componentErrors"],
                json!([{"component":"trace","publicCode":"provider_not_found"}])
            ),
            "report-gone" => assert_eq!(
                value["componentErrors"],
                json!([{"component":"testReport","publicCode":"provider_unavailable"}])
            ),
            _ => assert!(value.get("componentErrors").is_none()),
        }
        if case == "trace-gone" {
            assert!(value.get("logText").is_none());
        } else {
            assert_eq!(value["failedStep"]["command"], "cd app && test");
            assert!(!value["logText"]
                .as_str()
                .unwrap()
                .contains("runtime-secret"));
        }
        if matches!(case, "report-gone" | "unrelated") {
            assert!(value.get("failedTests").is_none());
        } else {
            let mut expected = json!([{"name":"bad","suite":"suite","file":"src/a.rs","message":"assertion failed token=[redacted]\ntrace","suiteJobCount":2}]);
            crate::redaction::redact_json_strings(&mut expected);
            assert_eq!(value["failedTests"], expected);
        }
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_trace_component_detail_is_opt_in_and_keeps_successful_test_report() {
    let (stub, task) = fake_forge(GitProviderKind::Gitlab, |e| {
        if e.uri.ends_with("/jobs/99/trace") {
            return response(
                403,
                json!({"message":"Trace refused at https://private.example/path runtime-secret","private":"unselected"}),
            );
        }
        if e.uri.ends_with("/jobs/99") {
            return response(200, json!({"pipeline":{"id":55}}));
        }
        if e.uri.contains("test_report_summary") {
            return response(200, json!({"test_suites":[{"name":"suite","build_ids":[99]}]}));
        }
        assert!(e.uri.contains("/test_report?"));
        response(200, json!({"test_suites":[{"name":"suite","test_cases":[{"name":"bad","status":"failed"}]}]}))
    }).await;
    let repo_url = format!("{}/g/p", stub.base.origin().ascii_serialization());
    let op = ProviderOperation::ReadFailedJobDetails {
        id: "99".into(),
        expected_repository_id: "17".into(),
    };
    let engine = crate::RuntimeEngine::new();
    for features in [vec![], vec![ProviderResultFeature::ComponentDetail]] {
        let requested = !features.is_empty();
        let result = engine
            .handle_command(crate::types::Command::ProviderOp {
                provider: GitProviderKind::Gitlab,
                repo_url: repo_url.clone(),
                token: "runtime-secret".into(),
                existence_token: None,
                auth_scheme: GitAuthScheme::GitlabPrivateToken,
                deadline_ms: 5000,
                op: op.clone(),
                result_features: features,
                admitted_at: Instant::now(),
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["ok"], true, "{result}");
        let value = &result["value"];
        assert_eq!(value["failedTests"][0]["name"], "bad");
        assert_eq!(
            value["componentErrors"],
            if requested {
                json!([{"component":"trace","publicCode":"permission_denied","httpStatus":403,
                "message":"Trace refused at [url] [redacted]"}])
            } else {
                json!([{"component":"trace","publicCode":"permission_denied"}])
            }
        );
    }
    task.abort();
}
#[test]
fn forge_http_error_keeps_legacy_message_and_adds_safe_diagnostic_and_public_code() {
    use super::error_body::PublicCode::*;
    for (provider, status, body, legacy, detail, expected) in [
        (
            GitProviderKind::Github,
            422,
            json!({"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"No commits between main and topic"}],"documentation_url":"https://docs.github.com/rest/pulls?private=secret"}),
            "Validation Failed",
            "No commits between",
            PrNoCommits,
        ),
        (
            GitProviderKind::Github,
            422,
            json!({"message":"Validation Failed","errors":[{"resource":"PullRequest","field":"base","code":"missing"}]}),
            "Validation Failed",
            "base; missing",
            PrBaseMissing,
        ),
        (
            GitProviderKind::Github,
            422,
            json!({"message":"Validation Failed","errors":[{"resource":"PullRequest","field":"head","code":"invalid"}]}),
            "Validation Failed",
            "head; invalid",
            ProviderValidation,
        ),
        (
            GitProviderKind::Github,
            403,
            json!({"message":"Resource not accessible by integration","errors":[{"message":"Check permissions"}]}),
            "Resource not accessible by integration",
            "Check permissions",
            PermissionDenied,
        ),
        (
            GitProviderKind::Github,
            404,
            json!({"message":"Not Found","documentation_url":"https://docs.github.com/rest"}),
            "Not Found",
            "https://docs.github.com/rest",
            ProviderNotFound,
        ),
        (
            GitProviderKind::Gitlab,
            400,
            json!({"message":{"base":["is missing"]},"error_description":"Request invalid"}),
            "is missing",
            "Request invalid",
            ProviderValidation,
        ),
        (
            GitProviderKind::Gitlab,
            409,
            json!({"message":"Merge refused","error":"conflict","error_description":"The remote head moved"}),
            "Merge refused",
            "The remote head moved",
            MergeConflict,
        ),
    ] {
        let reply = Reply {
            provider,
            status: StatusCode::from_u16(status).unwrap(),
            headers: Default::default(),
            bytes: serde_json::to_vec(&body).unwrap(),
            truncated: false,
        };
        let error = reply.check().unwrap_err();
        assert_eq!(error.message, legacy);
        assert_eq!(error.http_status, Some(status));
        assert_eq!(error.public_code(), expected);
        let diagnostic = error.diagnostic.unwrap();
        assert!(diagnostic.contains(detail), "{diagnostic}");
        assert!(!diagnostic.contains("private=secret"));
        assert!(diagnostic.len() <= 2048);
    }
}

#[tokio::test]
async fn provider_trace_keeps_full_log_and_bounded_tail() {
    for large in [false, true] {
        let body = if large {
            format!("{}\ntail-runtime-secret", "x".repeat(LOG_CAP + 1024))
        } else {
            format!("{}\nlast", "line\n".repeat(4000))
        };
        let expected = body.clone();
        let (t, task) = fake_forge(GitProviderKind::Gitlab, move |e| {
            if e.uri.ends_with("/trace") {
                raw(200, body.clone())
            } else {
                response(404, json!({}))
            }
        })
        .await;
        let value = gl(
            &t,
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"1"}),
        )
        .await
        .unwrap();
        assert_eq!(
            value["componentErrors"],
            json!([
                {"component":"testReport","publicCode":"provider_not_found"}
            ])
        );
        let text = value["logText"].as_str().unwrap();
        if large {
            assert_eq!(value["logTruncated"], true);
            assert!(text.ends_with("tail-[redacted]"));
            assert!(!text.contains("runtime-secret"));
        } else {
            assert_eq!(text, expected);
            assert!(value.get("logTruncated").is_none());
            assert!(text.len() > 16 * 1024);
        }
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_failed_job_details_rejects_when_both_components_fail() {
    let (t, task) = fake_forge(GitProviderKind::Gitlab, |e| {
        if e.uri.ends_with("/trace") {
            response(403, json!({"message":"trace unavailable"}))
        } else {
            response(404, json!({"message":"job missing"}))
        }
    })
    .await;
    let error = gl(
        &t,
        json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"1"}),
    )
    .await
    .unwrap_err();
    assert_eq!(error.message, "trace unavailable");
    assert_eq!(
        error.public_code(),
        super::error_body::PublicCode::PermissionDenied
    );
    task.abort();
}

#[tokio::test]
async fn provider_ca_bundle_keeps_certificate_verification() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
    let pem = cert.pem();
    let identity =
        native_tls::Identity::from_pkcs8(pem.as_bytes(), signing_key.serialize_pem().as_bytes())
            .unwrap();
    let acceptor =
        tokio_native_tls::TlsAcceptor::from(native_tls::TlsAcceptor::new(identity).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!(
        "https://localhost:{}",
        listener.local_addr().unwrap().port()
    );
    let task = tokio::spawn(async move {
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let Ok(mut stream) = acceptor.accept(socket).await else {
                    return;
                };
                let mut request = [0; 8192];
                let n = stream.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..n]);
                assert!(request
                    .to_ascii_lowercase()
                    .contains("private-token: runtime-secret"));
                let body = r#"{"default_branch":"main"}"#;
                let response=format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len());
                stream.write_all(response.as_bytes()).await.unwrap();
            });
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ca.pem");
    std::fs::write(&path, pem).unwrap();
    let repo = format!("{origin}/g/p");
    let bad = Transport::new(
        GitProviderKind::Gitlab,
        &repo,
        &origin,
        "runtime-secret".into(),
        GitAuthScheme::GitlabPrivateToken,
        Instant::now(),
        5000,
        None,
        false,
    )
    .unwrap();
    assert!(bad.get("", &[]).await.is_err());
    assert_eq!(
        bad.pat_get("", false, PatRequest::Repository).await.err(),
        Some(super::pat::Denial::Transient)
    );
    let good = Transport::new(
        GitProviderKind::Gitlab,
        &repo,
        &origin,
        "runtime-secret".into(),
        GitAuthScheme::GitlabPrivateToken,
        Instant::now(),
        5000,
        Some(&path),
        false,
    )
    .unwrap();
    assert_eq!(good.get("", &[]).await.unwrap()["default_branch"], "main");
    let reply = good
        .pat_get("", false, PatRequest::Repository)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&reply.bytes).unwrap()["default_branch"],
        "main"
    );
    let wrong_host = origin.replace("localhost", "127.0.0.1");
    let wrong = Transport::new(
        GitProviderKind::Gitlab,
        &format!("{wrong_host}/g/p"),
        &wrong_host,
        "runtime-secret".into(),
        GitAuthScheme::GitlabPrivateToken,
        Instant::now(),
        5000,
        Some(&path),
        false,
    )
    .unwrap();
    assert_eq!(
        wrong.pat_get("", false, PatRequest::Repository).await.err(),
        Some(super::pat::Denial::Transient)
    );
    std::fs::write(&path, "invalid certificate").unwrap();
    assert!(Transport::new(
        GitProviderKind::Gitlab,
        &repo,
        &origin,
        "runtime-secret".into(),
        GitAuthScheme::GitlabPrivateToken,
        Instant::now(),
        5000,
        Some(&path),
        false
    )
    .is_err());
    task.abort();
}

#[tokio::test]
async fn provider_engine_dispatch_uses_shared_options_and_structured_errors() {
    let (t, task) = fake(GitProviderKind::Gitlab, |_| {
        response(200, json!({"id":91,"default_branch":"main"}))
    })
    .await;
    let engine = crate::RuntimeEngine::new();
    let repo = format!("{}/g/p", t.base.origin().ascii_serialization());
    let command = || crate::types::Command::ProviderOp {
        provider: GitProviderKind::Gitlab,
        repo_url: repo.clone(),
        token: "runtime-secret".into(),
        existence_token: None,
        auth_scheme: GitAuthScheme::GitlabPrivateToken,
        deadline_ms: 5000,
        op: crate::types::ProviderOperation::Probe {
            expected_repository_id: None,
        },
        result_features: Vec::new(),
        admitted_at: Instant::now(),
    };
    assert_eq!(
        engine.handle_command(command()).await.unwrap().unwrap(),
        json!({"ok":true,"value":{"gitProvider":"gitlab","defaultBranch":"main","repoId":"91"}})
    );
    engine.set_upstream_transport(crate::mcp_proxy::public_transport::PublicTransportOptions {
        allow_private_upstreams: false,
        ca_bundle: Some("/missing-provider-ca.pem".into()),
    });
    let value = engine.handle_command(command()).await.unwrap().unwrap();
    assert_eq!(value["ok"], false);
    assert_eq!(value["error"]["class"], "invalid");
    task.abort();
}

#[tokio::test]
async fn webhook_create_and_update_event_payloads() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let (t, task) = fake(provider, move |event| {
            sink.lock().unwrap().push(event);
            response(200, json!({"id":17,"url":"https://unc.example/hook"}))
        })
        .await;
        for (op, expected) in [
            (
                json!({"type":"registerWebhook","webhookUrl":"https://unc.example/hook","secret":"stored-secret"}),
                json!({"id":"17"}),
            ),
            (
                json!({"type":"updateWebhookEvents","secret":"stored-secret","webhookId":"17/part","webhookUrl":"https://unc.example/hook"}),
                Value::Null,
            ),
        ] {
            let result = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            };
            assert_eq!(result.unwrap(), expected);
        }
        let events = events.lock().unwrap();
        assert_eq!(
            events.len(),
            if provider == GitProviderKind::Gitlab {
                3
            } else {
                2
            }
        );
        let create = &events[0];
        let update = events.last().unwrap();
        assert_eq!(create.method, "POST");
        assert!(create.uri.ends_with("/hooks"));
        assert!(update.uri.ends_with("/hooks/17%2Fpart"));
        match provider {
            GitProviderKind::Github => {
                let events = json!([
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
                    "pull_request_review"
                ]);
                assert_eq!(create.auth.as_deref(), Some("Bearer runtime-secret"));
                assert_eq!(
                    create.body,
                    json!({"config":{"url":"https://unc.example/hook","content_type":"json","secret":"stored-secret"},"events":events,"active":true})
                );
                assert_eq!(update.method, "PATCH");
                assert_eq!(update.body, json!({"add_events":events}));
            }
            GitProviderKind::Gitlab => {
                assert_eq!(create.auth.as_deref(), Some("runtime-secret"));
                assert_eq!(
                    create.body,
                    json!({"url":"https://unc.example/hook","token":"stored-secret","merge_requests_events":true,"note_events":true,"pipeline_events":true,"job_events":true,"push_events":true,"issues_events":true,"confidential_issues_events":true,"confidential_note_events":true,"releases_events":true,"tag_push_events":true,"deployment_events":true})
                );
                assert_eq!(update.method, "PUT");
                assert_eq!(
                    update.body,
                    json!({"url":"https://unc.example/hook","token":"stored-secret","merge_requests_events":true,"note_events":true,"pipeline_events":true,"job_events":true,"push_events":true,"issues_events":true,"confidential_issues_events":true,"confidential_note_events":true,"releases_events":true,"tag_push_events":true,"deployment_events":true})
                );
            }
        }
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_signing_registration_negotiates_from_stored_token_flag() {
    for flag in [Some(true), Some(false), None] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
            sink.lock().unwrap().push(event);
            let mut value = json!({"id":17});
            if let Some(flag) = flag {
                value["signing_token_present"] = json!(flag);
            }
            response(200, value)
        })
        .await;
        let signing = format!(
            "whsec_{}",
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [37u8; 32])
        );
        let result = gl(&t, json!({"type":"registerWebhook","webhookUrl":"https://cp.test/hook","secret":"legacy-registration-secret","signingSecret":signing})).await.unwrap();
        assert_eq!(result, json!({"id":"17","signed":flag == Some(true)}));
        let events = events.lock().unwrap();
        assert_eq!(events.len(), if flag == Some(true) { 2 } else { 3 });
        assert_eq!(events[0].method, "POST");
        assert_eq!(events[0].body["signing_token"], signing);
        assert!(events[0].body.get("token").is_none());
        for event in [
            "push_events",
            "merge_requests_events",
            "note_events",
            "pipeline_events",
            "job_events",
            "issues_events",
            "confidential_issues_events",
            "confidential_note_events",
            "releases_events",
            "tag_push_events",
            "deployment_events",
        ] {
            assert_eq!(events[0].body[event], false);
            assert_eq!(events.last().unwrap().body[event], true);
            if flag != Some(true) {
                assert_eq!(events[1].body[event], false);
            }
        }
        for event in &events[1..] {
            assert_eq!(event.method, "PUT");
            if flag == Some(true) {
                assert_eq!(event.body["signing_token"], signing);
                assert!(event.body.get("token").is_none());
            } else {
                assert_eq!(event.body["token"], "legacy-registration-secret");
                assert!(event.body.get("signing_token").is_none());
            }
        }
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_signing_fallback_failure_cleans_up_and_redacts_both_candidates() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let signing = format!(
        "whsec_{}",
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [38u8; 32])
    );
    let echoed = signing.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
        let method = event.method.clone();
        sink.lock().unwrap().push(event);
        match method.as_str() {
            "GET" => response(200, json!([])),
            "PUT" => response(
                403,
                json!({"message":format!("denied legacy-fallback-secret {echoed}")}),
            ),
            _ => response(200, json!({"id":17})),
        }
    })
    .await;
    let error = gl(&t, json!({"type":"registerWebhook","webhookUrl":"https://cp.test/hook","secret":"legacy-fallback-secret","signingSecret":signing})).await.unwrap_err();
    assert_eq!(error.class, "forbidden");
    assert!(!error.message.contains("legacy-fallback-secret"));
    assert!(!error.message.contains(&signing));
    let events = events.lock().unwrap();
    assert_eq!(
        events.iter().map(|e| e.method.as_str()).collect::<Vec<_>>(),
        ["POST", "PUT", "DELETE"]
    );
    task.abort();
}

fn stalled_hook_response() -> Response<Body> {
    response(200, json!({})).map(|_| {
        Body::from_stream(futures_util::stream::once(async {
            std::future::pending::<std::result::Result<bytes::Bytes, std::io::Error>>().await
        }))
    })
}

#[tokio::test]
async fn gitlab_signing_fallback_timeout_uses_independent_cleanup_budget() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let hooks = Arc::new(Mutex::new(Vec::<Value>::new()));
    let remote = hooks.clone();
    let (mut t, task) = fake(GitProviderKind::Gitlab, move |event| {
        let method = event.method.clone();
        sink.lock().unwrap().push(event.clone());
        match method.as_str() {
            "GET" => response(200, json!(*remote.lock().unwrap())),
            "POST" => {
                // This forge ignores signing_token. No subscriptions may be active.
                assert_eq!(event.body["push_events"], false);
                remote.lock().unwrap().push(event.body);
                response(200, json!({"id":17,"signing_token_present":false}))
            }
            "PUT" => {
                assert_eq!(event.body["token"], "timeout-legacy-candidate");
                assert_eq!(event.body["push_events"], false);
                stalled_hook_response()
            }
            "DELETE" => {
                remote.lock().unwrap().clear();
                response(204, Value::Null)
            }
            _ => panic!("unexpected hook request"),
        }
    })
    .await;
    t.deadline = Instant::now() + Duration::from_millis(500);
    let error = gl(&t, json!({"type":"registerWebhook","webhookUrl":"https://cp.test/hook","secret":"timeout-legacy-candidate","signingSecret":"whsec_timeout-signing-candidate"})).await.unwrap_err();
    assert_eq!(error.class, "ambiguous");
    assert!(t.remaining().is_err());
    assert!(
        hooks.lock().unwrap().is_empty(),
        "expired admission prevented cleanup"
    );
    assert_eq!(
        events
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.method.as_str())
            .collect::<Vec<_>>(),
        ["POST", "PUT", "DELETE"]
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_lost_hook_create_response_keeps_unknown_hook_disabled() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let (mut t, task) = fake(GitProviderKind::Gitlab, move |event| {
        assert_eq!(event.method, "POST");
        for name in [
            "push_events",
            "merge_requests_events",
            "note_events",
            "pipeline_events",
            "job_events",
        ] {
            assert_eq!(event.body[name], false);
        }
        sink.lock().unwrap().push(event);
        stalled_hook_response()
    })
    .await;
    t.deadline = Instant::now() + Duration::from_millis(500);
    let error = gl(&t, json!({"type":"registerWebhook","webhookUrl":"https://cp.test/hook","secret":"legacy-candidate","signingSecret":"whsec_candidate","deferActivation":true})).await.unwrap_err();
    assert_eq!(error.class, "ambiguous");
    assert!(error.message.contains("ownership unconfirmed"));
    assert_eq!(events.lock().unwrap().len(), 1);
    task.abort();
}

#[tokio::test]
async fn gitlab_deferred_registration_records_disabled_hook_before_configuration() {
    for signed in [true, false] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
            let method = event.method.clone();
            sink.lock().unwrap().push(event);
            if method == "GET" {
                response(200, json!({"id":17,"url":"https://cp.test/hook"}))
            } else {
                response(200, json!({"id":17,"signing_token_present":signed}))
            }
        })
        .await;
        let created = gl(&t, json!({"type":"registerWebhook","webhookUrl":"https://cp.test/hook","secret":"legacy-candidate","signingSecret":"whsec_candidate","deferActivation":true,"registrationId":"owned-attempt"})).await.unwrap();
        assert_eq!(
            created,
            json!({"id":"17","signed":signed,"pendingActivation":true})
        );
        assert_eq!(events.lock().unwrap().len(), 1);
        assert_eq!(
            events.lock().unwrap()[0].body["name"],
            "unc-registration:owned-attempt"
        );
        assert_eq!(events.lock().unwrap()[0].body["push_events"], false);
        let secret = if signed {
            "whsec_candidate"
        } else {
            "legacy-candidate"
        };
        gl(&t, json!({"type":"updateWebhookEvents","webhookId":"17","webhookUrl":"https://cp.test/hook","secret":secret,"disabled":true})).await.unwrap();
        assert_eq!(
            events.lock().unwrap().last().unwrap().body["push_events"],
            false
        );
        gl(&t, json!({"type":"updateWebhookEvents","webhookId":"17","webhookUrl":"https://cp.test/hook","secret":secret})).await.unwrap();
        assert_eq!(
            events.lock().unwrap().last().unwrap().body["push_events"],
            true
        );
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_signed_update_preserves_signing_key_and_remote_url() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
        sink.lock().unwrap().push(event);
        response(
            200,
            json!({"id":17,"url":"https://remote.test/current-hook"}),
        )
    })
    .await;
    let secret = format!(
        "whsec_{}",
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [39u8; 32])
    );
    gl(&t, json!({"type":"updateWebhookEvents","webhookId":"17","webhookUrl":"https://cp.test/new-hook","secret":secret})).await.unwrap();
    let events = events.lock().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1].body["signing_token"], secret);
    assert_eq!(events[1].body["url"], "https://remote.test/current-hook");
    assert!(events[1].body.get("token").is_none());
    task.abort();
}

#[tokio::test]
async fn webhook_update_preserves_error_class_and_http_status() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for (status, class) in [
            (401, "unauthorized"),
            (403, "forbidden"),
            (404, "not_found"),
            (409, "conflict"),
            (422, "invalid"),
            (429, "rate_limited"),
            (503, "transient"),
        ] {
            let (t, task) = fake(provider, move |_| response(status, json!({}))).await;
            let op = json!({"type":"updateWebhookEvents","secret":"stored-secret","webhookId":"17","webhookUrl":"https://unc.example/hook"});
            let error = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            }
            .unwrap_err();
            assert_eq!(error.class, class);
            assert_eq!(error.http_status, Some(status));
            task.abort();
        }
    }
}

#[test]
fn github_checks_progress_matches_settlement_contract() {
    let runs = json!([
        {"id":456,"name":"test","status":"queued","details_url":"https://github.com/o/r/actions/runs/123/job/456","check_suite":{"id":77},"started_at":"2026-10-18T08:00:00Z"},
        {"id":457,"name":"test","status":"in_progress","details_url":"https://github.com/o/r/actions/runs/124/job/457","started_at":"2026-10-18T08:00:05.250Z"},
        {"id":458,"name":"lint","status":"completed","conclusion":"failure","details_url":"https://ci.example/build/1","check_suite":{"id":9},"started_at":"2026-10-18 10:00:01 +0200","completed_at":"2026-10-18T08:00:38.999Z","output":{"title":"boom","summary":"details"}},
        {"id":459,"name":"build","status":"completed","conclusion":"success","started_at":null,"completed_at":"invalid"},
        {"id":460,"name":"optional","status":"completed","conclusion":"neutral","completed_at":"2026-10-18 08:00:38 UTC"},
        {"status":"waiting","started_at":"2026-10-18T08:00:00Z","completed_at":null}
    ]);
    let settlements = runs
        .as_array()
        .unwrap()
        .iter()
        .map(github::settlement)
        .collect::<Vec<_>>();
    let progress = settlements
        .iter()
        .map(|value| value["progress"].clone())
        .collect::<Vec<_>>();
    assert_eq!(
        progress,
        vec![
            json!({"jobs":[{"key":"123/test","id":456,"name":"test","status":"queued"}]}),
            json!({"jobs":[{"key":"124/test","id":457,"name":"test","status":"running","startedAt":"2026-10-18T08:00:05Z"}]}),
            json!({"jobs":[{"key":"suite:9/lint","id":458,"name":"lint","status":"failure","startedAt":"2026-10-18T08:00:01Z","finishedAt":"2026-10-18T08:00:38Z"}]}),
            json!({"jobs":[{"key":"build","id":459,"name":"build","status":"success"}]}),
            json!({"jobs":[{"key":"optional","id":460,"name":"optional","status":"cleared","final":true,"finishedAt":"2026-10-18T08:00:38Z"}]}),
            json!({"jobs":[{"key":"CI","name":"CI","status":"queued"}]}),
        ]
    );
    let mut failure = settlements[2].clone();
    failure.as_object_mut().unwrap().remove("progress");
    assert_eq!(
        failure,
        json!({"kind":"completed","succeeded":[],"failed":["lint"],"failedJobs":[{"name":"lint","id":"458"}],"cleared":[],"errorByCheck":{"lint":"boom"},"outputSummary":"details"})
    );
    assert_eq!(settlements[0]["kind"], "running");
    assert_eq!(settlements[3]["succeeded"], json!(["build"]));
    assert_eq!(settlements[4]["kind"], "cleared");
}

#[tokio::test]
async fn gitlab_running_pipeline_progress_maps_all_job_statuses() {
    let (t, task) = fake_repository_aliases(GitProviderKind::Gitlab, |event| {
        if event.uri.ends_with("/merge_requests/2") {
            let mut mr = pull();
            mr["head_pipeline"] = json!({"id":8812,"source":"merge_request_event","sha":"b".repeat(40),"ref":"feature","status":"running"});
            return response(200, mr);
        }
        if event.uri.contains("/pipelines/8812/bridges?") { return response(200, json!([])); }
        assert!(event.uri.contains("/pipelines/8812/jobs?"));
        response(200, json!([
            {"id":1,"name":"lint","status":"success","started_at":"2026-10-18 08:00:00 UTC","finished_at":"2026-10-18 08:00:38 UTC"},
            {"id":2,"name":"test","status":"failed","started_at":"invalid","finished_at":null},
            {"id":3,"name":"e2e","status":"running","started_at":"2026-10-18T08:01:00.250Z"},
            {"id":4,"name":"deploy","status":"created"},
            {"id":5,"name":"release","status":"manual"},
            {"id":6,"name":"pending","status":"pending"},
            {"id":7,"name":"resource","status":"waiting_for_resource"},
            {"id":8,"name":"preparing","status":"preparing"},
            {"id":9,"name":"scheduled","status":"scheduled"},
            {"id":10,"name":"canceling","status":"canceling"},
            {"id":11,"name":"skipped","status":"skipped"},
            {"id":12,"name":"canceled","status":"canceled"},
            {"id":13,"name":"unknown","status":"unknown"},
            {"id":14,"name":"","status":"running"}
        ]))
    }).await;
    let checks = gl(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
        .await
        .unwrap();
    assert_eq!(
        checks["settlements"][0],
        json!({"kind":"running","running":["e2e","deploy","pending"],"progress":{"pipelineId":8812,"jobs":[
            {"key":"lint","id":1,"name":"lint","status":"success","startedAt":"2026-10-18T08:00:00Z","finishedAt":"2026-10-18T08:00:38Z"},
            {"key":"test","id":2,"name":"test","status":"failure"},
            {"key":"e2e","id":3,"name":"e2e","status":"running","startedAt":"2026-10-18T08:01:00Z"},
            {"key":"deploy","id":4,"name":"deploy","status":"queued"},
            {"key":"release","id":5,"name":"release","status":"cleared"},
            {"key":"pending","id":6,"name":"pending","status":"queued"},
            {"key":"resource","id":7,"name":"resource","status":"queued"},
            {"key":"preparing","id":8,"name":"preparing","status":"queued"},
            {"key":"scheduled","id":9,"name":"scheduled","status":"queued"},
            {"key":"canceling","id":10,"name":"canceling","status":"running"},
            {"key":"skipped","id":11,"name":"skipped","status":"cleared"},
            {"key":"canceled","id":12,"name":"canceled","status":"cleared","final":true}
        ]}})
    );
    task.abort();
}

#[test]
fn gitlab_pipeline_settlement_marks_only_non_resumable_clears_final() {
    let mut jobs = vec![
        json!({"id":1,"name":"lint","status":"success"}),
        json!({"id":2,"name":"flaky","status":"failed"}),
        json!({"id":3,"name":"optional","status":"failed","allow_failure":true}),
        json!({"id":4,"name":"test","status":"canceled"}),
        json!({"id":5,"name":"deploy","status":"skipped"}),
        json!({"id":6,"name":"release","status":"manual"}),
    ];
    let settlement =
        super::gitlab::pipeline_settlement(&json!({"id":900,"status":"success"}), &mut jobs)
            .unwrap();
    assert_eq!(settlement["succeeded"], json!(["lint"]));
    assert_eq!(settlement["failed"], json!([]));
    assert_eq!(
        settlement["cleared"],
        json!(["flaky", "optional", "test", "deploy", "release"])
    );
    assert_eq!(
        settlement["progress"],
        json!({"pipelineId":900,"jobs":[
            {"key":"lint","id":1,"name":"lint","status":"success"},
            {"key":"flaky","id":2,"name":"flaky","status":"cleared","final":true},
            {"key":"optional","id":3,"name":"optional","status":"cleared","final":true},
            {"key":"test","id":4,"name":"test","status":"cleared","final":true},
            {"key":"deploy","id":5,"name":"deploy","status":"cleared"},
            {"key":"release","id":6,"name":"release","status":"cleared"}
        ]})
    );
}

#[tokio::test]
async fn transport_headers_follow_the_admitted_auth_scheme() {
    for (provider, scheme) in [
        (GitProviderKind::Github, GitAuthScheme::GithubToken),
        (GitProviderKind::Gitlab, GitAuthScheme::GitlabPrivateToken),
        (GitProviderKind::Gitlab, GitAuthScheme::GitlabOauth),
    ] {
        let (t, task) = fake_with_scheme(provider, scheme, move |event| {
            if scheme == GitAuthScheme::GitlabPrivateToken {
                assert_eq!(event.private_token.as_deref(), Some("runtime-secret"));
                assert_eq!(event.authorization, None);
            } else {
                assert_eq!(
                    event.authorization.as_deref(),
                    Some("Bearer runtime-secret")
                );
                assert_eq!(event.private_token, None);
            }
            assert_eq!(
                event.api_version.as_deref(),
                (provider == GitProviderKind::Github).then_some("2022-11-28")
            );
            response(200, json!({}))
        })
        .await;
        t.request(Method::GET, "/probe", &[], None, false, None, false)
            .await
            .unwrap();
        task.abort();
    }
    assert!(Transport::new(
        GitProviderKind::Github,
        "https://github.com/o/r",
        "https://github.com",
        "token".into(),
        GitAuthScheme::GitlabOauth,
        Instant::now(),
        1000,
        None,
        false
    )
    .is_err());
}

#[tokio::test]
async fn github_installation_token_validation_and_operations() {
    let (t, task) = fake_repository_aliases_with_token(
        GitProviderKind::Github,
        GitAuthScheme::GithubToken,
        "ghs_installation_regression",
        |event| {
            assert_eq!(
                event.authorization.as_deref(),
                Some("Bearer ghs_installation_regression")
            );
            assert!(event.private_token.is_none());
            assert_eq!(event.api_version.as_deref(), Some("2022-11-28"));
            let path = event.uri.split('?').next().unwrap();
            match (event.method.as_str(), path) {
                ("GET", "/repos/o/r") => response(200, json!({"id":42,"default_branch":"main"})),
                ("GET", "/user") => response(
                    403,
                    json!({"message":"Resource not accessible by integration"}),
                ),
                ("GET", "/repos/o/r/branches/main") => response(200, json!({})),
                ("GET", "/repos/o/r/pulls/2") | ("POST", "/repos/o/r/pulls") => {
                    response(200, pull())
                }
                ("POST", "/repos/o/r/issues/2/comments") => raw(201, "{}"),
                ("GET", "/repos/o/r/collaborators/octocat/permission") => {
                    response(200, json!({"permission":"write","user":{"id":42}}))
                }
                ("GET", path) if path.ends_with("/check-runs") => {
                    check_runs_response(200, json!({"check_runs":[]}))
                }
                _ => panic!("unexpected request: {event:?}"),
            }
        },
    )
    .await;
    assert_eq!(
        gh(&t, json!({"type":"probe"})).await.unwrap(),
        json!({"gitProvider":"github","defaultBranch":"main","repoId":"17"})
    );
    assert_eq!(
        gh(
            &t,
            json!({"type":"validateCredentials","defaultBranch":"main"})
        )
        .await
        .unwrap(),
        json!({"repoId":"17","login":null,"email":null})
    );
    gh(&t, json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main","title":"test"})).await.unwrap();
    gh(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
        .await
        .unwrap();
    assert_eq!(
        gh(
            &t,
            json!({"type":"getCollaboratorPermission","login":"octocat","userId":"42"})
        )
        .await
        .unwrap(),
        json!({"permission":"write","userId":"42"})
    );
    task.abort();
}

#[tokio::test]
async fn github_repository_id_and_auth_failures_remain_typed() {
    for id in [
        json!(null),
        json!(true),
        json!(-1),
        json!(1.5),
        json!(""),
        json!("bad"),
        json!(0),
    ] {
        let (t, task) = fake(GitProviderKind::Github, move |_| {
            response(200, json!({"id":id,"default_branch":"main"}))
        })
        .await;
        for op in [
            json!({"type":"probe"}),
            json!({"type":"validateCredentials","defaultBranch":"main"}),
        ] {
            assert_eq!(gh(&t, op).await.unwrap_err().class, "invalid");
        }
        task.abort();
    }
    for (status, at_branch) in [(401, false), (401, true), (403, true)] {
        let (t, task) = fake_with_token(
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            "ghs_expired",
            move |event| {
                if at_branch && event.uri == "/repos/o/r" {
                    response(200, json!({"id":42}))
                } else {
                    response(status, json!({"message":"refused"}))
                }
            },
        )
        .await;
        let error = gh(
            &t,
            json!({"type":"validateCredentials","defaultBranch":"main"}),
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.class,
            if status == 401 {
                "unauthorized"
            } else {
                "forbidden"
            }
        );
        assert_eq!(error.http_status, Some(status));
        task.abort();
    }
    let (t, task) = fake_with_token(
        GitProviderKind::Github,
        GitAuthScheme::GithubToken,
        "ghs_expired",
        |event| {
            if event.method == "GET" {
                response(200, pull())
            } else {
                response(401, json!({"message":"expired"}))
            }
        },
    )
    .await;
    let error = gh(
        &t,
        json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"}),
    )
    .await
    .unwrap_err();
    assert_eq!(error.class, "merge_refused");
    assert_eq!(error.http_status, Some(401));
    task.abort();
}

async fn fake_host(
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let router = Router::new()
        .fallback(serve)
        .with_state(Arc::new(handler) as Handler);
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let t = Transport::new(
        GitProviderKind::Gitlab,
        &origin,
        &origin,
        "runtime-bot-secret".into(),
        GitAuthScheme::GitlabPrivateToken,
        Instant::now(),
        120000,
        None,
        true,
    )
    .unwrap();
    (t, task)
}
fn paged_response(value: Value, next: Option<u32>) -> Response<Body> {
    let mut builder = Response::builder()
        .status(200)
        .header("content-type", "application/json");
    if let Some(next) = next {
        builder = builder.header("x-next-page", next.to_string());
    }
    builder.body(Body::from(value.to_string())).unwrap()
}
fn query_page(uri: &str) -> u32 {
    uri.split(['?', '&'])
        .find_map(|part| part.strip_prefix("page="))
        .and_then(|page| page.parse().ok())
        .unwrap_or(1)
}

#[tokio::test]
async fn forge_host_transport_requires_a_bare_origin_and_root_paths() {
    crate::test_clock::frozen(async {
        let host = |repo: &str, provider: GitProviderKind, bound: &str| {
            Transport::new(
                provider,
                repo,
                bound,
                "host-mode-sentinel".into(),
                match provider {
                    GitProviderKind::Github => GitAuthScheme::GithubToken,
                    GitProviderKind::Gitlab => GitAuthScheme::GitlabPrivateToken,
                },
                crate::test_clock::now(),
                120000,
                None,
                true,
            )
        };
        let gitlab = GitProviderKind::Gitlab;
        assert!(host("https://forge.example", gitlab, "https://forge.example").is_ok());
        assert!(host("https://forge.example/", gitlab, "https://forge.example").is_ok());
        assert!(host("https://forge.example/g/p", gitlab, "https://forge.example").is_err());
        assert!(host("https://forge.example", gitlab, "https://evil.example").is_err());
        let github = GitProviderKind::Github;
        let gh = host("https://github.com", github, "https://github.com").unwrap();
        assert_eq!(gh.url("/users/bot", &[], true).unwrap().as_str(), "https://api.github.com/users/bot");
        assert!(gh.url("/issues", &[], false).is_err());
        for url in [
            "http://github.com", "https://www.github.com", "https://github.com:444",
            "https://api.github.com", "https://evil.example", "https://github.com/o/r",
            "https://github.com/?query=1",
        ] {
            assert!(host(url, github, url).is_err(), "{url}");
        }
        assert!(host("https://github.com", github, "https://evil.example").is_err());
        // A repository operation keeps refusing a bare origin.
        assert!(Transport::new(
            gitlab,
            "https://forge.example",
            "https://forge.example",
            "host-mode-sentinel".into(),
            GitAuthScheme::GitlabPrivateToken,
            crate::test_clock::now(),
            1000,
            None,
            false,
        )
        .is_err());
        let mut t = host("https://forge.example", gitlab, "https://forge.example").unwrap();
        t.clock = crate::test_clock::now;
        assert!(t.url("/repository/branches", &[], false).is_err());
        assert_eq!(
            t.url("/user", &[], true).unwrap().as_str(),
            "https://forge.example/api/v4/user"
        );
        for op in [
            json!({"type":"probe"}),
            json!({"type":"registerWebhook","webhookUrl":"https://cp.example/h","secret":"host-refused-webhook-secret"}),
        ] {
            assert_eq!(gl(&t, op).await.unwrap_err().class, "invalid");
        }
    })
    .await;
}

#[tokio::test]
async fn gitlab_bot_identity_reads_user_and_token_expiry() {
    let expiry_ok = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let flag = expiry_ok.clone();
    let (t, task) = fake_host(move |e| {
        assert_eq!(e.private_token.as_deref(), Some("runtime-bot-secret"));
        match e.uri.as_str() {
            "/api/v4/user" => response(
                200,
                json!({"id":4242,"username":"group_17_bot_abc","bot":true,"email":"x@noreply"}),
            ),
            "/api/v4/personal_access_tokens/self"
                if flag.load(std::sync::atomic::Ordering::Relaxed) =>
            {
                response(200, json!({"expires_at":"2027-01-01"}))
            }
            "/api/v4/personal_access_tokens/self" => response(403, json!({"message":"403"})),
            other => panic!("unexpected {other}"),
        }
    })
    .await;
    assert_eq!(
        gl(&t, json!({"type":"gitlabBotIdentity"})).await.unwrap(),
        json!({"userId":"4242","username":"group_17_bot_abc","bot":true,"tokenExpiresAt":"2027-01-01"})
    );
    expiry_ok.store(false, std::sync::atomic::Ordering::Relaxed);
    assert_eq!(
        gl(&t, json!({"type":"gitlabBotIdentity"})).await.unwrap()["tokenExpiresAt"],
        Value::Null
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_bot_coverage_keeps_direct_memberships_only() {
    let (t, task) = fake_host(|e| {
        let path = e.uri.split('?').next().unwrap();
        match path {
            "/api/v4/groups" => match query_page(&e.uri) {
                1 => paged_response(
                    json!([{"id":1,"full_path":"Team"},{"id":2,"full_path":"Team/Sub"}]),
                    Some(2),
                ),
                _ => paged_response(json!([{"id":3,"full_path":"shared-in"}]), None),
            },
            "/api/v4/groups/1/members/4242" => response(200, json!({"id":4242,"access_level":30})),
            // Inherited from Team, and a group shared with one of the bot's groups.
            "/api/v4/groups/2/members/4242" | "/api/v4/groups/3/members/4242" => {
                response(404, json!({"message":"404 Not found"}))
            }
            "/api/v4/projects" => {
                assert!(e.uri.contains("membership=true"));
                assert!(e.uri.contains("simple=false"));
                paged_response(
                    json!([
                        {"id":91,"path_with_namespace":"Other/Repo","permissions":{"project_access":{"access_level":40},"group_access":null}},
                        {"id":92,"path_with_namespace":"team/sub/x","permissions":{"project_access":null,"group_access":{"access_level":30}}},
                        {"id":93,"path_with_namespace":"partner/shared","permissions":{"project_access":null,"group_access":null}},
                        {"id":94,"path_with_namespace":"docs/guide","permissions":{"project_access":{"access_level":20},"group_access":null}}
                    ]),
                    None,
                )
            }
            other => panic!("unexpected {other}"),
        }
    })
    .await;
    assert_eq!(
        gl(&t, json!({"type":"gitlabBotCoverage","userId":"4242"}))
            .await
            .unwrap(),
        json!({"memberships":[
            {"kind":"project","path":"docs/guide","accessLevel":20,"projectId":"94"},
            {"kind":"project","path":"other/repo","accessLevel":40,"projectId":"91"},
            {"kind":"group","path":"team","accessLevel":30}
        ]})
    );
    assert_eq!(
        gl(&t, json!({"type":"gitlabBotCoverage","userId":"../1"}))
            .await
            .unwrap_err()
            .class,
        "invalid"
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_bot_coverage_refuses_more_than_the_group_cap() {
    let (t, task) = fake_host(|e| {
        let page = query_page(&e.uri);
        let groups = (0..100)
            .map(|i| json!({"id":page * 1000 + i,"full_path":format!("g{page}-{i}")}))
            .collect::<Vec<_>>();
        paged_response(json!(groups), Some(page + 1))
    })
    .await;
    let error = gl(&t, json!({"type":"gitlabBotCoverage","userId":"7"}))
        .await
        .unwrap_err();
    assert_eq!(error.class, "invalid");
    assert_eq!(error.message, "the bot can see more than 2000 groups");
    task.abort();
}

#[tokio::test]
async fn gitlab_bot_projects_filter_before_paging_across_a_page_boundary() {
    let (t, task) = fake_host(|e| {
        assert!(e.uri.starts_with("/api/v4/projects?"));
        assert!(e.uri.contains("min_access_level=30"));
        let project = |id: u32, path: &str| {
            json!({"id":id,"path_with_namespace":path,"http_url_to_repo":format!("https://gitlab.example/{path}.git"),"default_branch":"main"})
        };
        match query_page(&e.uri) {
            1 => paged_response(
                json!([project(1, "partner/shared"), project(2, "Team/A")]),
                Some(2),
            ),
            2 => paged_response(
                json!([project(3, "team/b"), project(4, "partner/also-shared"), project(5, "team/c"), project(6, "teammate/x")]),
                None,
            ),
            other => panic!("unexpected page {other}"),
        }
    })
    .await;
    let coverage = json!([{"kind":"group","path":"team"}]);
    let first = gl(
        &t,
        json!({"type":"gitlabBotProjects","coverage":coverage,"cursor":null,"pageSize":2}),
    )
    .await
    .unwrap();
    let paths = |value: &Value| {
        value["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["pathWithNamespace"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(paths(&first), ["Team/A", "team/b"]);
    assert_eq!(first["nextCursor"], json!({"gitlabPage":2,"skip":1}));
    let second = gl(
        &t,
        json!({"type":"gitlabBotProjects","coverage":coverage,"cursor":first["nextCursor"],"pageSize":2}),
    )
    .await
    .unwrap();
    assert_eq!(paths(&second), ["team/c"]);
    assert_eq!(second["nextCursor"], Value::Null);
    let direct = gl(
        &t,
        json!({"type":"gitlabBotProjects","coverage":[{"kind":"project","path":"partner/shared"}],"cursor":null,"pageSize":null}),
    )
    .await
    .unwrap();
    assert_eq!(paths(&direct), ["partner/shared"]);
    assert_eq!(
        gl(
            &t,
            json!({"type":"gitlabBotProjects","coverage":coverage,"cursor":null,"pageSize":0}),
        )
        .await
        .unwrap_err()
        .class,
        "invalid"
    );
    task.abort();
}

#[tokio::test]
async fn provider_closed_at_is_optional_and_preserves_forge_timestamp() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for closed_at in [None, Some("2026-10-19T04:00:00Z")] {
            let (t, task) = fake_forge(provider, move |_| {
                let mut data = pull();
                data["state"] = json!("closed");
                if let Some(timestamp) = closed_at {
                    data["closed_at"] = json!(timestamp);
                }
                response(200, data)
            })
            .await;
            let value = match provider {
                GitProviderKind::Github => gh(
                    &t,
                    json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
                )
                .await
                .unwrap(),
                GitProviderKind::Gitlab => gl(
                    &t,
                    json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
                )
                .await
                .unwrap(),
            };
            assert_eq!(value.get("closedAt").and_then(Value::as_str), closed_at);
            task.abort();
        }
    }
}

#[test]
fn github_alias_provider_origin_check_preserves_other_origin_boundaries() {
    for (repo, origin) in [
        ("https://www.github.com/o/r", "https://github.com"),
        ("https://github.com/o/r", "https://www.github.com"),
    ] {
        Transport::new(
            GitProviderKind::Github,
            repo,
            origin,
            "ghs_alias".into(),
            GitAuthScheme::GithubToken,
            Instant::now(),
            1000,
            None,
            false,
        )
        .unwrap();
    }
    for origin in [
        "http://github.com",
        "https://github.com:444",
        "https://evil.example",
        "ssh://github.com",
    ] {
        assert!(Transport::new(
            GitProviderKind::Github,
            "https://github.com/o/r",
            origin,
            "ghs_alias".into(),
            GitAuthScheme::GithubToken,
            Instant::now(),
            1000,
            None,
            false
        )
        .is_err());
    }
}

#[tokio::test]
async fn github_alias_ciphertext_admission_then_provider_execution() {
    crate::test_clock::frozen(async {
        use crate::kbs::{envelope::*, key_store::AccountKeyStore};
        for (sealed_origin, repo_url) in [
            ("https://www.github.com", "https://github.com/o/r"),
            ("https://github.com", "https://www.github.com/o/r"),
        ] {
            let (private, public) = generate_keypair();
            let mut keys = AccountKeyStore::default();
            keys.insert("alias-key".into(), private).unwrap();
            let envelope = SealedEnvelope::seal(
                &public,
                "alias-key",
                b"ghs_alias_ciphertext",
                SecretBinding::new("git-token", sealed_origin, ""),
            )
            .unwrap();
            let mut command: crate::wire::WireCommand = serde_json::from_value(json!({
                "type":"ProviderOp","provider":"github","repoUrl":repo_url,
                "token":envelope,"authScheme":"github_token","deadlineMs":120000,"op":{"type":"probe"}
            }))
            .unwrap();
            command.open_secrets(&keys).unwrap();
            let crate::types::Command::ProviderOp {
                provider,
                repo_url,
                token,
                auth_scheme,
                op,
                ..
            } = crate::wire::wire_command_to_command(command).unwrap()
            else {
                panic!("wrong command")
            };
            let (stub, task) = fake_with_token(provider, auth_scheme, "ghs_alias_ciphertext", |e| {
                assert_eq!(
                    e.authorization.as_deref(),
                    Some("Bearer ghs_alias_ciphertext")
                );
                response(200, json!({"id":42,"default_branch":"main"}))
            })
            .await;
            let mut admitted = Transport::new(
                provider,
                &repo_url,
                &canonical_origin(&repo_url).unwrap(),
                token,
                auth_scheme,
                crate::test_clock::now(),
                120000,
                None,
                false,
            )
            .unwrap();
            admitted.clock = crate::test_clock::now;
            admitted.base = stub.base.clone();
            let value = super::github::execute(&admitted, op).await.unwrap();
            assert_eq!(value["repoId"], "42");
            task.abort();
        }
    })
    .await;
}

#[tokio::test]
async fn gitlab_project_lookup_returns_the_numeric_id() {
    let (t, task) = fake_host(|e| {
        assert_eq!(e.uri, "/api/v4/projects/team%2Fplatform");
        response(
            200,
            json!({"id":91,"path_with_namespace":"team/platform","default_branch":"main"}),
        )
    })
    .await;
    assert_eq!(
        gl(
            &t,
            json!({"type":"gitlabProjectLookup","path":"team/platform"})
        )
        .await
        .unwrap(),
        json!({"id":"91","pathWithNamespace":"team/platform","defaultBranch":"main"})
    );
    assert_eq!(
        gl(&t, json!({"type":"gitlabProjectLookup","path":"platform"}))
            .await
            .unwrap_err()
            .class,
        "invalid"
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_host_op_dispatch_redacts_the_bot_token() {
    let (t, task) = fake_host(|_| {
        response(
            200,
            json!({"id":7,"username":"leaks-runtime-bot-dispatch-secret","bot":true}),
        )
    })
    .await;
    let origin = t.base.origin().ascii_serialization();
    let engine = crate::RuntimeEngine::new();
    let value = engine
        .handle_command(crate::types::Command::ProviderOp {
            provider: GitProviderKind::Gitlab,
            repo_url: origin.clone(),
            token: "runtime-bot-dispatch-secret".into(),
            existence_token: None,
            auth_scheme: GitAuthScheme::GitlabPrivateToken,
            deadline_ms: 5000,
            op: crate::types::ProviderOperation::GitlabBotIdentity,
            result_features: Vec::new(),
            admitted_at: Instant::now(),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(value["ok"], true);
    assert!(!value.to_string().contains("runtime-bot-dispatch-secret"));
    let repo_op = engine
        .handle_command(crate::types::Command::ProviderOp {
            provider: GitProviderKind::Gitlab,
            repo_url: format!("{origin}/g/p"),
            token: "runtime-bot-dispatch-secret".into(),
            existence_token: None,
            auth_scheme: GitAuthScheme::GitlabPrivateToken,
            deadline_ms: 5000,
            op: crate::types::ProviderOperation::GitlabBotIdentity,
            result_features: Vec::new(),
            admitted_at: Instant::now(),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(repo_op["ok"], false);
    assert_eq!(repo_op["error"]["class"], "invalid");
    task.abort();
}

#[tokio::test]
async fn provider_comment_permission_reads_preserve_paths_auth_and_identity() {
    crate::test_clock::frozen(async {
        for permission in ["admin", "write", "read", "none"] {
            let (mut t, task) = fake(GitProviderKind::Github, move |event| {
                assert_eq!(event.method, "GET");
                assert_eq!(event.uri, "/repos/o/r/collaborators/octo%2Fcat/permission");
                assert_eq!(
                    event.authorization.as_deref(),
                    Some("Bearer runtime-secret")
                );
                assert_eq!(event.api_version.as_deref(), Some("2022-11-28"));
                assert!(event.private_token.is_none());
                assert_eq!(event.body, Value::Null);
                response(200, json!({"permission":permission,"user":{"id":99}}))
            })
            .await;
            t.clock = crate::test_clock::now;
            // The control plane compares the response identity to the webhook actor.
            let op = json!({"type":"getCollaboratorPermission","login":"octo/cat","userId":"42"});
            assert!(!serde_json::from_value::<ProviderOperation>(op.clone())
                .unwrap()
                .is_host_op());
            assert_eq!(
                gh(&t, op).await.unwrap(),
                json!({"permission":permission,"userId":"99"})
            );
            task.abort();
        }

        for scheme in [
            GitAuthScheme::GitlabPrivateToken,
            GitAuthScheme::GitlabOauth,
        ] {
            let (mut t, task) = fake_with_scheme(GitProviderKind::Gitlab, scheme, move |event| {
                assert_eq!(event.method, "GET");
                assert_eq!(event.uri, "/api/v4/projects/g%2Fp/members/all/42");
                assert_eq!(event.body, Value::Null);
                assert!(event.api_version.is_none());
                match scheme {
                    GitAuthScheme::GitlabPrivateToken => {
                        assert_eq!(event.private_token.as_deref(), Some("runtime-secret"));
                        assert!(event.authorization.is_none());
                    }
                    GitAuthScheme::GitlabOauth => {
                        assert_eq!(
                            event.authorization.as_deref(),
                            Some("Bearer runtime-secret")
                        );
                        assert!(event.private_token.is_none());
                    }
                    _ => unreachable!(),
                }
                response(200, json!({"access_level":30}))
            })
            .await;
            t.clock = crate::test_clock::now;
            let op = json!({"type":"getMemberAccessLevel","userId":"42"});
            assert!(!serde_json::from_value::<ProviderOperation>(op.clone())
                .unwrap()
                .is_host_op());
            assert_eq!(gl(&t, op).await.unwrap(), json!({"accessLevel":30}));
            task.abort();
        }
    })
    .await;
}

#[tokio::test]
async fn linked_push_access_uses_automation_permissions_and_checks_identity() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, server) = fake(provider, move |event| {
            assert_eq!(event.method, "GET");
            if provider == GitProviderKind::Github {
                assert!(event.uri.ends_with("/collaborators/actor/permission"));
                response(200, json!({"permission":"write","user":{"id":42}}))
            } else {
                assert_eq!(event.private_token.as_deref(), Some("runtime-secret"));
                assert!(event.uri.ends_with("/members/all/42"));
                response(
                    200,
                    json!({"id":42,"access_level":30,"state":"active","expires_at":null}),
                )
            }
        })
        .await;
        let op = ProviderOperation::CheckUserPushAccess {
            expected_repository_id: None,
            user_id: "42".into(),
            login: "actor".into(),
        };
        let value = match provider {
            GitProviderKind::Github => github::execute(&t, op).await,
            GitProviderKind::Gitlab => gitlab::execute(&t, op).await,
        }
        .unwrap();
        assert_eq!(value, json!({"allowed":true}));
        let mismatch = ProviderOperation::CheckUserPushAccess {
            expected_repository_id: None,
            user_id: "43".into(),
            login: "actor".into(),
        };
        if provider == GitProviderKind::Github {
            assert_eq!(
                gh(
                    &t,
                    json!({"type":"getCollaboratorPermission","login":"actor","userId":"43"})
                )
                .await
                .unwrap(),
                json!({"permission":"write","userId":"42"})
            );
            assert_eq!(
                github::execute(&t, mismatch).await.unwrap(),
                json!({"allowed":false})
            );
        }
        server.abort();
    }
}

#[tokio::test]
async fn github_shared_permission_parser_preserves_validation_and_http_errors() {
    crate::test_clock::frozen(async {
        for (data, comment_error, push_allowed) in [
            (
                json!({"permission":"maintain","user":{"id":42}}),
                "invalid collaborator permission",
                Some(true),
            ),
            (
                json!({"permission":"unknown","user":{"id":42}}),
                "invalid collaborator permission",
                Some(false),
            ),
            (
                json!({"permission":null,"user":{"id":42}}),
                "provider response missing string",
                Some(false),
            ),
            (
                json!({"permission":30,"user":{"id":42}}),
                "provider response missing string",
                Some(false),
            ),
            (
                json!({"permission":"","user":{"id":42}}),
                "provider response missing string",
                Some(false),
            ),
            (
                json!({"user":{"id":42}}),
                "provider response missing string",
                Some(false),
            ),
            (
                json!({"permission":"write"}),
                "provider response missing id",
                None,
            ),
            (json!({}), "provider response missing string", None),
        ] {
            let (mut t, server) = fake(GitProviderKind::Github, move |_| {
                response(200, data.clone())
            })
            .await;
            t.clock = crate::test_clock::now;
            let error = gh(
                &t,
                json!({"type":"getCollaboratorPermission","login":"actor","userId":"42"}),
            )
            .await
            .unwrap_err();
            assert_eq!(error.class, "invalid");
            assert_eq!(error.message, comment_error);
            assert_eq!(error.http_status, None);
            let push = gh(
                &t,
                json!({"type":"checkUserPushAccess","login":"actor","userId":"42"}),
            )
            .await;
            match push_allowed {
                Some(allowed) => assert_eq!(push.unwrap(), json!({"allowed":allowed})),
                None => {
                    let error = push.unwrap_err();
                    assert_eq!(error.class, "invalid");
                    assert_eq!(error.message, "provider response missing id");
                    assert_eq!(error.http_status, None);
                }
            }
            server.abort();
        }
        for (status, class) in [(403, "forbidden"), (404, "not_found"), (500, "transient")] {
            let (mut t, server) = fake(GitProviderKind::Github, move |_| {
                response(status, json!({"message":"permission unavailable"}))
            })
            .await;
            t.clock = crate::test_clock::now;
            let error = gh(
                &t,
                json!({"type":"getCollaboratorPermission","login":"actor","userId":"42"}),
            )
            .await
            .unwrap_err();
            assert_eq!(error.class, class);
            assert_eq!(error.http_status, Some(status));
            let push = gh(
                &t,
                json!({"type":"checkUserPushAccess","login":"actor","userId":"42"}),
            )
            .await;
            if status == 404 {
                assert_eq!(push.unwrap(), json!({"allowed":false}));
            } else {
                let error = push.unwrap_err();
                assert_eq!(error.class, class);
                assert_eq!(error.http_status, Some(status));
            }
            server.abort();
        }
    })
    .await;
}

#[tokio::test]
async fn provider_comment_permissions_reject_malformed_responses_and_coordinates() {
    for data in [
        json!({"user":{"id":42}}),
        json!({"permission":null,"user":{"id":42}}),
        json!({"permission":30,"user":{"id":42}}),
        json!({"permission":"maintain","user":{"id":42}}),
        json!({"permission":"unexpected","user":{"id":42}}),
        json!({"permission":"write"}),
        json!({"permission":"write","user":{"id":null}}),
        json!({"permission":"write","user":{"id":""}}),
        json!({"permission":"write","user":{"id":{}}}),
    ] {
        crate::test_clock::frozen(async {
            let (mut t, task) = fake(GitProviderKind::Github, move |_| {
                response(200, data.clone())
            })
            .await;
            t.clock = crate::test_clock::now;
            let error = gh(
                &t,
                json!({"type":"getCollaboratorPermission","login":"octocat","userId":"42"}),
            )
            .await
            .unwrap_err();
            assert_eq!(error.class, "invalid");
            assert_eq!(error.http_status, None);
            task.abort();
        })
        .await;
    }
    for data in [
        json!({}),
        json!({"access_level":null}),
        json!({"access_level":"30"}),
        json!({"access_level":-1}),
        json!({"access_level":30.5}),
    ] {
        crate::test_clock::frozen(async {
            let (mut t, task) = fake(GitProviderKind::Gitlab, move |_| {
                response(200, data.clone())
            })
            .await;
            t.clock = crate::test_clock::now;
            assert_eq!(
                gl(&t, json!({"type":"getMemberAccessLevel","userId":"42"}))
                    .await
                    .unwrap_err()
                    .class,
                "invalid"
            );
            task.abort();
        })
        .await;
    }
    crate::test_clock::frozen(async {
        let (mut t, task) = fake(GitProviderKind::Gitlab, |event| {
            panic!("invalid member ID reached forge: {event:?}")
        })
        .await;
        t.clock = crate::test_clock::now;
        for user in [
            "",
            "../42",
            "42/notes",
            "octocat",
            "42?x=1",
            "123456789012345678901",
        ] {
            assert_eq!(
                gl(&t, json!({"type":"getMemberAccessLevel","userId":user}))
                    .await
                    .unwrap_err()
                    .class,
                "invalid"
            );
        }
        task.abort();
    })
    .await;
}

#[tokio::test]
async fn provider_comment_ops_reject_incompatible_forges_without_requests() {
    crate::test_clock::frozen(async {
        for (provider, op) in [
            (
                GitProviderKind::Github,
                json!({"type":"getMemberAccessLevel","userId":"42"}),
            ),
            (
                GitProviderKind::Gitlab,
                json!({"type":"getCollaboratorPermission","login":"octocat","userId":"42"}),
            ),
        ] {
            let (mut t, task) = fake(provider, |event| {
                panic!("unsupported op reached forge: {event:?}")
            })
            .await;
            t.clock = crate::test_clock::now;
            let error = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            }
            .unwrap_err();
            assert_eq!(error.class, "invalid");
            assert_eq!(error.http_status, None);
            task.abort();
        }
    })
    .await;
}

#[tokio::test]
async fn provider_issue_replies_preserve_issue_coordinates_body_and_auth() {
    crate::test_clock::frozen(async {
        for (provider, scheme) in [
            (GitProviderKind::Github, GitAuthScheme::GithubToken),
            (GitProviderKind::Gitlab, GitAuthScheme::GitlabPrivateToken),
            (GitProviderKind::Gitlab, GitAuthScheme::GitlabOauth),
        ] {
            let (mut t, task) = fake_forge_with_token(provider, scheme, "runtime-secret", move |event| {
                assert_eq!(event.method, "POST");
                assert_eq!(event.body, json!({"body":"issue reply\nsecond line"}));
                match provider {
                    GitProviderKind::Github => {
                        assert_eq!(event.uri, "/repositories/17/issues/7/comments");
                        assert_eq!(event.api_version.as_deref(), Some("2022-11-28"));
                    }
                    GitProviderKind::Gitlab => {
                        assert_eq!(event.uri, "/api/v4/projects/17/issues/7/notes");
                        assert!(event.api_version.is_none());
                    }
                }
                match scheme {
                    GitAuthScheme::GitlabPrivateToken => {
                        assert_eq!(event.private_token.as_deref(), Some("runtime-secret"));
                        assert!(event.authorization.is_none());
                    }
                    _ => {
                        assert_eq!(
                            event.authorization.as_deref(),
                            Some("Bearer runtime-secret")
                        );
                        assert!(event.private_token.is_none());
                    }
                }
                response(201, routing_comment(provider, "issue", 19, "issue reply\nsecond line"))
            })
            .await;
            t.clock = crate::test_clock::now;
            let op =
                json!({"type":"postComment","expectedRepositoryId":"17","target":{"kind":"issue","number":7},"body":"issue reply\nsecond line"});
            assert!(!serde_json::from_value::<ProviderOperation>(op.clone())
                .unwrap()
                .is_host_op());
            let result = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            };
            assert_eq!(result.unwrap()["commentId"], "19");
            task.abort();
        }
    })
    .await;
}

#[tokio::test]
async fn committed_replies_are_ambiguous_after_uncertain_responses() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for (op, suffix) in [
            (
                json!({"type":"postComment","expectedRepositoryId":"17","target":{"kind":"issue","number":7},"body":"reply"}),
                "/issues/7/notes",
            ),
            (
                json!({"type":"postComment","expectedRepositoryId":"17","target":{"kind":"pr","number":7},"body":"reply"}),
                "/merge_requests/7/notes",
            ),
        ] {
            for status in [Some(408), Some(425), Some(500), Some(504), None] {
                let committed = Arc::new(Mutex::new(Vec::new()));
                let sink = committed.clone();
                crate::test_clock::frozen(async {
                    let (mut t, task) = fake_forge(provider, move |event| {
                        assert_eq!(event.method, "POST");
                        let expected_path = match provider {
                            GitProviderKind::Github => {
                                "/repositories/17/issues/7/comments".to_owned()
                            }
                            GitProviderKind::Gitlab => format!("/api/v4/projects/17{suffix}"),
                        };
                        assert_eq!(event.uri, expected_path);
                        sink.lock().unwrap().push(event.body);
                        match status {
                            Some(status) => {
                                response(status, json!({"message":"response unavailable"}))
                            }
                            None => raw(
                                200,
                                Body::from_stream(futures_util::stream::iter([Err::<String, _>(
                                    std::io::Error::other("response lost"),
                                )])),
                            ),
                        }
                    })
                    .await;
                    t.clock = crate::test_clock::now;
                    let error = match provider {
                        GitProviderKind::Github => gh(&t, op.clone()).await,
                        GitProviderKind::Gitlab => gl(&t, op.clone()).await,
                    }
                    .unwrap_err();
                    assert_eq!(error.class, "ambiguous");
                    assert_eq!(error.http_status, status);
                    if status.is_some() {
                        assert_eq!(error.message, "response unavailable");
                    }
                    assert_eq!(*committed.lock().unwrap(), vec![json!({"body":"reply"})]);
                    task.abort();
                })
                .await;
            }
        }
    }
}

#[tokio::test]
async fn provider_comment_ops_surface_forbidden_and_missing_errors() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let read = match provider {
            GitProviderKind::Github => {
                json!({"type":"getCollaboratorPermission","login":"octocat","userId":"42"})
            }
            GitProviderKind::Gitlab => json!({"type":"getMemberAccessLevel","userId":"42"}),
        };
        for op in [
            read,
            json!({"type":"postComment","expectedRepositoryId":"17","target":{"kind":"issue","number":7},"body":"reply"}),
            json!({"type":"postComment","expectedRepositoryId":"17","target":{"kind":"pr","number":7},"body":"reply"}),
        ] {
            for (status, class) in [(403, "forbidden"), (404, "not_found")] {
                crate::test_clock::frozen(async {
                    let (mut t, task) = fake_forge(provider, move |_| {
                        response(status, json!({"message":"denied"}))
                    })
                    .await;
                    t.clock = crate::test_clock::now;
                    let error = match provider {
                        GitProviderKind::Github => gh(&t, op.clone()).await,
                        GitProviderKind::Gitlab => gl(&t, op.clone()).await,
                    }
                    .unwrap_err();
                    assert_eq!(error.class, class);
                    assert_eq!(error.http_status, Some(status));
                    assert_eq!(error.message, "denied");
                    task.abort();
                })
                .await;
            }
        }
    }
}

#[tokio::test]
async fn reviewer_requests_skip_authors_token_owners_and_existing_reviews() {
    for scenario in [
        "author",
        "token_owner",
        "requested",
        "reviewed",
        "renamed",
        "new",
    ] {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let captured = calls.clone();
        let (t, server) = fake(GitProviderKind::Github, move |event| {
            captured.lock().unwrap().push(event.clone());
            match (event.method.as_str(), event.uri.as_str()) {
                ("GET", "/repos/o/r") => response(200, json!({"id":17})),
                ("GET", "/repositories/17/pulls/7") => response(200, json!({"state":"open","user":{"id":if scenario=="author" {42} else {99}}, "requested_reviewers":if scenario=="requested" {json!([{"id":42}])} else {json!([])}})),
                ("GET", "/users/actor") => response(200, json!({"id":if scenario=="renamed" {43} else {42}})),
                ("GET", "/user") => response(200, json!({"id":if scenario=="token_owner" {42} else {99}})),
                ("GET", uri) if uri.starts_with("/repositories/17/pulls/7/reviews?") => response(200, if scenario=="reviewed" {json!([{"user":{"id":42}}])} else {json!([])}),
                ("POST", "/repositories/17/pulls/7/requested_reviewers") => { assert_eq!(event.body, json!({"reviewers":["actor"]})); response(201, json!({})) },
                _ => panic!("unexpected event {event:?}"),
            }
        }).await;
        github::execute(
            &t,
            ProviderOperation::RequestReviewers {
                expected_repository_id: "17".into(),
                number: 7,
                user_id: "42".into(),
                login: "actor".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            calls
                .lock()
                .unwrap()
                .iter()
                .filter(|c| c.method == "POST")
                .count(),
            usize::from(scenario == "new")
        );
        server.abort();
    }
}

#[tokio::test]
async fn gitlab_review_preserves_reviewers_and_skips_authors_and_token_owner() {
    for scenario in ["author", "token_owner", "requested", "new"] {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let captured = calls.clone();
        let (t, server) = fake(GitProviderKind::Gitlab, move |event| {
            captured.lock().unwrap().push(event.clone());
            if event.uri == "/api/v4/projects/g%2Fp" {
                assert_eq!(event.method, "GET");
                return response(200, json!({"id":17}));
            }
            if event.uri == "/api/v4/user" { return response(200, json!({"id":if scenario=="token_owner" {42} else {99}})); }
            assert_eq!(event.uri, "/api/v4/projects/17/merge_requests/7");
            if event.method=="GET" { return response(200, json!({"state":"opened","author":{"id":if scenario=="author" {42} else {99}},"reviewers":if scenario=="requested" {json!([{"id":42}])} else {json!([{"id":17}])}})); }
            assert_eq!(event.method, "PUT");
            assert_eq!(event.body, json!({"reviewer_ids":[17,42]}));
            response(200, json!({}))
        }).await;
        gitlab::execute(
            &t,
            ProviderOperation::RequestReviewers {
                expected_repository_id: "17".into(),
                number: 7,
                user_id: "42".into(),
                login: "actor".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            calls
                .lock()
                .unwrap()
                .iter()
                .filter(|c| c.method == "PUT")
                .count(),
            usize::from(scenario == "new")
        );
        server.abort();
    }
}

/// The fake GitHub of `github_branch_policy.json`: one repository whose
/// tokens see only what their permissions allow. A held route parks its
/// reply until `release`, after notifying `stalled`.
struct PolicyForge {
    origin: String,
    task: tokio::task::JoinHandle<()>,
    requests: Arc<Mutex<Vec<String>>>,
    stalled: Arc<tokio::sync::Notify>,
    release: tokio::sync::watch::Sender<bool>,
}

async fn branch_policy_forge(fixture: Arc<Value>, case: Arc<Value>) -> PolicyForge {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let stalled = Arc::new(tokio::sync::Notify::new());
    let (release, release_rx) = tokio::sync::watch::channel(false);
    let app = Router::new().fallback({
        let (requests, stalled) = (requests.clone(), stalled.clone());
        move |request: Request| {
            let (fixture, case, requests, stalled) =
                (fixture.clone(), case.clone(), requests.clone(), stalled.clone());
            let mut release_rx = release_rx.clone();
            async move {
                let token = request
                    .headers()
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.strip_prefix("Bearer "))
                    .unwrap_or("")
                    .to_owned();
                let method = request.method().clone();
                let path = request.uri().path().to_owned();
                let query = request.uri().query().unwrap_or("").to_owned();
                let body: Value = serde_json::from_slice(
                    &to_bytes(request.into_body(), 1024 * 1024).await.unwrap(),
                )
                .unwrap_or(Value::Null);
                requests.lock().unwrap().push(format!("{method} {path}"));
                let grants = &fixture["tokens"][&token];
                if grants.is_null() {
                    return response(401, json!({"message":"Bad credentials"}));
                }
                let classic = grants["classic"] == true;
                let can = |permission: &str| {
                    if classic {
                        permission != "administration" || grants["admin"] == true
                    } else {
                        grants["permissions"][permission].is_string()
                    }
                };
                let hold = |route: &str| case["hold"] == route;
                let forbidden =
                    || response(403, json!({"message":"Resource not accessible by integration"}));
                let id = fixture["repository"]["databaseId"].clone();
                let branch = case["branch"].as_str().unwrap();
                let bound = format!("/repositories/{id}");
                let encoded = utf8_percent_encode_all(branch);
                if method == Method::GET && path == "/repos/o/r" {
                    return response(200, json!({"id":id,"full_name":fixture["repository"]["fullName"]}));
                }
                if method == Method::POST && path == "/graphql" {
                    if hold("graphql") {
                        stalled.notify_one();
                        let _ = release_rx.wait_for(|released| *released).await;
                    }
                    if case["rejects"] == "graphql" {
                        return response(401, json!({"message":"Bad credentials"}));
                    }
                    let inventory = &case["inventory"];
                    if inventory["hidden"] == true {
                        return response(
                            200,
                            json!({"data":{"repository":null},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a Repository"}]}),
                        );
                    }
                    let database_id = inventory.get("databaseId").cloned().unwrap_or(id);
                    let viewer = classic && grants["admin"] == true;
                    if !can("administration") {
                        return response(
                            200,
                            json!({"data":{"repository":{"databaseId":database_id,"viewerCanAdminister":viewer,"branchProtectionRules":null}},"errors":[{"type":"FORBIDDEN","path":["repository","branchProtectionRules"],"message":"Resource not accessible by integration"}]}),
                        );
                    }
                    let rules = case["classic"].as_array().unwrap();
                    let total = inventory.get("totalCount").cloned().unwrap_or(json!(rules.len()));
                    let page = |nodes: Value, next: bool, cursor: Value| {
                        let mut reply = json!({"data":{"repository":{"databaseId":database_id,"viewerCanAdminister":viewer,"branchProtectionRules":{"totalCount":total,"pageInfo":{"hasNextPage":next,"endCursor":cursor},"nodes":nodes}}}});
                        if let Some(errors) = inventory.get("errors") {
                            reply["errors"] = errors.clone();
                        }
                        response(200, reply)
                    };
                    if inventory["endless"] == true {
                        let after = body["variables"]["after"].as_str().unwrap_or("0");
                        let next = after.parse::<u64>().unwrap() + 1;
                        return page(json!([]), true, json!(next.to_string()));
                    }
                    return page(json!(rules), false, Value::Null);
                }
                assert_eq!(method, Method::GET, "unexpected {method} {path}");
                if path == format!("{bound}/rules/branches/{encoded}") {
                    if hold("rulesets") {
                        stalled.notify_one();
                        let _ = release_rx.wait_for(|released| *released).await;
                    }
                    if let Some(status) = case["rulesetStatus"].as_u64() {
                        return response(status as u16, json!({"message":"Forbidden"}));
                    }
                    if !can("metadata") {
                        return forbidden();
                    }
                    assert!(query.contains("per_page=100"));
                    return response(200, case["rulesets"].clone());
                }
                if path == format!("{bound}/branches/{encoded}/protection/required_signatures") {
                    if case["rejects"] == "classic" {
                        return response(401, json!({"message":"Bad credentials"}));
                    }
                    if !can("administration") {
                        return forbidden();
                    }
                    if case["exists"] != true {
                        return response(404, json!({"message":"Branch not found"}));
                    }
                    let rule = case["classic"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|rule| rule["pattern"] == branch);
                    return match rule {
                        Some(rule) => response(200, json!({"enabled":rule["requiresCommitSignatures"]})),
                        None => response(404, json!({"message":"Branch not protected"})),
                    };
                }
                if path == format!("{bound}/branches/{encoded}") {
                    if !can("contents") {
                        return forbidden();
                    }
                    return if case["exists"] == true {
                        response(200, json!({"name":branch,"commit":{"sha":"a".repeat(40)}}))
                    } else {
                        response(404, json!({"message":"Branch not found"}))
                    };
                }
                if path == format!("{bound}/branches") {
                    return if can("contents") { response(200, json!([])) } else { forbidden() };
                }
                panic!("unexpected {method} {path}");
            }
        }
    });
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    PolicyForge {
        origin,
        task,
        requests,
        stalled,
        release,
    }
}

fn utf8_percent_encode_all(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}

fn branch_policy_transport(forge: &PolicyForge, token: &str, frozen: bool) -> Transport {
    let mut t = Transport::new(
        GitProviderKind::Github,
        "https://github.com/o/r",
        "https://github.com",
        token.into(),
        GitAuthScheme::GithubToken,
        Instant::now(),
        120000,
        None,
        false,
    )
    .unwrap();
    t.base = url::Url::parse(&forge.origin).unwrap();
    if frozen {
        t.clock = crate::test_clock::now;
        t.deadline = crate::test_clock::now() + Duration::from_secs(20);
    }
    t
}

/// Every case of `github_branch_policy.json`: each token's `branch_rules`
/// with and without the evidence flag, and the case's `checkBranch`.
async fn serve_branch_policy_cases() {
    let fixture: Arc<Value> = Arc::new(
        serde_json::from_str(include_str!(
            "../../tests/fixtures/github_branch_policy.json"
        ))
        .unwrap(),
    );
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let branch = case["branch"].as_str().unwrap();
        let forge = branch_policy_forge(fixture.clone(), Arc::new(case.clone())).await;
        let t = branch_policy_transport(&forge, "ghs_check_branch", false);
        assert_eq!(
            gh(
                &t,
                json!({"type":"checkBranch","branch":branch,"expectedRepositoryId":"18"})
            )
            .await
            .unwrap(),
            case["checkBranch"],
            "{name}: checkBranch"
        );
        for run in case["runs"].as_array().unwrap() {
            let token = run["token"].as_str().unwrap();
            let held = !case["hold"].is_null() && !run["evidence"].is_null();
            forge.requests.lock().unwrap().clear();
            let mut op = json!({"type":"branch_rules","branch":branch,"expectedRepositoryId":"18"});
            if !run["evidence"].is_null() {
                op["branchPolicyEvidence"] = run["evidence"].clone();
            }
            let t = branch_policy_transport(&forge, token, held);
            let result = if held {
                crate::test_clock::frozen(async {
                    let answer = gh(&t, op);
                    tokio::pin!(answer);
                    tokio::select! {
                        _ = forge.stalled.notified() => {}
                        result = &mut answer => panic!("{name}: answered before the hold: {result:?}"),
                    }
                    tokio::time::advance(if case["hold"] == "graphql" {
                        super::github::BRANCH_POLICY_INVENTORY_TIMEOUT * 2
                    } else {
                        Duration::from_secs(30)
                    })
                    .await;
                    answer.await
                })
                .await
            } else {
                gh(&t, op).await
            };
            match run.get("error") {
                Some(class) => assert_eq!(
                    result.map_err(|e| e.class),
                    Err(class.as_str().unwrap()),
                    "{name}: {token} {}",
                    run["evidence"]
                ),
                None => assert_eq!(
                    result.unwrap(),
                    run["value"],
                    "{name}: {token} {}",
                    run["evidence"]
                ),
            }
            assert!(!t.mutation_started(), "{name}: {token} marked a mutation");
            let requests = forge.requests.lock().unwrap().clone();
            let existence = format!(
                "GET /repositories/18/branches/{}",
                utf8_percent_encode_all(branch)
            );
            assert!(
                !requests
                    .iter()
                    .any(|r| r == &existence || r.ends_with("/branches")),
                "{name}: {token} probed the branch: {requests:?}"
            );
            if run["evidence"].is_null() {
                assert!(
                    !requests.iter().any(|r| r.starts_with("POST")),
                    "{name}: {token} read the inventory without the flag"
                );
            }
        }
        forge.release.send_replace(true);
        forge.task.abort();
    }
}

#[tokio::test]
async fn signed_commit_branch_rules_combine_sources_and_keep_denials_unknown() {
    serve_branch_policy_cases().await;
    for refuse_ruleset in [true, false] {
        for veto in [true, false] {
            let (mut t, task) = fake(GitProviderKind::Github, move |e| {
                if !e.uri.contains("/rules/branches/")
                    && !e.uri.ends_with("/protection/required_signatures")
                {
                    return response(200, json!({"id":1}));
                }
                let rules = e.uri.contains("/rules/branches/");
                if rules == refuse_ruleset {
                    response(401, json!({"message":"Bad credentials"}))
                } else if rules {
                    response(
                        200,
                        if veto {
                            json!([{"type":"required_signatures"}])
                        } else {
                            json!([])
                        },
                    )
                } else {
                    response(200, json!({"enabled":veto}))
                }
            })
            .await;
            let op = json!({"type":"branch_rules","branch":"main","expectedRepositoryId":"1"});
            let mut expected = json!({"requiresSignedCommits":veto.then_some(true)});
            assert_eq!(gh(&t, op.clone()).await.unwrap(), expected);
            t.result_features
                .push(crate::types::ProviderResultFeature::BranchRuleCredentials);
            expected["credentialRejected"] = json!(true);
            assert_eq!(gh(&t, op).await.unwrap(), expected);
            task.abort();
        }
    }
    for (rules, classic, expected) in [
        (200, 200, json!(false)),
        (403, 200, Value::Null),
        (200, 403, Value::Null),
    ] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.uri.contains("/rules/branches/release%2Fnext") {
                response(rules, json!([]))
            } else if e.uri.ends_with("/protection/required_signatures") {
                response(classic, json!({"enabled":false}))
            } else {
                panic!("unexpected {}", e.uri)
            }
        })
        .await;
        assert_eq!(
            gh(&t, json!({"type":"branch_rules","branch":"release/next"}))
                .await
                .unwrap(),
            json!({"requiresSignedCommits":expected})
        );
        task.abort();
    }
    for ruleset in [true, false] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.uri.contains("/rules/branches/") {
                response(
                    200,
                    if ruleset {
                        json!([{"type":"required_signatures","ruleset_source_type":"Organization"}])
                    } else {
                        json!([])
                    },
                )
            } else {
                response(200, json!({"enabled":!ruleset}))
            }
        })
        .await;
        assert_eq!(
            gh(&t, json!({"type":"branch_rules","branch":"main"}))
                .await
                .unwrap(),
            json!({"requiresSignedCommits":true})
        );
        task.abort();
    }
    for (status, body, expected) in [
        (200, json!({"reject_unsigned_commits":true}), json!(true)),
        // https://docs.gitlab.com/api/project_push_rules/#get-project-push-rules
        (200, json!({"reject_unsigned_commits":false}), json!(false)),
        (
            200,
            json!({"reject_unsigned_commits":null,"id":1,"project_id":3}),
            json!(false),
        ),
        (200, json!({}), Value::Null),
        (
            200,
            json!({"reject_unsigned_commits":"invalid"}),
            Value::Null,
        ),
        (200, Value::Null, json!(false)),
        (403, json!({}), Value::Null),
        (404, json!({}), Value::Null),
    ] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            assert!(e.uri.ends_with("/push_rule"));
            response(status, body.clone())
        })
        .await;
        assert_eq!(
            gl(&t, json!({"type":"branch_rules","branch":"main"}))
                .await
                .unwrap(),
            json!({"requiresSignedCommits":expected})
        );
        task.abort();
    }
}

// https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
#[tokio::test]
async fn github_listed_prs_preserve_merge_evidence() {
    let (t, task) = fake_forge(GitProviderKind::Github, |_| {
        let open = pull();
        let mut closed = pull();
        closed["state"] = json!("closed");
        closed["merged_at"] = Value::Null;
        closed["merge_commit_sha"] = json!("unmerged-test-merge");
        let mut merged = closed.clone();
        merged["merged_at"] = json!("2026-10-20T01:00:00Z");
        merged["merge_commit_sha"] = json!("c".repeat(40));
        assert!(merged.get("merged").is_none());
        response(200, json!([open, closed, merged]))
    })
    .await;
    let prs = gh(
        &t,
        json!({"type":"findPullRequests","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main"}),
    )
    .await
    .unwrap();
    assert_eq!(prs[0]["state"], "open");
    assert_eq!(prs[1]["state"], "closed");
    assert!(prs[1]["mergeCommitSha"].is_null());
    assert!(prs[1]["mergedAt"].is_null());
    assert_eq!(prs[2]["state"], "merged");
    assert_eq!(prs[2]["mergeCommitSha"], "c".repeat(40));
    assert_eq!(prs[2]["mergedAt"], "2026-10-20T01:00:00Z");
    task.abort();
}

// https://docs.github.com/en/rest/checks/runs#update-a-check-run
#[tokio::test]
async fn github_attention_conclusions_fail_gates_and_progress() {
    for conclusion in ["failure", "timed_out", "action_required"] {
        let (t, task) = fake_repository_aliases(GitProviderKind::Github, move |e| {
            if e.uri.ends_with("/pulls/2") { return response(200, pull()); }
            check_runs_response(200,json!({"check_runs":[{"id":9,"name":"test","status":"completed","conclusion":conclusion,"output":{"title":"needs attention"}}]}))
        }).await;
        let result = gh(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
            .await
            .unwrap();
        let check = &result["settlements"][0];
        assert_eq!(check["kind"], "completed");
        assert_eq!(check["failed"], json!(["test"]));
        assert_eq!(check["failedJobs"], json!([{"name":"test","id":"9"}]));
        assert_eq!(check["cleared"], json!([]));
        assert_eq!(check["progress"]["jobs"][0]["status"], "failure");
        task.abort();
    }
}

// https://docs.github.com/en/rest/checks/runs#list-check-run-annotations
#[tokio::test]
async fn github_annotations_follow_link_page_on_the_bound_endpoint() {
    let pages = Arc::new(Mutex::new(Vec::new()));
    let sink = pages.clone();
    let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
        if e.uri.contains("/annotations?") {
            assert!(e.uri.contains("per_page=100"));
            assert_eq!(e.auth.as_deref(), Some("Bearer runtime-secret"));
            let last = e.uri.contains("page=3");
            sink.lock().unwrap().push(e.uri);
            let mut res = response(200, json!([{"path":"src/test.rs","start_line":if last {101} else {1},"annotation_level":"failure","message":"bad"}]));
            if !last {
                res.headers_mut().insert("link", "<https://untrusted.invalid/other?page=3>; rel=\"next\", <https://untrusted.invalid/?page=3>; rel=\"last\"".parse().unwrap());
            }
            return res;
        }
        response(200, json!({"details_url":"https://ci.example/check"}))
    }).await;
    let details = gh(
        &t,
        json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
    )
    .await
    .unwrap();
    assert_eq!(details["annotations"].as_array().unwrap().len(), 2);
    assert_eq!(details["annotations"][1]["line"], 101);
    assert!(details.get("annotationsTruncated").is_none());
    let pages = pages.lock().unwrap();
    assert_eq!(pages.len(), 2);
    assert!(pages[1].starts_with("/repositories/17/check-runs/9/annotations?"));
    task.abort();
}

// https://docs.github.com/en/rest/checks/runs#list-check-run-annotations
#[tokio::test]
async fn github_annotation_limit_is_explicit_and_cycles_fail() {
    for cycle in [false, true] {
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sink = count.clone();
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if !e.uri.contains("/annotations?") {
                return response(200, json!({}));
            }
            let n = sink.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            let mut res = response(200, json!([{"path":"a","start_line":n,"message":"bad"}]));
            let next = if cycle { 1 } else { n + 1 };
            res.headers_mut().insert(
                "link",
                format!("<https://api.github.com/annotations?page={next}>; rel=\"next\"")
                    .parse()
                    .unwrap(),
            );
            res
        })
        .await;
        let result = gh(
            &t,
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
        )
        .await;
        if cycle {
            assert_eq!(result.unwrap_err().message, "annotation pagination cycle");
            assert_eq!(count.load(std::sync::atomic::Ordering::Relaxed), 1);
        } else {
            let details = result.unwrap();
            assert_eq!(details["annotationsTruncated"], true);
            assert_eq!(details["annotations"].as_array().unwrap().len(), MAX_PAGES);
            assert_eq!(count.load(std::sync::atomic::Ordering::Relaxed), MAX_PAGES);
        }
        task.abort();
    }
}

// https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit
#[tokio::test]
async fn github_merge_rate_limits_precede_merge_refusal() {
    for case in ["retry", "remaining", "secondary", "429", "permission"] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.uri.ends_with("/pulls/2") { return response(200, pull()); }
            let mut res = response(if case == "429" {429} else {403}, json!({"message":if case == "secondary" {"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."} else {"Resource not accessible by integration"}}));
            if case == "retry" { res.headers_mut().insert("retry-after", "60".parse().unwrap()); }
            if case == "remaining" { res.headers_mut().insert("x-ratelimit-remaining", "0".parse().unwrap()); }
            res
        }).await;
        let op = json!({"type":"mergePullRequest","number":2,"expectedHeadSha":"b".repeat(40),"expectedBaseBranch":"main"});
        let error = gh(&t, op).await.unwrap_err();
        assert_eq!(
            error.class,
            if case == "permission" {
                "merge_refused"
            } else {
                "rate_limited"
            }
        );
        assert_eq!(
            error.http_status,
            Some(if case == "429" { 429 } else { 403 })
        );
        let error = t.get("/probe", &[]).await.unwrap_err();
        assert_eq!(
            error.class,
            if case == "permission" {
                "forbidden"
            } else {
                "rate_limited"
            }
        );
        task.abort();
    }
}

// https://docs.github.com/en/rest/actions/workflow-jobs#download-job-logs-for-a-workflow-run
#[tokio::test]
async fn github_actions_json_accept_and_optional_log_errors_are_reported() {
    use tracing::instrument::WithSubscriber;
    let capture = crate::telemetry::capture::Capture::default();
    let (dispatch, _logs, _spans) = capture.subscriber();
    let (mut t, task) = fake_forge(GitProviderKind::Github, |e| {
        if e.uri.contains("/annotations?") {
            return response(200, json!([]));
        }
        if e.uri.ends_with("/check-runs/9") {
            return response(
                200,
                json!({"details_url":"https://github.com/o/r/actions/runs/1/job/2"}),
            );
        }
        assert!(e.uri.ends_with("/actions/jobs/2/logs"));
        assert_eq!(e.accept.as_deref(), Some("application/vnd.github+json"));
        Response::builder()
            .status(302)
            .header(
                "location",
                "https://127.0.0.1/signed-download?token=private-log-secret",
            )
            .body(Body::empty())
            .unwrap()
    })
    .await;
    let details = gh(
        &t,
        json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
    )
    .with_subscriber(dispatch)
    .await
    .unwrap();
    assert_eq!(
        details,
        json!({"annotations":[],
        "componentErrors":[{"component":"logs","publicCode":"unknown"}]})
    );
    let warning = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
    assert!(warning.contains("GitHub job logs unavailable"), "{warning}");
    assert!(warning.contains("invalid"), "{warning}");
    assert!(!warning.contains("signed-download"));
    assert!(!warning.contains("private-log-secret"));
    t.result_features = vec![ProviderResultFeature::ComponentDetail];
    let details = gh(
        &t,
        json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"9"}),
    )
    .await
    .unwrap();
    assert_eq!(
        details,
        json!({"annotations":[], "componentErrors":[{"component":"logs","publicCode":"unknown",
            "message":"GitHub Actions log download failed"}]})
    );
    task.abort();
}

// https://docs.gitlab.com/api/project_webhooks/#edit-a-project-webhook
#[tokio::test]
async fn gitlab_event_upgrade_preserves_stored_url_and_secret() {
    let (t, task) = fake(GitProviderKind::Gitlab, |e| {
        assert!(e.uri.ends_with("/hooks/17"));
        if e.method == "GET" {
            // GitLab never returns the token in hook reads.
            return response(
                200,
                json!({"id":17,"url":"https://stored.example/unchanged-hook","push_events":true}),
            );
        }
        assert_eq!(e.method, "PUT");
        assert_eq!(e.body["url"], "https://stored.example/unchanged-hook");
        assert_eq!(e.body["token"], "current-hook-secret-sentinel");
        for flag in [
            "merge_requests_events",
            "note_events",
            "pipeline_events",
            "job_events",
            "push_events",
        ] {
            assert_eq!(e.body[flag], true);
        }
        // Reflected secrets must stay out of provider errors.
        response(422, json!({"message":"current-hook-secret-sentinel"}))
    })
    .await;
    let op = json!({"type":"updateWebhookEvents","webhookId":"17","webhookUrl":"https://new-origin.example/hook","secret":"current-hook-secret-sentinel"});
    let error = gl(&t, op).await.unwrap_err();
    assert_eq!(error.class, "invalid");
    assert!(!error.message.contains("current-hook-secret-sentinel"));
    task.abort();
    let (t, task) = fake(GitProviderKind::Gitlab, |_| {
        panic!("empty secret must fail before HTTP")
    })
    .await;
    assert_eq!(gl(&t, json!({"type":"updateWebhookEvents","webhookId":"17","webhookUrl":"https://new.example/hook","secret":""})).await.unwrap_err().message, "missing GitLab webhook secret");
    task.abort();
}

// https://docs.gitlab.com/ci/yaml/#allow_failure
// https://docs.gitlab.com/api/jobs/#list-all-jobs-by-pipeline
#[tokio::test]
async fn gitlab_allowed_failures_and_successful_pipelines_never_report_failure() {
    for (status, regular_jobs) in [
        (
            "success",
            json!([{"id":1,"name":"lint","status":"success","allow_failure":false},{"id":2,"name":"optional","status":"failed","allow_failure":true}]),
        ),
        (
            "success",
            json!([{"id":2,"name":"optional","status":"failed","allow_failure":true}]),
        ),
        (
            "success",
            json!([{"id":2,"name":"optional","status":"failed"}]),
        ),
        (
            "failed",
            json!([{"id":1,"name":"required","status":"failed","allow_failure":false},{"id":2,"name":"optional","status":"failed","allow_failure":true}]),
        ),
    ] {
        let (t, task) = fake_repository_aliases(GitProviderKind::Gitlab, move |e| {
            if e.uri.ends_with("/merge_requests/2") {
                let mut mr = pull();
                mr["head_pipeline"] =
                    json!({"id":55,"source":"merge_request_event","sha":"b".repeat(40),"ref":"feature","status":status});
                return response(200, mr);
            }
            if e.uri.contains("/bridges?") {
                return response(200, json!([]));
            }
            assert!(e.uri.contains("/pipelines/55/jobs?"));
            response(200, regular_jobs.clone())
        })
        .await;
        let result = gl(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
            .await
            .unwrap();
        let s = &result["settlements"][0];
        assert_eq!(s["kind"], "completed");
        assert_eq!(s["cleared"], json!(["optional"]));
        assert_eq!(
            s["progress"]["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|j| j["name"] == "optional")
                .unwrap()["status"],
            "cleared"
        );
        if status == "success" {
            assert_eq!(s["failed"], json!([]));
            assert_eq!(s["failedJobs"], json!([]));
        } else {
            assert_eq!(s["failed"], json!(["required"]));
            assert_eq!(s["failedJobs"], json!([{"name":"required","id":"1"}]));
        }
        task.abort();
    }
}

// https://docs.gitlab.com/api/jobs/#list-all-trigger-jobs-by-pipeline
// The bridges route supports GitLab versions before the trigger_jobs rename.
#[tokio::test]
async fn gitlab_trigger_only_pipelines_settle_and_paginate() {
    for status in ["success", "failed", "running", "canceled"] {
        let (t, task) = fake_repository_aliases(GitProviderKind::Gitlab, move |e| {
            if e.uri.ends_with("/merge_requests/2") {
                let mut mr = pull(); mr["head_pipeline"] = json!({"id":55,"source":"merge_request_event","sha":"b".repeat(40),"ref":"feature","status":status}); return response(200, mr);
            }
            assert!(e.uri.contains("per_page=100"));
            if e.uri.contains("/jobs?") { return response(200, json!([])); }
            assert!(e.uri.contains("/bridges?"));
            let second = e.uri.contains("page=2");
            let mut r = response(200, if second {json!([{"id":8,"name":"optional-trigger","status":"failed","allow_failure":true,"downstream_pipeline":null}])} else {json!([{"id":7,"name":"trigger","status":status,"allow_failure":false,"downstream_pipeline":{"id":99,"status":status},"started_at":"2026-10-20T01:00:00Z"}])});
            if !second { r.headers_mut().insert("x-next-page", "2".parse().unwrap()); }
            r
        }).await;
        let result = gl(&t, json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40),"pullRequestNumber":2}))
            .await
            .unwrap();
        let s = &result["settlements"][0];
        match status {
            "success" => {
                assert_eq!(s["kind"], "completed");
                assert_eq!(s["succeeded"], json!(["trigger"]));
                assert_eq!(s["failed"], json!([]));
            }
            "failed" => {
                assert_eq!(s["failed"], json!(["trigger"]));
                assert_eq!(s["failedJobs"], json!([]));
            }
            "running" => {
                assert_eq!(s["kind"], "running");
                assert_eq!(s["running"], json!(["trigger"]));
            }
            _ => {
                assert_eq!(s["kind"], "cleared");
                assert_eq!(s["cleared"], json!(["trigger", "optional-trigger"]));
            }
        }
        assert_eq!(s["progress"]["pipelineId"], 55);
        assert_eq!(s["progress"]["jobs"].as_array().unwrap().len(), 2);
        task.abort();
    }
}

// https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-authentication-to-github#githubs-token-formats
// https://docs.gitlab.com/security/tokens/#token-prefixes
#[test]
fn documented_forge_tokens_are_redacted_from_logs_steps_and_test_messages() {
    for prefix in [
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "gloas-",
        "glsoat-",
        "gldt-",
        "glrt-",
        "glrtr-",
        "glcbt-",
        "whsec_",
        "glptt-",
        "glft-",
        "glimt-",
        "glagent-",
        "glwt-",
        "glffct-",
        "_gitlab_session=",
    ] {
        let token = format!("{prefix}token_Sentinel-123");
        for raw in [
            format!("##[group]Run echo {token}\necho {token}\nshell: bash\n##[endgroup]\n##[error]{token}\n##[error]Process completed with exit code 1.\n"),
            format!("\x1b[0Ksection_start:1:step_script\r\x1b[0K\n\x1b[32;1m$ echo {token}\n{token}\nsection_end:2:step_script\n"),
        ] {
            let details = super::logs::split(Reply { provider: GitProviderKind::Github, status: StatusCode::OK, headers: Default::default(), bytes: raw.into_bytes(), truncated: false });
            for value in [details["logText"].as_str().unwrap(), details["failedStep"]["logText"].as_str().unwrap(), details["failedStep"]["command"].as_str().unwrap()] {
                assert!(!value.contains(&token), "{prefix}: {value}");
                assert!(value.contains("[redacted]"), "{prefix}: {value}");
            }
        }
        assert_eq!(
            super::logs::test_message(&format!("failure: {token}")),
            "failure: [redacted]"
        );
    }
}

#[test]
fn ci_logs_redact_complete_signing_tokens() {
    let secret = format!(
        "whsec_{}",
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [251u8; 32])
    );
    let raw = secret;
    assert_eq!(super::logs::test_message(&raw), "[redacted]");
    let details = super::logs::split(Reply {
        provider: GitProviderKind::Gitlab,
        status: StatusCode::OK,
        headers: Default::default(),
        bytes: raw.into_bytes(),
        truncated: false,
    });
    assert_eq!(details["logText"], "[redacted]");
}

#[tokio::test]
async fn review_overlapping_hook_registration_keeps_committed_winner() {
    let hooks = Arc::new(Mutex::new(std::collections::BTreeMap::<u64, Value>::new()));
    let remote = hooks.clone();
    let next_id = Arc::new(std::sync::atomic::AtomicU64::new(17));
    let ids = next_id.clone();
    let events = Arc::new(Mutex::new(Vec::new()));
    let recorded = events.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
        recorded.lock().unwrap().push(event.clone());
        match event.method.as_str() {
            "GET" => response(
                200,
                json!(remote.lock().unwrap().values().cloned().collect::<Vec<_>>()),
            ),
            "POST" => {
                let id = ids.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut hook = event.body;
                hook["id"] = json!(id);
                hook["signing_token_present"] = json!(true);
                remote.lock().unwrap().insert(id, hook.clone());
                response(201, hook)
            }
            "PUT" => {
                let id = event
                    .uri
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
                let mut hook = event.body;
                hook["id"] = json!(id);
                hook["signing_token_present"] = json!(true);
                remote.lock().unwrap().insert(id, hook.clone());
                response(200, hook)
            }
            "DELETE" => {
                let id = event
                    .uri
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
                remote.lock().unwrap().remove(&id);
                response(204, Value::Null)
            }
            _ => panic!("unexpected request"),
        }
    })
    .await;
    let operation = |suffix: &str| json!({"type":"registerWebhook","webhookUrl":"https://cp.test/api/webhooks/project","secret":format!("review-legacy-{suffix}"),"signingSecret":format!("whsec_review-signing-{suffix}")});
    // Both setup calls captured webhookId=null. The first result commits.
    let first = gl(&t, operation("winner")).await.unwrap();
    let persisted_id = first["id"].as_str().unwrap();
    assert_eq!(persisted_id, "17");
    // The second setup's CAS loses to the committed id and compensates its own hook.
    let second = gl(&t, operation("loser")).await.unwrap();
    gl(&t, json!({"type":"deleteWebhook","webhookId":second["id"]}))
        .await
        .unwrap();
    let trace = events
        .lock()
        .unwrap()
        .iter()
        .map(|event| format!("{} {}", event.method, event.uri))
        .collect::<Vec<_>>();
    assert!(hooks.lock().unwrap().contains_key(&17), "persisted hook {persisted_id} is absent after losing registration compensation; requests: {trace:?}");
    task.abort();
}

#[tokio::test]
async fn gitlab_registration_lookup_requires_exact_attempt_marker_and_url() {
    for matched in [true, false] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
            assert_eq!(event.method, "GET");
            let mut hooks = vec![json!({"id":17,"url":"https://cp.test/hook","name":"unc-registration:other-attempt"}),
                json!({"id":18,"url":"https://cp.test/hook"}),
                json!({"id":19,"url":"https://other.test/hook","name":"unc-registration:owned-attempt"})];
            if matched { hooks.push(json!({"id":20,"url":"https://cp.test/hook","name":"unc-registration:owned-attempt"})); }
            response(200, json!(hooks))
        }).await;
        let found = gl(&t, json!({"type":"findWebhookRegistration","registrationId":"owned-attempt","webhookUrl":"https://cp.test/hook"})).await.unwrap();
        assert_eq!(
            found,
            json!({"id": if matched { json!("20") } else { Value::Null }})
        );
        task.abort();
    }
}

async fn fake_forge(
    provider: GitProviderKind,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    let scheme = if provider == GitProviderKind::Github {
        GitAuthScheme::GithubToken
    } else {
        GitAuthScheme::GitlabPrivateToken
    };
    fake_forge_with_token(provider, scheme, "runtime-secret", handler).await
}
async fn fake_forge_with_token(
    provider: GitProviderKind,
    scheme: GitAuthScheme,
    token: &str,
    handler: impl Fn(Event) -> Response<Body> + Send + Sync + 'static,
) -> (Transport, tokio::task::JoinHandle<()>) {
    fake_with_token(provider, scheme, token, move |event| {
        if event.method == "GET"
            && matches!(event.uri.as_str(), "/repos/o/r" | "/api/v4/projects/g%2Fp")
        {
            return response(200, json!({"id":17}));
        }
        handler(event)
    })
    .await
}

async fn routing_op(t: &Transport, mut op: Value) -> Result<Value> {
    if matches!(
        op["type"].as_str(),
        Some(
            "getPostingIdentity"
                | "readConversation"
                | "getCommentTarget"
                | "postComment"
                | "updateComment"
                | "deleteComment"
                | "addReaction"
                | "removeReaction"
                | "findCommentByMarker"
                | "resolveTagCommit"
                | "listOpenPullRequestsByHead"
                | "getPullRequestTarget"
        )
    ) {
        op["expectedRepositoryId"] = json!("17");
    }
    match t.provider {
        GitProviderKind::Github => gh(t, op).await,
        GitProviderKind::Gitlab => gl(t, op).await,
    }
}
fn routing_comment(provider: GitProviderKind, kind: &str, id: u64, text: &str) -> Value {
    let mut value = json!({"id":id,"body":text,"system":false,"user":{"id":42},"author":{"id":42}});
    if provider == GitProviderKind::Github {
        value["html_url"] = json!(format!(
            "https://github.com/o/r/{}/7#issuecomment-{id}",
            if kind == "issue" { "issues" } else { "pull" }
        ));
    }
    value
}
#[tokio::test]
async fn forge_routing_comment_receipts_crud_and_scoped_paths() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for kind in ["issue", "pr"] {
            let calls = Arc::new(Mutex::new(Vec::new()));
            let sink = calls.clone();
            let (t, task) = fake_forge(provider, move |event| {
                sink.lock().unwrap().push(event.clone());
                if event.method == "DELETE" {
                    return raw(204, "");
                }
                response(200, routing_comment(provider, kind, 19, "text"))
            })
            .await;
            let target = json!({"kind":kind,"number":7});
            let post = routing_op(
                &t,
                json!({"type":"postComment","target":target,"body":"text"}),
            )
            .await
            .unwrap();
            assert_eq!(post["commentId"], "19");
            assert_eq!(post["authorId"], "42");
            let expected = if provider == GitProviderKind::Github {
                format!(
                    "https://github.com/o/r/{}/7#issuecomment-19",
                    if kind == "issue" { "issues" } else { "pull" }
                )
            } else {
                format!(
                    "{}/g/p/-/{}/7#note_19",
                    t.repository_url.origin().ascii_serialization(),
                    if kind == "issue" {
                        "issues"
                    } else {
                        "merge_requests"
                    }
                )
            };
            assert_eq!(post["url"], expected);
            let update = routing_op(
                &t,
                json!({"type":"updateComment","target":target,"commentId":"19","body":"changed"}),
            )
            .await
            .unwrap();
            assert_eq!(update, post);
            assert_eq!(
                routing_op(
                    &t,
                    json!({"type":"deleteComment","target":target,"commentId":"19"})
                )
                .await
                .unwrap(),
                json!({"status":"deleted"})
            );
            let calls = calls.lock().unwrap();
            let writes = calls
                .iter()
                .filter(|e| e.method != "GET")
                .collect::<Vec<_>>();
            assert_eq!(writes.len(), 3);
            assert_eq!(
                writes[1].method,
                if provider == GitProviderKind::Github {
                    "PATCH"
                } else {
                    "PUT"
                }
            );
            let base = if provider == GitProviderKind::Github {
                "/repositories/17"
            } else {
                "/api/v4/projects/17"
            };
            let parent = if provider == GitProviderKind::Github || kind == "issue" {
                "issues"
            } else {
                "merge_requests"
            };
            assert_eq!(
                writes[0].uri,
                format!(
                    "{base}/{parent}/7/{}",
                    if provider == GitProviderKind::Github {
                        "comments"
                    } else {
                        "notes"
                    }
                )
            );
            let child = if provider == GitProviderKind::Github {
                format!("{base}/issues/comments/19")
            } else {
                format!("{base}/{parent}/7/notes/19")
            };
            assert_eq!(writes[1].uri, child);
            assert_eq!(writes[2].uri, child);
            task.abort();
        }
    }
}
#[tokio::test]
async fn forge_routing_post_receipt_loss_and_http_errors() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for (status, payload, class) in [
            (201, "not JSON", "ambiguous"),
            (201, "{}", "ambiguous"),
            (408, "{}", "ambiguous"),
            (425, "{}", "ambiguous"),
            (503, "{}", "ambiguous"),
            (429, "{}", "rate_limited"),
            (
                403,
                "{\"message\":\"secondary rate limit\"}",
                "rate_limited",
            ),
            (403, "{}", "forbidden"),
            (422, "{}", "invalid"),
        ] {
            let (t, task) = fake_forge(provider, move |e| {
                assert_eq!(e.method, "POST");
                raw(status, payload)
            })
            .await;
            let error = routing_op(
                &t,
                json!({"type":"postComment","target":{"kind":"issue","number":7},"body":"text"}),
            )
            .await
            .unwrap_err();
            assert_eq!(error.class, class, "{provider:?} {status}");
            task.abort();
        }
        let (t, task) = fake_forge(provider, |_| raw(201, vec![b'x'; 16 * 1024 * 1024 + 1])).await;
        let error = routing_op(
            &t,
            json!({"type":"postComment","target":{"kind":"issue","number":7},"body":"text"}),
        )
        .await
        .unwrap_err();
        assert_eq!(error.class, "ambiguous");
        task.abort();
    }
}
#[tokio::test]
async fn forge_routing_delete_absence_requires_visible_parent() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for visible in [true, false] {
            let (t, task) = fake_forge(provider, move |e| {
                if e.uri.ends_with("/issues/7") {
                    return response(if visible { 200 } else { 404 }, json!({}));
                }
                response(404, json!({"message":"missing"}))
            })
            .await;
            let result=routing_op(&t,json!({"type":"deleteComment","target":{"kind":"issue","number":7},"commentId":"19"})).await;
            if visible {
                assert_eq!(result.unwrap(), json!({"status":"alreadyAbsent"}));
            } else {
                assert_eq!(result.unwrap_err().class, "not_found");
            }
            task.abort();
        }
    }
}
#[tokio::test]
async fn forge_routing_github_comment_cannot_escape_conversation() {
    let (t, task) = fake_forge(GitProviderKind::Github, |e| {
        assert_eq!(e.method, "GET");
        let mut data = routing_comment(GitProviderKind::Github, "issue", 19, "wrong target");
        data["html_url"] = json!("https://github.com/o/r/issues/99#issuecomment-19");
        response(200, data)
    })
    .await;
    for op in [
        json!({"type":"updateComment","body":"text"}),
        json!({"type":"deleteComment"}),
        json!({"type":"addReaction","authorId":"42","reaction":"+1"}),
        json!({"type":"removeReaction","reactionId":"21"}),
    ] {
        let mut op = op;
        op["target"] = json!({"kind":"issue","number":7});
        op["commentId"] = json!("19");
        assert_eq!(routing_op(&t, op).await.unwrap_err().class, "invalid");
    }
    task.abort();
}
#[tokio::test]
async fn forge_routing_reactions_map_names_and_recover_own_receipts() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for kind in ["issue", "pr"] {
            for existing in [false, true] {
                let writes = Arc::new(Mutex::new(0));
                let sink = writes.clone();
                let (t, task) = fake_forge(provider, move |e| {
                    if e.uri.contains("/issues/comments/19") && !e.uri.contains("/reactions") {
                        return response(200, routing_comment(provider, kind, 19, "text"));
                    }
                    let field = if provider == GitProviderKind::Github {
                        "content"
                    } else {
                        "name"
                    };
                    let name = if provider == GitProviderKind::Github {
                        "+1"
                    } else {
                        "thumbsup"
                    };
                    let mut award = json!({"id":23,"user":{"id":42}});
                    award[field] = json!(name);
                    if e.method == "GET" {
                        let mut other = award.clone();
                        other["id"] = json!(22);
                        other["user"]["id"] = json!(99);
                        return response(
                            200,
                            if existing {
                                json!([other, award])
                            } else {
                                json!([other])
                            },
                        );
                    }
                    if e.method == "DELETE" {
                        return raw(204, "");
                    }
                    assert_eq!(e.body[field], name);
                    *sink.lock().unwrap() += 1;
                    response(201, award)
                })
                .await;
                let target = json!({"kind":kind,"number":7});
                assert_eq!(routing_op(&t,json!({"type":"addReaction","target":target,"commentId":"19","reaction":"+1","authorId":"42"})).await.unwrap(),json!({"reactionId":"23"}));
                assert_eq!(*writes.lock().unwrap(), if existing { 0 } else { 1 });
                assert_eq!(routing_op(&t,json!({"type":"removeReaction","target":target,"commentId":"19","reactionId":"23"})).await.unwrap(),json!({"status":"deleted"}));
                task.abort();
            }
        }
    }
}
#[tokio::test]
async fn forge_routing_marker_matches_author_and_full_marker_line() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for (mode, expected) in [
            ("found", "found"),
            ("wrong-author", "notFound"),
            ("substring", "notFound"),
            ("duplicate", "ambiguous"),
            ("cycle", "incomplete"),
            ("malformed", "incomplete"),
        ] {
            let (t, task) = fake_forge(provider, move |e| {
                assert!(e.uri.contains("per_page=100"));
                if provider == GitProviderKind::Gitlab {
                    assert!(e.uri.contains("sort=asc"));
                } else {
                    assert!(!e.uri.contains("sort="));
                }
                let mut item = routing_comment(provider, "pr", 19, "text\n<!-- unc:outbox:123 -->");
                if mode == "wrong-author" {
                    item["user"]["id"] = json!(99);
                    item["author"]["id"] = json!(99);
                }
                if mode == "substring" {
                    item["body"] = json!("quoted <!-- unc:outbox:123 --> text");
                }
                if mode == "malformed" {
                    return raw(200, "invalid");
                }
                let mut data = vec![item.clone()];
                if mode == "duplicate" {
                    let mut second = routing_comment(provider, "pr", 20, "<!-- unc:outbox:123 -->");
                    second["system"] = json!(false);
                    data.push(second);
                }
                let mut reply = response(200, json!(data));
                if mode == "cycle" {
                    reply
                        .headers_mut()
                        .insert("x-next-page", "1".parse().unwrap());
                }
                reply
            })
            .await;
            let value=routing_op(&t,json!({"type":"findCommentByMarker","target":{"kind":"pr","number":7},"marker":"<!-- unc:outbox:123 -->","authorId":"42"})).await.unwrap();
            assert_eq!(value["status"], expected, "{provider:?} {mode}");
            if expected == "found" {
                assert_eq!(value["comment"]["commentId"], "19");
                assert_eq!(value["comment"]["authorId"], "42");
            }
            task.abort();
        }
    }
}
#[tokio::test]
async fn forge_routing_marker_requires_complete_paginated_scan() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for duplicate in [true, false] {
            let (t, task) = fake_forge(provider, move |e| {
                let second = e.uri.contains("page=2");
                let items = if !second {
                    vec![routing_comment(provider, "issue", 19, "<!-- unc:test -->")]
                } else if duplicate {
                    vec![routing_comment(provider, "issue", 20, "<!-- unc:test -->")]
                } else {
                    vec![]
                };
                let mut reply = response(200, json!(items));
                reply.headers_mut().insert(
                    "x-next-page",
                    if second { "" } else { "2" }.parse().unwrap(),
                );
                reply
            })
            .await;
            let value=routing_op(&t,json!({"type":"findCommentByMarker","target":{"kind":"issue","number":7},"marker":"<!-- unc:test -->","authorId":"42"})).await.unwrap();
            assert_eq!(
                value["status"],
                if duplicate { "ambiguous" } else { "found" }
            );
            task.abort();
        }
        let calls = Arc::new(Mutex::new(0usize));
        let sink = calls.clone();
        let (t, task) = fake_forge(provider, move |_| {
            let mut count = sink.lock().unwrap();
            *count += 1;
            let mut reply = response(
                200,
                json!([routing_comment(
                    provider,
                    "issue",
                    *count as u64,
                    "no marker"
                )]),
            );
            reply
                .headers_mut()
                .insert("x-next-page", (*count + 1).to_string().parse().unwrap());
            reply
        })
        .await;
        let value=routing_op(&t,json!({"type":"findCommentByMarker","target":{"kind":"issue","number":7},"marker":"<!-- unc:test -->","authorId":"42"})).await.unwrap();
        assert_eq!(value["status"], "incomplete");
        assert_eq!(*calls.lock().unwrap(), 100);
        task.abort();
    }
}
#[tokio::test]
async fn forge_routing_input_validation_precedes_http_and_nested_schema_is_closed() {
    let (t, task) = fake(GitProviderKind::Gitlab, |e| {
        panic!("invalid op sent: {e:?}")
    })
    .await;
    for op in [
        json!({"type":"postComment","target":{"kind":"issue","number":0},"body":"text"}),
        json!({"type":"postComment","target":{"kind":"issue","number":7},"body":"x".repeat(65537)}),
        json!({"type":"deleteComment","target":{"kind":"issue","number":7},"commentId":"../19"}),
        json!({"type":"findCommentByMarker","target":{"kind":"issue","number":7},"marker":"arbitrary","authorId":"42"}),
        json!({"type":"resolveTagCommit","objectSha":"a".repeat(40)}),
        json!({"type":"resolveTagCommit"}),
        json!({"type":"resolveTagCommit","tag":"v1","objectSha":"a".repeat(40)}),
    ] {
        assert_eq!(routing_op(&t, op).await.unwrap_err().class, "invalid");
    }
    for mut op in [
        json!({"type":"postComment","target":{"kind":"issue","number":7,"extra":true},"body":"text"}),
        json!({"type":"postComment","target":{"kind":"issue","number":7},"body":"text","extra":true}),
        json!({"type":"addReaction","target":{"kind":"issue","number":7},"commentId":"19","reaction":"unknown","authorId":"42"}),
    ] {
        op["expectedRepositoryId"] = json!("17");
        assert!(serde_json::from_value::<ProviderOperation>(op).is_err());
    }
    task.abort();
}
#[tokio::test]
async fn forge_routing_resolves_github_tag_chains_and_gitlab_tag_commits() {
    for object_only in [true, false] {
        let (t, task) = fake_forge(GitProviderKind::Github, |e| {
            if e.uri.contains("/git/ref/tags/") {
                assert!(e.uri.ends_with("v1%2Frelease"));
                return response(200, json!({"object":{"type":"tag","sha":"a".repeat(40)}}));
            }
            assert!(e.uri.ends_with(&format!("/git/tags/{}", "a".repeat(40))));
            response(
                200,
                json!({"sha":"a".repeat(40),"object":{"type":"commit","sha":"b".repeat(40)}}),
            )
        })
        .await;
        let op = if object_only {
            json!({"type":"resolveTagCommit","objectSha":"a".repeat(40)})
        } else {
            json!({"type":"resolveTagCommit","tag":"v1/release"})
        };
        assert_eq!(
            routing_op(&t, op).await.unwrap(),
            json!({"sha":"b".repeat(40),"annotated":true})
        );
        task.abort();
    }
    let (t, task) = fake_forge(GitProviderKind::Gitlab, |e| {
        assert!(e.uri.ends_with("/repository/tags/v1"));
        response(
            200,
            json!({"target":"a".repeat(40),"commit":{"id":"b".repeat(40)},"message":"annotation"}),
        )
    })
    .await;
    assert_eq!(
        routing_op(&t, json!({"type":"resolveTagCommit","tag":"v1"}))
            .await
            .unwrap(),
        json!({"sha":"b".repeat(40),"annotated":true})
    );
    task.abort();
}
#[tokio::test]
async fn forge_routing_tag_absence_cycle_and_noncommit_are_explicit() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake_forge(provider, |_| response(404, json!({}))).await;
        assert_eq!(
            routing_op(&t, json!({"type":"resolveTagCommit","tag":"missing"}))
                .await
                .unwrap(),
            json!({"status":"notFound"})
        );
        task.abort();
    }
    for kind in ["tag", "tree"] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if e.uri.contains("/git/ref/") {
                return response(200, json!({"object":{"type":kind,"sha":"a".repeat(40)}}));
            }
            response(
                200,
                json!({"sha":"a".repeat(40),"object":{"type":"tag","sha":"a".repeat(40)}}),
            )
        })
        .await;
        assert_eq!(
            routing_op(&t, json!({"type":"resolveTagCommit","tag":"v1"}))
                .await
                .unwrap_err()
                .class,
            "invalid"
        );
        task.abort();
    }
}
#[tokio::test]
async fn forge_routing_target_identity_preserves_legacy_status_contract() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for missing in [false, true] {
            let (t, task) = fake_forge(provider, move |e| {
                if e.uri == "/api/v4/projects/17" {
                    return response(200, json!({"id":17,"path_with_namespace":"g/p"}));
                }
                let mut data = pull();
                data["head"]["repo"] = if missing {
                    Value::Null
                } else {
                    json!({"id":17,"full_name":"o/r"})
                };
                data["source_project_id"] = if missing { Value::Null } else { json!(17) };
                response(200, data)
            })
            .await;
            let old = routing_op(
                &t,
                json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
            )
            .await
            .unwrap();
            assert!(old.get("headRepository").is_none());
            let mut new = routing_op(&t, json!({"type":"getPullRequestTarget","number":2}))
                .await
                .unwrap();
            let head = new
                .as_object_mut()
                .unwrap()
                .remove("headRepository")
                .unwrap();
            if missing {
                assert_eq!(head, Value::Null);
            } else {
                assert_eq!(
                    head,
                    json!({"id":"17","fullPath":if provider==GitProviderKind::Github{"o/r"}else{"g/p"}})
                );
            }
            assert_eq!(new, old);
            task.abort();
        }
    }
}
#[tokio::test]
async fn forge_routing_open_head_lookup_filters_forks_closed_and_caps_ten() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for count in [0, 2, 11] {
            let (t,task)=fake_forge(provider,move|e|{
                let base=if provider==GitProviderKind::Github{"/repositories/17"}else{"/api/v4/projects/17"};
                if e.uri==base{return response(200,json!({"id":17,"owner":{"login":"o"},"full_name":"o/r","path_with_namespace":"g/p"}));}
                assert!(e.uri.contains(if provider==GitProviderKind::Github{"head=o%3Afeature"}else{"source_branch=feature"}));
                let mut items=Vec::new();
                for n in 1..=count+2 {
                    let mut data=pull();data["id"]=json!(n);data["number"]=json!(n);data["iid"]=json!(n);
                    data["head"]["repo"]=json!({"id":if n==count+1{99}else{17}});
                    data["source_project_id"]=json!(if n==count+1{99}else{17});
                    data["state"]=json!(if n==count+2{"closed"}else if provider==GitProviderKind::Github{"open"}else{"opened"});
                    items.push(data);
                }
                response(200,json!(items))
            }).await;
            let value = routing_op(
                &t,
                json!({"type":"listOpenPullRequestsByHead","headBranch":"feature"}),
            )
            .await
            .unwrap();
            assert_eq!(value["truncated"], count > 10);
            assert_eq!(
                value["pullRequests"].as_array().unwrap().len(),
                count.min(10)
            );
            for item in value["pullRequests"].as_array().unwrap() {
                assert_eq!(item["headRepository"]["id"], "17");
            }
            task.abort();
        }
    }
}
#[tokio::test]
async fn forge_routing_expanded_hook_events_include_review_and_private_notes() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake_forge(provider, move |e| {
            if provider == GitProviderKind::Github {
                for event in [
                    "issues",
                    "check_suite",
                    "workflow_run",
                    "release",
                    "create",
                    "deployment",
                    "deployment_status",
                    "status",
                    "pull_request_review",
                ] {
                    assert!(
                        e.body["events"].as_array().unwrap().contains(&json!(event)),
                        "missing {event}"
                    );
                }
            } else {
                for event in [
                    "issues_events",
                    "confidential_issues_events",
                    "confidential_note_events",
                    "releases_events",
                    "tag_push_events",
                    "deployment_events",
                ] {
                    assert_eq!(e.body[event], true);
                }
            }
            response(201, json!({"id":17}))
        })
        .await;
        routing_op(&t,json!({"type":"registerWebhook","webhookUrl":"https://unc.example/hook","secret":"unc-secret"})).await.unwrap();
        task.abort();
    }
}
#[test]
fn forge_routing_wire_operations_roundtrip_closed_contract() {
    for mut op in [
        json!({"type":"getPostingIdentity"}),
        json!({"type":"getPostingIdentity","appSlug":"unc-forge"}),
        json!({"type":"postComment","target":{"kind":"pr","number":7},"body":"text"}),
        json!({"type":"updateComment","target":{"kind":"issue","number":7},"commentId":"19","body":"text"}),
        json!({"type":"deleteComment","target":{"kind":"issue","number":7},"commentId":"19"}),
        json!({"type":"addReaction","target":{"kind":"pr","number":7},"commentId":"19","reaction":"eyes","authorId":"42"}),
        json!({"type":"removeReaction","target":{"kind":"pr","number":7},"commentId":"19","reactionId":"23"}),
        json!({"type":"findCommentByMarker","target":{"kind":"pr","number":7},"marker":"<!-- unc:test -->","authorId":"42"}),
        json!({"type":"resolveTagCommit","tag":"v1"}),
        json!({"type":"resolveTagCommit","objectSha":"a".repeat(40)}),
        json!({"type":"getPullRequestTarget","number":7}),
        json!({"type":"listOpenPullRequestsByHead","headBranch":"feature"}),
    ] {
        op["expectedRepositoryId"] = json!("17");
        let decoded: ProviderOperation = serde_json::from_value(op.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), op);
    }
}
#[tokio::test]
async fn forge_routing_gitlab_duplicate_award_recovers_only_own_id() {
    let lists = Arc::new(Mutex::new(0));
    let sink = lists.clone();
    let (t, task) = fake_forge(GitProviderKind::Gitlab, move |e| {
        assert!(e
            .uri
            .starts_with("/api/v4/projects/17/merge_requests/7/notes/19/award_emoji"));
        if e.method == "POST" {
            return response(404, json!({"message":"already awarded"}));
        }
        let mut lists = sink.lock().unwrap();
        *lists += 1;
        response(
            200,
            if *lists == 1 {
                json!([])
            } else {
                json!([{"id":23,"name":"tada","user":{"id":42}}])
            },
        )
    })
    .await;
    assert_eq!(routing_op(&t,json!({"type":"addReaction","target":{"kind":"pr","number":7},"commentId":"19","reaction":"hooray","authorId":"42"})).await.unwrap(),json!({"reactionId":"23"}));
    assert_eq!(*lists.lock().unwrap(), 2);
    task.abort();
}
#[tokio::test]
async fn forge_routing_mutations_preserve_limits_and_uncertain_outcomes() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for op in [
            "updateComment",
            "deleteComment",
            "addReaction",
            "removeReaction",
        ] {
            for status in [429, 500] {
                let (t, task) = fake_forge(provider, move |e| {
                    if e.method == "GET" {
                        return if e.uri.contains("award_emoji") || e.uri.contains("/reactions") {
                            response(200, json!([]))
                        } else {
                            response(200, routing_comment(provider, "issue", 19, "text"))
                        };
                    }
                    response(status, json!({"message":"unavailable"}))
                })
                .await;
                let mut input =
                    json!({"type":op,"target":{"kind":"issue","number":7},"commentId":"19"});
                match op {
                    "updateComment" => input["body"] = json!("text"),
                    "addReaction" => {
                        input["reaction"] = json!("eyes");
                        input["authorId"] = json!("42");
                    }
                    "removeReaction" => input["reactionId"] = json!("23"),
                    _ => {}
                }
                assert_eq!(
                    routing_op(&t, input).await.unwrap_err().class,
                    if status == 429 {
                        "rate_limited"
                    } else {
                        "ambiguous"
                    },
                    "{provider:?} {op}"
                );
                task.abort();
            }
        }
    }
}
#[tokio::test]
async fn forge_routing_marker_uses_local_pages_not_link_destinations() {
    let calls = Arc::new(Mutex::new(0));
    let sink = calls.clone();
    let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
        assert!(e.uri.starts_with("/repositories/17/issues/7/comments?"));
        let mut calls = sink.lock().unwrap();
        *calls += 1;
        let mut reply = response(
            200,
            if *calls == 1 {
                json!([routing_comment(
                    GitProviderKind::Github,
                    "issue",
                    19,
                    "<!-- unc:test -->"
                )])
            } else {
                json!([])
            },
        );
        if *calls == 1 {
            reply.headers_mut().insert(
                "link",
                "<https://untrusted.example/escape?page=2>; rel=\"next\""
                    .parse()
                    .unwrap(),
            );
        }
        reply
    })
    .await;
    let value=routing_op(&t,json!({"type":"findCommentByMarker","target":{"kind":"issue","number":7},"marker":"<!-- unc:test -->","authorId":"42"})).await.unwrap();
    assert_eq!(value["status"], "found");
    assert_eq!(*calls.lock().unwrap(), 2);
    task.abort();
}
#[tokio::test]
async fn forge_routing_comment_target_preflight_visibility_state_and_access_errors() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for kind in ["issue", "pr"] {
            for code in [200, 403, 404] {
                let (t,task)=fake_forge(provider,move|e|{
                    assert_eq!(e.method,"GET");
                    let suffix=if kind=="issue"{"/issues/7"}else if provider==GitProviderKind::Github{"/pulls/7"}else{"/merge_requests/7"};
                    assert!(e.uri.ends_with(suffix));
                    response(code,json!({"state":if provider==GitProviderKind::Github{"open"}else{"opened"},"confidential":true,"locked":false,"discussion_locked":true}))
                }).await;
                let value = routing_op(
                    &t,
                    json!({"type":"getCommentTarget","target":{"kind":kind,"number":7}}),
                )
                .await;
                match code {
                    200 => assert_eq!(
                        value.unwrap(),
                        json!({"exists":true,"confidential":provider==GitProviderKind::Gitlab,"state":"open","locked":provider==GitProviderKind::Gitlab})
                    ),
                    403 => assert_eq!(value.unwrap_err().class, "forbidden"),
                    404 => assert_eq!(value.unwrap_err().class, "not_found"),
                    _ => unreachable!(),
                }
                task.abort();
            }
        }
    }
    let (t, task) = fake_forge(GitProviderKind::Gitlab, |_| {
        response(200, json!({"state":"opened"}))
    })
    .await;
    assert_eq!(
        routing_op(
            &t,
            json!({"type":"getCommentTarget","target":{"kind":"issue","number":7}})
        )
        .await
        .unwrap_err()
        .class,
        "invalid"
    );
    task.abort();
}

#[tokio::test]
async fn forge_routing_marker_rejects_malformed_or_conflicting_continuation() {
    for mode in ["malformed", "conflicting", "missing-page"] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |_| {
            let mut reply = response(200, json!([]));
            reply.headers_mut().insert(
                "link",
                match mode {
                    "malformed" => "garbage",
                    "missing-page" => "<https://api.github.com/comments>; rel=next",
                    _ => "<https://api.github.com/comments?page=2>; rel=next",
                }
                .parse()
                .unwrap(),
            );
            if mode == "conflicting" {
                reply
                    .headers_mut()
                    .insert("x-next-page", "".parse().unwrap());
            }
            reply
        })
        .await;
        assert_eq!(routing_op(&t,json!({"type":"findCommentByMarker","target":{"kind":"issue","number":7},"marker":"<!-- unc:test -->","authorId":"42"})).await.unwrap()["status"],"incomplete");
        task.abort();
    }
}

#[tokio::test]
async fn forge_routing_tag_peeling_accepts_ten_links_and_refuses_an_eleventh() {
    for object_only in [false, true] {
        for depth in [10, 11] {
            let calls = Arc::new(Mutex::new(0));
            let sink = calls.clone();
            let (t,task)=fake_forge(GitProviderKind::Github,move|e|{
                if e.uri.contains("/git/ref/"){return response(200,json!({"object":{"type":"tag","sha":format!("{:040x}",1)}}));}
                *sink.lock().unwrap()+=1;
                let n=u64::from_str_radix(e.uri.rsplit('/').next().unwrap(),16).unwrap();
                let next=if n==depth {"f".repeat(40)}else{format!("{:040x}",n+1)};
                response(200,json!({"sha":format!("{n:040x}"),"object":{"type":if n==depth{"commit"}else{"tag"},"sha":next}}))
            }).await;
            let result = routing_op(
                &t,
                if object_only {
                    json!({"type":"resolveTagCommit","objectSha":format!("{:040x}",1)})
                } else {
                    json!({"type":"resolveTagCommit","tag":"v1"})
                },
            )
            .await;
            if depth == 10 {
                assert_eq!(
                    result.unwrap(),
                    json!({"sha":"f".repeat(40),"annotated":true})
                );
            } else {
                assert_eq!(result.unwrap_err().class, "invalid");
            }
            assert_eq!(*calls.lock().unwrap(), 10);
            task.abort();
        }
    }
}

#[tokio::test]
async fn forge_routing_posting_identity_uses_selected_root_api_and_auth() {
    for (provider, scheme, slug, expected_path, token) in [
        (
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            None,
            "/user",
            "ghp_identity_test",
        ),
        (
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            Some("unc-forge"),
            "/users/unc%2Dforge%5Bbot%5D",
            "ghs_identity_test",
        ),
        (
            GitProviderKind::Gitlab,
            GitAuthScheme::GitlabPrivateToken,
            None,
            "/api/v4/user",
            "glpat-identity_test",
        ),
        (
            GitProviderKind::Gitlab,
            GitAuthScheme::GitlabOauth,
            None,
            "/api/v4/user",
            "oauth-identity-test",
        ),
        (
            GitProviderKind::Gitlab,
            GitAuthScheme::GitlabPrivateToken,
            Some("ignored"),
            "/api/v4/user",
            "glpat-identity_test",
        ),
    ] {
        let (t, task) = fake_forge_with_token(provider, scheme, token, move |event| {
            assert_eq!(event.method, "GET");
            assert_eq!(event.uri, expected_path);
            match scheme {
                GitAuthScheme::GitlabPrivateToken => {
                    assert_eq!(event.private_token.as_deref(), Some(token));
                    assert!(event.authorization.is_none());
                }
                _ => assert_eq!(event.authorization, Some(format!("Bearer {token}"))),
            }
            response(
                200,
                if provider == GitProviderKind::Github {
                    json!({"id":42,"login":"unc-forge[bot]"})
                } else {
                    json!({"id":"42","username":"unc-forge"})
                },
            )
        })
        .await;
        let mut op = json!({"type":"getPostingIdentity"});
        if let Some(slug) = slug {
            op["appSlug"] = json!(slug);
        }
        assert_eq!(
            routing_op(&t, op).await.unwrap(),
            json!({"authorId":"42","login":if provider == GitProviderKind::Github {"unc-forge[bot]"} else {"unc-forge"}})
        );
        task.abort();
    }
}

#[tokio::test]
async fn forge_routing_posting_identity_rejects_bad_slugs_before_http() {
    let (t, task) = fake(GitProviderKind::Github, |_| {
        panic!("invalid slug reached HTTP")
    })
    .await;
    for slug in [
        "".to_owned(),
        "../user".into(),
        "app[bot]".into(),
        "-app".into(),
        "app-".into(),
        "app?x=y".into(),
        "app\n".into(),
        "é".into(),
        "x".repeat(101),
    ] {
        assert_eq!(
            routing_op(&t, json!({"type":"getPostingIdentity","appSlug":slug}))
                .await
                .unwrap_err()
                .class,
            "invalid"
        );
    }
    for mut op in [
        json!({"type":"getPostingIdentity","extra":true}),
        json!({"type":"getPostingIdentity","appSlug":42}),
    ] {
        op["expectedRepositoryId"] = json!("17");
        assert!(serde_json::from_value::<ProviderOperation>(op).is_err());
    }
    task.abort();
}

#[tokio::test]
async fn forge_routing_posting_identity_preserves_errors_and_validates_identity() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for (status, payload, expected) in [
            (403, json!({}), "forbidden"),
            (404, json!({}), "not_found"),
            (429, json!({}), "rate_limited"),
            (200, json!({"login":"bot","username":"bot"}), "invalid"),
            (
                200,
                json!({"id":"042","login":"bot","username":"bot"}),
                "invalid",
            ),
            (
                200,
                json!({"id":0,"login":"bot","username":"bot"}),
                "invalid",
            ),
            (
                200,
                json!({"id":"999999999999999999999","login":"bot","username":"bot"}),
                "invalid",
            ),
            (200, json!({"id":42}), "invalid"),
            (200, json!({"id":42,"login":"","username":""}), "invalid"),
            (
                200,
                json!({"id":42,"login":"bad\nlogin","username":"bad\nlogin"}),
                "invalid",
            ),
            (
                200,
                json!({"id":42,"login":"x".repeat(257),"username":"x".repeat(257)}),
                "invalid",
            ),
        ] {
            let (t, task) = fake_forge(provider, move |event| {
                assert_eq!(event.method, "GET");
                response(status, payload.clone())
            })
            .await;
            assert_eq!(
                routing_op(&t, json!({"type":"getPostingIdentity"}))
                    .await
                    .unwrap_err()
                    .class,
                expected
            );
            task.abort();
        }
    }
    // Credential selection is explicit in the operation, never inferred from token bytes.
    let (t, task) = fake_forge_with_token(
        GitProviderKind::Github,
        GitAuthScheme::GithubToken,
        "ghs_identity_missing_slug",
        |event| {
            assert_eq!(event.uri, "/user");
            response(
                403,
                json!({"message":"Resource not accessible by integration"}),
            )
        },
    )
    .await;
    assert_eq!(
        routing_op(&t, json!({"type":"getPostingIdentity"}))
            .await
            .unwrap_err()
            .class,
        "forbidden"
    );
    task.abort();
}

#[tokio::test]
async fn forge_routing_comment_mutation_receipts_require_provider_author() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for kind in ["issue", "pr"] {
            for operation in ["postComment", "updateComment"] {
                for bad_author in [
                    Value::Null,
                    json!({}),
                    json!({"id":0}),
                    json!({"id":"042"}),
                    json!({"id":"bad"}),
                    json!({"id":"999999999999999999999"}),
                ] {
                    let (t, task) = fake_forge(provider, move |event| {
                        let mut receipt = routing_comment(provider, kind, 19, "text");
                        if event.method != "GET" {
                            receipt[if provider == GitProviderKind::Github {
                                "user"
                            } else {
                                "author"
                            }] = bad_author.clone();
                        }
                        response(200, receipt)
                    })
                    .await;
                    let mut op =
                        json!({"type":operation,"target":{"kind":kind,"number":7},"body":"text"});
                    if operation == "updateComment" {
                        op["commentId"] = json!("19");
                    }
                    assert_eq!(
                        routing_op(&t, op).await.unwrap_err().class,
                        "ambiguous",
                        "{provider:?} {kind} {operation}"
                    );
                    task.abort();
                }
            }
        }
    }
}

/// Valid inputs for every operation admitted under the repository-bound forge capability.
fn repository_bound_operations() -> Vec<Value> {
    let target = json!({"kind":"issue","number":7});
    vec![
        json!({"type":"getPostingIdentity"}),
        json!({"type":"readConversation","target":target}),
        json!({"type":"getCommentTarget","target":target}),
        json!({"type":"postComment","target":target,"body":"private result"}),
        json!({"type":"updateComment","target":target,"commentId":"19","body":"private result"}),
        json!({"type":"deleteComment","target":target,"commentId":"19"}),
        json!({"type":"addReaction","target":target,"commentId":"19","reaction":"eyes","authorId":"42"}),
        json!({"type":"removeReaction","target":target,"commentId":"19","reactionId":"23"}),
        json!({"type":"findCommentByMarker","target":target,"marker":"<!-- unc:test -->","authorId":"42"}),
        json!({"type":"getPullRequestTarget","number":7}),
        json!({"type":"listOpenPullRequestsByHead","headBranch":"feature"}),
        json!({"type":"resolveTagCommit","tag":"v1"}),
    ]
}

#[test]
fn forge_routing_requires_expected_repository_id_on_every_operation() {
    for mut op in repository_bound_operations() {
        assert!(
            serde_json::from_value::<ProviderOperation>(op.clone()).is_err(),
            "{op}"
        );
        op["expectedRepositoryId"] = Value::Null;
        assert!(
            serde_json::from_value::<ProviderOperation>(op.clone()).is_err(),
            "{op}"
        );
        op["expectedRepositoryId"] = json!("17");
        assert!(
            serde_json::from_value::<ProviderOperation>(op.clone()).is_ok(),
            "{op}"
        );
    }
}

#[tokio::test]
async fn forge_routing_repository_path_reuse_refuses_every_read_and_mutation() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let sink = requests.clone();
        let (t, task) = fake(provider, move |event| {
            assert_eq!(
                event.method, "GET",
                "a mutation must not reach a replacement repository"
            );
            assert_eq!(
                event.uri,
                if provider == GitProviderKind::Github {
                    "/repos/o/r"
                } else {
                    "/api/v4/projects/g%2Fp"
                }
            );
            sink.lock().unwrap().push(event);
            response(200, json!({"id":99}))
        })
        .await;
        let mut ops = repository_bound_operations();
        ops.push(if provider == GitProviderKind::Github {
            json!({"type":"getCollaboratorPermission","login":"actor","userId":"42"})
        } else {
            json!({"type":"getMemberAccessLevel","userId":"42"})
        });
        for mut op in ops {
            op["expectedRepositoryId"] = json!("17");
            let before = requests.lock().unwrap().len();
            let error = match provider {
                GitProviderKind::Github => gh(&t, op.clone()).await,
                GitProviderKind::Gitlab => gl(&t, op.clone()).await,
            }
            .unwrap_err();
            assert_eq!(
                error.class, "repository_identity_mismatch",
                "{provider:?}: {op}"
            );
            assert!(error.http_status.is_none());
            assert_eq!(
                requests.lock().unwrap().len(),
                before + 1,
                "no target/permission read follows mismatch"
            );
        }
        task.abort();
    }
}

#[tokio::test]
async fn forge_routing_invalid_expected_repository_id_refuses_before_http() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake(provider, |event| panic!("invalid id sent HTTP: {event:?}")).await;
        let mut ops = repository_bound_operations();
        ops.push(if provider == GitProviderKind::Github {
            json!({"type":"getCollaboratorPermission","login":"actor","userId":"42"})
        } else {
            json!({"type":"getMemberAccessLevel","userId":"42"})
        });
        for mut op in ops {
            for invalid in ["", "0", "017", "-17", "17/evil", "999999999999999999999"] {
                op["expectedRepositoryId"] = json!(invalid);
                let result = match provider {
                    GitProviderKind::Github => gh(&t, op.clone()).await,
                    GitProviderKind::Gitlab => gl(&t, op.clone()).await,
                };
                assert_eq!(result.unwrap_err().class, "invalid", "{op}");
            }
        }
        task.abort();
    }
}

#[tokio::test]
async fn forge_routing_permission_identity_match_uses_immutable_endpoint() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let sink = requests.clone();
        let (t, task) = fake(provider, move |event| {
            assert_eq!(event.method, "GET");
            let uri = event.uri.clone();
            sink.lock().unwrap().push(event);
            match uri.as_str() {
                "/repos/o/r" | "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
                "/repositories/17/collaborators/actor/permission" => {
                    response(200, json!({"permission":"write","user":{"id":42}}))
                }
                "/api/v4/projects/17/members/all/42" => response(200, json!({"access_level":30})),
                _ => panic!("permission lookup escaped immutable repository: {uri}"),
            }
        })
        .await;
        let result = if provider == GitProviderKind::Github {
            gh(&t, json!({"type":"getCollaboratorPermission","expectedRepositoryId":"17","login":"actor","userId":"42"})).await
        } else {
            gl(&t, json!({"type":"getMemberAccessLevel","expectedRepositoryId":"17","userId":"42"})).await
        }.unwrap();
        assert_eq!(
            result,
            if provider == GitProviderKind::Github {
                json!({"permission":"write","userId":"42"})
            } else {
                json!({"accessLevel":30})
            }
        );
        assert_eq!(requests.lock().unwrap().len(), 2);
        task.abort();
    }
}

fn commit_checks_op(pr: Option<u64>) -> Value {
    let mut op =
        json!({"type":"readCommitChecks","expectedRepositoryId":"17","sha":"b".repeat(40)});
    if let Some(number) = pr {
        op["pullRequestNumber"] = json!(number);
    }
    op
}

async fn reviewer_repository_binding_refuses_path_reuse(provider: GitProviderKind) {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = requests.clone();
    let (t, task) = fake(provider, move |event| {
        seen.lock().unwrap().push(event);
        response(200, json!({"id":18}))
    })
    .await;
    let op = json!({"type":"request_reviewers","expectedRepositoryId":"17","number":7,"userId":"42","login":"actor"});
    let error = match provider {
        GitProviderKind::Github => gh(&t, op).await,
        GitProviderKind::Gitlab => gl(&t, op).await,
    }
    .unwrap_err();
    assert_eq!(error.class, "repository_identity_mismatch");
    assert_eq!(error.http_status, None);
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(
        requests[0].uri,
        if provider == GitProviderKind::Github {
            "/repos/o/r"
        } else {
            "/api/v4/projects/g%2Fp"
        }
    );
    task.abort();
}

#[tokio::test]
async fn github_reviewer_repository_binding_refuses_path_reuse() {
    reviewer_repository_binding_refuses_path_reuse(GitProviderKind::Github).await;
}

#[tokio::test]
async fn gitlab_reviewer_repository_binding_refuses_path_reuse() {
    reviewer_repository_binding_refuses_path_reuse(GitProviderKind::Gitlab).await;
}

#[tokio::test]
async fn bound_publication_and_ci_operations_refuse_path_reuse_before_any_target_request() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for op in [
            json!({"type":"findPullRequests","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main"}),
            json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main","title":"change"}),
            json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"title":"change"}),
            json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"2"}),
            json!({"type":"request_reviewers","expectedRepositoryId":"17","number":7,"userId":"42","login":"actor"}),
            commit_checks_op(None),
        ] {
            let requests = Arc::new(Mutex::new(vec![]));
            let seen = requests.clone();
            let (t, task) = fake(provider, move |event| {
                seen.lock().unwrap().push(event.uri.clone());
                assert_eq!(event.method, "GET");
                assert_eq!(
                    event.uri,
                    if provider == GitProviderKind::Github {
                        "/repos/o/r"
                    } else {
                        "/api/v4/projects/g%2Fp"
                    }
                );
                response(200, json!({"id":18}))
            })
            .await;
            let operation: ProviderOperation = serde_json::from_value(op.clone()).unwrap();
            let error = match provider {
                GitProviderKind::Github => github::execute(&t, operation).await,
                GitProviderKind::Gitlab => gitlab::execute(&t, operation).await,
            }
            .unwrap_err();
            assert_eq!(error.class, "repository_identity_mismatch", "{op}");
            assert_eq!(requests.lock().unwrap().len(), 1);
            for invalid in ["", "0", "017", "-17", "17/evil", "999999999999999999999"] {
                let mut malformed = op.clone();
                malformed["expectedRepositoryId"] = json!(invalid);
                let error = match provider {
                    GitProviderKind::Github => gh(&t, malformed).await,
                    GitProviderKind::Gitlab => gl(&t, malformed).await,
                }
                .unwrap_err();
                assert_eq!(error.class, "invalid", "{op}");
                assert_eq!(requests.lock().unwrap().len(), 1);
            }
            let mut missing = op;
            missing
                .as_object_mut()
                .unwrap()
                .remove("expectedRepositoryId");
            assert!(serde_json::from_value::<ProviderOperation>(missing).is_err());
            task.abort();
        }
    }
}

#[tokio::test]
async fn bound_publication_operations_use_only_immutable_repository_endpoints() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake(provider, move |event| {
            let root = if provider == GitProviderKind::Github {
                "/repos/o/r"
            } else {
                "/api/v4/projects/g%2Fp"
            };
            if event.uri == root {
                return response(200, json!({"id":17}));
            }
            let prefix = if provider == GitProviderKind::Github {
                "/repositories/17/"
            } else {
                "/api/v4/projects/17/"
            };
            assert!(event.uri.starts_with(prefix), "{}", event.uri);
            let path = event.uri.split('?').next().unwrap();
            if event.uri.contains("/annotations?") {
                return response(200, json!([]));
            }
            if event.uri.contains("/trace") {
                return raw(200, "failed");
            }
            if path.ends_with("/jobs/2") {
                return response(200, json!({"pipeline":{"id":55}}));
            }
            if event.uri.contains("/test_report_summary?") {
                return response(200, json!({"test_suites":[]}));
            }
            if path.ends_with("/check-runs/2") {
                return response(200, json!({"details_url":"https://ci.example/2"}));
            }
            if event.method == "PATCH"
                || (event.method == "PUT" && path.ends_with("/merge_requests/2"))
            {
                return raw(204, Body::empty());
            }
            if event.method == "GET"
                && (path.ends_with("/pulls") || path.ends_with("/merge_requests"))
            {
                return response(200, json!([pull()]));
            }
            response(200, pull())
        })
        .await;
        for op in [
            json!({"type":"findPullRequests","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main"}),
            json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"feature","baseBranch":"main","title":"change"}),
            json!({"type":"updatePullRequest","expectedRepositoryId":"17","number":2,"title":"change"}),
            json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
            json!({"type":"readFailedJobDetails","expectedRepositoryId":"17","id":"2"}),
        ] {
            let operation = serde_json::from_value(op.clone()).unwrap();
            match provider {
                GitProviderKind::Github => github::execute(&t, operation).await,
                GitProviderKind::Gitlab => gitlab::execute(&t, operation).await,
            }
            .unwrap_or_else(|e| panic!("{op}: {e:?}"));
        }
        task.abort();
    }
}

fn branch_operations() -> [Value; 2] {
    [
        json!({"type":"checkBranch","branch":"team/topic"}),
        json!({"type":"pushBranch","branchName":"team/topic","baseShaOrRef":"refs/heads/release/main"}),
    ]
}

#[test]
fn bound_branch_repository_id_is_optional_but_not_nullable() {
    for mut op in branch_operations() {
        let legacy = serde_json::from_value::<ProviderOperation>(op.clone()).unwrap();
        assert_eq!(serde_json::to_value(legacy).unwrap(), op);
        for id in [
            Value::Null,
            json!(17),
            json!(""),
            json!("0"),
            json!("017"),
            json!("-17"),
            json!("17/other"),
            json!("123456789012345678901"),
        ] {
            op["expectedRepositoryId"] = id;
            assert!(
                serde_json::from_value::<ProviderOperation>(op.clone()).is_err(),
                "{op}"
            );
        }
        op["expectedRepositoryId"] = json!("12345678901234567890");
        let bound = serde_json::from_value::<ProviderOperation>(op.clone()).unwrap();
        assert_eq!(serde_json::to_value(bound).unwrap(), op);
    }
}

#[tokio::test]
async fn bound_branch_lookup_and_creation_refuse_replaced_path() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        let (t, task) = fake(provider, move |event| {
            assert_eq!(event.method, "GET");
            assert_eq!(
                event.uri,
                if provider == GitProviderKind::Github {
                    "/repos/o/r"
                } else {
                    "/api/v4/projects/g%2Fp"
                }
            );
            requests.lock().unwrap().push(event);
            response(200, json!({"id":18}))
        })
        .await;
        for mut op in branch_operations() {
            op["expectedRepositoryId"] = json!("17");
            let before = seen.lock().unwrap().len();
            let error = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            }
            .unwrap_err();
            assert_eq!(error.class, "repository_identity_mismatch");
            assert_eq!(error.http_status, None);
            assert_eq!(seen.lock().unwrap().len(), before + 1);
        }
        task.abort();
    }
}

#[tokio::test]
async fn bound_branch_uses_immutable_lookup_source_and_create_only_endpoints() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let github = provider == GitProviderKind::Github;
        let root = if github {
            "/repos/o/r"
        } else {
            "/api/v4/projects/g%2Fp"
        };
        let branch = if github {
            "/repositories/17/branches/team%2Ftopic"
        } else {
            "/api/v4/projects/17/repository/branches/team%2Ftopic"
        };
        let (source_branch, source) = if github {
            (
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "/repositories/17/git/ref/heads/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )
        } else {
            (
                "refs/tags/release/main",
                "/api/v4/projects/17/repository/branches/refs%2Ftags%2Frelease%2Fmain",
            )
        };
        let create = if github {
            "/repositories/17/git/refs"
        } else {
            "/api/v4/projects/17/repository/branches"
        };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        let (t, task) = fake(provider, move |event| {
            let mut requests = requests.lock().unwrap();
            let previously_created = requests.iter().any(|e: &Event| e.method == "POST");
            let reply = match (event.method.as_str(), event.uri.as_str()) {
                // The path is only usable for the binding probe. If it is
                // reassigned after that probe, a target request by path fails
                // this matcher instead of operating on the original ID.
                ("GET", path) if path == root => response(200, json!({"id":17})),
                ("GET", "/repositories/17/branches?per_page=1") if github => response(200, json!([])),
                ("GET", path) if path == branch && previously_created => response(200, json!({"name":"team/topic","commit":{(if github {"sha"} else {"id"}):"b".repeat(40)}})),
                ("GET", path) if path == branch => response(
                    404,
                    json!({"message": if github { "Branch not found" } else { "404 Branch Not Found" }}),
                ),
                ("GET", path) if path == source => response(
                    200,
                    if github {
                        json!({
                            "ref":format!("refs/heads/{source_branch}"),
                            "object":{"type":"commit","sha":"b".repeat(40)}
                        })
                    } else {
                        json!({"name":source_branch,"commit":{"id":"b".repeat(40)}})
                    },
                ),
                ("POST", path) if path == create => {
                    assert_eq!(
                        event.body,
                        if github {
                            json!({"ref":"refs/heads/team/topic","sha":"b".repeat(40)})
                        } else {
                            json!({"branch":"team/topic","ref":"b".repeat(40)})
                        }
                    );
                    if previously_created {
                        response(409, json!({"message":"branch exists"}))
                    } else {
                        response(
                            201,
                            json!({"name":"team/topic","commit":{"id":"b".repeat(40)}}),
                        )
                    }
                }
                _ => panic!("request escaped branch authority: {event:?}"),
            };
            requests.push(event);
            reply
        })
        .await;
        let [mut check, mut push] = branch_operations();
        check["expectedRepositoryId"] = json!("17");
        push["expectedRepositoryId"] = json!("17");
        push["baseShaOrRef"] = json!(format!("refs/heads/{source_branch}"));
        let run = |op| {
            let t = &t;
            async move {
                if github {
                    gh(t, op).await
                } else {
                    gl(t, op).await
                }
            }
        };
        assert_eq!(run(check.clone()).await.unwrap(), json!({"exists":false}));
        assert_eq!(
            run(push.clone()).await.unwrap(),
            json!({"branchName":"team/topic","tipSha":"b".repeat(40)})
        );
        assert_eq!(run(check).await.unwrap(), json!({"exists":true}));
        assert_eq!(run(push).await.unwrap_err().http_status, Some(409));
        let mut expected = vec![root, branch];
        if github {
            expected.push("/repositories/17/branches?per_page=1");
        }
        expected.extend([root, source, create, root, branch, root, source, create]);
        assert_eq!(
            seen.lock()
                .unwrap()
                .iter()
                .map(|e| e.uri.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        task.abort();
    }
}

#[tokio::test]
async fn bound_branch_rejects_missing_or_unproven_source_before_create() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let github = provider == GitProviderKind::Github;
        let root = if github {
            "/repos/o/r"
        } else {
            "/api/v4/projects/g%2Fp"
        };
        let source = if github {
            "/repositories/17/git/ref/heads/release/main"
        } else {
            "/api/v4/projects/17/repository/branches/release%2Fmain"
        };
        for (status, name, sha, error) in [
            (404, "release/main", "a".repeat(40), "not_found"),
            (200, "release/other", "a".repeat(40), "invalid"),
            (200, "release/main", "abbrev".into(), "invalid"),
            (200, "release/main", "0".repeat(40), "invalid"),
        ] {
            let (t, task) = fake(provider, move |event| {
                assert_eq!(event.method, "GET", "unproven source may not create a branch");
                match event.uri.as_str() {
                    path if path == root => response(200, json!({"id":17})),
                    path if path == source => response(
                        status,
                        if github {
                            json!({"ref":format!("refs/heads/{name}"),"object":{"type":"commit","sha":sha}})
                        } else {
                            json!({"name":name,"commit":{"id":sha}})
                        },
                    ),
                    _ => panic!("unexpected source request or ref fallback: {event:?}"),
                }
            })
            .await;
            let [_, mut push] = branch_operations();
            push["expectedRepositoryId"] = json!("17");
            let result = if github {
                gh(&t, push).await
            } else {
                gl(&t, push).await
            };
            assert_eq!(result.unwrap_err().class, error);
            assert!(!t.mutation_started());
            task.abort();
        }
    }
}

#[tokio::test]
async fn bound_branch_explicit_sha_requires_no_ref_lookup() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let github = provider == GitProviderKind::Github;
        let (t, task) = fake(provider, move |event| {
            match (event.method.as_str(), event.uri.as_str()) {
                ("GET", "/repos/o/r") | ("GET", "/api/v4/projects/g%2Fp") => {
                    response(200, json!({"id":17}))
                }
                ("POST", "/repositories/17/git/refs") if github => {
                    assert_eq!(event.body["sha"], "a".repeat(40));
                    response(201, json!({}))
                }
                ("POST", "/api/v4/projects/17/repository/branches") if !github => {
                    assert_eq!(event.body["ref"], "a".repeat(40));
                    response(
                        201,
                        json!({"name":"team/topic","commit":{"id":"a".repeat(40)}}),
                    )
                }
                _ => panic!("explicit SHA must not look up a ref: {event:?}"),
            }
        })
        .await;
        let [_, mut push] = branch_operations();
        push["expectedRepositoryId"] = json!("17");
        push["baseShaOrRef"] = json!("a".repeat(40));
        let result = if github {
            gh(&t, push).await
        } else {
            gl(&t, push).await
        }
        .unwrap();
        assert_eq!(
            result,
            json!({"branchName":"team/topic","tipSha":"a".repeat(40)})
        );
        task.abort();
    }
}

#[tokio::test]
async fn commit_checks_validates_sha_and_pr_witness_before_binding() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake(provider, |_| panic!("invalid input must not reach HTTP")).await;
        for (sha, number) in [
            ("main".to_owned(), None),
            ("g".repeat(40), None),
            ("b".repeat(40), Some(0)),
        ] {
            let mut op = commit_checks_op(number);
            op["sha"] = json!(sha);
            let result = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            };
            assert_eq!(result.unwrap_err().class, "invalid");
        }
        task.abort();
    }
    assert!(serde_json::from_value::<ProviderOperation>(
        json!({"type":"readCiChecks","prNumber":2})
    )
    .is_err());
}

#[tokio::test]
async fn github_commit_checks_missing_commit_requires_opt_in_and_exact_check_suites_422() {
    let message = json!({"message":format!("No commit found for SHA: {}", "b".repeat(40))});
    for (opt_in, status, endpoint, body, expected) in [
        (
            true,
            422,
            "/check-suites?",
            message.clone(),
            "missing_commit",
        ),
        (false, 422, "/check-suites?", message.clone(), "unknown"),
        (true, 422, "/actions/runs?", message.clone(), "unknown"),
        (true, 400, "/check-suites?", message.clone(), "unknown"),
        (
            true,
            422,
            "/check-suites?",
            json!({"message":"Validation failed","errors":[message]}),
            "unknown",
        ),
    ] {
        let (mut t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if e.uri.contains(endpoint) {
                if endpoint == "/check-suites?" {
                    assert!(e.uri.starts_with(&format!(
                        "/repositories/17/commits/{}/check-suites?",
                        "b".repeat(40)
                    )));
                }
                return response(status, body.clone());
            }
            assert!(e.uri.contains("/actions/runs?"), "{}", e.uri);
            response(200, json!({"workflow_runs":[]}))
        })
        .await;
        if opt_in {
            t.result_features = vec![ProviderResultFeature::MissingCommit];
        }
        assert_eq!(
            gh(&t, commit_checks_op(None)).await.unwrap(),
            json!({"status":expected})
        );
        task.abort();
    }
}

#[tokio::test]
async fn github_commit_checks_select_current_attempts_and_status_revisions() {
    for attempt in [1, 2] {
        let (t, task) = fake(GitProviderKind::Github, move |event| {
            if event.uri == "/repos/o/r" { return response(200, json!({"id":17})); }
            assert!(event.uri.starts_with("/repositories/17/"), "{}", event.uri);
            if event.uri.contains("/actions/runs?") {
                assert!(event.uri.contains(&format!("head_sha={}", "b".repeat(40))));
                return response(200, json!({"workflow_runs":[
                    {"id":10,"workflow_id":4,"event":"push","head_branch":"feature","head_sha":"b".repeat(40),"check_suite_id":20,"run_attempt":1,"name":"CI","status":"completed","conclusion":"failure"},
                    {"id":11,"workflow_id":4,"event":"push","head_branch":"feature","head_sha":"b".repeat(40),"check_suite_id":21,"run_attempt":attempt,"name":"CI","status":"completed","conclusion":"success"}
                ]}));
            }
            if event.uri.contains("/check-suites?") { return response(200, json!({"check_suites":[
                {"id":20,"head_sha":"b".repeat(40),"status":"completed","conclusion":"failure"},
                {"id":21,"head_sha":"b".repeat(40),"status":"completed","conclusion":"success"}
            ]})); }
            if event.uri.contains("/check-runs?") {
                assert!(event.uri.contains("filter=latest"));
                return response(200, json!({"check_runs":[
                    {"id":30,"check_suite":{"id":20},"head_sha":"b".repeat(40),"name":"old","status":"completed","conclusion":"failure"},
                    {"id":31,"check_suite":{"id":21},"head_sha":"b".repeat(40),"name":"test","status":"completed","conclusion":"success"},
                    {"id":32,"head_sha":"b".repeat(40),"name":"external","status":"completed","conclusion":"failure"}
                ]}));
            }
            assert!(event.uri.contains("/status?"));
            response(200, json!({"statuses":[
                {"id":9,"context":"security","state":"failure"},
                {"id":11,"context":"security","state":"success"},
                {"id":10,"context":"security","state":"pending"},
                {"id":12,"context":"external-ci","state":"error"},
                {"id":13,"context":"queued-ci","state":"pending"}
            ]}))
        }).await;
        let result = gh(&t, commit_checks_op(None)).await.unwrap();
        assert_eq!(result["status"], "ok");
        let items = result["items"].as_array().unwrap();
        assert!(!items
            .iter()
            .any(|item| item["id"] == "20" || item["id"] == "30"));
        for kind in ["workflow_run", "suite", "run"] {
            let item = items.iter().find(|item| item["kind"] == kind).unwrap();
            assert_eq!(item["attempt"], attempt);
        }
        assert_eq!(
            items.iter().find(|item| item["id"] == "32").unwrap()["attempt"],
            Value::Null
        );
        assert!(items
            .iter()
            .any(|item| item["kind"] == "status" && item["status"] == "queued"));
        let settlements = result["settlements"].as_array().unwrap();
        let security = settlements
            .iter()
            .find(|s| s["statusRevision"] == 11)
            .unwrap();
        assert_eq!(security["succeeded"], json!(["status:security"]));
        assert_eq!(security["progress"]["jobs"][0]["id"], 11);
        assert_eq!(
            settlements
                .iter()
                .find(|s| s["statusRevision"] == 12)
                .unwrap()["failed"],
            json!(["status:external-ci"])
        );
        assert_eq!(
            settlements
                .iter()
                .find(|s| s["statusRevision"] == 13)
                .unwrap()["running"],
            json!(["status:queued-ci"])
        );
        assert_eq!(
            result["failedJobs"],
            json!([{"checkName":"external","jobId":"32","name":"external"}])
        );
        task.abort();
    }
}

fn github_actions_job(id: u64, run_id: u64) -> Value {
    json!({
        "id":id,"run_id":run_id,"head_sha":"b".repeat(40),"name":"test",
        "html_url":format!("https://github.com/o/r/runs/{run_id}/jobs/{id}"),
        "check_run_url":format!("https://api.github.com/repos/o/r/check-runs/{id}"),
        "status":"completed","conclusion":"failure",
        "started_at":"2026-01-01T01:02:03Z","completed_at":"2026-01-01T01:03:03Z"
    })
}

fn github_actions_workflow(id: u64, attempt: u64) -> Value {
    json!({
        "id":id,"workflow_id":4,"event":"push","head_branch":"feature",
        "head_sha":"b".repeat(40),"check_suite_id":id+10,"run_attempt":attempt,
        "name":"CI","status":"completed","conclusion":"failure"
    })
}

#[tokio::test]
async fn github_commit_checks_forbidden_reads_latest_actions_jobs_and_statuses() {
    for deny_suites in [true, false] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            assert!(e.uri.starts_with("/repositories/17/"), "{}", e.uri);
            if e.uri.contains("/actions/runs?") {
                return response(200, json!({"workflow_runs":[github_actions_workflow(10,1),github_actions_workflow(11,2)]}));
            }
            if e.uri.contains("/check-suites?") {
                return if deny_suites {
                    response(403,json!({"message":"Resource not accessible by personal access token"}))
                } else {
                    response(200,json!({"check_suites":[{"id":21,"head_sha":"b".repeat(40),"status":"completed","conclusion":"failure"}]}))
                };
            }
            if e.uri.contains("/check-runs?") {
                assert!(!deny_suites);
                if e.uri.contains("page=2") {
                    return response(403,json!({}));
                }
                let mut res = response(200,json!({"check_runs":[{"id":99,"head_sha":"b".repeat(40),"name":"third-party","status":"completed","conclusion":"failure"}]}));
                res.headers_mut().insert("link", "<https://api.github.com/ignored?page=2>; rel=\"next\"".parse().unwrap());
                return res;
            }
            if e.uri.ends_with(&format!("/commits/{}?per_page=1", "b".repeat(40))) {
                return response(200,json!({"sha":"b".repeat(40)}));
            }
            if e.uri.contains("/actions/runs/11/jobs?") {
                assert!(e.uri.contains("filter=latest&per_page=100"));
                if e.uri.contains("page=2") {
                    let mut job = github_actions_job(32,11);
                    job["name"] = json!("deploy");
                    job["status"] = json!("waiting");
                    job["conclusion"] = Value::Null;
                    // A job retained from an earlier partial rerun is still current.
                    job["run_attempt"] = json!(1);
                    return response(200,json!({"total_count":2,"jobs":[job]}));
                }
                let mut res = response(200,json!({"total_count":2,"jobs":[github_actions_job(31,11)]}));
                res.headers_mut().insert("link", "<https://api.github.com/ignored?page=2>; rel=\"next\"".parse().unwrap());
                return res;
            }
            assert!(e.uri.contains("/status?"), "{}", e.uri);
            response(200,json!({"statuses":[{"id":9,"context":"external-ci","state":"success"}]}))
        }).await;
        let read = gh(&t, commit_checks_op(None)).await.unwrap();
        assert_eq!(read["status"], "ok");
        assert_eq!(
            read["items"],
            json!([
                {"kind":"workflow_run","id":"11","name":"CI","attempt":2,"status":"completed","conclusion":"failure"},
                {"kind":"run","id":"31","name":"test","attempt":2,"status":"completed","conclusion":"failure"},
                {"kind":"run","id":"32","name":"deploy","attempt":2,"status":"queued","conclusion":null},
                {"kind":"status","id":"9","name":"external-ci","attempt":null,"status":"completed","conclusion":"success"}
            ])
        );
        assert_eq!(
            read["failedJobs"],
            json!([{"checkName":"test","jobId":"31","name":"test"}])
        );
        assert_eq!(
            read["settlements"][0],
            json!({
                "kind":"completed","succeeded":[],"failed":["test"],"failedJobs":[{"name":"test","id":"31"}],"cleared":[],
                "progress":{"jobs":[{"id":31,"key":"11/test","name":"test","status":"failure",
                    "startedAt":"2026-01-01T01:02:03Z","finishedAt":"2026-01-01T01:03:03Z"}]}
            })
        );
        assert_eq!(read["settlements"][1]["running"], json!(["deploy"]));
        let progress = &read["settlements"][1]["progress"]["jobs"][0];
        assert_eq!(progress["key"], "11/deploy");
        assert_eq!(progress["status"], "queued");
        assert!(progress.get("startedAt").is_none());
        assert_eq!(
            read["settlements"][2]["succeeded"],
            json!(["status:external-ci"])
        );
        task.abort();
    }
}

#[tokio::test]
async fn github_commit_checks_forbidden_requires_verified_commit() {
    for (status, opt_in, body, expected) in [
        (
            422,
            true,
            json!({"message":"No commit found for SHA: b"}),
            "missing_commit",
        ),
        (
            422,
            false,
            json!({"message":"No commit found for SHA: b"}),
            "unknown",
        ),
        (422, true, json!({"message":"Validation failed"}), "unknown"),
        (404, true, json!({"message":"Not Found"}), "not_found"),
        (200, true, json!({"sha":"c".repeat(40)}), "unknown"),
    ] {
        let (mut t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if e.uri.contains("/actions/runs?") {
                return response(200, json!({"workflow_runs":[]}));
            }
            if e.uri.contains("/check-suites?") {
                return response(403, json!({}));
            }
            assert_eq!(
                e.uri,
                format!("/repositories/17/commits/{}?per_page=1", "b".repeat(40))
            );
            response(status, body.clone())
        })
        .await;
        if opt_in {
            t.result_features = vec![ProviderResultFeature::MissingCommit];
        }
        let result = gh(&t, commit_checks_op(None)).await;
        if status == 404 {
            assert_eq!(result.unwrap_err().class, expected);
        } else {
            assert_eq!(result.unwrap(), json!({"status":expected}));
        }
        task.abort();
    }
}

#[tokio::test]
async fn github_commit_checks_forbidden_rejects_incomplete_jobs() {
    for case in [
        "missing-url",
        "wrong-url",
        "wrong-sha",
        "wrong-run",
        "zero-id",
        "future-attempt",
        "zero-attempt",
        "duplicate",
        "total",
        "budget",
    ] {
        let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = requests.clone();
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if e.uri == "/repos/o/r" {
                return response(200, json!({"id":17}));
            }
            if e.uri.contains("/actions/runs?") {
                return response(
                    200,
                    json!({"workflow_runs":[github_actions_workflow(11,2)]}),
                );
            }
            if e.uri.contains("/check-suites?") {
                return response(403, json!({}));
            }
            if e.uri
                .ends_with(&format!("/commits/{}?per_page=1", "b".repeat(40)))
            {
                return response(200, json!({"sha":"b".repeat(40)}));
            }
            assert!(e.uri.contains("/actions/runs/11/jobs?"), "{}", e.uri);
            let mut job = github_actions_job(31, 11);
            match case {
                "missing-url" => {
                    job.as_object_mut().unwrap().remove("check_run_url");
                }
                "wrong-url" => {
                    job["check_run_url"] = json!("https://api.github.com/repos/o/r/check-runs/32")
                }
                "wrong-sha" => job["head_sha"] = json!("c".repeat(40)),
                "wrong-run" => job["run_id"] = json!(10),
                "zero-id" => job["id"] = json!(0),
                "future-attempt" => job["run_attempt"] = json!(3),
                "zero-attempt" => job["run_attempt"] = json!(0),
                _ => {}
            }
            if case == "total" {
                return response(200, json!({"total_count":2,"jobs":[job]}));
            }
            let page: usize = e.uri.rsplit_once("page=").unwrap().1.parse().unwrap();
            let mut res = response(200, json!({"jobs":[job]}));
            if case == "budget" || (case == "duplicate" && page == 1) {
                res.headers_mut().insert(
                    "link",
                    format!(
                        "<https://api.github.com/ignored?page={}>; rel=\"next\"",
                        page + 1
                    )
                    .parse()
                    .unwrap(),
                );
            }
            res
        })
        .await;
        assert_eq!(
            gh(&t, commit_checks_op(None)).await.unwrap(),
            json!({"status":"unknown"}),
            "{case}"
        );
        if case == "budget" {
            assert_eq!(requests.load(std::sync::atomic::Ordering::Relaxed), 100);
        }
        task.abort();
    }
}

#[tokio::test]
async fn github_commit_checks_rate_limited_does_not_fall_back() {
    for deny_suites in [true, false] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
            if e.uri.contains("/actions/runs?") {
                return response(200, json!({"workflow_runs":[]}));
            }
            if !deny_suites && e.uri.contains("/check-suites?") {
                return response(200, json!({"check_suites":[]}));
            }
            assert!(e.uri.contains(if deny_suites {
                "/check-suites?"
            } else {
                "/check-runs?"
            }));
            let mut res = response(403, json!({}));
            res.headers_mut()
                .insert("retry-after", "60".parse().unwrap());
            res
        })
        .await;
        assert_eq!(
            gh(&t, commit_checks_op(None)).await.unwrap_err().class,
            "rate_limited"
        );
        task.abort();
    }
}

#[tokio::test]
async fn github_commit_status_failure_episodes_keep_numeric_revisions() {
    for (revision, state, kind) in [
        (11, "pending", "running"),
        (12, "failure", "completed"),
        (13, "pending", "running"),
        (14, "failure", "completed"),
    ] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.uri == "/repos/o/r" {
                return response(200, json!({"id":17}));
            }
            assert!(e.uri.starts_with("/repositories/17/"));
            if e.uri.contains("/actions/runs?") {
                return response(200, json!({"workflow_runs":[]}));
            }
            if e.uri.contains("/check-suites?") {
                return response(200, json!({"check_suites":[]}));
            }
            if e.uri.contains("/check-runs?") {
                return response(200, json!({"check_runs":[]}));
            }
            response(
                200,
                json!({"statuses":[{"id":revision,"context":"test","state":state}]}),
            )
        })
        .await;
        let result = gh(&t, commit_checks_op(None)).await.unwrap();
        assert_eq!(result["settlements"][0]["statusRevision"], revision);
        assert_eq!(result["settlements"][0]["kind"], kind);
        assert!(result["failedJobs"].as_array().unwrap().is_empty());
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_commit_checks_revalidate_the_bound_mr_after_target_read() {
    for (field, changed, pinned, status) in [
        ("sha", json!("c".repeat(40)), true, "unknown"),
        ("id", json!(5), true, "unknown"),
        ("iid", json!(3), true, "unknown"),
        ("id", json!(1), true, "ok"),
        ("sha", json!("c".repeat(40)), false, "ok"),
    ] {
        let calls = Arc::new(Mutex::new(0));
        let seen = calls.clone();
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            if e.uri == "/api/v4/projects/g%2Fp" || e.uri == "/api/v4/projects/17" {
                return response(200, json!({"id":17,"path_with_namespace":"g/p"}));
            }
            if e.uri.starts_with("/api/v4/projects/17/pipelines?") {
                return response(200, json!([]));
            }
            if e.uri.starts_with("/api/v4/projects/17/repository/commits/") {
                return response(200, json!({"id":"b".repeat(40)}));
            }
            assert_eq!(e.uri, "/api/v4/projects/17/merge_requests/2");
            let mut mr = pull();
            mr["head_pipeline"] = Value::Null;
            let mut count = seen.lock().unwrap();
            *count += 1;
            if *count == 2 {
                mr[field] = changed.clone();
            }
            response(200, mr)
        })
        .await;
        let target = gl(
            &t,
            json!({"type":"getPullRequestTarget","number":2,"expectedRepositoryId":"17"}),
        )
        .await
        .unwrap();
        assert_eq!(target["headSha"], "b".repeat(40));
        let mut op = commit_checks_op(Some(2));
        if pinned {
            op["verifyEmptyCommit"] = json!(true);
            op["expectedPullRequestId"] = target["id"].clone();
        }
        let result = gl(&t, op).await.unwrap();
        assert_eq!(result["status"], status, "{field}");
        if pinned && status == "ok" {
            assert_eq!(result.get("mrPipelineId"), Some(&Value::Null));
        } else {
            assert!(result.get("mrPipelineId").is_none());
        }
        assert_eq!(*calls.lock().unwrap(), 2);
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_commit_checks_require_positive_proof_only_for_pinned_empty() {
    for (pinned, feature, status, id, expected) in [
        (false, true, 404, "", "ok"),
        (true, true, 200, "b", "ok"),
        (true, true, 404, "", "missing_commit"),
        (true, false, 404, "", "unknown"),
        (true, true, 200, "c", "unknown"),
    ] {
        let calls = Arc::new(Mutex::new(0));
        let seen = calls.clone();
        let (mut t, task) = fake(GitProviderKind::Gitlab, move |e| {
            if e.uri == "/api/v4/projects/g%2Fp" {
                return response(200, json!({"id":17}));
            }
            if e.uri.starts_with("/api/v4/projects/17/pipelines?") {
                return response(200, json!([]));
            }
            assert_eq!(
                e.uri,
                format!("/api/v4/projects/17/repository/commits/{}", "b".repeat(40))
            );
            *seen.lock().unwrap() += 1;
            response(
                status,
                if status == 404 {
                    json!({"message":"404 Commit Not Found"})
                } else {
                    json!({"id":id.repeat(40)})
                },
            )
        })
        .await;
        if feature {
            t.result_features = vec![ProviderResultFeature::MissingCommit];
        }
        let mut op = commit_checks_op(None);
        if pinned {
            op["verifyEmptyCommit"] = json!(true);
        }
        let result = gl(&t, op).await.unwrap();
        assert_eq!(result["status"], expected);
        assert_eq!(*calls.lock().unwrap(), i32::from(pinned));
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_commit_checks_vanished_pipeline_is_not_empty_or_missing_commit() {
    let (mut t,task)=fake(GitProviderKind::Gitlab,|e|{
   if e.uri=="/api/v4/projects/g%2Fp"{return response(200,json!({"id":17}));}
   if e.uri.starts_with("/api/v4/projects/17/pipelines?"){return response(200,json!([{"id":11,"sha":"b".repeat(40),"ref":"feature","source":"push","status":"failed"}]));}
   assert!(e.uri.starts_with("/api/v4/projects/17/pipelines/11/jobs?"));
   response(404,json!({"message":"404 Pipeline Not Found"}))
 }).await;
    t.result_features = vec![ProviderResultFeature::MissingCommit];
    let mut op = commit_checks_op(None);
    op["verifyEmptyCommit"] = json!(true);
    assert_eq!(gl(&t, op).await.unwrap_err().class, "not_found");
    task.abort();
}

#[tokio::test]
async fn gitlab_commit_checks_choose_latest_pipeline_per_ref_and_source_and_current_job_ids() {
    for (job_id, job_status) in [(101, "running"), (102, "failed"), (103, "success")] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            if e.uri == "/api/v4/projects/g%2Fp" { return response(200, json!({"id":17})); }
            assert!(e.uri.starts_with("/api/v4/projects/17/"), "{}", e.uri);
            if e.uri.contains("/pipelines?") { return response(200, json!([
                {"id":10,"sha":"b".repeat(40),"ref":"feature","source":"push","status":"failed"},
                {"id":11,"sha":"b".repeat(40),"ref":"feature","source":"push","status":if job_status=="failed" {"failed"} else {"success"}},
                {"id":12,"sha":"b".repeat(40),"ref":"feature","source":"merge_request_event","status":"failed"}
            ])); }
            assert!(!e.uri.contains("/pipelines/10/"));
            if e.uri.contains("/jobs?") {
                assert!(e.uri.contains("include_retried=false"));
                if e.uri.contains("/pipelines/11/") { return response(200, json!([
                    {"id":99,"name":"test","retried":true,"status":"failed"},
                    {"id":job_id,"name":"test","status":job_status}
                ])); }
                return response(200, json!([{"id":104,"name":"optional","status":"failed","allow_failure":true}]));
            }
            assert!(e.uri.contains("/bridges?"));
            response(200, json!([{"id":105,"name":"trigger","status":"failed","downstream_pipeline":{"id":42,"status":"failed"}}]))
        }).await;
        let result = gl(&t, commit_checks_op(None)).await.unwrap();
        assert_eq!(result["status"], "ok");
        let items = result["items"].as_array().unwrap();
        assert!(!items
            .iter()
            .any(|item| item["id"] == "10" || item["id"] == "99"));
        assert!(items.iter().all(|item| item["attempt"].is_null()));
        let current = items
            .iter()
            .find(|item| item["id"].as_str() == Some(job_id.to_string().as_str()))
            .unwrap();
        assert_eq!(
            current["status"],
            if job_status == "running" {
                "in_progress"
            } else {
                "completed"
            }
        );
        assert_eq!(
            items.iter().find(|item| item["id"] == "104").unwrap()["conclusion"],
            "skipped"
        );
        // A bridge can fail its gate but is never a downloadable job.
        assert!(result["failedJobs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|job| job["jobId"] != "105"));
        assert!(result["settlements"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["failedJobs"]
                .as_array()
                .is_none_or(|jobs| jobs.iter().all(|j| j["id"] != "105"))));
        task.abort();
    }
}

#[tokio::test]
async fn commit_checks_distinguish_verified_empty_from_request_exhaustion() {
    for (provider, exhaust, pr) in [
        (GitProviderKind::Github, false, None),
        (GitProviderKind::Gitlab, false, None),
        (GitProviderKind::Gitlab, false, Some(2)),
        (GitProviderKind::Gitlab, true, None),
    ] {
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = count.clone();
        let (t, task) = fake(provider, move |e| {
            seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if e.uri == "/repos/o/r" || e.uri == "/api/v4/projects/g%2Fp" { return response(200, json!({"id":17})); }
            if e.uri.contains("/actions/runs?") { return response(200, json!({"workflow_runs":[]})); }
            if e.uri.contains("/check-suites?") { return response(200, json!({"check_suites":[]})); }
            if e.uri.contains("/check-runs?") { return response(200, json!({"check_runs":[]})); }
            if provider == GitProviderKind::Github { return response(200, json!({"statuses":[]})); }
            if exhaust && e.uri.contains("/pipelines?") { return response(200, json!((1..=60).map(|id| json!({"id":id,"sha":"b".repeat(40),"ref":format!("ref{id}"),"source":"push","status":"success"})).collect::<Vec<_>>())); }
            if e.uri.contains("/merge_requests/2") { return response(200, json!({"diff_refs":{"head_sha":"b".repeat(40)},"head_pipeline":null})); }
            response(200, json!([]))
        }).await;
        let result = match provider {
            GitProviderKind::Github => gh(&t, commit_checks_op(pr)).await,
            GitProviderKind::Gitlab => gl(&t, commit_checks_op(pr)).await,
        }
        .unwrap();
        assert_eq!(
            result,
            if exhaust {
                json!({"status":"unknown"})
            } else {
                json!({"status":"ok", "items":[], "settlements":[], "failedJobs":[]})
            }
        );
        assert_eq!(
            count.load(std::sync::atomic::Ordering::Relaxed),
            if exhaust {
                100
            } else if provider == GitProviderKind::Gitlab {
                if pr.is_some() {
                    3
                } else {
                    2
                }
            } else {
                5
            }
        );
        task.abort();
    }
}

#[tokio::test]
async fn commit_checks_empty_collections_do_not_hide_unavailable_or_malformed_inventory() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for unavailable in [false, true] {
            let (t, task) = fake(provider, move |e| {
                if e.uri == "/repos/o/r" || e.uri == "/api/v4/projects/g%2Fp" {
                    return response(200, json!({"id":17}));
                }
                if unavailable {
                    return response(503, json!({"message":"unavailable"}));
                }
                response(200, json!({"malformed":"not a collection"}))
            })
            .await;
            let result = match provider {
                GitProviderKind::Github => gh(&t, commit_checks_op(None)).await,
                GitProviderKind::Gitlab => gl(&t, commit_checks_op(None)).await,
            };
            if unavailable {
                assert!(result.is_err());
            } else {
                assert_eq!(result.unwrap(), json!({"status":"unknown"}));
            }
            task.abort();
        }
    }
}

#[tokio::test]
async fn commit_checks_reject_incomplete_pages_and_global_item_limit() {
    for case in ["total", "cycle", "items", "wrong-sha"] {
        let (t, task) = fake(GitProviderKind::Github, move |e| {
            if e.uri == "/repos/o/r" { return response(200, json!({"id":17})); }
            if e.uri.contains("/actions/runs?") {
                if case == "total" { return response(200, json!({"total_count":1,"workflow_runs":[]})); }
                if case == "cycle" {
                    let mut res = response(200, json!({"workflow_runs":[]}));
                    res.headers_mut().insert("link", "<https://attacker.invalid/?page=1>; rel=\"next\"".parse().unwrap());
                    return res;
                }
                return response(200, json!({"workflow_runs":[]}));
            }
            if e.uri.contains("/check-suites?") { return response(200, json!({"check_suites":[]})); }
            if e.uri.contains("/check-runs?") {
                if case == "wrong-sha" { return response(200, json!({"check_runs":[{"id":1,"head_sha":"c".repeat(40),"status":"completed","conclusion":"success"}]})); }
                return response(200, json!({"check_runs":[]}));
            }
            response(200, json!({"statuses":(1..=10_001).map(|id| json!({"id":id,"context":format!("ci{id}"),"state":"success"})).collect::<Vec<_>>()}))
        }).await;
        assert_eq!(
            gh(&t, commit_checks_op(None)).await.unwrap(),
            json!({"status":"unknown"}),
            "{case}"
        );
        task.abort();
    }
}

#[tokio::test]
async fn commit_checks_bound_unicode_names_and_status_keys_without_losing_revisions() {
    let (t, task) = fake(GitProviderKind::Github, |e| {
        if e.uri == "/repos/o/r" { return response(200, json!({"id":17})); }
        if e.uri.contains("/actions/runs?") { return response(200, json!({"workflow_runs":[]})); }
        if e.uri.contains("/check-suites?") { return response(200, json!({"check_suites":[]})); }
        if e.uri.contains("/check-runs?") { return response(200, json!({"check_runs":[{"id":1,"head_sha":"b".repeat(40),"name":"🦀".repeat(300),"status":"completed","conclusion":"failure"}]})); }
        response(200, json!({"statuses":[{"id":2,"context":"🦀".repeat(300),"state":"failure"}]}))
    }).await;
    let result = gh(&t, commit_checks_op(None)).await.unwrap();
    assert_eq!(result["status"], "ok");
    for item in result["items"].as_array().unwrap() {
        assert!(item["name"].as_str().unwrap().encode_utf16().count() <= 256);
    }
    for settlement in result["settlements"].as_array().unwrap() {
        for key in settlement["failed"].as_array().unwrap() {
            assert!(key.as_str().unwrap().encode_utf16().count() <= 256);
        }
    }
    assert_eq!(result["settlements"][1]["statusRevision"], 2);
    task.abort();
}

#[tokio::test]
async fn gitlab_commit_checks_prove_only_the_bound_head_alongside_push_pipelines() {
    for case in ["valid", "wrong-parent", "displaced", "missing"] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            if e.uri == "/api/v4/projects/g%2Fp" { return response(200, json!({"id":17})); }
            assert!(e.uri.starts_with("/api/v4/projects/17/"));
            if e.uri.contains("/pipelines?") {
                return response(200, json!([{"id":13,"sha":"b".repeat(40),"ref":"feature","source":"push","status":"success"}]));
            }
            if e.uri.ends_with("/merge_requests/2") {
                let mut mr = pull();
                if case == "displaced" {
                    mr["head_pipeline"] = json!({"id":11,"sha":"b".repeat(40),"ref":"feature","source":"push","status":"success"});
                } else if case != "missing" {
                    mr["head_pipeline"] = json!({"id":11,"sha":"a".repeat(40),"ref":"refs/merge-requests/2/merge","source":"merge_request_event","status":"success"});
                }
                return response(200,mr);
            }
            if e.uri.contains("/repository/commits/") {
                let parent = if case == "wrong-parent" {"d"} else {"b"};
                return response(200,json!({"id":"a".repeat(40),"parent_ids":["c".repeat(40),parent.repeat(40)]}));
            }
            assert!(e.uri.contains("/jobs?") || e.uri.contains("/bridges?"));
            response(200,json!([]))
        }).await;
        let mut op = commit_checks_op(Some(2));
        op["verifyEmptyCommit"] = json!(true);
        op["expectedPullRequestId"] = json!("1");
        let result = gl(&t, op).await.unwrap();
        if case == "valid" {
            assert_eq!(result["mrPipelineId"], "11");
            assert_eq!(result["items"].as_array().unwrap().len(), 2);
            let scalar = gl(&t, commit_checks_op(Some(2))).await.unwrap();
            assert!(scalar.get("mrPipelineId").is_none());
            assert_eq!(scalar["items"], result["items"]);
        } else {
            assert_eq!(result, json!({"status":"unknown"}), "{case}");
        }
        task.abort();
    }
}

#[tokio::test]
async fn gitlab_commit_checks_mr_snapshot_cannot_restore_a_superseded_pipeline() {
    let (t, task) = fake(GitProviderKind::Gitlab, |e| {
        if e.uri == "/api/v4/projects/g%2Fp" { return response(200, json!({"id":17})); }
        assert!(e.uri.starts_with("/api/v4/projects/17/"));
        if e.uri.contains("/pipelines?") { return response(200, json!([
            {"id":10,"sha":"b".repeat(40),"ref":"feature","source":"push","status":"failed"},
            {"id":11,"sha":"b".repeat(40),"ref":"feature","source":"push","status":"success"}
        ])); }
        if e.uri.ends_with("/merge_requests/2") {
            let mut mr = pull();
            mr["head_pipeline"] = json!({"id":10,"sha":"b".repeat(40),"ref":"feature","status":"failed"});
            return response(200, mr);
        }
        assert!(!e.uri.contains("/pipelines/10/"));
        if e.uri.contains("/jobs?") { return response(200, json!([{"id":12,"name":"test","status":"success"}])); }
        response(200, json!([]))
    }).await;
    let result = gl(&t, commit_checks_op(Some(2))).await.unwrap();
    assert_eq!(result["status"], "ok");
    assert_eq!(result["items"].as_array().unwrap().len(), 2);
    assert!(result["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|item| item["conclusion"] == "success"));
    task.abort();
}

#[tokio::test]
async fn gitlab_commit_checks_read_missing_pipeline_source_on_the_bound_id() {
    for stale in [false, true] {
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            if e.uri == "/api/v4/projects/g%2Fp" { return response(200, json!({"id":17})); }
            assert!(e.uri.starts_with("/api/v4/projects/17/"));
            if e.uri.contains("/pipelines?") { return response(200, json!([])); }
            if e.uri.ends_with("/merge_requests/2") {
                let mut mr = pull();
                mr["head_pipeline"] = json!({"id":55,"sha":"a".repeat(40),"ref":"refs/merge-requests/2/merge","status":"failed"});
                return response(200, mr);
            }
            if e.uri.contains("/repository/commits/") { return response(200, json!({"parent_ids":["c".repeat(40),"b".repeat(40)]})); }
            if e.uri.ends_with("/pipelines/55") { return response(200, json!({"id":55,"source":"merge_request_event","sha":if stale {"d".repeat(40)} else {"a".repeat(40)},"ref":"refs/merge-requests/2/merge","status":"failed"})); }
            assert!(!stale, "inconsistent pipeline detail must not yield job reads");
            if e.uri.contains("/jobs?") { return response(200, json!([{"id":56,"name":"test","status":"failed"}])); }
            assert!(e.uri.contains("/bridges?"));
            response(200, json!([]))
        }).await;
        let result = gl(&t, commit_checks_op(Some(2))).await.unwrap();
        if stale {
            assert_eq!(result, json!({"status":"unknown"}));
        } else {
            assert_eq!(result["status"], "ok");
            assert_eq!(result["settlements"][0]["failed"], json!(["test"]));
            assert_eq!(
                result["failedJobs"],
                json!([{"checkName":"test","jobId":"56","name":"test"}])
            );
        }
        task.abort();
    }
}

#[tokio::test]
async fn mergeability_state_distinguishes_computation_from_unknown() {
    for (detailed, expected) in [
        ("checking", "checking"),
        ("unchecked", "unknown"),
        ("preparing", "unknown"),
        ("conflict", "settled"),
        ("mergeable", "settled"),
    ] {
        let (t, task) = fake_forge(GitProviderKind::Gitlab, move |_| {
            let mut value = pull();
            value["detailed_merge_status"] = json!(detailed);
            response(200, value)
        })
        .await;
        let value = gl(
            &t,
            json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
        )
        .await
        .unwrap();
        assert_eq!(value["mergeabilityState"], expected);
        task.abort();
    }
    for (mergeable, expected) in [
        (Value::Null, "checking"),
        (json!(false), "settled"),
        (json!(true), "settled"),
    ] {
        let (t, task) = fake_forge(GitProviderKind::Github, move |_| {
            let mut value = pull();
            value["mergeable"] = mergeable.clone();
            response(200, value)
        })
        .await;
        let value = gh(
            &t,
            json!({"type":"getPullRequest","expectedRepositoryId":"17","number":2}),
        )
        .await
        .unwrap();
        assert_eq!(value["mergeabilityState"], expected);
        task.abort();
    }
}

fn conversation_note(provider: GitProviderKind, kind: &str, id: u64) -> Value {
    let mut value = routing_comment(provider, kind, id, &format!("message {id}"));
    value["created_at"] = json!(format!("2026-11-05T08:00:{:02}Z", id % 60));
    value["user"] = json!({"id":42,"login":"octocat","type":"Bot"});
    value["author"] = json!({"id":42,"username":"gitlab-bot","bot":true});
    if provider == GitProviderKind::Gitlab {
        value["web_url"] = json!(format!(
            "https://gitlab.test/g/p/-/{}/7#note_{id}",
            if kind == "issue" {
                "issues"
            } else {
                "merge_requests"
            }
        ));
    }
    value
}

#[tokio::test]
async fn forge_routing_read_conversation_projects_both_targets_and_providers() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for kind in ["issue", "pr"] {
            let (t, task) = fake_forge(provider, move |e| {
                assert_eq!(e.method, "GET");
                assert!(e.uri.contains(if provider == GitProviderKind::Github {
                    "/repositories/17/issues/7/comments?"
                } else if kind == "issue" {
                    "/projects/17/issues/7/notes?"
                } else {
                    "/projects/17/merge_requests/7/notes?"
                }));
                if provider == GitProviderKind::Gitlab {
                    assert!(e.uri.contains("order_by=created_at&sort=desc"));
                }
                let mut deleted = conversation_note(provider, kind, 20);
                deleted[if provider == GitProviderKind::Github {
                    "user"
                } else {
                    "author"
                }] = Value::Null;
                deleted["html_url"] = json!("https://evil.test/escape");
                deleted["web_url"] = json!("https://evil.test/escape");
                let authored = conversation_note(provider, kind, 19);
                response(
                    200,
                    if provider == GitProviderKind::Github {
                        json!([authored, deleted])
                    } else {
                        json!([deleted, authored])
                    },
                )
            })
            .await;
            let result = routing_op(
                &t,
                json!({"type":"readConversation","target":{"kind":kind,"number":7}}),
            )
            .await
            .unwrap();
            assert_eq!(result["truncated"], false);
            assert_eq!(result["messages"][0]["id"], "19");
            assert_eq!(result["messages"][0]["authorId"], "42");
            assert_eq!(result["messages"][0]["isBot"], true);
            assert_eq!(result["messages"][0]["createdAt"], "2026-11-05T08:00:19Z");
            assert_eq!(result["messages"][1]["authorId"], Value::Null);
            assert_eq!(result["messages"][1]["authorName"], Value::Null);
            assert_eq!(result["messages"][1]["url"], Value::Null);
            assert_eq!(result["messages"][1]["isBot"], false);
            if provider == GitProviderKind::Github {
                assert!(result["messages"][0]["url"].is_string());
            }
            task.abort();
        }
    }
}

#[tokio::test]
async fn forge_routing_read_conversation_gitlab_filters_note_audience_before_cap() {
    for confidential_parent in [false, true] {
        let (t, task) = fake_forge(GitProviderKind::Gitlab, move |e| {
            // No parent-visibility flag is applied to ordinary notes.
            assert!(e.uri.contains("/notes?"));
            let mut notes = vec![];
            for (id, flag) in [(22, "system"), (21, "internal"), (20, "confidential")] {
                let mut note = conversation_note(GitProviderKind::Gitlab, "issue", id);
                note[flag] = json!(true);
                note["body"] = Value::Null; // Excluded notes are never projected.
                notes.push(note);
            }
            let mut ordinary = conversation_note(GitProviderKind::Gitlab, "issue", 19);
            ordinary["parent_confidential"] = json!(confidential_parent);
            notes.push(ordinary);
            response(200, json!(notes))
        })
        .await;
        let result = routing_op(
            &t,
            json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
        )
        .await
        .unwrap();
        assert_eq!(result["messages"].as_array().unwrap().len(), 1);
        assert_eq!(result["messages"][0]["id"], "19");
        assert_eq!(result["truncated"], false);
        task.abort();
    }
    let calls = Arc::new(Mutex::new(0));
    let sink = calls.clone();
    let (t, task) = fake_forge(GitProviderKind::Gitlab, move |_| {
        let mut n = sink.lock().unwrap();
        *n += 1;
        let mut note = conversation_note(GitProviderKind::Gitlab, "pr", 19);
        if *n == 1 {
            note["internal"] = json!(true);
        }
        let mut r = response(200, json!([note]));
        r.headers_mut().insert(
            "x-next-page",
            if *n == 1 { "2" } else { "" }.parse().unwrap(),
        );
        r
    })
    .await;
    let result = routing_op(
        &t,
        json!({"type":"readConversation","target":{"kind":"pr","number":7}}),
    )
    .await
    .unwrap();
    assert_eq!(*calls.lock().unwrap(), 2);
    // Duplicate ids across pages are excluded rather than leaking a changed audience.
    assert_eq!(result["messages"], json!([]));
    assert_eq!(result["truncated"], true);
    task.abort();
}

#[tokio::test]
async fn forge_routing_read_conversation_github_tail_and_previous_page() {
    let origin = Arc::new(Mutex::new(String::new()));
    let host = origin.clone();
    let calls = Arc::new(Mutex::new(vec![]));
    let sink = calls.clone();
    let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
        sink.lock().unwrap().push(e.uri.clone());
        let page = if e.uri.ends_with("page=9") {
            9
        } else if e.uri.ends_with("page=8") {
            8
        } else {
            1
        };
        let ids = if page == 9 {
            901..951
        } else if page == 8 {
            801..901
        } else {
            1..101
        };
        let notes = ids
            .map(|id| {
                let mut note = conversation_note(GitProviderKind::Github, "issue", id);
                note["created_at"] = json!(format!("2026-11-05T08:{:02}:{:02}Z", id / 60, id % 60));
                note
            })
            .collect::<Vec<_>>();
        let mut r = response(200, json!(notes));
        if page == 1 {
            let host = host.lock().unwrap().clone();
            r.headers_mut().insert(
                "link",
                format!(
                    "<{}{}&page=9>; rel=\"last\", <{}{}&page=2>; rel=\"next\"",
                    host,
                    "/repositories/17/issues/7/comments?per_page=100",
                    host,
                    "/repositories/17/issues/7/comments?per_page=100"
                )
                .parse()
                .unwrap(),
            );
        } else if page == 8 {
            r.headers_mut().insert("x-next-page", "9".parse().unwrap());
        }
        r
    })
    .await;
    *origin.lock().unwrap() = t.base.as_str().trim_end_matches('/').to_owned();
    let result = routing_op(
        &t,
        json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
    )
    .await
    .unwrap();
    assert_eq!(calls.lock().unwrap().len(), 3);
    assert!(calls.lock().unwrap()[1].ends_with("page=9"));
    assert_eq!(result["messages"].as_array().unwrap().len(), 100);
    assert_eq!(result["messages"][0]["id"], "851");
    assert_eq!(result["messages"][99]["id"], "950");
    assert_eq!(result["truncated"], true);
    task.abort();
}

#[tokio::test]
async fn forge_routing_read_conversation_bounds_utf8_dedup_and_scan_budget() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake_forge(provider, move |_| {
            let notes = (1..=100)
                .map(|id| {
                    let mut n = conversation_note(provider, "issue", id);
                    n["body"] = json!("界".repeat(2000));
                    n
                })
                .collect::<Vec<_>>();
            let mut reply = response(200, json!(notes));
            reply
                .headers_mut()
                .insert("x-next-page", "".parse().unwrap());
            reply
        })
        .await;
        let result = routing_op(
            &t,
            json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
        )
        .await
        .unwrap();
        assert_eq!(result["truncated"], true);
        assert!(serde_json::to_vec(&result).unwrap().len() <= 65536);
        for note in result["messages"].as_array().unwrap() {
            assert!(note["body"].as_str().unwrap().len() <= 4096);
        }
        task.abort();
    }
    let calls = Arc::new(Mutex::new(0));
    let sink = calls.clone();
    let (t, task) = fake_forge(GitProviderKind::Gitlab, move |_| {
        let mut n = sink.lock().unwrap();
        *n += 1;
        let mut note = conversation_note(GitProviderKind::Gitlab, "issue", *n);
        note["system"] = json!(true);
        let mut r = response(200, json!([note]));
        r.headers_mut()
            .insert("x-next-page", (*n + 1).to_string().parse().unwrap());
        r
    })
    .await;
    let result = routing_op(
        &t,
        json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
    )
    .await
    .unwrap();
    assert_eq!(*calls.lock().unwrap(), 10);
    assert_eq!(result, json!({"messages":[],"truncated":true}));
    task.abort();
}

#[tokio::test]
async fn forge_routing_read_conversation_invalid_input_repository_and_fields() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake(provider, |_| panic!("invalid read performed HTTP")).await;
        assert_eq!(
            routing_op(
                &t,
                json!({"type":"readConversation","target":{"kind":"issue","number":0}})
            )
            .await
            .unwrap_err()
            .class,
            "invalid"
        );
        task.abort();
        let (t, task) = fake(provider, |e| {
            assert!(matches!(
                e.uri.as_str(),
                "/repos/o/r" | "/api/v4/projects/g%2Fp"
            ));
            response(200, json!({"id":18}))
        })
        .await;
        assert_eq!(
            routing_op(
                &t,
                json!({"type":"readConversation","target":{"kind":"issue","number":7}})
            )
            .await
            .unwrap_err()
            .class,
            "repository_identity_mismatch"
        );
        task.abort();
        for (field, value) in [
            ("id", json!("../1")),
            ("body", Value::Null),
            ("created_at", json!("not-a-date")),
            (
                if provider == GitProviderKind::Github {
                    "user"
                } else {
                    "author"
                },
                json!({"id":"bad"}),
            ),
        ] {
            let (t, task) = fake_forge(provider, move |_| {
                let mut note = conversation_note(provider, "issue", 19);
                note[field] = value.clone();
                response(200, json!([note]))
            })
            .await;
            assert_eq!(
                routing_op(
                    &t,
                    json!({"type":"readConversation","target":{"kind":"issue","number":7}})
                )
                .await
                .unwrap_err()
                .class,
                "invalid"
            );
            task.abort();
        }
    }
}

#[tokio::test]
async fn forge_routing_read_conversation_tail_witness_is_bounded_and_local() {
    for link in [
        Some("<https://evil.test/exfiltrate?page=2&per_page=100>; rel=\"last\""),
        Some("broken"),
        None,
    ] {
        let calls = Arc::new(Mutex::new(0));
        let sink = calls.clone();
        let (t, task) = fake_forge(GitProviderKind::Github, move |_| {
            *sink.lock().unwrap() += 1;
            let mut r = response(
                200,
                json!([conversation_note(GitProviderKind::Github, "issue", 19)]),
            );
            if let Some(link) = link {
                r.headers_mut().insert("link", link.parse().unwrap());
            } else {
                r.headers_mut().insert("x-next-page", "2".parse().unwrap());
            }
            r
        })
        .await;
        let result = routing_op(
            &t,
            json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
        )
        .await;
        assert_eq!(*calls.lock().unwrap(), 1);
        if link.is_some() {
            assert_eq!(result.unwrap_err().class, "invalid");
        } else {
            assert_eq!(result.unwrap(), json!({"messages":[],"truncated":true}));
        }
        task.abort();
    }
    for op in [
        json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
        json!({"type":"readConversation","expectedRepositoryId":"17","target":{"kind":"issue","number":7},"limit":1}),
        json!({"type":"readConversation","expectedRepositoryId":"17","target":{"kind":"issue","number":7,"extra":true}}),
    ] {
        assert!(serde_json::from_value::<ProviderOperation>(op).is_err());
    }
}

#[tokio::test]
async fn forge_routing_read_conversation_github_full_page_without_pagination_is_complete() {
    let calls = Arc::new(Mutex::new(vec![]));
    let sink = calls.clone();
    let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
        sink.lock().unwrap().push(e.uri.clone());
        let notes = (1..=100)
            .map(|id| {
                let mut note = conversation_note(GitProviderKind::Github, "issue", id);
                note["created_at"] = json!(format!("2026-11-05T08:{:02}:{:02}Z", id / 60, id % 60));
                note
            })
            .collect::<Vec<_>>();
        response(200, json!(notes))
    })
    .await;
    let result = routing_op(
        &t,
        json!({"type":"readConversation","target":{"kind":"issue","number":7}}),
    )
    .await
    .unwrap();
    assert_eq!(calls.lock().unwrap().len(), 1);
    let messages = result["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 100);
    assert_eq!(messages[0]["id"], "1");
    assert_eq!(messages[99]["id"], "100");
    assert_eq!(result["truncated"], false);
    task.abort();
}

#[tokio::test]
async fn forge_resolve_user_uses_host_root_auth_and_canonical_identity() {
    for (provider, scheme, login, expected_uri, payload) in [
        (
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            "dependabot[bot]",
            "/users/dependabot%5Bbot%5D",
            json!({"id":42,"login":"Dependabot[bot]"}),
        ),
        (
            GitProviderKind::Gitlab,
            GitAuthScheme::GitlabPrivateToken,
            "renovate-bot",
            "/api/v4/users?username=renovate-bot",
            json!([{"id":"42","username":"Renovate-Bot"}]),
        ),
        (
            GitProviderKind::Gitlab,
            GitAuthScheme::GitlabOauth,
            "renovate+bot&x=y",
            "/api/v4/users?username=renovate%2Bbot%26x%3Dy",
            json!([{"id":42,"username":"renovate+bot&x=y"}]),
        ),
    ] {
        let canonical = payload
            .get("login")
            .or_else(|| payload[0].get("username"))
            .unwrap()
            .clone();
        let (mut t, task) = fake_with_token(
            provider,
            scheme,
            "resolve-user-auth-sentinel",
            move |event| {
                assert_eq!(event.method, "GET");
                assert_eq!(event.uri, expected_uri);
                if scheme == GitAuthScheme::GitlabPrivateToken {
                    assert_eq!(
                        event.private_token.as_deref(),
                        Some("resolve-user-auth-sentinel")
                    );
                    assert!(event.authorization.is_none());
                } else {
                    assert_eq!(
                        event.authorization.as_deref(),
                        Some("Bearer resolve-user-auth-sentinel")
                    );
                    assert!(event.private_token.is_none());
                }
                if provider == GitProviderKind::Github {
                    assert_eq!(event.api_version.as_deref(), Some("2022-11-28"));
                }
                response(200, payload.clone())
            },
        )
        .await;
        // Host mode has no repository prefix; any preflight is caught by the URI assertion.
        t.project.clear();
        let op: ProviderOperation =
            serde_json::from_value(json!({"type":"resolveUser","login":login})).unwrap();
        assert!(op.is_host_op());
        let value = match provider {
            GitProviderKind::Github => github::execute(&t, op).await,
            GitProviderKind::Gitlab => gitlab::execute(&t, op).await,
        }
        .unwrap();
        assert_eq!(value, json!({"userId":"42","login":canonical}));
        task.abort();
    }
}

#[tokio::test]
async fn forge_resolve_user_gitlab_requires_one_complete_exact_match() {
    for (payload, expected) in [
        (json!([]), "not_found"),
        (json!([{"id":1,"username":"bot-other"}]), "not_found"),
        (
            json!([{"id":1,"username":"bot"},{"id":2,"username":"BOT"}]),
            "ambiguous",
        ),
        (json!({"id":1,"username":"bot"}), "invalid"),
        (json!([{}]), "invalid"),
        (json!([{"id":1,"username":42}]), "invalid"),
    ] {
        let (t, task) = fake_host(move |_| response(200, payload.clone())).await;
        assert_eq!(
            gl(&t, json!({"type":"resolveUser","login":"bot"}))
                .await
                .unwrap_err()
                .class,
            expected
        );
        task.abort();
    }
    let (t, task) =
        fake_host(|_| paged_response(json!([{"id":1,"username":"bot"}]), Some(2))).await;
    assert_eq!(
        gl(&t, json!({"type":"resolveUser","login":"bot"}))
            .await
            .unwrap_err()
            .class,
        "invalid"
    );
    task.abort();
    let (t, task) = fake_host(|_| {
        response(
            200,
            json!([{"id":1,"username":"bot-other"},{"id":2,"username":"BOT"}]),
        )
    })
    .await;
    assert_eq!(
        gl(&t, json!({"type":"resolveUser","login":"bot"}))
            .await
            .unwrap(),
        json!({"userId":"2","login":"BOT"})
    );
    task.abort();
}

#[tokio::test]
async fn forge_resolve_user_validates_input_before_http() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, task) = fake(provider, |_| panic!("invalid login reached HTTP")).await;
        for login in ["".to_owned(), "bot\n".into(), "x".repeat(257)] {
            let op = serde_json::from_value(json!({"type":"resolveUser","login":login})).unwrap();
            let result = match provider {
                GitProviderKind::Github => github::execute(&t, op).await,
                GitProviderKind::Gitlab => gitlab::execute(&t, op).await,
            };
            assert_eq!(result.unwrap_err().class, "invalid");
        }
        task.abort();
    }
    for op in [
        json!({"type":"resolveUser"}),
        json!({"type":"resolveUser","login":42}),
        json!({"type":"resolveUser","login":"bot","expectedRepositoryId":"7"}),
    ] {
        assert!(serde_json::from_value::<ProviderOperation>(op).is_err());
    }
}

#[tokio::test]
async fn forge_resolve_user_validates_numeric_ids_and_canonical_logins() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for user in [
            json!({"login":"bot","username":"bot"}),
            json!({"id":0,"login":"bot","username":"bot"}),
            json!({"id":"042","login":"bot","username":"bot"}),
            json!({"id":"","login":"bot","username":"bot"}),
            json!({"id":-1,"login":"bot","username":"bot"}),
            json!({"id":1.5,"login":"bot","username":"bot"}),
            json!({"id":"999999999999999999999","login":"bot","username":"bot"}),
            json!({"id":42}),
            json!({"id":42,"login":"","username":""}),
            json!({"id":42,"login":"bot\n","username":"bot\n"}),
            json!({"id":42,"login":"x".repeat(257),"username":"x".repeat(257)}),
        ] {
            let (t, task) = fake(provider, move |_| {
                response(
                    200,
                    if provider == GitProviderKind::Github {
                        user.clone()
                    } else {
                        json!([user.clone()])
                    },
                )
            })
            .await;
            assert_eq!(
                super::resolve_user(&t, "bot").await.unwrap_err().class,
                "invalid"
            );
            task.abort();
        }
    }
}

#[tokio::test]
async fn forge_resolve_user_preserves_http_errors_and_refuses_redirects() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        for (status, expected) in [
            (401, "unauthorized"),
            (403, "forbidden"),
            (404, "not_found"),
            (429, "rate_limited"),
        ] {
            let (t, task) = fake(provider, move |_| {
                response(status, json!({"message":"denied"}))
            })
            .await;
            let error = super::resolve_user(&t, "bot").await.unwrap_err();
            assert_eq!(error.class, expected);
            assert_eq!(error.http_status, Some(status));
            task.abort();
        }
        let (t, task) = fake(provider, |_| {
            Response::builder()
                .status(302)
                .header("location", "/should-not-follow")
                .body(Body::empty())
                .unwrap()
        })
        .await;
        let error = super::resolve_user(&t, "bot").await.unwrap_err();
        assert_eq!(error.class, "invalid");
        assert_eq!(error.http_status, Some(302));
        task.abort();
    }
}

#[tokio::test]
async fn forge_resolve_user_dispatch_redacts_credentials() {
    let (t, task) = fake_host(|event| {
        assert_eq!(
            event.uri,
            "/api/v4/users?username=bot-resolve-dispatch-secret"
        );
        response(
            200,
            json!([{"id":42,"username":"bot-resolve-dispatch-secret"}]),
        )
    })
    .await;
    let value = super::execute(
        GitProviderKind::Gitlab,
        t.base.origin().ascii_serialization().as_str(),
        "resolve-dispatch-secret".into(),
        None,
        GitAuthScheme::GitlabPrivateToken,
        5000,
        Instant::now(),
        ProviderOperation::ResolveUser {
            login: "bot-resolve-dispatch-secret".into(),
        },
        Vec::new(),
        None,
    )
    .await;
    assert_eq!(value["ok"], true);
    assert!(!value.to_string().contains("resolve-dispatch-secret"));
    task.abort();
}

fn zip_bytes(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
    use std::io::Write;
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, body, deflate) in entries {
        let method = if *deflate {
            zip::CompressionMethod::Deflated
        } else {
            zip::CompressionMethod::Stored
        };
        writer
            .start_file(
                *name,
                zip::write::SimpleFileOptions::default().compression_method(method),
            )
            .unwrap();
        writer.write_all(body).unwrap();
    }
    writer.finish().unwrap().into_inner()
}
fn unzip(bytes: &[u8]) -> std::collections::BTreeMap<String, Vec<u8>> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
    (0..archive.len())
        .map(|i| {
            let mut file = archive.by_index(i).unwrap();
            let mut body = Vec::new();
            file.read_to_end(&mut body).unwrap();
            (file.name().to_owned(), body)
        })
        .collect()
}
fn repack_bytes(sources: Vec<(&str, Vec<u8>)>, max_bytes: u64) -> super::artifacts::Repacked {
    use std::io::{Seek, Write};
    let sources = sources
        .into_iter()
        .map(|(name, bytes)| {
            let mut file = tempfile::tempfile().unwrap();
            file.write_all(&bytes).unwrap();
            file.rewind().unwrap();
            (
                super::artifacts::Source {
                    id: name.into(),
                    name: name.into(),
                    path: String::new(),
                },
                file,
            )
        })
        .collect();
    super::artifacts::repack(sources, max_bytes).unwrap()
}
fn read_all(mut file: std::fs::File) -> Vec<u8> {
    use std::io::Read;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).unwrap();
    bytes
}

#[test]
fn ci_artifact_repack_redacts_nested_traces_and_omits_opaque_content() {
    let secret = b"ci-artifact-secret-7f3a9c2e51";
    crate::redaction::register(secret).unwrap();
    let mut network = b"{\"headers\":{\"authorization\":\"Bearer ".to_vec();
    network.extend_from_slice(secret);
    network.extend_from_slice(b"\"}}");
    let trace = zip_bytes(&[
        ("trace.trace", b"{\"type\":\"before\"}", true),
        ("trace.network", &network, true),
    ]);
    let deepest = zip_bytes(&[("x.txt", b"x", true)]);
    let deep = zip_bytes(&[("d3.zip", &deepest, false)]);
    let mid = zip_bytes(&[("d2.zip", &deep, false)]);
    let mut log = b"token ".to_vec();
    log.extend_from_slice(secret);
    let outer = zip_bytes(&[
        ("results/error-context.md", &log, true),
        ("results/trace.zip", &trace, true),
        ("results/data.gz", b"\x1f\x8b\x08\x00rest", true),
        ("nest/mid.zip", &mid, false),
        ("../escape.txt", b"nope", true),
    ]);
    let repacked = repack_bytes(vec![("playwright-report", outer)], 10 << 20);
    assert_eq!(repacked.included.len(), 1);
    assert_eq!(repacked.omitted[0]["reason"], "partial");
    let bytes = read_all(repacked.file);
    assert_eq!(bytes.len() as u64, repacked.size);
    assert!(!bytes.windows(secret.len()).any(|w| w == secret));
    let files = unzip(&bytes);
    let context = &files["playwright-report/results/error-context.md"];
    assert!(!context.windows(secret.len()).any(|w| w == secret));
    // Other tests register secrets in the same global registry; only the marker is certain.
    assert!(context
        .windows(crate::redaction::REDACTED.len())
        .any(|w| w == crate::redaction::REDACTED));
    let nested = unzip(&files["playwright-report/results/trace.zip"]);
    assert_eq!(
        nested.keys().cloned().collect::<Vec<_>>(),
        ["trace.network", "trace.trace"]
    );
    assert!(!nested["trace.network"]
        .windows(secret.len())
        .any(|w| w == secret));
    assert!(!files.contains_key("playwright-report/results/data.gz"));
    let manifest = String::from_utf8(files["_unc-omitted.txt"].clone()).unwrap();
    assert!(
        manifest.contains("playwright-report/results/data.gz: compressed content not inspected")
    );
    assert!(manifest.contains("playwright-report/nest/mid.zip/d2.zip/d3.zip: nested archive depth"));
    assert!(manifest.contains("unsafe path"));
    assert!(!manifest.contains("escape"));
}

#[test]
fn ci_artifact_repack_bounds_output_size() {
    let noise = (0..400_000u32)
        .flat_map(|n| n.wrapping_mul(2_654_435_761).to_le_bytes())
        .collect::<Vec<_>>();
    let big = zip_bytes(&[("big.bin", &noise, false), ("small.txt", b"ok", true)]);
    let repacked = repack_bytes(vec![("report", big)], 400_000);
    assert!(repacked.size <= 400_000);
    let files = unzip(&read_all(repacked.file));
    assert!(files.contains_key("report/small.txt"));
    assert!(!files.contains_key("report/big.bin"));
    assert!(
        String::from_utf8_lossy(&files["_unc-omitted.txt"]).contains("report/big.bin: size budget")
    );

    let only_big = zip_bytes(&[("big.bin", &noise, false)]);
    let repacked = repack_bytes(vec![("report", only_big)], 400_000);
    assert!(repacked.included.is_empty());
    assert_eq!(repacked.omitted[0]["reason"], "too_large");
}

#[test]
fn ci_artifact_repack_bounds_members() {
    let names = (0..super::artifacts::MAX_MEMBERS + 2)
        .map(|n| format!("f{n}.txt"))
        .collect::<Vec<_>>();
    let entries = names
        .iter()
        .map(|n| (n.as_str(), b"x".as_slice(), false))
        .collect::<Vec<_>>();
    let repacked = repack_bytes(vec![("many", zip_bytes(&entries))], 100 << 20);
    let files = unzip(&read_all(repacked.file));
    assert_eq!(files.len(), super::artifacts::MAX_MEMBERS + 1);
    assert_eq!(
        String::from_utf8_lossy(&files["_unc-omitted.txt"])
            .matches("member limit")
            .count(),
        2
    );
}

#[tokio::test]
async fn github_ci_artifacts_list_reports_truncation_and_non_actions_checks() {
    let (t, task) = fake_forge(GitProviderKind::Github, |e| {
        if e.uri.ends_with("/check-runs/9") {
            return response(
                200,
                json!({"details_url":"https://github.com/o/r/actions/runs/77/job/2"}),
            );
        }
        if e.uri.ends_with("/check-runs/10") {
            return response(200, json!({"details_url":"https://ci.example/build/1"}));
        }
        assert!(e.uri.contains("/actions/runs/77/artifacts?"));
        let artifacts = (0..100)
            .map(
                |n| json!({"id":n+1,"name":format!("shard-{n}"),"size_in_bytes":10,"expired":n==0}),
            )
            .collect::<Vec<_>>();
        response(200, json!({"total_count":101,"artifacts":artifacts}))
    })
    .await;
    let listed = gh(
        &t,
        json!({"type":"listCiJobArtifacts","expectedRepositoryId":"17","id":"9"}),
    )
    .await
    .unwrap();
    assert_eq!(listed["scope"], "run:77");
    assert_eq!(listed["artifacts"].as_array().unwrap().len(), 100);
    assert_eq!(listed["totalCount"], 101);
    assert_eq!(listed["truncated"], true);
    assert_eq!(
        listed["artifacts"][0],
        json!({"id":"1","name":"shard-0","sizeBytes":10,"expired":true})
    );
    let other = gh(
        &t,
        json!({"type":"listCiJobArtifacts","expectedRepositoryId":"17","id":"10"}),
    )
    .await
    .unwrap();
    assert_eq!(
        other,
        json!({"scope":"check:10","artifacts":[],"totalCount":0,"truncated":false})
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_ci_artifacts_list_reads_job_archive() {
    let (t, task) = fake_forge(GitProviderKind::Gitlab, |e| {
        assert!(e.uri.ends_with("/jobs/99"));
        response(
            200,
            json!({"name":"e2e 1/2","artifacts_expire_at":"2001-01-01T00:00:00Z","artifacts":[
                {"file_type":"trace","size":5},{"file_type":"archive","size":2048}
            ]}),
        )
    })
    .await;
    assert_eq!(
        gl(
            &t,
            json!({"type":"listCiJobArtifacts","expectedRepositoryId":"17","id":"99"})
        )
        .await
        .unwrap(),
        json!({"scope":"job:99","artifacts":[{"id":"99","name":"e2e 1/2","sizeBytes":2048,"expired":true}],"totalCount":1,"truncated":false})
    );
    task.abort();
}

async fn capture_uploads() -> (
    String,
    Arc<Mutex<Vec<(String, Option<String>, Vec<u8>)>>>,
    tokio::task::JoinHandle<()>,
) {
    let uploads = Arc::new(Mutex::new(Vec::new()));
    let sink = uploads.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://{}/api/ci-artifact-upload/a?token=t",
        listener.local_addr().unwrap()
    );
    let router = Router::new().fallback(move |req: Request| {
        let sink = sink.clone();
        async move {
            let (parts, body) = req.into_parts();
            let header = |name: &str| {
                parts
                    .headers
                    .get(name)
                    .map(|v| v.to_str().unwrap().to_owned())
            };
            let bytes = to_bytes(body, 64 << 20).await.unwrap().to_vec();
            assert_eq!(header("content-length").unwrap(), bytes.len().to_string());
            sink.lock().unwrap().push((
                header("x-unc-filename").unwrap(),
                header("x-unc-mime-type"),
                bytes,
            ));
            response(201, json!({"sizeBytes":1}))
        }
    });
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (url, uploads, task)
}

#[tokio::test]
async fn github_ci_artifacts_upload_checks_run_membership_and_streams_zip() {
    let report = zip_bytes(&[("index.html", b"<html>failed</html>", true)]);
    let served = report.clone();
    let (t, task) = fake_forge(GitProviderKind::Github, move |e| {
        let path = e.uri.split('?').next().unwrap().to_owned();
        assert_eq!(e.auth.as_deref(), Some("Bearer runtime-secret"));
        match path.rsplit_once("/actions/artifacts/").map(|(_, rest)| rest) {
            Some("1") => response(200, json!({"name":"report","workflow_run":{"id":77},"expired":false,"size_in_bytes":10})),
            Some("2") => response(200, json!({"name":"foreign","workflow_run":{"id":78},"expired":false,"size_in_bytes":10})),
            Some("3") => response(200, json!({"name":"old","workflow_run":{"id":77},"expired":true,"size_in_bytes":10})),
            Some("4") => response(200, json!({"name":"huge","workflow_run":{"id":77},"expired":false,"size_in_bytes":1u64<<40})),
            Some("1/zip") => raw(200, served.clone()),
            other => panic!("unexpected {other:?}"),
        }
    })
    .await;
    let (url, uploads, upload_task) = capture_uploads().await;
    let result = gh(
        &t,
        json!({"type":"uploadCiArtifacts","expectedRepositoryId":"17","id":"9","scope":"run:77",
            "artifactIds":["1","2","3","4"],"uploadUrl":url,"filename":"ci-artifacts-run-77.zip","maxBytes":1048576}),
    )
    .await
    .unwrap();
    assert_eq!(result["included"], json!(["1"]));
    assert_eq!(
        result["omitted"],
        json!([
            {"id":"2","name":"foreign","reason":"download_failed"},
            {"id":"3","name":"old","reason":"expired"},
            {"id":"4","name":"huge","reason":"too_large"}
        ])
    );
    let uploads = uploads.lock().unwrap();
    assert_eq!(uploads.len(), 1);
    let (filename, mime, body) = &uploads[0];
    assert_eq!(filename, "ci-artifacts-run-77.zip");
    assert_eq!(mime.as_deref(), Some("application/zip"));
    assert_eq!(result["sizeBytes"], body.len());
    assert_eq!(
        unzip(body)["report/index.html"],
        b"<html>failed</html>".to_vec()
    );
    task.abort();
    upload_task.abort();
}

#[tokio::test]
async fn ci_artifacts_upload_skips_post_when_nothing_is_included_and_validates_input() {
    let (t, task) = fake_forge(GitProviderKind::Gitlab, |e| {
        if e.uri.ends_with("/jobs/99") {
            return response(200, json!({"name":"build"}));
        }
        assert!(e.uri.ends_with("/jobs/99/artifacts"));
        raw(404, "")
    })
    .await;
    let (url, uploads, upload_task) = capture_uploads().await;
    let op = |scope: &str, ids: Value, max: u64| {
        json!({"type":"uploadCiArtifacts","expectedRepositoryId":"17","id":"99","scope":scope,
            "artifactIds":ids,"uploadUrl":url,"filename":"ci-artifacts-build-99.zip","maxBytes":max})
    };
    assert_eq!(
        gl(&t, op("job:99", json!(["99"]), 1024)).await.unwrap(),
        json!({"sizeBytes":0,"included":[],"omitted":[{"id":"99","name":"build","reason":"download_failed"}]})
    );
    assert!(uploads.lock().unwrap().is_empty());
    for bad in [
        op("job:98", json!(["99"]), 1024),
        op("job:99", json!(["98"]), 1024),
        op("job:99", json!(["99"]), 0),
        op("job:99", json!([]), 1024),
    ] {
        assert_eq!(gl(&t, bad).await.unwrap_err().class, "invalid");
    }
    task.abort();
    upload_task.abort();
}

#[tokio::test]
async fn github_ci_artifacts_upload_fails_on_refused_credentials_and_omits_vanished_artifacts() {
    let (t, task) = fake_forge(GitProviderKind::Github, |e| {
        if e.uri.ends_with("/actions/artifacts/1") {
            return response(404, json!({"message":"Not Found"}));
        }
        response(
            403,
            json!({"message":"Resource not accessible by integration"}),
        )
    })
    .await;
    let (url, uploads, upload_task) = capture_uploads().await;
    let op = |ids: Value| {
        json!({"type":"uploadCiArtifacts","expectedRepositoryId":"17","id":"9","scope":"run:77",
            "artifactIds":ids,"uploadUrl":url,"filename":"a.zip","maxBytes":1024})
    };
    assert_eq!(
        gh(&t, op(json!(["1"]))).await.unwrap(),
        json!({"sizeBytes":0,"included":[],"omitted":[{"id":"1","name":"1","reason":"download_failed"}]})
    );
    assert_eq!(
        gh(&t, op(json!(["2"]))).await.unwrap_err().http_status,
        Some(403)
    );
    assert!(uploads.lock().unwrap().is_empty());
    task.abort();
    upload_task.abort();
}

async fn forge_items_op(t: &Transport, op: Value) -> Result<Value> {
    let op = serde_json::from_value(op).unwrap();
    match t.provider {
        GitProviderKind::Github => github::execute(t, op).await,
        GitProviderKind::Gitlab => gitlab::execute(t, op).await,
    }
}

fn item_list(kind: &str, state: &str, query: Option<&str>, page: u32) -> Value {
    let mut op = json!({"type":"listForgeItems","expectedRepositoryId":"17",
        "targetKind":kind,"state":state,"page":page});
    if let Some(query) = query {
        op["query"] = json!(query);
    }
    op
}

fn item_read(kind: &str, number: u64, conversation: bool, confidential: bool) -> Value {
    json!({"type":"readForgeItem","expectedRepositoryId":"17","targetKind":kind,
        "number":number,"includeConversation":conversation,"allowConfidential":confidential})
}

fn github_item(number: usize, title: &str, state: &str) -> Value {
    json!({"number":number,"title":title,"state":state,
        "user":{"id":42,"login":"octocat","type":"User"},"labels":[{"name":"bug"}],
        "body":"Parent body", "html_url":format!("https://github.com/o/r/issues/{number}"),
        "created_at":"2026-10-01T07:00:00Z","updated_at":"2026-10-01T08:00:00Z"})
}

fn gitlab_item(number: usize, state: &str, confidential: bool) -> Value {
    json!({"id":8000+number,"iid":number,"title":format!("Build {number}"),"state":state,
        "author":{"id":42,"username":"alice","name":"Alice","bot":false},"labels":["build"],
        "confidential":confidential,"description":null,
        "web_url":format!("https://forge.example/g/p/-/issues/{number}"),
        "created_at":"2026-10-01T07:00:00-01:00","updated_at":"2026-10-01T09:00:00Z"})
}

fn split_provider_uri(uri: &str) -> (&str, std::collections::HashMap<String, String>) {
    let (path, query) = uri.split_once('?').unwrap_or((uri, ""));
    (
        path,
        url::form_urlencoded::parse(query.as_bytes())
            .into_owned()
            .collect(),
    )
}

#[tokio::test]
async fn github_forge_item_lists_reject_wrong_kind_and_exact_lookup_honors_state() {
    let (t, task) = fake(GitProviderKind::Github, |event| {
        let (path, query) = split_provider_uri(&event.uri);
        assert_eq!(event.method, "GET");
        let mut pr_as_issue = github_item(2, "change", "open");
        pr_as_issue["pull_request"] = json!({"url":"https://api.github.com/repos/o/r/pulls/2"});
        match path {
            "/repos/o/r" => response(200, json!({"id":17})),
            "/repositories/17/issues" => {
                assert_eq!(query["state"], "open");
                assert_eq!(query["per_page"], "50");
                response(200, json!([github_item(1, "bug", "open"), pr_as_issue]))
            }
            "/repositories/17/issues/2" => response(200, pr_as_issue),
            "/repositories/17/issues/3" => response(200, github_item(3, "fixed", "closed")),
            "/repositories/17/pulls/2" => {
                let mut pr = github_item(2, "change", "closed");
                pr["merged_at"] = json!("2026-10-01T08:00:00Z");
                response(200, pr)
            }
            _ => panic!("unexpected endpoint {path}"),
        }
    })
    .await;

    let out = forge_items_op(&t, item_list("issue", "open", None, 1))
        .await
        .unwrap();
    assert_eq!(out["items"].as_array().unwrap().len(), 1);
    assert_eq!(out["items"][0]["number"], 1);
    assert_eq!(
        out["items"][0]["author"],
        json!({"id":"42","login":"octocat","bot":false})
    );
    assert_eq!(out["items"][0]["labels"], json!(["bug"]));
    assert!(out.get("nextPage").is_none());
    for query in ["#2", "3"] {
        let out = forge_items_op(&t, item_list("issue", "open", Some(query), 1))
            .await
            .unwrap();
        assert_eq!(out, json!({"items":[]}));
    }
    let out = forge_items_op(&t, item_list("pr", "closed", Some("#2"), 1))
        .await
        .unwrap();
    assert_eq!(out["items"][0]["state"], "merged");
    let error = forge_items_op(&t, item_read("issue", 2, true, false))
        .await
        .unwrap_err();
    assert_eq!((error.class, error.http_status), ("not_found", None));
    task.abort();
}

#[tokio::test]
async fn deleted_github_issue_is_absent_for_exact_search_and_read() {
    let (t, task) = fake(GitProviderKind::Github, |event| match event.uri.as_str() {
        "/repos/o/r" => response(200, json!({"id":17})),
        "/repositories/17/issues/123" => response(410, json!({"message":"Gone"})),
        path => panic!("unexpected endpoint {path}"),
    })
    .await;

    let list = forge_items_op(&t, item_list("issue", "all", Some("#123"), 1))
        .await
        .unwrap();
    assert_eq!(list, json!({"items":[]}));

    let read = forge_items_op(&t, item_read("issue", 123, true, false))
        .await
        .unwrap_err();
    assert_eq!(read.class, "not_found");
    assert_eq!(read.message, "forge item not found");
    assert_eq!(read.http_status, None);
    assert!(read.diagnostic.is_none());
    task.abort();
}

#[tokio::test]
async fn github_forge_item_substring_pages_are_lossless_and_bounded() {
    let pages = Arc::new(Mutex::new(Vec::new()));
    let captured = pages.clone();
    let (t, task) = fake(GitProviderKind::Github, move |event| {
        let (path, query) = split_provider_uri(&event.uri);
        match path {
            "/repos/o/r" => response(200, json!({"id":17})),
            "/repositories/17/issues" => {
                assert_eq!(query["per_page"], "50");
                assert_eq!(query["state"], "all");
                assert!(!query.contains_key("search"));
                let page: usize = query["page"].parse().unwrap();
                captured.lock().unwrap().push(page);
                let title = if matches!(page, 12 | 13 | 100) {
                    "CI BuIlD"
                } else {
                    "Other"
                };
                let size = if page == 13 { 10 } else { 50 };
                response(
                    200,
                    json!((0..size)
                        .map(|i| github_item(page * 50 + i, title, "open"))
                        .collect::<Vec<_>>()),
                )
            }
            _ => panic!("unexpected endpoint {path}"),
        }
    })
    .await;

    let empty = forge_items_op(&t, item_list("issue", "all", Some("BUILD"), 1))
        .await
        .unwrap();
    assert_eq!(empty, json!({"items":[],"nextPage":11}));
    let first = forge_items_op(&t, item_list("issue", "all", Some("BUILD"), 11))
        .await
        .unwrap();
    assert_eq!(first["items"].as_array().unwrap().len(), 50);
    assert_eq!(first["nextPage"], 13);
    let next = forge_items_op(&t, item_list("issue", "all", Some("BUILD"), 13))
        .await
        .unwrap();
    assert!(next.get("nextPage").is_none(), "short page is exhausted");
    let nums = first["items"]
        .as_array()
        .unwrap()
        .iter()
        .chain(next["items"].as_array().unwrap())
        .map(|item| item["number"].as_u64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(nums, (600..660).collect::<Vec<_>>());
    let last = forge_items_op(&t, item_list("issue", "all", Some("build"), 99))
        .await
        .unwrap();
    assert_eq!(last["items"].as_array().unwrap().len(), 50);
    assert!(last.get("nextPage").is_none(), "page 100 is exhausted");
    assert_eq!(
        *pages.lock().unwrap(),
        (1..=13).chain([99, 100]).collect::<Vec<_>>()
    );
    task.abort();
}

#[tokio::test]
async fn gitlab_forge_item_list_filters_confidential_and_scans_closed_merge_requests() {
    let (t, task) = fake(GitProviderKind::Gitlab, |event| {
        let (path, query) = split_provider_uri(&event.uri);
        match path {
            "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
            "/api/v4/projects/17/issues" => {
                assert_eq!(query["confidential"], "false");
                assert_eq!(query["state"], "opened");
                assert_eq!(query["search"], "build & ship");
                response(
                    200,
                    json!([
                        gitlab_item(1, "locked", false),
                        gitlab_item(2, "opened", true)
                    ]),
                )
            }
            "/api/v4/projects/17/issues/2" => response(200, gitlab_item(2, "opened", true)),
            "/api/v4/projects/17/merge_requests" => {
                assert_eq!(query["state"], "all");
                assert_eq!(query["search"], "build");
                assert_eq!(query["per_page"], "50");
                let page: usize = query["page"].parse().unwrap();
                let items = (0..50)
                    .map(|i| {
                        let state = match (page, i % 2) {
                            (1, _) => "opened",
                            (_, 0) => "closed",
                            _ => "merged",
                        };
                        gitlab_item(page * 50 + i, state, false)
                    })
                    .collect::<Vec<_>>();
                response(200, json!(items))
            }
            "/api/v4/projects/17/merge_requests/3" => {
                response(200, gitlab_item(3, "merged", false))
            }
            "/api/v4/projects/17/merge_requests/4" => {
                response(200, gitlab_item(4, "opened", false))
            }
            _ => panic!("unexpected endpoint {path}"),
        }
    })
    .await;

    let out = forge_items_op(&t, item_list("issue", "open", Some("build & ship"), 1))
        .await
        .unwrap();
    assert_eq!(out["items"].as_array().unwrap().len(), 1);
    assert_eq!(out["items"][0]["state"], "open");
    assert_eq!(
        out["items"][0]["author"],
        json!({"id":"42","login":"alice","name":"Alice","bot":false})
    );
    let out = forge_items_op(&t, item_list("issue", "all", Some("2"), 1))
        .await
        .unwrap();
    assert_eq!(out, json!({"items":[]}));
    for page in [1, 3] {
        let out = forge_items_op(&t, item_list("pr", "closed", Some("build"), page))
            .await
            .unwrap();
        let items = out["items"].as_array().unwrap();
        assert_eq!(items.len(), 50);
        assert_eq!(items[0]["state"], "closed");
        assert_eq!(items[1]["state"], "merged");
        assert_eq!(out["nextPage"], if page == 1 { 3 } else { 4 });
        assert_eq!(items[0]["number"], if page == 1 { 100 } else { 150 });
    }
    let out = forge_items_op(&t, item_list("pr", "closed", Some("3"), 1))
        .await
        .unwrap();
    assert_eq!(out["items"][0]["state"], "merged");
    assert_eq!(out["items"][0]["number"], 3);
    let out = forge_items_op(&t, item_list("pr", "closed", Some("4"), 1))
        .await
        .unwrap();
    assert_eq!(out, json!({"items":[]}));
    task.abort();
}

#[tokio::test]
async fn gitlab_forge_item_read_flattens_public_discussions_and_rechecks_parent() {
    let parents = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = parents.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
        let (path, query) = split_provider_uri(&event.uri);
        match path {
            "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
            "/api/v4/projects/17/merge_requests/7" => {
                seen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                response(200, gitlab_item(7, "locked", false))
            }
            "/api/v4/projects/17/merge_requests/7/discussions" => {
                let note = |id, kind, body, created_at| json!({
                    "id":id,"type":kind,"body":body,"created_at":created_at,
                    "author":{"id":42,"username":"alice","name":"Alice","bot":false},
                    "noteable_type":"MergeRequest","noteable_id":8007,
                    "project_id":17,"noteable_iid":7,"system":false,
                    "resolvable":!matches!(kind, Value::Null),"confidential":false,"internal":false,
                });
                let standalone = note(19, Value::Null, "standalone", "2026-10-01T08:00:00Z");
                let mut diff = note(20, json!("DiffNote"), "deleted line", "2026-10-01T08:02:00Z");
                diff["position"] = json!({"position_type":"text","new_path":"after.rs","old_path":"before.rs","new_line":null,"old_line":7});
                let reply = note(21, json!("DiscussionNote"), "thread reply", "2026-10-01T08:03:00+00:00");
                let mut restricted = Vec::new();
                for (i, flag) in ["system", "internal", "confidential"].into_iter().enumerate() {
                    let mut item = note(22+i, json!("DiscussionNote"), "restricted", "2026-10-01T08:03:00Z");
                    item[flag] = json!(true);
                    restricted.push(item);
                }
                assert_eq!(query["per_page"], "100");
                match query["page"].as_str() {
                    "1" => {
                        let mut response = response(200, json!([
                            {"id":"standalone","individual_note":true,"notes":[standalone]},
                            {"id":"thread","individual_note":false,"notes":[diff,reply,restricted[0],restricted[1],restricted[2]]},
                        ]));
                        response.headers_mut().insert("x-next-page", "2".parse().unwrap());
                        response
                    }
                    "2" => {
                        let mut ghost = note(27, Value::Null, "ghost note", "2026-10-01T08:01:00Z");
                        ghost["author"] = json!({"id":1,"username":"ghost","name":"Ghost User"});
                        response(200, json!([
                            {"id":"standalone","individual_note":true,"notes":[standalone]},
                            {"id":"other","individual_note":true,"notes":[ghost]},
                        ]))
                    }
                    _ => panic!("unexpected discussions page"),
                }
            }
            _ => panic!("unexpected endpoint {path}"),
        }
    }).await;

    let out = forge_items_op(&t, item_read("pr", 7, true, false))
        .await
        .unwrap();
    assert_eq!(parents.load(std::sync::atomic::Ordering::Relaxed), 2);
    assert_eq!(out["item"]["createdAt"], "2026-10-01T08:00:00Z");
    assert_eq!(out["item"]["body"], "");
    let conversation = out["conversation"].as_array().unwrap();
    assert_eq!(
        conversation
            .iter()
            .map(|note| note["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["19", "27", "20", "21"]
    );
    assert_eq!(
        conversation[1]["author"],
        json!({"login":"ghost","name":"Ghost User","bot":false})
    );
    assert_eq!(conversation[2]["kind"], "review_comment");
    assert_eq!(conversation[2]["path"], "before.rs");
    assert_eq!(conversation[2]["line"], 7);
    assert_eq!(conversation[3]["kind"], "comment");
    assert_eq!(out["truncated"], false);
    task.abort();
}

#[tokio::test]
async fn gitlab_forge_item_confidential_is_not_found_until_explicitly_allowed() {
    for (initial_confidential, allow) in [(true, false), (false, false), (false, true)] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let (t, task) = fake(GitProviderKind::Gitlab, move |event| {
            let (path, _) = split_provider_uri(&event.uri);
            let mut events = captured.lock().unwrap();
            events.push(path.to_owned());
            match path {
                "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
                "/api/v4/projects/17/issues/7" => response(200, gitlab_item(7, "opened",
                    initial_confidential || events.len() > 2)),
                "/api/v4/projects/17/issues/7/discussions" => {
                    assert!(!initial_confidential);
                    response(200, json!([{"id":"discussion","individual_note":true,"notes":[
                        {"id":7,"body":"Fetched while public","created_at":"2026-10-01T08:00:00Z","system":false}
                    ]}]))
                }
                _ => panic!("unexpected endpoint {path}"),
            }
        }).await;
        let result = forge_items_op(&t, item_read("issue", 7, true, allow)).await;
        if allow {
            let result = result.unwrap();
            assert_eq!(result["item"]["confidential"], true);
            assert_eq!(result["conversation"][0]["body"], "Fetched while public");
        } else {
            let error = result.unwrap_err();
            assert_eq!(error.class, "not_found");
            assert_eq!(error.message, "forge item not found");
            assert_eq!(error.http_status, None);
            assert!(error.diagnostic.is_none());
        }
        assert_eq!(
            events.lock().unwrap().len(),
            if initial_confidential { 2 } else { 4 }
        );
        task.abort();
    }
}

#[tokio::test]
async fn github_forge_pr_read_merges_conversation_sources_and_pages_oldest_first() {
    let (t, task) = fake(GitProviderKind::Github, |event| {
        let (path, query) = split_provider_uri(&event.uri);
        let user = json!({"id":42,"login":"ci[bot]","type":"Bot"});
        match path {
            "/repos/o/r" => response(200, json!({"id":17})),
            "/repositories/17/pulls/7" => {
                let mut pr = github_item(7, "Fix", "closed");
                pr["merged"] = json!(true);
                response(200, pr)
            }
            "/repositories/17/issues/7/comments" => match query["page"].as_str() {
                "1" => {
                    let mut response = response(200, json!([
                        {"id":1,"body":"Issue comment","user":user,"created_at":"2026-10-01T08:00:00.009Z"},
                    ]));
                    response.headers_mut().insert("link",
                        r#"<https://api.github.com/repositories/17/issues/7/comments?per_page=100&page=2>; rel="next""#.parse().unwrap());
                    response
                }
                "2" => response(200, json!([
                    {"id":2,"body":"Later comment","user":null,"created_at":"2026-10-01T08:01:00Z"},
                ])),
                _ => panic!("unexpected comment page"),
            },
            "/repositories/17/pulls/7/reviews" => response(200, json!([
                {"id":1,"body":"Review body","user":user,"submitted_at":"2026-10-01T08:00:00Z"},
                {"id":3,"body":"Pending","user":user,"state":"PENDING"},
            ])),
            "/repositories/17/pulls/7/comments" => response(200, json!([
                {"id":1,"body":"Line comment","path":"src/lib.rs","line":19,"user":user,"created_at":"2026-10-01T08:00:00.1Z"},
            ])),
            _ => panic!("unexpected endpoint {path}"),
        }
    }).await;

    let out = forge_items_op(&t, item_read("pr", 7, true, false))
        .await
        .unwrap();
    assert_eq!(out["item"]["state"], "merged");
    let conversation = out["conversation"].as_array().unwrap();
    assert_eq!(
        conversation
            .iter()
            .map(|entry| entry["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["review", "comment", "review_comment", "comment"]
    );
    assert_eq!(
        conversation[0]["author"],
        json!({"id":"42","login":"ci[bot]","bot":true})
    );
    assert_eq!(conversation[2]["path"], "src/lib.rs");
    assert_eq!(conversation[2]["line"], 19);
    assert_eq!(
        conversation[3]["author"],
        json!({"login":"ghost","bot":false})
    );
    assert_eq!(out["truncated"], false);
    let without = forge_items_op(&t, item_read("pr", 7, false, false))
        .await
        .unwrap();
    assert!(without.get("conversation").is_none());
    task.abort();
}

#[tokio::test]
async fn forge_item_read_enforces_body_aggregate_text_and_entry_caps() {
    for large in [false, true] {
        let (t, task) = fake(GitProviderKind::Github, move |event| {
            let (path, query) = split_provider_uri(&event.uri);
            let body = || if large { format!("x{}", "é".repeat(32_768)) } else { "Hello".into() };
            match path {
                "/repos/o/r" => response(200, json!({"id":17})),
                "/repositories/17/issues/7" => {
                    let mut parent = github_item(7, "Parent", "open");
                    parent["body"] = json!(body());
                    response(200, parent)
                }
                "/repositories/17/issues/7/comments" => {
                    let page = query["page"].parse::<usize>().unwrap();
                    assert!(if large { page == 1 } else { page <= 20 });
                    let count = if large { 20 } else { 100 };
                    response(200, json!((0..count).map(|i| json!({
                        "id":page*100+i,"body":body(),"created_at":"2026-10-01T08:00:00Z","user":null,
                    })).collect::<Vec<_>>()))
                }
                _ => panic!("unexpected endpoint {path}"),
            }
        }).await;
        let out = forge_items_op(&t, item_read("issue", 7, true, false))
            .await
            .unwrap();
        assert_eq!(out["truncated"], true);
        let entries = out["conversation"].as_array().unwrap();
        if large {
            let body_size = |value: &Value| value["body"].as_str().unwrap().len();
            assert_eq!(body_size(&out["item"]), 65_535);
            assert_eq!(body_size(&entries[0]), 65_535);
            assert!(
                entries.iter().map(body_size).sum::<usize>() + body_size(&out["item"])
                    <= 1024 * 1024
            );
            assert!(!entries.is_empty() && entries.len() < 20);
        } else {
            assert_eq!(entries.len(), 2000);
        }
        task.abort();
    }
}

#[tokio::test]
async fn invalid_forge_item_requests_never_call_item_endpoints() {
    let (t, task) = fake(GitProviderKind::Github, |event| {
        assert_eq!(event.uri, "/repos/o/r");
        response(200, json!({"id":18}))
    })
    .await;
    for (op, class) in [
        (item_list("issue", "open", None, 0), "invalid"),
        (item_list("issue", "open", None, 101), "invalid"),
        (
            item_list("issue", "open", Some(&"x".repeat(257)), 1),
            "invalid",
        ),
        (item_read("issue", 0, true, false), "invalid"),
        (
            item_read("issue", 1, true, false),
            "repository_identity_mismatch",
        ),
    ] {
        assert_eq!(forge_items_op(&t, op).await.unwrap_err().class, class);
    }
    task.abort();
}

#[test]
fn forge_item_result_still_honors_caps_after_redaction_expands_text() {
    let redactor = crate::redaction::Redactor::default().with_min_secret_bytes(1);
    redactor.register(b"~").unwrap();
    let mut result = json!({"ok":true,"value":{
        "item":{"targetKind":"issue","body":"~.".repeat(7_000)},
        "conversation":(0..20).map(|_| json!({"body":"~.".repeat(7_000)})).collect::<Vec<_>>(),
        "truncated":false,
    }});
    crate::redaction_policy::redact_provider_result(&redactor, &mut result);
    let value = &result["value"];
    let body_len = |entry: &Value| {
        let body = entry["body"].as_str().unwrap();
        assert!(!body.contains('~'));
        assert!(body.len() <= 64 * 1024);
        body.len()
    };
    let entries = value["conversation"].as_array().unwrap();
    assert!(!entries.is_empty() && entries.len() < 20);
    assert!(body_len(&value["item"]) + entries.iter().map(body_len).sum::<usize>() <= 1024 * 1024);
    assert_eq!(value["truncated"], true);
}

fn github_pat_repo(visibility: &str) -> Value {
    json!({
        "id":17, "full_name":"O/R", "html_url":"https://github.com/O/R",
        "visibility":visibility, "private":visibility != "public",
        "archived":false, "disabled":false, "permissions":{"push":true}
    })
}

fn with_header(
    mut response: Response<Body>,
    name: &'static str,
    value: &'static str,
) -> Response<Body> {
    response.headers_mut().insert(name, value.parse().unwrap());
    response
}

#[tokio::test]
async fn git_pat_github_proves_private_and_internal_with_one_token() {
    for visibility in ["private", "internal"] {
        let (t, task) = fake_with_token(
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            "ghp_example-pat",
            move |event| {
                assert_eq!(event.method, "GET");
                assert_eq!(event.auth.as_deref(), Some("Bearer ghp_example-pat"));
                match event.uri.as_str() {
                    "/user" => with_header(
                        response(200, json!({"id":42,"login":"writer","email":null})),
                        "github-authentication-token-expiration",
                        "2999-01-02 03:04:05 UTC",
                    ),
                    "/repos/o/r" => with_header(
                        response(200, github_pat_repo(visibility)),
                        "x-oauth-scopes",
                        "user, repo",
                    ),
                    other => panic!("unexpected {other}"),
                }
            },
        )
        .await;
        assert_eq!(
            gh(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            json!({"gitProvider":"github","repoId":"17","repoUrl":"https://github.com/O/R",
                "owner":{"userId":"42","login":"writer","email":null},"expiresAt":"2999-01-02T03:04:05Z",
                "membershipExpiresAt":null}),
        );
        task.abort();
    }
}

fn observed_denial(
    denial: impl Into<Value>,
    provider: &str,
    repo_url: &str,
    repo_id: &str,
) -> Value {
    let denial = denial.into();
    let mut value = if denial.is_string() {
        json!({"denied":denial})
    } else {
        denial
    };
    value["repositoryObservation"] =
        json!({"gitProvider":provider,"repoUrl":repo_url,"repoId":repo_id});
    value
}

#[tokio::test]
async fn git_pat_github_requires_exact_identity_scope_visibility_and_live_repo() {
    let tests = [
        ("/id", json!(18), "repo", "repository_identity_mismatch"),
        ("/id", json!("017"), "repo", "unverified"),
        (
            "/full_name",
            json!("other/R"),
            "repo",
            "repository_identity_mismatch",
        ),
        (
            "/html_url",
            json!("https://github.com/O/replacement"),
            "repo",
            "repository_identity_mismatch",
        ),
        (
            "/html_url",
            json!("https://github.com:444/O/R"),
            "repo",
            "unverified",
        ),
        ("/permissions/push", json!(false), "repo", "write_denied"),
        ("/permissions/push", Value::Null, "repo", "unverified"),
        ("/archived", json!(true), "repo", "write_denied"),
        ("/archived", Value::Null, "repo", "unverified"),
        ("/disabled", json!(true), "repo", "write_denied"),
        ("/disabled", Value::Null, "repo", "unverified"),
        ("/visibility", Value::Null, "repo", "unverified"),
        ("/visibility", json!("public"), "repo", "unverified"),
        ("/private", json!(false), "repo", "unverified"),
        (
            "/private",
            json!(true),
            "public_repo, repo:status",
            "write_denied",
        ),
    ];
    for (path, value, scopes, denied) in tests {
        let (t, task) = fake_with_token(
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            "ghp_example-pat",
            move |event| match event.uri.as_str() {
                "/user" => response(200, json!({"id":42,"login":"writer"})),
                "/repos/o/r" => {
                    let mut repo = github_pat_repo("private");
                    *repo.pointer_mut(path).unwrap() = value.clone();
                    with_header(response(200, repo), "x-oauth-scopes", scopes)
                }
                other => panic!("unexpected {other}"),
            },
        )
        .await;
        assert_eq!(
            gh(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            match path {
                "/id" if denied == "repository_identity_mismatch" =>
                    observed_denial(denied, "github", "https://github.com/O/R", "18"),
                "/id" | "/full_name" | "/html_url" => json!({"denied":denied}),
                _ => observed_denial(denied, "github", "https://github.com/O/R", "17"),
            },
            "{path}",
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_github_separates_token_expiry_from_observed_identity() {
    let (t, server) = fake_with_token(
        GitProviderKind::Github,
        GitAuthScheme::GithubToken,
        "ghp_example-pat",
        |event| match event.uri.as_str() {
            "/user" => response(200, json!({"id":42,"login":"writer"})),
            "/repos/o/r" => {
                let mut repo = github_pat_repo("private");
                repo["id"] = json!(18);
                with_header(
                    response(200, repo),
                    "github-authentication-token-expiration",
                    "2000-01-01T00:00:00Z",
                )
            }
            other => panic!("unexpected {other}"),
        },
    )
    .await;
    assert_eq!(
        gh(
            &t,
            json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
        )
        .await
        .unwrap(),
        observed_denial(
            "credential_rejected",
            "github",
            "https://github.com/O/R",
            "18"
        ),
    );
    server.abort();
}

#[tokio::test]
async fn git_pat_github_public_gate_is_off_by_default_and_id_bound_when_exercised() {
    use super::pat::{self, Denial};
    for (scopes, status, expected) in [
        ("repo, read:org", 204, None),
        ("repo, read:org", 403, Some(Denial::PublicWriteUnverified)),
        ("repo, read:org", 404, Some(Denial::PublicWriteUnverified)),
        ("repo, read:org", 429, Some(Denial::Transient)),
        ("repo, read:org", 503, Some(Denial::Transient)),
        ("repo", 204, Some(Denial::PublicWriteUnverified)),
        ("public_repo", 204, Some(Denial::PublicWriteUnverified)),
    ] {
        let checks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls = checks.clone();
        let (t, task) = fake_with_token(
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            "ghp_example-pat",
            move |event| {
                assert_eq!(event.method, "GET");
                assert_eq!(event.auth.as_deref(), Some("Bearer ghp_example-pat"));
                match event.uri.as_str() {
                    "/user" => response(200, json!({"id":42,"login":"writer"})),
                    "/repos/o/r" => with_header(
                        response(200, github_pat_repo("public")),
                        "x-oauth-scopes",
                        scopes,
                    ),
                    "/repositories/17/collaborators/writer" => {
                        calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        raw(status, "")
                    }
                    other => panic!("unexpected {other}"),
                }
            },
        )
        .await;
        // The ordinary handler never uses a mock's positive public reply.
        assert_eq!(
            gh(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            observed_denial(
                "public_write_unverified",
                "github",
                "https://github.com/O/R",
                "17"
            ),
        );
        assert_eq!(checks.load(std::sync::atomic::Ordering::Relaxed), 0);
        let exercised = pat::github(&t, Some("17"), true, &mut None).await;
        if let Some(denied) = expected {
            assert_eq!(exercised.unwrap_err(), denied);
        } else {
            assert_eq!(exercised.unwrap()["repoId"], "17");
        }
        assert_eq!(
            checks.load(std::sync::atomic::Ordering::Relaxed),
            usize::from(scopes == "repo, read:org")
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_github_fine_grained_does_not_make_requests() {
    let (t, task) = fake_with_token(
        GitProviderKind::Github,
        GitAuthScheme::GithubToken,
        "github_pat_example",
        |_| panic!("unsupported PAT must not contact GitHub"),
    )
    .await;
    assert_eq!(
        gh(&t, json!({"type":"verifyGitPatRepository"}))
            .await
            .unwrap(),
        json!({"denied":"unverified"}),
    );
    task.abort();
}

#[tokio::test]
async fn git_pat_github_public_with_missing_scope_or_role_cannot_keep_prior_proof() {
    for (visibility, push, scopes, denied) in [
        ("public", None, Some("repo"), "public_write_unverified"),
        ("public", Some(true), None, "public_write_unverified"),
        ("public", None, None, "public_write_unverified"),
        ("public", Some(false), None, "write_denied"),
        ("private", None, Some("repo"), "unverified"),
        ("private", Some(true), None, "unverified"),
        ("unknown", None, None, "unverified"),
    ] {
        let (t, task) = fake_with_token(
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            "ghp_example-pat",
            move |event| match event.uri.as_str() {
                "/user" => response(200, json!({"id":42,"login":"writer"})),
                "/repos/o/r" => {
                    let mut repo = github_pat_repo(visibility);
                    if let Some(push) = push {
                        repo["permissions"]["push"] = json!(push);
                    } else {
                        repo.as_object_mut().unwrap().remove("permissions");
                    }
                    let reply = response(200, repo);
                    match scopes {
                        Some(value) => with_header(reply, "x-oauth-scopes", value),
                        None => reply,
                    }
                }
                other => panic!("unexpected {other}"),
            },
        )
        .await;
        assert_eq!(
            gh(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            observed_denial(denied, "github", "https://github.com/O/R", "17")
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_statuses_ignore_diagnostics_and_never_follow_redirects() {
    use tracing::instrument::WithSubscriber;
    #[derive(Clone)]
    struct Capture(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Capture {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    const SENTINEL: &str = "sensitive-forge-response-sentinel";
    let runs = [
        (
            301,
            Some(("location", "/sensitive-forge-response-sentinel")),
            "repository_identity_mismatch",
        ),
        (
            308,
            Some(("location", "/sensitive-forge-response-sentinel")),
            "repository_identity_mismatch",
        ),
        (
            403,
            Some((
                "x-github-sso",
                "required; url=https://github.com/sensitive-forge-response-sentinel",
            )),
            "write_denied",
        ),
        (
            403,
            Some(("x-github-sso", "partial-results; organizations=17")),
            "unverified",
        ),
        (403, Some(("retry-after", "5")), "transient"),
        (403, Some(("x-ratelimit-remaining", "0")), "transient"),
        (403, None, "unverified"),
        (404, None, "unverified"),
        (401, None, "credential_rejected"),
        (429, None, "transient"),
        (503, None, "transient"),
        (200, None, "unverified"),
    ];
    let output = Capture(Arc::new(Mutex::new(Vec::new())));
    let log_output = output.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_max_level(tracing::Level::WARN)
        .with_writer(move || log_output.clone())
        .finish();
    async {
        tracing::warn!("capture-worked");
        for (status, header, denied) in runs {
            let (t, task) = fake_with_token(
                GitProviderKind::Github,
                GitAuthScheme::GithubToken,
                "ghp_example-pat",
                move |event| match event.uri.as_str() {
                    "/user" => response(200, json!({"id":42,"login":"writer"})),
                    "/repos/o/r" => {
                        let body = response(status, json!({"message": SENTINEL}));
                        header.map_or_else(
                            || response(status, json!({"message": SENTINEL})),
                            |(name, val)| with_header(body, name, val),
                        )
                    }
                    other => panic!("unexpected {other}"),
                },
            )
            .await;
            let value = gh(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"}),
            )
            .await
            .unwrap();
            assert_eq!(value, json!({"denied":denied}));
            assert!(!value.to_string().contains(SENTINEL));
            task.abort();
        }
    }
    .with_subscriber(subscriber)
    .await;
    let bytes = output.0.lock().unwrap();
    let logs = std::str::from_utf8(&bytes).unwrap();
    assert!(logs.contains("capture-worked"));
    assert!(!logs.contains(SENTINEL), "{logs}");
}

#[tokio::test]
async fn git_pat_http_refusal_sends_no_authenticated_request() {
    let requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls = requests.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |_| {
        calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        response(200, json!({"id":42,"username":"writer","bot":false}))
    })
    .await;
    let op = ProviderOperation::VerifyGitPatRepository {
        bot: None,
        expected_repository_id: None,
    };
    let value = super::execute(
        GitProviderKind::Gitlab,
        t.repository_url.as_str(),
        "http-pat".into(),
        None,
        GitAuthScheme::GitlabPrivateToken,
        30000,
        Instant::now(),
        op,
        vec![],
        None,
    )
    .await;
    assert_eq!(value, json!({"ok":true,"value":{"denied":"unverified"}}));
    assert_eq!(
        gl(&t, json!({"type":"verifyGitPatRepository"}))
            .await
            .unwrap(),
        json!({"denied":"unverified"})
    );
    assert_eq!(requests.load(std::sync::atomic::Ordering::Relaxed), 0);
    task.abort();
}

#[test]
fn git_pat_strict_wire_rejects_null_invalid_ids_and_extra_fields() {
    for op in [
        json!({"type":"verifyGitPatRepository","expectedRepositoryId":null}),
        json!({"type":"verifyGitPatRepository","expectedRepositoryId":17}),
        json!({"type":"verifyGitPatRepository","expectedRepositoryId":"017"}),
        json!({"type":"verifyGitPatRepository","expectedRepositoryId":"-17"}),
        json!({"type":"verifyGitPatRepository","expectedRepositoryId":"123456789012345678901"}),
        json!({"type":"verifyGitPatRepository","unexpected":true}),
    ] {
        assert!(
            serde_json::from_value::<ProviderOperation>(op.clone()).is_err(),
            "{op}"
        );
    }
}

fn gitlab_pat_responses() -> Value {
    let direct = json!({"id":42,"access_level":30,"state":"active",
        "created_at":"2020-01-01T12:00:00Z","expires_at":null});
    json!({
        "user":{"id":42,"username":"writer","bot":false},
        "token":{"user_id":42,"active":true,"revoked":false,"scopes":["api"],"expires_at":"2999-01-02"},
        "repo":{"id":17,"web_url":"https://forge.example:444/g/p","path_with_namespace":"g/p",
            "archived":false,"repository_access_level":"private",
            "namespace":{"id":2,"kind":"group","full_path":"g","parent_id":null}},
        "membership":direct.clone(),
        "direct":direct,
    })
}

fn gitlab_pat_inherited_responses() -> Value {
    let mut responses = gitlab_pat_responses();
    responses["requestPath"] = json!("g/sub/p");
    responses["repo"]["web_url"] = json!("https://forge.example:444/g/sub/p");
    responses["repo"]["path_with_namespace"] = json!("g/sub/p");
    responses["repo"]["namespace"] =
        json!({"id":3,"kind":"group","full_path":"g/sub","parent_id":2});
    responses["parent"] = json!({"id":2,"full_path":"g","parent_id":null});
    responses["parentMember"] = responses["direct"].clone();
    responses["parentMember"]["created_at"] = json!("2021-01-01T12:00:00Z");
    responses["parentMember"]["expires_at"] = json!("2998-12-01");
    responses["parentMember"]["membership_state"] = json!("active");
    // The reported effective role can be grafted onto this permanent Reporter row.
    responses["direct"]["access_level"] = json!(20);
    responses
}

async fn fake_gitlab_pat(proof: Value) -> (Transport, tokio::task::JoinHandle<()>) {
    let path = proof["requestPath"].as_str().unwrap_or("g/p").to_owned();
    let route = format!("projects/{}", super::transport::segment(&path).unwrap());
    let repo_path = format!("/api/v4/{route}");
    let seen = std::sync::Mutex::new(std::collections::BTreeSet::new());
    let (mut t, task) = fake(GitProviderKind::Gitlab, move |event| {
        assert_eq!(event.method, "GET");
        assert_eq!(event.private_token.as_deref(), Some("runtime-secret"));
        assert!(event.authorization.is_none());
        let field = match event.uri.as_str() {
            "/api/v4/user" => "user",
            "/api/v4/personal_access_tokens/self" => "token",
            "/api/v4/projects/17/members/all/42" => "membership",
            "/api/v4/projects/17/members/42" => "direct",
            "/api/v4/groups/2?with_projects=false" => "parent",
            "/api/v4/groups/2/members/42" => "parentMember",
            "/api/v4/groups/3/members/42" => "subgroupMember",
            uri if uri == repo_path => "repo",
            other => panic!("unexpected {other}"),
        };
        let repeated = !seen.lock().unwrap().insert(field);
        let reply = if repeated {
            proof["recheck"].get(field).unwrap_or(&proof[field])
        } else {
            &proof[field]
        };
        if let Some(status) = proof["statuses"][field].as_u64() {
            response(status as u16, json!({"message":"provider diagnostic"}))
        } else if reply.is_null() {
            response(404, json!({"message":"no member"}))
        } else {
            response(200, reply.clone())
        }
    })
    .await;
    // The local harness drops TLS only on its test connection. Authority
    // comparison is against the HTTPS URL the caller admitted.
    t.project = route;
    t.repository_url = url::Url::parse(&format!("https://forge.example:444/{path}.git")).unwrap();
    (t, task)
}

#[tokio::test]
async fn git_pat_gitlab_matches_project_and_token_owner_and_accepts_api_or_git_write_scopes() {
    for (scopes, membership_date, membership_deadline) in [
        (
            json!(["api"]),
            json!("2998-12-01"),
            json!("2998-12-01T00:00:00Z"),
        ),
        (
            json!(["read_api", "write_repository"]),
            Value::Null,
            Value::Null,
        ),
    ] {
        let mut responses = gitlab_pat_responses();
        responses["token"]["scopes"] = scopes;
        responses["direct"]["expires_at"] = membership_date;
        responses["membership"]["expires_at"] = json!("2020-12-01");
        let (t, task) = fake_gitlab_pat(responses).await;
        assert_eq!(
            gl(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            json!({"gitProvider":"gitlab","repoId":"17","repoUrl":"https://forge.example:444/g/p",
                "owner":{"userId":"42","login":"writer","email":null},"expiresAt":"2999-01-02T00:00:00Z",
                "membershipExpiresAt":membership_deadline}),
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_checks_membership_state_separately_from_user_state() {
    for (user_state, membership_state, denied) in [
        ("active", None, None),
        ("active", Some(json!("active")), None),
        ("active", Some(json!("awaiting")), Some("write_denied")),
        ("active", Some(json!("blocked")), Some("unverified")),
        ("active", Some(Value::Null), Some("unverified")),
        ("active", Some(json!(1)), Some("unverified")),
        ("blocked", Some(json!("active")), Some("write_denied")),
        ("deactivated", Some(json!("active")), Some("write_denied")),
    ] {
        let mut responses = gitlab_pat_responses();
        responses["membership"]["state"] = json!(user_state);
        if let Some(state) = membership_state {
            responses["direct"]["membership_state"] = state;
        }
        let (t, task) = fake_gitlab_pat(responses).await;
        let result = gl(
            &t,
            json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"}),
        )
        .await
        .unwrap();
        if let Some(reason) = denied {
            assert_eq!(
                result,
                json!({
                    "denied": reason,
                    "repositoryObservation": {
                        "gitProvider": "gitlab",
                        "repoId": "17",
                        "repoUrl": "https://forge.example:444/g/p",
                    },
                })
            );
        } else {
            assert_eq!(result["repoId"], "17");
            assert_eq!(result["owner"]["userId"], "42");
            assert!(result.get("denied").is_none());
        }
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_rejects_missing_or_denied_identity_scope_expiry_and_role() {
    for (field, value, denied) in [
        ("/user/bot", json!(true), "unverified"),
        ("/user/bot", Value::Null, "unverified"),
        ("/token/user_id", json!(43), "unverified"),
        ("/token/active", json!(false), "credential_rejected"),
        ("/token/revoked", json!(true), "credential_rejected"),
        ("/token/revoked", Value::Null, "unverified"),
        (
            "/token/expires_at",
            json!("2000-01-01"),
            "credential_rejected",
        ),
        ("/token/expires_at", json!("2999-02-31"), "unverified"),
        ("/token/scopes", json!(["read_api"]), "write_denied"),
        ("/token/scopes", json!(["write_repository"]), "write_denied"),
        ("/token/scopes", Value::Null, "unverified"),
        (
            "/repo/web_url",
            json!("https://forge.example/g/p"),
            "repository_identity_mismatch",
        ),
        (
            "/repo/web_url",
            json!("https://forge.example:445/g/p"),
            "repository_identity_mismatch",
        ),
        (
            "/repo/web_url",
            json!("https://forge.example:444/G/p"),
            "repository_identity_mismatch",
        ),
        ("/repo/id", json!(100), "repository_identity_mismatch"),
        (
            "/repo/path_with_namespace",
            json!("g/replacement"),
            "repository_identity_mismatch",
        ),
        ("/repo/archived", json!(true), "write_denied"),
        ("/repo/archived", Value::Null, "unverified"),
        (
            "/repo/repository_access_level",
            json!("disabled"),
            "write_denied",
        ),
        ("/repo/repository_access_level", Value::Null, "unverified"),
        ("/membership/id", json!(43), "unverified"),
        ("/membership/access_level", json!(20), "write_denied"),
        ("/membership/access_level", json!(999), "unverified"),
        ("/membership/state", json!("blocked"), "write_denied"),
        ("/membership/state", json!("unknown"), "unverified"),
        ("/membership/state", Value::Null, "unverified"),
        ("/direct/expires_at", json!("2999-02-31"), "unverified"),
        ("/direct/created_at", Value::Null, "unverified"),
        ("/repo/namespace/parent_id", json!(5), "unverified"),
    ] {
        let mut responses = gitlab_pat_responses();
        *responses.pointer_mut(field).unwrap() = value;
        let (t, task) = fake_gitlab_pat(responses).await;
        assert_eq!(
            gl(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            match field {
                "/repo/id" =>
                    observed_denial(denied, "gitlab", "https://forge.example:444/g/p", "100"),
                "/repo/web_url" | "/repo/path_with_namespace" => json!({"denied":denied}),
                field if field.starts_with("/token") || field.starts_with("/user") =>
                    json!({"denied":denied}),
                _ => observed_denial(denied, "gitlab", "https://forge.example:444/g/p", "17"),
            },
            "{field}",
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_scopes_expired_membership_to_verified_repository() {
    for (expected_id, member_state, expected) in [
        (
            "17",
            "active",
            json!({"denied":"membership_expired","repoId":"17","membershipExpiresAt":"2020-12-01T00:00:00Z"}),
        ),
        (
            "18",
            "active",
            json!({"denied":"repository_identity_mismatch"}),
        ),
        ("17", "awaiting", json!({"denied":"write_denied"})),
    ] {
        let mut responses = gitlab_pat_responses();
        responses["direct"]["expires_at"] = json!("2020-12-01");
        responses["direct"]["membership_state"] = json!(member_state);
        let (t, task) = fake_gitlab_pat(responses).await;
        assert_eq!(
            gl(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":expected_id})
            )
            .await
            .unwrap(),
            observed_denial(expected, "gitlab", "https://forge.example:444/g/p", "17"),
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_binds_inherited_expiry_to_a_specific_write_grant() {
    for (date, state, outcome) in [
        (
            json!("2998-12-01"),
            "active",
            json!({"gitProvider":"gitlab","repoId":"17","repoUrl":"https://forge.example:444/g/sub/p",
                "owner":{"userId":"42","login":"writer","email":null},"expiresAt":"2999-01-02T00:00:00Z",
                "membershipExpiresAt":"2998-12-01T00:00:00Z"}),
        ),
        (
            json!("2020-12-01"),
            "active",
            json!({"denied":"membership_expired","repoId":"17","membershipExpiresAt":"2020-12-01T00:00:00Z"}),
        ),
        (
            Value::Null,
            "active",
            json!({"gitProvider":"gitlab","repoId":"17","repoUrl":"https://forge.example:444/g/sub/p",
                "owner":{"userId":"42","login":"writer","email":null},"expiresAt":"2999-01-02T00:00:00Z",
                "membershipExpiresAt":null}),
        ),
        (
            json!("2998-12-01"),
            "awaiting",
            json!({"denied":"write_denied"}),
        ),
    ] {
        let mut responses = gitlab_pat_inherited_responses();
        responses["parentMember"]["expires_at"] = date;
        responses["parentMember"]["membership_state"] = json!(state);
        responses["direct"]["membership_state"] = json!("awaiting");
        responses["membership"]["membership_state"] = json!("awaiting");
        let (t, task) = fake_gitlab_pat(responses).await;
        assert_eq!(
            gl(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            if outcome.get("denied").is_some() {
                observed_denial(outcome, "gitlab", "https://forge.example:444/g/sub/p", "17")
            } else {
                outcome
            },
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_rejects_ambiguous_or_changed_grants() {
    for (field, value, recheck) in [
        ("/parentMember", Value::Null, false), // No proved source for the effective role.
        ("/parent/id", json!(7), false),
        ("/repo/namespace/parent_id", json!(3), false), // Cyclic parent.
        ("/parent/full_path", json!("unrelated"), false),
        ("/parentMember/access_level", json!(40), false),
        ("/parentMember/expires_at", json!("2998-12-02"), true),
        ("/parentMember/access_level", json!(20), true),
        (
            "/parentMember/created_at",
            json!("2022-01-01T12:00:00Z"),
            true,
        ),
        ("/parentMember/membership_state", json!("awaiting"), true),
        ("/membership/access_level", json!(40), true),
        ("/parent/full_path", json!("moved"), true),
        ("/repo/namespace/id", json!(7), true),
    ] {
        let mut responses = gitlab_pat_inherited_responses();
        if recheck {
            responses["recheck"] = responses.clone();
            *responses["recheck"]
                .pointer_mut(field)
                .unwrap_or_else(|| panic!("{field}")) = value;
        } else {
            *responses.pointer_mut(field).unwrap() = value;
        }
        let (t, task) = fake_gitlab_pat(responses).await;
        assert_eq!(
            gl(
                &t,
                json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
            )
            .await
            .unwrap(),
            observed_denial(
                "unverified",
                "gitlab",
                "https://forge.example:444/g/sub/p",
                "17"
            ),
            "{field} recheck={recheck}"
        );
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_can_use_a_live_ancestor_instead_of_an_inactive_direct_grant() {
    let mut responses = gitlab_pat_inherited_responses();
    responses["direct"]["access_level"] = json!(30);
    for (direct_state, direct_expiry) in
        [("awaiting", Value::Null), ("active", json!("2020-12-01"))]
    {
        responses["direct"]["membership_state"] = json!(direct_state);
        responses["direct"]["expires_at"] = direct_expiry;
        let (t, task) = fake_gitlab_pat(responses.clone()).await;
        let proof = gl(&t, json!({"type":"verifyGitPatRepository"}))
            .await
            .unwrap();
        assert_eq!(proof["membershipExpiresAt"], "2998-12-01T00:00:00Z");
        assert!(proof.get("denied").is_none());
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_prefers_the_longest_independently_sufficient_grant() {
    for (direct_role, direct_date, ancestor_role, ancestor_date, deadline) in [
        (30, Value::Null, 40, json!("2998-07-01"), Value::Null),
        (40, json!("2998-07-01"), 30, Value::Null, Value::Null),
        (40, json!("2020-07-01"), 30, Value::Null, Value::Null),
        (
            40,
            json!("2998-07-01"),
            30,
            json!("2998-12-01"),
            json!("2998-12-01T00:00:00Z"),
        ),
        (
            30,
            json!("2998-12-01"),
            40,
            json!("2998-07-01"),
            json!("2998-12-01T00:00:00Z"),
        ),
    ] {
        let mut responses = gitlab_pat_inherited_responses();
        responses["membership"]["access_level"] = json!(40);
        responses["direct"]["access_level"] = json!(direct_role);
        responses["direct"]["expires_at"] = direct_date;
        responses["parentMember"]["access_level"] = json!(ancestor_role);
        responses["parentMember"]["expires_at"] = ancestor_date;
        let (t, task) = fake_gitlab_pat(responses).await;
        let proof = gl(&t, json!({"type":"verifyGitPatRepository"}))
            .await
            .unwrap();
        assert_eq!(proof.get("membershipExpiresAt"), Some(&deadline), "{proof}");
        assert!(proof.get("denied").is_none());
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_needs_no_positive_proof_for_a_higher_shared_role() {
    for (direct_date, field, status, expected) in [
        (
            Value::Null,
            "subgroupMember",
            429,
            json!({"membershipExpiresAt":null}),
        ),
        (
            json!("2998-07-01"),
            "parent",
            403,
            json!({"membershipExpiresAt":"2998-07-01T00:00:00Z"}),
        ),
        (
            json!("2998-07-01"),
            "parent",
            404,
            json!({"membershipExpiresAt":"2998-07-01T00:00:00Z"}),
        ),
        (
            json!("2998-07-01"),
            "parentMember",
            403,
            json!({"membershipExpiresAt":"2998-07-01T00:00:00Z"}),
        ),
        (
            json!("2020-07-01"),
            "parentMember",
            403,
            json!({"denied":"unverified"}),
        ),
        (
            json!("2998-07-01"),
            "parentMember",
            429,
            json!({"denied":"transient"}),
        ),
    ] {
        let mut responses = gitlab_pat_inherited_responses();
        responses["membership"]["access_level"] = json!(40);
        responses["direct"]["access_level"] = json!(30);
        responses["direct"]["expires_at"] = direct_date;
        responses["statuses"][field] = json!(status);
        let (t, task) = fake_gitlab_pat(responses).await;
        let proof = gl(&t, json!({"type":"verifyGitPatRepository"}))
            .await
            .unwrap();
        if let Some(deadline) = expected.get("membershipExpiresAt") {
            assert_eq!(proof.get("membershipExpiresAt"), Some(deadline), "{proof}");
            assert!(proof.get("denied").is_none());
        } else {
            assert_eq!(
                proof,
                observed_denial(
                    expected,
                    "gitlab",
                    "https://forge.example:444/g/sub/p",
                    "17"
                )
            );
        }
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_rechecks_selected_raw_role_below_effective_role() {
    for changed_role in [40, 50] {
        let mut responses = gitlab_pat_inherited_responses();
        responses["membership"]["access_level"] = json!(40);
        responses["direct"]["access_level"] = json!(30);
        responses["recheck"]["direct"] = responses["direct"].clone();
        responses["recheck"]["direct"]["access_level"] = json!(changed_role);
        let (t, task) = fake_gitlab_pat(responses).await;
        assert_eq!(
            gl(&t, json!({"type":"verifyGitPatRepository"}))
                .await
                .unwrap(),
            observed_denial(
                "unverified",
                "gitlab",
                "https://forge.example:444/g/sub/p",
                "17"
            ),
        );
        task.abort();
    }
}

#[test]
fn git_pat_rejects_ambiguous_routes_before_transport() {
    use super::pat;
    for url in [
        "https://github.com/o/r/tree/main",
        "https://github.com/o/./r",
        "https://github.com/o/r/../fork",
        "https://github.com/o%2fr/p",
        "https://github.com/o/r?secret=query",
        "https://github.com/o/r#fragment",
        "https://github.com:444/o/r",
        "https://example.com/o/r",
    ] {
        assert!(
            pat::validate_target(
                url,
                GitProviderKind::Github,
                GitAuthScheme::GithubToken,
                None
            )
            .is_err(),
            "{url}"
        );
    }
    assert!(pat::validate_target(
        "https://www.github.com:443/o/r.git/",
        GitProviderKind::Github,
        GitAuthScheme::GithubToken,
        Some("42")
    )
    .is_ok());
    for scheme in [GitAuthScheme::GithubToken, GitAuthScheme::GitlabOauth] {
        assert!(pat::validate_target(
            "https://gitlab.example:444/group/project",
            GitProviderKind::Gitlab,
            scheme,
            None
        )
        .is_err());
    }
}

#[tokio::test]
async fn remote_evidence_checks_the_selected_bot_and_grant() {
    let op = json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17","bot":{"userId":"42","kind":"group","path":"g"}});
    let mut proof = gitlab_pat_inherited_responses();
    proof["user"]["bot"] = json!(true);
    proof["direct"]["access_level"] = json!(30);
    let (t, server) = fake_gitlab_pat(proof.clone()).await;
    let result = gl(&t, op.clone()).await.unwrap();
    assert_eq!(result["membershipExpiresAt"], "2998-12-01T00:00:00Z");
    server.abort();
    proof["token"]["scopes"] = json!(["read_api", "read_repository"]);
    let (t, server) = fake_gitlab_pat(proof).await;
    assert_eq!(gl(&t, op).await.unwrap()["denied"], "write_denied");
    server.abort();
}

#[tokio::test]
async fn remote_evidence_refresh_checks_direct_deadlines_and_token_scope() {
    let (mut t, server) = fake_host(|e| match e.uri.split('?').next().unwrap() {
        "/api/v4/personal_access_tokens/self" => response(
            200,
            json!({
                "user_id":42,"active":true,"revoked":false,
                "scopes":["read_api","read_repository"],"expires_at":null
            }),
        ),
        "/api/v4/groups" => paged_response(json!([{"id":2,"full_path":"team"}]), None),
        "/api/v4/groups/2/members/42" => response(
            200,
            json!({
                "id":42,"state":"active","access_level":30,"expires_at":null
            }),
        ),
        "/api/v4/projects" => paged_response(
            json!([{
                "id":9,"path_with_namespace":"team/app","web_url":"https://forge.example/team/app",
                "permissions":{"project_access":{"access_level":40}}
            }]),
            None,
        ),
        "/api/v4/projects/9/members/42" => response(
            200,
            json!({
                "id":42,"state":"active","access_level":40,"expires_at":"2998-10-10"
            }),
        ),
        other => panic!("unexpected {other}"),
    })
    .await;
    t.repository_url = url::Url::parse("https://forge.example").unwrap();
    let proof = gl(
        &t,
        json!({"type":"gitlabBotCoverage","userId":"42","includeEvidence":true}),
    )
    .await
    .unwrap();
    assert_eq!(
        proof["writeEvidence"],
        json!({"canPush":false,"tokenExpiresAt":null})
    );
    assert_eq!(
        proof["memberships"][0].get("membershipExpiresAt"),
        Some(&Value::Null)
    );
    assert_eq!(
        proof["memberships"][1]["membershipExpiresAt"],
        "2998-10-10T00:00:00Z"
    );
    server.abort();
}

#[tokio::test]
async fn remote_evidence_rejects_archived_apps_and_replaced_paths() {
    let (t, server) = fake(GitProviderKind::Github, |e| {
        assert_eq!(e.uri, "/repos/o/r");
        response(
            200,
            json!({
                "id":17,"archived":true,"disabled":false,"default_branch":"main",
                "html_url":"https://github.com/o/r","full_name":"o/r"
            }),
        )
    })
    .await;
    for (expected, denial) in [("17", "unverified"), ("18", "repository_identity_mismatch")] {
        assert_eq!(
            gh(&t, json!({"type":"probe","expectedRepositoryId":expected}))
                .await
                .unwrap(),
            observed_denial(denial, "github", "https://github.com/o/r", "17"),
        );
    }
    assert_eq!(
        gh(&t, json!({"type":"probe"})).await.unwrap()["repoId"],
        "17"
    );
    for op in [
        json!({"type":"checkUserPushAccess","userId":"1","login":"a","expectedRepositoryId":"18"}),
        json!({"type":"branch_rules","branch":"main","expectedRepositoryId":"18"}),
        json!({"type":"checkBranch","branch":"main","expectedRepositoryId":"18"}),
        json!({"type":"listRepoFiles","ref":"main","expectedRepositoryId":"18"}),
    ] {
        assert_eq!(
            gh(&t, op).await.unwrap_err().class,
            "repository_identity_mismatch"
        );
    }
    server.abort();
}

const BOUND_HOOK_CALLBACK: &str = "https://control.example/webhook";

#[tokio::test]
async fn bound_hooks_verify_repository_and_callback_before_writing() {
    for (provider, mutable, numeric, update) in [
        (
            GitProviderKind::Github,
            "/repos/o/r",
            "/repositories/8",
            "PATCH",
        ),
        (
            GitProviderKind::Gitlab,
            "/api/v4/projects/g%2Fp",
            "/api/v4/projects/8",
            "PUT",
        ),
    ] {
        for (forge_id, callback, status) in [
            (9, BOUND_HOOK_CALLBACK, 200),
            (8, "https://control.example/sibling", 200),
            (8, BOUND_HOOK_CALLBACK, 200),
            (8, BOUND_HOOK_CALLBACK, 404),
        ] {
            let seen = Arc::new(Mutex::new(Vec::new()));
            let history = seen.clone();
            let (t, task) = fake(provider, move |e| {
                let result = match (e.method.as_str(), e.uri.as_str()) {
                    ("GET", path) if path == mutable => response(200, json!({"id":forge_id})),
                    ("GET", path) if path == format!("{numeric}/hooks/17") => {
                        let hook = match provider {
                            GitProviderKind::Github => json!({
                                "id":17, "config":{"url":callback},
                                "url":"https://api.github.com/repos/o/r/hooks/17"
                            }),
                            GitProviderKind::Gitlab => json!({"id":17,"url":callback}),
                        };
                        response(200, hook)
                    }
                    ("POST", path) if path == format!("{numeric}/hooks") => {
                        response(200, json!({"id":17}))
                    }
                    ("DELETE", path) if path == format!("{numeric}/hooks/17") => {
                        response(status, json!({}))
                    }
                    (verb, path) if verb == update && path == format!("{numeric}/hooks/17") => {
                        if provider == GitProviderKind::Gitlab {
                            assert_eq!(e.body["url"], BOUND_HOOK_CALLBACK);
                            assert_eq!(e.body["token"], "fixture-hook-secret");
                        }
                        response(200, json!({}))
                    }
                    _ => panic!("unexpected provider request: {} {}", e.method, e.uri),
                };
                history.lock().unwrap().push(e.method);
                result
            })
            .await;
            for (op, mutation) in [
                (
                    json!({"type":"registerWebhook","expectedRepositoryId":"8","webhookUrl":BOUND_HOOK_CALLBACK,"secret":"fixture-hook-secret"}),
                    "POST",
                ),
                (
                    json!({"type":"updateWebhookEvents","expectedRepositoryId":"8","webhookId":"17","webhookUrl":BOUND_HOOK_CALLBACK,"secret":"fixture-hook-secret"}),
                    update,
                ),
                (
                    json!({"type":"deleteWebhook","expectedRepositoryId":"8","webhookId":"17","url":BOUND_HOOK_CALLBACK}),
                    "DELETE",
                ),
            ] {
                let result = match provider {
                    GitProviderKind::Github => gh(&t, op).await,
                    GitProviderKind::Gitlab => gl(&t, op).await,
                };
                let methods = std::mem::take(&mut *seen.lock().unwrap());
                if forge_id != 8 {
                    assert_eq!(result.unwrap_err().class, "repository_identity_mismatch");
                    assert_eq!(methods, ["GET"]);
                } else if mutation == "POST" {
                    assert_eq!(result.unwrap(), json!({"id":"17"}));
                    assert_eq!(methods, ["GET", "POST"]);
                } else if callback != BOUND_HOOK_CALLBACK {
                    assert_eq!(result.unwrap_err().class, HOOK_CALLBACK_MISMATCH);
                    assert_eq!(methods, ["GET", "GET"]);
                } else {
                    if mutation == "DELETE" && status == 404 {
                        assert_eq!(result.unwrap_err().class, "ambiguous");
                    } else {
                        assert_eq!(result.unwrap(), Value::Null);
                    }
                    assert_eq!(methods, ["GET", "GET", mutation]);
                }
            }
            task.abort();
        }
    }
}

async fn execute_gitlab_hook(t: &Transport, op: Value, deadline_ms: u64) -> Value {
    execute(
        GitProviderKind::Gitlab,
        t.repository_url.as_str(),
        "provider-test-pat".into(),
        None,
        GitAuthScheme::GitlabPrivateToken,
        deadline_ms,
        Instant::now(),
        serde_json::from_value(op).unwrap(),
        Vec::new(),
        None,
    )
    .await
}

#[tokio::test]
async fn bound_hooks_gitlab_disabled_update_distinguishes_callback_and_put_denials() {
    for deny_read in [true, false] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let history = events.clone();
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            history.lock().unwrap().push(e.method.clone());
            match (e.method.as_str(), e.uri.as_str()) {
                ("GET", "/api/v4/projects/g%2Fp") => response(200, json!({"id":8})),
                ("GET", "/api/v4/projects/8/hooks/17") if !deny_read => {
                    response(200, json!({"id":17,"url":BOUND_HOOK_CALLBACK}))
                }
                ("GET" | "PUT", "/api/v4/projects/8/hooks/17") => response(403, json!({})),
                _ => panic!("unexpected provider request: {} {}", e.method, e.uri),
            }
        })
        .await;
        let op = json!({
            "type":"updateWebhookEvents", "expectedRepositoryId":"8", "webhookId":"17",
            "webhookUrl":BOUND_HOOK_CALLBACK, "secret":"stored-secret", "disabled":true
        });
        let result = execute_gitlab_hook(&t, op, 5000).await;
        let error = &result["error"];
        assert_eq!(error["class"], "forbidden");
        assert_eq!(error["httpStatus"], 403);
        if deny_read {
            assert_eq!(error["unsent"], true);
            assert_eq!(*events.lock().unwrap(), ["GET", "GET"]);
        } else {
            assert!(error.get("unsent").is_none());
            assert_eq!(*events.lock().unwrap(), ["GET", "GET", "PUT"]);
        }
        task.abort();
    }
}

#[tokio::test]
async fn bound_hooks_certify_only_definite_unsent_and_preserve_manual_marker() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let history = events.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
        history.lock().unwrap().push(e.method.clone());
        match (e.method.as_str(), e.uri.as_str()) {
            ("GET", "/api/v4/projects/g%2Fp") => response(200, json!({"id":8})),
            ("GET", "/api/v4/projects/8/hooks/17") => response(
                200,
                json!({"id":17,"url":"https://control.example/sibling"}),
            ),
            ("POST", "/api/v4/projects/8/hooks") => response(503, json!({})),
            _ => panic!("unexpected provider request: {} {}", e.method, e.uri),
        }
    })
    .await;
    let delete = json!({"type":"deleteWebhook","expectedRepositoryId":"8","webhookId":"17","url":BOUND_HOOK_CALLBACK});
    let mut missing_url = delete.clone();
    missing_url.as_object_mut().unwrap().remove("url");
    let invalid = execute_gitlab_hook(&t, missing_url, 5000).await;
    assert_eq!(invalid["error"]["class"], "invalid");
    assert_eq!(invalid["error"]["unsent"], true);
    assert!(events.lock().unwrap().is_empty());

    let expired = execute_gitlab_hook(&t, delete.clone(), 0).await;
    assert_eq!(expired["error"]["class"], "deadline");
    assert_eq!(expired["error"]["unsent"], true);
    assert!(events.lock().unwrap().is_empty());

    let mismatch = execute_gitlab_hook(&t, delete, 5000).await;
    assert_eq!(mismatch["error"]["class"], "invalid");
    assert_eq!(mismatch["error"]["message"], HOOK_CALLBACK_MISMATCH);
    assert_eq!(mismatch["error"]["unsent"], true);
    assert_eq!(std::mem::take(&mut *events.lock().unwrap()), ["GET", "GET"]);

    let failed = execute_gitlab_hook(&t, json!({"type":"registerWebhook","expectedRepositoryId":"8","webhookUrl":BOUND_HOOK_CALLBACK,"secret":"fixture-hook-secret"}), 5000).await;
    assert_eq!(failed["ok"], false);
    assert!(failed["error"].get("unsent").is_none());
    assert_eq!(*events.lock().unwrap(), ["GET", "POST"]);
    task.abort();
}

#[tokio::test]
async fn bound_hooks_gitlab_compensation_rechecks_callback_and_marker_lookup() {
    for (retargeted, delete_status) in [(false, 204), (true, 204), (false, 404)] {
        let events = Arc::new(Mutex::new(Vec::new()));
        let history = events.clone();
        let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
            let mut events = history.lock().unwrap();
            let result = match (e.method.as_str(), e.uri.as_str()) {
                ("GET", "/api/v4/projects/g%2Fp") => response(200, json!({"id":8})),
                ("POST", "/api/v4/projects/8/hooks") => {
                    response(201, json!({"id":17,"signing_token_present":true}))
                }
                ("GET", "/api/v4/projects/8/hooks/17") => {
                    let is_compensation = events.iter().any(|method| method == "PUT");
                    let url = if retargeted && is_compensation {
                        "https://control.example/sibling"
                    } else {
                        BOUND_HOOK_CALLBACK
                    };
                    response(200, json!({"id":17,"url":url}))
                }
                ("PUT", "/api/v4/projects/8/hooks/17") => response(403, json!({})),
                ("DELETE", "/api/v4/projects/8/hooks/17") if !retargeted => raw(delete_status, ""),
                ("GET", "/api/v4/projects/8/hooks?per_page=100&page=1") => {
                    let url = if retargeted {
                        "https://control.example/sibling"
                    } else {
                        BOUND_HOOK_CALLBACK
                    };
                    response(
                        200,
                        json!([{"id":17,"name":"unc-registration:attempt","url":url}]),
                    )
                }
                _ => panic!("unexpected provider request: {} {}", e.method, e.uri),
            };
            events.push(e.method);
            result
        })
        .await;
        let failure = execute_gitlab_hook(&t, json!({"type":"registerWebhook","expectedRepositoryId":"8","webhookUrl":BOUND_HOOK_CALLBACK,"secret":"fixture-hook-secret","signingSecret":"whsec_test-bound-hook","registrationId":"attempt"}), 5000).await;
        assert!(failure["error"].get("unsent").is_none());
        let methods = std::mem::take(&mut *events.lock().unwrap());
        if retargeted {
            assert_eq!(failure["error"]["message"], HOOK_CALLBACK_MISMATCH);
            assert_eq!(methods, ["GET", "POST", "GET", "PUT", "GET"]);
        } else {
            let class = if delete_status == 204 {
                "forbidden"
            } else {
                "ambiguous"
            };
            assert_eq!(failure["error"]["class"], class);
            assert_eq!(methods, ["GET", "POST", "GET", "PUT", "GET", "DELETE"]);
        }
        let found = execute_gitlab_hook(&t, json!({"type":"findWebhookRegistration","expectedRepositoryId":"8","webhookUrl":BOUND_HOOK_CALLBACK,"registrationId":"attempt"}), 5000).await;
        if retargeted {
            assert_eq!(found["error"]["message"], HOOK_CALLBACK_MISMATCH);
        } else {
            assert_eq!(found["value"]["id"], "17");
        }
        assert_eq!(*events.lock().unwrap(), ["GET", "GET"]);
        task.abort();
    }
}

#[tokio::test]
async fn git_pat_gitlab_observes_replacement_on_second_repository_read() {
    let mut replies = gitlab_pat_responses();
    replies["recheck"] = replies.clone();
    replies["recheck"]["repo"]["id"] = json!(18);
    replies["recheck"]["repo"]["archived"] = json!(true);
    let (t, server) = fake_gitlab_pat(replies).await;
    assert_eq!(
        gl(
            &t,
            json!({"type":"verifyGitPatRepository","expectedRepositoryId":"17"})
        )
        .await
        .unwrap(),
        observed_denial(
            "repository_identity_mismatch",
            "gitlab",
            "https://forge.example:444/g/p",
            "18"
        ),
    );
    server.abort();
}

#[tokio::test]
async fn remote_evidence_bot_preserves_direct_route_before_later_scan_failure() {
    for failure in ["page", "membership", "expiry", "route", "none"] {
        let (mut t, server) = fake_host(move |e| {
            assert_eq!(e.private_token.as_deref(), Some("runtime-bot-secret"));
            match e.uri.split('?').next().unwrap() {
                "/api/v4/personal_access_tokens/self" => response(200, json!({
                    "user_id":42,"active":true,"revoked":false,
                    "scopes":["read_api"],"expires_at":null
                })),
                "/api/v4/groups" => paged_response(json!([]), None),
                "/api/v4/projects" if e.uri.split('&').any(|kv| kv == "page=2") =>
                    response(503, json!({"message":"provider diagnostic"})),
                "/api/v4/projects" => {
                    let mut projects = vec![
                        json!({"id":18,"path_with_namespace":"Team/Repo","web_url":"https://forge.example:444/Team/Repo.git/",
                            "permissions":{"project_access":{"access_level":20}}}),
                        json!({"id":19,"path_with_namespace":"Team/Inherited","web_url":"https://forge.example:444/Team/Inherited",
                            "permissions":{"project_access":null,"group_access":{"access_level":50}}}),
                    ];
                    if failure == "route" {
                        projects.extend([
                            json!({"id":20,"path_with_namespace":"Team/Elsewhere","web_url":"https://forge.example/Team/Elsewhere",
                                "permissions":{"project_access":{"access_level":40}}}),
                            json!({"id":"020","path_with_namespace":"Team/Malformed","web_url":"https://forge.example:444/Team/Malformed",
                                "permissions":{"project_access":{"access_level":40}}}),
                        ]);
                    }
                    paged_response(json!(projects), (failure == "page").then_some(2))
                }
                "/api/v4/projects/18/members/42" if failure == "membership" => raw(503, ""),
                "/api/v4/projects/18/members/42" if failure == "expiry" => response(200, json!({
                    "id":42,"state":"active","access_level":20,"expires_at":"2999-02-31"
                })),
                "/api/v4/projects/18/members/42" => raw(404, ""),
                other => panic!("unexpected {other}"),
            }
        }).await;
        t.repository_url = url::Url::parse("https://forge.example:444/").unwrap();
        let reply = gl(
            &t,
            json!({"type":"gitlabBotCoverage","userId":"42","includeEvidence":true}),
        )
        .await
        .unwrap();
        assert_eq!(
            reply["repositoryObservations"],
            json!([
                {"gitProvider":"gitlab","repoId":"18","repoUrl":"https://forge.example:444/Team/Repo"}
            ])
        );
        if failure == "none" {
            assert_eq!(reply["memberships"], json!([]));
        } else {
            assert!(reply.get("memberships").is_none());
            assert!(reply.get("writeEvidence").is_none());
            assert_eq!(
                reply["denied"],
                if matches!(failure, "expiry" | "route") {
                    "unverified"
                } else {
                    "transient"
                }
            );
        }
        server.abort();
    }
}

#[test]
fn remote_evidence_deadline_discards_eligibility_not_completed_observations() {
    let observation =
        json!({"gitProvider":"github","repoUrl":"https://github.com/o/r","repoId":"18"});
    let denied =
        json!({"denied":"repository_identity_mismatch","repositoryObservation":observation});
    assert_eq!(
        super::observation_deadline(&denied, false),
        json!({"denied":"transient","repositoryObservation":observation}),
    );
    let mut success = observation.clone();
    success["defaultBranch"] = json!("main");
    assert_eq!(
        super::observation_deadline(&success, false),
        json!({"denied":"transient","repositoryObservation":observation}),
    );
    assert_eq!(
        super::observation_deadline(
            &json!({"memberships":[],"repositoryObservations":[observation]}),
            true
        ),
        json!({"denied":"transient","repositoryObservations":[observation]}),
    );
}

#[tokio::test]
async fn remote_evidence_pinned_app_observes_valid_alias_only() {
    for (url, scope, id, expected) in [
        ("https://www.github.com:443/O/R.git/", "O/R", 17, None),
        ("https://www.github.com:443/O/R.git/", "O/R", 18, Some("18")),
        (
            "https://github.com/o/elsewhere",
            "o/elsewhere",
            18,
            Some(""),
        ),
        ("https://github.com/O/R", "o/elsewhere", 18, Some("")),
    ] {
        let (t, server) = fake(GitProviderKind::Github, move |e| {
            assert_eq!(e.uri, "/repos/o/r");
            response(
                200,
                json!({
                    "id":id,"archived":false,"disabled":false,"default_branch":"main",
                    "html_url":url,"full_name":scope
                }),
            )
        })
        .await;
        let result = gh(&t, json!({"type":"probe","expectedRepositoryId":"17"}))
            .await
            .unwrap();
        match expected {
            None => assert_eq!(
                result,
                json!({"gitProvider":"github","repoId":"17",
                "repoUrl":"https://github.com/O/R","defaultBranch":"main"})
            ),
            Some("") => assert_eq!(result, json!({"denied":"repository_identity_mismatch"})),
            Some(id) => assert_eq!(
                result,
                observed_denial(
                    "repository_identity_mismatch",
                    "github",
                    "https://github.com/O/R",
                    id
                )
            ),
        }
        server.abort();
    }
}

#[tokio::test]
async fn bound_editor_trees_resolve_sha_shaped_branch_names() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let (t, server) = fake(provider, move |e| {
            let name = "a".repeat(40);
            let sha = "b".repeat(if provider == GitProviderKind::Gitlab {
                64
            } else {
                40
            });
            if e.uri == "/repos/o/r" || e.uri == "/api/v4/projects/g%2Fp" {
                return response(200, json!({"id":17}));
            }
            if e.uri == format!("/repositories/17/git/ref/heads/{name}") {
                return response(
                    200,
                    json!({"ref":format!("refs/heads/{name}"),"object":{"type":"commit","sha":sha}}),
                );
            }
            if e.uri == format!("/api/v4/projects/17/repository/branches/{name}") {
                return response(200, json!({"name":name,"commit":{"id":sha}}));
            }
            if e.uri
                .starts_with(&format!("/repositories/17/git/trees/{sha}?"))
            {
                return response(200, json!({"tree":[]}));
            }
            assert!(
                e.uri
                    .starts_with(&format!("/api/v4/projects/17/repository/tree?ref={sha}&")),
                "{}",
                e.uri
            );
            response(200, json!([]))
        })
        .await;
        let op = json!({"type":"listRepoFiles","ref":"a".repeat(40),"expectedRepositoryId":"17"});
        let data = match provider {
            GitProviderKind::Github => gh(&t, op).await,
            GitProviderKind::Gitlab => gl(&t, op).await,
        }
        .unwrap();
        assert_eq!(data["files"], json!([]));
        server.abort();
    }
}

#[tokio::test]
async fn check_start_branch_github_reports_signing_and_existence_independently() {
    for (branch_status, branch_message, list_status, expected_exists, expected_error) in [
        (404, "Branch not found", 200, Some(false), None),
        (404, "Branch not found", 403, None, Some("forbidden")),
        (404, "Not Found", 200, None, Some("not_found")),
        (200, "release/other", 200, None, Some("invalid")),
    ] {
        let paths = Arc::new(Mutex::new(Vec::new()));
        let observed = paths.clone();
        let (t, server) = fake(GitProviderKind::Github, move |event| {
            assert_eq!(event.method, "GET");
            observed.lock().unwrap().push(event.uri.clone());
            match event.uri.as_str() {
                "/repos/o/r" => response(200, json!({"id":17})),
                "/repositories/17/rules/branches/release%2Fnext?per_page=100&page=1" => {
                    response(200, json!([{"type":"required_signatures"}]))
                }
                "/repositories/17/branches/release%2Fnext/protection/required_signatures" => {
                    response(401, json!({"message":"Bad credentials"}))
                }
                "/repositories/17/branches/release%2Fnext" if branch_status == 200 => response(
                    200,
                    json!({"name":branch_message,"commit":{"sha":"a".repeat(40)}}),
                ),
                "/repositories/17/branches/release%2Fnext" => {
                    response(branch_status, json!({"message":branch_message}))
                }
                "/repositories/17/branches?per_page=1" => response(list_status, json!([])),
                path => panic!("unexpected endpoint: {path}"),
            }
        })
        .await;
        let value = check_start_branch(&t, "release/next", "17", None, None)
            .await
            .unwrap();
        assert_eq!(
            value["signing"],
            json!({"ok":true,"value":{"requiresSignedCommits":true,"credentialRejected":true}})
        );
        if let Some(exists) = expected_exists {
            assert_eq!(
                value["existence"],
                json!({"ok":true,"value":{"exists":exists}})
            );
        } else {
            assert_eq!(value["existence"]["ok"], false);
            assert_eq!(
                value["existence"]["error"]["class"],
                expected_error.unwrap()
            );
        }
        let paths = paths.lock().unwrap();
        assert_eq!(paths.iter().filter(|path| *path == "/repos/o/r").count(), 1);
        assert_eq!(
            paths
                .iter()
                .filter(|path| path.contains("per_page=1")
                    && path.ends_with("=1")
                    && path.starts_with("/repositories/17/branches?"))
                .count(),
            usize::from(branch_message == "Branch not found")
        );
        server.abort();
    }
}

#[tokio::test]
async fn check_start_branch_gitlab_production_dispatch_and_shared_bind_refusal() {
    for (expected, status, message, unsigned) in [
        ("17", 200, "", json!(false)),
        ("17", 404, "404 Branch Not Found", json!(true)),
        ("17", 404, "404 Project Not Found", Value::Null),
        ("99", 404, "", Value::Null),
    ] {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let observed = calls.clone();
        let rule = unsigned.clone();
        let (t, server) = fake(GitProviderKind::Gitlab, move |event| {
            assert_eq!(event.method, "GET");
            observed.lock().unwrap().push(event.uri.clone());
            match event.uri.as_str() {
                "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
                "/api/v4/projects/17/push_rule" if rule.is_null() => {
                    response(403, json!({"message":"Forbidden"}))
                }
                "/api/v4/projects/17/push_rule" => {
                    response(200, json!({"reject_unsigned_commits":rule}))
                }
                "/api/v4/projects/17/repository/branches/main" if status == 200 => {
                    response(200, json!({"name":"main","commit":{"id":"a".repeat(40)}}))
                }
                "/api/v4/projects/17/repository/branches/main" => {
                    response(status, json!({"message":message}))
                }
                path => panic!("unexpected endpoint: {path}"),
            }
        })
        .await;
        let result = super::execute(
            GitProviderKind::Gitlab,
            &format!("{}/g/p", t.base.origin().ascii_serialization()),
            "runtime-secret".into(),
            None,
            GitAuthScheme::GitlabPrivateToken,
            5000,
            Instant::now(),
            ProviderOperation::CheckStartBranch {
                branch: "main".into(),
                expected_repository_id: expected.into(),
                credential_mode: None,
            },
            Vec::new(),
            None,
        )
        .await;
        if expected != "17" {
            assert_eq!(result["ok"], false);
            assert_eq!(result["error"]["class"], "repository_identity_mismatch");
            assert_eq!(*calls.lock().unwrap(), ["/api/v4/projects/g%2Fp"]);
        } else {
            assert_eq!(result["ok"], true);
            let value = &result["value"];
            assert_eq!(
                value["signing"],
                json!({"ok":true,"value":{"requiresSignedCommits":unsigned}})
            );
            if status == 200 || message == "404 Branch Not Found" {
                assert_eq!(
                    value["existence"],
                    json!({"ok":true,"value":{"exists":status == 200}})
                );
            } else {
                assert_eq!(value["existence"]["ok"], false);
                assert_eq!(value["existence"]["error"]["class"], "not_found");
            }
            assert_eq!(calls.lock().unwrap().len(), 3);
        }
        server.abort();
    }
}

#[tokio::test]
async fn check_start_branch_keeps_split_and_single_credential_authority_separate() {
    use StartBranchCredentialMode::*;
    for (mode, denied_existence_bind) in [
        (Split, false),
        (Split, true),
        (SigningOnly, false),
        (ExistenceOnly, false),
    ] {
        let binds = Arc::new(Mutex::new(Vec::new()));
        let observed = binds.clone();
        let (t, server) = fake_with_token(
            GitProviderKind::Github,
            GitAuthScheme::GithubToken,
            if mode == ExistenceOnly { "contents" } else { "administration" },
            move |event| {
                let auth = event.authorization.as_deref().unwrap();
                match event.uri.as_str() {
                    "/repos/o/r" => {
                        observed.lock().unwrap().push(auth.to_owned());
                        response(200, json!({"id": if denied_existence_bind && auth == "Bearer contents" { 99 } else { 17 }}))
                    }
                    "/repositories/17/rules/branches/main?per_page=100&page=1" => {
                        assert_ne!(mode, ExistenceOnly);
                        assert_eq!(auth, "Bearer administration");
                        response(200, json!([]))
                    }
                    "/repositories/17/branches/main/protection/required_signatures" => {
                        assert_ne!(mode, ExistenceOnly);
                        assert_eq!(auth, "Bearer administration");
                        response(200, json!({"enabled":false}))
                    }
                    "/repositories/17/branches/main" => {
                        assert!(!denied_existence_bind);
                        assert_ne!(mode, SigningOnly);
                        assert_eq!(auth, "Bearer contents");
                        response(200, json!({"name":"main","commit":{"sha":"a".repeat(40)}}))
                    }
                    path => panic!("unexpected endpoint: {path}"),
                }
            },
        )
        .await;
        let result = check_start_branch(
            &t,
            "main",
            "17",
            Some(mode),
            (mode == Split).then(|| "contents".into()),
        )
        .await
        .unwrap();
        assert_eq!(
            result["signing"],
            if mode == ExistenceOnly {
                Value::Null
            } else {
                json!({"ok":true,"value":{"requiresSignedCommits":false}})
            }
        );
        if denied_existence_bind {
            assert_eq!(result["existence"]["ok"], false);
            assert_eq!(
                result["existence"]["error"]["class"],
                "repository_identity_mismatch"
            );
        } else {
            assert_eq!(
                result["existence"],
                if mode == SigningOnly {
                    Value::Null
                } else {
                    json!({"ok":true,"value":{"exists":true}})
                }
            );
        }
        let mut binds = binds.lock().unwrap();
        binds.sort();
        let expected = match mode {
            Split => &["Bearer administration", "Bearer contents"][..],
            SigningOnly => &["Bearer administration"],
            ExistenceOnly => &["Bearer contents"],
        };
        assert_eq!(*binds, expected);
        server.abort();
    }
}

#[tokio::test]
async fn check_start_branch_preserves_timely_peer_on_deadline() {
    async fn observe(signing_delays: bool) {
        let (t, server) = fake(GitProviderKind::Gitlab, move |event| {
            let delayed = match event.uri.as_str() {
                "/api/v4/projects/g%2Fp" => return response(200, json!({"id":17})),
                "/api/v4/projects/17/push_rule" => signing_delays,
                "/api/v4/projects/17/repository/branches/main" => !signing_delays,
                path => panic!("unexpected endpoint: {path}"),
            };
            if delayed {
                raw(
                    200,
                    Body::from_stream(futures_util::stream::pending::<
                        std::result::Result<&'static str, std::io::Error>,
                    >()),
                )
            } else if signing_delays {
                response(200, json!({"name":"main","commit":{"id":"a".repeat(40)}}))
            } else {
                response(200, json!({"reject_unsigned_commits":true}))
            }
        })
        .await;
        let result = super::execute(
            GitProviderKind::Gitlab,
            &format!("{}/g/p", t.base.origin().ascii_serialization()),
            "runtime-secret".into(),
            None,
            GitAuthScheme::GitlabPrivateToken,
            2_000,
            Instant::now(),
            ProviderOperation::CheckStartBranch {
                branch: "main".into(),
                expected_repository_id: "17".into(),
                credential_mode: None,
            },
            Vec::new(),
            None,
        )
        .await;
        assert_eq!(result["ok"], true, "{result}");
        let value = &result["value"];
        if signing_delays {
            assert_eq!(value["signing"]["error"]["class"], "deadline");
            assert_eq!(
                value["existence"],
                json!({"ok":true,"value":{"exists":true}})
            );
        } else {
            assert_eq!(
                value["signing"],
                json!({"ok":true,"value":{"requiresSignedCommits":true}})
            );
            assert_eq!(value["existence"]["error"]["class"], "deadline");
        }
        server.abort();
    }
    tokio::join!(observe(false), observe(true));
}

#[tokio::test]
async fn bound_github_branch_check_requires_branch_specific_absence() {
    let (t, server) = fake(GitProviderKind::Github, |event| match event.uri.as_str() {
        "/repos/o/r" => response(200, json!({"id":17})),
        "/repositories/17/branches/missing" => response(404, json!({"message":"Branch not found"})),
        "/repositories/17/branches?per_page=1" => response(200, json!([])),
        "/repositories/17/branches/hidden" => response(404, json!({"message":"Not Found"})),
        "/repositories/17/branches/forbidden" => response(403, json!({"message":"Forbidden"})),
        "/repositories/17/branches/proxy" => raw(404, "Branch not found"),
        "/repos/o/r/branches/legacy" => raw(404, ""),
        path => panic!("unexpected endpoint: {path}"),
    })
    .await;
    let check =
        |branch: &str| json!({"type":"checkBranch","branch":branch,"expectedRepositoryId":"17"});
    assert_eq!(
        gh(&t, check("missing")).await.unwrap(),
        json!({"exists":false})
    );
    for (branch, status) in [("hidden", 404), ("forbidden", 403), ("proxy", 404)] {
        assert_eq!(
            gh(&t, check(branch)).await.unwrap_err().http_status,
            Some(status)
        );
    }
    assert_eq!(
        gh(&t, json!({"type":"checkBranch","branch":"legacy"}))
            .await
            .unwrap(),
        json!({"exists":false})
    );
    server.abort();
}

#[tokio::test]
async fn bound_gitlab_branch_check_requires_branch_specific_absence() {
    let (t, server) = fake(GitProviderKind::Gitlab, |event| match event.uri.as_str() {
        "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
        "/api/v4/projects/17/repository/branches/missing" => {
            response(404, json!({"message":"404 Branch Not Found"}))
        }
        "/api/v4/projects/17/repository/branches/hidden" => {
            response(404, json!({"message":"404 Repository Not Found"}))
        }
        "/api/v4/projects/17/repository/branches/project" => {
            response(404, json!({"message":"404 Project Not Found"}))
        }
        "/api/v4/projects/17/repository/branches/generic" => {
            response(404, json!({"message":"404 Not Found"}))
        }
        "/api/v4/projects/17/repository/branches/proxy" => raw(404, "404 Branch Not Found"),
        "/api/v4/projects/g%2Fp/repository/branches/legacy" => raw(404, ""),
        path => panic!("unexpected endpoint: {path}"),
    })
    .await;
    let check =
        |branch: &str| json!({"type":"checkBranch","branch":branch,"expectedRepositoryId":"17"});
    assert_eq!(
        gl(&t, check("missing")).await.unwrap(),
        json!({"exists":false})
    );
    for branch in ["hidden", "project", "generic", "proxy"] {
        let error = gl(&t, check(branch)).await.unwrap_err();
        assert_eq!(error.class, "not_found");
        assert_eq!(error.http_status, Some(404));
    }
    assert_eq!(
        gl(&t, json!({"type":"checkBranch","branch":"legacy"}))
            .await
            .unwrap(),
        json!({"exists":false})
    );
    server.abort();
}

#[tokio::test]
async fn pinned_publication_search_and_stale_create() {
    for provider in [GitProviderKind::Github, GitProviderKind::Gitlab] {
        let github = provider == GitProviderKind::Github;
        let (t, task) = fake(provider, move |event| {
            let (path, q) = split_provider_uri(&event.uri);
            assert_eq!(event.method, "GET");
            match path {
                "/repos/o/r" | "/api/v4/projects/g%2Fp" => response(200, json!({"id":17})),
                "/repositories/17/branches/work"
                | "/api/v4/projects/17/repository/branches/work" => response(
                    200,
                    json!({"name":"work","commit":{"sha":"other","id":"other"}}),
                ),
                "/repositories/17/pulls" | "/api/v4/projects/17/merge_requests" => {
                    assert_eq!(q["state"], "all");
                    assert!(
                        !q.contains_key("created_after")
                            && !q.contains_key("base")
                            && !q.contains_key("target_branch")
                    );
                    let head = if github {
                        q["head"].strip_prefix("o:").unwrap()
                    } else {
                        &q["source_branch"]
                    };
                    let page: usize = q["page"].parse().unwrap();
                    // Only one of 6,000 requests belongs to work; busy fills both bounded pages.
                    let count = if head == "busy" { 25 } else { 1 };
                    let items = (0..count)
                        .map(|i| {
                            let n = 6000 - i - 25 * (page - 1);
                            let mut item = if github {
                                github_item(n, "work", "closed")
                            } else {
                                gitlab_item(n, "merged", false)
                            };
                            item["head"] = json!({"ref":head});
                            item["source_branch"] = json!(head);
                            item
                        })
                        .collect::<Vec<_>>();
                    response(200, json!(items))
                }
                _ => panic!("unexpected {path}"),
            }
        })
        .await;
        for (branch, complete) in [("work", true), ("busy", false)] {
            let mut op = item_list("pr", "all", None, 1);
            op["recoveryBranch"] = json!(branch);
            let out = forge_items_op(&t, op).await.unwrap();
            assert_eq!(out["recoveryComplete"], complete);
            if complete {
                assert_eq!(out["items"][0]["number"], 6000);
            }
        }
        let stale=forge_items_op(&t,json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"work","baseBranch":"main","title":"work","expectedHeadSha":"a".repeat(40)})).await.unwrap_err();
        assert!(stale.message.contains("head changed"));
        task.abort();
    }
}

#[tokio::test]
async fn bound_branch_check_requires_matching_branch_and_commit() {
    for (provider, metadata, base, key) in [
        (
            GitProviderKind::Github,
            "/repos/o/r",
            "/repositories/17/branches/",
            "sha",
        ),
        (
            GitProviderKind::Gitlab,
            "/api/v4/projects/g%2Fp",
            "/api/v4/projects/17/repository/branches/",
            "id",
        ),
    ] {
        let (t, server) = fake(provider, move |event| {
            if event.uri == metadata {
                return response(200, json!({"id":17}));
            }
            match event.uri.strip_prefix(base).unwrap() {
                "login" => raw(200, "<html>login</html>"),
                "other" => response(200, json!({"message":"ok"})),
                "wrong" => response(200, json!({"name":"Wrong","commit":{(key):"a".repeat(40)}})),
                "invalid" => response(200, json!({"name":"invalid","commit":{(key):"abc"}})),
                "stable%2Fv2" => response(
                    200,
                    json!({"name":"stable/v2","commit":{(key):"a".repeat(40)}}),
                ),
                path => panic!("unexpected endpoint: {path}"),
            }
        })
        .await;
        for branch in ["login", "other", "wrong", "invalid", "stable/v2"] {
            let op = json!({"type":"checkBranch","branch":branch,"expectedRepositoryId":"17"});
            let result = match provider {
                GitProviderKind::Github => gh(&t, op).await,
                GitProviderKind::Gitlab => gl(&t, op).await,
            };
            if branch == "stable/v2" {
                assert_eq!(result.unwrap(), json!({"exists":true}));
            } else {
                assert_eq!(result.unwrap_err().class, "invalid");
            }
        }
        server.abort();
    }
}

#[tokio::test]
async fn pinned_publication_certifies_only_github_create_no_commits() {
    let custom = json!({"resource":"PullRequest","code":"custom","message":"No commits between main and topic"});
    let duplicate = json!({"resource":"PullRequest","code":"custom","message":"A pull request already exists for o:topic."});
    let validation = |errors: Value| json!({"message":"Validation Failed","errors":errors});
    for (status, body, certified) in [
        (422, validation(json!([custom])), true),
        (
            422,
            validation(json!([{"resource":"PullRequest","code":"no_commits"}])),
            true,
        ),
        (422, validation(json!([custom, duplicate])), false),
        (422, validation(json!([duplicate])), false),
        (
            422,
            validation(
                json!([{"resource":"PullRequest","code":"custom","message":"No commits between "}]),
            ),
            false,
        ),
        (
            422,
            validation(json!([{"resource":"PullRequest","code":"no_commits","field":42}])),
            false,
        ),
        (422, validation(json!(custom)), false),
        (422, json!({"message":"Validation Failed"}), false),
        (201, validation(json!([custom])), false),
        (503, validation(json!([custom])), false),
    ] {
        let (t, task) = fake(
            GitProviderKind::Github,
            move |event| match split_provider_uri(&event.uri).0 {
                "/repos/o/r" => response(200, json!({"id":17})),
                "/repositories/17/branches/topic" => {
                    response(200, json!({"name":"topic","commit":{"sha":"a".repeat(40)}}))
                }
                "/repositories/17/pulls" => {
                    assert_eq!(event.method, "POST");
                    response(status, body.clone())
                }
                path => panic!("unexpected {path}"),
            },
        )
        .await;
        let error = forge_items_op(&t,json!({"type":"createPullRequest","expectedRepositoryId":"17","headBranch":"topic","baseBranch":"main","title":"work","expectedHeadSha":"a".repeat(40)})).await.unwrap_err();
        assert_eq!(error.class == "create_refused", certified, "{error:?}");
        if certified {
            assert_eq!(error_result(error)["error"]["httpStatus"], 422);
        }
        task.abort();
    }
}

#[tokio::test]
async fn bound_github_branch_check_requires_branch_list_access_on_404() {
    for hidden in [false, true] {
        let (t, server) = fake(GitProviderKind::Github, move |event| {
            match event.uri.as_str() {
                "/repos/o/r" => response(200, json!({"id":17})),
                "/repositories/17/branches/missing" => {
                    response(404, json!({"message":"Branch not found"}))
                }
                "/repositories/17/branches?per_page=1" if hidden => {
                    response(404, json!({"message":"Not Found"}))
                }
                "/repositories/17/branches?per_page=1" => response(200, json!([])),
                path => panic!("unexpected endpoint: {path}"),
            }
        })
        .await;
        let result = gh(
            &t,
            json!({"type":"checkBranch","branch":"missing","expectedRepositoryId":"17"}),
        )
        .await;
        if hidden {
            assert_eq!(result.unwrap_err().class, "not_found");
        } else {
            assert_eq!(result.unwrap(), json!({"exists":false}));
        }
        server.abort();
    }
}

#[tokio::test]
async fn gitlab_commit_checks_scope_detached_siblings_before_ref_reduction() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let red = std::sync::Arc::new(AtomicBool::new(false));
    let branch = red.clone();
    let (t, task) = fake(GitProviderKind::Gitlab, move |e| {
        let failed = branch.load(Ordering::SeqCst);
        if e.uri == "/api/v4/projects/g%2Fp" { return response(200, json!({"id":17})); }
        let pipeline = |id: u64| json!({"id":id,"sha":"b".repeat(40),"ref":"feature",
            "source": if id <= 10 || id == 15 {"push"} else {"merge_request_event"},
            "status": if id < 13 && !(id == 10 && failed) {"success"} else {"failed"}});
        if e.uri.contains("/pipelines?") {
            return response(200,json!([pipeline(15),pipeline(14),pipeline(13),pipeline(12),pipeline(10),pipeline(9),pipeline(8),pipeline(7)]));
        }
        if e.uri.ends_with("/pipelines/7") { return response(503,json!({})); }
        for id in [8, 9, 10, 15] {
            if e.uri.ends_with(&format!("/pipelines/{id}")) {
                let mut detail = pipeline(id);
                detail["tag"] = json!(id == 15 || id == 9);
                return response(200, detail);
            }
        }
        if e.uri.ends_with("/merge_requests/4") { return response(404,json!({"message":"Not found"})); }
        for number in [2,3,5] {
            if e.uri.ends_with(&format!("/merge_requests/{number}")) {
                let mut mr=pull();
                mr["iid"]=json!(number);
                mr["id"]=json!(number-1);
                mr["head_pipeline"]=if number==5 {Value::Null} else {pipeline(number+10)};
                return response(200,mr);
            }
        }
        for id in [10,12,13] {
            if e.uri.contains(&format!("/pipelines/{id}/")) {
                let bridge=e.uri.contains("/bridges?");
                return response(200,json!([{"id":id*10+i32::from(bridge),"name":if bridge {"bridge"} else {"job"},"status":if id==13 || (failed && id==10) {"failed"} else {"success"}}]));
            }
        }
        panic!("unexpected {}",e.uri);
    }).await;
    for number in [None, Some(2), Some(3), Some(4), Some(5), Some(2)] {
        let mut op = commit_checks_op(number);
        op["verifyEmptyCommit"] = json!(true);
        op["separatePipelines"] = json!(true);
        if number == Some(5) {
            op["proveTagExclusions"] = json!(true);
            op["retainedPipelineIds"] = json!(["7", "8", "9", "12", "15", "16"]);
        }
        if let Some(n) = number {
            op["expectedPullRequestId"] = json!((n - 1).to_string());
        }
        if number == Some(4) {
            assert!(gl(&t, op).await.is_err());
            continue;
        }
        let result = gl(&t, op).await.unwrap();
        assert_eq!(result["commonPipelineIds"], json!(["10"]));
        if number == Some(5) {
            assert_eq!(result["excludedTagPipelineIds"], json!(["15", "9"]));
        } else {
            assert!(result.get("excludedTagPipelineIds").is_none());
        }
        if number == Some(5) {
            assert_eq!(
                result["commonReplacements"],
                json!([{"previous":"8","current":"10"}])
            );
        }
        let items = result["items"].as_array().unwrap();
        assert_eq!(
            items.len(),
            if matches!(number, Some(2 | 3)) { 6 } else { 3 }
        );
        for item in items {
            assert!(
                item["pipelineId"] == "10"
                    || number.is_some_and(|n| item["pipelineId"] == (n + 10).to_string())
            );
        }
        if red.load(Ordering::SeqCst) {
            assert_eq!(result["failedJobs"][0]["jobId"], "100");
        } else if number == Some(3) {
            assert_eq!(result["failedJobs"][0]["jobId"], "130");
        } else {
            assert_eq!(result["failedJobs"], json!([]));
            if number == Some(5) {
                assert_eq!(result["mrPipelineId"], Value::Null);
                red.store(true, Ordering::SeqCst);
            }
        }
    }
    task.abort();
}
