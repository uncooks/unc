---
description: "How unc works with GitHub and GitLab: repository access, pushes and pull requests, pre-push hooks and comments."
---

# Git

unc works with GitHub and GitLab. This page says "pull request" throughout. On GitLab that is a merge request. The behavior is the same.

## Repository access

A project can have one repository, or [none](/concepts/projects#with-or-without-a-repository). unc reaches the repository in one of three ways:

- **[GitHub App](/integrations/github-app).** Pick a repository the App is installed on. No token needed.
- **[GitLab bot](/integrations/gitlab-bot).** For a GitLab repository the bot covers. No token needed.
- **Personal access token.** Used when no App or bot covers the repository. The form lists the permissions it needs. Also grant GitHub's **Email addresses (Read)** or GitLab's `read_user`, so unc can show which account the token pushes as.

A push made with a token always uses this connection. unc never pushes with a member's linked GitHub or GitLab account. A push with your own SSH key uses that key.

**Repository & Git** in project settings shows which one the project uses under **Connection**. There you also set the **Repository URL** and the **Default branch** that new tasks branch from.

To receive pushes, pipelines, and review comments, the repository needs a webhook. A GitHub App delivers events on its own. Otherwise, click **Register** under **Webhook**.

The account's runtime does the git and API work, so connect a runtime first.

## Pushes and pull requests

Each agent works on its own branch. See [Worktrees](/concepts/runtimes#worktrees). The coordinator merges the workers' branches into its own. When the task moves to `review` or `completed`, unc pushes the coordinator's branch and opens the pull request. A goal pushes its branch as it goes and opens the pull request when the goal is done.

Agents can't push. Only the runtime pushes the task's branch.

### Pre-push hooks

Before each push, the runtime runs the repository's `pre-push` hook in the coordinator's worktree, if there is one. A hooks directory set with `core.hooksPath` works. The hook gets no token or SSH key.

- A non-zero exit blocks the push. The task chat shows `Push failed:` with the hook's output.
- A hook that runs past the project's **Pre-push hook timeout** is killed. The push fails. The default is 10 minutes, the maximum 2 hours.
- unc pushes the commit the hook checked. If the branch moves while the hook runs, the push fails.

## Comments

Mention `@unc` in an issue or pull request comment. `@unc implement`, `@unc do`, or `@unc fix` asks for code. Anything else starts a conversation. [Loops](/concepts/loops) decide what each one does.

A mention inside a quote or a code block doesn't count. If several projects use the same repository, put the project's slug before the command: `@unc web fix …`.

unc acts on a comment only if its author:

- has linked their GitHub or GitLab account to unc,
- is a member with access to the project, and
- has write access to the repository: write or admin on GitHub, Developer or higher on GitLab.

unc checks this on every comment, so an author who loses access stops directing the task. Bots can't direct agents.

## Edits, deletions, and private notes

Editing a comment that unc already received updates the input the task got. A deletion on GitHub does the same. GitLab doesn't report deleted notes, so deleting one doesn't retract it. Post a correction instead.

unc ignores GitLab internal notes. Anything it would post back would be visible to everyone who can see the issue.
