---
description: "Install the unc control plane with Docker Compose or from source, then connect a runtime that runs the agent CLIs in git worktrees."
---

# Installation

unc has a control plane and one or more runtimes. The control plane is the web app, the API, and the MCP server, backed by PostgreSQL. A runtime runs the agent CLIs in git worktrees and connects out to the control plane. See [Architecture](/concepts/architecture).

Pick one path:

- [Install with Docker Compose](#install-with-docker-compose) to try unc on one machine.
- [Deploy to production](#deploy-to-production) to serve it over TLS.
- [Install from source](#install-from-source) to work on unc itself.

## Prerequisites

- Docker Engine 24+ with Compose v2. From source, you need Node.js 26+, pnpm 12, Rust stable, and PostgreSQL 15+ instead.
- A GitHub or GitLab access token for git authentication.
- At least 2 GB of RAM and 2 CPUs for the control plane. It runs the embedding model for memories.
- RAM and CPU on the runtime host for your agents. One agent session takes from 50 MB of RAM up to whatever your test suite needs.

## Install with Docker Compose

1. Clone the repository and create `.env`:

   ```bash
   git clone https://github.com/uncooks/unc.git
   cd unc
   cp .env.example .env
   ```

2. Generate the five secrets and the Web Push key pair in `.env`:

   ```bash
   ./scripts/init-env.sh
   ```

   The script fills only empty values, so running it again is safe. [Secrets](/reference/secrets) says what each one protects. Push needs `VAPID_SUBJECT` on this `http://` stack, such as `mailto:you@example.com`. See [Web Push](/reference/configuration#web-push).

3. Start the stack:

   ```bash
   docker compose up -d
   ```

   The control plane comes up on `http://localhost:3000`.

4. Sign up and follow onboarding. The **Runtime** step creates a runtime for you. The **Connect** step shows its id and its API key. The key appears only once, so copy both.

5. Add them to `.env`:

   ```bash
   UNC_RUNTIME_ID=01K...
   UNC_RUNTIME_API_KEY=rt_01K...
   ```

6. Start the runtime:

   ```bash
   docker compose --profile runtime up -d
   ```

   The **Connect** step shows **Connected**.

Keep the `/home/unc` volume. It holds the clones, the worktrees, and the agent CLI logins.

Repository checks, pull requests, and calls to your MCP servers run on a runtime of your account. They fail while none is connected. See [Credentials](/concepts/runtimes#credentials).

Compose binds the app to `127.0.0.1`. To expose it on another interface, set `APP_BIND_ADDRESS`. To add LLM keys for agents, see [Agent environment](/concepts/runtimes#agent-environment). To add tools to the image, see [Runtime images](/reference/runtime-images).

## Deploy to production

`docker-compose.prod.yml` runs the same stack behind Traefik, which terminates TLS. Traefik is the only service on the public interface.

1. Point `APP_HOST` at this host in DNS, and open ports 80 and 443. Otherwise certificate issuance fails.
2. Generate the secrets and the Web Push key pair with `./scripts/init-env.sh`. Then, in `.env`, fill in `APP_HOST`, `ACME_EMAIL`, and `UNC_VERSION`. Set `UNC_VERSION` to a released tag.
3. Start the stack, then the runtime:

   ```bash
   docker compose -f docker-compose.prod.yml up -d
   docker compose -f docker-compose.prod.yml --profile runtime up -d
   ```

Read `docker-compose.prod.yml` before you run it:

- The runtime host is a security boundary. Agents run there with your repository checked out and with network access. To move the runtime to its own host, point `--url` and `--mcp-url` at `https://<APP_HOST>`.
- `deploy.resources` on the runtime is a commented-out placeholder. Agents use most of the machine, so size it for them.
- `PREVIEW_BASE_HOST` needs wildcard DNS and a wildcard certificate. Switch Traefik to a DNS-01 resolver before you set it.
- Back up the `db-data` and `uploads` volumes. Store the [root keys](/reference/secrets#root-keys) apart from those backups.

To serve each account on its own subdomain:

1. Add wildcard DNS for `*.<APP_HOST>`.
2. In `docker-compose.prod.yml`, uncomment the `UNC_ACCOUNT_SUBDOMAINS` setting and the `unc-tenants` router.
3. Uncomment the DNS-01 resolver, set it up for your DNS provider, and give the Traefik container its credentials.
4. In `.env`, set `APP_HOST_REGEX` to `APP_HOST` escaped for a regex, such as `unc[.]example[.]com`.
5. Check the result with `docker compose -f docker-compose.prod.yml config`, then restart.

Previews don't match the subdomain router. Route their host to the app separately. See [Account subdomains](/reference/configuration#account-subdomains).

[Configuration](/reference/configuration) lists every environment variable. Then work through the [production checklist](/getting-started/production-checklist).

## Install from source

```bash
git clone https://github.com/uncooks/unc.git
cd unc/app
pnpm install
../scripts/init-env.sh .env
# In .env, fill in DATABASE_URL and UNC_PUBLIC_URL.
pnpm db:migrate
pnpm dev
```

The control plane comes up on `http://localhost:3000`.

To run a production build from source, install Playwright's headless Chromium first:

```bash
pnpm exec playwright install --only-shell chromium
pnpm build
pnpm start
```

If the host needs Chromium's system libraries, add `--with-deps` to the install command.

## Run the runtime without Docker

Use this to run a runtime from source, or on your laptop against a remote control plane.

::: warning
unc runs agents without permission prompts. An agent can run any command the runtime's user can. Outside a container, that user is you. The [agent sandbox](/concepts/runtimes#isolation) limits file access only on Linux with Landlock. Prefer the `runtime` service in the Compose file.
:::

1. Install the binaries. `cargo install` puts `unc`, `mem`, and `doc` in `~/.cargo/bin`, which needs to be on your `PATH`:

   ```bash
   git clone https://github.com/uncooks/unc.git && cd unc && cargo install --path runtime --locked --bin unc --bin mem --bin doc
   ```

2. On Linux, create the toolchain directories such as `~/.cache` and `~/.config`. The [agent sandbox](/concepts/runtimes#isolation) stops agents from creating new entries directly in your home directory.

3. Connect. The UI shows this command, filled in, when you create the runtime:

   ```bash
   UNC_RUNTIME_API_KEY=rt_... unc connect \
   	--url ws://localhost:3000/ws/runtime \
   	--runtime-id 01K... \
   	--mcp-url http://localhost:3000/mcp \
   	--repos-dir ~/unc-repos
   ```

   For a remote control plane, use `wss://` and `https://` URLs.

`--repos-dir` holds the clones and the worktrees, so give it disk space. The runtime reuses the agent CLI logins in `~/.claude`, `~/.codex`, and `~/.opencode`.

The agent sandbox needs Linux with Landlock ABI 3, which is kernel 6.2 or later. On other systems, the runtime logs a warning and runs agents without it. Sandboxed agents also can't create new entries directly in `--repos-dir` or in `--workdir`, which defaults to the current directory.

## Use your own PostgreSQL

The migrations run `CREATE EXTENSION vector`, which needs a superuser. The bundled `db` service has one. On a managed PostgreSQL, ask an admin to run this once per database before you migrate:

```sql
CREATE EXTENSION vector;
```

The migration then skips the statement and runs as your ordinary role.
