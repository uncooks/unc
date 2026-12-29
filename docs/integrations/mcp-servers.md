---
description: "Add MCP servers to give unc agents tools for your logs, traces, staging database or issue tracker."
---

# MCP servers

Add an MCP server to give agents tools beyond unc's own, such as your logs, traces, staging database, or issue tracker. The server belongs to your organization. Every agent in the projects you allow gets it, next to the built-in `unc` server.

## Add a server

You need to be an owner or admin of the organization.

1. Open your organization settings and go to Integrations.
2. Click **Add integration** → **MCP server**.
3. Enter an Alias. Agents see the server under this name. It must be unique in the organization, and it can't be `unc`.
4. Pick a Transport: HTTP for a server at a URL, or Command (stdio) to run a package. See [Run a server from a package](#run-a-server-from-a-package).
5. For HTTP, enter the URL and pick an Authentication:
   - No token: the server needs no token, or you send one in Static headers.
   - Bearer token: unc sends it in the `Authorization` header.
   - OAuth 2.0: you sign in to the server in your browser. OAuth client ID and OAuth scopes are optional. Leave them blank to use dynamic client registration and the server's default scopes.
6. Choose which projects get the server: All projects or Selected projects.

unc seals the tokens, headers, and environment variables you enter. After you save, the form shows only their last four characters.

When an OAuth sign-in expires, the server shows **Reconnect**. Agents don't get the server until you sign in again.

## How agents reach the server

Agents never see the server's credentials. The runtime opens them in memory, and its local proxy adds them to each call. See [Credentials](/concepts/runtimes#credentials).

The server and its OAuth endpoints must resolve to public HTTP or HTTPS addresses. The runtime rejects private, loopback, link-local, and reserved addresses, and it doesn't follow redirects. To use a private CA, start the runtime with `--upstream-ca-bundle`. To reach a private address in a local test, start it with `--allow-private-upstreams`.

A runtime of your organization has to be connected. Without one, calls to the server fail.

In verbose task chat, each tool call to the server is shown as one row. A **tool error** row means the server answered with an error or a failed result, and the error text appears below the row. A **transport error** row means the call didn't reach the server or got a non-2xx HTTP response.

## Run a server from a package

With Command (stdio), the runtime runs a package through `npx` or `uvx` instead of connecting to a URL. The runtime proxy starts one sandboxed process per agent and server. The agent CLI gets only a local HTTP endpoint.

A runtime offers these servers only when all of these hold:

- You opt in with `runtime connect --allow-stdio-mcp` or `UNC_ALLOW_STDIO_MCP=1`. `Dockerfile.runtime` sets it.
- The Linux Landlock sandbox is enforced.
- `npx` or `uvx` is on the agents' `PATH` when the runtime starts.

Otherwise the runtime withholds these servers from its agents. If the launcher that a server picks is missing, the launch posts a warning in task chat.

For `npx`, enter an npm package spec such as `@scope/pkg@1.2.3`. It runs as `npx --yes -- <package> <args…>`. For `uvx`, enter a tool such as `mcp-server-fetch`, `mcp-server-fetch==1.2.0`, or `pkg[extra]`. It runs as `uvx <package> <args…>`. The tool must have an executable with the same name as its package. Each entry in Arguments is a separate argv entry, so no shell runs it. Pin versions when you need the same result every time.

Packages download over the network. Agents can write to the npm and uv caches.

Put credentials in Environment variables. Only the server process gets them. They never reach the agent environment, the command arguments, or files. When the process fails, task chat shows a warning with the end of its stderr, with registered secrets redacted. See [Inside the runtime](/concepts/security#inside-the-runtime). The server's health doesn't change.

When a tool call fails, the runtime adds the error-level log messages the server sent during the call to the result the agent gets and to the call's row in task chat, with the server's environment values redacted. Many servers return only a generic error and send the actual cause in these messages. Log messages carry no call id, so when calls overlap the result says the entries may belong to another call.
