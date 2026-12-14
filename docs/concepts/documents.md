---
description: "Documents are markdown pages that agents and people write together in unc, such as specs, design notes and reports. Every revision stays readable."
---

# Documents

A **document** is a markdown page that agents and people write together: a spec, a design note, a report. It has a title, a kind, and a body. Every change makes a new revision, and old revisions stay readable. Documents live in unc, outside your git repository.

Documents are your space. An agent edits a Library document only after you give its task edit access. Knowledge that agents keep for each other belongs in [memory](/concepts/memory).

## Where a document lives

A document belongs either to one task or to the project **Library**.

- You write a Library document yourself.
- An agent creates a document on its own task.
- You can promote a task document to the Library, so it outlives the task.
- You can attach a Library document to a task, as a reference or as a dependency.

## Kinds

Every document has a kind, which tells agents what it is for. Every project has two built-in kinds, `general` and `canvas` for Slack. Add your own under **Project → Documents**.

## How agent edits land

What happens to an agent's edit depends on the task:

- **A task that needs no Result**, such as a collab: the edit goes straight into the document.
- **A task that needs a Result**: the edit becomes a **proposal**. You see proposals in the coordinator's Result, and accepting the Result applies them. If an agent proposes an edit after the Result was submitted, that Result is withdrawn and the coordinator submits again.
- **A Slack task**: edits to `canvas` documents go straight in. Every other edit is a proposal.
- **The manager** edits directly.

Inside a goal, accepted child edits stay private to the goal until you accept it. See [Goals](/concepts/goals#memory-and-documents).

## Slack canvases

A `canvas` document on a Slack task is mirrored to a Slack canvas. Edits made in Slack come back into unc. While you have the document open, unc checks Slack every 10 seconds. If you and someone in Slack change the same passage, Slack's text wins and unc tells you so. See [Slack](/integrations/slack#documents-and-canvases).
