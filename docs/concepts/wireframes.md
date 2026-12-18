---
description: "Wireframes are screen sketches that you and a unc agent revise in turns, styled from your app's code, to agree on structure before code."
---

# Wireframes

A **wireframe** is a sketch of one screen that an agent proposes and you can revise. You and the agent edit the same wireframe in turns. Each save is a new revision. Agents take the styling from your app's code, so even a rough sketch of yours comes back looking like your app.

Reach for a wireframe when you want to agree on a screen's structure before anyone writes code.

::: info Note
A wireframe is a static sketch. It has no exact styling and nothing in it responds to clicks. If you need either, ask an agent for an HTML page. The agent [presents the file](/concepts/tasks#files-agents-show-you) in the task chat.
:::

## Revisions and refs

Every save creates a numbered revision. A revision never changes. `unc://acme/wireframe/3-2` is revision 2 of wireframe 3. `unc://acme/wireframe/3` is whichever revision is current. Agents cite exact revision refs in plans, assignments, decisions, and findings, so everyone talks about the same picture.

A revision always builds on the current one. If someone saves a newer revision while an agent is editing, unc refuses the agent's save. The agent reads the new revision and tries again.

Each revision carries a rationale that says why it was made. The viewer shows it under the title.

## Draw one yourself

1. In the chat composer, click **+** and choose **New wireframe**.
2. Drag elements from the palette onto the screen. Dropping an element into a container nests it there.
3. Click **Save and attach**. unc saves the wireframe and puts its ref in your message.
4. Send the message.

If you saved a wireframe but never sent it, find it under **+** > **Unattached wireframes**. **Reopen** picks up where you left off. **Discard** deletes it.

## View, comment, and edit

Click a wireframe ref to open it in a drawer.

- **Notes.** Click an element to place a numbered note on it, write the note, and click **Send**. The notes go to the task's coordinator, pinned to the spots you clicked. A note can carry files and document refs. Notes work in a task whose chat, decisions, or comments contain the wireframe's ref, or where an agent presented it.
- **History** lists every revision. **Current revision** takes you back to the latest.
- **Edit** closes the drawer and opens the editor. Saving creates a new revision.

## Elements and limits

The palette offers containers, headings, paragraphs, buttons, inputs, dropdowns, images, tables, checkboxes, radio buttons, toggles, dividers, links, and badges.

A wireframe has these limits:

- The screen is at most 2048×2048.
- A wireframe holds at most 1000 elements.
- A text field holds at most 1000 characters.

Text that overflows its element is clipped.

## Linked projects and deletion

Agents can view wireframes in a directly linked project or read a wireframe attached to their task, including from an unlinked project in the same account. A read attachment does not grant editing rights. It keeps the wireframe available while the attachment remains. See [Retention](/concepts/tasks#retention). Deleting the project deletes its wireframes. A project export skips them.
