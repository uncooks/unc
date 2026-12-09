---
name: unc
description: Pull project context from the unc memory graph over the unc MCP server before exploring code. Use when the user invokes /unc, or as the first step on a task in an unc project — read remembered context instead of (or before) delegating a code search or grepping sources. Also use when the user asks you to do something in unc.
---

# Load unc Project Context

This skill replaces the reflex to delegate a code search or grep the codebase when you need orientation. The unc project has a curated memory graph; read it first. The MCP server is already scoped to the current project.

Tool names below are the unc MCP server's own names. Your client may expose them with a prefix.

## Tools

- `list_memory_kinds` — kind names with descriptions saying what each covers and what it does not (e.g. `arch` = system boundaries, `entity` = domain shape, `flow` = step-by-step processes, `role` = agent role contracts, `convention` = how to write code, `test` = test setup).
- `memory_search` — params `query`, `kind`, `limit`, `skip`, `project`; all optional. Each hit is `id`, kind, one-line description, and for a query hit a `matched:` excerpt from the body. Without `limit`, a call returns the project's default page size (5 unless the project changed it); pass `limit` (up to 100) for more. Page with `skip` by the page size until a page comes back short. The query matches bodies as well as descriptions, ranked by relevance. Syntax: space = OR, uppercase `AND` = require all, quoted phrases, `-exclude`.
- `get_memory` — by `id`, returns the full markdown body. Bodies cite other memories as `[label](memory://N)`.
- `read` — reads a canonical `unc://<project>/<type>/<number>` ref (tasks, plans, documents) that a memory or the user cites.
- `get_role` — by name, returns a role's full system prompt.
- `memory_changelog` — by `memoryId`, the edit history of one memory. Use it when a memory's claim looks stale against the code.

## Standard sequence

1. **`list_memory_kinds`** once. Use the descriptions to pick the kinds that fit the task.

2. **`memory_search` with focused queries.** Run several queries from different angles: the subsystem name, the key function or table, the behavior in question. Narrow with `kind` and `AND` when OR returns noise. Page with `skip` while the hits stay relevant. Use the `matched:` excerpts to decide which memories to open. Listing a kind without a query is only practical for small kinds; large kinds hold well over a hundred memories.

3. **`get_memory` on every memory that bears on the task.** Descriptions and excerpts are not enough to ground a claim on.

4. **Follow `memory://N` refs** with `get_memory` when the linked memory bears on the task, and `unc://` refs with `read`.

5. **Report briefly, then continue.** List the memories you relied on (`id` + kind + one-line gist). Do not paste bodies back to the user. Proceed with the actual task.

## Acting in unc

When the user asks you to do something in unc rather than learn about the project, call `get_role` with name `Manager` first and follow that prompt for the request. It describes unc's entities, how to handle the request, and which `unc`-kind guides to read before acting.

## Going to code

Memories name files, functions, and tables. Once they point at the right place, read those files directly. If the queries turn up nothing relevant, say so and fall back to searching the code.

## The `unc` kind

Hidden from regular search. It is internal system guidance. Pass `kind: "unc"` explicitly only when the user asks about unc internals or system plumbing.

## Linked projects

Read tools accept `project` (a linked project's slug) to query a directly linked project instead of the current one.

## Caveats

- Memories are point-in-time. Treat any cited file path, symbol, line number, or schema claim as a hint and verify it against current code before asserting it.
- Loading context is read-only. Call mutating tools only to carry out a user's unc request, following the manager prompt.
