#!/usr/bin/env python3
"""Statistical quality evaluation for the memory-chunk splitter.

Scores a (memories, chunks) pair on intrinsic metrics — no labelled queries
needed — chosen for THIS system's three consumers of the single chunk-vector
store: query->chunk search, cross-memory related-region suggestions, and the
corpus-wide concept KNN graph (see unc memory 129/131).

Metrics fall in two groups:

  STRUCTURAL (text + char spans + memory content, no vectors)
    - size distribution (words / chars / est. tokens), tiny & truncation-risk rates
    - fragmentation (chunks per memory, chunks per 1k content chars)
    - content coverage: fraction of non-whitespace content chars covered by a
      chunk span -> detects dropped lead-ins / tables / sub-minWords blocks
    - boundary cleanliness: % chunks ending on a sentence boundary, % starting
      mid-sentence (a cut through a thought)
    - exact cross-memory duplicate text rate

  SEMANTIC (chunk vectors)
    - vector norm sanity
    - intra-memory redundancy: mean & near-dup(>0.9) pairwise cosine within a
      memory -> over-splitting / shared-boilerplate inflation
    - cross-memory background: mean/std cosine over random cross-memory pairs
      (the ~0.57+-0.06 baseline the related-threshold percentile rides on)
    - discriminability gap = intra_mean - cross_mean

Usage:
    eval.py MEMORIES.json CHUNKS.json [--json OUT.json]
    eval.py MEMORIES.json BASELINE.json --compare CANDIDATE.json
"""
import argparse
import json
import re
import sys
from statistics import mean, median, pstdev

import numpy as np

TINY_WORDS = 8          # chunks under this carry little signal
EST_TOKEN_LIMIT = 512   # bge max sequence; over this the tokenizer truncates
WORD_RE = re.compile(r"[A-Za-z0-9]+")
SENT_END = tuple(".!?:)]\"'")
MID_START = {
    "and", "but", "or", "so", "which", "that", "because", "then", "when",
    "where", "if", "to", "for", "with", "of", "the", "a", "an", "is", "are",
}
RNG = np.random.default_rng(7)


def words(t):
    return len(WORD_RE.findall(t))


def est_tokens(t):
    # bge uses BERT WordPiece. Subword splitting on code/identifiers makes tokens
    # run well ahead of whitespace words, so estimate from BOTH a char proxy and a
    # word proxy and take the larger — a deliberately conservative truncation flag.
    return max(len(t) / 4.0, words(t) * 1.3)


def pct(xs, p):
    return float(np.percentile(xs, p)) if xs else 0.0


def dist(xs):
    return {
        "mean": round(mean(xs), 1), "median": round(median(xs), 1),
        "std": round(pstdev(xs), 1), "p10": round(pct(xs, 10), 1),
        "p90": round(pct(xs, 90), 1), "p99": round(pct(xs, 99), 1),
        "min": round(min(xs), 1), "max": round(max(xs), 1),
    }


def load(path):
    with open(path) as f:
        return json.load(f)


def parse_vec(s):
    return np.fromstring(s.strip()[1:-1], sep=",", dtype=np.float32)


def coverage(content, spans):
    """Fraction of non-whitespace content chars covered by >=1 chunk span."""
    n = len(content)
    if n == 0:
        return 1.0
    covered = bytearray(n)
    for a, b in spans:
        a, b = max(0, a), min(n, b)
        for i in range(a, b):
            covered[i] = 1
    nonws = [i for i, c in enumerate(content) if not c.isspace()]
    if not nonws:
        return 1.0
    return sum(covered[i] for i in nonws) / len(nonws)


def evaluate(memories, chunks):
    by_mem = {}
    for c in chunks:
        by_mem.setdefault(c["memory_id"], []).append(c)
    mem_by_id = {m["id"]: m for m in memories}

    texts = [c["text"] for c in chunks]
    wc = [words(t) for t in texts]
    cc = [len(t) for t in texts]
    tk = [est_tokens(t) for t in texts]

    # --- structural ---
    n = len(chunks)
    tiny = sum(1 for w in wc if w < TINY_WORDS)
    trunc = sum(1 for t in tk if t > EST_TOKEN_LIMIT)
    ends_clean = sum(1 for t in texts if t.rstrip().endswith(SENT_END))
    starts_mid = sum(
        1 for t in texts
        if t[:1].islower() or (WORD_RE.match(t) and WORD_RE.match(t).group().lower() in MID_START)
    )
    seen, dupes = set(), 0
    for t in texts:
        if t in seen:
            dupes += 1
        seen.add(t)

    cpm = [len(v) for v in by_mem.values()]
    covs, frag = [], []
    for mid, cs in by_mem.items():
        m = mem_by_id.get(mid)
        if not m:
            continue
        covs.append(coverage(m["content"], [(c["char_start"], c["char_end"]) for c in cs]))
        frag.append(len(cs) / max(1, len(m["content"]) / 1000.0))

    # --- semantic ---
    vecs = np.vstack([parse_vec(c["vector"]) for c in chunks])
    norms = np.linalg.norm(vecs, axis=1)
    vn = vecs / np.clip(norms[:, None], 1e-9, None)  # ensure unit for cosine

    # intra-memory pairwise cosine
    intra_means, near_dup_pairs, intra_pairs = [], 0, 0
    mem_ids = list(by_mem.keys())
    idx_by_mem = {}
    pos = 0
    order = []
    for mid in mem_ids:
        ids = []
        for c in by_mem[mid]:
            ids.append(pos)
            order.append(c)
            pos += 1
        idx_by_mem[mid] = ids
    vn_ord = np.vstack([parse_vec(c["vector"]) for c in order])
    vn_ord = vn_ord / np.clip(np.linalg.norm(vn_ord, axis=1)[:, None], 1e-9, None)
    for mid, ids in idx_by_mem.items():
        if len(ids) < 2:
            continue
        sub = vn_ord[ids]
        sims = sub @ sub.T
        iu = np.triu_indices(len(ids), k=1)
        vals = sims[iu]
        intra_means.append(float(vals.mean()))
        near_dup_pairs += int((vals > 0.9).sum())
        intra_pairs += len(vals)

    # cross-memory background: sample random cross-memory pairs
    mem_of = np.array([mem_ids.index(c["memory_id"]) for c in order])
    SAMPLE = 200_000
    i = RNG.integers(0, len(order), SAMPLE)
    j = RNG.integers(0, len(order), SAMPLE)
    keep = mem_of[i] != mem_of[j]
    cross = (vn_ord[i[keep]] * vn_ord[j[keep]]).sum(axis=1)

    return {
        "counts": {"chunks": n, "memories": len(by_mem)},
        "size_words": dist(wc),
        "size_chars": dist(cc),
        "size_tokens_est": dist(tk),
        "tiny_rate_pct": round(100 * tiny / n, 1),
        "trunc_risk_count": trunc,
        "chunks_per_memory": dist(cpm),
        "frag_per_1k_chars": round(mean(frag), 2),
        "coverage_mean_pct": round(100 * mean(covs), 1),
        "coverage_p10_pct": round(100 * pct(covs, 10), 1),
        "coverage_under_70pct_memories": sum(1 for c in covs if c < 0.70),
        "boundary_ends_clean_pct": round(100 * ends_clean / n, 1),
        "boundary_starts_mid_pct": round(100 * starts_mid / n, 1),
        "exact_dup_text": dupes,
        "vec_norm_mean": round(float(norms.mean()), 4),
        "intra_mem_cosine_mean": round(mean(intra_means), 4) if intra_means else None,
        "intra_near_dup_pct": round(100 * near_dup_pairs / max(1, intra_pairs), 2),
        "cross_mem_cosine_mean": round(float(cross.mean()), 4),
        "cross_mem_cosine_std": round(float(cross.std()), 4),
        "discriminability_gap": round((mean(intra_means) - float(cross.mean())), 4) if intra_means else None,
    }


# directionality for the compare view: +1 = higher is better, -1 = lower is better, 0 = neutral
BETTER = {
    "tiny_rate_pct": -1, "trunc_risk_count": -1, "coverage_mean_pct": +1,
    "coverage_p10_pct": +1, "coverage_under_70pct_memories": -1,
    "boundary_ends_clean_pct": +1, "boundary_starts_mid_pct": -1,
    "exact_dup_text": -1, "intra_near_dup_pct": -1,
    "size_words.std": -1,  # tighter distribution
}


def flat(d, prefix=""):
    out = {}
    for k, v in d.items():
        key = f"{prefix}{k}"
        if isinstance(v, dict):
            out.update(flat(v, key + "."))
        else:
            out[key] = v
    return out


def show(report, title):
    print(f"\n===== {title} =====")
    for k, v in flat(report).items():
        print(f"  {k:38s} {v}")


def show_compare(base, cand):
    fb, fc = flat(base), flat(cand)
    print(f"\n{'metric':40s} {'baseline':>12s} {'candidate':>12s} {'delta':>10s}  dir")
    print("-" * 84)
    for k in fb:
        b, c = fb[k], fc.get(k)
        if not isinstance(b, (int, float)) or not isinstance(c, (int, float)):
            continue
        d = round(c - b, 4)
        direction = BETTER.get(k, 0)
        mark = ""
        if direction:
            mark = " GOOD" if d * direction > 0 else (" WORSE" if d * direction < 0 else "  =")
        print(f"{k:40s} {b:>12} {c:>12} {d:>+10}  {mark}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("memories")
    ap.add_argument("chunks")
    ap.add_argument("--compare", help="second chunks file to diff against")
    ap.add_argument("--json", help="write baseline report to this path")
    args = ap.parse_args()

    memories = load(args.memories)
    base = evaluate(memories, load(args.chunks))
    show(base, "BASELINE: " + args.chunks)
    if args.json:
        with open(args.json, "w") as f:
            json.dump(base, f, indent=2)

    if args.compare:
        cand = evaluate(memories, load(args.compare))
        show(cand, "CANDIDATE: " + args.compare)
        show_compare(base, cand)


if __name__ == "__main__":
    main()
