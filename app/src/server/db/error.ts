import { DrizzleQueryError } from "drizzle-orm";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import { LifecyclePolicyBusyError } from "./lifecycle-policy-busy";
/* eslint-disable @typescript-eslint/no-restricted-types --
   This module introspects arbitrary thrown values (caught errors and their
   `.cause` chain) whose shape is genuinely unknown until narrowed below. */
// Shared extraction of the underlying Postgres/PGlite cause from a thrown DB
// error. Drizzle wraps every failing statement in a `DrizzleQueryError` whose
// `message` is just `Failed query: <sql>` and whose **`cause`** carries the real
// driver error (pg `DatabaseError` or PGlite error) with the diagnostic fields
// (`code`, `detail`, `constraint`, `table`, …). Logging only the wrapper hides
// the actual reason (deadlock / serialization / FK / connection), so both the
// telemetry helpers and the transaction-retry helper walk the `cause` chain via
// `describeDbError` to recover those fields.

/** Diagnostic fields lifted off a pg/PGlite driver error. */
export interface DbErrorCause {
  message?: string;
  /** Postgres SQLSTATE (e.g. `40P01` deadlock, `40001` serialization, `23503` FK). */
  code?: string;
  detail?: string;
  constraint?: string;
  table?: string;
  schema?: string;
  routine?: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Walk the `cause` chain (up to a few levels — drizzle wraps once, but be
 * defensive) and return the first node that looks like a pg/PGlite driver
 * error. "Looks like" = carries any of the diagnostic fields a driver attaches
 * (`code`/`detail`/`constraint`/`table`/`routine`/`severity`). Returns `null`
 * when no DB cause is present (e.g. a plain application error).
 */
export function describeDbError(err: unknown): DbErrorCause | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur != null; depth++) {
    const o = asRecord(cur);
    if (!o) break;
    const code = str(o.code);
    const looksLikeDbError =
      code !== undefined ||
      str(o.detail) !== undefined ||
      str(o.constraint) !== undefined ||
      str(o.table) !== undefined ||
      str(o.routine) !== undefined ||
      str(o.severity) !== undefined;
    if (looksLikeDbError) {
      return {
        message: str(o.message),
        code,
        detail: str(o.detail),
        constraint: str(o.constraint),
        table: str(o.table),
        schema: str(o.schema),
        routine: str(o.routine),
      };
    }
    cur = o.cause;
  }
  return null;
}

/**
 * SQLSTATE classes: a digit then a digit or letter (`40`, `0A`, `3D`), or F0,
 * HV, P0, XX. Node codes such as `EPIPE` fail the class check.
 */
const SQLSTATE = /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;

/**
 * `<driver message> (SQLSTATE <code>)`, then `. Hint: <hint>` when the server
 * sent one, for the first SQLSTATE-coded node of the cause chain, e.g.
 * `deadlock detected (SQLSTATE 40P01)`. Drizzle's wrapper (statement and bind
 * values) and coded wrappers above it are skipped, `detail`/`where` are never
 * read, and class 22 (data exception) messages, which quote the offending
 * input, become `data exception`. Other primary messages are printed as sent
 * and can still quote input (e.g. a 42601 tsquery syntax error), so this is
 * no redaction guarantee for statements over secret values. Undefined for any
 * other error, so callers keep their own text.
 */
export function dbErrorSummary(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 8 && cur != null; depth++) {
    const o = asRecord(cur);
    if (!o) break;
    if (typeof o.code === "string" && SQLSTATE.test(o.code)) {
      const message = o.code.startsWith("22") ? "data exception" : str(o.message);
      if (message === undefined) return undefined;
      const hint = str(o.hint);
      return `${message} (SQLSTATE ${o.code})${hint === undefined ? "" : `. Hint: ${hint}`}`;
    }
    cur = o.cause;
  }
  return undefined;
}

/**
 * Span/log attribute bag for a DB cause (only defined fields, `db.error.*`
 * prefixed). Empty object when `cause` is null — safe to spread unconditionally.
 */
export function dbErrorAttributes(cause: DbErrorCause | null): Record<string, string> {
  if (!cause) return {};
  const attrs: Record<string, string> = {};
  if (cause.code !== undefined) attrs["db.error.code"] = cause.code;
  if (cause.message !== undefined) attrs["db.error.message"] = cause.message;
  if (cause.detail !== undefined) attrs["db.error.detail"] = cause.detail;
  if (cause.constraint !== undefined) attrs["db.error.constraint"] = cause.constraint;
  if (cause.table !== undefined) attrs["db.error.table"] = cause.table;
  if (cause.schema !== undefined) attrs["db.error.schema"] = cause.schema;
  if (cause.routine !== undefined) attrs["db.error.routine"] = cause.routine;
  return attrs;
}

/** Human-readable one-line summary of a DB cause, for appending to log lines. */
export function formatDbErrorCause(cause: DbErrorCause | null): string | null {
  if (!cause) return null;
  const parts: string[] = [];
  if (cause.code !== undefined) parts.push(`code=${cause.code}`);
  if (cause.message !== undefined) parts.push(`message=${cause.message}`);
  if (cause.detail !== undefined) parts.push(`detail=${cause.detail}`);
  if (cause.constraint !== undefined) parts.push(`constraint=${cause.constraint}`);
  if (cause.table !== undefined) parts.push(`table=${cause.table}`);
  if (cause.schema !== undefined) parts.push(`schema=${cause.schema}`);
  if (cause.routine !== undefined) parts.push(`routine=${cause.routine}`);
  return parts.length > 0 ? `pg cause: ${parts.join("; ")}` : null;
}

/**
 * The ` — pg cause: …` tail to splice into a console line, or `""` when the
 * error carries no driver cause. Catch sites that log an error object print
 * only drizzle's `Failed query:` wrapper without this, which leaves a deadlock
 * and a dropped connection looking identical in the logs.
 */
export function dbCauseSuffix(err: unknown): string {
  const line = formatDbErrorCause(describeDbError(err));
  return line === null ? "" : ` — ${line}`;
}

/**
 * Log text for an error whose cause chain holds a failed statement: the error
 * name and its pg cause. Drizzle's wrapper message (and any error object that
 * prints it) carries the statement's bind values, which can be secrets.
 * Undefined when the chain holds no drizzle wrapper and no SQLSTATE-coded
 * driver error, so callers keep logging the raw error with its stack.
 */
export function dbErrorLogText(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 8 && cur != null; depth++) {
    const o = asRecord(cur);
    if (!o) break;
    // Describe only below the wrapper: a coded application error above it
    // (e.g. a TRPCError) inherits the wrapper's message, bind values included.
    const wrapper = cur instanceof DrizzleQueryError || o.name === "DrizzleQueryError";
    if (wrapper || (typeof o.code === "string" && SQLSTATE.test(o.code))) {
      const name = err instanceof Error ? err.name : "Error";
      return `${name}${dbCauseSuffix(wrapper ? o.cause : cur)}`;
    }
    cur = o.cause;
  }
  return undefined;
}

/** Postgres SQLSTATEs worth retrying a transaction on (transient conflicts). */
export const RETRYABLE_DB_ERROR_CODES: ReadonlySet<string> = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
  "23503", // foreign_key_violation (cascade-delete vs concurrent insert race)
]);

/**
 * Whether an error is a transient DB conflict that a fresh-transaction retry can resolve.
 *
 * `extraCodes` widens the set for ONE caller. `55P03` (`lock_not_available`) is
 * the reason it exists: the chunk-neighbor graph rebuild and project deletion
 * (`runProjectDeletionTransaction`) take row locks with `NOWAIT`, so losing a
 * lock is their normal "someone else is writing, come back" signal. It is not
 * that for anyone else — a `NOWAIT` or `lock_timeout`
 * abort elsewhere means the statement gave up, and retrying it blindly would
 * hide that. Hence opt-in per call site rather than another entry in the set.
 */
export function isRetryableDbError(err: unknown, extraCodes?: ReadonlySet<string>): boolean {
  if (err instanceof LifecyclePolicyBusyError || err instanceof ExternalCauseBusyError) return true;
  const cause = describeDbError(err);
  if (cause?.code === undefined) return false;
  return RETRYABLE_DB_ERROR_CODES.has(cause.code) || (extraCodes?.has(cause.code) ?? false);
}

/** Attach the innermost explicit acquisition site; never infer locks from SQL text. */
export async function withLockSite<T>(site: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && describeDbError(error)?.code === "55P03" && !lockSite(error))
      Object.defineProperty(error, "lockSite", { value: site, configurable: true });
    throw error;
  }
}
function lockSite(error: unknown): string | undefined {
  let current = asRecord(error);
  let fallback: string | undefined;
  for (let depth = 0; current && depth < 8; depth++) {
    if (typeof current.lockSite === "string") return current.lockSite;
    if (typeof current.site === "string") fallback ??= current.site;
    current = asRecord(current.cause);
  }
  return fallback;
}
export function lockContentionSite(error: Error, operation: string): string {
  return lockSite(error) ?? operation;
}
export function describeLockContention(error: Error, operation: string): string {
  return `lock contention at ${lockContentionSite(error, operation)}${dbCauseSuffix(error)}`;
}
