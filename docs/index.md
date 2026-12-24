---
description: "unc is a self-hosted orchestrator for coding agents. It runs Claude Code, Codex and OpenCode in containers or VMs, and you steer each task from your phone."
---

# Overview

unc is a self-hosted orchestrator for coding agents. It runs Claude Code, Codex and OpenCode in Docker containers or Kata VMs. A task runs as one agent or a team of agents, and you steer it from a web app on your laptop or phone.

## How it works

You hand unc a piece of work and pick a workflow for it. An agent or a team of agents runs it on your own machine or in the cloud, in real git worktrees. Agents share one project memory, whatever model or harness they run on. You approve a plan, answer a question, or review a result from the web UI or your phone, instead of watching a terminal. Branches and pull requests come back to you.

That piece of work is a **task**. Starting a task spawns a **coordinator** agent from the **workflow** you picked. Until **workers** join, the coordinator does the work itself. After that, it delegates the parts that suit them. Each agent runs a **role**: a harness, a model, and a system prompt that bounds what the agent does. Every coding agent works in its own git worktree, with a full terminal.

Agents run on a **runtime**, a process on your machine or in the cloud. A runtime owns everything ephemeral: Claude Code, Codex and OpenCode processes, git operations, PTYs, worktrees, temporary files such as uploads, and anything agents start themselves, like Docker containers. The web app keeps everything durable in Postgres, the only source of truth.

**Memory** is a project-scoped knowledge base. Agents must read it before they start and write to it as they go, so whatever one task discovers, the next task starts with.

A **validator** agent reviews the plan before work starts and the code once it's done. The coordinator fixes what the validator finds, or asks you to decide. **Validation effort** sets how many review rounds each plan and result gets. You write each validator's prompt for your project and pick which validators a workflow uses.

A **goal** is a task that runs other tasks. It splits a larger objective into child tasks and merges each finished child into one goal branch. A **collab** is a task built around a conversation between people and agents. When the work needs code, it creates child tasks in its own project or a linked one.

A **loop** reacts to a Slack mention, a GitHub or GitLab comment, an incoming webhook or a schedule. It starts a task, or hands the event to one that is already running.

If you build a web app, **previews** show the agent's dev server and its Playwright test browser live, even when the runtime sits behind NAT. Agents can propose a screen as a **wireframe**, a static sketch that you and the agent annotate and revise before anyone writes code. When you need an interactive demo, they write a plain **HTML** file instead.

**Rules** add text to every agent's prompt and block commands agents must never run.

The UI is minimal but dense:

[![A unc task: the coordinator asks a test agent to check its work, a validator finds nothing, and the result waits for your review](/assets/unc-task-light.webp)](/assets/unc-task-light.webp){.light-only}
[![A unc task: the coordinator asks a test agent to check its work, a validator finds nothing, and the result waits for your review](/assets/unc-task-dark.webp)](/assets/unc-task-dark.webp){.dark-only}

## Why cloud

Running unc locally works fine. Moving it to a VM gets you more:

- Project memory, workflows and rules are shared with all your teammates, across all harnesses.
- Collaboration on tasks becomes easier. Each task keeps its session, pull request, review, and follow-ups together. One search covers every task in your projects, your teammates' included, along with chat, documents, and memories.
- Agents run unprivileged, in sandboxes.
- Your laptop stays free for your own hands-on work. Concurrency goes up.
- You can work from Slack. Ask an agent with log access in a bug report thread and it diagnoses the bug right there. Feature planning in a thread iterates fast, since the agents already know the project.
- The mobile app (PWA) keeps all your tasks with you.

## Why memory

Memories are small markdown notes, about 1k tokens each, linked to each other. Agents search them with the `mem` CLI and follow the links to build context in a few reads. Claude Code, Codex, and OpenCode agents share the same memory. So do the agents on your own machine, through the unc MCP server and the unc skill. See [Client MCP tokens](/concepts/accounts#client-mcp-tokens).

Search runs three rankings over the same memories: full-text on titles, full-text on body chunks, and semantic similarity from a small embedding model (bge-small) that runs inside the web app, with vectors stored in Postgres. Reciprocal rank fusion merges the three lists. Exact identifiers like a function name still hit. No external embedding API is involved.

- Every task starts with what earlier tasks learned.
- A few memories often replace several explore subagents at 150k tokens apiece.
- Memories record decisions. The code keeps the ifs and loops.
- It's automatic. After a small initial push, agents keep memory current themselves. At the end of a task they update what changed, write down what they learned, and merge duplicates.

## Why workflows

A workflow captures how you want work done: the agent team and a few settings. Every task that uses it follows that.

- It splits a large task among several agents, each with its own instructions. The frontend agent knows to reuse components, the backend agent minds backward compatibility, and the validator always checks the edge cases you tend to miss.
- A strong model can plan and coordinate while cheaper models do most of the work.
- Forking reuses one agent's exploration across several assignments, so the forked agents skip orientation. Where the harness supports it, forks also reuse the token cache.
- Once you add a validator to a workflow, it checks plans and reviews code automatically, before work starts and before your code reaches upstream.
- You define a workflow and its roles once, then pick it when you start a task.

## Why automation

unc automates the tedious parts, so your attention goes to decisions and reviews.

- Less context switching. unc pulls you in only when it needs you: a question to answer, a plan to approve, a result to review, or a blocker along the way. If you don't get to it within 5 minutes, a [push notification](/getting-started/mobile-app) reaches your phone.
- Agents never stop to ask for permission. Each gets a full terminal inside its sandbox, so there are no approval prompts to click through.
- Nudges keep agents moving when they stall, loop, or wander off.
- The agent that owns a task fixes its validation findings, CI failures, and merge conflicts. You can reach it from the unc UI, a PR or MR comment, or Slack.
- unc cleans up agent files and Docker containers. A completed or cancelled task gives up its checkouts, but keeps its conversations until [retention or deletion](/concepts/tasks#retention).
- Loops (early access) run recurring jobs such as nightly log checks on a cheap model, crash report investigations and bug hunts. They also react to external events like a GitHub issue assignment or a PR comment.

## What it costs you

- The web app and its database need at least 2 GB of RAM and 2 CPUs. Each agent session takes from 50 MB of RAM up to whatever your test suite needs.
- Agent messages and memory bookkeeping add some tokens on top of the work itself. Memory often pays that back, since a few 1k-token memories cost far less than the explore subagents they replace.
- unc is in alpha. Expect rough edges and frequent updates. A release may break things, and when it does, it ships migration instructions.

## How to run unc

[Self-host unc](/getting-started/installation). It is free for both commercial and non-commercial use under AGPLv3.

## Where to go

- **Start here.** [Installation](/getting-started/installation), [running your first task](/getting-started/quick-start), and [adding a second agent](/getting-started/first-workflow), then the [production checklist](/getting-started/production-checklist) and [your phone](/getting-started/mobile-app).
- **Concepts.** The model in detail: [architecture](/concepts/architecture),
  [runtimes](/concepts/runtimes), [roles](/concepts/roles), [workflows](/concepts/workflows),
  [tasks](/concepts/tasks), [todos](/concepts/todos), [goals](/concepts/goals),
  [nudges](/concepts/nudges), [memory](/concepts/memory),
  [rules](/concepts/rules), [collab](/concepts/collab), and
  [accounts and organizations](/concepts/accounts).
- **Integrations.** [GitHub and GitLab](/concepts/git), [Slack](/integrations/slack),
  [webhooks](/integrations/webhooks), and [schedules](/integrations/schedules).
- **Reference.** [Agent states](/reference/agent-states), [configuration](/reference/configuration),
  [MCP tools](/reference/mcp-tools), [settings](/reference/settings), and
  [task lifecycle](/reference/task-lifecycle).
