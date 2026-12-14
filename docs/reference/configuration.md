---
description: "Reference for the environment variables of the unc control plane: Compose services, integrations, web push, email, storage, Redis and tuning."
---

# Configuration

The app reads `.env.local` and `.env` from its working directory. A value in `.env.local` wins over `.env`. A variable set in the real environment wins over both.

Compose passes the app only the variables that its `app` service lists. To set any other variable below, add it to the `environment` block of the `app` service.

The tables leave out variables that only the test suites read. A default of None means the variable has no value unless you set it.

## Compose

Compose reads these from the root `.env`. The app and the runtime never read them directly.

| Variable               | Default                 | Description                                                                                                   |
| ---------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `UNC_VERSION`          | `latest`                | Tag of the `app` and `runtime` images. Required by `docker-compose.prod.yml`, which has no default            |
| `POSTGRES_PASSWORD`    | None                    | Required. Password of the bundled `db` service. Compose also puts it into the app's `DATABASE_URL`            |
| `APP_URL`              | `http://localhost:3000` | Local stack only. Becomes the app's `UNC_PUBLIC_URL`                                                          |
| `APP_PORT`             | `3000`                  | Local stack only. Host port mapped to the app                                                                 |
| `APP_BIND_ADDRESS`     | `127.0.0.1`             | Local stack only. Host address the app port binds to. Set `0.0.0.0` to expose it                              |
| `APP_HOST`             | None                    | Required in production. Public hostname for the Traefik routes and the TLS certificate. Sets `UNC_PUBLIC_URL` |
| `ACME_EMAIL`           | None                    | Required in production. Let's Encrypt account email                                                           |
| `UNC_NETWORK_SUBNET`   | `172.31.250.0/24`       | Production network subnet                                                                                     |
| `UNC_NETWORK_IP_RANGE` | `172.31.250.128/25`     | Range that Docker assigns container addresses from                                                            |
| `UNC_TRAEFIK_IP`       | `172.31.250.2`          | Traefik's fixed address. The app trusts it as its only proxy through `UNC_TRUSTED_PROXY_CIDRS`                |
| `UNC_RUNTIME_ID`       | None                    | Runtime identity. Also read by `unc connect`                                                                  |
| `RUNTIME_DOCKERFILE`   | `Dockerfile.runtime`    | Runtime Dockerfile that `docker-compose.build.yml` builds: `Dockerfile.runtime`, or your own                  |

Production Compose pins Traefik to `UNC_TRAEFIK_IP` and trusts only that address. Docker assigns every other container an address from `UNC_NETWORK_IP_RANGE`, so no container can take Traefik's address. Keep `UNC_TRAEFIK_IP` inside the subnet and outside the range. If the subnet collides with a host network, change all three together.

### Services

| Service   | Notes                                                                     |
| --------- | ------------------------------------------------------------------------- |
| `db`      | `pgvector/pgvector:pg18`, data in the `db-data` volume                    |
| `migrate` | Runs `pnpm db:migrate` from the app image, then exits. `app` waits for it |
| `app`     | Control plane on port 3000, health check at `/api/health`                 |
| `runtime` | Behind the `runtime` profile                                              |

The app image includes the default `bge-small` embedding model, so it works offline even with an empty cache. If a project selects `all-MiniLM-L6-v2`, the app downloads it on first use and stores it in the `hf-cache` volume.

## Control plane

| Variable                        | Default                                    | Description                                                                                                                                                                                                       |
| ------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                  | None                                       | Required. PostgreSQL connection URL. See [Database role](#database-role)                                                                                                                                          |
| `UNC_PUBLIC_URL`                | `http://localhost:3000` outside production | Required in production. Origin of the control plane, such as `https://unc.example.com`. A path, credentials, a query string, or a fragment stops startup. To change the hostname, restart the app                 |
| `UNC_ACCOUNT_SUBDOMAINS`        | `false`                                    | `true` serves each account on its own subdomain. See [Account subdomains](#account-subdomains)                                                                                                                    |
| `BETTER_AUTH_SECRET`            | None                                       | Required. See [Secrets](/reference/secrets)                                                                                                                                                                       |
| `MCP_SESSION_JWT_SECRET`        | None                                       | Required. See [Secrets](/reference/secrets)                                                                                                                                                                       |
| `LOCAL_KBS_MASTER_KEY`          | None                                       | Required. See [Secrets](/reference/secrets)                                                                                                                                                                       |
| `APP_SECRETS_KEYRING`           | None                                       | Required. See [Secrets](/reference/secrets)                                                                                                                                                                       |
| `UNC_HARDENED_LAUNCH_KEY`       | None                                       | Signs the launch statements of Kata runtimes for an external key broker. See [Launch signing key](/reference/secrets#launch-signing-key)                                                                          |
| `UNC_HOSTED_KBS`                | None                                       | JSON with the `url` and the `trustAnchor` (a P-256 JWK) of an external key broker. When set, every new organization picks its key custody. See [External key broker](/reference/secrets#external-key-broker)      |
| `NODE_ENV`                      | None                                       | `development`, `test`, or `production`. `production` requires `UNC_PUBLIC_URL` and refuses published signing secrets. Both Compose files set `production`                                                         |
| `PORT`                          | `3000`                                     | HTTP listen port                                                                                                                                                                                                  |
| `HOSTNAME`                      | `0.0.0.0`                                  | HTTP listen address                                                                                                                                                                                               |
| `SHUTDOWN_GRACE_MS`             | `10000`                                    | Total time a SIGTERM shutdown may take. It covers draining in-flight HTTP and a final telemetry flush, which gets a quarter of it, at most 5 seconds                                                              |
| `UNC_INSTANCE_ADMIN_EMAILS`     | None                                       | Comma-separated instance admin emails, case-insensitive. Without it, the oldest user is the instance admin. Only instance admins configure the GitHub App                                                         |
| `UNC_TRUSTED_PROXY_CIDRS`       | None                                       | Comma-separated CIDRs or addresses of the reverse proxies in front of the app. Used for auth rate limiting, session IP attribution and runtime admission. List only your proxies. A malformed entry stops startup |
| `RUNTIME_UPLOAD_ORIGIN`         | `UNC_PUBLIC_URL`                           | Origin that the runtime downloads task uploads and wireframe sources from. Compose sets `http://app:3000`                                                                                                         |
| `PREVIEW_BASE_HOST`             | Host of `UNC_PUBLIC_URL`                   | Base host for per-agent preview subdomains. Needs wildcard DNS and a wildcard certificate                                                                                                                         |
| `PREVIEW_JWT_SECRET`            | `BETTER_AUTH_SECRET`                       | Signs preview session and tunnel tokens. At least 16 characters                                                                                                                                                   |
| `BETTER_AUTH_LOG_LEVEL`         | `info`                                     | `debug`, `info`, `warn`, or `error`                                                                                                                                                                               |
| `MEMORY_EMBED_THREADS`          | `2`                                        | Threads for the in-process embedding model. Raise it if memory indexing lags                                                                                                                                      |
| `MEMORY_EMBED_PREWARM_DISABLED` | Off                                        | `true` skips loading the embedding model shortly after startup                                                                                                                                                    |
| `MEMORY_EMBED_MODEL_DIR`        | `/app/models` in the image                 | Bundled models. The app checks this directory after the cache and before downloading                                                                                                                              |
| `HF_HOME`                       | `/app/.cache/huggingface` in the image     | Writable cache root for downloaded embedding models                                                                                                                                                               |

### Trusted reverse proxies

The custom server (`pnpm dev` or `pnpm start`) resolves the client IP from the TCP peer. If that peer belongs to `UNC_TRUSTED_PROXY_CIDRS`, it uses the rightmost address in `X-Forwarded-For` outside the trusted ranges. Configure only the actual ingress proxy addresses, not networks that also contain clients. Without a trusted proxy or valid forwarded header, the app uses the TCP peer.

The custom server overwrites the internal `x-unc-peer-source` header with this resolved address before passing HTTP requests to Next.js. Better Auth uses only that header. Running `next dev` or `next start` directly is unsupported.

### Database role

Browsers resume task transcripts from a point that PostgreSQL certifies. To certify it, the app's role must see every connection to the database in `pg_stat_activity`, including monitoring, backup, and admin sessions. Either connect every client as the app's role, or grant the role `pg_read_all_stats`. Keep `track_activities` on, which is the default.

While any connection is hidden, each replica logs one warning and browsers replay more of the transcript when they resume. No data is lost.

### Account subdomains

With `UNC_ACCOUNT_SUBDOMAINS=true`, an account's project and task URLs also work on `<account>.<app-host>`. The host in `UNC_PUBLIC_URL` must be a dotted DNS name. An IP address, `localhost`, or a public suffix doesn't work.

- Point wildcard DNS for `*.<app-host>` at your ingress, with a matching TLS certificate.
- Route the subdomains to the app, including `/`, which redirects to `/home`.
- Keep the OAuth callbacks on `UNC_PUBLIC_URL`. Accept runtime WebSocket connections only on that host.
- Use HTTPS. Sign-in cookies cover the app host and its subdomains, so signed-in browsers may have to sign in again.
- Put `PREVIEW_BASE_HOST` on a separate registrable domain. Preview pages run untrusted JavaScript, which could otherwise set cookies for the app's domain.

[Deploy to production](/getting-started/installation#deploy-to-production) covers the Compose setup.

### Tracing

| Variable          | Default             | Description                                                               |
| ----------------- | ------------------- | ------------------------------------------------------------------------- |
| `HYPERDX_ENABLED` | Off                 | `true`, together with `HYPERDX_API_KEY`, sends traces and logs to HyperDX |
| `HYPERDX_API_KEY` | None                | HyperDX ingestion key                                                     |
| `SERVICE_NAME`    | `unc-control-plane` | OpenTelemetry service name                                                |
| `DEPLOY_ENV`      | `NODE_ENV`          | `deploy_env` attribute on traces                                          |

### Product telemetry

See [Telemetry](/reference/telemetry) for what a heartbeat holds and how to opt out.

| Variable                 | Default                         | Description                                                                                            |
| ------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `UNC_CLOUD_ACCESS`       | `all`                           | Leave `telemetry` out of the list, or set `none`, to turn off product telemetry. See [unc.sh](#unc-sh) |
| `DO_NOT_TRACK`           | None                            | `1` turns off product telemetry, whatever `UNC_CLOUD_ACCESS` says                                      |
| `UNC_TELEMETRY_ENDPOINT` | `https://t.unc.sh/v1/heartbeat` | Public HTTPS URL that heartbeats go to. An invalid URL turns telemetry off                             |

## Integrations

| Variable                         | Default | Description                                                                                                                                  |
| -------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`                  | None    | GitHub App numeric id. Set all six `GITHUB_APP_*` variables or none. A partial set stops startup. See [GitHub App](/integrations/github-app) |
| `GITHUB_APP_SLUG`                | None    | GitHub App slug                                                                                                                              |
| `GITHUB_APP_CLIENT_ID`           | None    | GitHub App OAuth client id                                                                                                                   |
| `GITHUB_APP_CLIENT_SECRET`       | None    | GitHub App OAuth client secret                                                                                                               |
| `GITHUB_APP_PRIVATE_KEY`         | None    | GitHub App RSA private key, as PEM on one line with literal `\n` escapes                                                                     |
| `GITHUB_APP_WEBHOOK_SECRET`      | None    | GitHub App webhook secret                                                                                                                    |
| `GITLAB_COM_OAUTH_CLIENT_ID`     | None    | gitlab.com OAuth application id. Set both `GITLAB_COM_OAUTH_*` variables or neither. Redirect URI: `UNC_PUBLIC_URL/api/auth/callback/gitlab` |
| `GITLAB_COM_OAUTH_CLIENT_SECRET` | None    | gitlab.com OAuth application secret                                                                                                          |

### unc.sh

| Variable           | Default | Description                                                                                                                                                                         |
| ------------------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNC_CLOUD_ACCESS` | `all`   | Which calls to unc.sh the app may make: `all`, `none`, or a comma-separated list of `telemetry` and `uncover`. See [unc.sh](/integrations/unc-sh#choose-what-the-instance-may-send) |

## Web Push

`scripts/init-env.sh` generates the key pair and keeps it once set. Push stays off unless both keys are set and a subject resolves. An empty value counts as unset.

| Variable            | Default                                    | Description                                                                  |
| ------------------- | ------------------------------------------ | ---------------------------------------------------------------------------- |
| `VAPID_PUBLIC_KEY`  | None                                       | P-256 public key, base64url                                                  |
| `VAPID_PRIVATE_KEY` | None                                       | Matching private key, base64url                                              |
| `VAPID_SUBJECT`     | `UNC_PUBLIC_URL` when it starts `https://` | Sender, starting with `mailto:` or `https://`. Any other value stops startup |

A new key pair drops every device's push subscription. Each device has to subscribe again.

Queued notifications use Declarative Web Push. Browsers that support it can display the
notification and open the task directly; other browsers use the app’s service worker.

## Email

The control plane sends invitations, password reset links and email verification links through a queued outbox. It retries a failed send with the same `Message-ID` for up to 24 hours. Settled messages are pruned after 30 days. Any backend other than `none` enables password reset and makes new email/password users verify their address before they sign in.

| Variable        | Default                          | Description                                                                                                                                    |
| --------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_BACKEND` | `none`                           | `none` turns email off, `smtp` sends through the `SMTP_*` server, `log` prints each message to the app log. An unregistered name stops startup |
| `EMAIL_FROM`    | None                             | Sender address, such as `unc <unc@example.com>`. Required unless `EMAIL_BACKEND=none`                                                          |
| `SMTP_HOST`     | None                             | SMTP server host. Required for `smtp`                                                                                                          |
| `SMTP_PORT`     | `587`                            | SMTP server port                                                                                                                               |
| `SMTP_SECURE`   | `true` on port 465, else `false` | `true` connects with TLS. `false` upgrades with STARTTLS when the server offers it                                                             |
| `SMTP_USER`     | None                             | SMTP username. Without it, unc sends without authentication                                                                                    |
| `SMTP_PASSWORD` | None                             | SMTP password. Required with `SMTP_USER`                                                                                                       |

## Storage and Redis

Booleans accept `true`, `false`, `1`, and `0`.

| Variable                      | Default      | Description                                                                                    |
| ----------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `FILE_STORAGE_BACKEND`        | `local`      | `local` stores files under `UPLOADS_DIR`. `s3` sends new writes to the shared bucket           |
| `UNC_MAX_AGENT_FILE_BYTES`    | `1073741824` | Size limit in bytes for an agent file and for a runtime snapshot archive and its contents      |
| `UPLOADS_DIR`                 | `./uploads`  | Local storage root. Compose sets `/app/uploads`                                                |
| `UPLOADS_MAX_FILE_BYTES`      | `26214400`   | Upload size limit in bytes. Session exports have a separate 256 MiB limit                      |
| `S3_ENDPOINT`                 | None         | Required with `s3`. Internal HTTP or HTTPS endpoint for object reads and writes                |
| `S3_PUBLIC_ENDPOINT`          | None         | Required with `s3`. Browser-reachable endpoint that signed URLs point at. Use TLS              |
| `S3_BUCKET`                   | None         | Required with `s3`. An existing private bucket                                                 |
| `S3_REGION`                   | None         | Required with `s3`. The bucket's region                                                        |
| `AWS_ACCESS_KEY_ID`           | None         | Required with `s3`. A key that can read and write only this bucket                             |
| `AWS_SECRET_ACCESS_KEY`       | None         | Required with `s3`. The secret for that key                                                    |
| `S3_FORCE_PATH_STYLE`         | `true`       | Path-style addressing, which most self-hosted S3 servers need                                  |
| `FILE_STORAGE_PROXY_PREVIEWS` | `false`      | Serves every preview through the app, for when the public endpoint or CORS is unavailable      |
| `S3_PREVIEW_URL_TTL_SECONDS`  | `3600`       | Lifetime of a signed preview URL, 60 to 86400 seconds                                          |
| `S3_DOWNLOAD_URL_TTL_SECONDS` | `300`        | Lifetime of a signed download URL, 1 to 3600 seconds                                           |
| `UNC_REDIS_URL`               | None         | `redis://` or `rediss://` URL for traffic between replicas. Requires `FILE_STORAGE_BACKEND=s3` |
| `UNC_REDIS_PREFIX`            | `unc`        | Redis key prefix, 1 to 128 of `a-z`, `A-Z`, `0-9`, `:`, `_`, and `-`                           |

Text previews load through a signed redirect, so the bucket needs CORS. Allow only the app's origin, the methods `GET` and `HEAD`, and the request header `Range`. Expose `Content-Range`, `Content-Length`, and `Content-Disposition` if clients need them. Never allow a wildcard origin.

More than one control-plane replica needs S3 and Redis, with the same bucket and Redis prefix on every replica. Changing `FILE_STORAGE_BACKEND` affects only new writes. To move existing local files to S3, run `pnpm storage:migrate transfer` from `app/` on an instance that mounts the old `UPLOADS_DIR`. It takes `--dry-run`.

## Tuning

Durations are in milliseconds. An invalid or non-positive value falls back to the default, except for `SCHEDULER_PASS_SLOTS`, which stops the scheduler. A `*_DISABLED` variable takes effect only when set to exactly `true`.

| Variable                           | Default                   | Description                                                                                                                                 |
| ---------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `SCHEDULER_PASS_SLOTS`             | `4`                       | Runtime scheduler passes that run at once                                                                                                   |
| `MEMORY_WORK_CONCURRENCY`          | Half the CPUs, at least 1 | Memory graph refreshes and memory writes that run at once                                                                                   |
| `MEMORY_GRAPH_REFRESH_DEBOUNCE_MS` | `2000`                    | Wait after a memory change before the graph refreshes                                                                                       |
| `MEMORY_GRAPH_REFRESH_MAX_WAIT_MS` | `10000`                   | Longest a pending graph refresh waits                                                                                                       |
| `DORMANCY_IDLE_TTL_MS`             | `600000`                  | Quiet time before a conversational task starts its dream-and-park cycle                                                                     |
| `DORMANCY_DREAM_TIMEOUT_MS`        | `300000`                  | How long a dormancy memory-review dream may run before parking goes ahead                                                                   |
| `CLOSURE_REVIEW_DREAM_HOLD_MS`     | `900000`                  | How long a closed task waits for its review dream before it stops the coordinator                                                           |
| `UNC_PUBLICATION_GATE_TIMEOUT_MS`  | `2000`                    | Longest a chat message's browser update waits for the message to reach the runtime                                                          |
| `WORKTREE_SWEEP_INTERVAL_MS`       | `21600000`                | Time between sweeps for leftover worktrees on each runtime                                                                                  |
| `WORKTREE_SWEEP_GRACE_MS`          | `604800000`               | How long a finished task's worktrees stay before the sweep deletes them                                                                     |
| `WORKTREE_SWEEP_MAX_DELETES`       | `50`                      | Most cleanup attempts one sweep makes: worktree deletions and retained-metadata retirements together, split so neither starves. Range 2–50  |
| `WORKTREE_SWEEP_DISABLED`          | Off                       | `true` turns off the worktree sweep                                                                                                         |
| `TASK_RETENTION_SWEEP_DISABLED`    | Off                       | `true` stops the retention jobs: stale task data, resting conversations, and old Slack and audit records. They catch up once turned back on |
| `CANVAS_MIRROR_DEBOUNCE_MS`        | `2000`                    | Wait after a document change before it mirrors to a Slack canvas                                                                            |
| `CANVAS_MIRROR_MAX_WAIT_MS`        | `10000`                   | Longest a pending canvas mirror waits                                                                                                       |
| `CANVAS_MIRROR_SWEEPER_DISABLED`   | Off                       | `true` turns off the three Slack canvas background jobs: sync drain, binding work, and pull                                                 |

## Runtime

`unc connect` reads these. A flag and its variable set the same option. At startup, the runtime removes `UNC_RUNTIME_API_KEY`, `UNC_DOCKER_SOCKET`, `UNC_DOCKER_OWNED`, `HYPERDX_API_KEY`, and every `OTEL_*` variable from its environment, so agents never see them.

| Variable                                             | Flag                        | Default                                                            | Description                                                                                                                                                                            |
| ---------------------------------------------------- | --------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UNC_RUNTIME_API_KEY`                                | None                        | None                                                               | Required. The runtime's API key. On the Kata and dind images, `unc-init` takes it and hands it to the runtime outside its environment                                                  |
| None                                                 | `--url`                     | None                                                               | Required. Control-plane WebSocket URL, such as `wss://unc.example.com/ws/runtime`                                                                                                      |
| `UNC_RUNTIME_ID`                                     | `--runtime-id`              | None                                                               | Required. Runtime id from **Settings → Runtimes**                                                                                                                                      |
| None                                                 | `--mcp-url`                 | None                                                               | Control-plane MCP URL, such as `https://unc.example.com/mcp`                                                                                                                           |
| None                                                 | `--repos-dir`               | None                                                               | Required. Directory for bare clones and worktrees                                                                                                                                      |
| None                                                 | `--workdir`                 | `.`                                                                | Default working directory for agents                                                                                                                                                   |
| `UNC_RUNTIME_ADAPTERS`                               | `--adapters`                | All                                                                | Comma-separated adapters to probe and advertise: `claude`, `codex`, `opencode`                                                                                                         |
| `UNC_AGENT_ENV_PASSTHROUGH`                          | `--agent-env-passthrough`   | None                                                               | Comma-separated names of variables passed from the runtime to agents. See [Agent environment](/concepts/runtimes#agent-environment)                                                    |
| `UNC_UPSTREAM_CA_BUNDLE`                             | `--upstream-ca-bundle`      | None                                                               | Extra PEM roots for upstream HTTPS. See [Credentials](/concepts/runtimes#credentials)                                                                                                  |
| `UNC_ALLOW_STDIO_MCP`                                | `--allow-stdio-mcp`         | Off                                                                | `1`, `true`, or `yes` allows custom MCP servers launched through `npx` or `uvx` in the sandbox. See [Command-based MCP servers](/integrations/mcp-servers#run-a-server-from-a-package) |
| None                                                 | `--allow-private-upstreams` | Off                                                                | Allows private MCP and OAuth addresses. For testing only                                                                                                                               |
| `UNC_KBS_URL`                                        | `--kbs-url`                 | `/api/kbs/v0` on the control plane                                 | Key broker endpoint. Software admission requires the control plane's origin                                                                                                            |
| `UNC_TOOLCHAIN_HOOK`                                 | None                        | None                                                               | Toolchain hook executable. See [Toolchain hooks](/reference/runtime-images#toolchain-hooks)                                                                                            |
| `UNC_TOOLCHAINS_DIR`                                 | None                        | `/etc/unc/toolchains.d`                                            | Directory that the toolchain hook sources files from                                                                                                                                   |
| `UNC_RUNTIME_HOME_DIRS`                              | None                        | None                                                               | Read by `runtime-home`. Extra HOME directories to create at container start. See [Build your own image](/reference/runtime-images#build-your-own-image)                                |
| `UNC_DOCKER_SOCKET`                                  | None                        | None                                                               | Socket path or `unix://` URL of the real Docker daemon. The runtime checks it first, then `DOCKER_HOST`, then `/var/run/docker.sock`                                                   |
| `UNC_DOCKER_OWNED`                                   | None                        | Off                                                                | `1`, `true`, or `yes` declares that the daemon serves only this runtime, so the runtime prunes what nothing uses. The dind and Kata images set it                                      |
| `UNC_BLOCKING_CONCURRENCY`                           | None                        | `4`                                                                | Git jobs that run at once, 1 to 64                                                                                                                                                     |
| `UNC_SHORT_BLOCKING_CONCURRENCY`                     | None                        | `4`                                                                | Short process and metadata jobs that run at once, 1 to 64                                                                                                                              |
| `UNC_CLEANUP_CONCURRENCY`                            | None                        | `1`                                                                | Workspace cleanup jobs that run at once, 1 to 64                                                                                                                                       |
| `UNC_PREVIEW_BODY_IDLE_MS`                           | None                        | `30000`                                                            | Longest gap between body chunks while a preview response streams                                                                                                                       |
| `UNC_PTY_RECORDING_MAX_BYTES`                        | None                        | `16777216`                                                         | Size limit of each agent's terminal recording                                                                                                                                          |
| `UNC_OPENCODE_HEARTBEAT_GAP_MS`                      | None                        | `15000`                                                            | Longest gap before an OpenCode heartbeat counts as missed. At least 100                                                                                                                |
| `RUST_LOG`                                           | None                        | `unc=info,unc_runtime=info,unc_runtime::adapter::codex=debug,warn` | Log filter                                                                                                                                                                             |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                        | None                        | None                                                               | Sends traces and logs over OTLP/HTTP                                                                                                                                                   |
| `OTEL_EXPORTER_OTLP_HEADERS`                         | None                        | None                                                               | Extra OTLP request headers                                                                                                                                                             |
| `OTEL_SERVICE_NAME`                                  | None                        | `unc-runtime`                                                      | OpenTelemetry service name                                                                                                                                                             |
| `HYPERDX_API_KEY`                                    | None                        | None                                                               | Sent as the OTLP `authorization` header. Also turns on OTLP export by itself                                                                                                           |
| `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY` | None                        | None                                                               | Proxy for git clone, fetch, and push. The lowercase names work too                                                                                                                     |
| `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`                   | None                        | None                                                               | Extra trust roots for git, on top of the system store                                                                                                                                  |

### Kata and dind images

On these images, `unc-init` starts the runtime. It reads the variables below and passes the runtime only an allowlist of variables. `UNC_AGENT_ENV_PASSTHROUGH` adds names to that allowlist.

| Variable               | Default | Description                                                                                                                                            |
| ---------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `UNC_STORE_DEVICE`     | None    | Required on the Kata image. Raw block device that holds the runtime's store                                                                            |
| `UNC_STORE_ENCRYPTION` | None    | `plain` keeps the store unencrypted. Otherwise, a runtime with key admission encrypts a new store and refuses to boot from an existing unencrypted one |
| `RUN_AS_USER`          | `unc`   | User that the runtime runs as                                                                                                                          |
