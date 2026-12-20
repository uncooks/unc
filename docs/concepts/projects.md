---
description: "A unc project holds the roles, workflows, tasks, memory, documents, loops and rules for one body of work, with optional repositories."
---

# Projects

A project holds everything unc keeps for one body of work: roles, workflows, tasks, memory, documents, loops, and rules. Each project belongs to one [account](/concepts/accounts) and can attach multiple repositories. Members can create and open projects. Owners and admins can remove them.

## With or without a repository

A Code task saves its repository and base branch together. Agents clone that repository, work in their own worktrees, and push branches back to it. Changing the project’s default repository affects new work, not a task’s saved pin. Manage attachments and the default in **General → Repository & Git**.

Without one, agents work in an empty directory. They read the code and memory of the projects this one links to, which suits a [collab](/concepts/collab) conversation that spans several repositories. You can attach a repository later in **General → Repository & Git**.

## What a new project starts with

Create a project from **Organization settings → Projects → New project**. A repository is optional. To attach one, the organization needs verified coverage that can push to it: a [GitHub App](/integrations/github-app), a [GitLab bot](/integrations/gitlab-bot), or a personal access token (PAT). Add and verify a PAT in **Organization settings → Integrations** before creating the project. Only a connection with **All projects** access can cover a new project; **Selected projects** grants apply to projects that already exist. First-run onboarding can verify a PAT and grant it access to just the first project and repository.

**Memory** is on by default. Agents save and look up what they learn about the project. Turn it off here or later in **Memory** settings.

**Start with default kinds**, on by default, seeds a few memory kinds, document kinds, and task labels:

| Project              | Memory kinds                           | Document kinds              | Task labels               |
| -------------------- | -------------------------------------- | --------------------------- | ------------------------- |
| With a repository    | `arch`, `entity`, `flow`, `convention` | `spec`, `use-case`          | `feature`, `bug`, `chore` |
| Without a repository | None                                   | `decision`, `meeting-notes` | `discussion`, `decision`  |

**Add example workflows** installs ready-made [workflows](/concepts/workflows) with their [roles](/concepts/roles). A project with a repository can take `solo`, `feature`, `goal`, `garage`, `research`, and `collab`. One without can take `research` and `collab`. Each role gets a model from the ones your runtimes offer.

## Description and people

The **Description**, up to 2,000 characters, says what the project is for and what it covers. Every agent in the project starts with it.

**People** lists the organization members who work on the project, with each one's **Project responsibility** and **Organization title**. Agents read it as context. It grants no access.

## Linked projects

Linking project A to project B lets every agent in A read B's memory and description. When A has no repository, A's manager also gets a read-only copy of B's code. Agents in B get nothing from A unless you link B to A as well.

Add links in A's **General** settings, under **Projects _slug_ can read**. The organization's owner and admins can add or remove them.

## Remove a project

Click **Remove** on the project's row in **Organization settings → Projects**. The project and all its tasks, agents, Slack conversations, and memories are permanently deleted.
