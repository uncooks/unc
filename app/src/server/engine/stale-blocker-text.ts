/**
 * Blocker reads and text of the `stale_blocker_nudge` reminder, shared by the
 * scheduler that writes it (`stale-blocker-nudge.ts`) and the delivery that
 * re-checks it at send time (`delivery.ts`). It imports neither.
 *
 * A blocker counts while it is open, addressed to the coordinator, and has no
 * open child todo: an open child means the coordinator delegated (`assign`)
 * or escalated (`ask_user`) it.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { agents, todos, type PendingInputDispatchGuard } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { formatStaleBlockerNudge } from "@/server/engine/messages";

export interface UnhandledBlocker {
  id: string;
  seq: number;
  content: string;
  createdAt: Date;
  fromWire: string | null;
}

/**
 * Open, unhandled blockers addressed to `coordinatorId`, oldest first.
 * `cutoff` keeps only blockers raised at or before it; `todoIds` keeps only
 * the listed ones.
 */
export async function readUnhandledBlockers(
  db: AppDbOrTx,
  input: {
    taskId: string;
    coordinatorId: number;
    cutoff?: Date;
    todoIds?: readonly string[];
  },
): Promise<UnhandledBlocker[]> {
  if (input.todoIds?.length === 0) return [];
  return db
    .select({
      id: todos.id,
      seq: todos.seq,
      content: todos.content,
      createdAt: todos.createdAt,
      fromWire: agents.wireName,
    })
    .from(todos)
    .leftJoin(agents, eq(agents.id, todos.createdByAgentId))
    .where(
      and(
        eq(todos.taskId, input.taskId),
        eq(todos.kind, "blocker"),
        eq(todos.completed, false),
        eq(todos.targetType, "agent"),
        eq(todos.targetAgentId, input.coordinatorId),
        input.cutoff
          ? sql`${todos.createdAt} <= ${input.cutoff.toISOString()}::timestamptz`
          : undefined,
        input.todoIds ? inArray(todos.id, [...input.todoIds]) : undefined,
        sql`NOT EXISTS (
          SELECT 1 FROM todos child
           WHERE child.parent_todo_id = ${todos.id}
             AND child.completed = false
        )`,
      ),
    )
    .orderBy(asc(todos.createdAt), asc(todos.seq));
}

/** Open questions addressed to `coordinatorId`, oldest first. */
export async function readOpenCoordinatorQuestions(
  db: AppDbOrTx,
  taskId: string,
  coordinatorId: number,
): Promise<{ seq: number; fromWire: string | null }[]> {
  return db
    .select({ seq: todos.seq, fromWire: agents.wireName })
    .from(todos)
    .leftJoin(agents, eq(agents.id, todos.createdByAgentId))
    .where(
      and(
        eq(todos.taskId, taskId),
        eq(todos.kind, "question"),
        eq(todos.completed, false),
        eq(todos.targetType, "agent"),
        eq(todos.targetAgentId, coordinatorId),
      ),
    )
    .orderBy(asc(todos.createdAt), asc(todos.seq));
}

export function renderStaleBlockerNudgeText(
  blockers: readonly UnhandledBlocker[],
  questions: readonly { seq: number; fromWire: string | null }[],
  now: Date,
): string {
  return formatStaleBlockerNudge(
    blockers.map((b) => ({
      seq: b.seq,
      fromWire: b.fromWire ?? "unknown agent",
      openMinutes: Math.floor((now.getTime() - b.createdAt.getTime()) / 60_000),
      content: b.content,
    })),
    questions.map((q) => ({ seq: q.seq, fromWire: q.fromWire ?? "unknown agent" })),
  );
}

const LISTED_BLOCKER_LINE = /^- todo #(\d+) from `/gm;

/**
 * The blocker todo ids a queued `stale_blocker_nudge` row lists, or null for
 * any other row. A row without a `stale_blocker` guard names its blockers only
 * in its text: their seqs are read from it and kept only for blockers of the
 * row's task addressed to its recipient.
 */
export async function staleBlockerListedIds(
  db: AppDbOrTx,
  row: {
    kind: string;
    taskId: string;
    targetAgentId: number;
    payload: string;
    dispatchGuard: PendingInputDispatchGuard | null;
  },
): Promise<string[] | null> {
  if (row.dispatchGuard?.kind === "stale_blocker") return row.dispatchGuard.blockerTodoIds;
  if (row.kind !== "stale_blocker_nudge" || row.dispatchGuard !== null) return null;
  const seqs = [...row.payload.matchAll(LISTED_BLOCKER_LINE)].map((match) => Number(match[1]));
  if (seqs.length === 0) return [];
  const listed = await db
    .select({ id: todos.id })
    .from(todos)
    .where(
      and(
        eq(todos.taskId, row.taskId),
        inArray(todos.seq, seqs),
        eq(todos.kind, "blocker"),
        eq(todos.targetType, "agent"),
        eq(todos.targetAgentId, row.targetAgentId),
      ),
    );
  return listed.map((todo) => todo.id);
}

/** Same blocker ids, in any order. */
export function sameBlockerSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}
