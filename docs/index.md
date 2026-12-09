# Overview

unc is an orchestrator for coding agents.

## TLDR

You hand unc a piece of work and pick a workflow for it. An agent or a team of agents runs it on your own machine or in the cloud, in real git worktrees. Agents share one project memory. You approve a plan, answer a question, or review a result from the web UI or your phone, instead of watching a terminal. Branches and pull requests come back to you.

That piece of work is a **task**. Starting a task spawns a **coordinator** agent from the **workflow** you picked. While the coordinator is the only non-validator agent on the task, it does the work itself. Once **workers** join, it delegates suitable work to them. Each agent runs a **role**: a harness, a model, and a system prompt that bounds what the agent does. Every coding agent works in its own git worktree, with a full terminal.

Agents run on a **runtime**, a process on your machine or in the cloud. A runtime owns everything ephemeral: harness processes (Claude Code, Codex CLI, and OpenCode), git ops, PTYs, worktrees, temporary files such as uploads, and the processes agents start, such as Docker containers. The control plane owns everything durable and is the only source of truth.

**Memory** is a project-scoped knowledge base. Agents have to read it before they work and have to write to it as they go, so what one task discovers is context the next task starts with.

In **validation**, a validator agent reviews the plan before work starts and the code once it's done. The coordinator fixes what it finds or asks you for a call. **Validation effort** sets how many review rounds each plan and result gets. You write each validator's prompt for your project and pick which validators a workflow uses.

A **goal** is a task that runs other tasks. It splits a larger objective into child tasks and merges each finished child into one goal branch. A **collab** is a task built around a conversation between people and agents. When the work needs code, it creates child tasks in its own project or a linked one.

A **loop** starts a task, or hands the event to a running one, when a Slack mention, a GitHub or GitLab comment, an incoming webhook, or a schedule fires.

For a web app, **previews** show the agent's dev server and the Playwright browser it tests in, live, even when the runtime sits behind NAT. Agents can propose a screen as a **wireframe**, a static sketch you both revise and annotate before anyone writes code, or as a plain **HTML** file when you need an interactive demo.

**Rules** add text to every agent's prompt and block commands agents must never run.

## Why cloud

Your work goes where you go, phone included.

- Agents run unprivileged, in sandboxes.
- Your laptop stays free for your own hands-on work. Concurrency goes up a lot.
- unc cleans up whatever agents leave behind: worktrees, containers, files.
- Each task keeps its session, pull request, review, and follow-ups together. One search covers every task in your projects, your teammates' included, along with chat, documents, and memories.
- Roles and rules apply to every harness, so one setup serves them all.
- Your team can work with your agents over Slack. Teammates ask agents the questions that would otherwise come to you, and plan with agents that know the project's memory and code.
- The mobile app (PWA) keeps all your tasks with you.

## Why memory

Memories are small markdown notes, about 1k tokens each, linked to each other. Agents search them and follow the links to build context in a few reads. Claude Code, Codex, and OpenCode agents share the same memory.

- Every task starts with what earlier tasks learned.
- A few memories often replace several explore subagents at 150k tokens apiece.
- Memories record decisions. The code keeps the ifs and loops.
- It's automatic. After a small initial push, agents keep memory current themselves. At the end of a task they update what changed, write down what they learned, and merge duplicates.

## Why workflows

A workflow captures how you want work done: the agent team and a few settings. Every task that uses it follows that.

- It splits a large task among several agents, each with its own context window, harness, and model.
- Forking reuses one agent's exploration across several assignments, so the forked agents skip orientation. Some harnesses also reuse the token cache when forking.
- Once you add a validator to a workflow, it checks plans and reviews code automatically, before work starts and before your code reaches upstream.
- You define a workflow and its roles once, then pick it when you start a task.

## Why automation

unc automates the tedious parts, so your attention goes to decisions and reviews.

- Less context switching. unc asks you for input only when it needs a decision: an answer, a plan approval, a result review, or a blocker along the way.
- Nudges keep agents moving when they stall, loop, or wander off.
- The agent that owns a task fixes its validation findings, CI failures, and merge conflicts. You can reach it from the unc UI, a PR or MR comment, or Slack.
- Loops (early access) run recurring jobs such as daily log checks, crash report investigations, and bug hunts.

## What it costs you

- The control plane needs at least 2 GB of RAM and 2 CPUs. Each agent session takes from 50 MB of RAM up to whatever your test suite needs.
- Agent messages and memory bookkeeping add some tokens on top of the work itself. Memory often pays that back, since a few 1k-token memories cost far less than the explore subagents they replace.
- unc is alpha. Expect rough edges, and breaking changes between releases.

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
