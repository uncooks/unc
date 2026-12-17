---
description: "Loops turn outside events into unc tasks: a Slack mention, a GitHub or GitLab comment, an incoming webhook or a schedule."
---

# Loops

A loop decides what unc does with an event from outside: a Slack mention, a GitHub or GitLab comment, an incoming webhook, or a schedule firing. It either creates a task or hands the event to a task that already exists. Manage loops under **Project → Loops**.

## Pick the trigger and the action

Each loop has one trigger: a provider, the event types it listens for, and optional conditions. Its **Action** is one of two:

- **Create task** builds and starts a task from the loop's setup on its selected runtime.
- **Follow up** finds the task behind the event, such as the task that pushed a PR's head branch, and delivers the event to it. If no task owns the event, unc tries the next loop.

An event goes first to any task already subscribed to it. Only then does unc try loops, top to bottom. The first match wins. Drag a row to change its priority.

Connecting Slack or a repository adds default loops. You can edit or disable a default loop, but you cannot delete it. Disabling a loop stops it from creating new tasks. Tasks it already created keep the settings they started with.

unc records the loop revision it used for each event. Editing or reordering loops changes what happens to the next event, never to one already routed.

## Set up the task

**Result** picks **Code**, which opens a branch and a pull request, or **Other**, which delivers an answer.

Choose a fixed eligible runtime, or **Initiator's runtime** when the trigger supports it. Initiator routing uses the authenticated person's eligible Dedicated runtime in the project account, with no Shared fallback.

For a **Code** task, **Work on** picks **New branch from base** or **Triggering PR head**. Working on the PR head needs a pull request from the same repository and write access to it. unc checks the target again before it pushes. If the head moved or the repository changed, the push fails rather than going somewhere else.

An event from a person runs as that person, once unc has matched them to a project member. An event from a machine, such as a schedule or a webhook, runs as the **Run as** member, who also gets the task's questions.

### Placeholders and conditions

Write `{event.text}`, `{payload.title}`, or any other path the editor suggests from the trigger's schema. [Loop events](/reference/loop-events) lists the fields of every source. Incoming-webhook loops need a **Sample payload** so the editor can check your paths. The sample does not validate real events: a value missing at runtime can still stop the task from rendering.

**Conditions** must all match. Each one compares a path with `eq`, `neq`, `contains`, `startsWith`, `matches`, `exists`, or `in`. `matches` takes a regex with bounded run time. unc never evaluates code.

Follow-up loop conditions can also read the resolved destination task, for example `task.workflow` or `task.id` (the numeric project-local task number). unc first checks the event conditions, then finds the task and checks the task conditions. If a task condition fails, unc tries the next loop.

In a follow-up message, repeat message, or channel-reply message, type `{task.title}` or another [destination field](/reference/loop-events#fields-on-the-resolved-destination-task) to include information about the existing task before the event is applied. `task.branch` is the allocated coordinator working branch of a code-backed task, if available; `task.baseBranch` is the branch the task is based on: its own override if set, otherwise the project's default branch. `task.user` is the creator's current user handle, not the actor or Run as member. Missing values match an `exists` condition with value false and render as empty text. Interpolated task fields are treated as untrusted text. Create conditions, new-task setup, dedupe keys, and event identity templates use only event and payload paths.

### Repeats, replies and closed tasks

The **Dedupe key** groups events that are really the same thing, such as the same alert firing twice. In almost every loop, it is a single placeholder for the field that identifies that thing, such as `{payload.alert_id}`. While the task holding a key is open, a new event with that key does not create another task. Keys are scoped to the loop.

An event with the key of an open task goes to that task, even when it doesn't match the loop's **Conditions**. So build the key from the event itself. A fixed key, such as `main-ci`, sends every event the loop listens to into one task. If the key is empty for an event, for example because the event lacks the field it reads, unc refuses the event. It creates no task and doesn't try the next loop.

The **Follow-ups** section sets what the open task receives:

- **Repeats (same dedupe key)** sends the task a message when another event arrives with its key. Turned off, unc records the match and does nothing else.
- **Replies in task channels** sets the message for replies in the task's channels.
- **After the task closes** picks **Stop following**, or **Reopen on follow-up within** a number of days. The window counts from when the task closed. unc checks it against the time the event arrived, not the time it got processed.

A follow-up message needs its own text, `{event.text}`, or a field that carries the event's content (a CI failure summary, a schedule's run time). A message made only of other fields, including task fields, could render empty, so the loop is refused. A follow-up that still renders empty at delivery, with no attachments, is skipped. The task gets nothing and a closed task stays closed. The loop's events list the reason.

Ordinary Slack chatter never reopens a closed task. A cancelled, failed, or expired task does not reopen either. The event goes on to the next loop.

An edit or a deletion of a message follows the message it changes, even after the loop changed or the window passed. It never creates or reopens a task on its own. Input that arrives before the task starts, or while its runtime is offline, waits and reaches the task in order after its first assignment.

## Channels and the Result checkbox

A task can post to several channels: a Slack thread, DM, or channel, comments on an issue or pull request, an outgoing webhook, or unc itself.

**Where it was triggered** attaches the conversation the event came from. For a Slack mention, that is the thread of the mention, with its **Result** box checked by default. A configured Slack channel gets one thread per task, started by the task's first post.

Check **Result** on a channel to give it unc's automatic posts: progress, the Result awaiting review, and the Result summary at close. An unchecked channel still takes posts that agents make on purpose. Any number of channels can have **Result** checked, including none. A task started in a DM sends its automatic posts only to that DM.

Agents cannot attach a channel or post to a destination of their own choosing. Only loops, follow-up events, and a person pressing **Continue in DM** attach channels. The **Result** checkbox has no effect on publishing a document to a Slack canvas.

## Events and Test match

Open **Events** from a loop row. Each event shows the decision and its reason, the loop revision, the task, how unc routed it, and the state of every outgoing message. An event that reached no task is deleted after 24 hours. An event attached to a task is deleted with the task.

Every project member can read event text, including events from DMs. Reading an event does not give access to the private Slack channel or let you act there. unc never shows provider credentials.

**Test match** runs a pasted payload through routing for an event type you pick. It creates no tasks, subscriptions, or input. It sends nothing. Permission checks that only the provider can answer show as pending. Task fields come from the actual destination, not the pasted payload; results that depend on a task you cannot read do not disclose its details. Task-bearing message diagnostics are omitted from event history.

A failed outgoing message offers **Retry** and **Dismiss**. When unc cannot tell whether a message went out, it also offers **Check if sent** and **Resend**. Use **Check if sent** first: resending a message that did arrive posts it twice. An outgoing webhook cannot be checked remotely, so confirm with the receiver before you resend. See [Outgoing webhooks](/integrations/webhooks).

## Find the tasks

The left sidebar has a tab for each task source. **Tasks** holds the tasks you created, the backlog, and goals, as you organize them. Each integration tab groups its tasks by loop. **Schedule** also shows when each loop fires next.
