---
description: "Watch an agent's work live in unc: your web app on the agent's dev server and the browser it tests in, relayed even when the runtime is behind NAT."
---

# Previews

If your project is a web app, you can watch an agent's work live: your app running on the agent's dev server, and the browser the agent tests it in. Both run on the agent's runtime. unc relays them to your browser, so they work even when the runtime sits behind NAT.

## Dev server

An agent starts your app on its runtime when it needs to see it. While the app runs, a green globe appears on the agent's row in the right sidebar and in the chat status line. Click it to open the app. The app runs at its own origin, so routing, cookies, and hot reload behave as they do on your machine.

Each agent runs one dev server at a time. The server stops when the agent stops.

### Review a task in the running app

Turn on **Run dev server**, the globe toggle in the task's heading. It appears only on tasks with a code repository. With the toggle on, the coordinator starts the dev server once it submits its Result, so you can review the task in the running app.

## Agent's browser

Agents check UI with [`playwright-cli`](https://github.com/microsoft/playwright-cli), a Playwright browser driven from the shell. Browsers that Playwright tests start don't show here. While an agent has a `playwright-cli` session open, a violet monitor icon appears next to the globe. Click it to watch the browser live. You can click and type in it.

## Set up your project

- Make your dev command listen on the port in `PORT`, and accept connections within 30 seconds.
- Warm up routes that compile on their first request. The preview shows a 502 when a page sends nothing for 30 seconds.
- Save the dev command in a [memory](/concepts/memory), with any seed or setup steps your app needs. Agents look for it there. If no such memory exists, an agent asks you for the command and saves one.

## Configure preview hosts

Each preview gets its own hostname:

- The dev server is served from `<agentId>.<base>`.
- The agent's browser is served from `<agentId>-playwright.<base>`.

The base is `PREVIEW_BASE_HOST`. If you leave it unset, unc uses the hostname of `UNC_PUBLIC_URL`. In production, the base needs wildcard DNS and a wildcard TLS certificate for `*.<base>`. Locally, `PREVIEW_BASE_HOST=localhost` works without DNS changes, because browsers resolve every `*.localhost` name to your machine.
