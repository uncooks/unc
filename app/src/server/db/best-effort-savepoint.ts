import { DrizzleQueryError } from "drizzle-orm";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";
import type { Tx } from "@/server/task-state/tx";
import { dbErrorLogText, describeDbError, isRetryableDbError } from "./error";

const receiptLockTimeout = new Set(["55P03"]);
const connectionErrorCodes = /^(?:ECONN.*|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|EAI_AGAIN)$/;
const postgresSessionErrorCodes = /^(?:08|25|28|3B|57P0)/;
const sqlState = /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;

function mustPropagate(error: Error): boolean {
  let cause = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (cause instanceof SessionSupersededError || isRetryableDbError(cause, receiptLockTimeout))
      return true;
    const code = describeDbError(cause)?.code;
    if (code && (postgresSessionErrorCodes.test(code) || connectionErrorCodes.test(code)))
      return true;
    // A driver can fail without a SQLSTATE (e.g. a dropped socket or a client
    // read deadline). Only a classified server rejection is eligible here.
    if (
      (cause instanceof DrizzleQueryError || cause.name === "DrizzleQueryError") &&
      (code === undefined || !sqlState.test(code))
    )
      return true;
    if (!(cause.cause instanceof Error)) break;
    cause = cause.cause;
  }
  return false;
}

/**
 * Isolate optional DB-only work on the app's collecting transaction. Use only
 * the child writer and its rollback-aware collectors within the callback.
 */
export async function bestEffortInSavepoint<T>(
  tx: Tx,
  label: string,
  fn: (sp: Tx) => Promise<T>,
  opts: { isExpected: (error: Error) => boolean },
): Promise<{ ok: true; value: T } | { ok: false }> {
  const failure: { sentinel?: Error } = {};
  try {
    const value = await tx.transaction(async (sp) => {
      try {
        return await fn(sp);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        const sentinel = new Error("Optional savepoint callback failed", { cause: error });
        failure.sentinel = sentinel;
        throw sentinel;
      }
    });
    return { ok: true, value };
  } catch (error) {
    // The driver only returns this exact sentinel after rolling back the child.
    // A SAVEPOINT, RELEASE, or ROLLBACK failure is a separate rejection.
    const sentinel = failure.sentinel;
    if (sentinel === undefined || error !== sentinel) throw error;
    const original = sentinel.cause;
    if (!(original instanceof Error) || mustPropagate(original) || !opts.isExpected(original))
      throw original;
    console.warn(`[best-effort] ${label}`, dbErrorLogText(original) ?? original);
    return { ok: false };
  }
}
