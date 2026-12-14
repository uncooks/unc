---
description: "Rules are standing constraints on every agent in a unc project: prompt rules, command denials and the polling loop."
---

# Rules

Rules are standing constraints on every agent in a project. There are three:

- **Prompt rules**: text every matching agent receives at spawn. They live in **Project → Models**.
- **Command denials**: commands agents may never run. They live in **Project → Behavior**.
- **Polling loop**: a limit on how long an agent can poll a status tool in place. It also lives in **Project → Behavior**.

## Prompt rules

A **prompt rule** is project text that unc puts into an agent's prompt at spawn. An agent finds a [memory](/concepts/memory) only when it searches for one. A prompt rule is in the prompt before the agent does anything.

Use a prompt rule for what an agent must never miss, such as an invariant, a commit convention, or a hard boundary on what agents may touch. Knowledge an agent should look up when it becomes relevant belongs in memory.

A rule has a name, its text, an **Audience**, an optional **Model contains** filter, and an **Enabled** switch. Rules reach the agent in the order you drag them into in the table.

### Audience

A rule picks which agents receive it: **Manager**, **Coordinator**, **Goalie**, **Collab**, **Worker**, or **Validator**, in any combination. A **Coordinator** rule reaches neither a goalie nor a collab coordinator. A **Worker** rule skips validators. Select those audiences too when the rule applies to them.

### Model contains

With **Model contains** empty, the rule applies to every model. Otherwise it applies when the agent's model name contains any entry of a comma-separated list, ignoring case. `opus` matches every Opus model. `opus, sonnet` matches both families. Use it for model-specific guidance you don't want to split a role over.

### When a rule takes effect

An agent receives the matching rules once, when its session starts. It keeps them for the whole session, including when it resumes after a restart.

## Command denials

A **command denial** blocks a command before it runs. It has a **Command prefix**, such as `sleep` or `tail -f`, and a **Reason** the agent sees when it tries. The prefix matches the command's arguments word by word, so shell quoting makes no difference. Denials cover only commands the agent runs through its harness's own shell tool.

Write the alternative into the reason. An agent that knows why it was stopped picks another route: "End your turn. You are woken when there is something to do."

Denials have the same **Audience** and **Model contains** controls as prompt rules. An agent can have at most 64 denied prefixes. A spawn whose matching denials exceed that fails.

### Why waiting commands are denied

An agent that runs `sleep 300` isn't idle. It holds its turn open. The whole wait costs context on a command that tells it nothing. Following a log, watching a command, and blocking on a background job cost the same. The [nudges](/concepts/nudges) that would correct a stuck agent also can't reach it until the command returns.

So every new project starts with these denied for every agent:

| Name         | Command prefix   | Reason given to the agent                                                            |
| ------------ | ---------------- | ------------------------------------------------------------------------------------ |
| `no sleep`   | `sleep`          | Don't wait on a timer. End your turn, you are woken when there is something to do    |
| `no wait`    | `wait`           | Don't block on a background job. Run the work in the foreground, or end your turn    |
| `no until`   | `until`          | Don't spin in a shell loop. Check once, and end your turn if the answer is not ready |
| `no tail`    | `tail -f`        | Follow mode never returns. Read the log with `tail -n` instead                       |
| `no watch`   | `watch`          | Don't re-run a command forever. Run it once, and end your turn                       |
| `no inotify` | `inotifywait -m` | Monitor mode never returns. Check the file once instead                              |

Remove any of them if your agents have a real use for it.

## Polling loop

While an agent waits for a plan approval or an answer, it sometimes calls a status tool over and over. Each call keeps the agent busy. A busy agent can't receive the thing it's waiting for. So it polls again and spends tokens going nowhere.

The **polling loop** guardrail counts consecutive polls per agent. It first replaces the tool's result with a correction, then interrupts the agent's turn.

| Setting             | Default               | Allowed        | Meaning                                                    |
| ------------------- | --------------------- | -------------- | ---------------------------------------------------------- |
| **Mode**            | Nudge, then interrupt |                | **Off**, **Nudge**, or **Nudge, then interrupt**           |
| **Window**          | 60 seconds            | 10 to 300 s    | Longest gap between two polls that still counts as one run |
| **Nudge after**     | 6                     | 3 to 20        | Polls before the tool returns a correction                 |
| **Interrupt after** | 8                     | 4 to 30        | Polls before the agent's turn is interrupted               |
| **Interrupt delay** | 500 ms                | 100 to 5000 ms | Pause between reaching **Interrupt after** and interrupt   |
| **Audience**        | Every agent           | At least one   | Which kinds of agent it applies to                         |

**Interrupt after** must be at least one more than **Nudge after**. **Interrupt delay** must be shorter than **Window**.

Any other tool call, or input arriving for the agent, resets the count. See [Nudges](/concepts/nudges#poll-loop-circuit-breaker) for how the correction reaches the agent.
