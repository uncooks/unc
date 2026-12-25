import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, notInArray } from "drizzle-orm";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import { agentDataRemovals, agents, taskEffects } from "@/server/db/schema";
import { requestDispatch } from "@/server/scheduler/wakeups";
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

const AGENT_DATA_REMOVAL_WAIT_MS = 30_000;
const AGENT_DATA_REMOVAL_POLL_MS = 100;

export async function readTaskAgentDataRemovals(db: AppDb, taskId: string) {
  const rows = await db
    .select({ removal: agentDataRemovals })
    .from(agents)
    .innerJoin(agentDataRemovals, eq(agentDataRemovals.agentId, agents.id))
    .where(eq(agents.taskId, taskId))
    .orderBy(asc(agents.id), asc(agentDataRemovals.runtimeId));
  return rows.map(({ removal }) => removal);
}

/** Wake the real service worker and observe its durable receipts. */
export async function settleTaskAgentDataRemovalsAndWait(
  db: AppDb,
  input: { taskId: string; observe?: boolean; timeoutMs?: number },
  options: { now?: () => number; wait?: (delayMs: number) => Promise<void> } = {},
) {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (input.timeoutMs ?? AGENT_DATA_REMOVAL_WAIT_MS);
  let rows = await readTaskAgentDataRemovals(db, input.taskId);
  if (!input.observe && rows.length && now() < deadline) {
    await requestDispatch(
      db,
      rows.map((row) => row.runtimeId),
      { lane: "service" },
    );
    for (;;) {
      const timeLeft = deadline - now();
      if (timeLeft > 0) await wait(Math.min(AGENT_DATA_REMOVAL_POLL_MS, timeLeft));
      rows = await readTaskAgentDataRemovals(db, input.taskId);
      if (!rows.length || now() >= deadline) break;
    }
  }
  return {
    remaining: rows.map(
      ({ agentId, runtimeId, scope, createdAt, retryAt, attemptedAt, lastError }) => ({
        agentId,
        runtimeId,
        scope,
        createdAt,
        retryAt,
        attemptedAt,
        lastError,
      }),
    ),
  };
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
