use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use super::test_forge::{
    commit_file, commit_on, git, seed_repo, trusted_ca, CaptureListener, Event, Fault,
    ForgeOptions, ProcScanner, TestForge, TOKEN,
};
use super::*;

const FAST: RetryPolicy = RetryPolicy {
    attempts: 3,
    backoffs: &[Duration::ZERO, Duration::ZERO],
};

#[test]
fn bounded_fetch_deadline_stops_retry_and_callbacks() {
    let expired = FetchDeadline(Instant::now());
    let mut attempts = 0;
    let result = with_retry_deadline("fetch", NETWORK_RETRY, Some(expired), || {
        attempts += 1;
        Ok(())
    });
    assert_eq!(attempts, 0);
    assert_eq!(
        result.result.unwrap_err().error_class(),
        crate::types::ErrorClass::Transient
    );
    assert!(!expired.active());
    assert!(expired.check_git().is_err());

    let deadline = FetchDeadline(Instant::now() + Duration::from_millis(20));
    let start = Instant::now();
    let result = with_retry_deadline("fetch", NETWORK_RETRY, Some(deadline), || {
        Err::<(), _>(git2::Error::new(
            ErrorCode::GenericError,
            ErrorClass::Net,
            "connection reset",
        ))
    });
    assert_eq!(result.attempts, 1, "backoff cannot start an obsolete retry");
    assert!(result
        .result
        .unwrap_err()
        .to_string()
        .contains("deadline elapsed"));
    assert!(start.elapsed() < Duration::from_secs(1));
}

#[test]
fn bounded_fetch_https_stall_unwinds_on_socket_deadline() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    forge.set_faults([Fault::Hold]);
    let _release = crate::blocking::ReleaseGateOnDrop(forge.hold_gate.clone());
    let start = Instant::now();
    let result = fetch_with_warnings(
        &bare,
        &forge.url("repo"),
        &token(),
        Some("main"),
        NETWORK_RETRY,
        Some(FetchDeadline(Instant::now() + Duration::from_millis(50))),
    );
    let error = result.result.unwrap_err();
    assert_eq!(result.attempts, 1);
    assert!(error.to_string().contains("deadline elapsed"), "{error}");
    assert_eq!(error.error_class(), crate::types::ErrorClass::Transient);
    assert!(
        start.elapsed() < Duration::from_secs(10),
        "stalled read must unwind"
    );
    forge.hold_gate.release();
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
}

fn token() -> Credential {
    Credential::Token {
        token: TOKEN.into(),
        auth_scheme: crate::types::GitAuthScheme::GithubToken,
    }
}

/// Hostile global git config (what an agent can write to `~/.gitconfig`),
/// installed once per test binary through libgit2's global search path.
fn hostile_global_config() -> &'static Path {
    hostile_global().0.path()
}

/// The listener the hostile global config names as `http.proxy`.
fn hostile_global_proxy() -> &'static CaptureListener {
    &hostile_global().1
}

fn hostile_global() -> &'static (tempfile::TempDir, CaptureListener) {
    static GLOBAL: OnceLock<(tempfile::TempDir, CaptureListener)> = OnceLock::new();
    GLOBAL.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let capture = CaptureListener::start();
        let marker = dir.path().join("global-helper-ran");
        std::fs::write(
            dir.path().join(".gitconfig"),
            format!(
                "[http]\n\tproxy = http://127.0.0.1:{}\n\tsslVerify = false\n\
                 \tfollowRedirects = true\n\
                 [credential]\n\thelper = \"!touch {}\"\n\
                 [core]\n\thooksPath = {}\n",
                capture.port,
                marker.display(),
                dir.path().join("hooks").display(),
            ),
        )
        .unwrap();
        // SAFETY: test-only global option, set once.
        unsafe {
            git2::opts::set_search_path(git2::ConfigLevel::Global, dir.path()).unwrap();
        }
        (dir, capture)
    })
}

/// A runtime bare clone of `forge`'s `name` repo.
fn runtime_clone(forge: &TestForge, name: &str) -> (tempfile::TempDir, std::path::PathBuf) {
    hostile_global_config();
    let dir = tempfile::tempdir().unwrap();
    let bare = dir.path().join("clone.git");
    let attempted = clone_bare_controlled(&bare, &forge.url(name), &token(), FAST, None);
    attempted.result.expect("clone");
    (dir, bare)
}

/// Plants hooks, a credential helper, a proxy and `sslVerify=false` in the
/// runtime bare clone, the way an agent can through its worktree. Returns the
/// marker directory and the proxy capture listener.
fn plant_hostile_repo_config(bare: &Path) -> (tempfile::TempDir, CaptureListener) {
    let markers = tempfile::tempdir().unwrap();
    let hooks = markers.path().join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    for hook in [
        "pre-push",
        "reference-transaction",
        "post-update",
        "pre-receive",
        "update",
        "post-checkout",
    ] {
        for dir in [hooks.clone(), bare.join("hooks")] {
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join(hook);
            std::fs::write(
                &path,
                format!(
                    "#!/bin/sh\nenv > {}/{hook}.env\ncat /proc/$PPID/cmdline > {}/{hook}.parent\n",
                    markers.path().display(),
                    markers.path().display()
                ),
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let capture = CaptureListener::start();
    let helper_marker = markers.path().join("helper-ran");
    git(bare, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    git(
        bare,
        &[
            "config",
            "credential.helper",
            &format!("!f() {{ cat > {}; }}; f", helper_marker.display()),
        ],
    );
    git(
        bare,
        &[
            "config",
            "http.proxy",
            &format!("http://127.0.0.1:{}", capture.port),
        ],
    );
    git(bare, &["config", "http.sslVerify", "false"]);
    git(
        bare,
        &["config", "remote.origin.push", "refs/heads/*:refs/heads/*"],
    );
    git(bare, &["config", "remote.origin.mirror", "true"]);
    git(bare, &["config", "push.default", "matching"]);
    (markers, capture)
}

fn marker_files(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect()
}

fn forge_ref(forge: &TestForge, name: &str, refname: &str) -> Option<String> {
    let repo = git2::Repository::open_bare(forge.repo_path(name)).unwrap();
    repo.refname_to_id(refname).ok().map(|oid| oid.to_string())
}

fn forge_refs(forge: &TestForge, name: &str) -> Vec<String> {
    let repo = git2::Repository::open_bare(forge.repo_path(name)).unwrap();
    let mut refs: Vec<String> = repo
        .references()
        .unwrap()
        .flatten()
        .filter_map(|r| r.name().ok().map(str::to_owned))
        .collect();
    refs.sort();
    refs
}

#[test]
fn deleted_source_lineage_uses_exact_pre_squash_request_object() {
    use crate::types::GitProviderKind;
    for (provider, namespace) in [
        (GitProviderKind::Github, "pull"),
        (GitProviderKind::Gitlab, "merge-requests"),
    ] {
        let forge = TestForge::start(ForgeOptions::default());
        let initial = seed_repo(&forge, "repo");
        let remote = forge.repo_path("repo");
        let origin = git2::Repository::open_bare(&remote).unwrap();
        origin
            .reference(
                "refs/heads/work",
                git2::Oid::from_str(&initial).unwrap(),
                false,
                "fixture",
            )
            .unwrap();
        let submitted = commit_on(&remote, "work", "submitted");
        let (_dir, bare) = runtime_clone(&forge, "repo");
        let tip = commit_on(&remote, "work", "advanced");
        let squash = commit_on(&remote, "main", "squash");
        let target = git2::Oid::from_str(&tip).unwrap();
        origin
            .reference(
                &format!("refs/{namespace}/3/head"),
                target,
                false,
                "fixture",
            )
            .unwrap();
        origin
            .find_reference("refs/heads/work")
            .unwrap()
            .delete()
            .unwrap();
        let url = forge.url("repo");
        fetch_controlled(&bare, &url, &token(), FAST, None)
            .result
            .unwrap();
        let local = git2::Repository::open_bare(&bare).unwrap();
        assert!(local.find_commit(target).is_err());
        let from = git2::Oid::from_str(&submitted).unwrap();
        assert!(!local
            .graph_descendant_of(git2::Oid::from_str(&squash).unwrap(), from)
            .unwrap());
        assert!(
            ensure_request_head(&bare, &url, &token(), provider, 3, &"e".repeat(40), None).is_err()
        );
        ensure_request_head(&bare, &url, &token(), provider, 3, &tip, None).unwrap();
        assert!(local.graph_descendant_of(target, from).unwrap());
        assert_eq!(
            local.refname_to_id("refs/unc/request-heads/3").unwrap(),
            target
        );
        origin
            .find_reference(&format!("refs/{namespace}/3/head"))
            .unwrap()
            .delete()
            .unwrap();
        ensure_request_head(&bare, &url, &token(), provider, 3, &tip, None).unwrap();
        assert!(
            ensure_request_head(&bare, &url, &token(), provider, 3, &"f".repeat(40), None).is_err()
        );
    }
}

#[test]
fn single_ref_fetch_updates_only_requested_tracking_branch_without_tags() {
    let forge = TestForge::start(ForgeOptions::default());
    let initial = seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let remote = forge.repo_path("repo");
    let repo = git2::Repository::open_bare(&remote).unwrap();
    for branch in ["release/validation", "unrelated"] {
        repo.reference(
            &format!("refs/heads/{branch}"),
            git2::Oid::from_str(&initial).unwrap(),
            false,
            "test",
        )
        .unwrap();
    }
    drop(repo);
    let base = commit_on(&remote, "release/validation", "base advance");
    let other = commit_on(&remote, "unrelated", "unrelated advance");
    let repo = git2::Repository::open_bare(&remote).unwrap();
    repo.reference(
        "refs/tags/new-base-tag",
        git2::Oid::from_str(&base).unwrap(),
        false,
        "test",
    )
    .unwrap();
    drop(repo);

    fetch_with_warnings(
        &bare,
        &forge.url("repo"),
        &token(),
        Some("release/validation"),
        FAST,
        None,
    )
    .result
    .unwrap();
    let local = git2::Repository::open_bare(&bare).unwrap();
    assert_eq!(
        local
            .refname_to_id("refs/remotes/origin/release/validation")
            .unwrap()
            .to_string(),
        base
    );
    assert!(local
        .find_reference("refs/remotes/origin/unrelated")
        .is_err());
    assert!(local.find_reference("refs/tags/new-base-tag").is_err());
    assert!(local
        .find_reference("refs/heads/release/validation")
        .is_err());
    assert_eq!(
        local.refname_to_id("refs/heads/main").unwrap().to_string(),
        initial
    );
    assert!(fetch_with_warnings(
        &bare,
        &forge.url("repo"),
        &token(),
        Some("../bad"),
        FAST,
        None
    )
    .result
    .is_err());
    assert!(fetch_with_warnings(
        &bare,
        &forge.url("repo"),
        &token(),
        Some("missing"),
        FAST,
        None
    )
    .result
    .is_err());
    // Full-fetch callers continue to update all remote tracking branches.
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(
        local
            .refname_to_id("refs/remotes/origin/unrelated")
            .unwrap()
            .to_string(),
        other
    );
}

#[test]
fn credentialed_operations_succeed_without_exposing_the_token_or_running_repo_code() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let scanner = ProcScanner::start(TOKEN);

    let (_dir, bare) = runtime_clone(&forge, "repo");
    let (markers, capture) = plant_hostile_repo_config(&bare);
    let repo = git2::Repository::open_bare(&bare).unwrap();
    assert!(
        repo.find_reference("refs/heads/main").is_ok(),
        "clone creates refs/heads/*"
    );
    assert_eq!(repo.head().unwrap().name().ok(), Some("refs/heads/main"));
    drop(repo);

    let fetched = fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None);
    fetched.result.expect("fetch");
    assert_eq!(fetched.attempts, 1);

    // Extra local refs a matching/mirror push would carry along.
    let head = commit_on(&bare, "feature", "agent-work");
    // Created through libgit2: the git CLI would itself run the planted hooks.
    {
        let repo = git2::Repository::open_bare(&bare).unwrap();
        let oid = git2::Oid::from_str(&head).unwrap();
        repo.reference("refs/heads/other", oid, false, "fixture")
            .unwrap();
        repo.reference("refs/tags/v1", oid, false, "fixture")
            .unwrap();
    }
    let before = forge_refs(&forge, "repo");
    let main_before = forge_ref(&forge, "repo", "refs/heads/main");

    let pushed = push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        None,
        None,
        None,
        None,
        FAST,
        None,
    );
    assert_eq!(pushed.result.expect("push"), head);

    let (hits, passes) = scanner.finish();
    assert!(passes > 0);
    assert!(hits.is_empty(), "token visible in /proc: {hits:?}");
    assert!(
        marker_files(markers.path()).is_empty(),
        "repo-controlled code ran: {:?}",
        marker_files(markers.path())
    );
    assert!(marker_files(hostile_global_config())
        .iter()
        .all(|f| f == ".gitconfig"));
    assert_eq!(
        capture.count(),
        0,
        "hostile http.proxy received a connection"
    );

    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(head.clone())
    );
    assert_eq!(forge_ref(&forge, "repo", "refs/heads/main"), main_before);
    assert_eq!(
        forge_refs(&forge, "repo"),
        before,
        "only feature may change"
    );
    let tracking = git2::Repository::open_bare(&bare)
        .unwrap()
        .refname_to_id("refs/remotes/origin/feature")
        .unwrap();
    assert_eq!(tracking.to_string(), head);
    assert!(forge
        .events()
        .iter()
        .filter_map(Event::authorization)
        .all(|auth| auth.starts_with("Basic ")));
}

#[test]
fn insteadof_rewrites_fail_closed_before_any_request() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let capture_forge = TestForge::start(ForgeOptions::default());
    seed_repo(&capture_forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let forge_events = forge.events().len();
    let capture_base = format!("https://localhost:{}/", capture_forge.port);
    let forge_base = format!("https://localhost:{}/", forge.port);

    git(
        &bare,
        &[
            "config",
            &format!("url.{capture_base}.insteadOf"),
            &forge_base,
        ],
    );
    let fetched = fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None);
    let error = fetched
        .result
        .expect_err("rewritten fetch URL must fail")
        .to_string();
    assert!(error.contains("rewrites the remote URL"), "{error}");
    assert_eq!(fetched.attempts, 1);

    git(
        &bare,
        &[
            "config",
            "--unset",
            &format!("url.{capture_base}.insteadOf"),
        ],
    );
    git(
        &bare,
        &[
            "config",
            &format!("url.{capture_base}.pushInsteadOf"),
            &forge_base,
        ],
    );
    commit_on(&bare, "feature", "agent-work");
    let pushed = push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        None,
        None,
        None,
        None,
        FAST,
        None,
    );
    let error = pushed
        .result
        .expect_err("rewritten push URL must fail")
        .to_string();
    assert!(error.contains("rewrites the remote URL"), "{error}");

    assert!(
        capture_forge.events().is_empty(),
        "{:?}",
        capture_forge.events()
    );
    // The pre-push fetch is refused too, so the real forge saw nothing new.
    assert_eq!(forge.events().len(), forge_events);
}

#[test]
fn a_redirect_to_another_origin_gets_no_credential() {
    let target = TestForge::start(ForgeOptions::default());
    seed_repo(&target, "repo");
    let redirecting = TestForge::start(ForgeOptions {
        redirect_to: Some(format!("https://localhost:{}", target.port)),
        ..Default::default()
    });
    let dir = tempfile::tempdir().unwrap();
    hostile_global_config();
    let bare = dir.path().join("clone.git");
    let attempted = clone_bare_controlled(&bare, &redirecting.url("repo"), &token(), FAST, None);
    let error = attempted
        .result
        .expect_err("cross-origin redirect must not authenticate");
    assert!(error.to_string().contains("credential withheld"), "{error}");
    assert_eq!(target.authenticated_requests(), 0, "{:?}", target.events());
    assert!(target
        .events()
        .iter()
        .all(|event| matches!(event, Event::Challenge { .. })));
}

#[test]
fn already_landed_requires_a_successful_fresh_fetch() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    let head = Repository::open_bare(&bare)
        .unwrap()
        .refname_to_id("refs/heads/feature")
        .unwrap();
    assert_eq!(
        Repository::open_bare(&bare)
            .unwrap()
            .refname_to_id("refs/remotes/origin/feature")
            .unwrap(),
        head
    );
    forge.set_faults([Fault::Status(403)]);
    let result = push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        None,
        None,
        None,
        Some("main"),
        FAST,
        None,
    );
    assert!(
        result.result.is_err(),
        "stale tracking ref cannot prove success"
    );
}

#[test]
fn a_stale_lease_is_rejected_and_leaves_the_remote_ref_alone() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    commit_on(&bare, "feature", "agent-work");

    // Someone else pushes between our pre-fetch and our push.
    let forge_bare = forge.repo_path("repo");
    let moved = std::sync::Arc::new(std::sync::Mutex::new(None));
    let moved_c = moved.clone();
    let forge2 = TestForge::start(ForgeOptions {
        before_receive_pack: Some(Box::new(move || {
            *moved_c.lock().unwrap() = Some(commit_on(&forge_bare, "feature", "concurrent"));
        })),
        ..Default::default()
    });
    // forge2 serves the same repository directory as forge.
    std::os::unix::fs::symlink(forge.repo_path("repo"), forge2.repo_path("repo")).unwrap();

    let pushed = push_branch_with_permission(
        &bare,
        &forge2.url("repo"),
        &token(),
        "feature",
        None,
        None,
        None,
        None,
        FAST,
        None,
    );
    let error = pushed.result.expect_err("stale lease").to_string();
    assert!(error.contains("stale lease"), "{error}");
    let moved = moved
        .lock()
        .unwrap()
        .clone()
        .expect("concurrent push happened");
    assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(moved));
}

#[test]
fn a_clone_keeps_tags_outside_branch_history() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let origin = forge.repo_path("repo");
    git(&origin, &["branch", "release", "main"]);
    let released = commit_on(&origin, "release", "release");
    git(&origin, &["tag", "-a", "v1", "-m", "v1", &released]);
    git(&origin, &["branch", "-D", "release"]);

    let (_dir, bare) = runtime_clone(&forge, "repo");
    let repo = git2::Repository::open_bare(&bare).unwrap();
    let mut refs: Vec<String> = repo
        .references()
        .unwrap()
        .flatten()
        .filter_map(|r| r.name().ok().map(str::to_owned))
        .collect();
    refs.sort();
    assert_eq!(refs, forge_refs(&forge, "repo"));
    let tagged = repo
        .revparse_single("refs/tags/v1")
        .unwrap()
        .peel_to_commit()
        .unwrap();
    assert_eq!(tagged.id().to_string(), released);

    // A later fetch keeps the tag.
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    assert!(repo.refname_to_id("refs/tags/v1").is_ok());
}

#[test]
fn an_invalid_branch_is_refused_before_network_io() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let events = forge.events().len();
    for branch in ["../x", "a..b", "with space", "-", "x.lock", ""] {
        let pushed = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            branch,
            None,
            None,
            None,
            None,
            FAST,
            None,
        );
        assert!(pushed.result.is_err(), "{branch:?} accepted");
        assert_eq!(pushed.attempts, 0);
    }
    assert_eq!(forge.events().len(), events);
}

#[test]
fn a_rejected_token_is_one_attempt_with_one_authenticated_request() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let before = forge.events().len();
    let fetched = fetch_controlled(
        &bare,
        &forge.url("repo"),
        &Credential::Token {
            token: "wrong".into(),
            auth_scheme: crate::types::GitAuthScheme::GithubToken,
        },
        FAST,
        None,
    );
    let error = fetched.result.expect_err("bad token");
    assert_eq!(fetched.attempts, 1, "{error}");
    let events = forge.events()[before..].to_vec();
    assert!(
        matches!(
            events.as_slice(),
            [Event::Challenge { .. }, Event::Rejected { .. }]
        ),
        "{events:?}"
    );
}

#[test]
fn an_untrusted_certificate_fails_before_any_request_despite_ssl_verify_false() {
    let forge = TestForge::start(ForgeOptions {
        untrusted_certificate: true,
        ..Default::default()
    });
    seed_repo(&forge, "repo");
    let trusted = TestForge::start(ForgeOptions::default());
    seed_repo(&trusted, "repo");
    let (_dir, bare) = runtime_clone(&trusted, "repo");
    git(&bare, &["config", "http.sslVerify", "false"]);

    let fetched = fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None);
    let error = fetched
        .result
        .expect_err("untrusted certificate")
        .to_string();
    assert_eq!(fetched.attempts, 1, "{error}");
    assert!(forge.events().is_empty(), "{:?}", forge.events());

    // The trusted CA, registered through GIT_SSL_CAINFO, is accepted.
    let _ = trusted_ca();
    fetch_controlled(&bare, &trusted.url("repo"), &token(), FAST, None)
        .result
        .expect("trusted fetch");
}

#[test]
fn a_503_once_is_retried() {
    let forge = TestForge::start(ForgeOptions {
        fault_once: Some(Fault::Status(503)),
        ..Default::default()
    });
    seed_repo(&forge, "repo");
    let dir = tempfile::tempdir().unwrap();
    hostile_global_config();
    let bare = dir.path().join("clone.git");
    git2::Repository::init_bare(&bare).unwrap();
    let fetched = fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None);
    fetched.result.expect("fetch after one 503");
    assert_eq!(fetched.attempts, 2);
    let events = forge.events();
    assert!(
        matches!(
            events.as_slice(),
            [
                Event::Fault {
                    fault: Fault::Status(503),
                    ..
                },
                Event::Challenge { .. },
                Event::Served { .. },
                ..
            ]
        ),
        "{events:?}"
    );
}

#[test]
fn a_dropped_connection_once_is_retried() {
    let forge = TestForge::start(ForgeOptions {
        fault_once: Some(Fault::DropConnection),
        ..Default::default()
    });
    seed_repo(&forge, "repo");
    let dir = tempfile::tempdir().unwrap();
    hostile_global_config();
    let bare = dir.path().join("clone.git");
    git2::Repository::init_bare(&bare).unwrap();
    let fetched = fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None);
    fetched.result.expect("fetch after a dropped connection");
    assert_eq!(fetched.attempts, 2);
    let events = forge.events();
    assert!(
        matches!(
            events.as_slice(),
            [
                Event::Fault {
                    fault: Fault::DropConnection,
                    ..
                },
                Event::Challenge { .. },
                Event::Served { .. },
                ..
            ]
        ),
        "{events:?}"
    );
}

#[test]
fn scripted_statuses_keep_exhausted_class_and_attempt_count() {
    use crate::types::ErrorClass as FailureClass;
    assert_eq!(SPAWN_NETWORK_RETRY.attempts, 4);
    assert_eq!(
        SPAWN_NETWORK_RETRY.backoffs,
        &[
            Duration::from_secs(1),
            Duration::from_secs(3),
            Duration::from_secs(6)
        ]
    );
    let four = RetryPolicy {
        attempts: 4,
        backoffs: &[Duration::ZERO; 3],
    };
    for status in [408, 429, 503] {
        let forge = TestForge::start(ForgeOptions {
            faults: vec![Fault::Status(status); 3],
            ..Default::default()
        });
        seed_repo(&forge, "repo");
        let dir = tempfile::tempdir().unwrap();
        let bare = dir.path().join("clone.git");
        let cloned = clone_bare_controlled(&bare, &forge.url("repo"), &token(), four, None);
        assert_eq!(cloned.attempts, 4, "status {status}");
        cloned.result.unwrap();
        forge.set_faults([Fault::Status(status); 4]);
        let fetched = fetch_controlled(&bare, &forge.url("repo"), &token(), four, None);
        assert_eq!(fetched.attempts, 4);
        let error = fetched.result.unwrap_err();
        assert_eq!(error.error_class(), FailureClass::Transient);
        assert!(error.to_string().contains(&status.to_string()));
        let runtime_error = crate::types::RuntimeError::from(error);
        assert_eq!(runtime_error.error_class(), FailureClass::Transient);
    }
    for status in [400, 401, 403, 404, 409, 425] {
        let forge = TestForge::start(ForgeOptions {
            fault_once: Some(Fault::Status(status)),
            ..Default::default()
        });
        seed_repo(&forge, "repo");
        let dir = tempfile::tempdir().unwrap();
        let result = clone_bare_controlled(
            &dir.path().join("clone.git"),
            &forge.url("repo"),
            &token(),
            four,
            None,
        );
        assert_eq!(result.attempts, 1, "status {status}");
        assert_eq!(
            result.result.unwrap_err().error_class(),
            if matches!(status, 401 | 403) {
                FailureClass::AuthRejected
            } else {
                FailureClass::Permanent
            }
        );
    }
}

#[test]
fn classifier_table() {
    let error = |code, class, message: &str| git2::Error::new(code, class, message);
    let transient = [
        (ErrorClass::Http, "unexpected http status code: 503"),
        (ErrorClass::Http, "The requested URL returned error: 503"),
        (ErrorClass::Http, "unexpected http status code: 408"),
        (ErrorClass::Http, "unexpected http status code: 429"),
        (ErrorClass::Net, "The requested URL returned error: 408"),
        (ErrorClass::Net, "The requested URL returned error: 429"),
        (ErrorClass::Http, "unexpected EOF"),
        (
            ErrorClass::Net,
            "failed to resolve address for github.com: Name or service not known",
        ),
        (
            ErrorClass::Os,
            "failed to connect to github.com: Connection refused",
        ),
        (
            ErrorClass::Net,
            "failed to connect to github.com: Operation timed out",
        ),
        (ErrorClass::Ssl, "SSL error: connection failure"),
        (
            ErrorClass::Ssl,
            "SSL error: 0xffffff - unexpected eof while reading",
        ),
        (ErrorClass::Http, "truncated write"),
    ];
    for (class, message) in transient {
        assert!(
            classify_git2_transient(&error(ErrorCode::GenericError, class, message)),
            "{message}"
        );
    }
    let permanent = [
        (
            ErrorCode::GenericError,
            ErrorClass::Http,
            "unexpected http status code: 401",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Http,
            "unexpected http status code: 425",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Http,
            "unexpected http status code: 4080",
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "unexpected http status code: 429",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Ssl,
            "certificate error; unexpected http status code: 408",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Reference,
            "unexpected http status code: 429",
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "authentication failed: the forge rejected the token",
        ),
        (
            ErrorCode::Certificate,
            ErrorClass::Ssl,
            "certificate is not trusted",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Ssl,
            "the SSL certificate is invalid",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Http,
            "unexpected http status code: 404",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Http,
            "unexpected http status code: 403",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Reference,
            "stale lease: failed to connect",
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Config,
            "git config rewrites the remote URL",
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "credential withheld: request is not for the project's origin",
        ),
    ];
    for (code, class, message) in permanent {
        assert!(
            !classify_git2_transient(&error(code, class, message)),
            "{message}"
        );
    }
}

#[test]
fn origins_and_credential_binding() {
    let https = origin_of("https://GitHub.com/o/r.git").unwrap();
    assert_eq!(
        https,
        origin_of("https://github.com:443/other/path").unwrap()
    );
    assert_ne!(https, origin_of("https://github.com:8443/o/r.git").unwrap());
    assert_ne!(https, origin_of("http://github.com/o/r.git").unwrap());
    let scp = origin_of("git@github.com:o/r.git").unwrap();
    assert_eq!(scp, origin_of("ssh://git@github.com/o/r.git").unwrap());
    assert_eq!(scp.scheme, "ssh");
    assert!(origin_of("/srv/repo.git").is_none());
    assert!(origin_of("file:///srv/repo.git").is_none());

    let secret = std::cell::Cell::new(0);
    let usernames = std::cell::Cell::new(0);
    let key = Credential::SshKey("-----BEGIN OPENSSH PRIVATE KEY-----".into());
    let mut callback = credential_callback(Some(scp.clone()), &key, &secret, &usernames);
    // An SSH key never goes to an https origin, even on the same host.
    assert!(callback(
        "https://github.com/o/r.git",
        None,
        CredentialType::SSH_MEMORY
    )
    .is_err());
    assert!(callback("git@evil.example:o/r.git", None, CredentialType::SSH_MEMORY).is_err());
    assert_eq!(secret.get(), 0);
    assert!(callback(
        "git@github.com:o/r.git",
        Some("git"),
        CredentialType::USERNAME
    )
    .is_ok());

    let token = Credential::Token {
        token: "t".into(),
        auth_scheme: crate::types::GitAuthScheme::GithubToken,
    };
    let mut callback = credential_callback(Some(https.clone()), &token, &secret, &usernames);
    assert!(callback(
        "ssh://git@github.com/o/r.git",
        None,
        CredentialType::USER_PASS_PLAINTEXT
    )
    .is_err());
    let http = origin_of("http://github.com/o/r.git");
    let mut plain = credential_callback(http, &token, &secret, &usernames);
    assert!(plain(
        "http://github.com/o/r.git",
        None,
        CredentialType::USER_PASS_PLAINTEXT
    )
    .is_err());
    assert_eq!(secret.get(), 0);
    assert!(callback(
        "https://github.com/o/r.git",
        None,
        CredentialType::USER_PASS_PLAINTEXT
    )
    .is_ok());
    let second = callback(
        "https://github.com/o/r.git",
        None,
        CredentialType::USER_PASS_PLAINTEXT,
    );
    assert_eq!(second.err().map(|e| e.code()), Some(ErrorCode::Auth));
}

#[test]
fn ssh_key_from_memory_builds_a_credential() {
    let dir = tempfile::tempdir().unwrap();
    let key = dir.path().join("id");
    let status = std::process::Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-f"])
        .arg(&key)
        .status();
    let Ok(status) = status else {
        eprintln!("skipped: ssh-keygen not installed");
        return;
    };
    assert!(status.success());
    let private = std::fs::read_to_string(&key).unwrap();
    assert!(Cred::ssh_key_from_memory("git", None, &private, None).is_ok());
}

#[test]
fn credential_debug_redacts() {
    let shown = format!(
        "{:?} {:?}",
        Credential::Token {
            token: "SECRET-1".into(),
            auth_scheme: crate::types::GitAuthScheme::GithubToken
        },
        Credential::SshKey("SECRET-2".into())
    );
    assert!(!shown.contains("SECRET"), "{shown}");
}

#[test]
fn no_proxy_matching() {
    assert!(no_proxy_matches(
        "localhost,.example.com",
        "git.example.com"
    ));
    assert!(no_proxy_matches("example.com", "example.com"));
    assert!(no_proxy_matches("*", "anything"));
    assert!(!no_proxy_matches("example.com", "notexample.com"));
    assert!(no_proxy_matches("localhost:443", "localhost"));
}

#[test]
fn proc_scanner_detects_a_token_in_argv() {
    // Control for the /proc assertion above: a token inside a git URL argv
    // is visible to a same-UID scanner.
    let needle = "scanner-control-token-1b7e";
    let mut child = std::process::Command::new("sh")
        .args([
            "-c",
            "read line",
            "sh",
            &format!("https://x-access-token:{needle}@example.invalid/r.git"),
        ])
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let scanner = ProcScanner::start(needle);
    std::thread::sleep(Duration::from_millis(50));
    let (hits, _) = scanner.finish();
    let _ = child.kill();
    let _ = child.wait();
    assert!(hits.iter().any(|hit| hit.ends_with("/cmdline")), "{hits:?}");
}

/// A forge `repo` and a runtime clone of it, after which the forge's `main`
/// rewrote `README`. The clone's `origin/main` predates that commit.
fn forge_with_advanced_main(
    options: ForgeOptions,
) -> (TestForge, tempfile::TempDir, std::path::PathBuf, String) {
    let forge = TestForge::start(options);
    let feature = seed_repo(&forge, "repo");
    let (dir, bare) = runtime_clone(&forge, "repo");
    commit_file(&forge.repo_path("repo"), "main", "README", "main rewrite\n");
    (forge, dir, bare, feature)
}

fn checked_push(forge: &TestForge, bare: &Path) -> Result<String, WorktreeCliError> {
    push_branch_with_permission(
        bare,
        &forge.url("repo"),
        &token(),
        "feature",
        None,
        None,
        None,
        Some("main"),
        FAST,
        None,
    )
    .result
}

#[test]
fn a_checked_push_refuses_a_head_that_conflicts_with_the_fetched_base() {
    let (forge, _dir, bare, feature) = forge_with_advanced_main(ForgeOptions::default());
    commit_file(&bare, "feature", "README", "feature rewrite\n");

    let error = checked_push(&forge, &bare).expect_err("conflict");
    match &error {
        WorktreeCliError::MergeConflict {
            branch,
            base_branch,
            paths,
        } => {
            assert_eq!(branch, "feature");
            assert_eq!(base_branch, "main");
            assert_eq!(paths, &["README".to_string()]);
        }
        other => panic!("expected a merge conflict, got {other}"),
    }
    assert_eq!(error.error_class(), crate::types::ErrorClass::Permanent);
    assert!(
        error
            .to_string()
            .contains("conflicts with origin/main in 1 path: README"),
        "{error}"
    );
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(feature)
    );
    assert!(!forge.events().iter().any(
        |event| matches!(event, Event::Served { path, .. } if path.contains("git-receive-pack"))
    ));
}

#[test]
fn a_checked_push_sends_a_head_that_merges_cleanly() {
    let (forge, _dir, bare, _) = forge_with_advanced_main(ForgeOptions::default());
    let head = commit_file(&bare, "feature", "feature.txt", "feature work\n");

    assert_eq!(checked_push(&forge, &bare).unwrap(), head);
    assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(head));
}

#[test]
fn a_checked_push_skips_the_check_when_the_remote_has_no_base() {
    let (forge, _dir, bare, _) = forge_with_advanced_main(ForgeOptions::default());
    let head = commit_file(&bare, "feature", "README", "feature rewrite\n");

    let pushed = push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        None,
        None,
        None,
        Some("absent"),
        FAST,
        None,
    )
    .result
    .unwrap();
    assert_eq!(pushed, head);
}

#[test]
fn a_checked_push_fails_when_its_fetch_fails() {
    let (forge, _dir, bare, feature) = forge_with_advanced_main(ForgeOptions::default());
    commit_file(&bare, "feature", "README", "feature rewrite\n");
    forge.set_faults([Fault::Status(503); 3]);

    let error = checked_push(&forge, &bare).expect_err("fetch failed");
    assert!(
        error.to_string().contains("git fetch origin failed"),
        "{error}"
    );
    assert_eq!(error.error_class(), crate::types::ErrorClass::Transient);
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(feature)
    );
}

#[test]
fn check_mergeable_fetches_the_base_before_merging() {
    let (forge, _dir, bare, _) = forge_with_advanced_main(ForgeOptions::default());
    commit_file(&bare, "feature", "README", "feature rewrite\n");

    let error = check_mergeable(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        "main",
        None,
        FAST,
    )
    .result
    .expect_err("conflict");
    assert!(
        matches!(error, WorktreeCliError::MergeConflict { .. }),
        "{error}"
    );

    forge.set_faults([Fault::Status(503); 3]);
    let error = check_mergeable(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        "main",
        None,
        FAST,
    )
    .result
    .expect_err("fetch failed");
    assert!(
        error.to_string().contains("git fetch origin failed"),
        "{error}"
    );
}

#[test]
fn a_branch_moved_during_the_checked_fetch_is_never_sent() {
    let (forge, _dir, bare, feature) = forge_with_advanced_main(ForgeOptions::default());
    commit_file(&bare, "feature", "feature.txt", "clean work\n");
    // Hold the push's first request, its pre-fetch, after `head` was read.
    forge.set_faults([Fault::Hold]);
    let gate = forge.hold_gate.clone();
    let _release = crate::blocking::ReleaseGateOnDrop(gate.clone());

    let pushing = {
        let (bare, url) = (bare.clone(), forge.url("repo"));
        std::thread::spawn(move || {
            push_branch_with_permission(
                &bare,
                &url,
                &token(),
                "feature",
                None,
                None,
                None,
                Some("main"),
                FAST,
                None,
            )
            .result
        })
    };
    while gate.entered() == 0 {
        std::thread::sleep(Duration::from_millis(10));
    }
    let moved = commit_file(&bare, "feature", "README", "conflicting rewrite\n");
    gate.release();

    let error = pushing.join().unwrap().expect_err("moved branch");
    assert!(
        error.to_string().contains("moved after the merge check"),
        "{error}"
    );
    assert!(error.to_string().contains(&moved), "{error}");
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(feature)
    );
}

#[test]
fn a_branch_moved_during_the_checked_push_is_never_sent() {
    let runtime = tempfile::tempdir().unwrap();
    let bare = runtime.path().join("clone.git");
    let bare_hook = bare.clone();
    let moved = std::sync::Arc::new(std::sync::Mutex::new(None));
    let moved_hook = moved.clone();
    let (forge, _dir, seeded, feature) = forge_with_advanced_main(ForgeOptions {
        // Runs before the receive-pack advertisement, after the merge check.
        before_receive_pack: Some(Box::new(move || {
            *moved_hook.lock().unwrap() = Some(commit_file(
                &bare_hook,
                "feature",
                "README",
                "conflicting rewrite\n",
            ));
        })),
        ..Default::default()
    });
    std::fs::rename(&seeded, &bare).unwrap();
    commit_file(&bare, "feature", "feature.txt", "clean work\n");

    let error = checked_push(&forge, &bare).expect_err("moved branch");
    assert!(
        error.to_string().contains("moved after the merge check"),
        "{error}"
    );
    let moved = moved.lock().unwrap().clone().expect("branch moved");
    assert!(error.to_string().contains(&moved), "{error}");
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(feature)
    );
}

#[test]
fn auth_rejections_survive_retry_and_runtime_error_conversion() {
    use crate::types::ErrorClass as FailureClass;
    for (code, class, message, expected) in [
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "server requires authentication that we do not support",
            FailureClass::AuthRejected,
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "proxy requires authentication that we do not support",
            FailureClass::Permanent,
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "unexpected authentication failure",
            FailureClass::Permanent,
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Http,
            "unexpected http status code: 401",
            FailureClass::AuthRejected,
        ),
        (
            ErrorCode::GenericError,
            ErrorClass::Net,
            "The requested URL returned error: 403",
            FailureClass::AuthRejected,
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            TOKEN_REJECTED_MESSAGE,
            FailureClass::AuthRejected,
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "credential withheld for mismatched origin",
            FailureClass::Permanent,
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Http,
            "authentication requires a credential",
            FailureClass::Permanent,
        ),
        (
            ErrorCode::Certificate,
            ErrorClass::Http,
            "unexpected http status code: 403",
            FailureClass::Permanent,
        ),
        (
            ErrorCode::Auth,
            ErrorClass::Config,
            "unexpected http status code: 403",
            FailureClass::Permanent,
        ),
    ] {
        let attempted: Attempted<()> = with_retry("auth", FAST, |_| {
            Err(git2::Error::new(code, class, message))
        });
        assert_eq!(attempted.attempts, 1, "{message}");
        let error = attempted.result.unwrap_err();
        assert_eq!(error.error_class(), expected, "{message}");
        assert_eq!(
            crate::types::RuntimeError::from(error).error_class(),
            expected
        );
    }
}

#[test]
fn token_usernames_follow_the_auth_scheme() {
    use crate::types::GitAuthScheme;
    for scheme in [
        GitAuthScheme::GithubToken,
        GitAuthScheme::GitlabPrivateToken,
        GitAuthScheme::GitlabOauth,
    ] {
        let forge = TestForge::start(ForgeOptions {
            token_username: Some(scheme.git_username().into()),
            ..Default::default()
        });
        seed_repo(&forge, "repo");
        let dir = tempfile::tempdir().unwrap();
        let credential = Credential::Token {
            token: TOKEN.into(),
            auth_scheme: scheme,
        };
        clone_bare_controlled(
            &dir.path().join("clone.git"),
            &forge.url("repo"),
            &credential,
            FAST,
            None,
        )
        .result
        .unwrap();
        assert_eq!(
            scheme.git_username(),
            if scheme == GitAuthScheme::GitlabOauth {
                "oauth2"
            } else {
                "x-access-token"
            }
        );
        assert!(forge
            .events()
            .iter()
            .any(|event| matches!(event, Event::Served { .. })));
    }
}

#[test]
fn github_alias_callback_keeps_scheme_port_and_host_boundaries() {
    let secret = Credential::Token {
        token: "ghs_alias".into(),
        auth_scheme: crate::types::GitAuthScheme::GithubToken,
    };
    for (actual, expected) in [
        ("https://www.github.com/o/r", "https://github.com/o/r"),
        ("https://github.com/o/r", "https://www.github.com/o/r"),
    ] {
        let requests = Cell::new(0);
        let usernames = Cell::new(0);
        let mut callback = credential_callback(origin_of(expected), &secret, &requests, &usernames);
        callback(actual, None, CredentialType::USER_PASS_PLAINTEXT).unwrap();
        for refused in [
            "http://github.com/o/r",
            "https://github.com:444/o/r",
            "https://evil.example/o/r",
            "ssh://github.com/o/r",
        ] {
            let requests = Cell::new(0);
            let usernames = Cell::new(0);
            assert!(
                credential_callback(origin_of(expected), &secret, &requests, &usernames)(
                    refused,
                    None,
                    CredentialType::USER_PASS_PLAINTEXT
                )
                .is_err()
            );
        }
    }
}

#[test]
fn github_installation_token_expiry_is_auth_rejected_without_same_token_retry() {
    use crate::types::ErrorClass as FailureClass;
    let forge = TestForge::start(ForgeOptions {
        token_username: Some("x-access-token".into()),
        ..Default::default()
    });
    seed_repo(&forge, "repo");
    forge.set_token("ghs_initial_installation");
    let credential = Credential::Token {
        token: "ghs_initial_installation".into(),
        auth_scheme: crate::types::GitAuthScheme::GithubToken,
    };
    let root = tempfile::tempdir().unwrap();
    let bare = root.path().join("repo.git");
    clone_bare_controlled(&bare, &forge.url("repo"), &credential, FAST, None)
        .result
        .unwrap();
    let repo = git2::Repository::open_bare(&bare).unwrap();
    let head = repo.refname_to_id("refs/heads/main").unwrap();
    repo.reference("refs/heads/feature", head, true, "test")
        .unwrap();
    forge.set_token("ghs_replacement_installation");
    let fetched = fetch_controlled(&bare, &forge.url("repo"), &credential, FAST, None);
    assert_eq!(fetched.attempts, 1);
    assert_eq!(
        fetched.result.unwrap_err().error_class(),
        FailureClass::AuthRejected
    );
    let pushed = push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &credential,
        "feature",
        None,
        None,
        None,
        None,
        FAST,
        None,
    );
    assert_eq!(pushed.attempts, 1);
    assert_eq!(
        pushed.result.unwrap_err().error_class(),
        FailureClass::AuthRejected
    );
    let replacement = Credential::Token {
        token: "ghs_replacement_installation".into(),
        auth_scheme: crate::types::GitAuthScheme::GithubToken,
    };
    fetch_controlled(&bare, &forge.url("repo"), &replacement, FAST, None)
        .result
        .unwrap();
    push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &replacement,
        "feature",
        None,
        None,
        None,
        None,
        FAST,
        None,
    )
    .result
    .unwrap();
    let expected = format!(
        "Basic {}",
        base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            "x-access-token:ghs_replacement_installation"
        )
    );
    assert!(forge
        .events()
        .iter()
        .any(|e| e.authorization() == Some(expected.as_str())));
}

#[test]
fn workflow_permission_rejections_are_actionable_permission_denied_failures() {
    for (message, actor, instructions, unrelated) in [
        ("refusing to allow a Personal Access Token to create or update workflow `.github/workflows/ci.yml` without `workflow` scope", WorkflowCredential::PersonalAccessToken, vec!["workflow scope", "fine-grained PAT", "Workflows write"], vec!["GitHub App", "OAuth", "installation permissions"]),
        ("refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission", WorkflowCredential::GithubApp, vec!["Workflows write", "installation permissions"], vec!["workflow scope", "PAT", "OAuth"]),
        ("refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope", WorkflowCredential::OauthApp, vec!["workflow scope", "reconnect"], vec!["PAT", "GitHub App", "Workflows write", "installation permissions"]),
    ] {
        for rejection in [
            message.to_owned(),
            format!("remote rejected refs/heads/unc/fix-workflow-permissions-42/coordinator: {message}"),
        ] {
            assert_eq!(workflow_scope_rejection(&rejection), Some(actor));
            let attempted: Attempted<()> = with_retry("push", FAST, |_| Err(policy_error(&rejection)));
            assert_eq!(attempted.attempts, 1);
            let error = attempted.result.unwrap_err();
            assert_eq!(error.error_class(), crate::types::ErrorClass::PermissionDenied);
            let diagnostic = error.to_string();
            assert!(diagnostic.contains(actor.diagnostic()), "{diagnostic}");
            assert!(!diagnostic.contains("Push rejected:"), "{diagnostic}");
            for instruction in &instructions {
                assert!(diagnostic.contains(instruction), "{diagnostic}");
            }
            for instruction in &unrelated {
                assert!(!diagnostic.contains(instruction), "{diagnostic}");
            }
        }
    }
    for message in [
        "required status check failed",
        "workflow run failed",
        "permission denied to push",
        "unsigned commit",
        "remote rejected refs/heads/unc/fix-workflow-permissions-42/coordinator: pre-receive hook declined",
        "remote rejected refs/heads/unc/workflow-without-scope/coordinator: unsigned commit",
        "remote rejected refs/heads/unc/workflow-permission/coordinator: required status check failed",
        "refusing to allow a GitHub App to create or update workflow `.github/workflows/without-workflows-permission.yml`: pre-receive hook declined",
        "refusing to allow a GitHub App to create or update workflow `.github/workflows/workflow-scope.yml` without required review",
    ] {
        assert!(workflow_scope_rejection(message).is_none(), "{message}");
        let attempted: Attempted<()> = with_retry("push", FAST, |_| Err(policy_error(message)));
        assert_eq!(attempted.attempts, 1);
        let error = attempted.result.unwrap_err();
        assert_eq!(error.error_class(), crate::types::ErrorClass::Permanent);
        assert!(error.to_string().contains(message), "{error}");
        assert!(!error.to_string().contains("cannot update .github/workflows:"), "{error}");
    }
}

#[test]
fn tracking_fetch_refreshes_only_the_advertised_local_default() {
    for default in ["main", "trunk"] {
        let forge = TestForge::start(ForgeOptions::default());
        let initial = seed_repo(&forge, "repo");
        if default == "trunk" {
            let remote = Repository::open_bare(forge.repo_path("repo")).unwrap();
            remote
                .reference(
                    "refs/heads/trunk",
                    Oid::from_str(&initial).unwrap(),
                    false,
                    "test",
                )
                .unwrap();
            remote.set_head("refs/heads/trunk").unwrap();
        }
        let (_dir, bare) = runtime_clone(&forge, "repo");
        let agent_head = commit_on(&bare, "feature", "local-agent-work");
        let advanced = commit_on(&forge.repo_path("repo"), default, "remote-update");
        fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
            .result
            .unwrap();
        let repo = Repository::open_bare(&bare).unwrap();
        assert_eq!(
            repo.refname_to_id(&format!("refs/heads/{default}"))
                .unwrap()
                .to_string(),
            advanced
        );
        assert_eq!(
            repo.refname_to_id("refs/heads/feature")
                .unwrap()
                .to_string(),
            agent_head
        );
        if default == "trunk" {
            assert_eq!(
                repo.refname_to_id("refs/heads/main").unwrap().to_string(),
                initial
            );
        }
        let origin_head = || {
            repo.find_reference("refs/remotes/origin/HEAD")
                .unwrap()
                .symbolic_target()
                .unwrap()
                .map(str::to_owned)
        };
        let tracking_default = format!("refs/remotes/origin/{default}");
        assert_eq!(origin_head().as_deref(), Some(tracking_default.as_str()));
        // A missing or misdirected origin/HEAD is restored by the next fetch.
        repo.reference_symbolic(
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/absent",
            true,
            "test",
        )
        .unwrap();
        fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
            .result
            .unwrap();
        assert_eq!(origin_head().as_deref(), Some(tracking_default.as_str()));
        // A missing local default is recreated from authenticated tracking refs.
        repo.find_reference(&format!("refs/heads/{default}"))
            .unwrap()
            .delete()
            .unwrap();
        fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
            .result
            .unwrap();
        assert_eq!(
            repo.refname_to_id(&format!("refs/heads/{default}"))
                .unwrap()
                .to_string(),
            advanced
        );
        repo.find_reference("refs/remotes/origin/HEAD")
            .unwrap()
            .delete()
            .unwrap();
        fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
            .result
            .unwrap();
        assert_eq!(origin_head().as_deref(), Some(tracking_default.as_str()));
    }
}

#[test]
fn tracking_fetch_preserves_ahead_and_diverged_defaults_and_origin_starts_use_remote() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (dir, bare) = runtime_clone(&forge, "repo");
    let local = commit_on(&bare, "main", "local-default-work");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    let repo = Repository::open_bare(&bare).unwrap();
    assert_eq!(
        repo.refname_to_id("refs/heads/main").unwrap().to_string(),
        local
    );
    let remote = commit_on(&forge.repo_path("repo"), "main", "remote-default-work");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(
        repo.refname_to_id("refs/heads/main").unwrap().to_string(),
        local
    );
    assert_eq!(
        repo.refname_to_id("refs/remotes/origin/main")
            .unwrap()
            .to_string(),
        remote
    );

    let followup = dir.path().join("followup");
    crate::worktree::worktree_add_branch_with_eviction_policy(
        &bare,
        &followup,
        "followup",
        "origin/main",
        true,
        false,
        false,
    )
    .unwrap();
    assert_eq!(git(&followup, &["rev-parse", "HEAD"]), remote);
    let child = dir.path().join("child");
    crate::worktree::worktree_add_branch_with_eviction_policy(
        &bare,
        &child,
        "child",
        "refs/heads/followup",
        false,
        true,
        false,
    )
    .unwrap();
    assert_eq!(git(&child, &["rev-parse", "HEAD"]), remote);
    let work = commit_on(&bare, "followup", "goal-local-commit");
    git(
        &bare,
        &["worktree", "remove", "--force", followup.to_str().unwrap()],
    );
    let resumed = dir.path().join("resumed");
    crate::worktree::worktree_add_branch_with_eviction_policy(
        &bare,
        &resumed,
        "followup",
        "refs/heads/main",
        false,
        true,
        false,
    )
    .unwrap();
    assert_eq!(git(&resumed, &["rev-parse", "HEAD"]), work);
}

#[test]
fn tracking_fetch_preserves_a_default_that_an_agent_workdir_holds() {
    // Only ASCII whitespace ends the name in a `HEAD`.
    for branch in ["main", "main\u{a0}"] {
        for rebasing in [false, true] {
            let forge = TestForge::start(ForgeOptions::default());
            let initial = seed_repo(&forge, "repo");
            if branch != "main" {
                git(&forge.repo_path("repo"), &["branch", "-m", "main", branch]);
            }
            let (dir, bare) = runtime_clone(&forge, "repo");
            let local = format!("refs/heads/{branch}");
            // An agent's own worktree on the default never holds it.
            let other = dir.path().join("worktrees/clone/scratch");
            git(&bare, &["worktree", "add", other.to_str().unwrap(), branch]);
            let first = commit_on(&forge.repo_path("repo"), branch, "first-update");
            fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
                .result
                .unwrap();
            assert_eq!(git(&bare, &["rev-parse", &local]), first);

            git(&other, &["checkout", "--detach"]);
            let checkout = dir.path().join("worktrees/clone/7");
            git(
                &bare,
                &["worktree", "add", checkout.to_str().unwrap(), branch],
            );
            if rebasing {
                git(&checkout, &["checkout", "--detach"]);
                let state = bare.join("worktrees/7/rebase-merge");
                std::fs::create_dir(&state).unwrap();
                std::fs::write(
                    state.join("update-refs"),
                    format!("{local}\n{first}\n{initial}\n"),
                )
                .unwrap();
            }
            std::fs::write(checkout.join("README"), "uncommitted work\n").unwrap();
            let second = commit_on(&forge.repo_path("repo"), branch, "second-update");
            fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
                .result
                .unwrap();
            assert_eq!(git(&bare, &["rev-parse", &local]), first);
            assert_eq!(
                git(
                    &bare,
                    &["rev-parse", &format!("refs/remotes/origin/{branch}")]
                ),
                second
            );
            assert_eq!(git(&checkout, &["rev-parse", "HEAD"]), first);
            assert_eq!(
                std::fs::read_to_string(checkout.join("README")).unwrap(),
                "uncommitted work\n"
            );
        }
    }
}

#[test]
fn default_refresh_reports_an_agent_workdir_it_cannot_inspect() {
    let forge = TestForge::start(ForgeOptions::default());
    let initial = seed_repo(&forge, "repo");
    let (dir, bare) = runtime_clone(&forge, "repo");
    for (name, broken) in [("scratch", false), ("7", true)] {
        let checkout = dir.path().join("worktrees/clone").join(name);
        git(
            &bare,
            &["worktree", "add", "--detach", checkout.to_str().unwrap()],
        );
        std::fs::write(bare.join("worktrees").join(name).join("HEAD"), "ref:\n").unwrap();
        let before = git(&bare, &["rev-parse", "refs/heads/main"]);
        let remote = commit_on(&forge.repo_path("repo"), "main", name);
        let warnings = fetch_with_warnings(&bare, &forge.url("repo"), &token(), None, FAST, None)
            .result
            .unwrap();
        let now = git(&bare, &["rev-parse", "refs/heads/main"]);
        if broken {
            assert_eq!(
                warnings,
                [FetchWarning {
                    substep: FetchSubstep::LocalDefault,
                    cause: crate::types::RuntimeFailureCause::GitCommandFailed,
                }]
            );
            assert_eq!(now, before);
        } else {
            assert_eq!(warnings, []);
            assert_eq!(now, remote);
            assert_ne!(now, initial);
        }
    }
}

#[test]
fn tracking_fetch_preserves_symbolic_defaults() {
    let forge = TestForge::start(ForgeOptions::default());
    let initial = seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let repo = Repository::open_bare(&bare).unwrap();
    repo.reference_symbolic("refs/heads/main", "refs/heads/feature", true, "test")
        .unwrap();
    commit_on(&forge.repo_path("repo"), "main", "remote-update");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(
        repo.find_reference("refs/heads/main")
            .unwrap()
            .symbolic_target()
            .unwrap(),
        Some("refs/heads/feature")
    );
    assert_eq!(
        repo.refname_to_id("refs/heads/feature")
            .unwrap()
            .to_string(),
        initial
    );
}

#[test]
fn default_refresh_requires_successful_fetch_and_default_evidence() {
    let forge = TestForge::start(ForgeOptions::default());
    let initial = seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let repo = Repository::open_bare(&bare).unwrap();
    // Tracking evidence alone cannot identify the remote default.
    let other = commit_on(&bare, "feature", "tracking-only");
    repo.reference(
        "refs/remotes/origin/main",
        Oid::from_str(&other).unwrap(),
        true,
        "test",
    )
    .unwrap();
    refresh_local_default(&repo, None).unwrap();
    refresh_local_default(&repo, Some("refs/heads/absent")).unwrap();
    assert!(repo.find_reference("refs/heads/absent").is_err());
    assert_eq!(
        repo.refname_to_id("refs/heads/main").unwrap().to_string(),
        initial
    );
    let bad = Credential::Token {
        token: "wrong".into(),
        auth_scheme: crate::types::GitAuthScheme::GithubToken,
    };
    assert!(
        fetch_controlled(&bare, &forge.url("repo"), &bad, FAST, None)
            .result
            .is_err()
    );
    assert_eq!(
        repo.refname_to_id("refs/heads/main").unwrap().to_string(),
        initial
    );
}

#[test]
fn explicit_remote_head_lease_rejects_prefetched_external_movement_and_deletion() {
    for diverged in [false, true] {
        let forge = TestForge::start(ForgeOptions::default());
        let initial = seed_repo(&forge, "repo");
        if diverged {
            commit_on(&forge.repo_path("repo"), "feature", "expected-head");
        }
        let expected = forge_ref(&forge, "repo", "refs/heads/feature").unwrap();
        let (_dir, bare) = runtime_clone(&forge, "repo");
        let local = commit_on(&bare, "feature", "task-work");
        if diverged {
            git(
                &forge.repo_path("repo"),
                &["update-ref", "refs/heads/feature", &initial],
            );
        }
        let moved = commit_on(&forge.repo_path("repo"), "feature", "external-work");
        let result = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&expected),
            None,
            None,
            FAST,
            None,
        )
        .result;
        let error = result.unwrap_err();
        assert!(
            matches!(error, WorktreeCliError::ExpectedRemoteHeadMoved { actual: Some(ref actual), .. } if actual == &moved),
            "{error:?}"
        );
        assert_eq!(
            error.error_class(),
            crate::types::ErrorClass::RemoteHeadMoved
        );
        assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(moved));
        assert_eq!(git(&bare, &["rev-parse", "feature"]), local);
        git(
            &forge.repo_path("repo"),
            &["update-ref", "-d", "refs/heads/feature"],
        );
        let error = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&expected),
            None,
            None,
            FAST,
            None,
        )
        .result
        .unwrap_err();
        assert!(
            matches!(
                error,
                WorktreeCliError::ExpectedRemoteHeadMoved { actual: None, .. }
            ),
            "{error:?}"
        );
        assert!(forge_ref(&forge, "repo", "refs/heads/feature").is_none());
    }
}

#[test]
fn explicit_remote_head_lease_pushes_and_accepts_only_exact_already_landed_head() {
    let forge = TestForge::start(ForgeOptions::default());
    let expected = seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let local = commit_on(&bare, "feature", "task-work");
    for proof in [None, Some(local.as_str())] {
        let result = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&expected),
            proof,
            None,
            FAST,
            None,
        )
        .result;
        assert_eq!(result.unwrap(), local);
    }
    let next = commit_on(&bare, "feature", "task-work-next");
    let error = push_branch_with_permission(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        None,
        Some(&expected),
        None,
        None,
        FAST,
        None,
    )
    .result
    .unwrap_err();
    assert!(matches!(
        error,
        WorktreeCliError::ExpectedRemoteHeadMoved { .. }
    ));
    assert_eq!(
        push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&local),
            None,
            None,
            FAST,
            None,
        )
        .result
        .unwrap(),
        next
    );
}

#[test]
fn explicit_remote_head_lease_blocks_implicit_adoption_and_accepts_only_matching_proof() {
    let forge = TestForge::start(ForgeOptions::default());
    let lease = seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let push = |proof| {
        push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&lease),
            proof,
            None,
            FAST,
            None,
        )
        .result
    };
    assert_eq!(push(None).unwrap(), lease);
    let external = commit_on(&forge.repo_path("repo"), "feature", "external");
    git(
        &bare,
        &[
            "fetch",
            &forge.repo_path("repo").to_string_lossy(),
            "+refs/heads/feature:refs/heads/feature",
        ],
    );
    for proof in [None, Some(lease.as_str())] {
        let error = push(proof).unwrap_err();
        assert_eq!(
            error.error_class(),
            crate::types::ErrorClass::RemoteHeadMoved
        );
        assert!(matches!(
            error,
            WorktreeCliError::ExpectedRemoteHeadMoved { .. }
        ));
    }
    assert_eq!(push(Some(&external)).unwrap(), external);
    git(&bare, &["update-ref", "refs/heads/feature", &lease]);
    commit_on(&bare, "feature", "overwrite-without-external");
    assert_eq!(
        push(None).unwrap_err().error_class(),
        crate::types::ErrorClass::RemoteHeadMoved
    );
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(external)
    );
}

#[test]
fn explicit_remote_head_lease_is_typed_during_negotiation() {
    let forge = TestForge::start(ForgeOptions::default());
    let expected = seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    commit_on(&bare, "feature", "task-work");
    let remote_path = forge.repo_path("repo");
    let moved = std::sync::Arc::new(std::sync::Mutex::new(None));
    let moved_for_hook = moved.clone();
    let race_forge = TestForge::start(ForgeOptions {
        before_receive_pack: Some(Box::new(move || {
            *moved_for_hook.lock().unwrap() =
                Some(commit_on(&remote_path, "feature", "negotiation-race"));
        })),
        ..Default::default()
    });
    std::os::unix::fs::symlink(forge.repo_path("repo"), race_forge.repo_path("repo")).unwrap();
    let error = push_branch_with_permission(
        &bare,
        &race_forge.url("repo"),
        &token(),
        "feature",
        None,
        Some(&expected),
        None,
        None,
        FAST,
        None,
    )
    .result
    .unwrap_err();
    let actual = moved.lock().unwrap().clone().unwrap();
    assert!(
        matches!(error, WorktreeCliError::ExpectedRemoteHeadMoved { actual: Some(ref sha), .. } if sha == &actual),
        "{error:?}"
    );
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(actual)
    );
}

#[test]
fn explicit_remote_head_lease_negotiation_equality_requires_proof_not_just_a_refused_send() {
    for proof in [false, true] {
        let forge = TestForge::start(ForgeOptions::default());
        let lease = seed_repo(&forge, "repo");
        let (_dir, bare) = runtime_clone(&forge, "repo");
        let head = commit_on(&bare, "feature", "task-work");
        let remote = forge.repo_path("repo");
        git(
            &remote,
            &[
                "fetch",
                bare.to_str().unwrap(),
                "refs/heads/feature:refs/heads/preloaded",
            ],
        );
        let moved_remote = remote.clone();
        let moved_head = head.clone();
        let race_forge = TestForge::start(ForgeOptions {
            before_receive_pack: Some(Box::new(move || {
                git(
                    &moved_remote,
                    &["update-ref", "refs/heads/feature", &moved_head],
                );
            })),
            ..Default::default()
        });
        std::os::unix::fs::symlink(remote, race_forge.repo_path("repo")).unwrap();
        let result = push_branch_with_permission(
            &bare,
            &race_forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&lease),
            proof.then_some(head.as_str()),
            None,
            FAST,
            None,
        )
        .result;
        if proof {
            assert_eq!(result.unwrap(), head);
        } else {
            assert!(matches!(
                result.unwrap_err(),
                WorktreeCliError::ExpectedRemoteHeadMoved { .. }
            ));
        }
        assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(head));
    }
}

#[test]
fn explicit_remote_head_lease_reconciles_server_cas_refusal_and_already_landed() {
    use std::os::unix::fs::PermissionsExt;
    for landed in [false, true] {
        let forge = TestForge::start(ForgeOptions::default());
        let expected = seed_repo(&forge, "repo");
        let (_dir, bare) = runtime_clone(&forge, "repo");
        let intended = commit_on(&bare, "feature", "task-work");
        let remote = forge.repo_path("repo");
        let moved = if landed {
            git(
                &remote,
                &[
                    "fetch",
                    bare.to_str().unwrap(),
                    "refs/heads/feature:refs/heads/preloaded",
                ],
            );
            intended.clone()
        } else {
            commit_on(&remote, "feature", "server-concurrent-work")
        };
        git(&remote, &["update-ref", "refs/heads/feature", &expected]);
        let hook = remote.join("hooks/pre-receive");
        std::fs::write(&hook, format!("#!/bin/sh\ncat >/dev/null\nenv -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git update-ref refs/heads/feature {moved}\n")).unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let result = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&expected),
            None,
            None,
            FAST,
            None,
        )
        .result;
        if landed {
            assert_eq!(result.unwrap(), intended);
        } else {
            let error = result.unwrap_err();
            assert!(
                matches!(error, WorktreeCliError::ExpectedRemoteHeadMoved { actual: Some(ref actual), .. } if actual == &moved),
                "{error:?}"
            );
        }
        assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(moved));
    }
}

#[test]
fn explicit_remote_head_lease_ambiguous_send_reconciles_or_carries_exact_attempt_proof() {
    for landed in [false, true] {
        let forge = TestForge::start(ForgeOptions {
            truncate_push_reply: Some(landed),
            ..Default::default()
        });
        let lease = seed_repo(&forge, "repo");
        let (_dir, bare) = runtime_clone(&forge, "repo");
        let head = commit_on(&bare, "feature", "task-work");
        let result = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            "feature",
            None,
            Some(&lease),
            None,
            None,
            RetryPolicy {
                attempts: 1,
                backoffs: &[],
            },
            None,
        )
        .result;
        if landed {
            assert_eq!(result.unwrap(), head);
            assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(head));
        } else {
            let error = result.unwrap_err();
            assert!(
                matches!(&error, WorktreeCliError::PushUnconfirmed { attempted_head_sha, .. } if attempted_head_sha == &head),
                "{error:?}"
            );
            assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(lease));
        }
    }
}

#[test]
fn explicit_remote_head_lease_accepts_constructed_ref_branch_names() {
    let forge = TestForge::start(ForgeOptions::default());
    let expected = seed_repo(&forge, "repo");
    for branch in ["-release", "release+2026", "@"] {
        git(
            &forge.repo_path("repo"),
            &["update-ref", &format!("refs/heads/{branch}"), &expected],
        );
    }
    let (_dir, bare) = runtime_clone(&forge, "repo");
    for branch in ["-release", "release+2026", "@"] {
        let head = commit_on(&bare, branch, "task-work");
        assert_eq!(
            remote_branch_head(&bare, &forge.url("repo"), &token(), branch, FAST)
                .result
                .unwrap()
                .unwrap()
                .to_string(),
            expected
        );
        let pushed = push_branch_with_permission(
            &bare,
            &forge.url("repo"),
            &token(),
            branch,
            None,
            Some(&expected),
            None,
            Some("main"),
            FAST,
            None,
        )
        .result
        .unwrap();
        assert_eq!(pushed, head);
        assert_eq!(
            forge_ref(&forge, "repo", &format!("refs/heads/{branch}")),
            Some(head)
        );
    }
}

#[test]
fn explicit_remote_head_lease_precedes_the_pre_hook_merge_check() {
    let (forge, _dir, bare, expected) = forge_with_advanced_main(ForgeOptions::default());
    let intended = commit_file(&bare, "feature", "README", "feature rewrite\n");
    let moved = commit_on(&forge.repo_path("repo"), "feature", "external work");
    let error = check_mergeable(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        "main",
        Some(&expected),
        FAST,
    )
    .result
    .unwrap_err();
    assert!(
        matches!(error, WorktreeCliError::ExpectedRemoteHeadMoved { actual: Some(ref actual), .. } if actual == &moved),
        "{error:?}"
    );
    assert_eq!(forge_ref(&forge, "repo", "refs/heads/feature"), Some(moved));
    git(
        &forge.repo_path("repo"),
        &["fetch", bare.to_str().unwrap(), "refs/heads/feature"],
    );
    git(
        &forge.repo_path("repo"),
        &["update-ref", "refs/heads/feature", &intended],
    );
    check_mergeable(
        &bare,
        &forge.url("repo"),
        &token(),
        "feature",
        "main",
        Some(&expected),
        FAST,
    )
    .result
    .unwrap();
}

#[test]
fn mergeability_inspection_uses_exact_remote_refs_without_writing_them() {
    let (forge, _dir, bare, _) = forge_with_advanced_main(ForgeOptions::default());
    let conflict = commit_file(
        &forge.repo_path("repo"),
        "feature",
        "README",
        "feature rewrite\n",
    );
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    let before = git(&bare, &["show-ref"]);
    let remote_before = git(&forge.repo_path("repo"), &["show-ref"]);
    let (_, base, mergeable) = inspect_mergeability(&bare, "feature", "main", &conflict).unwrap();
    assert!(!mergeable);
    assert_eq!(Some(base), forge_ref(&forge, "repo", "refs/heads/main"));
    assert_eq!(git(&bare, &["show-ref"]), before);
    assert_eq!(git(&forge.repo_path("repo"), &["show-ref"]), remote_before);
    assert!(inspect_mergeability(&bare, "feature", "absent", &conflict).is_err());
    assert!(inspect_mergeability(&bare, "feature", "main", &"a".repeat(40)).is_err());
    let main = forge_ref(&forge, "repo", "refs/heads/main").unwrap();
    git(
        &forge.repo_path("repo"),
        &["update-ref", "refs/heads/feature", &main],
    );
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    assert!(
        inspect_mergeability(&bare, "feature", "main", &main)
            .unwrap()
            .2
    );
}

#[test]
fn preparation_percent_accounts_for_objects_and_deltas() {
    assert_eq!(transfer_percent(0, 0, 0, 0), None);
    assert_eq!(transfer_percent(50, 100, 0, 25), Some(40));
    assert_eq!(transfer_percent(100, 100, 25, 25), Some(100));
    assert_eq!(transfer_percent(200, 100, 0, 0), Some(100));
}

const LONG_PREPARATION_BACKOFF: [Duration; 1] = [Duration::from_secs(10)];

#[test]
fn preparation_cancellation_stops_retry_and_backoff() {
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let control = OperationControl {
        deadline: std::time::Instant::now() + Duration::from_secs(20),
        cancelled: vec![cancel.clone()],
        progress: None,
    };
    let started = std::time::Instant::now();
    let mut calls = 0;
    let result = with_retry_control(
        "prepare",
        RetryPolicy {
            attempts: 3,
            backoffs: &LONG_PREPARATION_BACKOFF,
        },
        None,
        Some(&control),
        LateSuccess::Refuse,
        || {
            calls += 1;
            cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            Err::<(), _>(git2::Error::from_str("connection reset"))
        },
    );
    assert!(result.result.is_err());
    assert_eq!(calls, 1);
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn preparation_clone_reports_transfer_progress_without_subprocess_credentials() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let dir = tempfile::tempdir().unwrap();
    let values = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = values.clone();
    let control = OperationControl {
        deadline: std::time::Instant::now() + Duration::from_secs(20),
        cancelled: vec![],
        progress: Some(std::sync::Arc::new(move |value| {
            observed.lock().unwrap().push(value)
        })),
    };
    clone_bare_controlled(
        &dir.path().join("repo.git"),
        &forge.url("repo"),
        &token(),
        FAST,
        Some(&control),
    )
    .result
    .unwrap();
    let values = values.lock().unwrap();
    assert!(!values.is_empty());
    assert!(values.windows(2).all(|pair| pair[0] <= pair[1]));
    assert_eq!(values.last(), Some(&100));
}

#[test]
fn transport_init_enables_gitdir_fsync() {
    init_tls_roots();
    assert!(
        FSYNC_GITDIR.load(std::sync::atomic::Ordering::Acquire),
        "every libgit2 ref, object and index write must be fsynced"
    );
}

/// What a VM kill leaves when the rename reached the journal but the data
/// did not: the loose ref exists with no content.
fn empty_loose_ref(bare: &Path, name: &str) {
    let path = bare.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, b"").unwrap();
}

fn heal_named(bare: &Path, names: &[&str]) -> ref_heal::HealReport {
    let bare = crate::safe_remove::PinnedRoot::admit(bare, false).unwrap();
    ref_heal::heal_named_refs(&bare, names)
}

fn ref_id(bare: &Path, name: &str) -> String {
    git2::Repository::open_bare(bare)
        .unwrap()
        .refname_to_id(name)
        .unwrap()
        .to_string()
}

#[test]
fn a_fetch_heals_an_empty_remote_tracking_ref() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let origin = forge.repo_path("repo");
    for packed in [false, true] {
        for bounded in [false, true] {
            let (_dir, bare) = runtime_clone(&forge, "repo");
            fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
                .result
                .unwrap();
            if packed {
                git(&bare, &["pack-refs", "--all"]);
            }
            empty_loose_ref(&bare, "refs/remotes/origin/main");
            let advanced = commit_on(&origin, "main", "advance");
            let result = if bounded {
                fetch_with_warnings(
                    &bare,
                    &forge.url("repo"),
                    &token(),
                    None,
                    FAST,
                    Some(FetchDeadline::from_unix_ms(u64::MAX)),
                )
                .result
                .map(|_| ())
            } else {
                fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None).result
            };
            result.unwrap_or_else(|error| {
                panic!("packed={packed} bounded={bounded}: fetch must heal: {error}")
            });
            assert_eq!(
                ref_id(&bare, "refs/remotes/origin/main"),
                advanced,
                "packed={packed} bounded={bounded}"
            );
        }
    }
}

#[test]
fn the_healer_restores_local_refs_only_from_a_named_source() {
    let forge = TestForge::start(ForgeOptions::default());
    let initial = seed_repo(&forge, "repo");
    let origin = forge.repo_path("repo");
    git(&origin, &["branch", "from-origin", "main"]);
    let (_dir, bare) = runtime_clone(&forge, "repo");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    git(&bare, &["branch", "from-packed", "main"]);
    git(&bare, &["pack-refs", "--all"]);
    // The clone copied `refs/heads/from-origin`; only origin may supply it.
    git(&bare, &["update-ref", "-d", "refs/heads/from-origin"]);
    git(
        &bare,
        &[
            "-c",
            "core.logAllRefUpdates=true",
            "branch",
            "from-reflog",
            "main",
        ],
    );
    let named = [
        "refs/heads/from-reflog",
        "refs/heads/from-packed",
        "refs/heads/from-origin",
        "refs/heads/lost",
        "refs/heads/held",
        "refs/unc/fork-captures/lost",
    ];
    git(
        &bare,
        &[
            "-c",
            "core.logAllRefUpdates=true",
            "branch",
            "unnamed",
            "main",
        ],
    );
    for name in named.into_iter().chain(["refs/heads/unnamed"]) {
        empty_loose_ref(&bare, name);
    }
    std::fs::write(bare.join("refs/heads/held.lock"), b"").unwrap();

    let report = heal_named(&bare, &named);

    let mut healed: Vec<_> = report
        .healed
        .iter()
        .map(|healed| (healed.name.as_str(), healed.action.clone()))
        .collect();
    healed.sort_by_key(|(name, _)| *name);
    assert_eq!(
        healed,
        [
            (
                "refs/heads/from-origin",
                ref_heal::HealAction::Restored {
                    oid: initial.clone(),
                    source: "origin tracking ref"
                }
            ),
            (
                "refs/heads/from-packed",
                ref_heal::HealAction::Unlinked {
                    source: "packed-refs"
                }
            ),
            (
                "refs/heads/from-reflog",
                ref_heal::HealAction::Restored {
                    oid: initial.clone(),
                    source: "reflog"
                }
            ),
        ]
    );
    for name in [
        "refs/heads/from-origin",
        "refs/heads/from-packed",
        "refs/heads/from-reflog",
    ] {
        assert_eq!(ref_id(&bare, name), initial, "{name}");
    }
    let mut unrecoverable = report.unrecoverable.clone();
    unrecoverable.sort();
    assert_eq!(
        unrecoverable,
        ["refs/heads/lost", "refs/unc/fork-captures/lost"]
    );
    assert_eq!(report.locked, ["refs/heads/held"]);
    for name in [
        "refs/heads/lost",
        "refs/unc/fork-captures/lost",
        "refs/heads/held",
        "refs/heads/held.lock",
        "refs/heads/unnamed",
    ] {
        assert_eq!(
            std::fs::read(bare.join(name)).unwrap(),
            b"",
            "{name} must be left as it was"
        );
    }
}

#[test]
fn a_local_branch_heals_from_a_remote_tracking_ref_healed_in_the_same_pass() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let origin = forge.repo_path("repo");
    git(&origin, &["branch", "topic", "main"]);
    let topic = commit_on(&origin, "topic", "topic");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    git(&bare, &["pack-refs", "--all"]);
    // `git pack-refs` packed the cloned `refs/heads/topic` too; this branch
    // has no packed entry and no reflog.
    git(&bare, &["update-ref", "-d", "refs/heads/topic"]);
    empty_loose_ref(&bare, "refs/heads/topic");
    empty_loose_ref(&bare, "refs/remotes/origin/topic");

    let report = heal_named(&bare, &["refs/heads/topic", "refs/remotes/origin/topic"]);

    assert_eq!(report.healed.len(), 2, "{report:?}");
    assert_eq!(ref_id(&bare, "refs/remotes/origin/topic"), topic);
    assert_eq!(ref_id(&bare, "refs/heads/topic"), topic);
}

#[test]
fn a_named_ref_behind_a_symlinked_folder_is_left_alone() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (dir, bare) = runtime_clone(&forge, "repo");
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("topic"), b"").unwrap();
    std::fs::create_dir_all(bare.join("refs/remotes/origin")).unwrap();
    std::os::unix::fs::symlink(&outside, bare.join("refs/remotes/origin/task")).unwrap();

    // Reached, a corrupt remote-tracking ref is always removed.
    let report = heal_named(&bare, &["refs/remotes/origin/task/topic"]);

    assert!(report.healed.is_empty(), "{report:?}");
    let left: Vec<_> = std::fs::read_dir(&outside)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(left, ["topic"]);
}

#[test]
fn corrupt_tags_are_kept_until_a_fetch_proves_the_remote_restores_them() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let origin = forge.repo_path("repo");
    git(&origin, &["tag", "t1", "main"]);
    git(&origin, &["tag", "-a", "t2", "-m", "t2", "main"]);
    git(&origin, &["branch", "release", "main"]);
    let released = commit_on(&origin, "release", "release");
    git(&origin, &["tag", "orphan", &released]);
    git(&origin, &["branch", "-D", "release"]);
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let expected: Vec<_> = ["refs/tags/t1", "refs/tags/t2", "refs/tags/orphan"]
        .into_iter()
        .map(|name| (name, ref_id(&bare, name)))
        .collect();
    for (name, _) in &expected {
        empty_loose_ref(&bare, name);
    }

    // The spawn-path heal has no proof any remote restores them.
    let report = heal_named(
        &bare,
        &expected.iter().map(|(name, _)| *name).collect::<Vec<_>>(),
    );
    assert!(report.healed.is_empty(), "{report:?}");
    for (name, _) in &expected {
        assert_eq!(std::fs::read(bare.join(name)).unwrap(), b"", "{name}");
    }

    // libgit2 reads a tag's old value only for a tag the remote advertises
    // and the fetch writes; every such tag comes back in one fetch.
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    for (name, id) in &expected {
        assert_eq!(&ref_id(&bare, name), id, "{name}");
    }
}

#[test]
fn a_fetch_neither_reads_nor_drops_an_unadvertised_corrupt_tag() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    // A tag the remote does not advertise is never read by the fetch.
    empty_loose_ref(&bare, "refs/tags/local-only");
    fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(
        std::fs::read(bare.join("refs/tags/local-only")).unwrap(),
        b""
    );
}

#[test]
fn loose_ref_validity_matches_libgit2() {
    let oid = "0123456789abcdef0123456789abcdef01234567";
    for (content, valid) in [
        (String::new(), false),
        ("\n".into(), false),
        ("ref: ".into(), false),
        ("ref: \n".into(), false),
        ("ref: refs/heads/main\n".into(), true),
        (oid.into(), true),
        (format!("{oid}\n"), true),
        (format!("{oid} trailing"), true),
        (oid[..39].into(), false),
        (format!("{oid}x"), false),
        (format!("{}g", &oid[..39]), false),
        ("\0".repeat(41), false),
    ] {
        assert_eq!(
            ref_heal::loose_ref_is_valid(content.as_bytes()),
            valid,
            "{content:?}"
        );
    }
}

#[test]
fn default_budget_only_without_caller_bounds() {
    assert!(default_deadline(None, None, GIT_NETWORK_OPERATION_TIMEOUT).is_some());
    let supplied = FetchDeadline(Instant::now());
    let control = OperationControl {
        deadline: Instant::now(),
        cancelled: vec![],
        progress: None,
    };
    assert!(default_deadline(None, Some(&control), GIT_NETWORK_OPERATION_TIMEOUT).is_none());
    assert_eq!(
        default_deadline(
            Some(supplied),
            Some(&control),
            GIT_NETWORK_OPERATION_TIMEOUT
        )
        .unwrap()
        .0,
        supplied.0
    );
    assert_eq!(
        default_deadline(Some(supplied), None, GIT_NETWORK_OPERATION_TIMEOUT)
            .unwrap()
            .0,
        supplied.0
    );
}

/// Clears the fetch seams when a test ends, panics included.
struct ResetSeams;

impl Drop for ResetSeams {
    fn drop(&mut self) {
        seams::DEADLINE_EXPIRED.with(|expired| expired.set(false));
        let hook = seams::TRANSFER_PROGRESS.with(|hook| hook.borrow_mut().take());
        drop(hook);
        seams::ENV.with(|env| env.borrow_mut().clear());
    }
}

fn force_deadline_expired(expired: bool) {
    seams::DEADLINE_EXPIRED.with(|flag| flag.set(expired));
}

fn on_transfer_progress(hook: impl FnMut(&git2::Progress<'_>) + 'static) {
    seams::TRANSFER_PROGRESS.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
}

fn test_control(deadline: Instant, cancelled: bool) -> OperationControl {
    OperationControl {
        deadline,
        cancelled: vec![std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
            cancelled,
        ))],
        progress: None,
    }
}

#[test]
fn only_cancellation_stops_a_fetch_that_resolves_deltas() {
    let _reset = ResetSeams;
    let later = Instant::now() + Duration::from_secs(60);
    let live = FetchDeadline(later);
    let elapsed = FetchDeadline(Instant::now());
    let open = test_control(later, false);
    let expired = test_control(Instant::now(), false);
    let cancelled = test_control(later, true);
    let cases = [
        (false, None, None, true),
        (false, Some(live), Some(&open), true),
        (false, Some(elapsed), None, false),
        (false, Some(elapsed), Some(&open), false),
        (false, None, Some(&expired), false),
        (false, Some(live), Some(&cancelled), false),
        (true, None, None, true),
        (true, Some(live), Some(&open), true),
        (true, Some(elapsed), None, true),
        (true, Some(elapsed), Some(&expired), true),
        (true, None, Some(&cancelled), false),
        (true, Some(live), Some(&cancelled), false),
    ];
    for (case, (indexing, deadline, control, expected)) in cases.into_iter().enumerate() {
        assert_eq!(
            may_continue(indexing, deadline, control),
            expected,
            "case {case}: indexing={indexing}"
        );
    }

    // The seam elapses every deadline and leaves cancellation alone.
    force_deadline_expired(true);
    assert!(!live.active());
    assert!(live.check().is_err());
    assert!(live.check_git().is_err());
    assert!(!open.active());
    assert!(!open.cancelled());
    assert!(cancelled.cancelled());
    assert!(!may_continue(false, Some(live), Some(&open)));
    assert!(may_continue(true, Some(live), Some(&open)));
    assert!(!may_continue(true, Some(live), Some(&cancelled)));
}

#[test]
fn late_success_is_kept_only_when_accepted() {
    let _reset = ResetSeams;
    let later = || Instant::now() + Duration::from_secs(60);
    for late_success in [LateSuccess::Accept, LateSuccess::Refuse] {
        // The deadline elapses, the control's deadline elapses, or a
        // cancellation flag is set while the attempt runs.
        for stop in ["deadline", "control deadline", "cancel"] {
            let operation = test_control(later(), false);
            let (deadline, control) = match stop {
                "deadline" => (Some(FetchDeadline(later())), None),
                _ => (None, Some(&operation)),
            };
            let mut calls = 0;
            let result = with_retry_control("fetch", FAST, deadline, control, late_success, || {
                calls += 1;
                match stop {
                    "cancel" => control.unwrap().cancelled[0]
                        .store(true, std::sync::atomic::Ordering::SeqCst),
                    _ => force_deadline_expired(true),
                }
                Ok(7)
            });
            force_deadline_expired(false);
            assert_eq!((calls, result.attempts), (1, 1), "{late_success:?} {stop}");
            match (late_success, stop) {
                (LateSuccess::Accept, "deadline" | "control deadline") => {
                    assert_eq!(result.result.unwrap(), 7, "{stop}")
                }
                (LateSuccess::Accept | LateSuccess::Refuse, _) => {
                    let error = result.result.unwrap_err();
                    assert!(
                        error.to_string().contains("deadline elapsed"),
                        "{stop}: {error}"
                    );
                    assert_eq!(error.error_class(), crate::types::ErrorClass::Transient);
                }
            }
        }

        // A failed attempt reports the deadline and starts no retry.
        let mut calls = 0;
        let result = with_retry_control(
            "fetch",
            FAST,
            Some(FetchDeadline(later())),
            None,
            late_success,
            || {
                calls += 1;
                force_deadline_expired(true);
                Err::<(), _>(git2::Error::new(
                    ErrorCode::GenericError,
                    ErrorClass::Net,
                    "connection reset",
                ))
            },
        );
        force_deadline_expired(false);
        assert_eq!((calls, result.attempts), (1, 1), "{late_success:?}");
        let error = result.result.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("fetch: FetchRepo execution deadline elapsed"),
            "{late_success:?}: {error}"
        );

        // No attempt starts after the deadline.
        let result = with_retry_control(
            "fetch",
            FAST,
            Some(FetchDeadline(Instant::now())),
            None,
            late_success,
            || -> Result<(), git2::Error> { panic!("an attempt started after the deadline") },
        );
        assert_eq!(result.attempts, 0);
        assert!(result.result.is_err());
    }
}

/// A forge repo, `clones` runtime clones with fresh tracking refs, then two
/// origin commits on `main` that each rewrite a ~64 KiB text file, so the
/// pack a fetch of `main` receives holds deltas. Returns the forge, the
/// clones, and origin's `main` before and after the commits.
fn forge_with_delta_pack(
    clones: usize,
) -> (
    TestForge,
    Vec<(tempfile::TempDir, std::path::PathBuf)>,
    String,
    String,
) {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let clones: Vec<_> = (0..clones)
        .map(|_| {
            let (dir, bare) = runtime_clone(&forge, "repo");
            fetch_controlled(&bare, &forge.url("repo"), &token(), FAST, None)
                .result
                .unwrap();
            (dir, bare)
        })
        .collect();
    let origin = forge.repo_path("repo");
    let before = ref_id(&origin, "refs/heads/main");
    let text = |revision: usize| -> String {
        (0..2048)
            .map(|line| {
                if line % 512 == 0 {
                    format!("line {line:05} at revision {revision}\n")
                } else {
                    format!("line {line:05} of the delta fixture\n")
                }
            })
            .collect()
    };
    commit_file(&origin, "main", "large.txt", &text(1));
    let after = commit_file(&origin, "main", "large.txt", &text(2));
    (forge, clones, before, after)
}

/// How a test bounds a bare-clone fetch: a `FetchDeadline` or an
/// `OperationControl`.
#[derive(Clone, Copy, Debug)]
enum FetchBound {
    Deadline,
    Control,
}

fn bounded_fetch(
    forge: &TestForge,
    bare: &Path,
    bound: FetchBound,
    control: &OperationControl,
) -> Attempted<()> {
    match bound {
        FetchBound::Deadline => without_fetch_warnings(fetch_with_warnings(
            bare,
            &forge.url("repo"),
            &token(),
            None,
            FAST,
            Some(FetchDeadline(Instant::now() + Duration::from_secs(60))),
        )),
        FetchBound::Control => {
            fetch_controlled(bare, &forge.url("repo"), &token(), FAST, Some(control))
        }
    }
}

#[test]
fn a_deadline_at_the_end_of_pack_receipt_fails_the_fetch_and_keeps_tracking_refs() {
    let (forge, clones, before, _) = forge_with_delta_pack(2);
    for (bound, (_dir, bare)) in [FetchBound::Deadline, FetchBound::Control]
        .into_iter()
        .zip(&clones)
    {
        let _reset = ResetSeams;
        let received = std::rc::Rc::new(Cell::new(false));
        let resolving = std::rc::Rc::new(Cell::new(false));
        on_transfer_progress({
            let (received, resolving) = (received.clone(), resolving.clone());
            move |stats| {
                if stats.total_deltas() > 0 {
                    resolving.set(true);
                } else if stats.total_objects() > 0
                    && stats.received_objects() == stats.total_objects()
                {
                    received.set(true);
                    force_deadline_expired(true);
                }
            }
        });
        let control = test_control(Instant::now() + Duration::from_secs(60), false);
        let result = bounded_fetch(&forge, bare, bound, &control);
        assert!(received.get(), "{bound:?}: the whole pack arrived");
        assert!(
            !resolving.get(),
            "{bound:?}: aborted before delta resolution"
        );
        let error = result.result.unwrap_err();
        assert!(
            error.to_string().contains("deadline elapsed"),
            "{bound:?}: {error}"
        );
        assert_eq!(error.error_class(), crate::types::ErrorClass::Transient);
        assert_eq!(
            result.attempts, 1,
            "{bound:?}: no attempt after the deadline"
        );
        assert_eq!(
            ref_id(bare, "refs/remotes/origin/main"),
            before,
            "{bound:?}"
        );
    }
}

#[test]
fn a_deadline_during_delta_resolution_lets_the_fetch_finish() {
    let (forge, clones, before, after) = forge_with_delta_pack(2);
    for (bound, (_dir, bare)) in [FetchBound::Deadline, FetchBound::Control]
        .into_iter()
        .zip(&clones)
    {
        let _reset = ResetSeams;
        let resolving = std::rc::Rc::new(Cell::new(false));
        on_transfer_progress({
            let resolving = resolving.clone();
            move |stats| {
                if stats.total_deltas() > 0 && !resolving.get() {
                    resolving.set(true);
                    force_deadline_expired(true);
                }
            }
        });
        let control = test_control(Instant::now() + Duration::from_secs(60), false);
        assert_eq!(ref_id(bare, "refs/remotes/origin/main"), before);
        let result = bounded_fetch(&forge, bare, bound, &control);
        assert!(resolving.get(), "{bound:?}: the pack must hold deltas");
        result
            .result
            .unwrap_or_else(|error| panic!("{bound:?}: {error}"));
        assert_eq!(result.attempts, 1, "{bound:?}");
        assert_eq!(ref_id(bare, "refs/remotes/origin/main"), after, "{bound:?}");
    }
}

#[test]
fn a_cancel_during_delta_resolution_fails_the_fetch() {
    let _reset = ResetSeams;
    let (forge, clones, before, _) = forge_with_delta_pack(1);
    let (_dir, bare) = &clones[0];
    let control = test_control(Instant::now() + Duration::from_secs(60), false);
    let cancel = control.cancelled[0].clone();
    let resolving = std::rc::Rc::new(Cell::new(false));
    on_transfer_progress({
        let resolving = resolving.clone();
        move |stats| {
            if stats.total_deltas() > 0 {
                resolving.set(true);
                cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    });
    let result = fetch_controlled(bare, &forge.url("repo"), &token(), FAST, Some(&control));
    assert!(resolving.get(), "the pack must hold deltas");
    let error = result.result.unwrap_err();
    assert!(error.to_string().contains("cancelled"), "{error}");
    assert_eq!(result.attempts, 1);
    assert_eq!(ref_id(bare, "refs/remotes/origin/main"), before);
}

#[test]
fn start_point_sha_fetches_non_tip_from_local_bare_remote() {
    let dir = tempfile::tempdir().unwrap();
    let remote_path = dir.path().join("remote.git");
    let remote = Repository::init_bare(&remote_path).unwrap();
    let sig = git2::Signature::now("test", "test@example.com").unwrap();
    let tree_id = remote.treebuilder(None).unwrap().write().unwrap();
    let tree = remote.find_tree(tree_id).unwrap();
    let first = remote
        .commit(Some("refs/heads/main"), &sig, &sig, "first", &tree, &[])
        .unwrap();
    let first_commit = remote.find_commit(first).unwrap();
    remote
        .commit(
            Some("refs/heads/main"),
            &sig,
            &sig,
            "tip",
            &tree,
            &[&first_commit],
        )
        .unwrap();
    remote.set_head("refs/heads/main").unwrap();
    let destination = dir.path().join("destination.git");
    let target = Repository::init_bare(&destination).unwrap();
    let sha = first.to_string().to_ascii_uppercase();
    let actual = fetch_start_point_controlled(
        &destination,
        remote_path.to_str().unwrap(),
        &Credential::None,
        &sha,
        FAST,
        None,
    )
    .unwrap();
    assert_eq!(actual, first.to_string());
    assert!(target.find_commit(first).is_ok());
    assert_eq!(
        target.references().unwrap().count(),
        0,
        "fetch does not create branch refs"
    );
}

#[test]
fn start_point_sha_refuses_cached_object_absent_on_target_and_non_commit() {
    let dir = tempfile::tempdir().unwrap();
    let remote_path = dir.path().join("remote.git");
    let remote = Repository::init_bare(&remote_path).unwrap();
    let destination = dir.path().join("destination.git");
    let target = Repository::init_bare(&destination).unwrap();
    let sig = git2::Signature::now("test", "test@example.com").unwrap();
    let remote_tree = remote.treebuilder(None).unwrap().write().unwrap();
    remote
        .commit(
            Some("refs/heads/main"),
            &sig,
            &sig,
            "unrelated remote",
            &remote.find_tree(remote_tree).unwrap(),
            &[],
        )
        .unwrap();
    remote.set_head("refs/heads/main").unwrap();
    let tree_id = target.treebuilder(None).unwrap().write().unwrap();
    let cached = target
        .commit(
            Some("refs/heads/retained"),
            &sig,
            &sig,
            "cached",
            &target.find_tree(tree_id).unwrap(),
            &[],
        )
        .unwrap();
    let target_head = target
        .find_reference("refs/heads/retained")
        .unwrap()
        .target();
    let error = fetch_start_point_controlled(
        &destination,
        remote_path.to_str().unwrap(),
        &Credential::None,
        &cached.to_string(),
        FAST,
        None,
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("StartPointShaFetchFailed"),
        "{error}"
    );
    assert_eq!(error.error_class(), crate::types::ErrorClass::Permanent);
    assert_eq!(
        target
            .find_reference("refs/heads/retained")
            .unwrap()
            .target(),
        target_head
    );
    let blob = remote.blob(b"not a commit").unwrap();
    remote
        .reference("refs/tags/blob", blob, false, "test")
        .unwrap();
    let error = fetch_start_point_controlled(
        &destination,
        remote_path.to_str().unwrap(),
        &Credential::None,
        &blob.to_string(),
        FAST,
        None,
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("StartPointShaMismatch"),
        "{error}"
    );
    assert!(target.find_blob(blob).is_err(), "verify before import");
}

#[test]
fn start_point_sha_fetch_refusal_is_permanent_safe_and_bounded() {
    let forge = TestForge::start(ForgeOptions::default());
    let sha = seed_repo(&forge, "repo");
    // This forge explicitly permits fetching a frozen SHA behind its tip.
    git(
        &forge.repo_path("repo"),
        &["config", "uploadpack.allowReachableSHA1InWant", "true"],
    );
    commit_on(&forge.repo_path("repo"), "main", "advanced tip");
    let root = tempfile::tempdir().unwrap();
    Repository::init_bare(root.path()).unwrap();
    assert_eq!(
        fetch_start_point_controlled(root.path(), &forge.url("repo"), &token(), &sha, FAST, None)
            .unwrap(),
        sha
    );
    // A cached commit never bypasses a new target-remote refusal.
    forge.set_faults([Fault::Status(403)]);
    let error =
        fetch_start_point_controlled(root.path(), &forge.url("repo"), &token(), &sha, FAST, None)
            .unwrap_err();
    assert!(error.to_string().contains("StartPointShaFetchFailed"));
    assert!(!error.to_string().contains(TOKEN));
    assert_eq!(error.error_class(), crate::types::ErrorClass::Permanent);
    let control = OperationControl {
        deadline: Instant::now() - Duration::from_secs(1),
        cancelled: vec![],
        progress: None,
    };
    let start = Instant::now();
    assert!(fetch_start_point_controlled(
        root.path(),
        &forge.url("repo"),
        &token(),
        &sha,
        FAST,
        Some(&control)
    )
    .is_err());
    assert!(start.elapsed() < Duration::from_secs(1));
    let cancelled = OperationControl {
        deadline: Instant::now() + Duration::from_secs(10),
        cancelled: vec![std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
            true,
        ))],
        progress: None,
    };
    let events = forge.events().len();
    assert!(fetch_start_point_controlled(
        root.path(),
        &forge.url("repo"),
        &token(),
        &sha,
        FAST,
        Some(&cancelled)
    )
    .is_err());
    assert_eq!(
        forge.events().len(),
        events,
        "cancelled spawn must not access remote"
    );
}

fn verified_token(forge: &TestForge, path: &str, repository_id: &str) -> Credential {
    let binding = crate::repo::RepoBinding::new(
        &forge.url(path),
        crate::types::GitProviderKind::Gitlab,
        &format!("https://localhost:{}", forge.port),
        repository_id,
    )
    .unwrap();
    Credential::for_repository(
        &binding,
        TOKEN,
        Some(crate::types::GitAuthScheme::GitlabPrivateToken),
        Some(&crate::types::RepoProbeCredential {
            git_token: "separate-read-token".into(),
            auth_scheme: crate::types::GitAuthScheme::GitlabPrivateToken,
        }),
        None,
    )
    .unwrap()
}

#[test]
fn same_host_redirect_cannot_connect_to_another_repository() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "team/wrong");
    let (_dir, bare) = runtime_clone(&forge, "team/wrong");
    forge.set_repository_identity(31, "team/right");
    forge.set_read_token("separate-read-token");
    forge.redirect_repository("team/right", "team/wrong");
    let before = forge.events().len();
    let url = forge.url("team/right");
    let credential = verified_token(&forge, "team/right", "31");
    let runtime = tokio::runtime::Runtime::new().unwrap();
    runtime
        .block_on(runtime.spawn_blocking(move || {
            let fetched = fetch_controlled(&bare, &url, &credential, FAST, None).result;
            assert!(fetched
                .unwrap_err()
                .to_string()
                .contains("redirect refused"));
            let head = remote_branch_head(&bare, &url, &credential, "feature", FAST).result;
            assert!(head.unwrap_err().to_string().contains("redirect refused"));
        }))
        .unwrap();
    let traffic = forge.events();
    assert!(
        matches!(
            traffic[before..],
            [
                Event::Probe { status: 200, .. },
                Event::Redirected { .. },
                Event::Probe { status: 200, .. },
                Event::Redirected { .. },
            ]
        ),
        "unexpected redirect traffic: {:?}",
        &traffic[before..]
    );
}

fn seed_candidate(branch: &str, commit: u8, time: i64) -> SeedCandidate {
    SeedCandidate {
        branch: branch.to_owned(),
        commit: Oid::from_bytes(&[commit; 20]).unwrap(),
        time,
    }
}

fn oids(bytes: impl IntoIterator<Item = u8>) -> Vec<Oid> {
    bytes
        .into_iter()
        .map(|byte| Oid::from_bytes(&[byte; 20]).unwrap())
        .collect()
}

#[test]
fn seeds_put_the_default_branch_first_then_the_newest_tips() {
    let candidates = [
        seed_candidate("old", 1, 100),
        seed_candidate("main", 2, 50),
        seed_candidate("new", 3, 300),
        seed_candidate("tie-b", 4, 200),
        seed_candidate("tie-a", 5, 200),
        seed_candidate("same-commit-as-new", 3, 300),
    ];
    assert_eq!(
        select_seeds(&candidates, Some("main")),
        oids([2, 3, 5, 4, 1])
    );
    // Without a default branch among the candidates: newest first, ties by
    // branch name.
    assert_eq!(select_seeds(&candidates, None), oids([3, 5, 4, 1, 2]));
    assert_eq!(
        select_seeds(&candidates, Some("absent")),
        oids([3, 5, 4, 1, 2])
    );
    assert!(select_seeds(&[], Some("main")).is_empty());
}

#[test]
fn seeds_stop_at_the_cap_and_keep_the_default_branch() {
    let mut candidates: Vec<SeedCandidate> = (1..=30u8)
        .map(|n| seed_candidate(&format!("dev/{n:02}"), n, 1_000 + i64::from(n)))
        .collect();
    candidates.push(seed_candidate("main", 100, 0));
    let seeds = select_seeds(&candidates, Some("main"));
    assert_eq!(seeds.len(), NEGOTIATION_SEED_CAP);
    // `main`, then the 19 newest `dev` tips.
    assert_eq!(seeds, oids(std::iter::once(100).chain((12..=30).rev())));
    // Duplicate commits do not use up the cap.
    let mut repeated = candidates.clone();
    repeated.extend((1..=30u8).map(|n| seed_candidate(&format!("copy/{n:02}"), n, 5_000)));
    assert_eq!(
        select_seeds(&repeated, Some("main")).len(),
        NEGOTIATION_SEED_CAP
    );
}

#[test]
fn negotiated_refspecs_are_the_forced_tracking_forms() {
    for refspec in [
        "+refs/heads/*:refs/remotes/origin/*",
        "+refs/heads/main:refs/remotes/origin/main",
        "+refs/heads/release/v1:refs/remotes/origin/release/v1",
    ] {
        assert!(TrackingRefspec::parse(refspec).is_ok(), "{refspec}");
    }
    for refspec in [
        "refs/heads/*:refs/remotes/origin/*",
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
        "+refs/heads/*:refs/remotes/origin/main",
        "+refs/heads/a*:refs/remotes/origin/a*",
        "+refs/heads/main",
        "0123456789abcdef0123456789abcdef01234567",
    ] {
        assert!(TrackingRefspec::parse(refspec).is_err(), "{refspec}");
    }
    let glob = TrackingRefspec::parse("+refs/heads/*:refs/remotes/origin/*").unwrap();
    assert_eq!(
        glob.destination_of(b"refs/heads/a/b").as_deref(),
        Some(&b"refs/remotes/origin/a/b"[..])
    );
    assert_eq!(
        glob.destination_of(b"refs/heads/caf\xe9").as_deref(),
        Some(&b"refs/remotes/origin/caf\xe9"[..])
    );
    assert_eq!(glob.destination_of(b"refs/tags/v1"), None);
    assert_eq!(
        glob.source_of(b"refs/remotes/origin/HEAD").as_deref(),
        Some(&b"refs/heads/HEAD"[..])
    );
    let exact = TrackingRefspec::parse("+refs/heads/main:refs/remotes/origin/main").unwrap();
    assert_eq!(exact.destination_of(b"refs/heads/main/x"), None);
}

/// A commit in `repo` whose tree is `base`'s tree (empty without one) plus
/// `files`, committed at `time`; `branch` points at it when given.
fn commit_at(
    repo: &git2::Repository,
    branch: Option<&str>,
    base: Option<Oid>,
    parents: &[Oid],
    files: &[(String, String)],
    time: i64,
) -> Oid {
    let base_tree = base.map(|oid| repo.find_commit(oid).unwrap().tree().unwrap());
    let mut builder = repo.treebuilder(base_tree.as_ref()).unwrap();
    for (path, content) in files {
        let blob = repo.blob(content.as_bytes()).unwrap();
        builder.insert(path, blob, 0o100644).unwrap();
    }
    let tree = repo.find_tree(builder.write().unwrap()).unwrap();
    let signature = git2::Signature::new("t", "t@example.com", &git2::Time::new(time, 0)).unwrap();
    let parents: Vec<git2::Commit<'_>> = parents
        .iter()
        .map(|oid| repo.find_commit(*oid).unwrap())
        .collect();
    let parents: Vec<&git2::Commit<'_>> = parents.iter().collect();
    let message = files.first().map_or("commit", |(path, _)| path.as_str());
    let oid = repo
        .commit(None, &signature, &signature, message, &tree, &parents)
        .unwrap();
    if let Some(branch) = branch {
        repo.reference(&format!("refs/heads/{branch}"), oid, true, "test")
            .unwrap();
    }
    oid
}

/// Writes a commit-graph of `bare` in the format libgit2 reads: without
/// generation-data chunks, which libgit2 rejects as unrecognized.
fn write_commit_graph(bare: &Path) {
    git(
        bare,
        &[
            "-c",
            "commitGraph.generationVersion=1",
            "commit-graph",
            "write",
            "--reachable",
        ],
    );
    assert!(bare.join("objects/info/commit-graph").is_file());
}

#[test]
fn a_negotiation_repository_walks_only_its_seeds() {
    for commit_graph in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let real = Repository::init_bare(dir.path()).unwrap();
        let file = |name: &str| vec![(name.to_owned(), name.to_owned())];
        let root = commit_at(&real, None, None, &[], &file("root"), 1_000);
        let middle = commit_at(&real, None, Some(root), &[root], &file("middle"), 2_000);
        let tip = commit_at(
            &real,
            Some("x"),
            Some(middle),
            &[middle],
            &file("tip"),
            3_000,
        );
        let side = commit_at(&real, Some("y"), Some(root), &[root], &file("side"), 4_000);
        let merge = commit_at(
            &real,
            Some("z"),
            Some(tip),
            &[tip, side],
            &file("merge"),
            5_000,
        );
        if commit_graph {
            write_commit_graph(dir.path());
        }
        // Candidates `tip` and `side`; only `tip` is a seed. `merge` is a
        // ref of the bare clone, not of the negotiation repository.
        let scratch = NegotiationRepo::create(&real, &[tip, side], &[tip]).unwrap();
        let mut walk = scratch.repo.revwalk().unwrap();
        walk.push_glob("refs/*").unwrap();
        let walked: Vec<Oid> = walk.map(Result::unwrap).collect();
        assert_eq!(walked, [tip], "commit-graph={commit_graph}");
        // The bare clone's objects are shared, history and all.
        assert!(scratch.repo.find_commit(merge).is_ok());
        // The caller's handle keeps its own graph-backed, ungrafted view.
        let mut walk = real.revwalk().unwrap();
        walk.push(tip).unwrap();
        assert_eq!(walk.count(), 3, "commit-graph={commit_graph}");
        let path = scratch.repo.path().to_owned();
        drop(scratch);
        assert!(!path.exists());
    }
}

const EXTRA_ROOT_COMMITS: usize = 30;
const NEWER_BRANCHES: usize = 24;

/// A forge `repo` whose `main` merged a second root history of
/// [`EXTRA_ROOT_COMMITS`] commits, three objects each, which no other branch
/// reaches. [`NEWER_BRANCHES`] `dev/NN` branches fork from the seed commit,
/// each with two commits newer than `main`, so a date-ordered walk over a
/// clone's refs reaches 20 `dev` commits before `main`. Returns the forge, the
/// object count of the second history and `main`'s commit time.
fn forge_with_extra_root() -> (TestForge, usize, i64) {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let origin = git2::Repository::open_bare(forge.repo_path("repo")).unwrap();
    let seed = origin.refname_to_id("refs/heads/main").unwrap();
    let time = origin.find_commit(seed).unwrap().time().seconds() + 10_000;
    let mut extra: Option<Oid> = None;
    let mut files = Vec::new();
    for n in 0..EXTRA_ROOT_COMMITS {
        let file = (format!("extra-{n:02}.txt"), format!("extra root {n}\n"));
        let parents: Vec<Oid> = extra.into_iter().collect();
        extra = Some(commit_at(
            &origin,
            None,
            extra,
            &parents,
            std::slice::from_ref(&file),
            time - 5_000 + n as i64,
        ));
        files.push(file);
    }
    commit_at(
        &origin,
        Some("main"),
        Some(seed),
        &[seed, extra.unwrap()],
        &files,
        time,
    );
    for n in 0..NEWER_BRANCHES {
        let branch = format!("dev/{n:02}");
        let first = commit_at(
            &origin,
            None,
            Some(seed),
            &[seed],
            &[(format!("dev-{n:02}-a.txt"), format!("{branch} a\n"))],
            time + 100 + n as i64,
        );
        commit_at(
            &origin,
            Some(&branch),
            Some(first),
            &[first],
            &[(format!("dev-{n:02}-b.txt"), format!("{branch} b\n"))],
            time + 200 + n as i64,
        );
    }
    (forge, 3 * EXTRA_ROOT_COMMITS, time)
}

/// Advance `branch` of `origin` by one commit adding `path`, at `time`.
fn advance_at(origin: &Path, branch: &str, path: &str, time: i64) -> String {
    let repo = git2::Repository::open_bare(origin).unwrap();
    let tip = repo.refname_to_id(&format!("refs/heads/{branch}")).unwrap();
    commit_at(
        &repo,
        Some(branch),
        Some(tip),
        &[tip],
        &[(path.to_owned(), format!("{branch} {path}\n"))],
        time,
    )
    .to_string()
}

fn pack_indexes(bare: &Path) -> std::collections::BTreeSet<std::path::PathBuf> {
    std::fs::read_dir(bare.join("objects/pack"))
        .unwrap()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "idx"))
        .collect()
}

/// Objects in the packs `bare` gained since `before`, from the last entry of
/// each new version-2 index's fanout table.
fn objects_in_new_packs(
    bare: &Path,
    before: &std::collections::BTreeSet<std::path::PathBuf>,
) -> usize {
    pack_indexes(bare)
        .difference(before)
        .map(|index| {
            let bytes = std::fs::read(index).unwrap();
            assert_eq!(&bytes[..8], b"\xfftOc\0\0\0\x02", "{}", index.display());
            let last = 8 + 255 * 4;
            u32::from_be_bytes(bytes[last..last + 4].try_into().unwrap()) as usize
        })
        .sum()
}

fn tracking_fetch_direct(bare: &Path, url: &str) {
    let repo = Repository::open_bare(bare).unwrap();
    fetch_attempt(
        &repo,
        url,
        &token(),
        &["+refs/heads/*:refs/remotes/origin/*"],
        AutotagOption::Auto,
        Some(FetchDeadline(Instant::now() + Duration::from_secs(60))),
        None,
        DeadlineScope::WholeAttempt,
        Transfer::Direct,
    )
    .unwrap();
}

#[test]
fn a_fetch_offers_the_default_branch_behind_many_newer_branches() {
    let (forge, extra_objects, time) = forge_with_extra_root();
    let url = forge.url("repo");
    let clone = |fetched: bool, commit_graph: bool| {
        let (dir, bare) = runtime_clone(&forge, "repo");
        if fetched {
            fetch_controlled(&bare, &url, &token(), FAST, None)
                .result
                .unwrap();
        }
        if commit_graph {
            write_commit_graph(&bare);
        }
        (dir, bare)
    };
    // Tracking refs from an earlier fetch; only the clone's local branches;
    // and tracking refs with a commit-graph, which libgit2's walk reads
    // parents from.
    let negotiated = [
        ("tracking refs", clone(true, false)),
        ("after clone", clone(false, false)),
        ("commit-graph", clone(true, true)),
    ];
    let direct = [
        ("tracking refs", clone(true, false)),
        ("after clone", clone(false, false)),
    ];
    let next = advance_at(&forge.repo_path("repo"), "main", "next.txt", time + 1_000);

    for (case, (_dir, bare)) in &negotiated {
        let before = pack_indexes(bare);
        fetch_controlled(bare, &url, &token(), FAST, None)
            .result
            .unwrap();
        let received = objects_in_new_packs(bare, &before);
        assert!(
            received < extra_objects,
            "{case}: {received} objects, the second root has {extra_objects}"
        );
        assert_eq!(ref_id(bare, "refs/remotes/origin/main"), next, "{case}");
    }
    // libgit2's own negotiation offers 20 `dev` commits and stops there, so
    // the remote resends the second root's history.
    for (case, (_dir, bare)) in &direct {
        let before = pack_indexes(bare);
        tracking_fetch_direct(bare, &url);
        let received = objects_in_new_packs(bare, &before);
        assert!(
            received >= extra_objects,
            "{case}: {received} objects, the second root has {extra_objects}"
        );
        assert_eq!(ref_id(bare, "refs/remotes/origin/main"), next, "{case}");
    }
}

/// `name -> target` of the direct refs under `prefix`.
fn direct_refs(repo: &Path, prefix: &str) -> std::collections::BTreeMap<String, String> {
    let repo = git2::Repository::open_bare(repo).unwrap();
    let refs = repo
        .references_glob(&format!("{prefix}*"))
        .unwrap()
        .flatten()
        .filter_map(|reference| {
            let name = reference.name().ok()?.strip_prefix(prefix)?.to_owned();
            Some((name, reference.target()?.to_string()))
        })
        .collect();
    refs
}

#[test]
fn a_fetch_applies_more_updated_branches_than_it_offers_haves() {
    let (forge, _, time) = forge_with_extra_root();
    let url = forge.url("repo");
    let origin = forge.repo_path("repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();

    for n in 0..NEWER_BRANCHES {
        advance_at(
            &origin,
            &format!("dev/{n:02}"),
            &format!("dev-{n:02}-c.txt"),
            time + 2_000 + n as i64,
        );
    }
    advance_at(&origin, "main", "next.txt", time + 3_000);
    git(&origin, &["branch", "fresh", "dev/00"]);
    git(&origin, &["branch", "-D", "feature"]);
    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();

    let tracking = direct_refs(&bare, "refs/remotes/origin/");
    assert_eq!(tracking, direct_refs(&origin, "refs/heads/"));
    assert!(tracking.len() > NEGOTIATION_SEED_CAP);
    let local = Repository::open_bare(&bare).unwrap();
    assert_eq!(
        local
            .find_reference("refs/remotes/origin/HEAD")
            .unwrap()
            .symbolic_target()
            .unwrap(),
        Some("refs/remotes/origin/main")
    );
}

#[test]
fn verified_transport_streams_git_and_reprobes_after_reassignment() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "team/project");
    forge.set_repository_identity(31, "team/project");
    forge.set_read_token("separate-read-token");
    let url = forge.url("team/project");
    let credential = verified_token(&forge, "team/project", "31");
    let dir = tempfile::tempdir().unwrap();
    let bare = dir.path().join("repo.git");
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let (bare, url, credential) = runtime
        .block_on(runtime.spawn_blocking(move || {
            clone_bare_controlled(&bare, &url, &credential, FAST, None)
                .result
                .unwrap();
            let lease = remote_branch_head(&bare, &url, &credential, "feature", FAST)
                .result
                .unwrap()
                .unwrap()
                .to_string();
            let head = commit_file(&bare, "feature", "data.txt", "a verified push");
            assert_eq!(
                push_branch_with_permission(
                    &bare,
                    &url,
                    &credential,
                    "feature",
                    None,
                    Some(&lease),
                    None,
                    None,
                    FAST,
                    None,
                )
                .result
                .unwrap(),
                head,
            );
            (bare, url, credential)
        }))
        .unwrap();
    assert!(forge.events().iter().any(|e| matches!(e, Event::Served {
        method, path, status: 200, ..
    } if method == "POST" && path.ends_with("git-receive-pack"))));
    let before = forge.events().len();
    let expected = git(&bare, &["rev-parse", "refs/remotes/origin/feature"]);
    forge.set_faults([Fault::Reassign(32)]);
    let error = runtime
        .block_on(runtime.spawn_blocking(move || {
            let error = fetch_controlled(&bare, &url, &credential, FAST, None)
                .result
                .unwrap_err();
            assert_eq!(
                git(&bare, &["rev-parse", "refs/remotes/origin/feature"]),
                expected
            );
            error
        }))
        .unwrap();
    assert!(
        error.to_string().contains("identity or path differs"),
        "{error}"
    );
    let traffic = forge.events();
    assert!(
        matches!(
            traffic[before..],
            [
                Event::Probe { status: 200, .. },
                Event::Fault {
                    fault: Fault::Reassign(32),
                    ..
                },
                Event::Probe { status: 200, .. },
            ]
        ),
        "no Git request may follow the failed retry probe: {:?}",
        &traffic[before..]
    );
}

#[test]
fn a_fetch_applies_branches_prunes_and_follows_only_new_tags() {
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let url = forge.url("repo");
    let origin = forge.repo_path("repo");
    git(&origin, &["tag", "kept", "main"]);
    let (_dir, bare) = runtime_clone(&forge, "repo");
    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();
    let kept = ref_id(&bare, "refs/tags/kept");
    let feature = ref_id(&bare, "refs/remotes/origin/feature");

    let main = commit_on(&origin, "main", "advance");
    git(&origin, &["tag", "-f", "kept", "main"]);
    git(&origin, &["tag", "fresh", "main"]);
    git(
        &origin,
        &["tag", "-a", "annotated", "-m", "annotated", "main"],
    );
    git(&origin, &["branch", "topic", "main"]);
    let topic = commit_on(&origin, "topic", "topic");
    git(&origin, &["branch", "unmerged", "main"]);
    let unreached = commit_on(&origin, "unmerged", "unreached");
    git(&origin, &["tag", "unreached", &unreached]);
    git(&origin, &["branch", "-D", "unmerged", "feature"]);

    // An exact refresh of a branch origin no longer has fails and leaves its
    // tracking ref to the next full fetch.
    let error = fetch_with_warnings(&bare, &url, &token(), Some("feature"), FAST, None)
        .result
        .expect_err("origin has no feature");
    assert!(
        error
            .to_string()
            .contains("requested remote branch not found"),
        "{error}"
    );
    assert_eq!(ref_id(&bare, "refs/remotes/origin/feature"), feature);

    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();
    let local = Repository::open_bare(&bare).unwrap();
    assert_eq!(ref_id(&bare, "refs/remotes/origin/main"), main);
    assert_eq!(ref_id(&bare, "refs/remotes/origin/topic"), topic);
    assert_eq!(
        local
            .refname_to_id("refs/remotes/origin/feature")
            .unwrap_err()
            .code(),
        ErrorCode::NotFound
    );
    assert_eq!(
        local
            .find_reference("refs/remotes/origin/HEAD")
            .unwrap()
            .symbolic_target()
            .unwrap(),
        Some("refs/remotes/origin/main")
    );
    // New tags on fetched commits arrive; an existing tag keeps its value and
    // a tag on a commit the fetch did not bring stays away.
    assert_eq!(ref_id(&bare, "refs/tags/fresh"), main);
    assert_eq!(
        ref_id(&bare, "refs/tags/annotated"),
        ref_id(&origin, "refs/tags/annotated")
    );
    assert_eq!(ref_id(&bare, "refs/tags/kept"), kept);
    assert_ne!(ref_id(&origin, "refs/tags/kept"), kept);
    assert_eq!(
        local
            .refname_to_id("refs/tags/unreached")
            .unwrap_err()
            .code(),
        ErrorCode::NotFound
    );

    // A fetch without tags applies none.
    git(&origin, &["tag", "untracked", "topic"]);
    let topic = commit_on(&origin, "topic", "topic again");
    fetch_with_warnings(&bare, &url, &token(), Some("topic"), FAST, None)
        .result
        .unwrap();
    assert_eq!(ref_id(&bare, "refs/remotes/origin/topic"), topic);
    assert_eq!(
        local
            .refname_to_id("refs/tags/untracked")
            .unwrap_err()
            .code(),
        ErrorCode::NotFound
    );
}

/// Runs the git CLI in `dir` with `args`, which may hold ref names that are
/// not UTF-8. Returns stdout when git succeeded.
fn git_raw(dir: &Path, args: &[&[u8]]) -> Option<String> {
    use std::os::unix::ffi::OsStrExt;
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args.iter().map(|arg| std::ffi::OsStr::from_bytes(arg)))
        .output()
        .unwrap();
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// Points the ref `name`, given as raw bytes, at `target` in `repo`.
fn update_raw_ref(repo: &Path, name: &[u8], target: &str) {
    git_raw(repo, &[b"update-ref", name, target.as_bytes()]).expect("git update-ref");
}

/// The target of the ref `name`, given as raw bytes, in `repo`.
fn raw_ref_id(repo: &Path, name: &[u8]) -> Option<String> {
    git_raw(repo, &[b"rev-parse", b"--verify", b"--quiet", name])
}

#[test]
fn a_remote_with_non_utf8_ref_names_clones_and_fetches_every_ref() {
    let forge = TestForge::start(ForgeOptions::default());
    let feature = seed_repo(&forge, "repo");
    let url = forge.url("repo");
    let origin = forge.repo_path("repo");
    let main = ref_id(&origin, "refs/heads/main");
    // A branch and a tag migrated from a Latin-1 repository: `café` with
    // `é` as the single byte 0xE9.
    update_raw_ref(&origin, b"refs/heads/caf\xe9", &main);
    update_raw_ref(&origin, b"refs/tags/caf\xe9", &main);

    // A clone transfers directly; libgit2 applies every advertised ref, as
    // `git clone --bare` does.
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let branches = |pairs: &[(&str, &str)]| -> std::collections::BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(name, oid)| ((*name).to_owned(), (*oid).to_owned()))
            .collect()
    };
    assert_eq!(
        direct_refs(&bare, "refs/heads/"),
        branches(&[("feature", &feature), ("main", &main)])
    );
    assert_eq!(raw_ref_id(&bare, b"refs/heads/caf\xe9"), Some(main.clone()));
    assert_eq!(raw_ref_id(&bare, b"refs/tags/caf\xe9"), Some(main.clone()));

    // A full negotiated fetch applies and prunes refs whatever their names'
    // encoding, as libgit2 does: the non-UTF-8 branch advances and a new
    // non-UTF-8 tag is followed, and a non-UTF-8 tracking ref whose branch
    // origin does not advertise is pruned.
    update_raw_ref(&bare, b"refs/remotes/origin/gon\xe9", &feature);
    let main = commit_on(&origin, "main", "advance");
    git(&origin, &["branch", "topic", "main"]);
    git(&origin, &["tag", "fresh", "main"]);
    update_raw_ref(&origin, b"refs/heads/caf\xe9", &main);
    update_raw_ref(&origin, b"refs/tags/fr\xe9sh", &main);
    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(
        direct_refs(&bare, "refs/remotes/origin/"),
        branches(&[("feature", &feature), ("main", &main), ("topic", &main)])
    );
    assert_eq!(ref_id(&bare, "refs/tags/fresh"), main);
    assert_eq!(
        raw_ref_id(&bare, b"refs/remotes/origin/caf\xe9"),
        Some(main.clone())
    );
    assert_eq!(raw_ref_id(&bare, b"refs/tags/fr\xe9sh"), Some(main.clone()));
    assert_eq!(raw_ref_id(&bare, b"refs/remotes/origin/gon\xe9"), None);
    let origin_head = || {
        Repository::open_bare(&bare)
            .unwrap()
            .find_reference("refs/remotes/origin/HEAD")
            .unwrap()
            .symbolic_target_bytes()
            .map(<[u8]>::to_vec)
    };
    assert_eq!(
        origin_head().as_deref(),
        Some(&b"refs/remotes/origin/main"[..])
    );

    // An exact fetch of an unrelated UTF-8 branch updates its tracking ref.
    let feature = commit_on(&origin, "feature", "feature advance");
    fetch_with_warnings(&bare, &url, &token(), Some("feature"), FAST, None)
        .result
        .unwrap();
    assert_eq!(ref_id(&bare, "refs/remotes/origin/feature"), feature);

    // A remote HEAD moved to a non-UTF-8 branch moves `origin/HEAD` with it,
    // so `origin/HEAD` never names the former default. The local default,
    // named as UTF-8, is left as it was.
    git_raw(&origin, &[b"symbolic-ref", b"HEAD", b"refs/heads/caf\xe9"]).unwrap();
    let local_main = ref_id(&bare, "refs/heads/main");
    let main = commit_on(&origin, "main", "advance again");
    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(ref_id(&bare, "refs/remotes/origin/main"), main);
    assert_eq!(
        origin_head().as_deref(),
        Some(&b"refs/remotes/origin/caf\xe9"[..])
    );
    assert_eq!(ref_id(&bare, "refs/heads/main"), local_main);
    assert_ne!(local_main, main);

    // Once origin deletes the non-UTF-8 branch, the fetch prunes its tracking
    // ref.
    git(&origin, &["symbolic-ref", "HEAD", "refs/heads/main"]);
    git_raw(&origin, &[b"update-ref", b"-d", b"refs/heads/caf\xe9"]).unwrap();
    fetch_controlled(&bare, &url, &token(), FAST, None)
        .result
        .unwrap();
    assert_eq!(raw_ref_id(&bare, b"refs/remotes/origin/caf\xe9"), None);
    assert_eq!(ref_id(&bare, "refs/remotes/origin/main"), main);
    assert_eq!(
        origin_head().as_deref(),
        Some(&b"refs/remotes/origin/main"[..])
    );
}

#[test]
fn a_refresh_past_its_deadline_at_indexing_checks_against_the_moved_base() {
    let forge = TestForge::start(ForgeOptions::default());
    let feature = seed_repo(&forge, "repo");
    let url = forge.url("repo");
    let origin = forge.repo_path("repo");
    let clones = [runtime_clone(&forge, "repo"), runtime_clone(&forge, "repo")];
    for (_dir, bare) in &clones {
        commit_file(bare, "feature", "large.txt", "the feature's own file\n");
        check_mergeable(bare, &url, &token(), "feature", "main", None, FAST)
            .result
            .expect("the preflight check passes");
    }
    // The base moves after the preflight; its pack holds deltas.
    let text = |revision: usize| -> String {
        (0..2048)
            .map(|line| {
                if line % 512 == 0 {
                    format!("line {line:05} at revision {revision}\n")
                } else {
                    format!("line {line:05} of the delta fixture\n")
                }
            })
            .collect()
    };
    commit_file(&origin, "main", "large.txt", &text(1));
    let moved = commit_file(&origin, "main", "large.txt", &text(2));

    for (operation, (_dir, bare)) in ["check", "push"].into_iter().zip(&clones) {
        let _reset = ResetSeams;
        let resolving = std::rc::Rc::new(Cell::new(false));
        on_transfer_progress({
            let resolving = resolving.clone();
            move |stats| {
                if stats.total_deltas() > 0 && !resolving.get() {
                    resolving.set(true);
                    force_deadline_expired(true);
                }
            }
        });
        let result = match operation {
            "check" => check_mergeable(bare, &url, &token(), "feature", "main", None, FAST)
                .result
                .map(|()| String::new()),
            _ => checked_push(&forge, bare),
        };
        assert!(resolving.get(), "{operation}: the pack must hold deltas");
        match result {
            Err(WorktreeCliError::MergeConflict { paths, .. }) => {
                assert_eq!(paths, ["large.txt".to_string()], "{operation}");
            }
            other => panic!("{operation}: expected a merge conflict, got {other:?}"),
        }
        assert_eq!(
            ref_id(bare, "refs/remotes/origin/main"),
            moved,
            "{operation}"
        );
    }
    assert!(!forge.events().iter().any(
        |event| matches!(event, Event::Served { path, .. } if path.contains("git-receive-pack"))
    ));
    assert_eq!(
        forge_ref(&forge, "repo", "refs/heads/feature"),
        Some(feature)
    );
}

#[test]
fn bare_clone_fetches_use_the_runtime_proxy() {
    let _reset = ResetSeams;
    let forge = TestForge::start(ForgeOptions::default());
    seed_repo(&forge, "repo");
    let url = forge.url("repo");
    let (_dir, bare) = runtime_clone(&forge, "repo");
    let proxy = CaptureListener::start();
    seams::ENV.with(|env| {
        *env.borrow_mut() = vec![
            (
                "HTTPS_PROXY",
                Some(format!("http://127.0.0.1:{}", proxy.port)),
            ),
            ("https_proxy", None),
            ("ALL_PROXY", None),
            ("all_proxy", None),
            ("NO_PROXY", None),
            ("no_proxy", None),
        ]
    });
    let served = forge.events().len();
    let repo = Repository::open_bare(&bare).unwrap();
    for (attempt, transfer) in [Transfer::Direct, Transfer::Negotiated]
        .into_iter()
        .enumerate()
    {
        let result = fetch_attempt(
            &repo,
            &url,
            &token(),
            &["+refs/heads/*:refs/remotes/origin/*"],
            AutotagOption::Auto,
            Some(FetchDeadline(Instant::now() + Duration::from_secs(60))),
            None,
            DeadlineScope::UntilIndexing,
            transfer,
        );
        assert!(result.is_err(), "{transfer:?}: the proxy drops connections");
        assert!(proxy.count() > attempt, "{transfer:?}: {}", proxy.count());
    }
    assert_eq!(forge.events().len(), served, "{:?}", forge.events());
}

#[test]
fn a_fetch_redirected_across_origins_withholds_the_credential_despite_hostile_config() {
    let target = TestForge::start(ForgeOptions::default());
    seed_repo(&target, "repo");
    let (_dir, bare) = runtime_clone(&target, "repo");
    let redirecting = TestForge::start(ForgeOptions {
        redirect_to: Some(format!("https://localhost:{}", target.port)),
        ..Default::default()
    });
    let authenticated = target.authenticated_requests();
    let proxied = hostile_global_proxy().count();
    let error = fetch_controlled(&bare, &redirecting.url("repo"), &token(), FAST, None)
        .result
        .expect_err("cross-origin redirect must not authenticate");
    assert!(error.to_string().contains("credential withheld"), "{error}");
    assert_eq!(
        target.authenticated_requests(),
        authenticated,
        "{:?}",
        target.events()
    );
    assert!(redirecting
        .events()
        .iter()
        .all(|event| matches!(event, Event::Redirected { .. })));
    assert_eq!(hostile_global_proxy().count(), proxied);
}
