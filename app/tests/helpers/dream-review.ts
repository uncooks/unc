import { setRuntimeStateStream } from "./runtime-fixtures";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, runtimes, tasks, type AgentState } from "@/server/db/schema";
import { fireNudgesBeforeRest, type DormancySweepDeps } from "@/server/engine/dormancy";
import { scaffoldTask } from "./fixtures";
import { seedAgentLifecycleProjection } from "./lifecycle";
import { seedSubmittedResultV2 } from "./result-fixtures";
import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import { TEST_CONNECTION_ID, TEST_SPAWN_INCARNATION_ID, TEST_STREAM_EPOCH } from "./runtime-signal";

export async function seedDreamReview(
  db: AppDb,
  options: {
    runtimeConnected?: boolean;
    workerState?: AgentState;
    /** Runs before the Result is submitted, e.g. to create a child the Result already covers. */
    beforeResult?: (fixture: Awaited<ReturnType<typeof scaffoldTask>>) => Promise<void>;
  } = {},
) {
  const fixture = await scaffoldTask(db, {
    withWorker: options.workerState !== undefined,
    ...(options.workerState === undefined ? {} : { workerState: options.workerState }),
    coordinatorState: "idle",
    withoutLifecycle: true,
  });
  const runtime = await createTestRuntime(db, { accountId: fixture.accountId });
  await db
    .update(runtimes)
    .set({
      status: options.runtimeConnected === false ? "disconnected" : "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  await setRuntimeStateStream(db, runtime.runtimeId, { epoch: TEST_STREAM_EPOCH });
  if (options.runtimeConnected !== false) {
    await connectTestRuntime(db, runtime.runtimeId, {
      session: {
        runtimeId: runtime.runtimeId,
        connectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: 0,
      },
    });
  }
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, fixture.taskId));
  await db
    .update(agents)
    .set({ runtimeId: runtime.runtimeId, pid: 4400, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.id, fixture.coordinator.id));
  await seedAgentLifecycleProjection(db, fixture.coordinator.id);
  await options.beforeResult?.(fixture);
  const result = await seedSubmittedResultV2(db, fixture.taskId);
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
  if (!coordinator) throw new Error("missing coordinator");
  return { ...fixture, ...runtime, ...result, coordinator };
}

export function dreamDormancyDeps(
  now: () => Date,
  sendDreamPrompt: DormancySweepDeps["sendDreamPrompt"],
): DormancySweepDeps {
  return {
    now,
    ttlMs: 10 * 60 * 1000,
    dreamTimeoutMs: 5 * 60 * 1000,
    maxDreamsPerPass: 1,
    isRuntimeConnected: () => true,
    sendDreamPrompt,
    hasOpenExternalQuestion: () => Promise.resolve(false),
    nudgeBeforeRest: fireNudgesBeforeRest,
    drain: () => Promise.resolve(false),
  };
}
