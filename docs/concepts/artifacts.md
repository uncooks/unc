---
description: "Artifacts are what a unc task produced: commits, branches, pull requests, child tasks, memory changes and files an agent showed you."
---

# Artifacts

An **artifact** is something a task produced: a commit, a pushed branch, a pull request, a child task, a memory change, or a file an agent showed you. Each one belongs to its task and is deleted with it. Every artifact has a project-wide number and a ref, `unc://<project>/artifact/<number>`, that agents and people can paste anywhere a ref works.

## Where artifacts come from

| Artifact      | Created when                                                     |
| ------------- | ---------------------------------------------------------------- |
| Commit        | The runtime sees a new commit in an agent's worktree             |
| Branch        | The coordinator pushes the task branch                           |
| Pull request  | unc opens a pull request or merge request for the task           |
| Child task    | An agent creates a related task                                  |
| Memory change | An agent saves, updates, or deletes a [memory](/concepts/memory) |
| File          | An agent calls `present_file`                                    |

## Files

An agent shows you a file with `present_file`, such as a screenshot of the running app, a report, or a recording. The file must be in the agent's private directory. The runtime uploads it and redacts the credentials it knows from it on the way. The size limit is `UNC_MAX_AGENT_FILE_BYTES`, 1 GiB by default.

unc picks a viewer from the file's name and content:

| Kind                  | Viewer                      |
| --------------------- | --------------------------- |
| Screenshot            | Image with zoom             |
| HTML                  | Sandboxed page              |
| Diff                  | Diff view                   |
| Markdown and text     | Rendered text, up to 512 KB |
| PDF, video, and audio | Built-in player             |
| Anything else         | Download only               |

The file opens in a dialog from the task chat, the task sidebar, or any ref to it. The dialog has **Open in new tab** and **Download**. The arrow keys step through the task's other files.

## Comment on a file

You can comment on a screenshot or on a Markdown or text file the task produced. On a screenshot, click to drop a pin. In text, select lines. Add a general note if you like, then send. The comments go to the task's coordinator as one chat message, with each quoted line or pin position.

## In the task sidebar

The sidebar groups a task's artifacts. Git shows the pull request, or the branch when there is no pull request, and the commits. **Screenshots** and **Files** list the presented files. Child tasks appear under their own section. Memory changes are listed with the task's memories.

## Artifacts and the Result

A coordinator can name artifacts in its Result, such as the screenshot that proves a fix. A new commit, pushed branch, or file after the Result is submitted makes that Result stale. A pull request update or a memory change doesn't. See [Result completion](/reference/task-lifecycle#result-completion).

An agent can attach a file artifact to a channel post, such as a screenshot in a Slack thread. See [Channel tools](/reference/mcp-tools#channel-tools).
