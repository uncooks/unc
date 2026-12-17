import { restartDeferral, restarting, settleResponse } from "@/server/git/forge-recovery";
import { externalMutationTransaction } from "./mutation-fence";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  externalCauseGate,
  withExternalCause,
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCause,
  ExternalAdmissionSupersededError,
  type ExternalGateOptions,
} from "./cause";
import {
  acquireExternalAdmission,
  invalidateExternalAdmission,
  type ExternalAttemptCache,
  type ExternalAttemptIdentity,
} from "./attempt-cache";
import type { ExternalAdmission, ExternalCauseKey } from "./types";
import type { ExternalSqlKeyProjection } from "./predicates";

export type ExternalAttemptOptions<T> = ExternalGateOptions & {
  db: AppDbOrTx;
  cache?: ExternalAttemptCache;
  identity?: ExternalAttemptIdentity;
  run(admission: ExternalAdmission): Promise<T>;
} & (
    | { key: ExternalCauseKey; projection?: never }
    | { key?: never; projection: ExternalSqlKeyProjection }
  );

/** Caller-owned authority and lease checks remain at the final physical/business boundary. */
export async function withExternalAttempt<T>(options: ExternalAttemptOptions<T>): Promise<T> {
  if (!("$client" in options.db))
    throw new Error("External attempts require a root database handle");
  return runExternalAttempt(options);
}

/**
 * Idempotent provider reads may inherit an existing owner transaction (including MCP reads).
 * Nested settlement propagates conflicts; only the caller can roll back/retry its whole owner.
 * Mutating provider operations must use the root-only withExternalAttempt entry point.
 */
export function withExternalReadAttempt<T>(options: ExternalAttemptOptions<T>): Promise<T> {
  return runExternalAttempt(options);
}

async function runExternalAttempt<T>(options: ExternalAttemptOptions<T>): Promise<T> {
  const accountFor: typeof externalMutationTransaction = (db, run, recover) =>
    restarting() && "$client" in db
      ? settleResponse(db, run)
      : externalMutationTransaction(db, run, recover);
  const source = options.key ?? options.projection;
  const load = () => externalCauseGate(options.db, source, options);
  const admission =
    options.cache && options.identity
      ? await acquireExternalAdmission(options.cache, options.identity, load)
      : await load();
  let value: T;
  try {
    value = await withExternalCause(admission, () => options.run(admission));
  } catch (error) {
    if (restartDeferral(error) || error instanceof ExternalAdmissionSupersededError) throw error;
    if (error instanceof Error) {
      await accountFor(
        options.db,
        async (tx) => {
          await options.slow?.lockOwner(tx, admission);
          const report = externalFailureReport(admission, error);
          const recorded = await recordExternalFailure(tx, report, {
            now: options.now,
            firstFailedAt:
              admission.rowFirstFailedAt ??
              (options.firstFailedAt instanceof Date ? options.firstFailedAt : null),
            owner: options.owner,
          });
          if (!recorded && ["access", "transient"].includes(report.failure.disposition))
            throw new ExternalAdmissionSupersededError("credential");
        },
        () => Promise.resolve([admission.key.accountId]),
      );
      invalidateExternalAdmission(admission);
    }
    throw error;
  }
  if (admission.observedFailure) {
    await accountFor(
      options.db,
      async (tx) => {
        await options.slow?.lockOwner(tx, admission);
        await clearExternalFailureCause(tx, admission, options.now);
      },
      () => Promise.resolve([admission.key.accountId]),
    );
    invalidateExternalAdmission(admission);
  }
  return value;
}
