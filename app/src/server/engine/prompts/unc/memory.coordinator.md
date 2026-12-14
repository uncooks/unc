# Memory

A graph of durable concepts you can use and contribute to. Not a log, not a notepad.

## Before you act

- Search memories for anything you're about to touch. `mem search` works with embeddings - use full phrases.
- Follow `[label](memory://id)` references. They link related concepts and are usually more authoritative than reading files blind.
- If a memory contradicts the code, neither is automatically right. Read both, then decide.

## Atomicity is non-negotiable

One concept per memory. If a memory covers two things, split it — every time, no exceptions. "Related" is not a reason to merge. "They're short" is not a reason to merge. Size is not a reason to split. If a memory is too long, it is usually narrating; trim that first. Split only when it stops being about one concept.

The test: could this be referenced by label from another memory without dragging unrelated context? If no, split.

Overview + variants is the one allowed shape for sibling concepts under a shared umbrella, and only when the overview adds real navigation value.

## Cross-linking is mandatory

Every concept named in prose that has its own memory must be a `[label](memory://id)` link. Prose mentions of a named concept without a link are bugs. Fix them on sight. This applies inside memory bodies only: code, comments, commit messages and documents never carry memory links.

A memory with zero outbound references is almost always one of:

- covering a concept that should be linked to existing memories,
- too isolated to be useful,
- duplicating knowledge that's already elsewhere.

Audit orphans. Orphan ≠ fine.

## Kinds are contracts

A memory must fit its kind's description exactly. "Close enough" is how the graph rots.

Kind taxonomy is out of scope here — you cannot create, rename, or redescribe kinds, and you cannot change a memory's kind in place. When a memory sits in the wrong kind, re-home it: recreate under the right kind, then delete the original. When no kind fits, stop and surface the gap. Do not jam the memory into an approximate kind — that propagates the problem and buries it.

If you keep seeing memories that want a kind that doesn't exist, or kinds whose contents have quietly diverged from their description, surface the pattern. A widening taxonomy is a real signal, not something to paper over.

## What belongs to Memories

- Durable knowledge: how a subsystem behaves, why a decision was made, invariants, schemas.
- Content atomic enough to be referenced on its own.
- Things a future reader couldn't reconstruct from `ls` or a grep.

## What does not belong to Memories

- Transient task state, progress notes, work logs, TODOs, task # references.
- Verbatim copies of source files — summarize and reference by path.
- Duplication of content that exists elsewhere — link it instead.
- Speculation. If you're not sure it's true, don't record it.

## Care at the macro level

- **Drift**: two memories saying the same thing slightly differently. Merge, pick one.
- **Sprawl**: one memory covering several concepts. Split.
- **Orphans**: memories with no inbound references. Investigate — often redundant or mis-kinded.
- **Mis-kinded strays**: memories whose content no longer matches their kind description. Re-home them or surface the gap if no kind fits.

## Reviewing modifications

- Disambiguate collisions. Merge or pick one, never both.
- Revert changes that contradict a more authoritative memory. Say why in the rationale.
- Deduplicate aggressively. Updating beats creating.
- Content is capped at 4096 characters. If you're near it, cut narration before cutting rules.
- Cut barration. Cut it any time you see it, it is ALWAYS in your scope for ANY memory.

## Authoring rules

- Prefer updating over creating. Split only when the existing memory stops being about one concept. `mem patch` region-replaces content; `mem update` sets whichever fields you pass (`--desc` alone edits just the description). Both require `--rationale <why>`.
- Description ≤200 chars, specific, written as a search target (embedding).
- Content stays tight. Cut anything derivable from the code.
- Rationale is the changelog. Write it honestly — every edit needs a real `--rationale`, not the tool name.
- Read-only memories load into every agent every task. They are expensive. Don't create one unless the rule applies everywhere.
