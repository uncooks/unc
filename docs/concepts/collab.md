---
description: "A collab is a unc task built around a conversation. People and agents settle decisions, record them as documents and start child tasks for the code."
---

# Collab

A **collab** is a task built around a conversation. People and agents discuss a problem, settle decisions, and record the outcome as answers and [documents](/concepts/documents). When the work needs code, the collab's coordinator creates child tasks to write it.

A [goal](/concepts/goals) drives one objective in one project and merges every child into one goal branch. A collab's children can run in its own project or in a directly [linked project](/concepts/projects#linked-projects). Each child works on its own branch.

## Where a collab starts

You create a collab in the unc UI with the **Collab** type. A [loop](/concepts/loops) can also create one, for example when someone mentions `@unc` in Slack.

## The conversation

The coordinator facilitates. It answers requests addressed to it and stays quiet when people talk to each other. It writes longer output, such as a spec or a decision record, as a document. It writes no code and can't request validation. Code goes to child tasks.

A collab talks through the task chat and through attached channels, such as a Slack thread. Everything in it is visible to the project's members, including work that started in a private DM. [Slack](/integrations/slack) covers threads, DMs, breakouts, and canvases.

## Child tasks

The coordinator hands implementation and other delegated work to child tasks. The collab itself stays the place for discussion. The **Subtasks** setting limits which workflows children can use in each project.

A child has one of two types:

- **Code** works in a repository, on a base branch the coordinator picks. It waits in setup until a member starts it. Only members review, accept, and merge its pull request.
- **Other** delivers an answer or documents. It starts at once. The coordinator accepts its Result after it consults members.

By default, a child submits a plan for approval before it executes. When a child's Result is accepted, its documents and memories go to the child's own project, even when the collab lives in another one.

Children can create tasks of their own. The coordinator folds each one into a child, cancels it, or moves it to your backlog.

## Plan approval

A collab starts at **Running** by default. With **Require plan approval** on, in its setup or its loop, it starts at **Planning**. The coordinator submits a plan with the scope, the decisions, an outline of the answer, and every child it intends to create. Until members approve the plan, the coordinator can't create children or submit a Result. A member can return the collab to planning later for a fresh plan. See the [plan approval gate](/reference/task-lifecycle#plan-approval-gate).

## Rest and completion

A collab needs no Result to go quiet. When the conversation stops, its agents review memory and park. The collab then releases its runtime slots. A new message wakes it. A message sent while no runtime is connected waits for delivery. The `DORMANCY_*` variables under [Tuning](/reference/configuration#tuning) control when a quiet collab parks.

A parked collab completes once it outlives its retention window: 90 days unless the project overrides it. Cancelling ends it on purpose. A cancelled collab never reopens. Archiving a Slack channel or removing the bot closes that channel only. The collab keeps working through its other channels.

A collab created by a finite integration loop follows that loop's Result and close-window settings instead. See [Task lifecycle](/reference/task-lifecycle).
