---
description: "A runtime is the unc process that runs your agents on your own machine or server. It holds their terminals, git worktrees and credentials."
---

# Runtimes

A **runtime** is the `unc` process that runs your agents. It runs on your own machine or a server and opens a WebSocket to the control plane. Agent processes, their terminals, and their git worktrees live on the runtime. So does every call that needs a stored credential.

::: warning
unc runs agents without permission prompts. An agent can run any command the runtime's user can. Run the runtime in a container, such as the `runtime` service in the Compose file. [Runtime images](/reference/runtime-images) lists the images and what each one needs from the host.
:::

## Shared and Dedicated runtimes

Every runtime belongs to one account, and an account can connect several. A **Shared** runtime runs tasks for any member of the account. A **Dedicated** runtime runs tasks only for the member it is assigned to. To change the assignee, delete the runtime and create a new one. Onboarding creates a Dedicated runtime for the person who sets it up.

Admins and the owner create, delete, and manage both kinds. The assignee of a Dedicated runtime can also edit its environment, toolchains, OpenCode auth, agent limit, and agent idle timeout.

## Where work runs

A task stays on the runtime its first agent started on. The coordinator, the workers, and every restart use it, so the coordinator can see the workers' branches and `git merge` their work. A goal's child tasks use the goal's runtime. If that runtime disconnects, agents wait until it reconnects. unc never moves a task to another runtime.

A loop runs on the runtime it names. When the trigger supports it, a loop can instead run on the Dedicated runtime of the person who triggered it. The work doesn't start if that runtime is disconnected, can't run the workflow's models, or isn't available to the loop's **Run as** member. unc doesn't pick another runtime in that case.

Repository work for the account, such as probes and pull requests, runs on a connected runtime of that account. unc tries the task's own runtime first, then a Shared runtime, then a Dedicated one.

## Agent limit

A runtime runs at most 128 agents at once, across all tasks and projects. To lower the limit, down to 1, open the runtime's settings. Agents over the limit wait and start in arrival order as slots free up. The CPU and RAM readings in the settings don't change the limit.

## Adapters

Each runtime reports which agent CLIs it has:

| Adapter    | CLI         |
| ---------- | ----------- |
| `claude`   | Claude Code |
| `codex`    | Codex CLI   |
| `opencode` | OpenCode    |

A [role](/concepts/roles) names the adapter and the model. If the task's runtime lacks either one, the agent fails to start with an error. unc never swaps in another adapter or model.

## Worktrees

Each agent works in its own git worktree, a separate directory on its own branch. All worktrees of one repository on one runtime share one bare clone.

| Agent       | Default branch                         |
| ----------- | -------------------------------------- |
| Coordinator | `unc/<task-slug>-<number>/coordinator` |
| Worker      | `unc/<task-slug>-<number>/<agent>`     |

Projects can set a branch name template in Settings → General → Repository. The template names the pushed coordinator branch; workers get the rendered name followed by `-<wire>`.

In a project without a repository, each agent gets an empty private directory instead. The agent keeps it across restarts.

Only the runtime talks to the remote. It runs clone, fetch, and push itself, through libgit2, and agents can't run `git fetch` or `git push`. The bare clone stores the remote URL without a token. No `git` or `ssh` process sees the token or the SSH key. No credential helper or SSH config runs.

The runtime sends the credential only to the project's own origin. A push changes only the requested branch. It fails if the remote moved since the last fetch. A `url.*.insteadOf` rewrite of the remote URL fails the operation.

Before a push, the runtime runs the worktree's `pre-push` hook. It is the only repository hook the runtime runs. The hook runs as a separate sandboxed process, with no credential in its arguments, input, or environment. See [Pre-push hooks](/concepts/git#pre-push-hooks).

Agents run as the runtime's user, so they can change any object or ref in the shared bare clone. That includes other agents' branches. A later push of such a branch publishes whatever the ref points to.

### Clean up worktrees

A checkout includes the agent's worktree, scratch folder, and caches, but not its conversation. When a task succeeds or is cancelled, the runtime removes the checkouts. A coordinator can keep its scratch workspace on success. A failed task keeps its files until you archive it, unless its work never began. Stopped workers and validators can keep their worktrees while a task is open. Long goals can leave many validator worktrees, and build output is usually what fills the disk. The project's [cleanup command](/reference/settings#cleanup-command) frees that space without deleting the work. Leave installed dependencies in place so an agent that resumes in the worktree doesn't have to reinstall them.

Removal can wait for the coordinator's closing memory review, a fork, a push, or a session export that still uses the files. A follow-up waits for pending removal, usually for a few seconds. Reopening does not cancel removal. If the runtime cannot move the old files, the start reports the problem.

Repository changes that invalidate an agent's checkout, and forks that fail for good, also remove the affected agent's conversation. [Task retention](/concepts/tasks#retention) explains what goes when records are deleted.

If a runtime is offline, it removes the files when it next connects and can still access the account. Files on a runtime that never reconnects stay there. If removal fails, unc retries automatically after an hour, or after a minute if the runtime is busy. Check the runtime log for errors that need your attention.

## Credentials

unc stores credentials sealed with the account's public key, so the control plane can't read them. A runtime receives its account's private key when it connects and opens credentials in memory. With an [external key broker](/reference/secrets#external-key-broker), only a runtime in a Kata VM gets the key. [Security](/concepts/security) covers the design.

The runtime's local proxy carries calls to the [MCP servers](/integrations/mcp-servers) you add. It adds their bearer tokens, static headers, and OAuth access tokens.

Those MCP servers and their OAuth endpoints must resolve to public HTTP or HTTPS addresses. The runtime rejects private, loopback, link-local, and reserved addresses. It also rejects a DNS reply that mixes public and blocked addresses. It doesn't follow redirects from those servers.

Two `unc connect` options change these checks:

- `--upstream-ca-bundle /path/to/roots.pem`, or `UNC_UPSTREAM_CA_BUNDLE`, adds PEM root certificates for HTTPS. With Docker, mount the file inside the runtime container. The address checks still apply.
- `--allow-private-upstreams` allows private MCP and OAuth addresses. Use it only for local integration tests. The runtime still verifies TLS certificates.

Other processes of the runtime's user can't read its memory or environment. Root, or a process with `CAP_SYS_PTRACE` on the runtime host, can.

## Agent environment

Agents don't inherit the runtime process's environment. They get only the variables you give them.

Set LLM keys and other variables in the env editor under **Settings → Runtimes**.

To pass variables from the runtime process to agents, list their names in `--agent-env-passthrough`:

```bash
unc connect --url wss://unc.example.com/ws/runtime --runtime-id 01K... \
	--agent-env-passthrough ANTHROPIC_API_KEY,OPENAI_API_KEY
```

`UNC_AGENT_ENV_PASSTHROUGH` takes the same comma-separated list.

## Images and toolchains

[Runtime images](/reference/runtime-images) covers the Dockerfiles, the toolchains they install, their caches, and the Docker daemon that agents get.

## Isolation

Agents run as the runtime's own user. On Linux, the runtime puts every process it starts in a [Landlock](https://docs.kernel.org/userspace-api/landlock.html) sandbox. The sandbox keeps these paths away from agents:

| Protected path                | What it holds                                           |
| ----------------------------- | ------------------------------------------------------- |
| `<repos-dir>/runtime`         | Each agent's MCP config, proxy token, and start details |
| `<repos-dir>/opencode-auth`   | OpenCode provider credentials                           |
| `<repos-dir>/session-exports` | Exported agent sessions                                 |
| `<workdir>/.unc`              | Messages waiting to be sent to unc                      |

- An agent can't read, write, or truncate those paths. It can read only its own `<repos-dir>/runtime/<id>`, and it can write its Playwright cache there.
- An agent can't read the environment or memory of the runtime, other agents, or their dev servers. From Landlock ABI 6, which is kernel 6.12, it can't signal them either.
- Each agent's local MCP proxy accepts only that agent's token, `UNC_MCP_PROXY_TOKEN`. A call without it gets a 403 and never reaches unc.
- At startup, the runtime removes `UNC_RUNTIME_API_KEY`, `HYPERDX_API_KEY`, `OTEL_*`, `UNC_DOCKER_SOCKET`, and `UNC_DOCKER_OWNED` from its own environment, so no agent inherits them. Under `unc-init`, the API key arrives through an inherited file descriptor and never enters the environment or the command line.
- Git hooks, fsmonitors, model discovery, and toolchain hooks run in a stricter sandbox with no access to the protected paths. A hook that an agent planted can't reach them when the runtime runs git.
- Agents can read and write each other's worktrees and agent directories. Coordinators need that to review and merge worker branches.

### Isolation limits

- The sandbox needs Landlock ABI 3, which is kernel 6.2. On older kernels and on macOS, agents run without it and the runtime logs a warning at startup. Only the user ID then separates agents, and any agent can read the protected paths.
- Landlock up to ABI 7 doesn't restrict Unix sockets. Group membership closes off the Docker daemon socket instead. See [Docker](/reference/runtime-images#docker).
- Agents share `/tmp` and can read each other's command lines. They also share the CLI configs, transcripts, and provider logins in `~/.claude`, `~/.codex`, and the OpenCode data directories.
- The Codex and OpenCode servers listen on loopback ports. Any local process can connect to them, other agents included.
- Agents can write the runtime's Codex metadata under `$CODEX_HOME/.unc`.
- Setuid binaries such as `sudo` gain no privileges inside an agent.
- Agents can't create, rename, or remove entries directly in `/`, `/home`, `$HOME`, `--repos-dir`, or the workdir, because each holds a protected path. Existing entries stay writable. The images create the HOME directories that toolchains need. Create any other HOME directory before the runtime starts. See [Build your own image](/reference/runtime-images#build-your-own-image).

The sandbox also stops Claude Code from saving `~/.claude.json` in HOME. If `CLAUDE_CONFIG_DIR` is unset, the runtime sets it to `~/.claude`, and Claude keeps its config in `$CLAUDE_CONFIG_DIR/.claude.json`. On first start, the runtime copies an existing `~/.claude.json` there.
