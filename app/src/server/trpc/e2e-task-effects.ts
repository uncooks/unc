import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, notInArray } from "drizzle-orm";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import { taskEffects } from "@/server/db/schema";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";

interface DispatchTaskEffectsInput {
  taskId: string;
  kinds: readonly TaskEffectKind[];
  limit: number;
  observe?: boolean;
  timeoutMs?: number;
}

interface DispatchTaskEffectsWait {
  timeoutMs?: number;
  now?: () => number;
  wait?: () => Promise<void>;
}

const effectObservation = {
  id: taskEffects.id,
  kind: taskEffects.effectKind,
  originKey: taskEffects.originKey,
  target: taskEffects.target,
  state: taskEffects.state,
  attemptState: taskEffects.attemptState,
  resultPublishStage: taskEffects.resultPublishStage,
  retryAttempts: taskEffects.retryAttempts,
  attempts: taskEffects.attempts,
  availableAt: taskEffects.availableAt,
  retryNotBefore: taskEffects.retryNotBefore,
  lastError: taskEffects.lastError,
  leaseToken: taskEffects.leaseToken,
  leaseExpiresAt: taskEffects.leaseExpiresAt,
};

/** Dispatch due effects and wait alongside scheduler-owned attempts without taking live leases. */
export async function dispatchTaskEffectsAndWait(
  db: AppDb,
  input: DispatchTaskEffectsInput,
  options: DispatchTaskEffectsWait = {},
) {
  if (input.observe) {
    return db
      .select(effectObservation)
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, input.taskId), inArray(taskEffects.effectKind, input.kinds)),
      )
      .orderBy(desc(taskEffects.id))
      .limit(input.limit);
  }
  const now = options.now ?? Date.now;
  const deadline = now() + (input.timeoutMs ?? options.timeoutMs ?? 30_000);
  const wait = options.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  const observedIds: string[] = [];
  for (;;) {
    if (observedIds.length < input.limit) {
      const matching = await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            inArray(taskEffects.effectKind, input.kinds),
            observedIds.length ? notInArray(taskEffects.id, observedIds) : undefined,
          ),
        )
        .orderBy(desc(taskEffects.id))
        .limit(input.limit - observedIds.length);
      observedIds.push(...matching.map((effect) => effect.id));
    }
    if (observedIds.length === 0) return [];
    await runEffectSweep(db, {
      effectIds: observedIds,
      kinds: input.kinds,
      limit: observedIds.length,
    });
    const effects = await db
      .select(effectObservation)
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, input.taskId), inArray(taskEffects.id, observedIds)))
      .orderBy(asc(taskEffects.id));
    // Future-due pending effects remain unfinished. Each sweep applies greatest(availableAt,
    // retryNotBefore), so polling resumes dispatch when the persisted retry gate opens.
    const unfinished = effects.filter(
      (effect) => effect.state === "pending" || effect.state === "leased",
    );
    if (unfinished.length === 0) {
      if (observedIds.length < input.limit) {
        const [newEffect] = await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              inArray(taskEffects.effectKind, input.kinds),
              notInArray(taskEffects.id, observedIds),
            ),
          )
          .limit(1);
        if (newEffect) continue;
      }
      return effects;
    }
    if (now() >= deadline) {
      throw new TRPCError({
        code: "TIMEOUT",
        message: `Task effects did not settle: ${unfinished
          .map(
            (effect) =>
              `${effect.id} ${effect.kind} state=${effect.state} attempt=${effect.attemptState} lastError=${effect.lastError ?? "none"}`,
          )
          .join("; ")}`,
      });
    }
    await wait();
  }
}
