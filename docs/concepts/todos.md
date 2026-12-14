---
description: "Todos track work on a unc task. Agents use them for their own work, for requests to each other and for questions they ask you."
---

# Todos

A **todo** is a tracked unit of work on a task. Agents use todos to track their own work and to make requests of each other. Agents never message each other directly. Every assignment, blocker, and question is a todo, including a question an agent asks you.

## Four kinds

| Kind                   | Created by                       | Completed by     |
| ---------------------- | -------------------------------- | ---------------- |
| `todo`                 | Any agent, for itself            | The same agent   |
| `assignment`           | The coordinator                  | The worker       |
| `question` to an agent | Any agent                        | The target agent |
| `question` to you      | A coordinator or the manager     | You              |
| `blocker`              | Any agent except the coordinator | The coordinator  |

A validator works only on a validation pass. A validation pass is an assignment created when [validation](/concepts/validation) runs: automatically, or when a member or the goalie requests it.

## Self-tracking todos

An agent opens a `todo` for its own work in progress and completes it when the work is done.

## Assignments

The coordinator hands a worker a unit of work. The worker completes the assignment with a written outcome. If the work produced a commit, the worker also reports the commit SHA the coordinator needs for integration.

## Questions between agents

Any agent can ask another agent on the same task a question, worker to worker included.

## Questions for you

Only a coordinator can ask you a question. That includes a [goalie](/concepts/roles), a [collab](/concepts/collab) coordinator, and the manager in a Manager task. An agent sends up to 20 questions at a time. The task UI shows them together. Until you answer, new questions from the same agent join that group.

A question can offer choices. You pick one, or you write your own answer and attach files to it. **Dismiss** closes the whole group without answers and takes an optional message that says why.

## Blockers

A blocker raises a problem that only the coordinator can decide. The agent that raised it stops until the blocker is resolved.

The coordinator handles a blocker in one of three ways:

- Resolve it directly, with the fix.
- Delegate it to a worker as an assignment.
- Escalate it to you as a question.

When the delegated assignment or your answer comes back, the coordinator resolves the blocker.

If a blocker stays open for 10 minutes without an open assignment or question linked to it, the coordinator gets a [stale-blocker nudge](/concepts/nudges#stale-blockers).
