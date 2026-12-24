import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { z } from "zod";
import { schedulerAdmissionRoots } from "./admission-roots";

export const schedulerAdmissionSchema = z.object({
  runtimeId: z.string(),
  lane: z.enum(["normal", "service"]).default("normal"),
  leaseToken: z.string(),
  connectionId: z.string(),
  activeConnectionSeq: z.number().int(),
  targetRuntimeIds: z.array(z.string()),
});
export type SchedulerAdmissionWitness = z.infer<typeof schedulerAdmissionSchema>;

export interface SchedulerAdmissionHooks {
  witness?: SchedulerAdmissionWitness;
  /** Gate entry only; an already-open transaction can settle. */
  signal?: AbortSignal;
  prelock?: (tx: AppDbOrTx) => Promise<void>;
  beforeCommit?: (tx: AppDbOrTx) => Promise<void>;
  /**
   * The admission clock. After `prelock` it is no earlier than this transaction's
   * database clock, so time-sensitive admission reads it inside the transaction
   * rather than a timestamp taken before the stage's earlier I/O.
   */
  clock?: () => Date;
}

/** Background effects use their durable owner fences after the scheduler pass ends. */
export function withoutSchedulerAdmission(db: AppDb): AppDb {
  return schedulerAdmissionRoots.get(db) ?? db;
}

/** Wrap root admission transactions while retaining the database driver's methods. */
export function withSchedulerAdmission(db: AppDb, hooks?: SchedulerAdmissionHooks): AppDb {
  if (!hooks) return db;
  const admitted = new Proxy(db, {
    get(target, property, receiver) {
      if (property === "transaction") {
        const transaction = async <T>(
          callback: (tx: AppDbOrTx) => Promise<T>,
          config?: Parameters<AppDb["transaction"]>[1],
        ) => {
          hooks.signal?.throwIfAborted();
          return target.transaction(async (tx) => {
            await hooks.prelock?.(tx);
            const result = await callback(tx);
            await hooks.beforeCommit?.(tx);
            return result;
          }, config);
        };
        return transaction;
      }
      const value = Reflect.get(target, property, receiver) as object;
      return typeof value === "function" ? (value.bind(target) as object) : value;
    },
  });
  schedulerAdmissionRoots.set(admitted, withoutSchedulerAdmission(db));
  return admitted;
}
