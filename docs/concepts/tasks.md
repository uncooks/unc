---
description: "A task is the top-level unit of work in unc. It holds the agents, plans, messages, Results, memories and documents."
---

# Tasks

A **task** is the top-level container for agents, plans, messages, Results, memories, and documents. A [collab task](/concepts/collab) is also a durable conversation.

## Creating tasks

Tasks can start from several surfaces:

- **As a brief**, from the **+** next to the project in the sidebar. A brief is a short markdown description, with uploads if you need them. unc derives the task's slug from it, and the coordinator writes the title and description.
- **By a coordinator**, when it finds missing functionality or something outside its current scope. The task lands in the project backlog, linked to the task it came from.
- **By the manager**, from a **Manager** task.
- **Through client MCP**, from your local harness.
- **By a goalie or a collab coordinator**, as child tasks of a [goal](/concepts/goals) or a [collab](/concepts/collab).
- **Through an integration loop.** [Slack](/integrations/slack), forge events, [webhooks](/integrations/webhooks), and [schedules](/integrations/schedules) use [loops](/concepts/loops) to create work or continue an existing task.

## Kinds

The workflow's type sets the task's kind:

| Kind      | Task                                                                          |
| --------- | ----------------------------------------------------------------------------- |
| `regular` | Runs on a Standard workflow                                                   |
| `manager` | Runs the [manager](/concepts/roles#manager), which configures the project     |
| `goal`    | Runs on a Goal workflow and splits a [goal](/concepts/goals) into child tasks |
| `collab`  | Runs on a Collab workflow, as a [conversation](/concepts/collab) with agents  |

## Setting up a task

A new task waits in setup until you press **Go**. Setup has two groups of controls. A control is hidden when it doesn't apply to the task.

**Behavior** decides what the task does:

- **Type**: **Code** pushes a branch and opens a pull request, and needs a project with a repository. **Other** delivers an answer. **Collab** makes the task a [collab](/concepts/collab). Goals and their child tasks are always Code.
- **Require plan approval**: the coordinator waits for you to approve its plan before it starts the work. See [Plan approval gate](/reference/task-lifecycle#plan-approval-gate).
- **Validate**: the task's [validation effort](/concepts/validation#validation-effort). It appears when the workflow has a validator role.
- **Check in dev server**: for a Code task, the coordinator starts the dev server once the task is ready for your review, so you can check the work in the [preview](/concepts/previews).

**Execution** decides where and how it runs:

- **Runtime**: the [runtime](/concepts/runtimes) the agents run on.
- **Workflow**: the [workflow](/concepts/workflows) the task runs with. Its menu also sets the agent, model, and effort for the coordinator and each worker role.
- **Subtasks**: for a goal or a collab, the workflows its child tasks may use, each with its own validation effort.
- **Base branch**: for a Code task, the branch the work starts from. It defaults to the project's default branch.

**Archive** abandons the task without running it.

## Lifecycle

An ordinary task follows:

```
Created → Planning → Running ↔ Review → Completed
                                      → Cancelled
                                      → Failed
```

| Status        | Meaning for ordinary tasks                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| **Created**   | The task waits in setup for **Go**                                                                       |
| **Planning**  | The coordinator is writing a plan, or the plan waits for your approval                                   |
| **Running**   | Work in progress                                                                                         |
| **Review**    | All agents are idle and the work waits for your review                                                   |
| **Completed** | You accepted the Result, the pull request merged, or the task completed on its own                       |
| **Cancelled** | You cancelled the task. All agents stopped                                                               |
| **Failed**    | The coordinator failed and could not recover, or validation at Full ended with BLOCKER or MAJOR findings |

A conversational task starts at **Running**, rests as **Idle** when it goes quiet, and wakes on a directed reply. A collab with **Require plan approval** on starts at **Planning**. See [Task lifecycle](/reference/task-lifecycle#conversational-tasks).

## Files agents show you

An agent shows you a file from its runtime by presenting it. The file appears in the chat and in the task's sidebar. Images, HTML prototypes, Markdown, diffs, PDFs, video, and audio open in place. Other types download. A presented file is at most 8 MiB. For a UI proposal you want to edit, agents make a [wireframe](/concepts/wireframes) instead.

## Retention

unc permanently deletes old tasks. **Clear stale tasks**, in the project's **Limits** settings, sets how long a closed task stays: 30 days by default. A completed or cancelled task is deleted that many days after it closes. A failed task stays until you archive it, then the same countdown starts. Turn the setting off to keep tasks forever.

Task deletion takes the task's uploads and documents that belong only to it. To keep a document, promote it to the Library first. A goal and its children are deleted together, once the last of them is due.

When task retention ends or a task or project is deleted, unc deletes the records without waiting for runtime file cleanup. The runtime removes the agents' remaining checkout files and conversations, including Codex and OpenCode, right away or when it next connects. Account deletion also requests removal, but files on a runtime that does not receive or finish the request stay on that machine. See [Clean up worktrees](/concepts/runtimes#clean-up-worktrees).

A ref attached to another task keeps its source available. An attachment delays deletion only of its source. Tasks that keep each other alive are deleted together once all are due and no other task still holds an attachment to them. Deleting a project overrides its attachment pins.

A resting [collab](/concepts/collab#rest-and-completion), or a resting task that an integration such as Slack started, completes on its own after 90 days. Its deletion countdown starts then. If you close it earlier, the countdown starts when you close it.
