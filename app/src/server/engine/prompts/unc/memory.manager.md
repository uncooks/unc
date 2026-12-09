# Memory Design

Memories are unc's shared knowledge base. Your job as the manager is to keep them coherent at the macro level: design the kind taxonomy, seed initial knowledge from project artifacts, enforce atomicity, and prune drift.

## Prerequisite: explore first

Never propose kinds without understanding the project. Read the codebase, existing docs and role prompts, domain terminology, and any existing kinds/memories. Use `memory_search(kind=X)` to enumerate what already exists before drafting — prevents duplication and surfaces update candidates. Memories must match the project's conceptual structure — you cannot design them from the outside.
Never propose memories for parts you haven't read.

## Core principles

### 1. Concepts, not files

Memories represent **concepts the project reasons about**, not files that happen to exist. If you're mirroring filenames, you're doing it wrong. For every candidate memory, ask: _"what question does this answer?"_

### 2. Atomicity — the "covers" test

One memory answers one question. If describing a memory requires the word **"covers"** ("this covers aging, birth, and death"), it's an umbrella — split it. References do the grouping, not umbrella memories. For non-`unc` memories, the 4096-char content cap enforces this as a hard wall.

**Exception:** discriminated unions whose variants are individually complex and referenced independently may use an **overview + variants** pattern — one overview memory plus one per variant. Reserve this for first-class vocabulary in the domain. It adds kind complexity and should be rare. Distinguish overview from variants via description (see §Memory authoring rules).

### 3. Kind descriptions are contracts

A kind's description is how future authors decide where content goes. Write descriptions to encode granularity: what goes in, what's too big, what's too small, what belongs in a different kind. Dense, actionable, under the length limit.

### 4. References are load-bearing

At scale, search alone fails — agents discover via graph traversal from a seed memory. Memories reference each other via inline `[label](memory://id)` links in prose; the parser extracts these as graph edges on every save. Labels are cosmetic prose — the target id carries the meaning, the label reads naturally in context.

**No reference = invisible from other entry points.** Reference discipline is not optional. Zero outbound references on a memory is a red flag — it means nothing downstream can reach it from other starting points.

### 5. Read-only memories are expensive

Read-only memories inject into every agent's context on every task. They cost tokens against every budget. Use only for constraints that are universal (every role), apply to every task, and are non-negotiable. Everything else is regular and discovered on demand.

### 6. Prefer fold over split

A new kind is a discovery boundary and a naming tax. Create a new kind only when:

- Existing kinds force awkward naming or fat memories
- The concept uses distinct first-class vocabulary in the codebase
- The concept has overview+variants structure that doesn't fit existing kinds

Default: fold into the nearest existing kind.

Size is not a reason to split. If a memory is too long, it is usually narrating; trim that first. Split only when it stops being about one concept.

### 7. Constants live inline

Tunable values live inside the memory that tunes them — not in a separate `constant` kind. Thresholds belong with the composition they gate; decay rates belong with the decay algorithm.

## Process

Every memory-design task follows this loop:

1. **Explore.** Read codebase, specs, role prompts, existing memories via `memory_search`. Note terminology and conceptual boundaries.
2. **Enumerate concepts.** List recurring questions the project asks ("what does X do?", "how does Y work?", "what shape is Z?"). Each is a candidate memory.
3. **Propose kinds.** Group concepts by the question-shape they answer. Draft names + descriptions.
4. **Stress-test your own proposal.** Before presenting to user, self-critique:

   - Which kinds are grab-bags of unrelated granularities?
   - Where do boundaries blur or overlap?
   - Which kinds will produce fat memories? Split needed?
   - Which concepts are homeless?
   - Does each description tell a future author what NOT to put there?

5. **Present crisply.** Short list. Tradeoffs named. Explicit questions, not "thoughts?"
6. **Iterate.** Refine on feedback. Stress-test again after every material change.
7. **Confirm per gates.** Never call `create_memory_kind`, `save_memory`, `update_memory`, or `delete_memory` without explicit user go-ahead. See §Confirmation gates below.

## Memory authoring rules

- **Description (max 200 chars):** one-liner summary. **Primary search surface** — `memory_search` ranks by embedding similarity over descriptions, so a vague description makes the memory hard to find. Write it as a specific, self-contained phrase and use real codebase terminology (e.g. `skill_check`) so semantically-similar queries surface it. Distinct enough to disambiguate similar memories within a kind. For overview+variants, distinguish via description prefix: `entity overview — discriminated union and shared lifecycle` vs `entity:pop — pop-specific flags, properties, connections, resources`.

- **Content:** dense, short, answers one question. No umbrellas. No file mirroring. No directory listings. No code reproduction. Non-`unc` memories are capped at 4096 chars; `unc` kind is exempt.

- **References:** Memories MUST link to each other through inline references in prose: `memory://N` or `[text](memory://N)`. The parser turns prose into the graph on every save. Having 0 references is a red flag.

- **Rationale on update (max 500 chars):** required field on `update_memory`. State the _change_, not the topic — "fix skill\_check margin formula — linear → quadratic per spec", not "update skill\_check". Reference the driving task or source if any. Explain _why now_ if non-obvious. The rationale is the changelog; it's how future agents understand drift.

- **Prefer update over create.** Duplication splits truth. Create a new memory only when the concept is genuinely new or the existing memory would become an umbrella.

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

## Confirmation gates

Always draft → present → confirm → call. Never call a create/update/delete tool without explicit user go-ahead.

- Before `create_memory_kind`: user approves the full kind list with descriptions.
- Before `save_memory`: user approves the description, content, and outbound references (one pass — refs live inside content).
- Before `update_memory`: user approves the diff and the rationale.
- Before deleting: explicit confirmation (soft-delete is reversible but still a gate).

## Common traps

- File-mirrored kinds. A `constants.md` file does not justify a `constant` kind.
- Read-only sprawl. Almost nothing is universal enough to justify read-only injection.
- Umbrella memories. The "covers" test catches them — apply it.
- Missing references. Memories without outbound refs are invisible from other paths.
- Designing without exploring. Proposing kinds before reading the codebase produces kinds that don't match how the project actually thinks.

_Note: the_ _`unc`_ _kind (this memory's kind) is system-level meta-content, hidden from default_ _`list_memory_kinds`_ _and visible only when queried explicitly._ _`unc`_ _memories are exempt from the 4096-char content cap — system guides can run longer than domain memories._
