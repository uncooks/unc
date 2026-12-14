---
description: "Start and follow unc tasks from Slack. Mention @unc in a channel or DM it, and the coordinator answers, posts progress and asks for review in the thread."
---

# Slack

Slack lets people start and follow unc tasks from Slack. Mention `@unc` in a channel or send it a DM, and a [loop](/concepts/loops) creates a task. The coordinator answers in the thread, posts progress, and asks for review there.

Each workspace connects through its own Slack app, which you create from a manifest that unc gives you. An organization can connect several workspaces.

## Connect a workspace

An owner or admin of the unc organization opens **Organization settings → Integrations → Add integration → Slack**. The setup has six steps. Slack must reach `UNC_PUBLIC_URL` over HTTPS.

1. **Create the Slack app.** On [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App → From a manifest** and pick the workspace. Paste the **Placeholder manifest**. Optionally, download the **App icon** and upload it under **Basic Information → Display Information**.
2. **Install the app** to the workspace from the same app page.
3. **Connect in unc.** Enter the **Workspace ID**, the **Bot token** and the **Signing secret**, then click **Connect Slack**. The form says where each value is in Slack. unc never shows the token or the secret again.
4. **Apply the manifest and verify the URLs.** Paste the **Connection manifest** into **Features → App Manifest** in place of the placeholder. It carries the **Events Request URL** and the **Interactivity Request URL**. Verify both in Slack. On **Event Subscriptions**, turn on **Delayed Events**. Without it, Slack retries an event that unc failed to acknowledge for 5 minutes instead of 24 hours.
5. **Default project.** Pick the project where new conversations create tasks, with its **Runtime** and **Workflow**. You can **Skip for now**.
6. **Mention unc.** Invite the app to a channel and mention it. The step completes when unc receives the event.

Until unc receives its first event, opening the workspace in **Integrations** resumes the setup at step 4.

## Projects

The workspace's **Projects** section lists the projects that may use it. Click **Add project** and pick:

- **Runtime**: the runtime that runs tasks created from Slack. Only the assignee can start tasks on a Dedicated runtime.
- **Workflow**: **Standard** creates a conversational task. **Collab** creates a [collab](/concepts/collab).
- **Post progress to Slack**: posts task status updates in the conversation that started the work.

Adding a project creates two default loops in it: **Slack mention** and **Slack DM**. Edit them under **Project → Loops**. See [Loops](/concepts/loops).

A reply always goes to its task's project. A conversation that continues no task goes to the default project. The first project you add becomes the default. With two or more projects, **Where new work starts** sets it. If it is **Not set**, unc refuses such a message.

Removing a project shows what stops before you confirm. Existing tasks and their history stay.

## People

unc acts on a Slack message only once it knows which organization member sent it. It matches a person in one of three ways:

- **By email.** A full workspace member whose Slack email matches an organization member is matched on their first message.
- **By an admin.** **User connections** maps a **Slack member ID** to an organization member. One mapping covers every project the workspace reaches.
- **By a claim link.** With **Self-serve claim** on, unc sends an unmatched person a DM with a link. It works once, for 24 hours. The person signs in or signs up with their Slack email and joins the organization as a member.

Guests and people from other workspaces can't claim. An admin maps them. unc tells every unmatched person their Slack member ID to give to an admin. Their message waits and goes through once they are matched.

A message from another bot reaches the agent as context with the next message. It doesn't start or wake a task. To let a bot act like a member, add it to **Wake bots** under **Project → Integrations**. A wake bot can create tasks, mention `@unc`, and wake a task once.

## Work in Slack

### Mentions and threads

Mention `@unc` in a channel to start a task. A mention inside a thread keeps the task in that thread. The task title and brief come from the message. Replies in the thread reach the task without another mention.

To address one agent of the task, write its role name, such as `@be`.

### DMs

A DM to unc starts a task in its own thread. Messages you send within 90 seconds of the first one join the same task. To add to that task later, reply in its thread.

When you have open DM tasks, a new top-level DM asks **Where does this message belong?** Pick **Start a new conversation** or one of your tasks. Messages you send before you choose wait and go to the task you pick. The question holds up to 10 messages.

A DM is private in Slack only. Every member of the project can read the task, its Result, and its documents.

### Continue in DM

An agent can offer to move part of a conversation to a DM. Click **Continue in DM**, and unc opens a DM thread between you and the task. Each person who clicks gets their own. **Close DM thread** ends it.

Nothing from the DM reaches the channel until you approve it. When the agent offers a summary, click **Post to channel**, **Edit** or **Cancel**.

### Review

When a task submits its Result, unc posts a review card in the thread:

- **Request changes** asks for what should change and sends it to the coordinator.
- **Accept** accepts the Result.
- **Publish** shows when the Result proposes document changes. It accepts them and publishes the documents to a Slack canvas in a channel or DM you pick. **Accept (library only)** accepts them without publishing.

A [goal](/concepts/goals) child that needs a member's approval shows **Approve** instead of **Accept**.

See [Slack canvases](/concepts/documents#slack-canvases) for how a canvas stays in sync with its document.

## Manage a workspace

**Organization settings → Integrations** lists each workspace. Its **Connection** section shows:

- **Connection status**, with **Check now** to test the credentials again and **Rotate credentials** to enter a new bot token and signing secret.
- Whether Slack is rate-limiting unc.
- **Receiving events**, with the last event, or **No events received yet**.
- **Self-serve claim**.

**Request URLs & manifest** keeps the step 4 values. Apply them again in Slack whenever `UNC_PUBLIC_URL` changes.

**Disconnect** stops every project from sending to or receiving from the workspace. The workspace stays listed, because its tasks still refer to it. To reconnect, click **Reconnect** and enter the credentials again. Then re-enable each project.

Uninstalling the app, archiving a channel, or removing the app from a channel closes only that channel for its tasks. See [Task lifecycle](/reference/task-lifecycle).
