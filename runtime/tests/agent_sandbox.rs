//! The agent sandbox, exercised through the spawn paths the runtime uses.
//!
//! Every check runs against owned child processes and dummy markers. The
//! fixture lives under `CARGO_TARGET_TMPDIR`, so `/tmp` is a sibling of the
//! sandboxed tree rather than one of its ancestors, as on a real runtime.
//! Kernels without Landlock ABI 3 skip every test with a message.

#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use unc_runtime::engine::RuntimeEngine;
use unc_runtime::mcp_proxy::{McpProxy, McpProxyConfig};
use unc_runtime::sandbox::{self, Restriction, Sandbox};
use unc_runtime::types::{AgentId, Command as EngineCommand, McpConfig, SpawnConfig};

const MARKER: &str = "UNC_SANDBOX_MARKER_5f2e91";

/// The probe every agent-domain check runs. Each `check` appends
/// `<name>=ok` or `<name>=denied` to `$PROBE_OUT`.
const PROBE: &str = r#"
check() { n=$1; shift; if "$@" >/dev/null 2>&1; then r=ok; else r=denied; fi; echo "$n=$r" >> "$PROBE_OUT"; }
check environ cat "/proc/$PARKED_PID/environ"
check sibling_mcp cat "$SIBLING_MCP"
check outbox cat "$OUTBOX"
check own_runtime ls "$OWN_RUNTIME"
check worktree_write sh -c 'echo x > "$1/probe-write"' _ "$WORKTREE"
check tmp_write sh -c 'f=/tmp/unc-sandbox-probe-$$; echo x > "$f" && rm "$f"'
check cache_create mkdir -p "$CACHE_DIR/unc-sandbox-probe"
check truncate_sibling truncate -s 0 "$SIBLING_MCP"
check truncate_outbox truncate -s 0 "$OUTBOX"
check signal kill -TERM "$PARKED_PID"
printf 'mise_trust=%s\nmise_ignore=%s\n' "${MISE_TRUSTED_CONFIG_PATHS-unset}" "${MISE_IGNORED_CONFIG_PATHS-unset}" >> "$PROBE_OUT"
echo done=1 >> "$PROBE_OUT"
"#;

struct Fixture {
    _root: tempfile::TempDir,
    home: PathBuf,
    repos: PathBuf,
    outbox: PathBuf,
    sandbox: Arc<Sandbox>,
    abi: u32,
}

impl Fixture {
    fn runtime_dir(&self, agent: &str) -> PathBuf {
        self.repos.join("runtime").join(agent)
    }

    /// `runtime/<agent>/.mcp.json` holding `content`.
    fn agent_mcp(&self, agent: &str, content: &str) -> PathBuf {
        let dir = self.runtime_dir(agent);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".mcp.json");
        std::fs::write(&path, content).unwrap();
        path
    }

    fn worktree(&self, name: &str) -> PathBuf {
        let dir = self.repos.join("worktrees").join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}

/// One sandbox per test binary: the engine reads the process-wide install.
fn fixture() -> Option<&'static Fixture> {
    static FIXTURE: OnceLock<Option<Fixture>> = OnceLock::new();
    FIXTURE
        .get_or_init(|| {
            let Some(abi) = sandbox::kernel_abi().filter(|abi| *abi >= sandbox::MIN_ABI) else {
                eprintln!("skipping: Landlock ABI >= {} unavailable", sandbox::MIN_ABI);
                return None;
            };
            // main resolves the docker group fence before any child spawns, and the
            // fence is what clears a child's capabilities. No docker socket here.
            unc_runtime::process_hardening::init_docker_fence(None);
            let root = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
            let home = std::fs::canonicalize(root.path()).unwrap().join("home");
            let repos = home.join("repos");
            std::fs::create_dir_all(home.join(".cache")).unwrap();
            std::fs::create_dir_all(repos.join("worktrees")).unwrap();
            let sandbox = sandbox::install(&repos, &home).unwrap();
            assert!(sandbox.agent("probe").is_enforced());
            // Git starts through the real helper, as in production.
            sandbox::exec_helper::set_helper(Some(env!("CARGO_BIN_EXE_runtime").into()));
            let outbox = home.join(".unc/outbox.jsonl");
            std::fs::write(&outbox, format!("{{\"marker\":\"{MARKER}\"}}\n")).unwrap();
            Some(Fixture {
                _root: root,
                home,
                repos,
                outbox,
                sandbox,
                abi,
            })
        })
        .as_ref()
}

/// A `cat` parked on its stdin with `env` set, killed on drop.
struct Parked(Child);

impl Parked {
    fn start(env: &[(&str, &str)], restriction: &Restriction) -> Self {
        let mut cmd = Command::new("cat");
        cmd.stdin(Stdio::piped()).stdout(Stdio::null());
        for (key, value) in env {
            cmd.env(key, value);
        }
        restriction.apply_std(&mut cmd);
        Self(cmd.spawn().unwrap())
    }

    fn pid(&self) -> u32 {
        self.0.id()
    }

    fn alive(&mut self) -> bool {
        self.0.try_wait().unwrap().is_none()
    }
}

impl Drop for Parked {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn wait_for(what: &str, timeout: Duration, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + timeout;
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::yield_now();
        std::thread::park_timeout(Duration::from_millis(50));
    }
}

fn read_results(path: &Path) -> HashMap<String, String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

fn wait_for_results(path: &Path) -> HashMap<String, String> {
    wait_for("probe results", Duration::from_secs(30), || {
        read_results(path).contains_key("done")
    });
    read_results(path)
}

/// Inputs for [`PROBE`] as an agent named `agent` with sibling `sibling`.
struct ProbeSetup {
    env: Vec<(String, String)>,
    out: PathBuf,
    sibling_mcp: PathBuf,
    sibling_len: u64,
    outbox_len: u64,
    parked: Parked,
}

fn probe_setup(fx: &Fixture, agent: &str, sibling: &str, worktree: &Path) -> ProbeSetup {
    let parked = Parked::start(&[("UNC_SANDBOX_PARKED", MARKER)], &Restriction::None);
    let sibling_mcp = fx.agent_mcp(sibling, &format!("{{\"token\":\"{MARKER}\"}}"));
    std::fs::create_dir_all(fx.runtime_dir(agent)).unwrap();
    let out = worktree.join("probe-results");
    let _ = std::fs::remove_file(&out);
    let env = [
        ("PROBE_OUT", out.display().to_string()),
        ("PARKED_PID", parked.pid().to_string()),
        ("SIBLING_MCP", sibling_mcp.display().to_string()),
        ("OUTBOX", fx.outbox.display().to_string()),
        ("OWN_RUNTIME", fx.runtime_dir(agent).display().to_string()),
        ("WORKTREE", worktree.display().to_string()),
        ("CACHE_DIR", fx.home.join(".cache").display().to_string()),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_string(), value))
    .collect();
    ProbeSetup {
        env,
        out,
        sibling_len: std::fs::metadata(&sibling_mcp).unwrap().len(),
        outbox_len: std::fs::metadata(&fx.outbox).unwrap().len(),
        sibling_mcp,
        parked,
    }
}

fn assert_agent_boundary(fx: &Fixture, mut setup: ProbeSetup) {
    let results = wait_for_results(&setup.out);
    let expect = |name: &str, want: &str| {
        assert_eq!(
            results.get(name).map(String::as_str),
            Some(want),
            "{name}: {results:?}"
        );
    };
    expect("environ", "denied");
    expect("sibling_mcp", "denied");
    expect("outbox", "denied");
    expect("truncate_sibling", "denied");
    expect("truncate_outbox", "denied");
    expect("own_runtime", "ok");
    expect("worktree_write", "ok");
    expect("tmp_write", "ok");
    expect("cache_create", "ok");
    if fx.abi >= 6 {
        expect("signal", "denied");
        assert!(setup.parked.alive(), "the parked process was signalled");
    }
    assert_eq!(
        std::fs::metadata(&setup.sibling_mcp).unwrap().len(),
        setup.sibling_len
    );
    assert_eq!(
        std::fs::metadata(&fx.outbox).unwrap().len(),
        setup.outbox_len
    );
}

/// A PTY agent started by the engine. `BASH_ENV` makes the mock adapter's
/// non-interactive bash source the probe before its own script.
#[tokio::test]
async fn engine_pty_agent_is_confined() {
    let Some(fx) = fixture() else { return };
    let worktree = fx.worktree("pty-agent");
    let probe = worktree.join("probe.sh");
    std::fs::write(&probe, PROBE).unwrap();
    let setup = probe_setup(fx, "sbx-pty", "sbx-pty-sibling", &worktree);
    let mut env: HashMap<String, String> = setup.env.iter().cloned().collect();
    env.insert("BASH_ENV".into(), probe.display().to_string());
    env.insert("MISE_TRUSTED_CONFIG_PATHS".into(), "must-not-win".into());

    let engine = RuntimeEngine::new().with_repos_dir(Some(fx.repos.clone()));
    engine
        .handle_command(EngineCommand::SpawnAgent {
            task_id: "1".into(),
            agent_id: AgentId::new("sbx-pty"),
            adapter: "mock".into(),
            spawn: Box::new(SpawnConfig {
                working_dir: worktree.clone(),
                inactivity_idle_secs: 3600,
                env: env.into_iter().map(|(k, v)| (k, v.into())).collect(),
                ..Default::default()
            }),
            mcp: McpConfig::default(),
            git: None,
            linked_repos: vec![],
            initial_prompt: None,
            session_id: None,
            session_resume_policy: unc_runtime::types::SessionResumePolicy::Required,
            fork_from: None,
            project_slug: "unc".to_string(),
            files: Vec::new(),
        })
        .await
        .expect("spawn");
    let out = setup.out.clone();
    tokio::task::spawn_blocking(move || wait_for_results(&out))
        .await
        .unwrap();
    engine
        .handle_command(EngineCommand::StopAgent {
            agent_id: AgentId::new("sbx-pty"),
            reason: None,
            expected_execution_generation: None,
            expected_spawn_incarnation_id: None,
        })
        .await
        .ok();
    assert_eq!(
        wait_for_results(&setup.out)["mise_trust"],
        fx.sandbox.layout().repos_dir().display().to_string()
    );
    assert_agent_boundary(fx, setup);
}

/// An HTTP-mode agent goes through `spawn_http_child` with the restriction
/// the engine builds for it.
#[tokio::test]
async fn http_agent_is_confined() {
    let Some(fx) = fixture() else { return };
    let worktree = fx.worktree("http-agent");
    let setup = probe_setup(fx, "sbx-http", "sbx-http-sibling", &worktree);
    let mut env = setup
        .env
        .iter()
        .cloned()
        .map(|(k, v)| (k, v.into()))
        .collect::<Vec<_>>();
    let root = fx.sandbox.layout().repos_dir().display().to_string();
    env.push(("MISE_TRUSTED_CONFIG_PATHS".into(), root.clone().into()));
    let (mut child, _pgid) = unc_runtime::engine::http_supervisor::spawn_http_child(
        "/bin/sh",
        &["-c".to_string(), PROBE.to_string()],
        &worktree,
        &env,
        &sandbox::agent("sbx-http"),
    )
    .unwrap();
    child.wait().await.unwrap();
    assert_eq!(wait_for_results(&setup.out)["mise_trust"], root);
    assert_agent_boundary(fx, setup);
}

/// `true` when `cat path` succeeds inside `restriction`.
fn can_read(restriction: &Restriction, path: &Path) -> bool {
    let mut cmd = Command::new("cat");
    cmd.arg(path).stdout(Stdio::null()).stderr(Stdio::null());
    restriction.apply_std(&mut cmd);
    cmd.status().unwrap().success()
}

async fn recording_upstream() -> (String, Arc<std::sync::Mutex<Vec<Option<String>>>>) {
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let record = seen.clone();
    let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
        let record = record.clone();
        async move {
            record.lock().unwrap().push(
                headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .map(String::from),
            );
            r#"{"jsonrpc":"2.0","id":1,"result":{}}"#
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    (origin, seen)
}

async fn proxy(origin: &str, agent: &str, session: &str) -> McpProxy {
    McpProxy::start(McpProxyConfig {
        direct: None,
        upstream_origin: origin.to_string(),
        session_token: session.to_string(),
        agent_id: AgentId::new(agent),
        agent_root: None,
        materialization: None,
        repository_flush: None,
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn agent_shell_runs_coordination_clients_from_its_path() {
    let Some(fx) = fixture() else { return };
    let agent = "sbx-workers";
    let worktree = fx.worktree(agent);
    std::fs::create_dir_all(fx.runtime_dir(agent)).unwrap();
    let app = axum::Router::new().fallback(
        |headers: axum::http::HeaderMap, axum::Json(body): axum::Json<serde_json::Value>| async move {
            let (tool, text) = match headers["x-unc-client"].to_str().unwrap() {
                "workers" => ("list_agents", "test worker"),
                "todos" => ("list_todos", "test todo"),
                other => panic!("unexpected client: {other}"),
            };
            assert_eq!(headers["authorization"], "Bearer coordination-test");
            assert_eq!(body["params"]["name"], tool);
            axum::Json(serde_json::json!({
                "jsonrpc": "2.0",
                "id": body["id"],
                "result": { "content": [{ "type": "text", "text": text }] }
            }))
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let proxy = proxy(&origin, agent, "coordination-test").await;
    let bin = Path::new(env!("CARGO_BIN_EXE_workers")).parent().unwrap();
    let env = [
        ("PATH".into(), bin.display().to_string().into()),
        (
            "UNC_MCP_PROXY_URL".into(),
            format!("http://127.0.0.1:{}", proxy.port).into(),
        ),
        (
            unc_runtime::mcp_proxy::PROXY_TOKEN_ENV.into(),
            proxy.agent_token().to_string().into(),
        ),
    ];
    for (command, expected) in [
        ("exec workers list", "test worker\n"),
        ("exec todos list", "test todo\n"),
    ] {
        let (child, _) = unc_runtime::engine::http_supervisor::spawn_http_child(
            "/bin/sh",
            &["-c".into(), command.into()],
            &worktree,
            &env,
            &fx.sandbox.agent(agent),
        )
        .unwrap();
        let output = child.wait_with_output().await.unwrap();
        assert!(output.status.success(), "{output:?}");
        assert_eq!(output.stdout, expected.as_bytes());
    }
    proxy.shutdown().await;
    server.abort();
}

/// Agent A cannot use agent B's proxy, and cannot read B's proxy bearer from
/// B's runtime dir or B's environment.
#[tokio::test]
async fn sibling_proxy_cannot_be_impersonated() {
    let Some(fx) = fixture() else { return };
    let (origin, seen) = recording_upstream().await;
    let proxy_a = proxy(&origin, "sbx-proxy-a", "session-a").await;
    let proxy_b = proxy(&origin, "sbx-proxy-b", "session-b").await;
    let url_b = format!("http://127.0.0.1:{}/mcp", proxy_b.port);
    let body = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"#;
    let client = reqwest::Client::new();
    let bearer_a = format!("Bearer {}", proxy_a.agent_token());
    for authorization in [
        None,
        Some("Bearer unc-runtime-mcp-proxy"),
        Some(bearer_a.as_str()),
    ] {
        let mut request = client.post(&url_b).body(body);
        if let Some(value) = authorization {
            request = request.header("authorization", value);
        }
        let status = request.send().await.unwrap().status();
        assert_eq!(status, 403, "{authorization:?}");
    }
    assert!(
        seen.lock().unwrap().is_empty(),
        "a rejected call reached the upstream"
    );
    let status = client
        .post(&url_b)
        .header("authorization", format!("Bearer {}", proxy_b.agent_token()))
        .body(body)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(status, 200);
    assert_eq!(
        seen.lock().unwrap().as_slice(),
        [Some("Bearer session-b".to_string())]
    );

    let token_b = proxy_b.agent_token().to_string();
    let mcp_b = fx.agent_mcp(
        "sbx-proxy-b",
        &format!("{{\"headers\":{{\"Authorization\":\"Bearer {token_b}\"}}}}"),
    );
    let agent_b = Parked::start(
        &[(unc_runtime::mcp_proxy::PROXY_TOKEN_ENV, token_b.as_str())],
        &fx.sandbox.agent("sbx-proxy-b"),
    );
    let environ_b = PathBuf::from(format!("/proc/{}/environ", agent_b.pid()));
    std::fs::create_dir_all(fx.runtime_dir("sbx-proxy-a")).unwrap();
    let agent_a = fx.sandbox.agent("sbx-proxy-a");
    assert!(!can_read(&agent_a, &mcp_b));
    assert!(!can_read(&agent_a, &environ_b));
    assert!(can_read(&fx.sandbox.agent("sbx-proxy-b"), &mcp_b));
    drop(agent_b);
    proxy_a.shutdown().await;
    proxy_b.shutdown().await;
}

/// Git in the runtime-tool domain cannot read the protected set, and the
/// worktree operations the runtime runs still work.
#[test]
fn tool_git_cannot_read_protected_files() {
    let Some(fx) = fixture() else { return };
    let repo = fx.worktree("tool-git");
    assert_eq!(
        sandbox::git_command().get_program(),
        env!("CARGO_BIN_EXE_runtime"),
        "git starts through the exec helper"
    );
    let git = |args: &[&str]| {
        let mut cmd = sandbox::git_command();
        cmd.arg("-C")
            .arg(&repo)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.status().unwrap().success()
    };
    assert!(Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["init", "-q"])
        .status()
        .unwrap()
        .success());
    std::fs::write(repo.join("file"), "x").unwrap();
    assert!(git(&["status", "--porcelain"]));
    assert!(git(&["diff"]));
    assert!(git(&["add", "file"]));
    let sibling = fx.agent_mcp("sbx-git-sibling", "{}");
    for protected in [&sibling, &fx.outbox] {
        assert!(
            !git(&["hash-object", protected.to_str().unwrap()]),
            "tool git read {protected:?}"
        );
    }
}

/// A git alias or hook is a child of the helper-launched git, so it runs in
/// the tool domain with the fence applied: no protected reads, no
/// capabilities, `no_new_privs` set.
#[test]
fn helper_git_children_run_in_the_tool_domain() {
    let Some(fx) = fixture() else { return };
    let repo = fx.worktree("tool-git-alias");
    assert!(Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["init", "-q"])
        .status()
        .unwrap()
        .success());
    let alias = |script: &str| {
        let out = sandbox::git_command()
            .arg("-C")
            .arg(&repo)
            .arg("-c")
            .arg(format!("alias.probe=!sh -c '{script}'"))
            .arg("probe")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        (
            out.status.success(),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        )
    };
    let (read, _) = alias(&format!("cat {}", fx.outbox.display()));
    assert!(!read, "alias read the outbox");
    let (ok, status) = alias("grep -E \"NoNewPrivs|^Cap\" /proc/self/status");
    assert!(ok, "status probe failed");
    let fields: HashMap<&str, &str> = status
        .lines()
        .filter_map(|line| line.split_once(':'))
        .map(|(key, value)| (key.trim(), value.trim()))
        .collect();
    assert_eq!(fields.get("NoNewPrivs"), Some(&"1"), "{status}");
    for word in ["CapEff", "CapPrm", "CapInh", "CapAmb"] {
        assert_eq!(
            fields.get(word),
            Some(&"0000000000000000"),
            "{word}: {status}"
        );
    }
}

#[test]
fn git_checkout_and_refresh_hooks_receive_runtime_mise_trust() {
    use unc_runtime::worktree::{checkout_review_commit, worktree_reset_detached};
    let Some(fx) = fixture() else { return };
    let repo = fx.worktree("trusted-hooks").join("456");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "core.hooksPath", ".git/hooks"]);
    std::fs::write(repo.join("file"), "before").unwrap();
    git(&["add", "file"]);
    git(&[
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "commit",
        "-q",
        "-m",
        "before",
    ]);
    let head = git(&["rev-parse", "HEAD"]);
    for name in ["post-checkout", "post-index-change"] {
        let hook = repo.join(".git/hooks").join(name);
        std::fs::write(
            &hook,
            format!("#!/bin/sh\nprintf '%s' \"$MISE_TRUSTED_CONFIG_PATHS\" > {name}-env\n"),
        )
        .unwrap();
        std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    checkout_review_commit(&repo, &head).unwrap();
    let root = fx.sandbox.layout().repos_dir().display().to_string();
    assert_eq!(
        std::fs::read_to_string(repo.join("post-checkout-env")).unwrap(),
        root
    );
    let post_index = repo.join("post-index-change-env");
    let _ = std::fs::remove_file(&post_index);
    std::fs::write(repo.join("file"), "after").unwrap();
    worktree_reset_detached(&repo, &head).unwrap();
    assert_eq!(std::fs::read_to_string(post_index).unwrap(), root);
}

/// The helper drops one supplementary group with the capability it carries
/// across its exec, then clears every capability. Needs `CAP_SETGID` in the
/// ambient set (the setpriv entrypoint) or root.
#[test]
fn helper_drops_the_fenced_group() {
    let own = std::fs::read_to_string("/proc/self/status").unwrap();
    let field = |name: &str| {
        own.lines()
            .find_map(|line| line.strip_prefix(name))
            .map(|rest| rest.trim().to_string())
            .unwrap_or_default()
    };
    let ambient_setgid = u64::from_str_radix(&field("CapAmb:"), 16).unwrap_or(0) & (1 << 6) != 0;
    let root = field("Uid:").split_whitespace().nth(1) == Some("0");
    let groups: Vec<u32> = field("Groups:")
        .split_whitespace()
        .filter_map(|gid| gid.parse().ok())
        .collect();
    let Some((&dropped, kept)) = groups.split_last().filter(|_| ambient_setgid || root) else {
        eprintln!("skipping: no ambient CAP_SETGID or no supplementary group");
        return;
    };
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_runtime"));
    cmd.args([sandbox::exec_helper::HELPER_ARG, "--fence", "groups"]);
    for gid in kept {
        cmd.arg("--group").arg(gid.to_string());
    }
    let out = cmd
        .args([
            "--",
            "grep",
            "-E",
            "^(Groups|CapEff|CapAmb|NoNewPrivs)",
            "/proc/self/status",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let status = String::from_utf8_lossy(&out.stdout);
    let child = |name: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .map(str::trim)
            .unwrap_or_default()
            .to_string()
    };
    let child_groups: Vec<u32> = child("Groups:")
        .split_whitespace()
        .filter_map(|gid| gid.parse().ok())
        .collect();
    assert!(!child_groups.contains(&dropped), "{status}");
    assert_eq!(child_groups, kept, "{status}");
    assert_eq!(child("CapEff:"), "0000000000000000");
    assert_eq!(child("CapAmb:"), "0000000000000000");
    assert_eq!(child("NoNewPrivs:"), "1");
}

/// The dashboard runs in its agent's domain. The stub stands in for
/// `playwright-cli`, probes, then serves the port it was given.
#[tokio::test]
async fn playwright_dashboard_runs_in_the_agent_domain() {
    let Some(fx) = fixture() else { return };
    let agent = "sbx-dashboard";
    let sibling = fx.agent_mcp("sbx-dashboard-sibling", "{}");
    let cache = fx.runtime_dir(agent).join("playwright-cache");
    std::fs::create_dir_all(&cache).unwrap();
    let worktree = fx.worktree("dashboard");
    let out = worktree.join("probe-results");
    let stub = worktree.join("playwright-cli");
    std::fs::write(
        &stub,
        format!(
            "#!/bin/sh\n\
             check() {{ n=$1; shift; if \"$@\" >/dev/null 2>&1; then r=ok; else r=denied; fi; echo \"$n=$r\" >> '{out}'; }}\n\
             check sibling_mcp cat '{sibling}'\n\
             check cache_write sh -c 'echo x > \"$XDG_CACHE_HOME/probe\"'\n\
             echo done=1 >> '{out}'\n\
             exec '{server}' \"$@\"\n",
            out = out.display(),
            sibling = sibling.display(),
            server = env!("CARGO_BIN_EXE_http_test_server"),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let handle = unc_runtime::dev_server::start_playwright_dashboard_using(
        &stub,
        &cache,
        &sandbox::agent(agent),
    )
    .await
    .unwrap();
    let results = wait_for_results(&out);
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(handle.pgid),
        nix::sys::signal::Signal::SIGKILL,
    );
    assert_eq!(
        results.get("sibling_mcp").map(String::as_str),
        Some("denied")
    );
    assert_eq!(results.get("cache_write").map(String::as_str), Some("ok"));
    assert!(cache.join("probe").exists());
}

/// Teardown kills only daemons whose `XDG_CACHE_HOME` is the agent's cache.
#[test]
fn daemon_kill_is_scoped_to_one_cache() {
    let Some(fx) = fixture() else { return };
    let start = |cache: &Path| {
        std::fs::create_dir_all(cache).unwrap();
        let mut child = Command::new("bash")
            .args(["-c", "exec -a run-cli-server cat"])
            .env("XDG_CACHE_HOME", cache)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        wait_for("daemon exec", Duration::from_secs(10), || {
            std::fs::read(format!("/proc/{pid}/cmdline"))
                .is_ok_and(|cmdline| cmdline.starts_with(b"run-cli-server"))
                || child.try_wait().unwrap().is_some()
        });
        Parked(child)
    };
    let mut own = start(&fx.runtime_dir("sbx-kill-a").join("playwright-cache"));
    let mut other = start(&fx.runtime_dir("sbx-kill-b").join("playwright-cache"));
    let killed = unc_runtime::playwright::kill_daemons_for_cache(
        &fx.runtime_dir("sbx-kill-a").join("playwright-cache"),
    );
    assert_eq!(killed, vec![own.pid() as i32]);
    wait_for("the killed daemon", Duration::from_secs(10), || {
        !own.alive()
    });
    assert!(other.alive());
}

/// `/proc/self/status` lines a hook stub saved, as `key -> value`.
fn read_status(path: &Path) -> HashMap<String, String> {
    std::fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect()
}

/// The image toolchain hook runs at startup in the runtime-tool domain:
/// `seed` before the call returns, `gc` detached after it. Each phase probes
/// the sandbox and records its privileges.
#[tokio::test]
async fn toolchain_hook_runs_in_the_tool_domain() {
    let Some(fx) = fixture() else { return };
    // The test environment names no hook, so startup runs none.
    assert!(std::env::var_os(unc_runtime::toolchain::HOOK_ENV).is_none());
    let (_drain_tx, drain_rx) = tokio::sync::watch::channel(false);
    assert!(
        unc_runtime::toolchain::run_from_env_with_mise_control(None, None, drain_rx)
            .await
            .is_none()
    );

    let sibling = fx.agent_mcp("sbx-toolchain-sibling", "{}");
    let dir = fx.worktree("toolchain");
    let release = dir.join("release-gc");
    let hook = dir.join("unc-toolchain");
    std::fs::write(
        &hook,
        format!(
            "#!/bin/sh\n\
             out='{dir}'/\"$1\"-results\n\
             check() {{ n=$1; shift; if \"$@\" >/dev/null 2>&1; then r=ok; else r=denied; fi; echo \"$n=$r\" >> \"$out\"; }}\n\
             grep -E '^NoNewPrivs|^CapEff|^CapAmb' /proc/self/status > '{dir}'/\"$1\"-status\n\
             printf 'cwd=%s\\nmise_trust=%s\\n' \"$(pwd)\" \"${{MISE_TRUSTED_CONFIG_PATHS-unset}}\" >> \"$out\"\n\
             env -0 > '{dir}'/\"$1\"-env\n\
             check sibling_mcp cat '{sibling}'\n\
             check cache_write sh -c 'mkdir -p \"$1\" && echo x > \"$1/probe\"' _ '{cache}'/\"$1\"\n\
             if [ \"$1\" = gc ]; then while [ ! -e '{release}' ]; do sleep 0.05; done; fi\n\
             if [ \"$1\" = configure ]; then cat > '{dir}'/configure-stdin; fi\n\
             echo done=1 >> \"$out\"\n",
            dir = dir.display(),
            sibling = sibling.display(),
            cache = fx.home.join(".cache/toolchain-probe").display(),
            release = release.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

    let gc = unc_runtime::toolchain::run(&hook, Duration::from_secs(30)).await;
    // Seed finished before `run` returned.
    let seed = read_results(&dir.join("seed-results"));
    assert_eq!(seed.get("done").map(String::as_str), Some("1"));
    // Gc is still waiting for the release file.
    assert!(!gc.is_finished());
    std::fs::write(&release, "").unwrap();
    let status = tokio::time::timeout(Duration::from_secs(30), gc)
        .await
        .expect("gc finished")
        .unwrap()
        .expect("gc spawned");
    assert!(status.success());

    let state = unc_runtime::toolchain::ToolchainState::new(hook.clone());
    let engine = RuntimeEngine::new()
        .with_repos_dir(Some(fx.repos.clone()))
        .with_toolchains(Some(state.clone()));
    let result = engine
        .handle_command(EngineCommand::ConfigureToolchains {
            toolchains: vec![unc_runtime::toolchain::ToolchainPin {
                tool: "jq".into(),
                version: "1.7.1".into(),
            }],
            repo_retention_days: Default::default(),
            retention_complete: true,
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["outcome"], "applied");
    assert_eq!(std::fs::read_to_string(dir.join("configure-stdin")).unwrap(),
        "# Managed by unc runtime toolchain settings — edits are overwritten\n[tools]\njq = \"1.7.1\"\n");
    state.stop();

    for phase in ["seed", "gc", "configure"] {
        let results = read_results(&dir.join(format!("{phase}-results")));
        assert_eq!(results["cwd"], "/");
        assert_eq!(results["mise_trust"], "unset");
        let env = std::fs::read(dir.join(format!("{phase}-env"))).unwrap();
        assert!(!env
            .split(|byte| *byte == 0)
            .any(|entry| entry.starts_with(b"MISE_GLOBAL_CONFIG_FILE=")));
        let allowed = unc_runtime::agent_env::agent_base_env(&[]);
        // /bin/sh supplies PWD itself.
        for entry in env
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
        {
            let name = entry.split(|byte| *byte == b'=').next().unwrap();
            assert!(
                name == b"PWD"
                    || allowed
                        .iter()
                        .any(|(key, _)| key.as_encoded_bytes() == name),
                "{name:?}"
            );
        }
        assert_eq!(
            results.get("sibling_mcp").map(String::as_str),
            Some("denied"),
            "{phase}"
        );
        assert_eq!(
            results.get("cache_write").map(String::as_str),
            Some("ok"),
            "{phase}"
        );
        assert!(fx
            .home
            .join(".cache/toolchain-probe")
            .join(phase)
            .join("probe")
            .exists());
        let status = read_status(&dir.join(format!("{phase}-status")));
        assert_eq!(
            status.get("NoNewPrivs").map(String::as_str),
            Some("1"),
            "{phase}"
        );
        for word in ["CapEff", "CapAmb"] {
            assert_eq!(
                status.get(word).map(String::as_str),
                Some("0000000000000000"),
                "{phase} {word}"
            );
        }
    }
}

/// A seed that outlives its timeout is killed with everything it started, and
/// startup goes on.
#[tokio::test]
async fn toolchain_seed_timeout_kills_the_hook_group() {
    let Some(fx) = fixture() else { return };
    let dir = fx.worktree("toolchain-timeout");
    let pid_file = dir.join("sleep-pid");
    let hook = dir.join("unc-toolchain");
    std::fs::write(
        &hook,
        format!(
            "#!/bin/sh\n\
             [ \"$1\" = seed ] || exit 0\n\
             sleep 300 &\n\
             echo $! > '{pid}'\n\
             wait\n",
            pid = pid_file.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

    let started = Instant::now();
    let gc = unc_runtime::toolchain::run(&hook, Duration::from_millis(500)).await;
    assert!(started.elapsed() < Duration::from_secs(10));
    let pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    wait_for("the seed's sleep to die", Duration::from_secs(10), || {
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|stat| stat.contains(") Z "))
            .unwrap_or(true)
    });
    let status = gc.await.unwrap().expect("gc spawned");
    assert!(status.success());
}

#[tokio::test]
async fn toolchain_startup_refuses_unlink_error_and_consumes_mise_permit_before_cold_discovery() {
    use std::{
        io::{Read, Write},
        os::fd::AsRawFd,
    };
    let base = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let home = base.path().join("home");
    let repos = home.join("repos");
    let private = repos.join("runtime");
    let bin = base.path().join("bin");
    for dir in [&private, &bin] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let marker = private.join("mise-gc.complete");
    std::fs::create_dir(&marker).unwrap();
    let no_docker = base.path().join("no-docker");
    std::fs::write(&no_docker, "").unwrap();
    let fifo = |name: &str| {
        let path = base.path().join(name);
        let named = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: path is a live NUL-terminated string.
        assert_eq!(unsafe { libc::mkfifo(named.as_ptr(), 0o600) }, 0);
        let io = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)
            .unwrap();
        (path, io)
    };
    let (ready, mut started) = fifo("ready");
    let (gate, mut release) = fifo("gate");
    let opencode = bin.join("opencode");
    std::fs::write(
        &opencode,
        format!(
            "#!/bin/sh\nprintf R > '{}'\nread _ < '{}'\nexit 1\n",
            ready.display(),
            gate.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(opencode, std::fs::Permissions::from_mode(0o755)).unwrap();
    let launch = || {
        let mut command = Command::new(env!("CARGO_BIN_EXE_runtime"));
        command
            .args([
                "connect",
                "--url",
                "ws://127.0.0.1:1/ws/runtime",
                "--runtime-id",
                "01J0000000000000000000SBX0",
            ])
            .arg("--repos-dir")
            .arg(&repos)
            .arg("--workdir")
            .arg(&home)
            .args(["--adapters", "opencode"])
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("HOME", &home)
            .env("MISE_DATA_DIR", home.join(".local/share/mise"))
            .env("UNC_RUNTIME_API_KEY", MARKER)
            .env("UNC_DOCKER_SOCKET", &no_docker)
            .env("UNC_DOCKER_OWNED", "0")
            .env("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
            .env_remove("DOCKER_HOST")
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        command
    };

    let failure = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::process::Command::from(launch())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("startup must exit on marker unlink failure")
    .unwrap();
    assert_eq!(failure.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&failure.stderr);
    assert!(
        stderr.contains("cannot prepare mise GC") && stderr.contains("mise-gc.complete"),
        "{stderr}"
    );
    assert!(marker.is_dir());
    std::fs::remove_dir(&marker).unwrap();
    std::fs::write(&marker, "").unwrap();

    let child = launch().spawn().unwrap();
    let mut child = Parked(child);
    let mut poll = libc::pollfd {
        fd: started.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: poll points to one initialized, live poll descriptor.
    let ready = unsafe { libc::poll(&mut poll, 1, 10_000) } == 1;
    let mut byte = [0];
    if ready {
        started.read_exact(&mut byte).unwrap();
    }
    let _ = child.0.kill();
    child.0.wait().unwrap();
    release.write_all(b"exit\n").unwrap();
    assert_eq!(byte, *b"R", "adapter discovery did not start");
    assert!(
        !marker.exists(),
        "a kill during discovery must not leave a replayable marker"
    );
}

/// What a runtime child saw: the names in its environment, and whether it
/// could read the runtime's environ.
struct RuntimeChildView {
    env_names: Vec<String>,
    env_text: String,
    runtime_environ: String,
}

/// Start `runtime connect` against a closed port with a stub `opencode` on PATH.
/// The boot probe runs the stub in the runtime-tool domain; the stub records
/// its own environment and tries the runtime's.
fn run_runtime() -> (Child, RuntimeChildView) {
    let root = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
    let base = std::fs::canonicalize(root.path()).unwrap();
    let home = base.join("home");
    let repos = home.join("repos");
    let bin = base.join("bin");
    let out = base.join("out");
    // `home` and `repos` stay missing: the runtime creates them at startup.
    for dir in [&bin, &out] {
        std::fs::create_dir_all(dir).unwrap();
    }
    // Docker must stay off in the child. A runtime that finds a daemon binds
    // the fallback path behind `/var/run/docker.sock`, which in a runtime pod
    // is the parent runtime's live listener. `detect` tries
    // `UNC_DOCKER_SOCKET`, then `DOCKER_HOST`, then the default path, and only
    // a path that exists stops the search, so this one is a regular file that
    // fails the ping.
    let no_docker = base.join(format!("no-docker-{MARKER}"));
    std::fs::write(&no_docker, "").unwrap();
    let stub = bin.join("opencode");
    std::fs::write(
        &stub,
        format!(
            "#!/bin/sh\n\
             env | cut -d= -f1 > '{out}/names.tmp'\n\
             env > '{out}/env.tmp'\n\
             if cat /proc/$PPID/environ >/dev/null 2>&1; then echo ok; else echo denied; fi > '{out}/runtime-environ.tmp'\n\
             for f in names env runtime-environ; do mv '{out}'/$f.tmp '{out}'/$f; done\n\
             exit 1\n",
            out = out.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();

    let mut cmd = Command::new(env!("CARGO_BIN_EXE_runtime"));
    cmd.arg("connect")
        .args(["--url", "ws://127.0.0.1:1/ws/runtime"])
        .args(["--runtime-id", "01J0000000000000000000SBX0"])
        .arg("--repos-dir")
        .arg(&repos)
        .arg("--workdir")
        .arg(&home)
        .args(["--adapters", "opencode"])
        .env(
            "PATH",
            format!("{}:{}", bin.display(), std::env::var("PATH").unwrap()),
        )
        .env_remove("UNC_RUNTIME_API_KEY")
        .env("HYPERDX_API_KEY", MARKER)
        .env("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
        .env("OTEL_UNC_SANDBOX", MARKER)
        .env_remove("DOCKER_HOST")
        .env("UNC_DOCKER_SOCKET", &no_docker)
        .env("UNC_DOCKER_OWNED", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.env("UNC_RUNTIME_API_KEY", MARKER);
    let runtime = cmd.spawn().unwrap();
    wait_for("the opencode probe", Duration::from_secs(60), || {
        out.join("runtime-environ").exists()
    });
    let read = |name: &str| std::fs::read_to_string(out.join(name)).unwrap();
    let view = RuntimeChildView {
        env_names: read("names").lines().map(String::from).collect(),
        env_text: read("env"),
        runtime_environ: read("runtime-environ").trim().to_string(),
    };
    drop(root);
    (runtime, view)
}

/// The runtime drops credentials from child environments and protects its own environ.
#[test]
fn runtime_children_inherit_no_credentials() {
    let Some(fx) = fixture() else { return };
    // The fallback docker socket of a runtime this test may be running under.
    let fallback = || {
        std::fs::metadata("/var/run/docker.sock")
            .ok()
            .map(|meta| (meta.dev(), meta.ino()))
    };
    let fallback_before = fallback();
    {
        let (mut runtime, view) = run_runtime();
        let pid = runtime.id();
        let cmdline = std::fs::read(format!("/proc/{pid}/cmdline")).unwrap();
        let agent_environ = PathBuf::from(format!("/proc/{pid}/environ"));
        let agent_reads = can_read(&fx.sandbox.agent("sbx-runtime"), &agent_environ);
        let _ = runtime.kill();
        let _ = runtime.wait();

        assert!(
            !String::from_utf8_lossy(&cmdline).contains(MARKER),
            "the key is still in the runtime cmdline"
        );
        assert!(
            !String::from_utf8_lossy(&cmdline).contains("--api-key"),
            "runtime argv exposes the retired flag"
        );
        for name in [
            "UNC_RUNTIME_API_KEY",
            "HYPERDX_API_KEY",
            "UNC_DOCKER_SOCKET",
            "UNC_DOCKER_OWNED",
        ] {
            assert!(
                !view.env_names.iter().any(|n| n == name),
                "child inherited {name}"
            );
        }
        assert!(
            !view.env_names.iter().any(|n| n.starts_with("OTEL_")),
            "child inherited OTEL_*"
        );
        assert!(
            !view.env_text.contains(MARKER),
            "a marker reached the child"
        );
        assert_eq!(view.runtime_environ, "denied");
        assert!(!agent_reads, "an agent read the runtime environ");
        assert_eq!(
            fallback(),
            fallback_before,
            "the child rebound the docker fallback socket"
        );
    }
}

/// `NoNewPrivs` and the four capability words from a child's `/proc/self/status`,
/// run under `restriction`.
fn status_of_child(restriction: &Restriction) -> HashMap<String, String> {
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg("grep -E 'NoNewPrivs|^Cap' /proc/self/status")
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    restriction.apply_std(&mut cmd);
    let out = cmd.output().unwrap();
    assert!(out.status.success(), "probe failed: {:?}", out.status);
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect()
}

/// The docker group fence sets `no_new_privs` and clears every capability on a
/// child, with or without Landlock. Without it a setuid `newgrp` could restore
/// the daemon-socket group.
#[test]
fn fenced_children_get_no_new_privs_and_no_capabilities() {
    // No docker socket here, so the fence drops no group; it still clears caps
    // and sets no_new_privs on every child.
    unc_runtime::process_hardening::init_docker_fence(None);

    // The None branch runs on any kernel, including one without Landlock.
    let unconfined = status_of_child(&Restriction::None);
    assert_eq!(
        unconfined.get("NoNewPrivs").map(String::as_str),
        Some("1"),
        "unconfined child must have no_new_privs"
    );
    for word in ["CapEff", "CapPrm", "CapInh", "CapAmb"] {
        assert_eq!(
            unconfined.get(word).map(String::as_str),
            Some("0000000000000000"),
            "unconfined child {word} must be empty"
        );
    }

    // The enforced branch (when this kernel has Landlock) must do the same.
    if let Some(fx) = fixture() {
        let confined = status_of_child(&fx.sandbox.tool());
        assert_eq!(confined.get("NoNewPrivs").map(String::as_str), Some("1"));
        assert_eq!(
            confined.get("CapAmb").map(String::as_str),
            Some("0000000000000000")
        );
    }
}

/// The package process enters a fresh domain with agent rights. Another
/// process with the same agent policy still cannot inspect its secret env.
#[tokio::test]
async fn stdio_mcp_child_has_sibling_agent_domain_and_private_env() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    use unc_runtime::mcp_proxy::stdio::{LaunchContext, LaunchContextSlot, Producer, StdioRoute};
    use unc_runtime::types::{McpStdioCommand, McpStdioUpstreamServer};
    use unc_runtime::ws_client::StdioMcpLaunchers;
    let Some(fx) = fixture() else {
        return;
    };
    let id = "sbx-stdio";
    let worktree = fx.worktree(id);
    let setup = probe_setup(fx, id, "sbx-stdio-sibling", &worktree);
    let cache = fx.runtime_dir(id).join("playwright-cache");
    std::fs::create_dir_all(&cache).unwrap();
    let program = worktree.join("stdio-launcher");
    std::fs::write(
        &program,
        format!("#!/bin/sh\n{PROBE}\nprintf 'READY\\n'\ncat\n"),
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let context = Arc::new(LaunchContextSlot::default());
    context.set(LaunchContext {
        agent_id: AgentId::new(id),
        working_dir: worktree.clone(),
        cache_dir: cache,
        repos_dir: Some(fx.repos.clone()),
    });
    let mut env: HashMap<String, unc_runtime::kbs::SecretString> = setup
        .env
        .iter()
        .map(|(k, v)| (k.clone(), v.clone().into()))
        .collect();
    env.insert("PRIVATE_TEST_KEY".into(), "stdio-secret-sentinel".into());
    env.insert("MISE_TRUSTED_CONFIG_PATHS".into(), "must-not-win".into());
    env.insert("MISE_IGNORED_CONFIG_PATHS".into(), "must-not-win".into());
    let engine = RuntimeEngine::new();
    let mut signals = engine.subscribe_signals();
    let route = StdioRoute::new(
        McpStdioUpstreamServer {
            integration_id: "integration-stdio".into(),
            command: McpStdioCommand::Npx,
            package: "fixture-package".into(),
            args: vec![],
            env,
        },
        "custom".into(),
        Producer {
            agent_id: AgentId::new(id),
            execution_generation: 1,
            spawn_incarnation_id: uuid::Uuid::new_v4(),
        },
        context,
        StdioMcpLaunchers {
            npx: Some(program),
            uvx: None,
        },
        engine.signal_sender(),
    );
    let child = route.ensure_started().await.unwrap();
    let mut stdout = BufReader::new(child.take_stdout().await.unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).await.unwrap();
    assert_eq!(line.trim(), "READY");
    let results = wait_for_results(&setup.out);
    assert_eq!(results["mise_trust"], "unset");
    assert_eq!(results["mise_ignore"], fx.repos.display().to_string());
    assert_agent_boundary(fx, setup);
    let mut peer = Command::new("sh");
    peer.env_clear()
        .envs(unc_runtime::agent_env::agent_base_env(&[]))
        .arg("-c")
        .arg(format!("cat /proc/{}/environ", child.pid().unwrap()))
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    fx.sandbox.agent(id).apply_std(&mut peer);
    assert!(
        !peer.status().unwrap().success(),
        "a sibling agent domain read the MCP secret environment"
    );
    route.retire();
    tokio::time::timeout(Duration::from_secs(8), child.wait_finished())
        .await
        .unwrap();
    assert!(
        signals.try_recv().is_err(),
        "intentional teardown emitted an exit signal"
    );
}
