---
description: "Reference for the agent states unc shows in the sidebar and status line, with the idle timeout and auto-respawn."
---

# Agent states

## States

The right sidebar and the agent status line show these labels.

| Label            | Meaning                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------- |
| **Starting…**    | The process is spawning                                                                       |
| **Ready**        | Waiting for input. Includes a resting agent, see [Idle rest](#idle-rest)                      |
| **Working**      | Processing, producing output                                                                  |
| **Error**        | Rate limit, quota, auth failure, network error, or a control-plane error such as a nudge loop |
| **Dreaming**     | Memory review in progress                                                                     |
| **Not running**  | No process. A pre-created worker that never started, or an agent that was stopped             |
| **Agent exited** | The runtime connection dropped. The agent can come back when the runtime reconnects           |
| **Done**         | The agent finished and stopped cleanly                                                        |
| **Crashed**      | The process exited with an error                                                              |

## Idle rest

An agent that stays **Ready** for its runtime's configured idle timeout (120 seconds, or two minutes, by default) has its process stopped to free runtime capacity. This applies to every role in every phase. The agent still shows as **Ready**, with a resting badge. Any input wakes it in the same provider session, and the wake does not count against the [auto-respawn](#auto-respawn) cap.

## Dreaming

Dreaming is a memory review phase, and it happens at two points.

**Worker shutdown.** When the coordinator runs `workers stop`, the worker receives a review prompt listing the memories it accessed this session. It updates stale entries, saves new discoveries, and links references, then goes idle. It is stopped after that. A validator, or any agent on a project with memory off, stops without dreaming.

**Coordinator at review.** When every agent goes idle and the task moves to **Review**, the coordinator receives a changelog of every memory change made during the task. It consolidates, deduplicates, and fixes memories, then goes idle.

## Validator recycling

A validator starts a fresh session under the same name after it completes **Validator context limit** todos. Set the limit under [**Project → Models**](/reference/settings#project).

## Auto-respawn

When a **Not running** or **Error** agent needs to receive a todo or a webhook event, the control plane tries to respawn it, up to **3 attempts in a sliding 10-minute window**.

| Condition        | Behavior                                                                        |
| ---------------- | ------------------------------------------------------------------------------- |
| Nudge-loop error | Auto-respawn blocked. Manual restart required                                   |
| Cap exceeded     | The refusal is recorded on the task, and no further automatic attempts are made |
| Agent goes idle  | Restart counter reset                                                           |
| User message     | Restart counter reset                                                           |
| Manual UI start  | Bypasses the cap, resets the counter, and clears the nudge-loop error           |

To restart an agent by hand, use **Start** in the right sidebar. For an agent stopped by a nudge loop that is the only way back.

## Provider error retries

A retryable provider error, such as an overloaded API, retries the agent after 30 seconds, then 2, 5, 10, and 15 minutes. The retries stop after 5 attempts. They use the same counter as auto-respawn, but count attempts without the 10-minute window. Errors that a retry cannot fix, such as an auth failure or insufficient credits, wait for you.

## System-input loop circuit breaker

A per-agent counter tracks system-generated inputs, such as CI failure nudges and pre-plan file-change warnings, so they cannot run away. At **15 dispatches with no user action**, the agent moves to **Error**, flagged as a nudge loop. Any user action resets the counter: a chat message, an answered question, or a webhook comment.

See [Nudges](/concepts/nudges#loop-circuit-breaker) for which nudges count against this budget and which do not.
