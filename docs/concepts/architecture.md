---
description: "How unc is built: a control plane that keeps the records in PostgreSQL, and runtimes that run coding agents in their own git worktrees."
---

# Architecture

unc has two parts: the control plane and the runtimes. The control plane keeps the records. A runtime runs the agents.

[![The unc web app stores shared state in PostgreSQL and file storage. Runtimes on a laptop and a cloud VM connect to the web app, Git forges and remote MCP servers. Each coding agent has its own git worktree.](/assets/unc-architecture-light.svg)](/assets/unc-architecture-light.svg){.light-only}
[![The unc web app stores shared state in PostgreSQL and file storage. Runtimes on a laptop and a cloud VM connect to the web app, Git forges and remote MCP servers. Each coding agent has its own git worktree.](/assets/unc-architecture-dark.svg)](/assets/unc-architecture-dark.svg){.dark-only}

The runtime opens every connection it uses, so its host needs no inbound port. A runtime on your laptop or behind NAT works. Your browser reaches the [dev server and the agent's browser](/concepts/previews) through the control plane too.

## Control plane

The **control plane** is the web app you use, backed by PostgreSQL. PostgreSQL holds tasks, chat, memory, documents, and settings. Uploads and files that agents show you go to file storage: a local directory or an S3 bucket.

Agents talk to the control plane through its MCP server at `/mcp`. That's how they read their assignment, report progress, and submit results.

### Integrations

Slack, GitHub, GitLab, webhooks, and schedules all reach unc the same way. unc checks that each incoming event is genuine and stores it before it acts, so a restart loses nothing. A [loop](/concepts/loops) can start a new task from the event. An event in a conversation that a task is already part of, such as its Slack thread or its pull request, goes to that task.

Replies go back where the task came from, such as the Slack thread or the pull request. unc records every send and retries one only when a retry can't post it twice.

## Runtime

The **runtime** is a Rust process that runs the agent CLIs. It keeps bare clones of your repositories, creates a git worktree for each agent, and pushes branches when the control plane tells it to. The clones, worktrees, agent conversations, and CLI logins live on the runtime's host. The control plane records which agent files to remove; the runtime removes them without holding up task deletion. See [Clean up worktrees](/concepts/runtimes#clean-up-worktrees).

The runtime connects to the control plane over a WebSocket at `/ws/runtime`. The control plane sends commands, such as start this agent or push this branch. The runtime reports back what its agents do.

An account can connect several runtimes, such as one in the cloud and one on your laptop. See [Runtimes](/concepts/runtimes).
