---
description: "A unc project holds the roles, workflows, tasks, memory, documents, loops and rules for one body of work, with at most one repository."
---

# Projects

A project holds everything unc keeps for one body of work: roles, workflows, tasks, memory, documents, loops, and rules. It has at most one repository. Each project belongs to one [account](/concepts/accounts). Every member of that account can create, open, and remove its projects.

## With or without a repository

With a repository, agents clone it, work in their own worktrees, and push branches.

Without one, agents work in an empty directory. They read the code and memory of the projects this one links to, which suits a [collab](/concepts/collab) conversation that spans several repositories. You can attach a repository later in **General → Repository & Git**.

## What a new project starts with

Create a project from **Organization settings → Projects → New project**. A repository is optional. It needs a connection that can push to it: the organization's [GitHub App](/integrations/github-app) or [GitLab bot](/integrations/gitlab-bot) when either covers the repository, otherwise a personal access token in **Git token**.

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
