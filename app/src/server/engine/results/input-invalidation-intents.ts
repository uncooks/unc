import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { idleClaimProbe, readIdleCandidate } from "@/server/scheduler/idle-claim-probe";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  flushFrozenResultInvalidationPostcommit,
  invalidateChangedFrozenResultInputs,
} from "./invalidation";

import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import {
  documentObservations,
  resultAttempts,
  resultInputInvalidationIntents,
  resultItems,
} from "@/server/db/schema";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import type { Tx } from "@/server/task-state/tx";
import type { FrozenResultInvalidationPostcommitCollector } from "./invalidation";

/**
 * Durable cross-task Result invalidation.
 *
 * A document, observation-pointer or receipt writer holds the document (or
 * binding) row, and every task-first writer (the MCP fence, submission)
 * locks a task before that row. So a writer never invalidates a task in its
 * own transaction. It arms an intent row instead, and the drainer below
 * resolves the affected tasks after the commit and invalidates each in its own
 * task-first transaction. Acceptance closes the gap between the commit and
 * the drain with its own stale-input gate (`lockFrozenResultInputCursors`).
 */

/** One bounded batch per scheduler drain pass and per producer drain. */
export const RESULT_INPUT_INVALIDATION_DRAIN_LIMIT = 50;
/**
 * Tasks one intent invalidates per pass. An intent with more stays due and
 * resumes after `task_cursor` on the next pass.
 */
export const RESULT_INPUT_INVALIDATION_TASKS_PER_INTENT = 20;
/** A claimed row stays invisible to other drainers for this long. */
const CLAIM_LEASE_SECONDS = 60;
const MAX_BACKOFF_SECONDS = 300;
/**
 * Every lock wait in a per-task invalidation gives up after this long. A task
 * held by another transaction is skipped for this pass and its intent backs off.
 */
export const RESULT_INPUT_INVALIDATION_LOCK_TIMEOUT_MS = 100;
/** `lock_not_available`, raised when `lock_timeout` expires. */
const LOCK_NOT_AVAILABLE = "55P03";

type IntentRow = typeof resultInputInvalidationIntents.$inferSelect;

export type ResultInputInvalidationIntentInput =
  | {
      source: "document_revision";
      projectId: string;
      documentId: string;
      revisionId: string;
      excludedAttemptId?: string;
    }
  | {
      source: "action_receipt";
      projectId: string;
      taskId: string;
      receiptId: string;
      excludedAttemptId?: string;
    };

/**
 * An observation-pointer change. `advance` names the observation the pointer
 * now holds; `clear` names the observation the fenced update just replaced
 * with null, captured under that update's row lock.
 */
export type ObservationPointerChange =
  | { kind: "advance"; observationId: string }
  | { kind: "clear"; clearedObservationId: string | null };

// Ids armed inside the active producer scope; drained once it returns.
const armedIntentIds = new AsyncLocalStorage<string[]>();

function dedupeKeyFor(input: ResultInputInvalidationIntentInput): string {
  return input.source === "document_revision"
    ? `document-revision:${input.revisionId}`
    : `action-receipt:${input.receiptId}`;
}

async function insertIntent(
  tx: Tx,
  values: Omit<typeof resultInputInvalidationIntents.$inferInsert, "id">,
): Promise<string | null> {
  const [inserted] = await tx
    .insert(resultInputInvalidationIntents)
    .values({ id: `rii_${ulid()}`, ...values })
    .onConflictDoNothing({ target: resultInputInvalidationIntents.dedupeKey })
    .returning();
  if (!inserted) return null;
  armedIntentIds.getStore()?.push(inserted.id);
  return inserted.id;
}

/**
 * Arm a revision or receipt intent in the writer's transaction. Takes no task
 * lock. Returns the new row id, or null when the dedupe key already exists.
 */
export async function armResultInputInvalidationIntent(
  tx: Tx,
  input: ResultInputInvalidationIntentInput,
): Promise<string | null> {
  return insertIntent(tx, {
    projectId: input.projectId,
    source: input.source,
    documentId: input.source === "document_revision" ? input.documentId : null,
    revisionId: input.source === "document_revision" ? input.revisionId : null,
    taskId: input.source === "action_receipt" ? input.taskId : null,
    receiptId: input.source === "action_receipt" ? input.receiptId : null,
    excludedAttemptId: input.excludedAttemptId ?? null,
    dedupeKey: dedupeKeyFor(input),
  });
}

/** `armResultInputInvalidationIntent` for many intents in one statement. */
export async function armResultInputInvalidationIntents(
  tx: Tx,
  inputs: readonly ResultInputInvalidationIntentInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  const inserted = await tx
    .insert(resultInputInvalidationIntents)
    .values(
      inputs.map((input) => ({
        id: `rii_${ulid()}`,
        projectId: input.projectId,
        source: input.source,
        documentId: input.source === "document_revision" ? input.documentId : null,
        revisionId: input.source === "document_revision" ? input.revisionId : null,
        taskId: input.source === "action_receipt" ? input.taskId : null,
        receiptId: input.source === "action_receipt" ? input.receiptId : null,
        excludedAttemptId: input.excludedAttemptId ?? null,
        dedupeKey: dedupeKeyFor(input),
      })),
    )
    .onConflictDoNothing({ target: resultInputInvalidationIntents.dedupeKey })
    .returning();
  armedIntentIds.getStore()?.push(...inserted.map((row) => row.id));
}

/**
 * Arm the intent for a `document_bindings.current_observation_id` change. Every
 * writer of that pointer calls this right after its own fenced UPDATE, in the
 * same transaction. It reads nothing and takes ids only. A clear of a pointer
 * that was already null arms nothing.
 */
export async function armObservationInvalidationIntent(
  tx: Tx,
  input: {
    projectId: string;
    documentId: string;
    bindingId: string;
    excludedAttemptId?: string;
    change: ObservationPointerChange;
  },
): Promise<string | null> {
  const { change } = input;
  if (change.kind === "clear" && change.clearedObservationId === null) return null;
  return insertIntent(tx, {
    projectId: input.projectId,
    source: "provider_observation",
    documentId: input.documentId,
    bindingId: input.bindingId,
    observationId: change.kind === "advance" ? change.observationId : null,
    excludedAttemptId: input.excludedAttemptId ?? null,
    dedupeKey:
      change.kind === "advance"
        ? `provider-observation:${change.observationId}`
        : `binding-cleared:${input.bindingId}:${change.clearedObservationId}`,
  });
}

/**
 * Run `fn` (the producer's whole transaction) and drain the intents it armed
 * once it returns. Nested inside another scope (the MCP mutation fence) this
 * is a passthrough and the outer scope drains after its own commit. When `fn`
 * throws, nothing is drained. A producer running on a transaction handle with
 * no outer scope leaves its rows to the scheduler.
 */
export async function withResultInputInvalidationDrain<T>(
  db: AppDb,
  fn: () => Promise<T>,
): Promise<T> {
  if (armedIntentIds.getStore() !== undefined) return fn();
  const armed: string[] = [];
  const value = await armedIntentIds.run(armed, fn);
  if (armed.length > 0 && "$client" in db) {
    try {
      await drainResultInputInvalidationIntents(db, { ids: armed });
    } catch (error) {
      // The rows are durable; the scheduler drains what this pass missed.
      console.error(
        `[result-input-invalidation] producer drain failed: ${sanitizeEffectDiagnostic(
          error instanceof Error ? error : String(error),
        )}`,
      );
    }
  }
  return value;
}

async function readSubmittedTasksIncludingDocument(
  db: AppDb,
  documentId: string,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ taskId: resultAttempts.taskId })
    .from(resultItems)
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultItems.attemptId))
    .where(and(eq(resultItems.documentId, documentId), eq(resultAttempts.state, "submitted")));
  return rows.map((row) => row.taskId);
}

async function readSubmittedTasksIncludingBinding(db: AppDb, bindingId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ taskId: resultAttempts.taskId })
    .from(resultItems)
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultItems.attemptId))
    .innerJoin(documentObservations, eq(documentObservations.id, resultItems.providerObservationId))
    .where(
      and(eq(documentObservations.bindingId, bindingId), eq(resultAttempts.state, "submitted")),
    );
  return rows.map((row) => row.taskId);
}

async function readIntentTasks(db: AppDb, row: IntentRow): Promise<string[]> {
  switch (row.source) {
    case "document_revision":
      return row.documentId === null ? [] : readSubmittedTasksIncludingDocument(db, row.documentId);
    case "provider_observation":
      return row.bindingId === null ? [] : readSubmittedTasksIncludingBinding(db, row.bindingId);
    case "action_receipt":
      return row.taskId === null ? [] : [row.taskId];
  }
}

/** Each task in its own task-first transaction, bounded by a lock timeout. */
async function invalidateIntentTask(
  db: AppDb,
  taskId: string,
  excludedAttemptId: string | null,
): Promise<void> {
  const postcommit: FrozenResultInvalidationPostcommitCollector = [];
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SET LOCAL lock_timeout = ${sql.raw(`'${String(RESULT_INPUT_INVALIDATION_LOCK_TIMEOUT_MS)}ms'`)}`,
    );
    await invalidateChangedFrozenResultInputs(tx, {
      taskId,
      ...(excludedAttemptId === null ? {} : { excludedAttemptId }),
      postcommit,
    });
  });
  await flushFrozenResultInvalidationPostcommit(db, postcommit);
}

export function invalidationIntentCandidatesQuery(
  db: AppDbOrTx,
  limit: number,
  ids: readonly string[] | undefined,
  now?: Date,
  lock = true,
) {
  const query = db
    .select()
    .from(resultInputInvalidationIntents)
    .where(
      and(
        isNull(resultInputInvalidationIntents.consumedAt),
        lte(resultInputInvalidationIntents.availableAt, now ?? dbNow()),
        or(
          isNull(resultInputInvalidationIntents.claimToken),
          sql`${resultInputInvalidationIntents.claimUntil} < ${now ? sql`${now}::timestamptz` : dbNow()}`,
        ),
        ids === undefined ? undefined : inArray(resultInputInvalidationIntents.id, [...ids]),
      ),
    )
    .orderBy(
      asc(resultInputInvalidationIntents.availableAt),
      asc(resultInputInvalidationIntents.id),
    )
    .limit(limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

async function claimIntents(
  db: AppDb,
  limit: number,
  ids: readonly string[] | undefined,
  now?: Date,
): Promise<IntentRow[]> {
  if (idleClaimProbe(db)) {
    const candidate = invalidationIntentCandidatesQuery(db, 1, ids, now, false);
    if (!(await readIdleCandidate(db, candidate, async () => (await candidate).length > 0)))
      return [];
  }
  return db.transaction(async (tx) => {
    const rows = await invalidationIntentCandidatesQuery(tx, limit, ids, now);
    if (rows.length === 0) return [];
    const claimed: IntentRow[] = [];
    for (const row of rows) {
      const [leased] = await tx
        .update(resultInputInvalidationIntents)
        .set({
          claimToken: ulid(),
          claimUntil: now
            ? new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000)
            : dbNowPlus(sql`interval '60 seconds'`),
        })
        .where(eq(resultInputInvalidationIntents.id, row.id))
        .returning();
      if (leased) claimed.push(leased);
    }
    return claimed;
  });
}

async function backOffIntent(
  db: AppDb,
  row: IntentRow,
  error: Error | string,
  taskCursor: string | null,
  now?: Date,
): Promise<void> {
  const attempts = row.attempts + 1;
  const delaySeconds = Math.min(2 ** Math.min(attempts, 9), MAX_BACKOFF_SECONDS);
  try {
    await db
      .update(resultInputInvalidationIntents)
      .set({
        attempts,
        lastError: sanitizeEffectDiagnostic(error),
        availableAt: now
          ? new Date(now.getTime() + delaySeconds * 1000)
          : dbNowPlus(sql`${delaySeconds} * interval '1 second'`),
        claimToken: null,
        claimUntil: null,
        taskCursor,
      })
      .where(
        and(
          eq(resultInputInvalidationIntents.id, row.id),
          eq(resultInputInvalidationIntents.claimToken, row.claimToken ?? ""),
        ),
      );
  } catch (backoffError) {
    // The claim lease still expires, so the row is retried either way.
    console.error(
      `[result-input-invalidation] backoff failed for ${row.id}: ${sanitizeEffectDiagnostic(
        backoffError instanceof Error ? backoffError : String(backoffError),
      )}`,
    );
  }
}

export interface ResultInputInvalidationDrainOutcome {
  claimed: number;
  /** Rows whose every task ran; marked consumed. */
  consumed: number;
  /** Rows left due for the next pass: a skipped locked task or tasks past the per-pass bound. */
  deferred: number;
  /** Rows that hit any other error; backed off. */
  failed: number;
}

function isLockNotAvailable(error: Error): boolean {
  return describeDbError(error)?.code === LOCK_NOT_AVAILABLE;
}

type IntentPassOutcome = "consumed" | "deferred" | "failed";

/**
 * Run at most `RESULT_INPUT_INVALIDATION_TASKS_PER_INTENT` of the intent's
 * tasks after its cursor, in id order. A task whose lock wait times out is
 * skipped and the rest of the bound still runs; the cursor stops before the
 * first skipped task, so the next pass retries it.
 */
async function runIntent(db: AppDb, row: IntentRow, now?: Date): Promise<IntentPassOutcome> {
  let cursor = row.taskCursor;
  let skipped: Error | null = null;
  try {
    const taskIds = [...new Set(await readIntentTasks(db, row))]
      .sort()
      .filter((taskId) => row.taskCursor === null || taskId > row.taskCursor);
    const batch = taskIds.slice(0, RESULT_INPUT_INVALIDATION_TASKS_PER_INTENT);
    for (const taskId of batch) {
      try {
        await invalidateIntentTask(db, taskId, row.excludedAttemptId);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (!isLockNotAvailable(failure)) throw failure;
        skipped ??= failure;
        continue;
      }
      if (skipped === null) cursor = taskId;
    }
    if (skipped !== null) {
      await backOffIntent(db, row, skipped, cursor, now);
      return "deferred";
    }
    if (taskIds.length > batch.length) {
      await db
        .update(resultInputInvalidationIntents)
        .set({
          availableAt: now ?? dbNow(),
          taskCursor: cursor,
          lastError: null,
          claimToken: null,
          claimUntil: null,
        })
        .where(
          and(
            eq(resultInputInvalidationIntents.id, row.id),
            eq(resultInputInvalidationIntents.claimToken, row.claimToken ?? ""),
          ),
        );
      return "deferred";
    }
    await db
      .update(resultInputInvalidationIntents)
      .set({
        consumedAt: now ?? dbNow(),
        lastError: null,
        taskCursor: cursor,
        claimToken: null,
        claimUntil: null,
      })
      .where(
        and(
          eq(resultInputInvalidationIntents.id, row.id),
          eq(resultInputInvalidationIntents.claimToken, row.claimToken ?? ""),
        ),
      );
    return "consumed";
  } catch (error) {
    await backOffIntent(
      db,
      row,
      error instanceof Error ? error : new Error(String(error)),
      cursor,
      now,
    );
    return "failed";
  }
}

/**
 * Claim at most `limit` due intents in (available_at, id) order and run them.
 * `ids` restricts the claim to rows a producer just armed. Each row runs a
 * bounded slice of its tasks (`runIntent`). A failing row backs off with
 * `min(2^attempts, 300)` seconds and never throws out of the batch. Every run
 * is idempotent: invalidation compares the current frozen inputs.
 */
export async function drainResultInputInvalidationIntents(
  db: AppDb,
  options: { limit?: number; ids?: readonly string[]; now?: Date } = {},
): Promise<ResultInputInvalidationDrainOutcome> {
  const outcome: ResultInputInvalidationDrainOutcome = {
    claimed: 0,
    consumed: 0,
    deferred: 0,
    failed: 0,
  };
  if (options.ids?.length === 0) return outcome;
  const claimed = await claimIntents(
    db,
    options.limit ?? RESULT_INPUT_INVALIDATION_DRAIN_LIMIT,
    options.ids,
    options.now,
  );
  outcome.claimed = claimed.length;
  for (const row of claimed) {
    outcome[await runIntent(db, row, options.now)] += 1;
  }
  return outcome;
}

export interface ClaimedResultInputInvalidation {
  intent: IntentRow;
  now?: Date;
}

export async function claimResultInputInvalidationIntents(
  db: AppDb,
  options: { limit: number; now?: Date },
): Promise<ClaimedResultInputInvalidation[]> {
  return (await claimIntents(db, options.limit, undefined, options.now)).map((intent) => ({
    intent,
    now: options.now,
  }));
}

export async function releaseUnstartedResultInputInvalidation(
  tx: Tx,
  { intent }: ClaimedResultInputInvalidation,
): Promise<void> {
  if (!intent.claimToken) return;
  await tx
    .update(resultInputInvalidationIntents)
    .set({ claimToken: null, claimUntil: null })
    .where(
      and(
        eq(resultInputInvalidationIntents.id, intent.id),
        eq(resultInputInvalidationIntents.claimToken, intent.claimToken),
        isNull(resultInputInvalidationIntents.consumedAt),
      ),
    );
  wakeDueWorkJobs(["result-input-invalidation"]);
}

export async function runClaimedResultInputInvalidationIntent(
  db: AppDb,
  claim: ClaimedResultInputInvalidation,
): Promise<void> {
  await runIntent(db, claim.intent, claim.now);
}
