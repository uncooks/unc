"use client";

import { useEffect, useMemo, useState } from "react";
import type { HunkData, HunkTokens } from "react-diff-view";

import {
  DiffTokenQueue,
  tokenizeSynchronously,
  tokensForInput,
  type TokenizedInput,
} from "@/lib/diff-token-queue";
import { diffTokenWork, tokenizeHunks } from "@/lib/diff-tokenize";

let shared: DiffTokenQueue | null | undefined;

/** The one tokenizer worker for the tab, created on first need. Null when none can run. */
function sharedQueue(): DiffTokenQueue | null {
  if (shared !== undefined) return shared;
  try {
    const worker = new Worker(new URL("./diff-tokenize.worker.ts", import.meta.url), {
      type: "module",
    });
    shared = new DiffTokenQueue(worker);
  } catch {
    shared = null;
  }
  return shared;
}

/**
 * Syntax tokens for the hunk list being rendered.
 *
 * Small diffs are tokenized in render. Anything past the sync gate goes to a
 * worker, and the diff renders as plain text until its tokens arrive. Tokens
 * are only ever returned for the exact `hunks`, `path` and `oldSource` they
 * were computed from (see `tokensForInput`).
 */
export function useDiffTokens(
  hunks: HunkData[],
  { path, oldSource }: { path: string; oldSource?: string | null },
): HunkTokens | null {
  const source = oldSource ?? null;
  const sync = useMemo(
    () =>
      typeof Worker === "undefined" || tokenizeSynchronously(diffTokenWork(hunks, source), source),
    [hunks, source],
  );
  const syncTokens = useMemo(
    () => (sync ? tokenizeHunks(hunks, { path, oldSource: source }) : null),
    [sync, hunks, path, source],
  );

  const [held, setHeld] = useState<TokenizedInput | null>(null);
  useEffect(() => {
    if (sync || hunks.length === 0) return;
    const queue = sharedQueue();
    if (!queue) return;
    const request = { hunks, path, oldSource: source };
    return queue.enqueue(request, (tokens) => {
      setHeld({ ...request, tokens });
    });
  }, [sync, hunks, path, source]);

  return sync ? syncTokens : tokensForInput(held, { hunks, path, oldSource: source });
}
