---
description: "Run your first coding task in unc with one agent on a solo workflow, from the brief to a merged pull request."
---

# Quick start

In this guide you run a coding task with one agent, from a brief to a merged pull request. The task uses a `solo` workflow, where one coordinator does the work itself.

You need a project with a repository. Onboarding creates one in its Project step. To create one later, open your organization settings and go to Projects. In the project form, keep Connect a repository on. Under Add example workflows, pick Solo.

## 1. Sign the agents in

Each agent CLI has its own login. Set them up on the runtime, under Settings → Runtimes:

- Claude Code: add `ANTHROPIC_API_KEY` under Environment. Or open an agent's terminal, run `/login`, and restart the agent. Every Claude agent on that runtime shares the login.
- Codex: click **Sign in with device code**, or add `OPENAI_API_KEY` under Environment.
- OpenCode: under OpenCode Auth, click **Add provider**.

To pass keys from the runtime's own environment instead, see [Agent environment](/concepts/runtimes#agent-environment).

## 2. Let the manager set up the project

Open your project in the sidebar. The project home lists Manager tasks. The manager is the agent that sets up the project. It writes roles, workflows, memory kinds, and memories, and it can create tasks and make small changes.

New projects come with three manager tasks:

- Propose initial memory kinds and document kinds for this project
- Seed the project's initial memories
- Propose initial roles and workflows for this project

Open each one and click **Go**. The results show up in Project settings, under Memory and Workflows & Roles.

If you picked Solo when you created the project, the `solo` workflow already exists. Otherwise, ask the manager for it in the Ask the manager box on the project home:

> Create a solo workflow for general development

Read the role prompt it writes, and cut what doesn't belong.

## 3. Create a task

Click **+** on the project row in the sidebar and describe the change:

> Add input validation to the user registration form: check the email format and require a password of at least 8 characters

Keep the type on Code. If the form shows Workflow, pick `solo`. Click **Create & open**.

The task opens in status Created, with no agents yet.

## 4. Run the task

Click **Go**.

The task moves to Planning. The coordinator starts on its own branch, `unc/<task-slug>-<number>/coordinator` by default. Projects can set a branch name template in Settings → General → Repository. It names the pushed coordinator branch, with workers on `<name>-<wire>`. It reads the task, searches memory, explores the code, and writes a plan.

Plan approval is on by default. When the task shows Awaiting approval, read the plan and click **Approve**. The task moves to Running, and the coordinator implements the change.

While it runs, the task chat shows every message, file change, tool call, and todo. If the coordinator asks you something, answer in the chat. Commits and files the agent shows you appear in the task sidebar.

## 5. Review and merge

When the coordinator is done, it submits a Result and the task moves to Review. The coordinator then dreams: the task shows Dreaming while it saves what it learned to memory. After that, unc pushes the branch and opens a pull request, or a merge request on GitLab.

Review the pull request. Merging it marks the task Completed. Closing it marks the task Cancelled.

To ask for a change, comment on the pull request and mention `@unc`. The comment goes to the coordinator, and its reply is posted back to the pull request. To reach a different agent, mention its role, such as `@reviewer`.

## Next steps

- [Set up a multi-agent workflow](/getting-started/first-workflow)
- [Architecture](/concepts/architecture) explains what ran where.
- [Tasks](/concepts/tasks) covers task settings and how long unc keeps finished tasks.
