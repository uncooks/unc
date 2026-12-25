import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { and, asc, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { setTestDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import {
  agents,
  appRelations,
  resultInputInvalidationIntents,
  runtimes,
  tasks,
} from "@/server/db/schema";
import * as intents from "@/server/engine/results/input-invalidation-intents";
import {
  drainResultInputInvalidationIntents,
  RESULT_INPUT_INVALIDATION_DRAIN_LIMIT,
} from "@/server/engine/results/input-invalidation-intents";
import * as invalidation from "@/server/engine/results/invalidation";
import { runDueWorkJobBatch } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestDb,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("Result input invalidation drain off the dispatch path", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let schedulerPool: Pool;
  let schedulerDb: PostgresTestDb;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "result-input-invalidation-drain",
      schema: { kind: "app" },
    });
    seed = await env.session("intent seeder");
    holder = await env.session("task lock holder");
    // The production pool has many connections; the tick and the drain pass
    // must not queue behind each other on a single test connection.
    schedulerPool = env.pool(4);
    schedulerDb = drizzle({ client: schedulerPool, relations: appRelations });
    setTestDb(schedulerDb);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  it("starts a task canonically while registered invalidation work remains held", async () => {
    await mockFixtureGitProbe();
    const fixture = await scaffoldTask(seed.db, {
      freezeGitExecution: true,
      withWorker: false,
      taskStatus: "created",
      coordinatorState: "unknown",
      taskSlug: "dispatch-during-invalidation",
    });
    const runtimeId = `runtime-${ulid()}`;
    const now = new Date();
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      name: "invalidation dispatch runtime",
      apiKeyHash: "9".repeat(64),
      status: "connected",
      connectionLeaseAt: now,
      activeConnectionId: "invalidation-dispatch",
      activeConnectionSeq: 1,
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    });
    const intentId = `rii_dispatch_${ulid()}`;
    await seed.db.insert(resultInputInvalidationIntents).values({
      id: intentId,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      source: "action_receipt",
      receiptId: `receipt-${ulid()}`,
      dedupeKey: `action-receipt:${ulid()}`,
      availableAt: new Date(0),
    });
    const entered = barrier();
    const release = barrier();
    const delegate = intents.runClaimedResultInputInvalidationIntent;
    const held = vi
      .spyOn(intents, "runClaimedResultInputInvalidationIntent")
      .mockImplementation(async (...args) => {
        entered.release();
        await release.wait;
        return delegate(...args);
      });
    const unregister = registerSchedulerDueWorkJobs(schedulerDb);
    let batch: ReturnType<typeof runDueWorkJobBatch> | undefined;
    const dispatch = await env.session("independent queue dispatch");
    try {
      batch = runDueWorkJobBatch(schedulerDb, "result-input-invalidation", { limit: 1, now });
      await Promise.race([
        entered.wait,
        batch.then(() => {
          throw new Error("invalidation batch returned before the claimed delegate");
        }),
      ]);
      const [claimed] = await seed.db
        .select()
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.id, intentId));
      expect(claimed).toMatchObject({
        consumedAt: null,
        attempts: 0,
      });
      expect(claimed?.claimToken).toBeTypeOf("string");
      await deferredPostCommitWork.run([], () =>
        startFixtureTask(dispatch.db, { taskId: fixture.taskId, runtimeId }),
      );
      expect(await settleState(batch)).toBe("pending");
      expect(held).toHaveBeenCalledTimes(1);
      expect(
        (
          await seed.db
            .select()
            .from(resultInputInvalidationIntents)
            .where(eq(resultInputInvalidationIntents.id, intentId))
        )[0]?.consumedAt,
      ).toBeNull();
      release.release();
      await batch;
      expect(
        (
          await seed.db
            .select()
            .from(resultInputInvalidationIntents)
            .where(eq(resultInputInvalidationIntents.id, intentId))
        )[0],
      ).toMatchObject({ consumedAt: now, claimToken: null, claimUntil: null });
    } finally {
      release.release();
      if (batch) await Promise.allSettled([batch]);
      unregister();
      held.mockRestore();
      await dispatch.end();
    }
  }, 120_000);

  it("attempts one bounded batch of locked intents, backs off exactly, and retains consumed rows", async () => {
    const lockedTaskIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const scaffold = await scaffoldTask(seed.db, {
        withWorker: false,
        taskNumber: 29_100 + index,
        taskSlug: `locked-intent-task-${String(index)}`,
      });
      lockedTaskIds.push(scaffold.taskId);
    }
    const [projectTask] = await seed.query<{ project_id: string }>(
      "SELECT project_id FROM tasks WHERE id = $1",
      [lockedTaskIds[0] ?? ""],
    );
    const backlog = RESULT_INPUT_INVALIDATION_DRAIN_LIMIT + 10;
    const base = Date.now() - 60_000;
    await seed.db.insert(resultInputInvalidationIntents).values(
      Array.from({ length: backlog }, (_, index) => {
        const receiptId = `receipt-locked-${ulid()}`;
        return {
          id: `rii_locked_${String(index).padStart(3, "0")}`,
          projectId: projectTask?.project_id ?? "",
          taskId: lockedTaskIds[index % lockedTaskIds.length] ?? "",
          source: "action_receipt" as const,
          receiptId,
          dedupeKey: `action-receipt:${receiptId}`,
          availableAt: new Date(base + index),
        };
      }),
    );

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE", [
      `{${lockedTaskIds.join(",")}}`,
    ]);
    const now = new Date();
    const queries: string[] = [];
    const firstTaskLock = barrier();
    const worker = await env.session("bounded intent drain", {
      onQuery: (query) => {
        queries.push(query);
        if (query.includes('from "tasks"')) firstTaskLock.release();
      },
    });
    const codes: (string | undefined)[] = [];
    const delegate = invalidation.invalidateChangedFrozenResultInputs;
    const failures = vi
      .spyOn(invalidation, "invalidateChangedFrozenResultInputs")
      .mockImplementation(async (...args) => {
        try {
          return await delegate(...args);
        } catch (error) {
          codes.push(describeDbError(error)?.code);
          throw error;
        }
      });
    let drain: ReturnType<typeof drainResultInputInvalidationIntents> | undefined;
    try {
      drain = drainResultInputInvalidationIntents(worker.db, { now });
      await Promise.race([
        firstTaskLock.wait,
        drain.then(() => {
          throw new Error("invalidation drain returned before attempting its task lock");
        }),
      ]);
      expect(queries.filter((query) => query.startsWith("SET LOCAL lock_timeout"))).toEqual([
        "SET LOCAL lock_timeout = '100ms'",
      ]);
      await expect(drain).resolves.toEqual({
        claimed: RESULT_INPUT_INVALIDATION_DRAIN_LIMIT,
        consumed: 0,
        deferred: RESULT_INPUT_INVALIDATION_DRAIN_LIMIT,
        failed: 0,
      });
      expect(codes).toEqual(
        Array.from({ length: RESULT_INPUT_INVALIDATION_DRAIN_LIMIT }, () => "55P03"),
      );
      expect(queries.filter((query) => query.startsWith("SET LOCAL lock_timeout"))).toEqual(
        Array.from(
          { length: RESULT_INPUT_INVALIDATION_DRAIN_LIMIT },
          () => "SET LOCAL lock_timeout = '100ms'",
        ),
      );
      const rows = await seed.db
        .select()
        .from(resultInputInvalidationIntents)
        .where(isNull(resultInputInvalidationIntents.consumedAt))
        .orderBy(asc(resultInputInvalidationIntents.id));
      expect(rows).toHaveLength(backlog);
      const claimed = rows.slice(0, RESULT_INPUT_INVALIDATION_DRAIN_LIMIT);
      const waiting = rows.slice(RESULT_INPUT_INVALIDATION_DRAIN_LIMIT);
      for (const row of claimed) {
        expect(row).toMatchObject({
          attempts: 1,
          availableAt: new Date(now.getTime() + 2_000),
          claimToken: null,
          claimUntil: null,
        });
        expect(row.lastError).toBe("Internal server error");
      }
      for (const [offset, row] of waiting.entries()) {
        expect(row).toMatchObject({
          attempts: 0,
          lastError: null,
          claimToken: null,
          claimUntil: null,
          availableAt: new Date(base + RESULT_INPUT_INVALIDATION_DRAIN_LIMIT + offset),
        });
      }
    } finally {
      await holder.query("ROLLBACK");
      if (drain) await Promise.allSettled([drain]);
      failures.mockRestore();
      await worker.end();
    }

    // Released tasks drain on the next passes; none has a Result, so each row
    // is consumed as a no-op.
    await seed.db
      .update(resultInputInvalidationIntents)
      .set({ availableAt: new Date(Date.now() - 1_000) })
      .where(isNull(resultInputInvalidationIntents.consumedAt));
    await drainResultInputInvalidationIntents(schedulerDb);
    await drainResultInputInvalidationIntents(schedulerDb);
    const [left] = await seed.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM result_input_invalidation_intents WHERE consumed_at IS NULL",
    );
    expect(left?.count).toBe("0");
    const [retained] = await seed.query<{
      total: string;
      retried: string;
      untouched: string;
      leased: string;
    }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE attempts = 1)::text AS retried,
              count(*) FILTER (WHERE attempts = 0)::text AS untouched,
              count(*) FILTER (WHERE claim_token IS NOT NULL OR claim_until IS NOT NULL)::text AS leased
         FROM result_input_invalidation_intents WHERE id LIKE 'rii_locked_%' AND consumed_at IS NOT NULL`,
    );
    expect(retained).toEqual({
      total: String(backlog),
      retried: String(RESULT_INPUT_INVALIDATION_DRAIN_LIMIT),
      untouched: String(backlog - RESULT_INPUT_INVALIDATION_DRAIN_LIMIT),
      leased: "0",
    });
  }, 120_000);
});

async function startFixtureTask(
  db: Parameters<typeof spawnCoordinatorAndDeliverTask>[0],
  input: { taskId: string; runtimeId: string },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  const config = (await readScheduledDispatchConfigurations(db, [input.taskId])).get(input.taskId);
  const [existingAgent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
  if (!task || !config) throw new Error("First-start fixture configuration missing");
  return spawnCoordinatorAndDeliverTask(db, {
    task,
    project: config.project,
    coordinatorRoleId: config.coordinatorRole.id,
    rt: { id: input.runtimeId },
    spawnConfig: await resolveCoordinatorStartConfig(
      db,
      task,
      config.workflow,
      config.coordinatorRole,
    ),
    autoResumeOnQuota: false,
    action: { commandId: `test-start:${input.taskId}` },
    ingress: "browser",
    ...(existingAgent ? { existingAgent } : {}),
  });
}
