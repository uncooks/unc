#!/usr/bin/env python3
"""Print baseline vs candidate chunk texts for one memory, side by side."""
import json
import sys

mem_id = sys.argv[1] if len(sys.argv) > 1 else None
base = json.load(open(sys.argv[2]))
cand = json.load(open(sys.argv[3]))


def of(chunks, mid):
    return [c["text"] for c in sorted(
        (c for c in chunks if c["memory_id"] == mid), key=lambda c: c["chunk_index"])]


if mem_id is None:
    # pick a memory with a big fragment-count drop
    from collections import Counter
    bc, cc = Counter(c["memory_id"] for c in base), Counter(c["memory_id"] for c in cand)
    cand_ids = set(cc)
    mem_id = max(cand_ids, key=lambda m: bc[m] - cc[m])
    print(f"(auto-picked {mem_id}: {bc[mem_id]} -> {cc[mem_id]} chunks)\n")

b, c = of(base, mem_id), of(cand, mem_id)
print(f"===== BASELINE ({len(b)} chunks) =====")
for i, t in enumerate(b):
    print(f"[{i}] {t}")
print(f"\n===== CANDIDATE ({len(c)} chunks) =====")
for i, t in enumerate(c):
    print(f"[{i}] {t}")
