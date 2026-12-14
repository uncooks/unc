# Memory chunk-splitting evaluation

Intrinsic (no labelled queries) statistical evaluation of the memory chunk
splitter (`src/server/engine/memory/embedding/chunk.ts`). Lets you change the
chunker and prove the split quality moved the right way before shipping.

## Inputs

Two JSON exports of a project's memory corpus:

- `memories.json` — rows from `memories` (`id, content, kind_id, read_only, ...`)
- `chunks.json` — rows from `memory_chunks` (`memory_id, chunk_index, kind, text, char_start, char_end, vector`)

The vector column is the stringified pgvector literal (`"[0.1,-0.2,...]"`).

## Workflow

```sh
# one-time
python3 -m venv .venv && ./.venv/bin/pip install numpy

# 1. baseline metrics on the production chunks
./.venv/bin/python eval.py memories.json chunks.json --json baseline.json

# 2. regenerate chunks with the CURRENT chunk.ts (same bge model => fair compare)
npx tsx scripts/chunk-eval/gen-chunks.ts memories.json chunks.candidate.json

# 3. edit chunk.ts, regenerate, and diff
./.venv/bin/python eval.py memories.json chunks.json --compare chunks.candidate.json

# qualitative: dump one memory's chunks before/after (auto-picks the biggest drop)
./.venv/bin/python show.py "" chunks.json chunks.candidate.json
```

## Metrics

Structural (text + spans + content): size distribution (words/chars/est-tokens),
tiny-fragment & truncation-risk rates, fragmentation, **content coverage**
(fraction of non-whitespace content covered by a chunk span — catches dropped
lead-ins/tables), and boundary cleanliness (sentence-end / mid-sentence-start).

Semantic (vectors): intra-memory redundancy, cross-memory background similarity
(the ~0.57 baseline the related-threshold percentile rides on), and the
discriminability gap = intra − cross. The `--compare` view marks each metric
GOOD / WORSE by its known-good direction.
