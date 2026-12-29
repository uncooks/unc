---
description: "Reference for the unc task lifecycle: ordinary and conversational tasks, validation, the plan approval gate and Result completion."
---

# Task lifecycle

Ordinary work reaches review and then a terminal status. Collab and provider-conversation work rests when quiet and wakes on a reply.

## Ordinary tasks

```
Created
  └─▶ Planning  (coordinator spawned)
        └─▶ Running  (plan approved or no approval required)
              ├─▶ Review  (all agents idle, auto-detected)
              │     ├─▶ Running  (new user input arrives)
              │     └─▶ Completed  (Result accepted, PR merged, or automatic completion)
              └─▶ Cancelled  (user cancels)
        └─▶ Failed  (coordinator cannot recover, or validation at Full runs out)
```

| Status        | Description                                                                                   | Side effects on entry                                                                      |
| ------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Created**   | Task exists, no agents                                                                        | None                                                                                       |
| **Planning**  | Coordinator spawned, plan in progress                                                         | Workers pre-created as **Not running**                                                     |
| **Running**   | Work in progress                                                                              | None                                                                                       |
| **Review**    | All agents idle                                                                               | None                                                                                       |
| **Completed** | Done                                                                                          | Agents stop and their checkouts are removed, except a coordinator's kept scratch workspace |
| **Cancelled** | User cancelled                                                                                | Agents stop and their checkouts are removed                                                |
| **Failed**    | The coordinator could not recover, or validation at Full ended with BLOCKER or MAJOR findings | Work is kept for resuming. If work had not started, the checkout is removed                |

Archiving a failed task removes its agents' checkouts. These removals keep the agents' conversations. A follow-up waits for any pending removal of its old files before starting, usually for a few seconds. See [Clean up worktrees](/concepts/runtimes#clean-up-worktrees).

Two more labels override the status in the sidebar and on the dashboard:

- **Needs attention**: a question, a plan approval, a finding decision, or a recovery is waiting for you.
- **Idle**: a parked conversation. See [Conversational tasks](#conversational-tasks).

### The review to running flip

An ordinary task flips from **Review** back to **Running** on its own when:

- You send a chat message to the coordinator.
- You answer a pending user question.
- A reply from someone allowed to direct the task arrives through one of its integration channels.
- A CI check fails, with **Nudge coordinator on CI failure** on.

## Validation

Validators review the plan after `submit_plan`, before it goes to you or, without approval, before work starts. They review the Result after `submit_result`. The task's [validation effort](/concepts/validation#validation-effort) decides how many passes each one gets. The coordinator decides every open finding before it submits again. Only a needs-decision finding reaches you, as a question with 2 to 4 options. See [Validation](/concepts/validation).

## Conversational tasks

A conversational task takes a different path:

```
Created ─▶ Running ─▶ dream ─▶ park (Idle)
             ▲                    │
             └──── reply / wake ──┘

Idle ── retention ─▶ Completed ── reply / wake ─▶ Running
Cancelled ── later directed reply ─▶ fresh task
```

- The first spawn goes straight to **Running**. There is no planning step, except for a collab with **Require plan approval** on, which first follows the [plan approval gate](#plan-approval-gate).
- Going quiet pushes no branch, requests no code review, releases no runtime slot, and completes nothing.
- After the idle TTL, unc asks the agents to review memory, then stops them and releases its runtime slots. A parked conversation shows as **Idle**, which means quiet, not "waiting for code review".
- A directed reply moves the task back to **Running** and respawns the agents without a branch. With no runtime connected, the message waits for later delivery.
- A Result submission does not end a conversation.
- Retention completes a parked conversation once it outlives the retention window, and removes its agents' checkouts and conversations. The task record stays until [task retention](/concepts/tasks#retention) ends.
- Archiving or deleting the Slack channel, removing the bot, uninstalling the app or revoking its token closes that channel only. The task keeps its status and keeps working through any other channel it has. To stop it, cancel it.
- **Cancelled** records a deliberate human action and is never reopened. A later directed message on the same external thread creates a fresh task.

Any task can park when idle and wake on your input. Retention completes only parked conversations.

See [Collab](/concepts/collab#rest-and-completion) and [Slack](/integrations/slack).

## Plan approval gate

With **Require plan approval** on for an ordinary task:

1. The task enters **Planning** when the coordinator spawns.
2. The coordinator calls `submit_plan`. Validators review it first when the workflow has any.
3. **Approve** moves the task from **Planning** to **Running** and unblocks the coordinator.
4. **Reject** hands the coordinator your feedback to resubmit. A rejected plan is superseded only by a new submission, never re-approved as it stands.

While the Plan approval gate holds, the coordinator can ask questions and search memory. `workers assign`, `workers add`, `workers fork`, `create_todo`, and document writes stay blocked.

Manager tasks skip planning. A collab skips planning unless **Require plan approval** is on in its setup or its loop: then it starts in **Planning**, its coordinator submits a plan, and it creates child tasks only once you approve. You can return it to planning later for a fresh plan. Every other task writes a plan, wherever it came from. Outside collab, **Require plan approval** decides who accepts the plan, not whether one is written.

## Result completion

Work completes when the control plane accepts a Result attempt. The coordinator calls `submit_result` with a markdown summary and any typed evidence items. The accepted attempt is the output shown in the UI, outgoing webhooks, and pull request reports. A conversation can accept an optional Result and keep going, because only retention completes it.

For a task a loop creates, the loop's settings decide who approves the plan and whether the task delivers **Code** or **Other**. A Collab workflow makes the task a conversation. To send the Result to another system, attach an [outgoing webhook](/integrations/webhooks) channel.

A goal moves to **Review** when its goalie reports 100% progress. See [Goals](/concepts/goals). When a closed task reopens on a new event is up to its loop. See [Repeats, replies and closed tasks](/concepts/loops#repeats-replies-and-closed-tasks).
