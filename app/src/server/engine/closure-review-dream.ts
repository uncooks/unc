import { initiateCoordinatorDreaming } from "./lifecycle";
import { requestPendingInputDrain } from "./delivery";
import { retractUndeliveredGoalieDreams } from "./dream-input";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { pendingAgentInputs, taskEffects } from "@/server/db/schema";
import { dbNowPlus } from "@/server/db/sql-clock";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { getCoordinatorAgentForTask } from "./coordinator";
import { publicAgentState } from "./idle-agent-rest";
import { coordinatorReviewDreamOwed } from "./results/assessment-safety";
import { readTaskLifecycleState } from "./task-lifecycle-state";

function positiveEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  console.warn(
    `[closure-review-dream] ${name}=${raw} is not a positive integer, falling back to default ${String(fallback)}.`,
  );
  return fallback;
}

/** How long a closed task's coordinator teardown waits for its review dream. */
export const CLOSURE_REVIEW_DREAM_HOLD_MS = positiveEnvInt(
  "CLOSURE_REVIEW_DREAM_HOLD_MS",
  15 * 60 * 1000,
);

function payloadFlag(payload: TaskEffectRow["payload"], key: string): boolean {
  if (typeof payload !== "object" || payload === null || !(key in payload)) return false;
  return payload[key as keyof typeof payload] === true;
}

/**
 * Hold a successfully closed task's coordinator teardown until the coordinator
 * has run its review dream.
 *
 * A member can accept a Result before the coordinator dreamed. The task closes
 * at once, and this keeps the coordinator alive for the review: it starts the
 * dream when the coordinator is idle, sends a dream prompt the closure kept,
 * and otherwise waits for the dream or turn in flight. Returns null when the
 * teardown may proceed. That covers a dead or resting coordinator, a review
 * already done or not owed, a delete, and the hold deadline.
 */
export async function holdTeardownForClosureReviewDream(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult | null> {
  if (
    payloadFlag(effect.payload, "purgeSessions") ||
    payloadFlag(effect.payload, "deleteAllUploads")
  )
    return null;
  const agentId = Number(effect.target);
  if (!Number.isSafeInteger(agentId) || agentId <= 0) return null;
  const [current] = await db
    .select({ createdAt: taskEffects.createdAt })
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id));
  if (
    !current ||
    !(await holdClosureReviewDream(db, {
      agentId,
      taskId: effect.taskId,
      createdAt: current.createdAt,
    }))
  )
    return null;

  const [saved] = await rearmEffect(db, effect.id, {
    availableAt: dbNowPlus(sql`interval '10 seconds'`),
    predicate: and(
      eq(taskEffects.state, "leased"),
      eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
    ),
    changes: {
      attempts: 0,
      attemptState: null,
      dispatchedAt: null,
      lastError: "waiting for the coordinator review dream",
    },
  });
  return saved ? { outcome: "retry_scheduled" } : { outcome: "lost_lease" };
}

export async function holdClosureReviewDream(
  db: AppDb,
  input: { taskId: string; agentId: number; createdAt: Date; runtimeId?: string; now?: Date },
): Promise<boolean> {
  const clock = input.now ? sql`${input.now}::timestamptz` : sql`clock_timestamp()`;
  const { rows } = await db.execute<{ due: boolean }>(sql`
    SELECT ${input.createdAt}::timestamptz + make_interval(secs => ${CLOSURE_REVIEW_DREAM_HOLD_MS / 1000}) <= ${clock} AS due
  `);
  if (rows[0]?.due !== false) return false;
  await retractUndeliveredGoalieDreams(db, input.taskId);
  const state = await readTaskLifecycleState(db, input.taskId);
  if (state?.phase !== "closed" || state.outcome !== "success") return false;
  const coordinator = await getCoordinatorAgentForTask(db, input.taskId);
  if (coordinator?.id !== input.agentId) return false;
  const agentState = publicAgentState(coordinator);
  if (
    coordinator.pid === null ||
    agentState === "unknown" ||
    agentState === "errored" ||
    coordinator.runtimeId === null ||
    (input.runtimeId !== undefined && coordinator.runtimeId !== input.runtimeId) ||
    !(await isRuntimeConnectedDb(db, coordinator.runtimeId))
  ) {
    return false;
  }
  if (!(await coordinatorReviewDreamOwed(db, input.taskId, coordinator.id))) return false;
  if (coordinator.dreamingRequestedAt === null) {
    if (agentState === "idle") {
      await initiateCoordinatorDreaming(db, coordinator, {
        notAfter: new Date(input.createdAt.getTime() + CLOSURE_REVIEW_DREAM_HOLD_MS),
      }).catch((error) => {
        console.warn(`[closure-review-dream] start dream, task ${input.taskId}:`, error);
      });
    }
  } else {
    // A dream claimed before closure keeps its prompt row, rebound to the
    // closed state. Nothing else drains a closed task's inputs.
    const [unsent] = await db
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, coordinator.id),
          eq(pendingAgentInputs.kind, "memory_review"),
          isNull(pendingAgentInputs.deliveryAttemptId),
        ),
      )
      .limit(1);
    if (unsent) {
      await requestPendingInputDrain(db, coordinator.id, { kind: "ensure" }).catch((error) => {
        console.warn(`[closure-review-dream] send dream, task ${input.taskId}:`, error);
      });
    }
  }

  return true;
}
