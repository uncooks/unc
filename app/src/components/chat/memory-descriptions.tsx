"use client";

import { createContext, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { trpc } from "@/components/providers";

/**
 * Lazy memory (project, seq) → description lookup.
 *
 * Its own module rather than living beside the rows that read it: both
 * `tool-rows` and `memory-row` need it, and `tool-rows` renders `memory-row`,
 * so keeping the context in either one makes an import cycle.
 */
interface MemoryDescriptionsContextValue {
  /** The description of `seq` in `projectId`; the transcript's own project when omitted. */
  describe: (seq: number, projectId?: string) => string | undefined;
  register: (seq: number, projectId?: string) => void;
}

export const MemoryDescriptionsContext = createContext<MemoryDescriptionsContextValue>({
  describe: () => undefined,
  register: () => {
    // no-op default; the real implementation is provided by MemoryDescriptionsProvider
  },
});

/** `memory.descriptionsBySeqs` accepts at most this many seqs per call. */
const DESCRIPTION_BATCH_LIMIT = 500;

/** One `descriptionsBySeqs` query per project, split at the API's seq limit. */
export function descriptionBatches(
  requested: ReadonlyMap<string, readonly number[]>,
): { key: string; projectId: string; seqs: number[] }[] {
  return [...requested].flatMap(([projectId, seqs]) => {
    const out: { key: string; projectId: string; seqs: number[] }[] = [];
    for (let start = 0; start < seqs.length; start += DESCRIPTION_BATCH_LIMIT) {
      out.push({
        key: `${projectId}:${String(start / DESCRIPTION_BATCH_LIMIT)}`,
        projectId,
        seqs: seqs.slice(start, start + DESCRIPTION_BATCH_LIMIT),
      });
    }
    return out;
  });
}

const key = (projectId: string, seq: number) => `${projectId}:${String(seq)}`;

/** Descriptions per batch, keyed by `key(projectId, seq)`. */
export type BatchDescriptions = ReadonlyMap<string, ReadonlyMap<string, string>>;

/**
 * A batch's answer replaces whatever the batch held, so a memory the refreshed
 * read no longer returns (deleted, or hidden) stops being described.
 */
export function replaceBatchDescriptions(
  prev: BatchDescriptions,
  batchKey: string,
  projectId: string,
  rows: readonly { seq: number; description: string }[],
): BatchDescriptions {
  const next = new Map(prev);
  next.set(batchKey, new Map(rows.map((row) => [key(projectId, row.seq), row.description])));
  return next;
}

/** One project's batch of seqs; reports its rows up to the provider. */
function DescriptionBatch({
  batchKey,
  projectId,
  seqs,
  onRows,
}: {
  batchKey: string;
  projectId: string;
  seqs: number[];
  onRows: (
    batchKey: string,
    projectId: string,
    rows: readonly { seq: number; description: string }[],
  ) => void;
}) {
  const { data } = trpc.memory.descriptionsBySeqs.useQuery({ projectId, seqs });
  useEffect(() => {
    if (data) onRows(batchKey, projectId, data);
  }, [batchKey, data, onRows, projectId]);
  return null;
}

/**
 * Holds a cumulative, de-duplicated set of memory (project, seq) pairs that
 * have actually been rendered in the transcript and lazily fetches their
 * descriptions, one query per project and batch. Nothing is requested until
 * the first `register` call, so collapsed tool groups (the default) never
 * trigger a request. The set only grows, so re-expanding a previously viewed
 * row reuses the cached result. A linked project's memories batch under that
 * project, so its own `{ projectId }` invalidation refreshes them.
 */
export function MemoryDescriptionsProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const [requested, setRequested] = useState<ReadonlyMap<string, readonly number[]>>(new Map());
  const [batches, setBatches] = useState<BatchDescriptions>(new Map());

  const register = useCallback(
    (seq: number, memoryProjectId?: string) => {
      const owner = memoryProjectId ?? projectId;
      setRequested((prev) => {
        const seqs = prev.get(owner) ?? [];
        if (seqs.includes(seq)) return prev;
        const next = new Map(prev);
        next.set(
          owner,
          [...seqs, seq].sort((a, b) => a - b),
        );
        return next;
      });
    },
    [projectId],
  );

  const onRows = useCallback(
    (batchKey: string, owner: string, rows: readonly { seq: number; description: string }[]) => {
      setBatches((prev) => replaceBatchDescriptions(prev, batchKey, owner, rows));
    },
    [],
  );

  const descriptions = useMemo(
    () => new Map([...batches.values()].flatMap((rows) => [...rows])),
    [batches],
  );

  const describe = useCallback(
    (seq: number, memoryProjectId?: string) =>
      descriptions.get(key(memoryProjectId ?? projectId, seq)),
    [descriptions, projectId],
  );

  const value = useMemo(() => ({ describe, register }), [describe, register]);

  return (
    <MemoryDescriptionsContext.Provider value={value}>
      {descriptionBatches(requested).map((batch) => (
        <DescriptionBatch
          key={batch.key}
          batchKey={batch.key}
          projectId={batch.projectId}
          seqs={batch.seqs}
          onRows={onRows}
        />
      ))}
      {children}
    </MemoryDescriptionsContext.Provider>
  );
}
