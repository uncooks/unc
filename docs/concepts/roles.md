---
description: "A role is a template for a unc agent: its harness, its model and a project-specific system prompt that bounds what the agent does."
---

# Roles

A **role** is a behavioral template for an agent. It picks the agent harness and model to use by default, and carries a project-specific system prompt layered on top of the default prompts built into unc. Think of roles as skills that work inside a workflow: a `fullstack` workflow for this project would have `ts`, `rust`, `ts-test`, and `validator` roles, each one bounding what its agent does.

Roles are scoped to a project. Manage them from the UI or through the [manager agent](#manager).

## Role configuration

Each role specifies:

- **Name.** Unique within the project, among active roles.
- **Avatar.** The icon shown for the role's agents.
- **Agent.** Which CLI (`claude`, `codex`, `opencode`), which model, and which effort level to run.
- **Advisory project.** Runs the role read-only against one of the projects this project [links to](/concepts/projects#linked-projects). Its agents read that project's memory and rules first. Everything they write stays in this project. See [Cross-project read scope](/concepts/memory#cross-project-read-scope).
- **Validator role.** Validation passes for plans and code go to this role. A workflow can have several validator roles. It then needs a default validator. A validator role can't have an advisory project.
- **Description.** Shown to other agents in their initial prompt, so they understand each other's purpose.
- **System prompt.** The part you write. Think of it as a skill. unc layers it on top of its own built-in prompts, which explain the environment and limit scope.

## Agent kinds

### Coordinator

The coordinator plans and orchestrates a regular task. Each regular task has one coordinator, spawned when the task starts. Manager, goal, and collab tasks have their own kinds of coordinator, described below.

Unless the task starts without a plan, the coordinator first submits one. With **Require plan approval** on, work waits for you to approve it. See [Plan approval gate](/reference/task-lifecycle#plan-approval-gate).

Within its task, only the coordinator can ask you a question or assign work. Workers raise blockers to it. It cannot raise one itself.

When the work is done, the coordinator stops any workers and submits a Result. In a project with a repository, unc then pushes the coordinator's branch and opens the pull request. With Result validation off, that happens on submission. With it on, it happens after validation passes.

With memory on, the coordinator then enters dreaming: it reviews the memory changes the task's agents made.

**Working alone.** A task with no workers is solo, and its coordinator does the work itself. Workers come from the workflow, or you add them to the task. Validators don't count as workers.

### Manager

The manager configures the project. It is the coordinator of a **Manager** task, which you start from the **+** menu or the composer on the project page.
On top of what a coordinator does, the manager creates and changes roles, workflows, memory kinds, and loops. It also manages the task backlog. It is the only agent that can change `unc`-kind memories, which hold system guidance.

It works in its task's workspace like a coordinator. In a project with a repository, it can edit files and commit. In a project without one, it gets read-only copies of the linked projects' repositories.

Every project has one manager role, used by all its Manager tasks. The manager cannot change or delete that role, and `list_roles` leaves it out.

### Goalie

The goalie is the coordinator of a [goal](/concepts/goals). It splits the goal into child tasks, which start on its runtime. When a child submits a Result, the goalie has validators from its goal workflow check it. Then it merges the child's branch into the goal branch and accepts the child, or sends it back with `request_changes`.

A goal can run for days, so the goalie keeps its context small. It doesn't read code or go into implementation details. It delegates them.

### Collab coordinator

A [collab](/concepts/collab) task covers three cases:

- **A conversation**, such as a Slack thread. The coordinator answers the people in it and writes documents. When people talk to each other, it stays quiet.
- **A feature across projects**, such as one that touches both the backend and the frontend. The coordinator plans the feature, then creates a child task in each project. It follows their status and steers them.
- **Several branches of one project.** Each child task starts from one branch and produces one pull request. The rest works as in the previous case.

A child that writes code waits until a member starts it, and members accept and merge its pull request. A child that delivers an answer starts right away, and the coordinator accepts it.

A collab starts without a plan. With **Require plan approval** on, the coordinator first submits a plan for you to approve.

### Worker

Workers execute assigned work inside their role's scope.
Workers explore the codebase to help the coordinator plan, commit code, and manage memories. When they hit something they cannot solve, they raise a blocker to the coordinator. They can ask another worker directly when they need more context. They never talk to you.

With memory on, a worker that the coordinator stops first enters its own dreaming phase. It reviews and updates the memories it touched, then shuts down.

### Validator

A validator is an agent of a role marked **Validator role**. It reviews plans and Results and reports what it finds. It cannot commit, push, or talk to you. See [Validation](/concepts/validation).

## Tool visibility

The MCP layer enforces tool availability, so an agent only sees the tools its role can call. Most tools are task-scoped. See [MCP tools](/reference/mcp-tools) for the full per-role surface.
