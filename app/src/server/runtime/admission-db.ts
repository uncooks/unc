import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import type { AppDb } from "@/server/db/client";
import { appRelations } from "@/server/db/schema";
import { describeDbError } from "@/server/db/error";
import type { RuntimeSignalContext } from "./connection";
import type { AppDbOrTx } from "./session-authority";
import { recordRejection, recordSpanError, tracer } from "@/server/tracing";
import { withExpectedLockContention } from "@/server/tracing/expected-contention";

export class AdmissionBudgetExpiredError extends Error {
  /**
   * `true` when the caller went away (socket invalidated, request aborted) with
   * time left; `false` when the deadline or a pool checkout ran out. Callers see
   * the same `admission_failed` either way; only telemetry tells them apart.
   */
  readonly cancelled: boolean;
  constructor(cancelled = false) {
    super("admission_failed");
    this.cancelled = cancelled;
  }
}

/**
 * A fresh transaction per attempt; checkout and SQL share the socket's deadline.
 * The `runtime.admission` span is ERROR only for budget exhaustion. A cancelled
 * caller is a rejection, and any other error propagates with the span untouched:
 * the caller classifies its own refusals and failures. 55P03 query spans inside
 * `run` are expected contention (`server/tracing/expected-contention.ts`).
 */
export async function withAdmissionTransaction<T>(
  db: AppDb,
  ctx: Pick<RuntimeSignalContext, "admissionDeadline" | "isSocketValid">,
  run: (tx: AppDbOrTx) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan("runtime.admission", async (span) => {
    let attempts = 0;
    try {
      return await admissionAttempts(db, ctx, run, () => attempts++);
    } catch (error) {
      if (error instanceof AdmissionBudgetExpiredError) {
        if (error.cancelled) recordRejection(span, "admission_cancelled");
        else recordSpanError(span, error);
      }
      throw error;
    } finally {
      span.setAttribute("admission.attempts", attempts);
      span.end();
    }
  });
}

async function admissionAttempts<T>(
  db: AppDb,
  ctx: Pick<RuntimeSignalContext, "admissionDeadline" | "isSocketValid">,
  run: (tx: AppDbOrTx) => Promise<T>,
  onAttempt: () => void,
): Promise<T> {
  const deadline = ctx.admissionDeadline ?? performance.now() + 10_000;
  const remaining = () => Math.floor(deadline - performance.now());
  // The deadline is checked first: an expired budget is exhaustion even when the caller left too.
  const budgetExpiry = () => {
    if (remaining() <= 0) return new AdmissionBudgetExpiredError();
    if (ctx.isSocketValid?.() === false) return new AdmissionBudgetExpiredError(true);
    return null;
  };
  for (;;) {
    const expiry = budgetExpiry();
    if (expiry) throw expiry;
    onAttempt();
    let client: PoolClient | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Mutated by the deadline timer; an object keeps narrowing from treating it as constant.
    const session = { expired: false };
    try {
      let owner = db;
      if (db.$client instanceof Pool) {
        const pool = db.$client;
        const checkout = pool.connect();
        // Release a late checkout instead of leaking it after our budget expires.
        client = await new Promise<PoolClient>((resolve, reject) => {
          let timedOut = false;
          const timeout = setTimeout(
            () => {
              timedOut = true;
              reject(new AdmissionBudgetExpiredError());
            },
            Math.min(3000, remaining()),
          );
          checkout.then(
            (acquired) => {
              clearTimeout(timeout);
              if (timedOut) acquired.release();
              else resolve(acquired);
            },
            (error: Error) => {
              clearTimeout(timeout);
              reject(error);
            },
          );
        });
        const checkedOut = client;
        timer = setTimeout(
          () => {
            session.expired = true;
            // Terminating the session cancels blocked SQL, including BEGIN/COMMIT.
            void checkedOut.end().catch(() => undefined);
          },
          Math.max(1, remaining()),
        );
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- checked-out pg connection implements the same DB read interface
        const checkedOutDb = drizzle({ client, relations: appRelations }) as unknown as AppDb;
        owner = withDispatchCollection(checkedOutDb);
      }
      return await owner.transaction(async (tx) => {
        const budget = remaining();
        if (budget <= 0) throw new AdmissionBudgetExpiredError();
        await tx.execute(sql`SELECT set_config('statement_timeout', ${`${budget}ms`}, true),
          set_config('lock_timeout', ${`${Math.min(budget, 2000)}ms`}, true)`);
        const result = await withExpectedLockContention(() => run(tx));
        const expiry = budgetExpiry();
        if (expiry) throw expiry;
        return result;
      });
    } catch (error) {
      // The budget timer may end the session a millisecond before `remaining()` reaches zero.
      if (session.expired || remaining() <= 0) throw new AdmissionBudgetExpiredError();
      if (describeDbError(error)?.code !== "55P03") throw error;
    } finally {
      if (timer) clearTimeout(timer);
      client?.release(session.expired);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(0, remaining()))));
  }
}
