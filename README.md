<p align="center">
  <a href="https://unc.sh">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/wordmark-dark.svg">
      <img src="docs/public/assets/wordmark.svg" alt="unc" width="180">
    </picture>
  </a>
</p>

<p align="center">Self-hosted agent orchestrator. Your agents work in a VM, you steer from your phone.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-blue" alt="License: AGPLv3"></a>
  <a href="https://unc.sh/docs"><img src="https://img.shields.io/badge/docs-unc.sh%2Fdocs-informational" alt="Docs: unc.sh/docs"></a>
  <a href="#requirements"><img src="https://img.shields.io/badge/status-alpha-orange" alt="Status: alpha"></a>
</p>

<p align="center">
  <a href="https://unc.sh/docs">Docs</a> ·
  <a href="https://unc.sh/docs/getting-started/quick-start">Quick start</a> ·
  <a href="https://unc.sh/docs/getting-started/installation">Installation</a> ·
  <a href="https://unc.sh/docs/concepts/architecture">Architecture</a>
</p>

<div align="center">
  <a href="https://unc.sh/#developer">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/unc-demo-dark-1120.webp">
      <img src=".github/assets/unc-demo-light-1120.webp" alt="unc: one task from brief to merged PR">
    </picture>
  </a>

  </div>

<p align="center"><em>Simplified demo · <a href=".github/assets/unc-task-light.webp">See the actual UI</a></em></p>

## How it works

You hand unc a piece of work and pick a workflow for it. An agent or a team of agents runs it on your own machine or in the cloud, in real git worktrees. Agents share one project memory, whatever model or harness they run on. You approve a plan, answer a question, or review a result from the web UI or your phone, instead of watching a terminal. Branches and pull requests come back to you.

That piece of work is a **task**. Starting a task spawns a **coordinator** agent from the **workflow** you picked. Until **workers** join, the coordinator does the work itself. After that, it delegates the parts that suit them. Each agent runs a **role**: a harness, a model, and a system prompt that bounds what the agent does. Every coding agent works in its own git worktree, with a full terminal.

Agents run on a **runtime**, a process on your machine or in the cloud. A runtime owns everything ephemeral: Claude Code, Codex and OpenCode processes, git operations, PTYs, worktrees, temporary files such as uploads, and anything agents start themselves, like Docker containers. The web app keeps everything durable in Postgres.

<a href="docs/public/assets/unc-architecture-light.svg">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/public/assets/unc-architecture-dark.svg">
    <img src="docs/public/assets/unc-architecture-light.svg" alt="Use the unc web app from a phone or browser. Slack, GitHub, GitLab, API calls and custom webhooks feed into the web app. It keeps shared state in PostgreSQL and file storage. Runtimes on a laptop and a cloud VM connect outbound over WebSocket and MCP. Each coding agent has its own git worktree. Only runtimes fetch from and push to Git forges and call remote MCP servers.">
  </picture>
</a>

**Memory** is a project-scoped knowledge base. Agents must read it before they start and write to it as they go, so whatever one task discovers, the next task starts with.

A **validator** agent reviews the plan before work starts and the code once it's done. The coordinator fixes what the validator finds, or asks you to decide. **Validation effort** sets how many review rounds each plan and result gets. You write each validator's prompt for your project and pick which validators a workflow uses.

A **goal** is a task that runs other tasks. It splits a larger objective into child tasks and merges each finished child into one goal branch. A **collab** is a task built around a conversation between people and agents. When the work needs code, it creates child tasks in its own project or a linked one.

A **loop** reacts to a Slack mention, a GitHub or GitLab comment, an incoming webhook or a schedule. It starts a task, or hands the event to one that is already running.

If you build a web app, **previews** show the agent's dev server and its Playwright test browser live, even when the runtime sits behind NAT. Agents can propose a screen as a **wireframe**, a static sketch that you and the agent annotate and revise before anyone writes code. When you need an interactive demo, they write a plain **HTML** file instead.

**Rules** add text to every agent's prompt and block commands agents must never run.

The UI is minimal but dense:

<a href=".github/assets/unc-task-light.webp">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/unc-task-dark.webp">
    <img src=".github/assets/unc-task-light.webp" alt="A unc task: the coordinator asks a test agent to check its work, a validator finds nothing, and the result waits for your review">
  </picture>
</a>

## Project memory

Memories in unc are small Markdown notes, about 1k tokens each, linked to each other. Agents search them via the `mem` CLI and follow the links to build context in a few reads. Claude Code, Codex, and OpenCode agents share the same memory. Your local apps can also use memory via unc MCP.

Search runs three rankings over the same memories: full-text on titles, full-text on body chunks, and semantic similarity from a small embedding model (bge-small) that runs inside the web app, with vectors stored in Postgres. Reciprocal rank fusion merges the three lists. Exact identifiers like a function name still hit. No external embedding API is involved.

- Every task starts with what earlier tasks learned.
- A few memories often replace several explore subagents at 150k tokens apiece.
- Memories record decisions. The code keeps the ifs and loops.
- It's automatic. After a small initial push, agents keep memory current themselves. At the end of a task they update what changed, write down what they learned, and merge duplicates.

## Cloud

Running unc locally works fine, but doesn't really make sense. Consider running it in a VM:

- Project memory, workflows, rules are shared across all your teammates, across all harnesses.
- Collaboration on tasks becomes easier: you just @-mention someone to check your plan.
- Your laptop stays free for your own hands-on work, concurrency goes up.
- Slack also works: a bug report thread gets diagnosed by mentioning @unc. Feature planning in a thread iterates fast, since the agents already know the project.
- The mobile app (PWA) keeps all your tasks with you.

## Workflows

A workflow captures how you want work done: the agent team, each with its own instructions, and a few settings. You define a workflow and its roles once, then pick it when you start a task.

- It splits a large task among several agents. The frontend agent knows to reuse components, the backend agent minds backward compatibility, and the validator always checks the edge cases you tend to miss.
- Forking reuses one agent's exploration across several assignments, so the forked agents skip orientation. Where the harness supports it, forks also reuse the token cache.
- Once you add a **validator** to a workflow, it checks plans and reviews code automatically, before work starts and before your code reaches upstream.

## Automation

unc automates the tedious parts, so your attention goes to decisions and reviews.

- Less context switching. unc pulls you in only when it needs you: a question to answer, a plan to approve, a result to review, or a blocker along the way.
- Nudges keep agents moving when they stall, loop, or wander off. unc cleans up worktrees, files and Docker containers once a task no longer needs them.
- The agent that owns a task fixes its validation findings, CI failures, and merge conflicts. An @unc comment on a merged PR brings that specific session back.
- Loops (early access) run recurring jobs such as daily log checks, crash report investigations and bug hunts. They also react to external events like a GitHub issue assignment or a PR comment.

## Numbers

Numbers (medians over the last 300 solo tasks on unc's 700k-line codebase + 1.1M lines of tests, the simplest 1 agent + 1 validator workflow for clarity, without the per-model alignment instructions we actually use):

- context at plan submission: 102k for Opus (trivial plans at ~30k), 54k for Sol, 72k for GLM;
- total subagent runs: 19, 11 of which were done by GLM on one task;
- time to a good plan, including ~2.3 validation rounds: 6.5 min for Opus, ~4 min for the rest;
- code review rounds: 3 for Opus, 2 for the rest;
- memory operations: 7 reads and 4 writes per task;
- coding agent time per task: 42 min for Opus (+13 min of validation), 21 min for Sol (+7 min), 43 min for GLM;
- context at the first token, compared to the harness defaults: 6k less on Claude Code, 1k less on Codex, 15k more on OpenCode, which lacks deferred MCP tools.

## Requirements

- The web app and its database need at least 2 GB of RAM and 2 CPUs. Each agent session takes from 50 MB of RAM up to whatever your test suite needs.
- Agent messages and memory bookkeeping add some tokens on top of the work itself. Memory often pays that back, since a few 1k-token memories cost far less than the explore subagents they replace.
- unc is in alpha. Expect rough edges and frequent updates. A release may break things, and when it does, it ships migration instructions.

## Run it

Self-host with Docker Compose. It runs the web app and Postgres with pgvector:

```bash
git clone https://github.com/uncooks/unc.git
cd unc
./scripts/init-env.sh   # generates secrets and writes .env
docker compose up -d    # app on http://localhost:3000
```

Sign up and follow the onboarding. It creates a runtime and shows its ID and API key. Put both in `.env`, then start the runtime:

```bash
docker compose --profile runtime up -d
```

[Installation](https://unc.sh/docs/getting-started/installation) has the details, production setup included.

The rest of the docs live at [unc.sh/docs](https://unc.sh/docs). Good places to start are [quick start](https://unc.sh/docs/getting-started/quick-start), [architecture](https://unc.sh/docs/concepts/architecture) and [integrations](https://unc.sh/docs/integrations/slack).

## License

[AGPLv3](LICENSE), free for both commercial and non-commercial use.
