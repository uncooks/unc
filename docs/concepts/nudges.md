---
description: "Nudges are automatic messages the unc control plane injects into an agent's session to keep a task moving unattended."
---

# Nudges

A **nudge** is an automatic, targeted message that the control plane injects into an agent's session to keep a task moving. Nudges are a large part of why unc can run tasks unattended.

They exist for three reasons:

- **Automate away annoying agent behavior.** Agents drift. They edit before their plan is approved, claim they will fix CI and then go idle, or busy-poll a status tool in a livelock. Nudges catch these patterns and correct them without you noticing.
- **Speed things up.** The moment CI fails, a pull request conflicts, or a reviewer comments, the responsible agent is nudged with the exact next step, often a ready-to-run rebase command. Nobody waits for you to notice and relay it.
- **Keep multi-agent workflows smooth.** When several agents share a task, work can be silently lost or stall. Nudges make sure the coordinator integrates worker commits, stops finished workers, and takes the task all the way to review.

Every nudge is recorded on the task as a system input. To see them in the task chat, turn on **Show agent activity** in the **Tasks** section of **Profile settings → Preferences**. It is off by default, which keeps the chat to the conversation and the task lifecycle.

The tables below list the nudges you are most likely to see. The list is not exhaustive.

## Event-driven nudges

These fire the instant an external event arrives, usually a git webhook, and go to the coordinator. They are the "speed things up" nudges: the agent reacts as soon as the event lands.

| Nudge                  | Fires when                                         | Notes                                                                                                                                                                                                                                                                |
| ---------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CI check failed**    | A CI check run reports failure                     | Includes the check name, a truncated failure log, and a rebase instruction. Cancelled checks alone are not a failure and send no nudge. Turn it off with **Nudge coordinator on CI failure** under **Project → Behavior**.                                           |
| **Merge conflict**     | A pull request cannot merge into its target branch | Fetches the repository first, so `origin/<target>` is already in the worktree, then hands over a rebase instruction. Turn it off with **Nudge coordinator on merge conflict** under **Project → Behavior**. De-duped per push, so repeated webhooks do not re-nudge. |
| **PR comment → input** | A reviewer comments on the pull request            | A comment from someone allowed to direct the task becomes task input, following the reply rules the task's loop set. It waits if the task has not started yet or its runtime is offline.                                                                             |

CI and conflict nudges apply to the task that owns the pull request's current head, whether or not a loop matched. Agents never push directly. unc pushes for them.

## Quiescence nudges

A task has gone quiet when the coordinator is idle, every live agent on the task is idle, and its runtime is connected. These reminders fire _after_ the normal state machine has run. They stay suppressed while the coordinator is waiting for an answer, so a nudge never lands in the chat you are replying to.

| Nudge                         | Fires when                                                                                      | Bounded by                                                                                                                                                                                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CI still failing, unfixed** | CI is still red on the latest pushed branch and the coordinator went idle without pushing a fix | Once per set of failing checks. A fresh push suppresses it                                                                                                                                                                                                                                    |
| **Result not submitted**      | The coordinator is idle, nothing else on the task runs, and a Result is owed                    | At most every 30 minutes. Covers a Result never submitted, one sent back with changes requested, and a goal marked reached without its Result                                                                                                                                                 |
| **Run dev server**            | The task reached review and has **Run dev server** on                                           | Once per review episode. Asks the coordinator to start the dev server so you can check the work in the [preview](/concepts/previews)                                                                                                                                                          |
| **Goal idle**                 | A goalie went idle with no live child, an approved plan, and progress under 100                 | At most every 5 minutes. Asks for the next wave, or `set_task_progress` with 100 if the target is met                                                                                                                                                                                         |
| **Goal decision pending**     | A goalie went idle while a child's validation finding waits on its decision                     | At most every 5 minutes. The child stays blocked until the goalie answers                                                                                                                                                                                                                     |
| **Worker work unintegrated**  | A worker committed on its own branch but the coordinator has not merged it                      | Once per follow-up cycle. Warns that a worker worktree is wiped when the worker is stopped, the pull request closes, or the task is cancelled, and the work would be lost, because it never reached the remote and workers cannot push. Explicitly leaves the "discard this output" path open |
| **Workers idle, un-stopped**  | The task reached review but one or more workers are still alive                                 | Once per review episode. Such workers never take their memory-review dream and they hold the coordinator's dream, so the task would sit in review forever. Asks the coordinator to stop the finished workers, or to keep working                                                              |

## Scheduled sweeps

Two nudges don't wait for the task to go quiet. The scheduler checks for them on its own timer.

### Idle workers

A worker that finishes its assignment goes idle and stays alive until the coordinator stops it, and while the task is still running the quiescence nudges above cannot see it: they need _every_ agent idle and the task already at review. So a coordinator busy with its own work can leave a finished worker holding a worktree and a runtime slot for hours.

| Nudge                     | Fires when                                                                                                                                          | Bounded by                                                                                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Workers idle too long** | The task is past the plan-approval gate and still running, the coordinator is idle, and one of its workers has been idle for **10 minutes or more** | Once per **30 minutes** per task. Names each worker and how long it has been idle, then asks for either `stop_agent` (which is also what triggers that worker's memory review and frees its worktree) or a fresh assignment |

The scheduler looks for this every 5 minutes rather than on every tick, and it works through tasks in a rotating order, so no task can be crowded out by the ones ahead of it. Validators are ignored: they are short-lived and nobody is expected to stop them. So is a worker with a todo still waiting for it, which is a different problem with its own nudge.

### Stale blockers

A worker that raised a blocker waits for the coordinator's resolution before it can go on with that work. Every minute the blocker waits behind new work costs a worker.

| Nudge             | Fires when                                                                                                       | Bounded by                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stale blocker** | A blocker addressed to the coordinator has been open **10 minutes or more** with no delegation and no escalation | Once per **10 minutes** per task. Lists the open blockers oldest first and asks the coordinator to resolve, delegate, or escalate them before starting new work |

## Turn-boundary nudges

These fire when an agent ends its turn, in a state it should not end in. They are the "automate away annoying behavior" nudges.

| Nudge                | Fires when                                            | Target                                                                              |
| -------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Incomplete todos** | An agent goes idle while it still has open todos      | Any agent                                                                           |
| **Pre-plan changes** | File changes are detected before the plan is approved | Any agent. Tells it to `git checkout .` and stop editing until the plan is approved |
| **Worker todo**      | A worker goes idle with a pending todo waiting for it | Worker                                                                              |

## Poll-loop circuit breaker

This one arrives in place of the result the agent asked for. Some agents busy-poll a read-only status tool while they wait for a plan approval or an answer. Every poll keeps the agent `working`, which is the state that blocks resolution, so the agent polls again and burns tokens in a livelock.

After **6 consecutive** poll-only calls while the agent is awaiting an outside resolution, the tool returns `"Stop polling, end your turn."` instead of the result. Two more polls and unc interrupts the agent's turn outright. It clears itself either way: any productive tool call, or any input actually arriving, breaks the run and resets the counter.

Both thresholds, the quiet gap that resets a run, and which audiences it applies to are under **Polling loop** in **Project → Behavior**. There you can also set the breaker to nudge only, or turn it off. See [Rules](/concepts/rules#polling-loop).

## Loop circuit breaker

Nudges that correct a self-stuck agent are counted against a shared budget: incomplete todos, pre-plan changes, and worker todos. The notice that a worker errored counts too, because a worker that keeps erroring is a likely loop. After `15` such system inputs without progress, the agent moves to `errored` as a nudge loop and waits for you to step in.

The other nudges are not counted. Some fire once per cycle or per failing set, such as unfixed CI, unintegrated work, and idle un-stopped workers, so a budget would mean nothing for them. The rest are throttled instead: Result not submitted, the goal reminders, idle workers, and stale blockers. Erroring an agent for those would cost more than the problem. An errored goalie fails its whole goal, and keeping a worker around on purpose is a legitimate choice.

## Related automation

Nudges pair with the rest of unc's unattended recovery. An agent parked on an API quota limit resumes on its own once the quota replenishes, under [**Auto-resume agents after quota reset**](/reference/settings#project), and new nudges are held off that runtime until it does. The nudge toggles are under **Project → Behavior**.

A [command denial](/concepts/rules#command-denials) breaks the same kind of loop one step earlier, at the shell. An agent that reaches for `sleep 300` to wait something out, or `tail -f` on a log that never ends, burns its turn on a command that was never going to return. Deny the prefix and the agent is told so, in words it can act on.
