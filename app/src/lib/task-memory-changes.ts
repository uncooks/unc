import type { memoryStages } from "@/server/db/schema";

/** Missing keys are unrecorded fields, not deletion. Null is an explicit absent side. */
export interface MemoryChangeFields {
  description?: string | null;
  content?: string | null;
  kind?: string | null;
  visibility?: number | null;
}

export interface StageMemoryChange extends Pick<
  typeof memoryStages.$inferSelect,
  | "id"
  | "ownerTaskId"
  | "seq"
  | "cycle"
  | "op"
  | "status"
  | "revision"
  | "description"
  | "content"
  | "kindId"
  | "visibility"
  | "baseDescription"
  | "baseContent"
  | "baseKindId"
  | "baseVisibility"
  | "appliedBaseDescription"
  | "appliedBaseContent"
  | "appliedBaseKindId"
  | "appliedBaseVisibility"
  | "appliedDescription"
  | "appliedContent"
  | "appliedKindId"
  | "appliedVisibility"
  | "appliedVersion"
  | "conflict"
  | "settleReason"
  | "settledAt"
  | "updatedAt"
> {
  source: "stage";
  /** Namespaced list identity; stageId is the raw persisted identity. */
  id: string;
  stageId: string;
  title: string;
  kindName: string;
  conflictCurrentKindName: string | null;
  baseKindName: string | null;
  appliedBaseKindName: string | null;
  appliedKindName: string | null;
  origins: { stageId: string; taskId: string; number: number; title: string }[];
}

export interface DirectMemoryChange {
  source: "changelog";
  id: string;
  changelogId: string;
  seq: number;
  op: "create" | "update" | "delete";
  status: "applied";
  title: string;
  updatedAt: Date;
  before: MemoryChangeFields;
  after: MemoryChangeFields;
}

export type TaskMemoryChange = StageMemoryChange | DirectMemoryChange;

/** A task memory change without its bodies: what the sidebar lists. */
export type TaskMemoryChangeSummary = Pick<
  TaskMemoryChange,
  "source" | "id" | "seq" | "op" | "status" | "title" | "updatedAt"
>;

/**
 * One sidebar row: everything the task did to one memory. `changes` holds the
 * effective entries newest first: the non-discarded ones, or all of them when
 * every entry was discarded. Title, op and status describe those entries only.
 */
export interface TaskMemoryChangeGroup<T extends TaskMemoryChangeSummary> {
  seq: number;
  op: TaskMemoryChangeSummary["op"];
  status: TaskMemoryChangeSummary["status"];
  title: string;
  changes: T[];
}

/** Groups newest-first history by seq, ordered by each seq's newest entry. */
export function groupTaskMemoryChanges<T extends TaskMemoryChangeSummary>(
  changes: readonly T[],
): TaskMemoryChangeGroup<T>[] {
  const bySeq = new Map<number, T[]>();
  for (const change of changes) {
    const entries = bySeq.get(change.seq);
    if (entries) entries.push(change);
    else bySeq.set(change.seq, [change]);
  }
  return [...bySeq].map(([seq, entries]) => {
    const live = entries.filter((change) => change.status !== "discarded");
    const effective = live.length > 0 ? live : entries;
    const newest = effective[0];
    const oldest = effective[effective.length - 1];
    if (!newest || !oldest) throw new Error("memory change group is empty");
    return {
      seq,
      op: newest.op === "delete" ? "delete" : oldest.op === "create" ? "create" : "update",
      status: newest.status,
      title: newest.title,
      changes: effective,
    };
  });
}

/**
 * Whether a chat memory row is clickable. A routed row (task + change drawer
 * available) always is, so a delete can still reach its recorded change on a
 * fresh read; without routing only a live shared memory can open.
 */
export function memoryRowClickMode({
  routed,
  deleted,
  sharedLink,
}: {
  routed: boolean;
  deleted: boolean;
  sharedLink: boolean;
}): "routed" | "shared" | null {
  if (routed) return "routed";
  return !deleted && sharedLink ? "shared" : null;
}

export type MemoryRowTarget = { kind: "change" } | { kind: "shared" } | { kind: "none" };

/**
 * Where a chat memory row opens. Always decided on a fresh history read: a
 * cached list can lack the newest entry for the seq, and a failed read rejects
 * rather than guessing the shared row.
 */
export async function resolveMemoryRowTarget({
  seq,
  deleted,
  fetchLatest,
}: {
  seq: number;
  /** A deleted memory has no shared row to fall back to. */
  deleted: boolean;
  fetchLatest: () => Promise<{ changes: readonly Pick<TaskMemoryChange, "seq">[] }>;
}): Promise<MemoryRowTarget> {
  const { changes } = await fetchLatest();
  if (changes.some((change) => change.seq === seq)) return { kind: "change" };
  return deleted ? { kind: "none" } : { kind: "shared" };
}
