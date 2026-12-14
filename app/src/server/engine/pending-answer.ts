import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { tasks } from "@/server/db/schema";
// The claim that makes a one-shot external answer survivable.
//
// ## Why this exists
//
// Slack never retries `view_submission`, and the modal is gone the moment it is
// submitted. So between "the human pressed Send" and "the asking agent has the
// answer" there is a stretch of work — PTY delivery, event writes, a thread post
// — every step of which `answerQuestionCore` is designed to let FAIL LOUDLY and
// propagate. Without somewhere durable to put the answer first, each of those
// ordinary failures silently destroys what a person typed, and the only remedy
// is to notice and type it again.
//
// `todos.pending_answer` is that place, and it is deliberately two things at
// once:
//
//   * **the mutual exclusion** — claimed by ONE conditional UPDATE, so two
//     concurrent submissions cannot both go on to deliver. Not a lock: nothing
//     is held across I/O, so a process that dies mid-flight blocks nobody;
//   * **the retained submission** — it holds `answers[]` positionally, exactly
//     as `answerQuestionCore` consumes them, so a later attempt RESUMES the
//     accepted answer instead of asking for it again.
//
// ## The four states, all read off one row
//
//   open   + null     → free                       (claimable)
//   open   + set      → accepted, delivery unfinished   (resume)
//   closed + set      → delivered, record unfinished    (resume)
//   closed + null     → done                            (already answered)
//
// Both "resume" arms run the same finishing sequence, which is why they are one
// status: every step after the claim is idempotent by construction.
//
// ## Why the answers come from the CLAIM on resume, never from the new payload
//
// A resume delivers the stored answers even when the person re-submitting typed
// something different. The claimed answer is the accepted one — it may already
// be visible in the thread — so treating the fresh payload as authoritative
// would let the thread and the agent disagree about what was said. The human is
// told their earlier answer was the one that counted.
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { SlackModalPendingAnswerJson } from "@/server/db/json-types";
import { todos } from "@/server/db/schema";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type {
  TaskEntityMutationBoundary,
  TaskEntityMutationCommit,
} from "@/server/task-state/entity-mutation";
import type { Tx } from "@/server/task-state/tx";

export type TodoRow = typeof todos.$inferSelect;

interface PendingAnswerDependencies {
  boundary?: TaskEntityMutationBoundary;
  /** Caller must complete the question in this same transaction and publish its final owner projection. */
  deferProjectionToCompletion?: boolean;
}

export type PendingAnswerClaim =
  /** This caller won the claim; it owns finishing the delivery. */
  | { status: "claimed"; claim: SlackModalPendingAnswerJson; todo: TodoRow }
  /**
   * An answer was already accepted for this todo and the sequence did not run to
   * completion. Finish THAT one — the steps are idempotent.
   */
  | { status: "resume"; claim: SlackModalPendingAnswerJson; todo: TodoRow }
  /** Fully answered, nothing outstanding. */
  | { status: "completed"; todo: TodoRow }
  /** Open, unclaimed — answerable. Only `claimPendingAnswer` may act on it. */
  | { status: "free"; todo: TodoRow }
  /** No such todo (deleted task, forged id that survived the MAC — it cannot). */
  | { status: "gone" };

/** Cap on a single stored answer. Slack's input caps at 3000; this is the server's own bound. */
export const ANSWER_MAX_CHARS = 4_000;

/**
 * Control characters that must not survive into a stored answer or a PTY line.
 * Tab and newline are ordinary formatting in a multiline input and are kept.
 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Normalise one submitted answer.
 *
 * The text is authored by a human in Slack and ends up in an agent's PTY, so it
 * is stripped of control characters and bounded here — at the point it becomes
 * durable — rather than trusting the client-side `max_length` on a Slack input,
 * which is a rendering hint and not a guarantee about what arrives.
 */
export function normalizeAnswer(raw: string): string {
  const flat = raw.replace(CONTROL_CHARS, " ").replace(/\r\n?/g, "\n").trim();
  return flat.length > ANSWER_MAX_CHARS ? `${flat.slice(0, ANSWER_MAX_CHARS - 1)}…` : flat;
}

/**
 * Accept an answer for a question todo, atomically.
 *
 * The single conditional UPDATE is the whole mutual exclusion: `completed=false`
 * makes a question already answered elsewhere (the web UI, say) unclaimable, and
 * `pending_answer IS NULL` makes a second concurrent submission a loser. The
 * answer-count check makes a submission built for a list an `ask_user` merge has
 * since grown come back `free`. A caller that gets anything other than `claimed`
 * must not deliver on its own.
 */
export async function claimPendingAnswer(
  db: AppDb,
  opts: {
    taskId?: string;
    todoId: string;
    answers: readonly string[];
    byUserId: string;
    byUserName: string;
    via: "slack";
    now?: () => Date;
  },
  dependencies: PendingAnswerDependencies = {},
): Promise<PendingAnswerClaim> {
  const submittedAtMs = (opts.now?.() ?? new Date()).getTime();

  const taskId =
    opts.taskId ??
    (
      await db
        .select({ taskId: todos.taskId })
        .from(todos)
        .where(eq(todos.id, opts.todoId))
        .limit(1)
    )[0]?.taskId;
  if (taskId === undefined) return { status: "gone" };

  const boundary = dependencies.boundary ?? productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    db.transaction((tx) =>
      claimPendingAnswerInTransaction(
        tx,
        { ...opts, taskId, now: () => new Date(submittedAtMs) },
        dependencies,
        db,
      ),
    ),
    [taskId],
  );
  return settlement.value;
}

/** The same classification without attempting a claim — the button-press path. */
export async function classifyPendingAnswer(
  db: AppDb | Tx,
  todoId: string,
): Promise<PendingAnswerClaim> {
  const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
  if (!row) return { status: "gone" };
  const existing = row.pendingAnswer;
  if (existing?.via === "slack") return { status: "resume", claim: existing, todo: row };
  if (existing) return { status: "completed", todo: row };
  return row.completed ? { status: "completed", todo: row } : { status: "free", todo: row };
}

/** Progress markers, written one statement at a time. See `PendingAnswerJson`. */
export type PendingAnswerFlag = "attempted" | "delivered";

/**
 * Record progress on a claim.
 *
 * Guarded on the submission timestamp, so a marker cannot be written onto a
 * claim that has since been taken over or replaced.
 */
/**
 * The task that owns a todo row.
 *
 * `todos.taskId` never moves, so reading it before the boundary opens cannot
 * pick the wrong task to lock, and every write below stays fenced on its own
 * CAS regardless.
 */
async function pendingAnswerTaskId(db: AppDb, todoId: string): Promise<string | undefined> {
  const [owner] = await db
    .select({ taskId: todos.taskId })
    .from(todos)
    .where(eq(todos.id, todoId))
    .limit(1);
  return owner?.taskId;
}

export async function markPendingAnswerFlag(
  db: AppDb,
  opts: { todoId: string; submittedAtMs: number; flag: PendingAnswerFlag },
  dependencies: PendingAnswerDependencies = {},
): Promise<void> {
  const taskId = await pendingAnswerTaskId(db, opts.todoId);
  if (taskId === undefined) return;
  const boundary = dependencies.boundary ?? productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        await ownerTx
          .update(todos)
          .set({
            pendingAnswer: sql`jsonb_set(${todos.pendingAnswer}, ${`{${opts.flag}}`}, 'true'::jsonb)`,
          })
          .where(
            and(
              eq(todos.id, opts.todoId),
              sql`(${todos.pendingAnswer} ->> 'submittedAtMs')::bigint = ${opts.submittedAtMs}`,
            ),
          );
        // Delivery fencing fields do not appear in any browser projection.
        return { value: undefined, sources: [] };
      }),
    ),
    [taskId],
  );
}

/**
 * Take exclusive ownership of an existing claim in order to finish it.
 *
 * This is what makes RESUMING safe, and it is a different problem from claiming.
 * The claim CAS stops two submissions both being accepted; it does nothing to
 * stop a second caller walking into the finishing sequence while the first is
 * still inside it — and the delivery step is `answerQuestionCore`, whose
 * completed-check is NOT atomic with its own side effects, so two callers there
 * deliver the answer to the agent twice.
 *
 * Ownership is transferred by re-stamping `submittedAtMs` conditionally on the
 * value the caller observed: exactly one racer's UPDATE matches, and every
 * subsequent marker and the final clear are keyed on the new stamp, so the loser
 * cannot write to the claim it lost either.
 *
 * That re-stamp is why `submittedAtMs` cannot answer "when did the person press
 * Submit". The `jsonb_set` touches that one key, so `humanSubmittedAtMs` comes
 * back from a takeover unchanged, and that is the field provenance reads.
 *
 * Returns the taken-over claim, or null when another caller got there first.
 */
export async function takeOverPendingAnswer(
  db: AppDb,
  opts: { todoId: string; observed: SlackModalPendingAnswerJson; now?: () => Date },
  dependencies: PendingAnswerDependencies = {},
): Promise<SlackModalPendingAnswerJson | null> {
  const stamp = (opts.now?.() ?? new Date()).getTime();
  const taskId = await pendingAnswerTaskId(db, opts.todoId);
  if (taskId === undefined) return null;
  const boundary = dependencies.boundary ?? productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        const [won] = await ownerTx
          .update(todos)
          .set({
            pendingAnswer: sql`jsonb_set(${todos.pendingAnswer}, '{submittedAtMs}', ${String(stamp)}::jsonb)`,
          })
          .where(
            and(
              eq(todos.id, opts.todoId),
              sql`(${todos.pendingAnswer} ->> 'submittedAtMs')::bigint = ${opts.observed.submittedAtMs}`,
            ),
          )
          .returning();
        const claim = won?.pendingAnswer?.via === "slack" ? won.pendingAnswer : null;
        // The takeover stamp fences delivery but does not appear in a browser projection.
        return { value: claim, sources: [] };
      }),
    ),
    [taskId],
  );
}

/**
 * Release the claim once the answer has BOTH reached the asker and been recorded
 * in the conversation.
 *
 * Guarded on the stored submission timestamp so a clear cannot delete a claim
 * that a later submission has since placed — the row is not locked between the
 * finishing steps, and clearing someone else's accepted answer would drop it.
 */
export async function clearPendingAnswer(
  db: AppDb,
  opts: { todoId: string; submittedAtMs: number },
  dependencies: PendingAnswerDependencies = {},
): Promise<boolean> {
  const taskId = await pendingAnswerTaskId(db, opts.todoId);
  if (taskId === undefined) return false;
  const boundary = dependencies.boundary ?? productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        const cleared = await ownerTx
          .update(todos)
          .set({ pendingAnswer: null })
          .where(
            and(
              eq(todos.id, opts.todoId),
              sql`(${todos.pendingAnswer} ->> 'submittedAtMs')::bigint = ${opts.submittedAtMs}`,
            ),
          )
          .returning({ completed: todos.completed });
        const clearedRow = cleared[0];
        // Releasing an incomplete question puts it back in play. A completed
        // question has no browser projection that reads the cleared claim.
        return {
          value: clearedRow !== undefined,
          sources: clearedRow?.completed === false ? ["todos.questions"] : [],
        };
      }),
    ),
    [taskId],
  );
}

/** Atomic claim under a caller-owned task transaction. Publication belongs to the caller. */
export async function claimPendingAnswerInTransaction(
  tx: Tx,
  opts: Parameters<typeof claimPendingAnswer>[1],
  dependencies: PendingAnswerDependencies = {},
  root?: AppDb,
): Promise<TaskEntityMutationCommit<PendingAnswerClaim>> {
  // This facade is used only for mutateInTransaction; publication requires the caller's root postcommit collector.
  const transactionDb = tx as never as AppDb;
  const db = root ?? transactionDb;
  const taskId =
    opts.taskId ??
    (await tx.select({ taskId: todos.taskId }).from(todos).where(eq(todos.id, opts.todoId)))[0]
      ?.taskId;
  if (!taskId) return { value: { status: "gone" }, installs: [] };
  await tx.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  const submittedAtMs = (opts.now?.() ?? new Date()).getTime();
  const claim: SlackModalPendingAnswerJson = {
    answers: opts.answers.map(normalizeAnswer),
    byUserId: opts.byUserId,
    byUserName: opts.byUserName,
    submittedAtMs,
    // The same clock, stored twice on purpose. `submittedAtMs` is about to
    // become a fencing token that a takeover rewrites; this copy is what the
    // agent is told about when the human answered, and nothing rewrites it.
    humanSubmittedAtMs: submittedAtMs,
    via: opts.via,
  };
  const boundary = dependencies.boundary ?? productionTaskEntityMutationBoundary(db);
  const mutation = await boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
    const [won] = await ownerTx
      .update(todos)
      .set({ pendingAnswer: claim })
      .where(
        and(
          eq(todos.id, opts.todoId),
          eq(todos.taskId, taskId),
          eq(todos.completed, false),
          isNull(todos.pendingAnswer),
          sql`coalesce(jsonb_array_length(${todos.questions}), 1) = ${opts.answers.length}`,
        ),
      )
      .returning();
    const value: PendingAnswerClaim = won
      ? { status: "claimed", claim, todo: won }
      : await classifyPendingAnswer(ownerTx, opts.todoId);
    return {
      value,
      sources: won && !dependencies.deferProjectionToCompletion ? ["todos.questions"] : [],
    };
  });
  return mutation;
}
