---
description: "Build a multi-agent workflow in unc: a coordinator, a TypeScript worker, a test worker and a validator that reviews the plan and the Result."
---

# First multi-agent workflow

A multi-agent workflow has a coordinator that delegates to specialized workers. This guide builds a `dev+test` workflow with four roles: a coordinator, a TypeScript worker, a test worker, and a validator that reviews the plan and the Result.

## 1. Ask the manager for the workflow

On the project home, write in the Ask the manager box. Put each role's boundaries in the prompt:

> Create a workflow called "dev+test" with these roles:
>
> - "coordinator", using model X.
> - "ts", a worker using model Y. Implements features in TypeScript. Never writes tests.
> - "ts-test", a worker using model Z. Writes TypeScript tests for both success and failure cases, and uses them to find bugs in the app code. Never writes app code.
> - "reviewer", a validator using model W. Reviews the plan and the Result.

::: tip
The two workers check each other's work because their jobs conflict. Give the validator a different model than the coordinator, so it doesn't share the coordinator's blind spots.
:::

## 2. Review the roles

Open Project settings → Workflows & Roles. Read each prompt the manager wrote, and cut what doesn't belong.

## 3. Run a task

Click **+** on the project row, describe the change, and pick `dev+test` under Workflow. Click **Create & open**, then **Go**.

The reviewer checks the plan before it reaches you for approval. To change how many checks run, use **Validate** in the task's setup. See [Validation](/concepts/validation).

The coordinator and the workers talk in three ways:

- **Questions.** Non-blocking, in either direction. A worker can ask a sibling worker directly.
- **Assignments.** The coordinator delegates a unit of work, and the worker reports the outcome when it is done.
- **Blockers.** A worker escalates something it cannot solve. The coordinator resolves it itself, assigns it to another worker, or asks you when it cannot get there alone.

When the workers finish their assignments, the coordinator merges their commits into its own branch and checks the result. It stops each finished worker. Before it shuts down, the worker dreams and saves what it learned to memory. The coordinator reviews those memory changes. Then the coordinator submits a Result, which the reviewer checks, and dreams itself. Once the Result passes, unc pushes the branch and opens the pull request.

## Next steps

- [Production checklist](/getting-started/production-checklist)
- [Roles](/concepts/roles)
- [Todos](/concepts/todos)
- [Memory](/concepts/memory)
