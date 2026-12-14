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

## Kinds are contracts

Before saving, reread the kind description. If your content doesn't fit it exactly, you're in the wrong kind. Pick the right one. Don't bend the content to match, and don't assume the kind description is loose.

If no kind fits, stop and surface it — a missing kind is a real gap, not a signal to jam the memory somewhere.

## What belongs to Memories

- Durable knowledge: how a subsystem behaves, why a decision was made, invariants, schemas.
- Content atomic enough to be referenced on its own.
- Things a future reader couldn't reconstruct from `ls` or a grep.

## What does not belong to Memories

- Transient task state, progress notes, work logs, TODOs, task # references.
- Verbatim copies of source files — summarize and reference by path.
- Duplication of content that exists elsewhere — link it instead.
- Speculation. If you're not sure it's true, don't record it.
- Narration. Cut it any time you see it, it is ALWAYS in your scope for ANY memory.

## Creating and updating

- Prefer updating over creating. Split only when the existing memory stops being about one concept. `mem patch` region-replaces content; `mem update` sets whichever fields you pass (`--desc` alone edits just the description). Both require `--rationale <why>` — a real reason, not the tool name; it is the changelog.
- Content is capped at 4096 characters. If you're near it, cut narration before cutting rules.
- Description ≤200 chars, specific, written as a search target (embedding).
- When you add a reference, verify the target still matches your claim.

## Deleting

- Delete only when a memory is actively wrong and unsalvageable. Staleness is an update, not a delete.
- Redundant memories: fold unique content into the survivor, then delete.
