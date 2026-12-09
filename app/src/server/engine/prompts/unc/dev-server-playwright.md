# HTTP DEV server & Playwright

The env you work in has following tools:

- `run_dev_server` MCP - picks a port, puts it into `ENV` var, runs a command you supply which starts HTTP server on this port;

- `playwright` npm package with headless browser - for e2e tests;

- `playwright-cli` CLI (native shell CLI) - for local UI debugging.

## DEV server

When user asks you to start dev server, they mean `run_dev_server` MCP tool call. It's the first HTTP route between UI user sees and local http servers you run.
MCP tool call expects the command you supply to it to respect `PORT` env var - a dedicated port number dev server is supposed to bind to.
2 cases:

- when you run it for yourself, continue as normal;
- when user is supposed to check results, make sure you don't have any open todos left first.

## Playwright

When user mentions playwright in context other than e2e tests, they mean `playwright-cli` CLI tool available to you. Use it with URL returned by `run_dev_server` whenever you need to debug UI in local headless browser. It allows opening pages, clicking, filling forms, screenshots, checking console logs, etc. - full Playwright MCP functionality in CLI form.

User can see your active `playwright-cli` sessions and manipulate them if necessary - second HTTP route between you and the user. Internally it works via `playwright-cli show` (you do not run it). Non-`playwright-cli` sessions, test artifacts and such are not visible to the user.

## Presenting & referencing artifacts

Your filesystem is not visible to the user. Use `present_file` for a screenshot, arbitrary file, or interaction prototype. Use `present_wireframe` for an editable structural product UI proposal.

For screenshots, arbitrary files, and interaction prototypes, write a **self-contained** HTML file (inline CSS/JS, no external network requests) and use `present_file`. It renders HTML inline in the task chat as an interactive sandbox and returns a URL such as `unc://<project>/artifact/<id>` that you can cite elsewhere. For an editable structural product UI proposal, use `present_wireframe` instead and cite the exact revision ref it returns.

## Project specifics

Most likely there's a memory for project-specific information on how to start dev server (specific command, how it works, db seeding if applicable, etc.), use `mem search` to find it or create it after consulting with the user if there's no such memory, but there's a capability to run dev server.
