use std::sync::Arc;
use std::time::Duration;

use clap::Parser;
use tokio_tungstenite::tungstenite::Message;

use unc_runtime::adapter::{AdapterCatalog, AdapterInfo};
use unc_runtime::types::ModelEntry;
use unc_runtime::ws_client::{WsClient, WsClientConfig};

#[derive(Parser, Default)]
#[allow(clippy::large_enum_variant)]
#[command(name = "unc")]
enum Cli {
    /// Interactive CLI harness (local development).
    #[default]
    Harness,

    /// Connect to control plane via WebSocket.
    Connect(unc_runtime::connect_args::ConnectArgs),
}

use unc_runtime::connect_args::{AdapterId, ConnectArgs};

fn main() {
    // The sandbox exec helper starts git for the runtime. It checks argv
    // before the async runtime, telemetry or the panic hook exist.
    let mut args = std::env::args_os();
    let mode = args.nth(1);
    if mode.as_deref() == Some(unc_runtime::adapter::claude::RESUME_HOOK_ARG.as_ref()) {
        let Some(socket) = args.next().filter(|_| args.next().is_none()) else {
            std::process::exit(2);
        };
        if unc_runtime::adapter::claude::send_resume_event(std::path::Path::new(&socket)).is_err() {
            std::process::exit(1);
        }
        return;
    }
    if mode.as_deref() == Some(unc_runtime::sandbox::exec_helper::HELPER_ARG.as_ref()) {
        unc_runtime::sandbox::exec_helper::run(args.collect());
    }
    // The root helper container the runtime starts to hand container-owned
    // directories back to it (`docker::reclaim`). Nothing else runs there.
    if mode.as_deref() == Some(unc_runtime::docker::reclaim::HELPER_ARG.as_ref()) {
        unc_runtime::docker::reclaim::run_helper(args.collect());
    }
    unc_runtime::git_transport::init_libgit2();
    runtime_main();
}

#[tokio::main]
async fn runtime_main() {
    unc_runtime::telemetry::install_panic_hook();
    // Before any credential reaches this process: a dumpable runtime would
    // expose its memory and environ to every same-UID agent process.
    if let Err(error) = unc_runtime::process_hardening::disable_dumping() {
        unc_runtime::telemetry::stderr(format_args!(
            "refusing to start: could not mark the runtime non-dumpable: {error}\n"
        ));
        std::process::exit(1);
    }
    // Git starts as this binary in helper mode, so its spawn does not fork
    // the runtime. `/proc/self/exe` resolves in the child to the image that is
    // running, so helper and runtime always share one argv format.
    #[cfg(target_os = "linux")]
    if std::path::Path::new("/proc/self/exe").exists() {
        unc_runtime::sandbox::exec_helper::set_helper(Some("/proc/self/exe".into()));
    }
    let cli = if std::env::args().len() <= 1 {
        Cli::default()
    } else {
        Cli::parse()
    };

    // Runtime id (when connecting) tags every exported span/log via the OTel
    // Resource. Parse the CLI first so it's known before telemetry init; the
    // local harness has none.
    let runtime_id_for_telemetry = match &cli {
        Cli::Connect(args) => Some(args.runtime_id.clone()),
        Cli::Harness => None,
    };

    // Installs stdout fmt logging, plus OTLP span/log export when
    // OTEL_EXPORTER_OTLP_ENDPOINT is set. Held until end of main so buffered
    // telemetry is flushed on exit.
    let mut telemetry = unc_runtime::telemetry::init(runtime_id_for_telemetry.as_deref());

    // Read what the runtime itself needs, then drop credentials from the
    // environment every child inherits.
    let bootstrap = match std::env::var_os("UNC_BOOTSTRAP_FD") {
        Some(fd) => {
            std::env::remove_var("UNC_BOOTSTRAP_FD");
            let payload = fd
                .to_str()
                .and_then(|s| s.parse::<i32>().ok())
                .ok_or("invalid bootstrap fd")
                .and_then(|fd| {
                    unc_runtime::kbs::bootstrap::read_bootstrap_fd_with_env(
                        fd,
                        std::env::var_os("UNC_RUNTIME_API_KEY").is_some(),
                    )
                    .map_err(|_| "invalid bootstrap payload")
                });
            Some(payload.unwrap_or_else(|e| {
                eprintln!("{e}");
                std::process::exit(78)
            }))
        }
        None => None,
    };
    let env_api_key = std::env::var("UNC_RUNTIME_API_KEY")
        .ok()
        .map(unc_runtime::kbs::SecretString::from);
    let docker_env = unc_runtime::docker::DockerEnv::capture();
    let scrubbed = unc_runtime::process_hardening::scrub_credential_env();
    if !scrubbed.is_empty() {
        tracing::info!(
            ?scrubbed,
            "removed credentials from the inherited environment"
        );
    }

    // Agents inherit the proxy variables; their credentials are masked instead.
    if let Err(error) = unc_runtime::agent_env::register_proxy_credentials() {
        unc_runtime::telemetry::stderr(format_args!(
            "refusing to start: could not register proxy credentials: {error}\n"
        ));
        unc_runtime::telemetry::exit(1);
    }

    // Both modes spawn agents through the engine, so both run the sweep that
    // demotes the processes harnesses start.
    unc_runtime::priority::spawn_sweeper();

    let mut exit_code = 0;
    match cli {
        Cli::Harness => {
            if let Err(e) = unc_runtime::harness::run_cli().await {
                unc_runtime::telemetry::stderr(format_args!("harness error: {e}\n"));
                unc_runtime::telemetry::exit(1);
            }
        }
        Cli::Connect(ConnectArgs {
            url,
            runtime_id,
            attestation_mode,
            kbs_url,
            agent_env_passthrough,
            version,
            mcp_url,
            allow_private_upstreams,
            allow_stdio_mcp,
            upstream_ca_bundle,
            workdir,
            repos_dir,
            adapters,
        }) => {
            // Register both listeners before any discovery child can be created.
            let mut sigterm =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("failed to install SIGTERM handler");
            let mut sigint =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
                    .expect("failed to install SIGINT handler");
            let enabled: Vec<_> = [AdapterId::Claude, AdapterId::Codex, AdapterId::Opencode]
                .into_iter()
                .filter(|id| adapters.as_ref().is_none_or(|list| list.contains(id)))
                .collect();
            let ws_url = match url::Url::parse(&url) {
                Ok(u) => u,
                Err(e) => {
                    unc_runtime::telemetry::stderr(format_args!("invalid WebSocket URL: {e}\n"));
                    unc_runtime::telemetry::exit(1);
                }
            };

            if let Err(error) =
                unc_runtime::kbs::client::validate_endpoint(&ws_url, kbs_url.as_ref())
            {
                unc_runtime::telemetry::stderr(format_args!("{error}\n"));
                unc_runtime::telemetry::exit(1);
            }
            if let Err(error) = unc_runtime::agent_env::configure_passthrough(agent_env_passthrough)
            {
                unc_runtime::telemetry::stderr(format_args!("{error}\n"));
                unc_runtime::telemetry::exit(1);
            }
            if let Err(error) = unc_runtime::agent_env::configure_provider_homes() {
                unc_runtime::telemetry::stderr(format_args!(
                    "cannot configure provider stores: {error}\n"
                ));
                unc_runtime::telemetry::exit(1);
            }

            let mcp_url_parsed = mcp_url.map(|u| {
                url::Url::parse(&u).unwrap_or_else(|e| {
                    unc_runtime::telemetry::stderr(format_args!("invalid MCP URL: {e}\n"));
                    unc_runtime::telemetry::exit(1);
                })
            });

            let repos_dir = std::path::PathBuf::from(repos_dir);

            // The workdir is resolved by path once, here. A relative one would
            // resolve through the cwd inode, and the container entrypoint
            // bind-mounts /home over the directory the process started in: the
            // cwd inode is then the shadowed image directory while every
            // absolute path, including `getcwd()`, names the mounted store.
            let workdir = match std::fs::create_dir_all(&workdir)
                .and_then(|()| std::fs::canonicalize(&workdir))
            {
                Ok(path) => path,
                Err(error) => {
                    unc_runtime::telemetry::stderr(format_args!(
                        "cannot resolve the workdir {workdir}: {error}\n"
                    ));
                    unc_runtime::telemetry::exit(1);
                }
            };

            // Before the first child: boot probes already run in the
            // runtime-tool domain.
            let sandbox = match unc_runtime::sandbox::install(&repos_dir, &workdir) {
                Ok(sandbox) => sandbox,
                Err(error) => {
                    unc_runtime::telemetry::stderr(format_args!(
                        "cannot prepare the agent sandbox: {error}\n"
                    ));
                    unc_runtime::telemetry::exit(1);
                }
            };
            let repos_dir = sandbox.layout().repos_dir().to_owned();
            let (mise_gc, startup_mise_gc) = match unc_runtime::mise_gc::MiseGc::prepare(sandbox) {
                Ok(state) => state,
                Err(error) => {
                    unc_runtime::telemetry::stderr(format_args!(
                        "cannot prepare mise GC: {error}\n"
                    ));
                    unc_runtime::telemetry::exit(1);
                }
            };
            #[cfg(not(target_os = "linux"))]
            tracing::warn!(
                "process hardening is reduced on this platform: pinned roots are not \
                 rename-proof, the runtime stays dumpable, there is no docker group fence, \
                 agent escapees are not discovered, and helpers are not killed with the runtime"
            );
            unc_runtime::adapter::claude_home::prepare(&repos_dir);
            let repos_dir_path = Some(repos_dir);

            let cache_workdir = workdir.clone();
            let cache_id = runtime_id.clone();
            let enabled_ids: Vec<_> = enabled.iter().map(|id| id.as_str()).collect();
            let cache = match unc_runtime::blocking::run_short_blocking(move || {
                unc_runtime::adapter::catalog_cache::CatalogCache::open(&cache_workdir, &cache_id)
            })
            .await
            {
                Ok(Ok(cache)) => Some(Arc::new(cache)),
                _ => {
                    tracing::warn!("adapter catalog cache unavailable");
                    None
                }
            };
            let cached = if let Some(cache) = cache.clone() {
                match unc_runtime::blocking::run_short_blocking(move || cache.load(&enabled_ids))
                    .await
                {
                    Ok(Ok(cached)) => cached,
                    _ => {
                        tracing::warn!("adapter catalog cache rejected");
                        None
                    }
                }
            } else {
                None
            };
            let cached_boot = cached.is_some();
            let initial = if let Some(cached) = cached {
                tracing::info!("using cached adapter catalog; discovery will run in background");
                cached
            } else {
                let discovered = tokio::select! {
                    adapters = discover_adapters(&enabled, None) => Some(adapters),
                    _ = sigterm.recv() => None,
                    _ = sigint.recv() => None,
                };
                let Some(discovered) = discovered else {
                    tracing::info!("shutdown during adapter discovery");
                    telemetry.shutdown();
                    return;
                };
                discovered
            };
            let adapter_catalog = Arc::new(AdapterCatalog::new(initial));
            unc_runtime::adapter::claude_models::install_catalog(&adapter_catalog);
            if !cached_boot {
                if let Some(cache) = cache.clone() {
                    let snapshot = adapter_catalog.snapshot();
                    if !matches!(
                        unc_runtime::blocking::run_short_blocking(
                            move || cache.store(snapshot.adapters)
                        )
                        .await,
                        Ok(Ok(()))
                    ) {
                        tracing::warn!("adapter catalog cache write failed");
                    }
                }
            }
            let supports_opencode_auth = enabled.contains(&AdapterId::Opencode)
                && executable_on_path("opencode")
                && cfg!(target_os = "linux");

            let target = unc_runtime::kbs::bootstrap::ConnectTarget::new(
                ws_url.as_str(),
                runtime_id.clone(),
                kbs_url.clone(),
            )
            .unwrap_or_else(|e| {
                eprintln!("{e}");
                std::process::exit(78)
            });
            let store = bootstrap
                .as_ref()
                .map(|p| p.store.clone())
                .unwrap_or_default();
            let (api_key, admission) = if let Some(payload) = bootstrap {
                let (key, admission) = payload.into_admission(&target).unwrap_or_else(|e| {
                    eprintln!("{e}");
                    std::process::exit(78)
                });
                (key, Some(admission))
            } else {
                (
                    env_api_key
                        .filter(|key| !key.is_empty())
                        .unwrap_or_else(|| {
                            eprintln!("UNC_RUNTIME_API_KEY is required");
                            std::process::exit(78)
                        }),
                    None,
                )
            };
            let config = WsClientConfig {
                url: ws_url,
                runtime_id,
                api_key,
                attestation_mode,
                kbs_url,
                version,
                adapter_catalog: adapter_catalog.clone(),
                supports_opencode_auth,
                mcp_url: mcp_url_parsed,
                allow_stdio_mcp,
                stdio_mcp_launchers: unc_runtime::ws_client::StdioMcpLaunchers::discover(),
                upstream_transport:
                    unc_runtime::mcp_proxy::public_transport::PublicTransportOptions {
                        allow_private_upstreams,
                        ca_bundle: upstream_ca_bundle,
                    },
                workdir,
                repos_dir: repos_dir_path.clone(),
                // The live Codex home is named here and nowhere else.
                codex_home: unc_runtime::adapter::codex_home(),
                ping_interval: unc_runtime::ws_client::DEFAULT_PING_INTERVAL,
                connect_timeout: unc_runtime::ws_client::DEFAULT_CONNECT_TIMEOUT,
            };

            // Docker, when this image has it. Detection is a `_ping` against
            // the daemon socket; nothing answers on the plain runtime image and
            // the whole feature stays off.
            let docker =
                unc_runtime::docker::DockerContext::detect(&config.runtime_id, &docker_env).await;

            // Resolve the docker group fence before any agent is spawned. When
            // the daemon socket's group is reachable but the runtime cannot
            // drop it (an old gosu image, no CAP_SETGID), the fence fails
            // closed: every child spawn errors, so no agent runs with the raw
            // daemon reachable past the proxy filter.
            unc_runtime::process_hardening::init_docker_fence(
                docker.as_ref().map(|d| d.socket.as_path()),
            );
            // Every runtime deletion borrows root from an owned daemon when a
            // container left directories under another uid (postgres' socket
            // dir). Installed before any agent can spawn or be cleaned up.
            if let Some(ctx) = docker.clone() {
                match unc_runtime::docker::reclaim::DaemonReclaimer::new(ctx) {
                    Ok(Some(reclaimer)) => {
                        unc_runtime::safe_remove::install_foreign_reclaimer(std::sync::Arc::new(
                            reclaimer,
                        ));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::warn!("container-owned directories cannot be reclaimed: {error}")
                    }
                }
            }
            if unc_runtime::process_hardening::docker_fence_required_without_cap() {
                tracing::error!(
                    "docker socket group is reachable but CAP_SETGID is missing; \
                     agent spawns will fail until the runtime starts with the \
                     capability (setpriv entrypoint). See docker/entrypoint-dind.sh."
                );
            }

            let toolchains = unc_runtime::toolchain::probe_from_env()
                .await
                .map(unc_runtime::toolchain::ToolchainState::new);
            let engine =
                unc_runtime::RuntimeEngine::new().with_runtime_id(Some(config.runtime_id.clone()));
            let engine = match engine.try_with_repos_dir(repos_dir_path) {
                Ok(engine) => engine,
                Err(e) => {
                    // Not necessarily --repos-dir: admitting the cleanup roots
                    // also opens $CLAUDE_CONFIG_DIR/projects and $CODEX_HOME.
                    // The error names which one it was.
                    unc_runtime::telemetry::stderr(format_args!(
                        "cannot admit cleanup roots: {e}\n"
                    ));
                    unc_runtime::telemetry::exit(1);
                }
            };
            let engine = Arc::new(
                engine
                    .with_docker(docker)
                    .with_toolchains(toolchains.clone())
                    .with_adapter_catalog(adapter_catalog.clone()),
            );

            // The image's toolchain hook seeds the shared caches, and runs the
            // cache maintenance that must not race agents, before any agent is
            // admitted, in the tool sandbox and behind the fence just
            // initialized. Its gc phase keeps running in the background.
            let (toolchain_drain_tx, toolchain_drain) = tokio::sync::watch::channel(false);
            let toolchain_gc = unc_runtime::toolchain::run_from_env_with_mise_control(
                startup_mise_gc,
                toolchains.clone(),
                toolchain_drain,
            )
            .await;

            // Startup cleanup is one of only two moments anything is reclaimed
            // (the other is agent exit), so it runs before the WS client can
            // spawn the first agent. The prune it kicks off is detached and
            // stops itself as soon as an agent appears.
            let _prune = engine.docker_startup_cleanup().await;

            // Held for the lifetime of the connect session: dropping it would
            // abort the accept loop and unlink the socket.
            let mut _fallback_proxy: Option<unc_runtime::docker::DockerProxy> = None;
            if let Some(ctx) = engine.docker() {
                // Serve the well-known socket path when the daemon has been
                // relocated (kata, dind). An agent that ignores its per-agent
                // DOCKER_HOST lands here and its containers are labeled
                // `unattributed` rather than leaking untraceably.
                let fallback_context = ctx.clone();
                let fallback_path = unc_runtime::blocking::run_blocking(move || {
                    fallback_context.fallback_socket_path()
                })
                .await
                .unwrap_or_else(|error| {
                    tracing::warn!(%error, "docker fallback path lookup failed");
                    None
                });
                if let Some(path) = fallback_path {
                    // `start_unless_live`: a nested runtime in the same pod
                    // resolves the parent's fallback path and must not evict
                    // its listener.
                    // No owning agent, so no worktree bind roots: the fallback
                    // allows only the socket exception and the privilege filter.
                    let fallback_policy = unc_runtime::docker::policy::Policy::fallback(vec![
                        path.clone(),
                        std::path::PathBuf::from(unc_runtime::docker::DEFAULT_SOCKET),
                    ]);
                    match unc_runtime::docker::DockerProxy::start_unless_live(
                        ctx.socket.clone(),
                        path.clone(),
                        unc_runtime::docker::Labels::unattributed(&ctx.runtime_id),
                        fallback_policy,
                        0,
                    )
                    .await
                    {
                        Ok(None) => tracing::warn!(
                            path = %path.display(),
                            serves = unc_runtime::docker::DEFAULT_SOCKET,
                            "docker fallback socket already served by another process, \
                             leaving it alone"
                        ),
                        Ok(Some(proxy)) => {
                            tracing::info!(
                                bound = %path.display(),
                                serves = unc_runtime::docker::DEFAULT_SOCKET,
                                "docker fallback proxy listening"
                            );
                            _fallback_proxy = Some(proxy);
                        }
                        Err(e) => tracing::warn!(
                            path = %path.display(),
                            "docker fallback proxy could not bind; containers created \
                             through the default socket path will be unlabeled and leak \
                             until the next restart: {e}"
                        ),
                    }
                }
            }

            let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);

            // Keep a handle so we can call stop_all_agents after signal.
            // Instrument the whole session with a runtime span so every
            // `ws_client` stdout log carries `runtime_id` (the OTel Resource
            // already tags exported telemetry; stdout doesn't see Resource
            // attributes, hence the span).
            use tracing::Instrument as _;
            let runtime_span = tracing::info_span!("runtime", runtime_id = %config.runtime_id);
            // Warns when the async scheduler wakes up late, so stalls of the
            // whole process show up beside the commands they slowed down.
            let lag_probe = tokio::spawn(
                unc_runtime::timing::run_scheduler_lag_probe().instrument(runtime_span.clone()),
            );
            let client = WsClient::new(config, engine.clone(), shutdown_rx).with_store(store);
            if let Some(admission) = admission {
                client.install_admission(admission).await;
            }
            let mut changes = adapter_catalog.subscribe();
            let running_client = client.clone();
            let mut client_handle =
                tokio::spawn(async move { running_client.run().await }.instrument(runtime_span));

            let publication_catalog = adapter_catalog.clone();
            let publication_client = client.clone();
            let catalog_publisher = tokio::spawn(async move {
                while changes.changed().await.is_ok() {
                    let snapshot = publication_catalog.snapshot();
                    if let Some(cache) = cache.clone() {
                        if !matches!(
                            unc_runtime::blocking::run_short_blocking(
                                move || cache.store(snapshot.adapters)
                            )
                            .await,
                            Ok(Ok(()))
                        ) {
                            tracing::warn!("adapter catalog cache write failed");
                        }
                    }
                    publication_client.mark_catalog_dirty();
                }
            });
            let refresh_catalog = adapter_catalog.clone();
            let catalog_refresh = tokio::spawn(async move {
                if cached_boot {
                    let snapshot = refresh_catalog.snapshot();
                    let discovered = discover_adapters(&enabled, Some(snapshot.adapters)).await;
                    refresh_catalog.replace_snapshot(snapshot.generation, discovered);
                }
            });

            let mut client_finished = false;
            tokio::select! {
                result = &mut client_handle => {
                    client_finished = true;
                    let unauthorized = matches!(&result, Ok(Err(unc_runtime::ws_client::WsClientError::Unauthorized)));
                    match result {
                        Ok(Ok(())) => tracing::error!("WebSocket client stopped before shutdown"),
                        Ok(Err(error)) => tracing::error!(%error, "fatal WebSocket client error"),
                        Err(error) => tracing::error!(%error, "WebSocket client task panicked"),
                    }
                    exit_code = if unauthorized {78} else {1};
                }
                _ = sigint.recv() => {
                    tracing::info!("received Ctrl-C, initiating graceful shutdown");
                }
                _ = sigterm.recv() => {
                    tracing::info!("received SIGTERM, initiating graceful shutdown");
                }
            }

            toolchain_drain_tx.send_replace(true);
            if let Some(state) = &toolchains {
                state.cancel_pending();
            }
            if let Some(gc) = toolchain_gc {
                if let Err(error) = gc.await {
                    tracing::warn!(%error, "startup toolchain GC task failed");
                }
            }

            // Stop catalog producers before agent shutdown and the outbox drain.
            catalog_refresh.abort();
            let _ = catalog_refresh.await;
            catalog_publisher.abort();
            let _ = catalog_publisher.await;

            // Stop all running agents before signalling the WS client to
            // close.  The WS session is still open here, so AgentExited
            // signals emitted by the supervisors can flush to the control
            // plane before the Close frame is sent.
            client.begin_shutdown().await;
            if let Some(state) = &toolchains {
                state.stop();
            }
            let mise_pass = match &mise_gc {
                Some(gc) if !client_finished => Some(
                    gc.stop_pass(engine.stop_all_agents(), toolchains.is_some())
                        .await,
                ),
                _ => {
                    engine.stop_all_agents().await;
                    None
                }
            };
            let close_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(11);
            let drain = client.drain(std::time::Duration::from_secs(10)).await;
            if drain != unc_runtime::ws_client::DrainOutcome::Complete {
                tracing::warn!(?drain, "runtime signal drain incomplete");
            }
            let close = async {
                let _ = shutdown_tx.send(true);
                let mut closed_cleanly = false;
                if !client_finished {
                    match tokio::time::timeout(
                        std::time::Duration::from_secs(1),
                        &mut client_handle,
                    )
                    .await
                    {
                        Ok(Ok(Ok(()))) => closed_cleanly = true,
                        Ok(Ok(Err(error))) => {
                            tracing::error!(%error, "fatal WebSocket client error");
                            exit_code = 1;
                        }
                        Ok(Err(error)) => {
                            tracing::error!(%error, "WebSocket client task panicked");
                            exit_code = 1;
                        }
                        Err(_) => {
                            tracing::warn!("WebSocket close timed out after signal drain");
                            client_handle.abort();
                            let _ = client_handle.await;
                        }
                    }
                }
                lag_probe.abort();
                closed_cleanly
            };
            if let (Some(gc), Some(pass)) = (mise_gc, mise_pass) {
                gc.finish(pass, drain, close, close_deadline).await;
            } else {
                close.await;
            }
        }
    }

    // Flush any buffered OTLP spans/logs before exit.
    telemetry.shutdown();
    if exit_code != 0 {
        unc_runtime::telemetry::exit(exit_code);
    }
}

async fn discover_adapters(
    enabled: &[AdapterId],
    cached: Option<Vec<AdapterInfo>>,
) -> Vec<AdapterInfo> {
    let (claude, codex, opencode) = tokio::join!(
        async {
            if enabled.contains(&AdapterId::Claude) {
                unc_runtime::adapter::claude_models::discover_claude_models()
                    .await
                    .map(|m| unc_runtime::adapter::claude_models::advertised_from(&m))
            } else {
                None
            }
        },
        async {
            if enabled.contains(&AdapterId::Codex) {
                discover_codex_models().await
            } else {
                None
            }
        },
        async {
            if enabled.contains(&AdapterId::Opencode) {
                discover_opencode_models().await
            } else {
                None
            }
        },
    );
    let mut out = Vec::new();
    for (id, name, discovered) in [
        (AdapterId::Claude, "Claude", claude),
        (AdapterId::Codex, "Codex", codex),
        (AdapterId::Opencode, "OpenCode", opencode),
    ] {
        if !enabled.contains(&id) {
            continue;
        }
        let discovered = discovered.and_then(|models| {
            let mut adapters = AdapterCatalog::new(vec![AdapterInfo {
                id: id.as_str().into(),
                name: name.into(),
                models,
            }])
            .snapshot()
            .adapters;
            if unc_runtime::adapter::catalog_cache::validate(&adapters).is_err() {
                tracing::warn!(
                    adapter = id.as_str(),
                    "discovered adapter catalog failed wire validation"
                );
                return None;
            }
            Some(adapters.remove(0).models)
        });
        let previous = cached
            .as_ref()
            .and_then(|a| a.iter().find(|a| a.id == id.as_str()))
            .map(|a| a.models.clone());
        let models = discovered.or(previous).unwrap_or_else(|| match id {
            AdapterId::Claude => unc_runtime::adapter::claude_models::fallback_catalog(),
            AdapterId::Codex => hardcoded_codex_models(),
            AdapterId::Opencode => Vec::new(),
        });
        out.push(AdapterInfo {
            id: id.as_str().into(),
            name: name.into(),
            models,
        });
    }
    out
}

struct ProbeGroup(i32);
impl Drop for ProbeGroup {
    fn drop(&mut self) {
        kill_pgroup(self.0);
    }
}
struct ProbeReaders(Vec<tokio::task::AbortHandle>);
impl Drop for ProbeReaders {
    fn drop(&mut self) {
        for task in &self.0 {
            task.abort();
        }
    }
}

fn hardcoded_codex_models() -> Vec<ModelEntry> {
    unc_runtime::adapter::codex_models::fallback_catalog()
}

/// Spawn `opencode serve` once at runtime startup, query `GET /provider`,
/// and build a `ModelEntry` list of all available models with their
/// `limit.context` / `limit.output` caps. Returns an empty list if
/// opencode isn't installed, auth is missing, or the discovery times out
/// — per user direction: the runtime continues without opencode models.
const DISCOVERY_JOB_TIMEOUT: Duration = Duration::from_secs(45);

async fn discover_opencode_models() -> Option<Vec<ModelEntry>> {
    match tokio::time::timeout(DISCOVERY_JOB_TIMEOUT, discover_opencode_models_inner()).await {
        Ok(result) => result,
        Err(_) => {
            tracing::warn!("opencode discovery: job deadline exceeded");
            None
        }
    }
}

async fn discover_opencode_models_inner() -> Option<Vec<ModelEntry>> {
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, BufReader};

    // Boot discovery reads agent-writable CLI config, so it runs in the
    // runtime-tool sandbox.
    let mut cmd = unc_runtime::sandbox::tokio_tool_command("opencode");
    unc_runtime::priority::Tier::Harness.apply_tokio(&mut cmd);
    cmd.args(["serve", "--port", "0", "--hostname", "127.0.0.1"])
        .env("OPENCODE_DISABLE_PROJECT_CONFIG", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .kill_on_drop(true);
    // Own pgroup so we can group-kill the Node launcher + Bun worker pair.
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            // ENOENT here is the expected "opencode not installed" path —
            // info-level. Anything else (EACCES, ENOMEM, …) is a real
            // environment problem operators need to see.
            let installed = e.kind() != std::io::ErrorKind::NotFound;
            if installed {
                tracing::warn!(err = %e, kind = ?e.kind(), "opencode discovery: spawn failed");
            } else {
                tracing::info!("opencode not on PATH; skipping model discovery");
            }
            // EACCES, ENOMEM and friends mean the binary is there and the
            // environment is broken. The helper may well still run, so the
            // capability stays on and its own failure is reported to the user
            // instead of hiding the feature.
            return None;
        }
    };
    let pgid = match child.id() {
        Some(p) => p as i32,
        None => {
            tracing::warn!("opencode discovery: spawned child has no PID; skipping");
            let _ = child.kill().await;
            // The binary ran, so the auth helper can run too; only the
            // model list is lost.
            return None;
        }
    };

    // Parse listen URL from stdout (`opencode server listening on
    // http://127.0.0.1:PORT`). 15s budget.
    let _group = ProbeGroup(pgid);
    let Some(stdout) = child.stdout.take() else {
        tracing::warn!("opencode discovery: child stdout pipe missing");
        // The binary ran, so the auth helper can run too; only the
        // model list is lost.
        return None;
    };
    let mut lines = BufReader::new(stdout).lines();
    let re = regex::Regex::new(r"opencode server listening on (http://[\d.]+:\d+)").unwrap();
    let url = tokio::select! {
        u = async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(cap) = re.captures(&line) {
                    if let Some(m) = cap.get(1) {
                        return Some(m.as_str().to_string());
                    }
                }
            }
            None
        } => u,
        _ = tokio::time::sleep(Duration::from_secs(15)) => None,
    };
    let Some(url) = url else {
        tracing::warn!("opencode discovery: no listen URL within 15s");
        // The binary ran, so the auth helper can run too; only the
        // model list is lost.
        return None;
    };

    // GET /provider with a tight timeout.
    let client = match reqwest::Client::builder()
        .connect_timeout(unc_runtime::http_timeouts::HTTP_CONNECT_TIMEOUT)
        .timeout(unc_runtime::http_timeouts::HTTP_CONNECT_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(err = %e, "opencode discovery: reqwest client build failed");
            // The binary ran, so the auth helper can run too; only the
            // model list is lost.
            return None;
        }
    };
    let provider_url = format!("{}/provider", url.trim_end_matches('/'));
    let resp = client.get(&provider_url).send().await;
    let entries: Option<serde_json::Value> = match resp {
        Ok(r) => {
            let status = r.status();
            if !status.is_success() {
                tracing::warn!(
                    url = %provider_url,
                    status = %status,
                    "opencode discovery: /provider returned non-2xx"
                );
                None
            } else {
                match r.json::<serde_json::Value>().await {
                    Ok(v) => Some(v),
                    Err(e) => {
                        tracing::warn!(
                            url = %provider_url,
                            err = %e,
                            "opencode discovery: /provider JSON parse failed"
                        );
                        None
                    }
                }
            }
        }
        Err(e) => {
            tracing::warn!(
                url = %provider_url,
                err = %e,
                "opencode discovery: GET /provider failed"
            );
            None
        }
    };

    // Response shape: { all: [{ id, models: { modelID: { id, limit: { context,
    // output } } } }], connected: [providerID, ...] }. The parse is shared
    // with the credential-change refresh in `adapter::opencode_auth`, so a
    // handshake and a refresh can never disagree about the shape of an entry.
    entries
        .filter(|v| {
            v.get("all").is_some_and(|all| all.is_array())
                && v.get("connected")
                    .is_some_and(|connected| connected.is_array())
        })
        .map(|v| unc_runtime::adapter::models_from_provider_response(&v))
}

fn kill_pgroup(pgid: i32) {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;
    let _ = kill(Pid::from_raw(-pgid), Signal::SIGKILL);
}

/// Half of a `codex app-server` WebSocket connection, split for reading —
/// same concrete type the `codex` adapter uses internally
/// (`adapter::codex::WsStream`), redeclared here since that alias isn't
/// exported.
type DiscoverWsStream = futures_util::stream::SplitStream<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
>;

/// Block on incoming frames until a response (`id` + `result`/`error`) for
/// `expected_id` arrives, or `budget` elapses. Returns `None` on timeout,
/// stream close, malformed frame, or an RPC-level `error` field — all
/// treated as discovery failure by the caller.
async fn await_rpc_result(
    stream: &mut DiscoverWsStream,
    expected_id: &str,
    budget: Duration,
) -> Option<serde_json::Value> {
    use futures_util::StreamExt;

    let recv_loop = async {
        loop {
            let frame = stream.next().await?;
            let msg = frame.ok()?;
            let text = match msg {
                Message::Text(t) => t.to_string(),
                Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                Message::Close(_) => return None,
                _ => continue,
            };
            let v: serde_json::Value = serde_json::from_str(&text).ok()?;
            if v.get("id").and_then(|i| i.as_str()) != Some(expected_id) {
                continue;
            }
            if v.get("error").is_some() {
                return None;
            }
            return Some(v.get("result").cloned().unwrap_or(serde_json::Value::Null));
        }
    };
    tokio::time::timeout(budget, recv_loop).await.ok().flatten()
}

const CODEX_DISCOVERY_ATTEMPTS: u32 = 3;
const CODEX_DISCOVERY_BACKOFF: Duration = Duration::from_secs(2);

/// Why one `discover_codex_models_once` attempt returned no catalog.
enum CodexProbeFailure {
    /// `codex` is not on PATH; another attempt cannot change that.
    NotInstalled,
    /// Anything else. A cold boot starting every agent at once can hold the
    /// app-server past its 15s listen window, and that clears on its own.
    Failed,
}

/// Retry a live Codex catalog probe. Missing binaries return immediately.
/// Failure preserves a cached catalog or selects the static cold-host fallback.
async fn discover_codex_models() -> Option<Vec<ModelEntry>> {
    match tokio::time::timeout(DISCOVERY_JOB_TIMEOUT, discover_codex_models_inner()).await {
        Ok(result) => result,
        Err(_) => {
            tracing::warn!("codex discovery: job deadline exceeded");
            None
        }
    }
}

async fn discover_codex_models_inner() -> Option<Vec<ModelEntry>> {
    for attempt in 1..=CODEX_DISCOVERY_ATTEMPTS {
        match discover_codex_models_once().await {
            Ok(models) => return Some(models),
            Err(CodexProbeFailure::NotInstalled) => return None,
            Err(CodexProbeFailure::Failed) if attempt < CODEX_DISCOVERY_ATTEMPTS => {
                tracing::warn!(attempt, "codex discovery: attempt failed; retrying");
                tokio::time::sleep(CODEX_DISCOVERY_BACKOFF).await;
            }
            Err(CodexProbeFailure::Failed) => {}
        }
    }
    tracing::warn!(
        attempts = CODEX_DISCOVERY_ATTEMPTS,
        "codex discovery: every attempt failed; falling back to hardcoded model list"
    );
    None
}

/// Spawn `codex app-server` once, query `model/list` over
/// its JSON-RPC WebSocket, and build a `ModelEntry` list from each model's
/// `supportedReasoningEfforts` — "model-advertised string reasoning effort
/// options in the catalog's intended progression order" per the app-server
/// docs. `defaultReasoningEffort` is intentionally ignored: this runtime
/// reports supported efforts only, no default (settled decision — "no
/// effort selected" means pass no flag and let the CLI's own default win).
/// `context_length`/`output_limit` stay `None`: `model/list` doesn't supply
/// context/output caps.
async fn discover_codex_models_once() -> Result<Vec<ModelEntry>, CodexProbeFailure> {
    use futures_util::{SinkExt, StreamExt};
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::sync::mpsc;

    let mut cmd = unc_runtime::sandbox::tokio_tool_command("codex");
    unc_runtime::priority::Tier::Harness.apply_tokio(&mut cmd);
    cmd.args(["app-server", "--listen", "ws://127.0.0.1:0"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null())
        .kill_on_drop(true);
    // Own pgroup so we can group-kill the whole tree, mirroring
    // discover_opencode_models.
    unsafe {
        cmd.pre_exec(|| {
            nix::unistd::setsid()
                .map(|_| ())
                .map_err(std::io::Error::other)
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            if e.kind() == std::io::ErrorKind::NotFound {
                tracing::info!("codex not on PATH; falling back to hardcoded model list");
                return Err(CodexProbeFailure::NotInstalled);
            }
            tracing::warn!(err = %e, kind = ?e.kind(), "codex discovery: spawn failed");
            return Err(CodexProbeFailure::Failed);
        }
    };
    let pgid = match child.id() {
        Some(p) => p as i32,
        None => {
            tracing::warn!("codex discovery: spawned child has no PID");
            let _ = child.kill().await;
            return Err(CodexProbeFailure::Failed);
        }
    };

    let _group = ProbeGroup(pgid);
    let Some(stdout) = child.stdout.take() else {
        tracing::warn!("codex discovery: child stdout pipe missing");
        return Err(CodexProbeFailure::Failed);
    };
    let Some(stderr) = child.stderr.take() else {
        tracing::warn!("codex discovery: child stderr pipe missing");
        return Err(CodexProbeFailure::Failed);
    };

    // Same banner pattern as the codex adapter's `SpawnMode::Http`
    // (`adapter/codex.rs`): "readyz: http://127.0.0.1:PORT/readyz". Scan
    // both stdout and stderr — owo_colors drops ANSI on piped stderr, which
    // is the stream some codex versions print the banner to.
    let re = regex::Regex::new(r"readyz: (http://[\d.]+:\d+)/readyz").expect("valid regex");
    let (url_tx, mut url_rx) = mpsc::unbounded_channel::<String>();
    let re_out = re.clone();
    let tx_out = url_tx.clone();
    let stdout_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(cap) = re_out.captures(&line) {
                if let Some(m) = cap.get(1) {
                    let _ = tx_out.send(m.as_str().to_string());
                }
            }
        }
    });
    let stderr_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(cap) = re.captures(&line) {
                if let Some(m) = cap.get(1) {
                    let _ = url_tx.send(m.as_str().to_string());
                }
            }
        }
    });

    let _readers = ProbeReaders(vec![stdout_task.abort_handle(), stderr_task.abort_handle()]);
    let base_url = tokio::select! {
        u = url_rx.recv() => u,
        _ = tokio::time::sleep(Duration::from_secs(15)) => None,
    };
    stdout_task.abort();
    stderr_task.abort();
    let Some(base_url) = base_url else {
        tracing::warn!("codex discovery: no listen URL within 15s");
        return Err(CodexProbeFailure::Failed);
    };

    let ws_url = base_url.replacen("http://", "ws://", 1);
    let connect = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(&ws_url),
    )
    .await;
    let (ws_stream, _resp) = match connect {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => {
            tracing::warn!(err = %e, url = %ws_url, "codex discovery: WS connect failed");
            return Err(CodexProbeFailure::Failed);
        }
        Err(_) => {
            tracing::warn!(url = %ws_url, "codex discovery: WS connect timed out");
            return Err(CodexProbeFailure::Failed);
        }
    };
    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    // 1. initialize — required preface, same shape the codex adapter sends.
    let init_req = serde_json::json!({
        "id": "init",
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "unc-runtime", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true },
        },
    });
    const DISCOVERY_RPC_TIMEOUT: Duration = Duration::from_secs(10);
    if let Err(e) = unc_runtime::ws_timeouts::bounded(
        "codex discovery initialize send",
        DISCOVERY_RPC_TIMEOUT,
        ws_tx.send(Message::Text(init_req.to_string().into())),
    )
    .await
    {
        tracing::warn!(err = %e, "codex discovery: initialize send failed");
        return Err(CodexProbeFailure::Failed);
    }
    if await_rpc_result(&mut ws_rx, "init", Duration::from_secs(10))
        .await
        .is_none()
    {
        tracing::warn!("codex discovery: initialize failed/timed out");
        return Err(CodexProbeFailure::Failed);
    }

    let socket = tokio::sync::Mutex::new((ws_tx, ws_rx));
    // Bound every page by the same model/list deadline.
    let result = tokio::time::timeout(Duration::from_secs(10),
        unc_runtime::adapter::codex_models::discover_pages(|cursor| {
            let socket = &socket;
            async move {
                let mut socket = socket.lock().await;
                let (ws_tx, ws_rx) = &mut *socket;
                let request = serde_json::json!({"id":"models", "method":"model/list", "params":{"cursor":cursor}});
                ws_tx.send(Message::Text(request.to_string().into())).await.ok()?;
                await_rpc_result(ws_rx, "models", Duration::from_secs(10)).await
            }
        })
    ).await.ok().flatten();
    result.ok_or(CodexProbeFailure::Failed)
}

fn executable_on_path(binary: &str) -> bool {
    use std::os::unix::fs::PermissionsExt;
    let path = std::env::var_os("PATH").unwrap_or_else(|| "/usr/local/bin:/usr/bin:/bin".into());
    std::env::split_paths(&path).any(|p| {
        std::fs::metadata(p.join(binary))
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    })
}

#[cfg(test)]
mod cli_tests {
    use super::*;
    use clap::CommandFactory;
    use std::ffi::OsStr;

    #[test]
    fn api_key_is_not_an_argv_option_and_runtime_id_has_env_alias() {
        let command = Cli::command();
        let connect = command.find_subcommand("connect").unwrap();
        assert!(!connect.get_arguments().any(|arg| arg.get_id() == "api_key"));
        assert_eq!(
            connect
                .get_arguments()
                .find(|arg| arg.get_id() == "runtime_id")
                .unwrap()
                .get_env(),
            Some(OsStr::new("UNC_RUNTIME_ID"))
        );
    }

    #[test]
    fn stdio_mcp_flag_is_opt_in_and_accepts_hosted_env_value() {
        use clap::builder::TypedValueParser;
        let command = Cli::command();
        let connect = command.find_subcommand("connect").unwrap();
        let arg = connect
            .get_arguments()
            .find(|arg| arg.get_id() == "allow_stdio_mcp")
            .unwrap();
        assert_eq!(arg.get_env(), Some(OsStr::new("UNC_ALLOW_STDIO_MCP")));
        assert_eq!(arg.get_default_values(), [OsStr::new("false")]);
        let parser = clap::builder::BoolishValueParser::new();
        assert!(parser
            .parse_ref(&command, Some(arg), OsStr::new("1"))
            .unwrap());
        assert!(!parser
            .parse_ref(&command, Some(arg), OsStr::new("0"))
            .unwrap());
    }

    #[test]
    fn upstream_ca_bundle_has_an_environment_alias() {
        let command = Cli::command();
        let connect = command.find_subcommand("connect").unwrap();
        let ca = connect
            .get_arguments()
            .find(|arg| arg.get_id() == "upstream_ca_bundle")
            .unwrap();
        assert_eq!(ca.get_env(), Some(OsStr::new("UNC_UPSTREAM_CA_BUNDLE")));
        let private = connect
            .get_arguments()
            .find(|arg| arg.get_id() == "allow_private_upstreams")
            .unwrap();
        assert_eq!(private.get_env(), None);
    }
}
