---
description: "Project memory in unc is a knowledge base that persists across tasks. Agents read, write and consolidate it as they work."
---

# Memory

**Memory** is a project-scoped knowledge base that persists across tasks. Agents read, write, and update memories while they work. At the end of a task, before it shuts down, an agent is asked to write new memories, update the stale ones, and consolidate what the task contributed.

Memory is the agents' space. Agents write it for other agents, in small pieces sized for their context. Content you write and read yourself, such as specs and reports, belongs in [documents](/concepts/documents).

## Problem

There are only two ways to teach an agent your project without a very long conversation. Code exploration consumes 50k to 200k tokens per subagent, often gets discarded, and misses things because it relies on grepping. Written specs stay accurate only with constant sync to the code, which breaks on anything past a simple project.

## Solution

unc extends the spec approach by adding structure. A memory is:

- **Small**: capped at 4,096 characters (roughly 1,000 tokens), stored as markdown in the database
- **Scoped by kind**: the category bounds what belongs in each memory
- **Logic-focused**: decisions and business logic, not code listings (agent prompts enforce this)
- **Searchable**: via BGE embeddings over the description and content, split into chunks
- **Traversable**: through markdown-style links to related memories
- **Agent-maintained**: agents read, write, and update them during tasks
- **Not greppable**: agents cannot skim; they must read to find what they need

A typical agent goes around this loop:

1. Search memory, for example "trpc users procedures".
2. Get back a short list of descriptions and matching chunks.
3. Load the relevant memories in full.
4. Repeat.
5. Grep the sources with the domain decisions, architecture, and endpoints already in hand, instead of rebuilding that understanding from the code every time and often missing the point.

:::warning
Memory is built to improve context quality and to cut the time it takes to build that context. It isn't built to save tokens.
:::

On complex work, memory saves tokens anyway:

- On a complex task, one product-decision memory replaces reading a pile of sources.
- In a long back and forth, the agent reaches a good plan faster than it would through several rounds of your steering and multiple subagent runs.

On a simple task, such as a small bugfix, memory is often unnecessary.

For single-agent tasks:

| Case              | Explore                                                           | Spec                                                                  | unc                                                 |
| ----------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------- |
| Bugfix            | 10                                                                | 3, unnecessary                                                        | 3, unnecessary                                      |
| Small refactoring | 8                                                                 | 5, needs Explore plus spec grepping                                   | 7, faster than Explore but more tokens              |
| Mid-sized feature | 5                                                                 | 7, specs help if you can maintain them, but less than scoped memories | 8, a memory covers it, so the agent greps less code |
| Big feature       | 3, too many tokens, likely a lot of steering and fixes afterwards | 7, specs help                                                         | 10, memories cover several parts of it              |
| Code review       | 7, the diff context overshadows feature descriptions              | 8, specs bring product context                                        | 9, better context quality                           |

For tasks worth splitting across several agents, memory wins almost every time.

## Memory kinds

Memories are organized into **kinds**: project-defined categories that tell agents where each type of knowledge belongs. Every memory belongs to exactly one kind.

A kind has a name and a description that explains the granularity and scope. You create and change kinds in the project's **Memory** settings. The manager agent can do the same. Every agent receives the full list of kinds at spawn, so it knows the taxonomy before it searches.

The `unc` kind is reserved. unc seeds it at project creation with system guidance and hides it from search. Only the manager agent can write `unc` memories. Over MCP, no one can create or delete the `unc` kind.

## What does not belong in memory

Memory is search-first: agents find it only when they look. Knowledge that must never be missed belongs in a [rule](/concepts/rules) instead, which is injected into the prompt at spawn.

## Cross-project read scope

A role can name an **advisory project**, and its agents read that project's memory while working in their own project. Every read is validated against a directed, same-account project link. The access is read-only: it authorizes no writes and does not grant access to projects the advisory project can see.

Projected reads are a union. The advisory project is primary, and the agent's own project stays available. The projection includes the advisory project's memory kinds, the `unc` summary, its description, and descriptions of projects it directly links to. Task-scoped memories do not cross the projection, and all writes stay in the agent's own project.

See [Linked projects](/concepts/projects#linked-projects) for the wider access a project link grants.

## Connection graph

Memories reference each other with `memory://N` links:

```
User [role](memory://42) is used for access control.
```

This makes the knowledge base traversable. An agent follows a reference and loads related context.

unc validates every reference on save and update, so no link points to a missing memory. When you delete a memory, unc refuses if other memories still reference it, so no link is left broken.

## Search

Memories cap at about 1,000 tokens. Larger memories turn into long narration that agents can't use.

A search ranks memories by three signals and combines the rankings: how well the title matches, how well the body matches, and how close the meaning is. The meaning signal compares embeddings of overlapping chunks of each memory.

To tune search, open **Embedding settings** under **Project → Memory**. **Title match**, **Body match**, and **Meaning match** set the weight of each signal. **Default results** sets how many memories a search returns when the agent doesn't ask for a specific number, and **Weak-match cutoff** drops poor matches from the end of the list once a reindex has run.

## Where memory writes go

An agent's memory changes stay on its task until you accept the task's Result. Until then, only that task sees them. Accepting the Result publishes them to the project's shared memory. The **Memories** section of the task sidebar lists the changes.

Changes from the manager agent, and from a task that needs no Result, go straight to shared memory. Inside a goal, accepted child changes stay private to the goal until you accept the goal. See [Goals](/concepts/goals#memory-and-documents).

If another task changed the same memory in the meantime, the agent that made the change resolves the conflict before the Result is accepted.

## Health flags and gardening

Knowledge bases decay. unc scores every memory and flags ones worth reviewing in **Project → Analytics**. Each memory gets one sortable row there, with read, search, and update counts, distinct agents and tasks, link degree, size, last-read and last-updated times, and its flags.

| Flag             | Meaning                                                     |
| ---------------- | ----------------------------------------------------------- |
| **foundational** | Core anchor, excluded from gardening flags                  |
| **orphan**       | Not linked to any other memory                              |
| **cold**         | Rarely read or searched                                     |
| **dead**         | No links, cold, and no near-duplicates; a removal candidate |
| **merge?**       | Possible duplicate with cosine similarity shown             |
| **link**         | Suggested link to a related memory                          |

Select **Only problematic** to show only flagged rows. **Send gardening pass** gives the flagged set to the manager agent for review: link orphans, investigate duplicates, remove dead entries.

## Agent memory review (dreaming)

Workers shutting down and coordinators entering review both go through a dreaming phase:

- A worker receives the list of memories it touched, updates stale entries, saves new discoveries, and consolidates duplicates.
- A coordinator receives a changelog of every memory change the task made. It deduplicates across roles, checks consistency, and reviews memories that were relevant but never read, possibly duplicated, or unlinked.

See [Agent states](/reference/agent-states#dreaming) for how dreaming fits into the agent lifecycle.
