---
description: "A workflow is the team a unc task runs with: one coordinator role plus any number of worker and validator roles."
---

# Workflows

A **workflow** is the team a task runs with: one coordinator role, plus any number of worker and [validator](/concepts/validation) roles. You pick a workflow when you create a task.

## Examples

| Workflow    | Coordinator | Workers           | Validators                      | Use case                                  |
| ----------- | ----------- | ----------------- | ------------------------------- | ----------------------------------------- |
| `solo`      | solo        | none              | review                          | One agent does everything                 |
| `dev`       | coordinator | ts                | ts-review                       | The coordinator plans, ts implements      |
| `dev+test`  | coordinator | ts, test          | ts-review, qa                   | Implementation plus a separate test agent |
| `fullstack` | coordinator | frontend, backend | frontend-review, backend-review | Frontend and backend work in parallel     |
| `research`  | coordinator | researcher        | fact-check                      | Research and synthesis                    |

## Why split a task

Splitting a task across agents buys you a few things:

- A coordinator that plans and integrates, but doesn't implement, stays out of the details and keeps the broad picture.
- A tester separate from the developer works better for the same reason.
- Mid-sized and large tasks often don't fit one context window, or they suffer context rot.
- Workers on independent steps run in parallel, so the task finishes sooner.
  The cost is tokens: agent-to-agent messages are not free.

A task with no workers is solo, and its coordinator does the work itself. The workflow's name doesn't matter. See [Working alone](/concepts/roles#coordinator).

## How a multi-agent task runs

1. The coordinator orients with memory.
2. It asks the workers for input. They orient with memory and code, and send back what they found.
3. The coordinator writes the plan.
4. It asks the workers to review the plan.
5. Validators review the plan, if the task's [validation effort](/concepts/validation#validation-effort) asks for it.
6. You approve the plan, if **Require plan approval** is on.
7. The coordinator assigns work and merges the workers' branches. Workers ask each other questions, raise blockers to the coordinator, and commit.
8. The coordinator stops workers it no longer needs. With memory on, each one first updates the memories it touched.
9. The coordinator submits a Result, and validators review it, if the effort asks for it. The coordinator fixes what they find and submits again.
10. In a project with a repository, unc pushes the branch and opens the pull request.
11. The coordinator reviews the memory changes the workers made.
12. If CI fails, the coordinator fixes it.
13. You review the work. Comment in the task chat or on the pull request, and the coordinator fixes it.
14. Merging the pull request or accepting the Result completes the task.

## Fork or add a worker

The coordinator has two ways to put another agent on a step. Forking duplicates a worker's session, so the copy inherits everything that worker has already read. Some harnesses also reuse the token cache when forking. Adding a worker starts it empty, and it explores from scratch.

Forking fits when the next step needs what a worker already knows: the exploration for the first wave, or the foundation a later wave builds on, such as a new column and its types. A new worker fits a well-defined step, and replaces a session that carries too much context.

## Workflow types

| Type         | Tasks                                                                                           |
| ------------ | ----------------------------------------------------------------------------------------------- |
| **Standard** | Ordinary tasks, run start to finish by the workflow's roles                                     |
| **Goal**     | [Goal](/concepts/goals) tasks. The goalie runs each child on a standard workflow                |
| **Collab**   | [Collab](/concepts/collab) tasks. Their own Result is never code. Slack channels can bind to it |

## Workflow settings

Edit workflows under **Project → Workflows & Roles**, or ask the manager:

> Create a workflow called "dev" with coordinator role "coordinator" and worker roles ["ts", "test"]

Besides its name and **Type**, a workflow has:

- **Coordinator role.**
- **Workers and validators.** For each one, you can override the role's agent, model, and effort in this workflow.
- **Default validator.** Required once the workflow has a validator role.
- **Description.** Shown in the workflow picker. Agents read it when they pick a workflow, such as the goalie for a child task.

Archive a workflow you no longer need. Archived workflows can be restored.

## How far this goes

unc was built for the case where a dozen roles work on one task. Agent count including forks often passes 20, with around 50 todos, and 5M to 10M tokens per task on average.

A [goal](/concepts/goals) goes further. One goal runs two dozen tasks over several days, adding up to a week of agent time.

So go wild with workflows.
