---
description: "Reference for the unc runtime Docker images: what each one ships, toolchains, toolchain hooks and how to build your own image."
---

# Runtime images

The repository has four Dockerfiles for a [runtime](/concepts/runtimes). Three of them give agents a Docker daemon. A runtime can also run without Docker. See [Run the runtime without Docker](/getting-started/installation#run-the-runtime-without-docker).

## Images

| Dockerfile                  | Docker for agents                 |
| --------------------------- | --------------------------------- |
| `Dockerfile.runtime`        | None                              |
| `Dockerfile.runtime+dind`   | Its own daemon in the container   |
| `Dockerfile.kata-base`      | Its own daemon in a Kata VM guest |
| `Dockerfile.runtime+docker` | The host's daemon, bind-mounted   |

Two of them are published. `Dockerfile.runtime` is `ghcr.io/uncooks/unc/runtime`, built on Debian Bookworm buildpack-deps. `Dockerfile.runtime+dind` is `ghcr.io/uncooks/unc/runtime-dind`, built on the runtime image of the same release. The other three add Docker to the image in their `BASE_IMAGE` build arg, usually `Dockerfile.runtime` or your own image built from it.

`Dockerfile.runtime` bakes in Node.js 26.15.0, Python 3.15.3, uv 0.13.13, and pnpm 12.28.0. It also carries:

- Claude Code, Codex, and OpenCode.
- The `runtime` binary and the `mem`, `doc`, `workers`, and `todos` commands on the agents’ `PATH`.
- [Playwright](https://github.com/microsoft/playwright) with Chromium, and [`playwright-cli`](https://github.com/microsoft/playwright-cli).
- A C compiler and common development headers, for native Node modules and Rust crates with C dependencies.
- The system libraries Firefox needs, so `playwright install firefox` works without root.
- `jq`, `ripgrep`, `zip`, and `less`.

Go and Rust aren't baked in. They install on first use, from the runtime's toolchains or a project pin.

## Build your own image

Install tools such as `psql` with mise, from the runtime's [Toolchains settings](#toolchains-settings) or the project's mise config. Build your own image only for what mise can't install. Start from the published image:

```dockerfile
FROM ghcr.io/uncooks/unc/runtime:<version>
```

To build from your checkout, set `RUNTIME_DOCKERFILE` in `.env` to `Dockerfile.runtime` or to your own Dockerfile. Then run:

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

Agents can't create entries directly in `/home/unc`. See [Isolation](/concepts/runtimes#isolation). At every container start, `/usr/local/bin/runtime-home` creates `~/.cache`, `~/.config`, `~/.local/share`, and `~/.local/state`, also on an existing `/home/unc` volume. If your toolchains write elsewhere in HOME, list those directories in your image, space-separated and relative to HOME:

```dockerfile
ENV UNC_RUNTIME_HOME_DIRS=".gradle .m2"
```

If your image overrides `ENTRYPOINT`, keep `runtime-home` in front of `runtime`:

```dockerfile
ENTRYPOINT ["/usr/local/bin/runtime-home", "runtime"]
```

`runtime-home` looks up a bare command name only in the system directories, `/usr/local/sbin` through `/bin`. Give any other command as an absolute path.

## Toolchains

The images manage tool versions with [mise](https://mise.jdx.dev/). Three sources set a version. A later one overrides an earlier one:

1. **Image defaults** in `/etc/mise/config.toml`, installed from the locked versions in `/etc/mise/mise.lock`.
2. **Runtime-wide versions** in `~/.config/mise/config.toml`, which the runtime's [Toolchains settings](#toolchains-settings) write.
3. **Project pins** in the worktree, such as `node = "22.23.5"` under `[tools]` in `.mise.toml`, or a `rust-toolchain.toml`.

Runtime-wide and project versions don't have to be in the image's lockfile. A project can keep its own mise lockfile.

A pinned version that isn't installed yet installs on first use. Agents need no shell activation. Login shells for non-root users, including `bash -lc`, get this PATH:

```text
/usr/local/share/mise/shims:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/unc/.local/share/mise/shims:/home/unc/.cache/cargo/bin:/home/unc/.cache/go/bin
```

Root login shells keep Debian's system PATH.

A runtime-wide Rust entry names no profile or components. The store's rustup profile decides what comes with it. A new store uses rustup's `default` profile: rustc, cargo, rustfmt, Clippy, and the docs. The `minimal` profile, set with `rustup set profile`, leaves out rustfmt and Clippy.

Project mise config can run code. The runtime trusts it in agent sessions, dev servers, git hooks in agent worktrees, and cleanup commands. Stdio MCP servers ignore project mise config and use the runtime-wide or image versions.

The agent CLIs live in `/opt/unc/harness`. Their wrappers in `/usr/local/bin` run on the image's own Node at `/usr/local/lib/unc/node`, so a project's Node pin doesn't affect them.

### Toolchains settings

To set versions for every agent on a runtime, open the runtime's detail page and choose **Toolchains**. You can also set them when you create the runtime. If the runtime says it doesn't support Toolchains settings, update the runtime and its image.

Search for a tool by name and enter an exact version, such as `22.23.5` or `nightly-2026-08-13`. unc rejects the moving aliases `latest`, `lts`, `stable`, `nightly`, and `main`. It also rejects a bare major such as `22`. A partial version such as `22.11` installs the newest matching release. unc checks only the format. To make sure the version exists, look the tool up in the [mise registry](https://mise.jdx.dev/registry.html#tools).

Changes apply when the runtime next restarts. The runtime then runs `mise install` for up to 10 minutes and shows **Preparing toolchains** while agents wait. It skips the install when nothing changed and every version is installed. If the install fails or times out, agents start anyway. The runtime shows a failure notice with **Details**, and waiting tasks get a chat notice.

Installs download from public registries and release hosts, so the network sees which tools and versions you picked. On a Kata runtime that an [external key broker](/reference/secrets#external-key-broker) attests, the attestation covers the image. It doesn't cover tools installed later.

Tools that the image installs with mise follow the runtime-wide version: Node, Python, uv, pnpm, Go, and Rust. Tools it installs another way keep the image's version. That includes the agent CLIs and the system packages.

The runtime doesn't offer Toolchains settings when any of these hold:

- `MISE_CONFIG_DIR` or `MISE_GLOBAL_CONFIG_FILE` is set.
- `XDG_CONFIG_HOME` is outside `$HOME/.config`.

An agent can override those variables for itself, or write mise files in `~/.config/mise/config.local.toml` or `~/.config/mise/conf.d/`. Its own settings then win for that agent.

### Shared caches

The Kata image mounts its store over `/home`, which hides anything the image puts there. So the baked toolchains, the agent CLIs, and the browsers live outside `/home`, read-only. Agents share these paths across restarts:

| Path                     | Contents                                                           | Set by                          |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------- |
| `~/.local/share/mise`    | User tool installs and shims                                       | `MISE_DATA_DIR` in image `ENV`  |
| `~/.local/state/mise`    | mise state                                                         | `MISE_STATE_DIR` in image `ENV` |
| `~/.cache/mise`          | mise downloads and cache                                           | `MISE_CACHE_DIR` in image `ENV` |
| `~/.cache/npm`           | npm cache                                                          | System mise `[env]`             |
| `~/.cache/pnpm/store`    | pnpm content store                                                 | `~/.config/pnpm/config.yaml`    |
| `~/.cache/pnpm/cache`    | pnpm metadata cache                                                | `~/.config/pnpm/config.yaml`    |
| `~/.cache/cargo`         | `CARGO_HOME`: registry, git dependencies, `cargo install` binaries | Image `ENV`                     |
| `~/.cache/rustup`        | `RUSTUP_HOME`: installed Rust toolchains                           | Image `ENV`                     |
| `~/.cache/go`            | `GOPATH`: module cache, `go install` binaries                      | System mise `[env]`             |
| `~/.cache/go-build`      | `GOCACHE`                                                          | System mise `[env]`             |
| `~/.cache/ms-playwright` | `PLAYWRIGHT_BROWSERS_PATH`                                         | The runtime                     |
| `~/.cache/uv`            | uv cache, including `uvx` tool environments                        | `/etc/uv/uv.toml`               |

Each agent also gets its own `XDG_CACHE_HOME`, which keeps its `playwright-cli` sessions apart. The runtime deletes it when the agent exits.

### Old versions

At startup, the runtime uninstalls tool versions that no project or runtime-wide setting has used within their retention period. A version's retention period is the longest **Clear stale tasks** period among the verified repository stores that used it. It is 30 days when no repository did. A repository with **Clear stale tasks** off keeps its versions forever. A policy cannot shorten retention for another repository at the same URL. The runtime takes these policies from the recorded repositories of the projects with checkouts on it. It installs tools even if it cannot verify a repository, but uninstalls nothing if a repository has to be left out or it has not received a complete list since startup. The runtime never removes a selected version or the default Rust toolchain.

The runtime records which versions are in use by scanning worktrees at shutdown. After a crash there is no scan, so it deletes nothing. `~/.local/state/unc-mise/used.json` shows what the last scan saw.

## Toolchain hooks

The images set `UNC_TOOLCHAIN_HOOK` to `/usr/local/bin/unc-toolchain`. With the variable unset, no hook runs. At startup, before any agent starts, the runtime runs `$UNC_TOOLCHAIN_HOOK seed` and waits up to 60 seconds for it. It then runs `$UNC_TOOLCHAIN_HOOK gc` in the background.

- `seed` links the image's browsers into the shared directories and runs `uv cache prune`.
- `gc` runs each tool's cache cleanup: `npm cache verify`, `pnpm store prune`, and Playwright's removal of unused browsers. Cargo and Go trim their own caches.

The uv prune runs in `seed` because it needs uv's cache to itself. Any running uv or uvx process holds the cache, and a uvx [MCP server](/integrations/mcp-servers#run-a-server-from-a-package) holds it for as long as it runs. If something still holds the cache after 5 seconds, the prune is skipped until the next startup.

To add seed or cleanup steps in your image, put a POSIX sh file at `/etc/unc/toolchains.d/<name>.sh`:

- `unc-toolchain` sources the files in name order, each in its own subshell under `set -eu`. It calls `toolchain_seed` or `toolchain_gc` if the file defines them.
- A failing file logs `unc-toolchain: <name>: …`. The other files still run.
- The files run in the agent sandbox, with the agent environment. They can't create entries directly in HOME, so write under `~/.cache` or `~/.config`.
- The files can't set environment variables for the runtime or for agents. Use image `ENV`, or a config file that the file writes.
- `unc_link_tree SRC DST` makes `DST` a real directory and links into it each entry of `SRC` that `DST` lacks. It deletes dangling links into `SRC`. It leaves real entries and dot-entries alone.

The image's npm file:

```sh
# /etc/unc/toolchains.d/npm.sh: the image's mise [env] pins npm's cache to ~/.cache/npm
toolchain_gc() {
	command -v npm >/dev/null 2>&1 || return 0
	npm cache verify
}
```

## Docker

The dind, Kata, and host-socket images give agents a Docker daemon for testcontainers, `docker compose`, or a throwaway test database. Agents don't clean up what they start. Containers outlive the agent that started them, and volumes, networks, and images fill the disk. The runtime does the cleanup.

Each agent gets its own Docker socket, passed to the agent and its dev server as `DOCKER_HOST`. The runtime forwards requests to the real daemon. It labels every container, volume, network, and image build with the agent that made it: `unc.agent-id`, `unc.runtime-id`, and `unc.incarnation`. Other requests pass through unchanged, so `docker run -it`, `docker logs --follow`, and `docker exec` work.

The socket answers 403 to anything that gives a container more than an ordinary unprivileged container gets:

- `--privileged`
- Added capabilities
- Host network, pid, ipc, uts, userns, or cgroup namespaces
- Devices
- `seccomp=unconfined` or `apparmor=unconfined`
- A restart policy
- Plugin installs and swarm
- Host bind mounts, except from the agent's own worktree or agent directory

Named volumes, tmpfs, and `docker cp` work. The socket checks mounts again when a container starts, so a container created another way can't start with a forbidden mount. An allowed bind mount still exposes the agent's whole worktree to the container.

Testcontainers' Java client runs the Ryuk reaper privileged by default. The runtime sets `TESTCONTAINERS_RYUK_CONTAINER_PRIVILEGED=false` for every agent and dev server, so testcontainers works unchanged.

### Cleanup

| When                                          | What the runtime deletes                                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| An agent exits, is stopped, or fails to start | Its containers with their anonymous volumes, its networks, and its named volumes. It kills running containers first |
| The runtime starts                            | Every labeled resource, because after a restart none can have a live owner                                          |

A runtime that owns its daemon also prunes stopped containers, dangling volumes and networks, unused images, and build cache. It prunes at every start, and when an agent exits while no other agent is running.

An agent that ignores `DOCKER_HOST` and opens the default socket still gets its resources labeled, as `unattributed`. They have no known owner. The runtime deletes them, even running ones, at the next agent exit that leaves the runtime idle and at the next runtime start.

A runtime on the host's Docker socket never prunes. It deletes only what its own agents created. Your other containers, volumes, and images stay. Agent containers still run on the same daemon as your own, so prefer the dind or Kata image.

Containers can leave files in a worktree that the runtime's user can't delete, such as a database's data directory owned by the container's uid. A runtime that owns its daemon hands those directories back to its user before it removes the worktree. It uses a short-lived root container that mounts only the worktree. On the host's daemon it can't do that, so removal can fail with a runtime log error that names the directory's owner and mode. Fix the permissions and unc retries automatically. See [Clean up worktrees](/concepts/runtimes#clean-up-worktrees).

### Run the Docker images

Outside Kata, use `ghcr.io/uncooks/unc/runtime-dind`, or your own build of `Dockerfile.runtime+dind`. It needs `--privileged` and a volume on `/var/lib/docker`. Without the volume, Docker falls back to the `vfs` storage driver and copies every image layer in full. The comment at the top of the Dockerfile shows the run command.

With `Dockerfile.runtime+docker`, mount the host socket at `/var/run/docker-host.sock`. The runtime then serves the default path `/var/run/docker.sock` itself and labels that traffic too. If you mount the host socket at the default path, any agent that ignores `DOCKER_HOST` reaches the host daemon, and its containers get no labels.

On the dind and Kata images, the real daemon socket, `/run/unc-docker/dockerd.sock`, belongs to the `docker` group. Every process the runtime starts drops that group. An agent that opens the socket directly gets `EACCES` and has to use its own socket. Dropping the group needs `CAP_SETGID`. A runtime that can reach the daemon through a group but lacks the capability refuses to start agents and logs why. On the host-socket image, give the runtime that capability, or keep the host socket out of its groups.
