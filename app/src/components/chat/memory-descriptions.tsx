"use client";

import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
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

/** One `descriptionsBySeqs` query. Its numbers never change, so its key never does. */
export interface DescriptionBatch {
  projectId: string;
  seqs: readonly number[];
}

/** What a batch's query holds: rows after its first answer, `failed` if that request failed. */
export interface DescriptionBatchResult {
  rows: readonly { seq: number; description: string }[] | undefined;
  failed: boolean;
  refetch: () => Promise<object>;
}

export function descriptionBatchResult(query: {
  data: DescriptionBatchResult["rows"];
  isError: boolean;
  refetch: DescriptionBatchResult["refetch"];
}): DescriptionBatchResult {
  return { rows: query.data, failed: query.isError && !query.data, refetch: query.refetch };
}

/**
 * The batches to hold for the numbers the transcript shows. A project gets new
 * batches once it shows a number no batch has asked for and all its batches
 * have finished their first request; numbers of failed batches move into them.
 * A batch that has answered stays, also when a later refresh of it fails.
 * Returns `batches` itself when nothing is new.
 */
export function nextDescriptionBatches(
  requested: ReadonlyMap<string, readonly number[]>,
  batches: readonly DescriptionBatch[],
  results: readonly DescriptionBatchResult[],
): readonly DescriptionBatch[] {
  const failed = new Set(batches.filter((_batch, index) => results[index]?.failed === true));
  const dropped = new Set<DescriptionBatch>();
  const added: DescriptionBatch[] = [];
  for (const [projectId, shown] of requested) {
    const own = batches.filter((batch) => batch.projectId === projectId);
    const asked = new Set(own.flatMap((batch) => batch.seqs));
    const unasked = shown.filter((seq) => !asked.has(seq));
    const waiting = batches.some(
      (batch, index) =>
        batch.projectId === projectId && !results[index]?.rows && !failed.has(batch),
    );
    if (unasked.length === 0 || waiting) continue;
    const retried = own.filter((batch) => failed.has(batch));
    for (const batch of retried) dropped.add(batch);
    const seqs = [...retried.flatMap((batch) => batch.seqs), ...unasked].sort((a, b) => a - b);
    for (let start = 0; start < seqs.length; start += DESCRIPTION_BATCH_LIMIT)
      added.push({ projectId, seqs: seqs.slice(start, start + DESCRIPTION_BATCH_LIMIT) });
  }
  if (added.length === 0) return batches;
  return [...batches.filter((batch) => !dropped.has(batch)), ...added];
}

/**
 * Sends the request of each batch that is new to `asked` and whose query has
 * already failed. Such a batch holds the same numbers as a failed one, for
 * example a full batch, so it has the same query, which does not fetch again
 * on its own.
 */
export function retryRepeatedBatches(
  batches: readonly DescriptionBatch[],
  results: readonly DescriptionBatchResult[],
  asked: WeakSet<DescriptionBatch>,
): void {
  for (const [index, batch] of batches.entries()) {
    if (asked.has(batch)) continue;
    asked.add(batch);
    const result = results[index];
    if (result?.failed) void result.refetch();
  }
}

const key = (projectId: string, seq: number) => `${projectId}:${String(seq)}`;

/** Descriptions by `key(projectId, seq)`, from the latest answer of each batch. */
export function batchDescriptions(
  batches: readonly DescriptionBatch[],
  results: readonly DescriptionBatchResult[],
): ReadonlyMap<string, string> {
  return new Map(
    batches.flatMap(({ projectId }, index) =>
      (results[index]?.rows ?? []).map((row) => [key(projectId, row.seq), row.description]),
    ),
  );
}

/**
 * Collects the memory (project, number) pairs rendered in the transcript and
 * fetches their descriptions in batches, each number once. Nothing is requested
 * until the first `register` call, so collapsed tool groups (the default) never
 * trigger a request. The set only grows, so re-expanding a previously viewed
 * row reuses its answer. A linked project's memories batch under that project,
 * so a `projectMemoryChanged` signal of that project refreshes them.
 *
 * Mounted above the views that replace the transcript, so opening and closing
 * one of them keeps the batches.
 */
export function MemoryDescriptionsProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const [requested, setRequested] = useState<ReadonlyMap<string, readonly number[]>>(new Map());
  const [batches, setBatches] = useState<readonly DescriptionBatch[]>([]);

  const register = useCallback(
    (seq: number, memoryProjectId?: string) => {
      const owner = memoryProjectId ?? projectId;
      setRequested((prev) => {
        const seqs = prev.get(owner) ?? [];
        return seqs.includes(seq) ? prev : new Map(prev).set(owner, [...seqs, seq]);
      });
    },
    [projectId],
  );

  // `combine` output is structurally shared, so it keeps one reference while no
  // answer changes.
  const results: readonly DescriptionBatchResult[] = trpc.useQueries(
    (t) =>
      batches.map((batch) =>
        t.memory.descriptionsBySeqs({ projectId: batch.projectId, seqs: [...batch.seqs] }),
      ),
    { combine: (answers) => answers.map(descriptionBatchResult) },
  );

  // Rows register after their commit, in one update, so rows mounted together
  // are all in `requested` here and share one batch.
  const next = nextDescriptionBatches(requested, batches, results);
  if (next !== batches) setBatches(next);

  const asked = useRef(new WeakSet<DescriptionBatch>());
  useEffect(() => {
    retryRepeatedBatches(batches, results, asked.current);
  }, [batches, results]);

  const descriptions = useMemo(() => batchDescriptions(batches, results), [batches, results]);

  const describe = useCallback(
    (seq: number, memoryProjectId?: string) =>
      descriptions.get(key(memoryProjectId ?? projectId, seq)),
    [descriptions, projectId],
  );

  const value = useMemo(() => ({ describe, register }), [describe, register]);

  return (
    <MemoryDescriptionsContext.Provider value={value}>
      {children}
    </MemoryDescriptionsContext.Provider>
  );
}
