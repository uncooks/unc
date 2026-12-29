import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { bindCardCursor, registerTaskCardDelete } from "@/server/task-state/card-cursor";
import {
  lockLifecycleTaskPrefixState,
  lifecycleTaskPrefixFromLockedRows,
} from "@/server/lifecycle/owner-locks";
import { notifyTaskChannelLifecycle } from "@/server/integrations/routing/registry";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import * as databaseClient from "@/server/db/client";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { taskEntityLazySliceEnum } from "@/lib/task-entity-frame";
import type { TaskEntity } from "@/lib/task-state/entity";
import {
  agents,
  forkSpawnAttempts,
  runtimes,
  events,
  pendingAgentInputs,
  plans,
  taskChannels,
  tasks,
  todos,
  userNotifications,
} from "@/server/db/schema";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import * as notifications from "@/server/notifications/notifications";
import { reconcileTaskNotificationConditions } from "@/server/notifications/task-condition-reconciliation";
import { claimPendingAnswer } from "@/server/engine/pending-answer";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import {
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
  type TaskEntityRecomputeFields,
} from "@/server/task-state/entity-dependencies";
import {
  createTaskEntityMutationBoundary,
  type TaskEntityMutationFrame,
} from "@/server/task-state/entity-mutation";
import {
  recomputeTaskEntityFields,
  recomputeTaskEntityFieldsBatch,
} from "@/server/task-state/entity-recompute";
import { resolveAgentSliceRows, resolveUsageBundle } from "@/server/engine/task-views";
import { ulid } from "ulid";
import { InMemoryTaskEntityStore, type TaskEntitySnapshot } from "@/server/task-state/entity-store";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { Tx } from "@/server/task-state/tx";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createObservedTaskEntityBoundary } from "../helpers/task-entity-boundary";

const AGENT_SLICE_STATUS_FIELDS = [
  "state",
  "executionPaused",
  "slotWait",
  "hasProcess",
  "resourceUsage",
  "startPending",
  "startRequestedAt",
  "spawnIncarnationId",
  "spawnTerminal",
  "stopReason",
  "hasSession",
  "runtimeId",
  "branchName",
  "branchStatus",
  "errorType",
  "lastErrorKind",
  "lastErrorMessage",
  "retryNotBefore",
  "devServerUrl",
  "playwrightSessions",
  "runningMs",
  "runningSince",
  "executionGeneration",
  "hasStartOwner",
] as const;

const NOW = new Date("2026-09-07T12:00:00.000Z");

function entity(overrides: Partial<TaskEntity> = {}): TaskEntityRecomputeFields {
  return {
    pausedAt: null,
    pausedBy: null,
    id: "task-1",
    projectId: "project-1",
    number: 1,
    slug: "task-1",
    kind: "regular",
    source: "user",
    loopId: null,
    title: "A task",
    briefExcerpt: null,
    deliveryCode: "required",
    createdBy: "user-1",
    participantUserIds: ["user-1"],
    relatedTaskId: null,
    labelId: null,
    textSeq: 0,
    goalTaskId: null,
    parentTaskId: null,
    userManaged: false,
    errorArchived: false,
    promotedToBacklogAt: null,
    progressPct: null,
    progressNote: null,
    cycle: 1,
    phase: "execute",
    outcome: null,
    closure: null,
    planGate: "none",
    assessMode: "none",
    phaseChangedAt: NOW,
    finishedAt: null,
    agentWorking: true,
    agentDreaming: false,
    agentSlotWaiting: false,
    degraded: false,
    codeTargetPushRefused: false,
    openUserQuestion: false,
    findingDecisionNeeded: false,
    ciRunning: false,
    hasAmbiguousRuntimeInputEffect: false,
    planValidationRunning: false,
    codeValidationRunning: false,
    quotaPausedUntil: null,
    followup: false,
    reviewTargetId: null,
    agentInputPending: false,
    resultValidationOwed: false,
    reviewChecksPending: false,
    ciReportDueBy: null,
    ciOutcomeHandoff: null,
    version: 1,
    updatedAt: NOW,
    ...overrides,
  };
}

function snapshot(overrides: Partial<TaskEntity> = {}): TaskEntitySnapshot {
  return {
    entity: entity(overrides),
    internal: {
      currentPlanId: null,
      activePlanValidationRoundId: null,
      activeResultValidationRoundId: null,
      pendingUserQuestionIds: [],
      pendingRuntimeInputEffectIds: [],
      deliverableReviewOwner: null,
    },
  };
}

async function allocateInitialVersion(
  db: TestDb,
  fixture: Pick<ScaffoldResult, "taskId" | "projectId">,
): Promise<number> {
  const ref = await db.transaction(
    async (tx) =>
      await Promise.resolve(
        registerTaskCardUpsert(
          tx,
          { taskId: fixture.taskId, projectId: fixture.projectId },
          { touchUpdatedAt: false, boundaryFrame: true },
        ),
      ),
  );
  if (ref.value === null) throw new Error("Dropped initial cursor");
  return ref.value;
}

async function warm(
  db: TestDb,
  boundary: ReturnType<typeof createTaskEntityMutationBoundary>,
  taskId: string,
): Promise<TaskEntitySnapshot> {
  const resident = await boundary.settleFill(
    db.transaction((tx) => boundary.fillInTransaction(tx, taskId)),
    taskId,
  );
  if (resident === null) throw new Error(`failed to warm ${taskId}`);
  return resident;
}

async function assertResidentMatchesDatabase(
  db: TestDb,
  store: InMemoryTaskEntityStore,
  taskId: string,
): Promise<void> {
  const fresh = await db.transaction((tx) =>
    recomputeTaskEntityFields(tx, taskId, {
      entityFields: TASK_ENTITY_FIELDS,
      internalFields: TASK_ENTITY_INTERNAL_FIELDS,
    }),
  );
  const resident = store.get(taskId);
  expect(resident && { entity: resident.entity, internal: resident.internal }).toEqual(
    fresh === null ? null : { entity: fresh.entity, internal: fresh.internal },
  );
}

/** A replace patch carries exactly what a fresh `task.agentSlice` read returns. */
async function expectReplaceMatchesAgentSlice(
  db: TestDb,
  taskId: string,
  patch: TaskEntityMutationFrame["agentPatch"],
): Promise<void> {
  expect(patch?.replace).toBe(true);
  const rows = await resolveAgentSliceRows(db, taskId);
  expect(patch?.agents).toEqual(
    rows.map((row) => ({
      id: row.id,
      ...Object.fromEntries(AGENT_SLICE_STATUS_FIELDS.map((field) => [field, row[field]])),
      startRequestedAt: row.startRequestedAt?.toISOString() ?? null,
      retryNotBefore: row.retryNotBefore?.toISOString() ?? null,
      runningSince: row.runningSince?.toISOString() ?? null,
    })),
  );
  const usage = await resolveUsageBundle(db, taskId);
  expect(
    patch?.usage
      .filter((entry) => entry.main !== null)
      .map((entry) => ({ agentId: entry.agentId, ...entry.main })),
  ).toEqual(usage.tokenUsage);
  expect(
    patch?.usage
      .filter((entry) => entry.context !== null)
      .map((entry) => ({ agentId: entry.agentId, ...entry.context })),
  ).toEqual(usage.contextLength);
}

describe("InMemoryTaskEntityStore", () => {
  it("serves a resident entity without consulting a database handle", async () => {
    const source = await readFile(
      new URL("../../src/server/task-state/entity-store.ts", import.meta.url),
      "utf8",
    );
    const getBody = /get\(taskId: string\): TaskEntitySnapshot \| null \{([\s\S]*?)\n  \}/.exec(
      source,
    )?.[1];

    expect(getBody).toBeDefined();
    expect(getBody).not.toMatch(/\b(?:db|tx|sql|select|execute|transaction)\b/i);
    expect(getBody).toContain("this.#entries.get(taskId)");
  });

  it("drops installs whose version does not advance the resident", () => {
    const store = new InMemoryTaskEntityStore();
    expect(store.install(snapshot({ version: 8, title: "resident" }))).toBe(true);

    expect(store.install(snapshot({ version: 8, title: "equal" }))).toBe(false);
    expect(store.install(snapshot({ version: 7, title: "older" }))).toBe(false);
    expect(store.install(snapshot({ version: null, title: "unversioned" }))).toBe(false);
    expect(store.get("task-1")?.entity.title).toBe("resident");
  });

  it("isolates identical task ids when two test databases inject separate stores", () => {
    const first = new InMemoryTaskEntityStore();
    const second = new InMemoryTaskEntityStore();
    first.install(snapshot({ projectId: "project-a", title: "first database" }));
    second.install(snapshot({ projectId: "project-b", title: "second database" }));

    expect(first.get("task-1")?.entity).toMatchObject({
      projectId: "project-a",
      title: "first database",
    });
    expect(second.get("task-1")?.entity).toMatchObject({
      projectId: "project-b",
      title: "second database",
    });
  });

  it("prevents an older cold fill from replacing a newer mutation", async () => {
    const store = new InMemoryTaskEntityStore();
    let resolveFill!: (value: {
      entity: TaskEntityRecomputeFields;
      internal: TaskEntitySnapshot["internal"];
    }) => void;
    const fill = new Promise<{
      entity: TaskEntityRecomputeFields;
      internal: TaskEntitySnapshot["internal"];
    }>((resolve) => {
      resolveFill = resolve;
    });
    const boundary = createTaskEntityMutationBoundary({
      store,
      recompute: async () => ({
        ...(await fill),
        redNotifiedAt: null,
      }),
      publish: vi.fn(),
    });

    const pending = boundary.settleFill(boundary.fillInTransaction({} as Tx, "task-1"), "task-1");
    store.install(snapshot({ version: 9, title: "new mutation" }));
    resolveFill(snapshot({ version: 8, title: "old fill" }));

    await expect(pending).resolves.toEqual(snapshot({ version: 9, title: "new mutation" }));
    expect(store.get("task-1")?.entity.title).toBe("new mutation");
  });

  it("performs zero statements for a warmed resident read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      await allocateInitialVersion(db, fixture);
      const store = new InMemoryTaskEntityStore();
      const boundary = createTaskEntityMutationBoundary({ store, publish: vi.fn() });
      await warm(db, boundary, fixture.taskId);
      const observed = observeTestDatabase(pglite);

      const resident = boundary.get(fixture.taskId);

      expect(resident?.entity.id).toBe(fixture.taskId);
      expect(observed.queries).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the process singleton at both ends of the shared database loan", async () => {
    const singleton = getTaskEntityStore();
    singleton.install(snapshot({ version: 1 }));

    const { pglite } = await createTestDatabase();
    expect(singleton.get("task-1")).toBeNull();
    singleton.install(snapshot({ version: 2 }));

    await destroyTestDatabase(pglite);
    expect(singleton.get("task-1")).toBeNull();
  });
});

describe("TaskEntityMutationBoundary", () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  async function setup(options?: {
    publish?: (frame: TaskEntityMutationFrame) => void | Promise<void>;
  }): Promise<{
    db: TestDb;
    pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    fixture: ScaffoldResult;
    store: InMemoryTaskEntityStore;
    boundary: ReturnType<typeof createTaskEntityMutationBoundary>;
    frames: TaskEntityMutationFrame[];
  }> {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false });
    await allocateInitialVersion(db, fixture);
    const store = new InMemoryTaskEntityStore();
    const frames: TaskEntityMutationFrame[] = [];
    const { boundary } = createObservedTaskEntityBoundary(db, pglite, {
      store,
      publish:
        options?.publish ??
        ((frame) => {
          frames.push(frame);
        }),
    });
    await warm(db, boundary, fixture.taskId);
    return { db, pglite, fixture, store, boundary, frames };
  }

  it("batches mixed cold, warm, stale and staged images without publishing rollback", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false });
    const store = new InMemoryTaskEntityStore();
    const frames: TaskEntityMutationFrame[] = [];
    const cold = await scaffoldTask(db, { withWorker: false });
    const stale = await scaffoldTask(db, { withWorker: false });
    const untouched = await scaffoldTask(db, { withWorker: false });
    const batches: string[][] = [];
    const boundary = createTaskEntityMutationBoundary({
      store,
      recomputeBatch: async (tx, requests) => {
        batches.push(requests.map((request) => request.taskId).sort());
        return recomputeTaskEntityFieldsBatch(tx, requests);
      },
      publish: (frame) => {
        frames.push(frame);
      },
    });
    await warm(db, boundary, fixture.taskId);
    await warm(db, boundary, stale.taskId);
    await warm(db, boundary, untouched.taskId);
    for (const target of [stale, untouched]) {
      await db.transaction(async (tx) => {
        await tx.update(tasks).set({ title: "external" }).where(eq(tasks.id, target.taskId));
        registerTaskCardUpsert(
          tx,
          { taskId: target.taskId, projectId: target.projectId },
          { touchUpdatedAt: false, boundaryFrame: true },
        );
      });
    }
    const ids = [fixture.taskId, cold.taskId, stale.taskId, untouched.taskId];
    const transaction = db.transaction(async (tx) => {
      await boundary.mutateBatchInTransaction(tx, ids, async (ownerTx) => {
        for (const taskId of ids.filter((id) => id !== untouched.taskId)) {
          await ownerTx
            .update(tasks)
            .set({ brief: "batch owner change" })
            .where(eq(tasks.id, taskId));
        }
        return {
          value: null,
          targets: ids
            .filter((id) => id !== untouched.taskId)
            .map((taskId) => ({ taskId, sources: ["tasks.brief"] as const })),
        };
      });
      const installs = await boundary.mutateBatchInTransaction(
        tx,
        [cold.taskId],
        async (ownerTx) => {
          await ownerTx
            .update(tasks)
            .set({ title: "staged title" })
            .where(eq(tasks.id, cold.taskId));
          return { value: null, targets: [{ taskId: cold.taskId, sources: ["tasks.title"] }] };
        },
      );
      expect(frames).toEqual([]);
      expect(batches.filter((batch) => batch.length)).toEqual([
        [cold.taskId],
        [stale.taskId],
        [fixture.taskId, cold.taskId, stale.taskId].sort(),
        [cold.taskId],
      ]);
      return installs;
    });
    await boundary.settle(transaction, ids);
    for (const taskId of ids.filter((id) => id !== untouched.taskId)) {
      await assertResidentMatchesDatabase(db, store, taskId);
    }
    expect(store.get(stale.taskId)?.entity.title).toBe("external");
    expect(store.get(cold.taskId)?.entity.title).toBe("staged title");
    expect(store.get(untouched.taskId)?.entity.title).not.toBe("external");
    const published = frames.length;
    await expect(
      boundary.settle(
        db.transaction(async (tx) => {
          await boundary.mutateBatchInTransaction(tx, ids, async (ownerTx) => {
            await ownerTx
              .update(tasks)
              .set({ title: "rolled back" })
              .where(eq(tasks.id, cold.taskId));
            return { value: null, targets: [{ taskId: cold.taskId, sources: ["tasks.title"] }] };
          });
          throw new Error("rollback batch");
        }),
        ids,
      ),
    ).rejects.toThrow("rollback batch");
    expect(frames).toHaveLength(published);
    for (const taskId of ids) expect(store.get(taskId)).toBeNull();
    const [row] = await db
      .select({ title: tasks.title })
      .from(tasks)
      .where(eq(tasks.id, cold.taskId));
    expect(row?.title).toBe("staged title");
  });

  it("publishes a warm usage slice without condition repair or full recompute", async () => {
    const { db, pglite, fixture, boundary, store, frames } = await setup();
    const before = store.get(fixture.taskId);
    const observed = observeTestDatabase(pglite);
    await boundary.settle(
      observed.db.transaction((tx) => boundary.publishUsageInTransaction(tx, fixture.taskId)),
      [fixture.taskId],
    );
    expect(frames).toMatchObject([
      {
        taskId: fixture.taskId,
        fromVersion: before?.entity.version,
        entity: {},
        lazySlices: [],
        actions: [],
        agentPatch: { replace: true },
      },
    ]);
    expect(store.get(fixture.taskId)?.entity.version).toBeGreaterThan(before?.entity.version ?? 0);
    expect(
      observed.queries.some((q) =>
        /user_notifications|validation_rounds/.test(
          q.sql.replaceAll("task_states slot_fork_state", "slot_fork_state"),
        ),
      ),
    ).toBe(false);
    const taskWrite = observed.queries.find((q) =>
      /\bUPDATE\s+tasks\s+SET\s+card_change_seq\b/i.test(q.sql),
    );
    expect(taskWrite).toBeDefined();
    if (!taskWrite) throw new Error("Missing task card-cursor stamp");
    expect(taskWrite.sql).not.toMatch(/review_notify_due_at|condition_check_due_at/);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  describe("agent slice patches", () => {
    it("publishes resource usage without arming work or reconciling degraded task notifications", async () => {
      const { db, pglite, fixture, boundary, frames, store } = await setup();
      const taskId = fixture.taskId;
      const agentId = fixture.coordinator.id;
      const agentPredicate = eq(agents.id, agentId);
      const observed = observeTestDatabase(pglite);
      await writeAgent(db, boundary, taskId, agentId, { state: "errored", pid: 1234 }, [
        "agents.live",
        "agents.status",
      ]);
      expect(store.get(taskId)?.entity.degraded).toBe(true);
      await db.delete(userNotifications);
      await db.update(tasks).set({ redNotifiedAt: null }).where(eq(tasks.id, taskId));
      const taskRow = async () => (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
      const before = await taskRow();
      const sample = { rssBytes: 512, cpuPercent: 123.45 };
      const send = async (value: typeof sample) => {
        await boundary.settle(
          observed.db.transaction(async (tx) => {
            await tx.update(agents).set({ resourceUsage: value }).where(agentPredicate);
            return boundary.publishAgentStatusInTransaction(tx, taskId);
          }),
          [taskId],
        );
      };
      frames.length = 0;
      await send(sample);
      expect(frames).toMatchObject([
        {
          taskId,
          entity: {},
          lazySlices: [],
          actions: [],
          agentPatch: {
            replace: false,
            agents: [{ id: agentId, resourceUsage: sample }],
            usage: [],
          },
        },
      ]);
      expect(await taskRow()).toMatchObject({
        redNotifiedAt: null,
        updatedAt: before?.updatedAt,
        conditionCheckDueAt: before?.conditionCheckDueAt,
      });
      expect(await db.select().from(userNotifications)).toHaveLength(0);
      expect(
        observed.queries.some(({ sql }) => /user_notifications|scheduler_wakeups/.test(sql)),
      ).toBe(false);
      const version = (await taskRow())?.cardChangeSeq;
      await send({ cpuPercent: sample.cpuPercent, rssBytes: sample.rssBytes });
      expect(frames).toHaveLength(1);
      expect((await taskRow())?.cardChangeSeq).toBe(version);
      const composed = await db.transaction((tx) =>
        recomputeTaskEntityFields(tx, taskId, {
          entityFields: [],
          internalFields: [],
          includeAgentParts: true,
        }),
      );
      expect(composed?.agentParts?.agents.find(({ id }) => id === agentId)?.resourceUsage).toEqual(
        sample,
      );
      expect(
        (await resolveAgentSliceRows(db, taskId)).find(({ id }) => id === agentId)?.resourceUsage,
      ).toEqual(sample);
    });

    it("patches slotWait into the agent slice and clears it when admission resumes", async () => {
      const { db, fixture, boundary, frames } = await setup();
      const runtimeId = ulid();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        name: "Slot host",
        status: "disconnected",
        apiKeyHash: ulid(),
        maxAgents: 1,
      });
      const agentId = fixture.coordinator.id;
      await writeAgent(
        db,
        boundary,
        fixture.taskId,
        agentId,
        {
          pid: null,
          runtimeId,
          turnIncarnationId: "waiting-incarnation",
          executionGeneration: 1,
        },
        ["agents"],
      );
      const attemptId = ulid();
      const change = async (waiting: boolean) => {
        await boundary.settle(
          db.transaction((tx) =>
            boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
              if (waiting) {
                await ownerTx.insert(forkSpawnAttempts).values({
                  attemptId,
                  rootAttemptId: attemptId,
                  taskId: fixture.taskId,
                  agentId,
                  runtimeId,
                  generation: 1,
                  incarnation: "waiting-incarnation",
                  repoExpiries: [],
                  sourceSessionId: "source-session",
                  sourceAgentId: agentId,
                  runtimeCommandId: ulid(),
                  state: "waiting_slot",
                });
              } else {
                await ownerTx
                  .update(forkSpawnAttempts)
                  .set({ state: "dispatching" })
                  .where(eq(forkSpawnAttempts.attemptId, attemptId));
              }
              return { value: null, sources: ["fork_spawn_attempts"] };
            }),
          ),
          [fixture.taskId],
        );
      };
      await change(true);
      expect(frames.at(-1)?.agentPatch?.agents).toContainEqual(
        expect.objectContaining({
          id: agentId,
          slotWait: { runtimeId, runtimeName: "Slot host", reason: "limit_too_small" },
        }),
      );
      expect(frames.at(-1)?.entity.agentSlotWaiting).toBe(true);
      expect(frames.at(-1)?.entity.agentWorking).toBe(false);
      expect(
        (await resolveAgentSliceRows(db, fixture.taskId)).find((row) => row.id === agentId)
          ?.slotWait,
      ).toEqual({ runtimeId, runtimeName: "Slot host", reason: "limit_too_small" });
      await change(false);
      expect(frames.at(-1)?.agentPatch?.agents).toContainEqual(
        expect.objectContaining({ id: agentId, slotWait: null }),
      );
      expect(frames.at(-1)?.entity.agentSlotWaiting).toBe(false);
      expect(
        (await resolveAgentSliceRows(db, fixture.taskId)).find((row) => row.id === agentId)
          ?.slotWait,
      ).toBeNull();
    });

    async function insertContextLength(db: TestDb, taskId: string, agentId: number) {
      await db.insert(events).values({
        id: ulid(),
        taskId,
        agentId,
        eventType: "ContextLength",
        source: "system",
        payload: {
          type: "ContextLength",
          agentId: String(agentId),
          tokensUsed: 1200,
          tokensMax: 200_000,
          compactions: 1,
        },
      });
    }

    async function writeAgent(
      db: TestDb,
      boundary: ReturnType<typeof createTaskEntityMutationBoundary>,
      taskId: string,
      agentId: number,
      values: Partial<typeof agents.$inferInsert>,
      sources: Parameters<typeof boundary.mutateInTransaction>[2] extends (
        tx: Tx,
      ) => Promise<{ sources: infer S }>
        ? S
        : never,
    ) {
      await boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
            await ownerTx.update(agents).set(values).where(eq(agents.id, agentId));
            return { value: null, sources };
          }),
        ),
        [taskId],
      );
    }

    it("replaces every part on a cold usage-only publication", async () => {
      const { db, fixture, boundary, store, frames } = await setup();
      expect(store.get(fixture.taskId)?.agentPart).toBeUndefined();
      await db
        .update(agents)
        .set({
          tokenUsage: {
            main: {
              inputTokens: 10,
              outputTokens: 20,
              cacheReadInputTokens: 30,
              cacheCreationInputTokens: 40,
            },
          },
        })
        .where(eq(agents.id, fixture.coordinator.id));
      await insertContextLength(db, fixture.taskId, fixture.coordinator.id);
      await boundary.settle(
        db.transaction((tx) => boundary.publishUsageInTransaction(tx, fixture.taskId)),
        [fixture.taskId],
      );
      expect(frames).toHaveLength(1);
      expect(frames[0]?.lazySlices).toEqual([]);
      await expectReplaceMatchesAgentSlice(db, fixture.taskId, frames[0]?.agentPatch);
      expect(store.get(fixture.taskId)?.agentPart).toBeDefined();

      // Warm and unchanged: no version, no frame.
      await boundary.settle(
        db.transaction((tx) => boundary.publishUsageInTransaction(tx, fixture.taskId)),
        [fixture.taskId],
      );
      expect(frames).toHaveLength(1);
    });

    it("replaces every part on a cold status-only mutation", async () => {
      const { db, fixture, boundary, frames } = await setup();
      await insertContextLength(db, fixture.taskId, fixture.coordinator.id);
      await writeAgent(db, boundary, fixture.taskId, fixture.coordinator.id, { pid: 77 }, [
        "agents.status",
      ]);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ entity: {}, lazySlices: [], actions: [] });
      await expectReplaceMatchesAgentSlice(db, fixture.taskId, frames[0]?.agentPatch);
      expect(frames[0]?.agentPatch?.agents).toContainEqual(
        expect.objectContaining({ id: fixture.coordinator.id, hasProcess: true }),
      );
    });

    it("replaces every part on the first usage change after a roster refetch", async () => {
      const { db, fixture, boundary, store, frames } = await setup();
      await writeAgent(db, boundary, fixture.taskId, fixture.coordinator.id, { pid: 77 }, [
        "agents.status",
      ]);
      expect(store.get(fixture.taskId)?.agentPart).toBeDefined();
      await writeAgent(
        db,
        boundary,
        fixture.taskId,
        fixture.coordinator.id,
        { agentConfig: { type: "claude", model: "opus" } },
        ["agents.detail"],
      );
      expect(frames[1]?.lazySlices).toContain("agents");
      expect(frames[1]?.agentPatch).toBeUndefined();
      expect(store.get(fixture.taskId)?.agentPart).toBeUndefined();

      await insertContextLength(db, fixture.taskId, fixture.coordinator.id);
      await boundary.settle(
        db.transaction((tx) => boundary.publishUsageInTransaction(tx, fixture.taskId)),
        [fixture.taskId],
      );
      expect(frames).toHaveLength(3);
      await expectReplaceMatchesAgentSlice(db, fixture.taskId, frames[2]?.agentPatch);
    });

    it("diffs a warm status change and its revert, and drops an unchanged write", async () => {
      const { db, fixture, boundary, frames } = await setup();
      const id = fixture.coordinator.id;
      await writeAgent(db, boundary, fixture.taskId, id, { pid: 77 }, ["agents.status"]);
      const [original] = await db
        .select({ errorType: agents.errorType })
        .from(agents)
        .where(eq(agents.id, id));

      await writeAgent(db, boundary, fixture.taskId, id, { errorType: "boom" }, ["agents.status"]);
      expect(frames[1]).toMatchObject({
        fromVersion: frames[0]?.toVersion,
        lazySlices: [],
        agentPatch: { replace: false, agents: [{ id, errorType: "boom" }], usage: [] },
      });

      await writeAgent(db, boundary, fixture.taskId, id, { errorType: original?.errorType }, [
        "agents.status",
      ]);
      expect(frames[2]?.agentPatch).toEqual({
        replace: false,
        agents: [{ id, errorType: original?.errorType ?? null }],
        usage: [],
      });

      await writeAgent(db, boundary, fixture.taskId, id, { errorType: original?.errorType }, [
        "agents.status",
      ]);
      expect(frames).toHaveLength(3);
    });
  });

  it("checks the fresh database image after each successful settle", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false });
    await allocateInitialVersion(db, fixture);
    const store = new InMemoryTaskEntityStore();
    let corruptScopedRecompute = false;
    const { boundary } = createObservedTaskEntityBoundary(db, pglite, {
      store,
      publish: () => undefined,
      recompute: async (tx, taskId, selection) => {
        const result = await recomputeTaskEntityFields(tx, taskId, selection);
        if (result === null || !corruptScopedRecompute) return result;
        return { ...result, entity: { ...result.entity, title: "wrong post-image" } };
      },
    });
    await warm(db, boundary, fixture.taskId);
    corruptScopedRecompute = true;

    const transaction = db.transaction((tx) =>
      boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "authoritative post-image" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      }),
    );

    await expect(boundary.settle(transaction, [fixture.taskId])).rejects.toThrow(
      /resident task entity diverged after mutation/,
    );
    boundary.evict([fixture.taskId]);
  });

  it("registers every resident id for the teardown audit", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = async () => destroyTestDatabase(pglite);
    const fixture = await scaffoldTask(db, { withWorker: false });
    await allocateInitialVersion(db, fixture);
    const store = new InMemoryTaskEntityStore();
    const { boundary, audit } = createObservedTaskEntityBoundary(db, pglite, {
      store,
      publish: () => undefined,
    });
    await warm(db, boundary, fixture.taskId);
    const resident = store.get(fixture.taskId);
    if (resident === null) throw new Error("missing resident");
    store.install({
      entity: { ...resident.entity, title: "teardown-only corruption", version: 10_000 },
      internal: resident.internal,
    });

    await expect(audit()).rejects.toThrow(/resident task entity diverged after mutation/);
    boundary.evict([fixture.taskId]);
  });

  it("does not install or publish until the outer transaction commits", async () => {
    const { db, fixture, store, boundary, frames } = await setup();
    let release!: () => void;
    let mutationReady!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      mutationReady = resolve;
    });

    const transaction = db.transaction(async (tx) => {
      const commit = await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "committed title" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: "done", sources: ["tasks.title"] };
      });
      mutationReady();
      await hold;
      return commit;
    });
    const settled = boundary.settle(transaction, [fixture.taskId]);
    await ready;

    expect(store.get(fixture.taskId)?.entity.title).not.toBe("committed title");
    expect(frames).toEqual([]);

    release();
    await expect(settled).resolves.toBe("done");
    expect(store.get(fixture.taskId)?.entity.title).toBe("committed title");
    expect(frames).toHaveLength(1);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("takes declared owner sources into the frame of a later mutation on the task", async () => {
    const { db, fixture, boundary, frames } = await setup();
    const cursor = async () =>
      (
        await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.version;

    await boundary.settle(
      db.transaction(async (tx) => {
        await insertPendingAgentInput(
          tx,
          {
            id: "declared-input",
            taskId: fixture.taskId,
            targetAgentId: fixture.coordinator.id,
            payload: "Declared input",
            kind: "review_notice",
            notificationId: `declared:${fixture.taskId}`,
          },
          { emit: { kind: "review_notice" } },
        );
        return boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await ownerTx
            .update(tasks)
            .set({ title: "declared title" })
            .where(eq(tasks.id, fixture.taskId));
          return { value: null, sources: ["tasks.title"] };
        });
      }),
      [fixture.taskId],
    );
    expect(frames).toHaveLength(1);
    expect(frames[0]?.entity).toMatchObject({ title: "declared title", agentInputPending: true });
    expect(await cursor()).toBe(frames[0]?.toVersion);

    await db.transaction(async (tx) => {
      await tx
        .transaction(async (savepoint) => {
          await savepoint
            .delete(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, "declared-input"));
          await declareTaskEntitySources(savepoint, fixture.taskId, ["pending_agent_inputs"]);
          throw new Error("roll back the savepoint");
        })
        .catch(() => undefined);
    });
    expect(await cursor()).toBe(frames[0]?.toVersion);

    await db.transaction(async (tx) => {
      await tx.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, "declared-input"));
      await declareTaskEntitySources(tx, fixture.taskId, ["pending_agent_inputs"]);
    });
    expect(await cursor()).toBeGreaterThan(frames[0]?.toVersion ?? Infinity);
    expect(getTaskEntityStore().get(fixture.taskId)?.entity.agentInputPending).toBe(false);
    // The fallback publishes through the production boundary, not this test-local store.
    await warm(db, boundary, fixture.taskId);
  });

  it("publishes channel lifecycle Result invalidation only after the owner commits", async () => {
    const { db, fixture, boundary, frames } = await setup();
    const [channel] = await db
      .insert(taskChannels)
      .values({
        taskId: fixture.taskId,
        provider: "fixture",
        kind: "public",
        logicalKey: "channel-source",
        coordinates: {},
        result: false,
      })
      .returning();
    if (!channel) throw new Error("channel fixture missing");
    const change = async (tx: Tx) => {
      const [closed] = await tx
        .update(taskChannels)
        .set({ status: "closed" })
        .where(eq(taskChannels.id, channel.id))
        .returning();
      if (!closed) throw new Error("channel fixture missing");
      await notifyTaskChannelLifecycle(tx, {
        reason: "close",
        taskId: fixture.taskId,
        before: channel,
        after: closed,
      });
      return boundary.mutateInTransaction(tx, fixture.taskId, () =>
        Promise.resolve({ value: null, sources: [] }),
      );
    };
    await expect(
      boundary.settle(
        db.transaction(async (tx) => {
          await change(tx);
          expect(frames).toEqual([]);
          throw new Error("rollback channel owner");
        }),
        [fixture.taskId],
      ),
    ).rejects.toThrow("rollback channel owner");
    expect(frames).toEqual([]);
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]?.status,
    ).toBe("active");
    await boundary.settle(db.transaction(change), [fixture.taskId]);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.lazySlices).toEqual(["results", "taskMeta"]);
    expect(frames[0]?.actions).toEqual([]);
  });

  it("versions a committed declaration published to a cold resident", async () => {
    const { db, fixture, boundary } = await setup();
    const cursor = async () =>
      (
        await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.version ?? 0;

    getTaskEntityStore().evict(fixture.taskId);
    const beforeInsert = await cursor();
    await db.transaction((tx) =>
      insertPendingAgentInput(
        tx,
        {
          id: "cold-input",
          taskId: fixture.taskId,
          targetAgentId: fixture.coordinator.id,
          payload: "Cold input",
          kind: "review_notice",
          notificationId: `cold:${fixture.taskId}`,
        },
        { emit: { kind: "review_notice" } },
      ),
    );
    expect(await cursor()).toBeGreaterThan(beforeInsert);
    expect(getTaskEntityStore().get(fixture.taskId)?.entity.agentInputPending).toBe(true);

    getTaskEntityStore().evict(fixture.taskId);
    const beforeDelete = await cursor();
    await db.transaction(async (tx) => {
      await tx.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, "cold-input"));
      await declareTaskEntitySources(tx, fixture.taskId, ["pending_agent_inputs"]);
    });
    expect(await cursor()).toBeGreaterThan(beforeDelete);
    expect(getTaskEntityStore().get(fixture.taskId)?.entity.agentInputPending).toBe(false);
    await warm(db, boundary, fixture.taskId);
  });

  it("evicts the resident when the outer transaction rolls back", async () => {
    const { db, fixture, store, boundary, frames } = await setup();
    const transaction = db.transaction(async (tx) => {
      await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "rolled back" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
      throw new Error("force rollback");
    });

    await expect(boundary.settle(transaction, [fixture.taskId])).rejects.toThrow("force rollback");
    expect(store.get(fixture.taskId)).toBeNull();
    expect(frames).toEqual([]);
    const [row] = await db
      .select({ title: tasks.title })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    expect(row?.title).not.toBe("rolled back");
  });

  it.each([
    ["recompute", "recompute failed"],
    ["cursor", "cursor failed"],
  ] as const)(
    "evicts instead of retaining a half-written entity when %s fails",
    async (kind, message) => {
      const { db, fixture, store, boundary: observer } = await setup();
      const boundary = createTaskEntityMutationBoundary({
        store,
        publish: vi.fn(),
        ...(kind === "recompute"
          ? { recompute: async () => Promise.reject(new Error(message)) }
          : { allocateVersion: async () => Promise.reject(new Error(message)) }),
      });
      const transaction = db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await ownerTx
            .update(tasks)
            .set({ title: `${kind} title` })
            .where(eq(tasks.id, fixture.taskId));
          return { value: null, sources: ["tasks.title"] };
        }),
      );

      await expect(boundary.settle(transaction, [fixture.taskId])).rejects.toThrow(message);
      expect(store.get(fixture.taskId)).toBeNull();
      const [persisted] = await db
        .select({ title: tasks.title })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      expect(persisted?.title).not.toBe(`${kind} title`);
      observer.evict([fixture.taskId]);
    },
  );

  it("turns a publication failure into a gap on the next mutation", async () => {
    const { db, fixture, store } = await setup();
    let lostFrame: TaskEntityMutationFrame | undefined;
    const failing = createTaskEntityMutationBoundary({
      store,
      publish: (frame) => {
        lostFrame = frame;
        throw new Error("socket failed");
      },
    });
    const first = db.transaction((tx) =>
      failing.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "committed but unpublished" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      }),
    );

    await expect(failing.settle(first, [fixture.taskId])).rejects.toThrow("socket failed");
    expect(store.get(fixture.taskId)).toBeNull();
    expect(lostFrame).toBeDefined();

    const frames: TaskEntityMutationFrame[] = [];
    const recovering = createTaskEntityMutationBoundary({
      store,
      publish: (frame) => {
        frames.push(frame);
      },
    });
    const second = db.transaction((tx) =>
      recovering.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ brief: "next committed mutation" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.brief"] };
      }),
    );
    await recovering.settle(second, [fixture.taskId]);

    expect(frames).toHaveLength(1);
    expect(frames[0]?.fromVersion).toBe(lostFrame?.toVersion);
    expect(frames[0]?.toVersion).toBe((lostFrame?.toVersion ?? 0) + 1);
    expect(frames[0]?.entity).toEqual({ briefExcerpt: "next committed mutation" });
    expect(store.get(fixture.taskId)?.entity.title).toBe("committed but unpublished");
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("covers both owner commits when a compatibility refill adopts the second cursor", async () => {
    const { db, fixture, store, boundary, frames } = await setup();
    const capture = (sources: ("todos" | "plans" | "agents.status")[]) =>
      boundary.settle(
        db.transaction((tx) =>
          boundary.captureCommittedBatchInTransaction(tx, [{ taskId: fixture.taskId, sources }]),
        ),
        [fixture.taskId],
      );
    await db.transaction(async (tx) => {
      await tx.insert(todos).values({
        id: ulid(),
        taskId: fixture.taskId,
        seq: 1,
        content: "First commit",
        kind: "todo",
        targetType: "agent",
        targetAgentId: fixture.coordinator.id,
      });
      await recordTaskCardUpsert(tx, { ...fixture, writerKind: "todo" });
    });
    const second = await db.transaction(async (tx) => {
      await ensureTaskPlanCycleClaimTx(tx, fixture.taskId, 1);
      await tx.insert(plans).values({
        id: ulid(),
        taskId: fixture.taskId,
        content: "Second commit",
        approvalStatus: "pending",
        revision: 1,
        cycle: 1,
      });
      await tx.update(agents).set({ pid: 42 }).where(eq(agents.id, fixture.coordinator.id));
      return recordTaskCardUpsert(tx, { ...fixture, writerKind: "plan" });
    });

    await capture(["todos"]);
    expect(frames).toEqual([
      expect.objectContaining({
        fromVersion: null,
        toVersion: second.value,
        lazySlices: taskEntityLazySliceEnum,
        actions: ["task.actions"],
      }),
    ]);
    expect(frames[0]?.agentPatch).toBeUndefined();
    await capture(["plans", "agents.status"]);
    expect(frames).toHaveLength(1);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("keeps an artifact gap through the newer pending agent capture and recapture", async () => {
    const { db, fixture, store, boundary, frames } = await setup();
    const artifactCursor = await db.transaction(async (tx) => {
      const reservation = await reserveArtifactInsert(tx, fixture);
      await insertArtifact(
        tx,
        {
          id: ulid(),
          taskId: fixture.taskId,
          type: "text",
          title: "Unpublished artifact",
          refData: {},
        },
        { reservation },
      );
      return reservation.card.cursorRef;
    });
    expect(store.get(fixture.taskId)?.entity.version).toBeLessThan(artifactCursor.value ?? 0);
    const agentCursor = await db.transaction(async (tx) => {
      await tx.update(agents).set({ pid: 78 }).where(eq(agents.id, fixture.coordinator.id));
      const cursor = await recordTaskCardUpsert(tx, { ...fixture, writerKind: "agent" });
      await boundary.captureCommittedBatchInTransaction(tx, [
        { taskId: fixture.taskId, sources: ["agents.status"] },
      ]);
      await boundary.captureCommittedBatchInTransaction(tx, [
        { taskId: fixture.taskId, sources: ["agents.live"] },
      ]);
      return cursor;
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      fromVersion: null,
      toVersion: agentCursor.value,
      lazySlices: taskEntityLazySliceEnum,
      actions: ["task.actions"],
    });
    expect(frames[0]?.agentPatch).toBeUndefined();
    await boundary.settle(
      db.transaction((tx) =>
        boundary.captureCommittedBatchInTransaction(tx, [
          { taskId: fixture.taskId, sources: ["artifacts"] },
        ]),
      ),
      [fixture.taskId],
    );
    expect(frames).toHaveLength(1);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("refills a stale resident under the task lock after the mutation", async () => {
    const { db, pglite, fixture, store, boundary, frames } = await setup();
    const residentVersion = store.get(fixture.taskId)?.entity.version;
    const externalRef = await db.transaction(async (tx) => {
      await tx
        .update(tasks)
        .set({ title: "changed outside this process" })
        .where(eq(tasks.id, fixture.taskId));
      return registerTaskCardUpsert(
        tx,
        {
          taskId: fixture.taskId,
          projectId: fixture.projectId,
        },
        { touchUpdatedAt: false, boundaryFrame: true },
      );
    });
    const externalVersion = externalRef.value;
    if (externalVersion === null) throw new Error("Dropped external cursor");
    expect(store.get(fixture.taskId)?.entity.version).toBe(residentVersion);
    expect(externalVersion).toBeGreaterThan(residentVersion ?? 0);

    const observed = observeTestDatabase(pglite);
    const transaction = observed.db.transaction((tx) =>
      boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ brief: "changed here" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.brief"] };
      }),
    );
    await boundary.settle(transaction, [fixture.taskId]);

    expect(frames[0]).toMatchObject({
      fromVersion: null,
      toVersion: externalVersion + 1,
      lazySlices: taskEntityLazySliceEnum,
    });
    expect(store.get(fixture.taskId)?.entity).toMatchObject({
      title: "changed outside this process",
      briefExcerpt: "changed here",
      version: externalVersion + 1,
    });
    expect(observed.queries[0]?.sql.toLowerCase()).toMatch(/^select\b.*for no key update$/);
    expect(observed.queries[1]?.sql.toLowerCase()).toMatch(/^update "tasks"/);
    expect(observed.queries[2]?.sql.toLowerCase()).toMatch(/^select\b/);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("leaves a stale resident unread when the mutation leaves the task untouched", async () => {
    const { db, pglite, fixture, store, boundary, frames } = await setup();
    const resident = store.get(fixture.taskId);
    const external = await db.transaction(async (tx) => {
      await tx
        .update(tasks)
        .set({ title: "changed outside this process" })
        .where(eq(tasks.id, fixture.taskId));
      return registerTaskCardUpsert(
        tx,
        { taskId: fixture.taskId, projectId: fixture.projectId },
        { touchUpdatedAt: false, boundaryFrame: true },
      );
    });
    const externalVersion = external.value;
    if (externalVersion === null) throw new Error("Dropped external cursor");

    const observed = observeTestDatabase(pglite);
    await boundary.settle(
      observed.db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, () =>
          Promise.resolve({ value: null, sources: [] }),
        ),
      ),
      [fixture.taskId],
    );
    expect(frames).toHaveLength(0);
    expect(observed.queries.map((q) => q.sql.toLowerCase())).toEqual([
      expect.stringMatching(/^select\b.*for no key update$/),
    ]);
    expect(store.get(fixture.taskId)).toBe(resident);

    // The next touching mutation refills it under its lock.
    await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await ownerTx
            .update(tasks)
            .set({ brief: "changed here" })
            .where(eq(tasks.id, fixture.taskId));
          return { value: null, sources: ["tasks.brief"] };
        }),
      ),
      [fixture.taskId],
    );
    expect(frames[0]).toMatchObject({ fromVersion: null, lazySlices: taskEntityLazySliceEnum });
    expect(store.get(fixture.taskId)?.entity).toMatchObject({
      title: "changed outside this process",
      briefExcerpt: "changed here",
    });
  });

  it("drops a completed install and its frame when its version does not advance", async () => {
    const { db, fixture, store, boundary: observer } = await setup();
    const publish = vi.fn();
    const boundary = createTaskEntityMutationBoundary({
      store,
      allocateVersion: () => Promise.resolve(1),
      publish,
    });
    const transaction = db.transaction((tx) =>
      boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "non-advancing" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      }),
    );
    await boundary.settle(transaction, [fixture.taskId]);

    expect(publish).not.toHaveBeenCalled();
    expect(store.get(fixture.taskId)?.entity.title).not.toBe("non-advancing");
    observer.evict([fixture.taskId]);
  });

  it("suppresses the exact already-working no-op before allocating a version", async () => {
    const { pglite, fixture, store, boundary, frames } = await setup();
    const observed = observeTestDatabase(pglite);
    const before = store.get(fixture.taskId);

    const transaction = observed.db.transaction((tx) =>
      boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(agents)
          .set({ state: "working" })
          .where(eq(agents.id, fixture.coordinator.id));
        return { value: null, sources: ["agents.live"] };
      }),
    );
    await boundary.settle(transaction, [fixture.taskId]);

    expect(store.get(fixture.taskId)).toEqual(before);
    expect(frames).toEqual([]);
    expect(observed.queries).toHaveLength(3);
    expect(
      observed.queries.filter((query) =>
        query.sql.startsWith('update "tasks" set "red_notified_at"'),
      ),
    ).toHaveLength(0);
    expect(
      observed.queries.filter((query) => query.sql.includes('from "user_notifications"')),
    ).toHaveLength(0);
    expect(observed.queries.some((query) => query.sql.includes("project_task_card_counters"))).toBe(
      false,
    );
    expect(
      observed.queries.some((query) => query.sql.includes('insert into "task_card_changes"')),
    ).toBe(false);
  });

  it("raises one red episode, clears its marker on recovery and raises a fresh episode", async () => {
    const { db, fixture, boundary } = await setup();
    const setAgentState = (state: "errored" | "working") =>
      boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({ state, stoppedAt: state === "errored" ? NOW : null })
              .where(eq(agents.id, fixture.coordinator.id));
            return { value: null, sources: ["agents.live"] };
          }),
        ),
        [fixture.taskId],
      );
    await setAgentState("errored");
    const first = (await db.select().from(userNotifications))[0];
    expect(first).toMatchObject({
      category: "taskErrored",
      severity: "red",
      state: "pending",
      userId: fixture.userId,
    });
    await setAgentState("errored");
    expect(await db.select().from(userNotifications)).toHaveLength(1);
    await setAgentState("working");
    expect((await db.select().from(userNotifications))[0]?.state).toBe("resolved");
    expect(
      (
        await db
          .select({ marker: tasks.redNotifiedAt })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.marker,
    ).toBeNull();
    await setAgentState("errored");
    const episodes = await db.select().from(userNotifications);
    expect(episodes).toHaveLength(2);
    expect(episodes.filter((row) => row.state === "pending")).toHaveLength(1);
  });

  it("publishes owner notification snapshots once across collected frame and explicit settlement", async () => {
    const { db, fixture, boundary, frames } = await setup();
    const publish = vi
      .spyOn(notifications, "publishNotificationSnapshots")
      .mockResolvedValue(undefined);
    try {
      const commit = await db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await ownerTx.update(tasks).set({ title: "Renamed" }).where(eq(tasks.id, fixture.taskId));
          notifications.collectNotificationPublicationKeys(ownerTx, [
            { userId: fixture.userId, accountId: fixture.accountId },
          ]);
          return { value: null, sources: ["tasks.title"] };
        }),
      );
      expect(frames).toHaveLength(1);
      await boundary.settle(Promise.resolve(commit), [fixture.taskId]);
      expect(frames).toHaveLength(1);
      expect(publish).toHaveBeenCalledExactlyOnceWith(db, [
        { userId: fixture.userId, accountId: fixture.accountId },
      ]);
    } finally {
      publish.mockRestore();
    }
  });

  it.each(["mutation", "capture"] as const)(
    "publishes unchanged %s notification keys through the injected database",
    async (kind) => {
      const { db, fixture, boundary, frames } = await setup();
      const publish = vi
        .spyOn(notifications, "publishNotificationSnapshots")
        .mockResolvedValue(undefined);
      const globalDb = vi.spyOn(databaseClient, "getDb").mockImplementation(() => {
        throw new Error("global database must not be used");
      });
      try {
        await boundary.settle(
          db.transaction((tx) => {
            const collect = (ownerTx: Tx) => {
              notifications.collectNotificationPublicationKeys(ownerTx, [
                { userId: fixture.userId, accountId: fixture.accountId },
              ]);
              return Promise.resolve({ value: null, sources: [] });
            };
            if (kind === "mutation")
              return boundary.mutateInTransaction(tx, fixture.taskId, collect);
            return collect(tx).then(() =>
              boundary.captureCommittedBatchInTransaction(tx, [
                { taskId: fixture.taskId, sources: [] },
              ]),
            );
          }),
          [fixture.taskId],
        );
        expect(globalDb).not.toHaveBeenCalled();
        expect(frames).toEqual([]);
        expect(publish).toHaveBeenCalledExactlyOnceWith(db, [
          { userId: fixture.userId, accountId: fixture.accountId },
        ]);
      } finally {
        publish.mockRestore();
        globalDb.mockRestore();
      }
    },
  );

  it("clears a nested red marker when the outer mutation recovers", async () => {
    const { db, fixture, boundary } = await setup();
    const transaction = db.transaction((tx) =>
      boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(agents)
          .set({ state: "errored", stoppedAt: NOW })
          .where(eq(agents.id, fixture.coordinator.id));
        const inner = await boundary.fillInTransaction(ownerTx, fixture.taskId);
        if (!inner) throw new Error("missing inner task image");
        notifications.collectNotificationPublicationKeys(
          ownerTx,
          await reconcileTaskNotificationConditions(ownerTx, {
            ...inner.entity,
            redNotifiedAt: null,
          }),
        );
        await ownerTx
          .update(agents)
          .set({ state: "working", stoppedAt: null })
          .where(eq(agents.id, fixture.coordinator.id));
        return { value: null, sources: ["agents.live"] };
      }),
    );
    await boundary.settle(transaction, [fixture.taskId]);
    expect(
      (
        await db
          .select({ marker: tasks.redNotifiedAt })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.marker,
    ).toBeNull();
    expect((await db.select().from(userNotifications))[0]?.state).toBe("resolved");
    await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await ownerTx
            .update(agents)
            .set({ state: "errored", stoppedAt: NOW })
            .where(eq(agents.id, fixture.coordinator.id));
          return { value: null, sources: ["agents.live"] };
        }),
      ),
      [fixture.taskId],
    );
    expect(
      (await db.select().from(userNotifications)).filter((row) => row.state === "pending"),
    ).toHaveLength(1);
  });

  it("rolls back a newly raised red episode with the owner transaction", async () => {
    const { db, fixture, boundary } = await setup();
    const transaction = db.transaction(async (tx) => {
      await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(agents)
          .set({ state: "errored", stoppedAt: NOW })
          .where(eq(agents.id, fixture.coordinator.id));
        return { value: null, sources: ["agents.live"] };
      });
      throw new Error("notification rollback");
    });
    await expect(boundary.settle(transaction, [fixture.taskId])).rejects.toThrow(
      "notification rollback",
    );
    expect(await db.select().from(userNotifications)).toEqual([]);
    expect(
      (
        await db
          .select({ marker: tasks.redNotifiedAt })
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId))
      )[0]?.marker,
    ).toBeNull();
  });

  it("captures fresh cursor and notification fields under an exact held prefix", async () => {
    const { db, pglite, fixture, boundary, frames } = await setup();
    const observed = observeTestDatabase(pglite);
    let cursor = 0;
    let captureSql: string[] = [];
    await boundary.settle(
      observed.db.transaction(async (tx) => {
        const locked = await lockLifecycleTaskPrefixState(tx, fixture.taskId);
        if (!locked?.state) throw new Error("missing prefix");
        const prefix = lifecycleTaskPrefixFromLockedRows(tx, { id: fixture.taskId }, locked.state);
        await tx
          .update(tasks)
          .set({ redNotifiedAt: NOW, title: "Current title" })
          .where(eq(tasks.id, fixture.taskId));
        const cursorRef = registerTaskCardUpsert(
          tx,
          {
            taskId: fixture.taskId,
            projectId: fixture.projectId,
          },
          { touchUpdatedAt: false, boundaryFrame: true },
        );
        bindCardCursor(tx, cursorRef, (value) => {
          if (value === null) throw new Error("Dropped capture cursor");
          cursor = value;
        });
        await tx
          .update(agents)
          .set({
            pid: 77,
            runningSince: NOW,
            retryNotBefore: NOW,
            tokenUsage: {
              main: {
                inputTokens: 1,
                outputTokens: 2,
                cacheReadInputTokens: 3,
                cacheCreationInputTokens: 4,
              },
            },
          })
          .where(eq(agents.id, fixture.coordinator.id));
        await tx.insert(events).values({
          id: ulid(),
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          eventType: "ContextLength",
          source: "system",
          payload: {
            type: "ContextLength",
            agentId: String(fixture.coordinator.id),
            tokensUsed: 1200,
            tokensMax: 200_000,
            compactions: 1,
          },
        });
        const before = observed.queries.length;
        const captured = await boundary.captureCommittedBatchInTransaction(
          tx,
          [{ taskId: fixture.taskId, sources: ["tasks.title", "agents.status", "agents.usage"] }],
          { lockedTaskPrefix: prefix },
        );
        captureSql = observed.queries.slice(before).map((query) => query.sql);
        return captured;
      }),
      [fixture.taskId],
    );
    expect(observed.queries.filter((q) => q.sql.includes("for no key update"))).toHaveLength(1);
    expect(frames.at(-1)).toMatchObject({ toVersion: cursor, entity: { title: "Current title" } });
    expect(captureSql.filter((query) => query.includes("'agents', (SELECT"))).toHaveLength(1);
    expect(captureSql.some((query) => query.trimStart().startsWith("WITH reset AS"))).toBe(false);
    await expectReplaceMatchesAgentSlice(db, fixture.taskId, frames.at(-1)?.agentPatch);
    expect(
      (await db.select().from(tasks).where(eq(tasks.id, fixture.taskId)))[0]?.redNotifiedAt,
    ).toBeNull();
    await db.transaction(async (tx) => {
      const locked = await lockLifecycleTaskPrefixState(tx, fixture.taskId);
      if (!locked?.state) throw new Error("missing prefix");
      const prefix = lifecycleTaskPrefixFromLockedRows(tx, { id: fixture.taskId }, locked.state);
      await expect(
        boundary.captureCommittedBatchInTransaction(tx, [{ taskId: "foreign", sources: [] }], {
          lockedTaskPrefix: prefix,
        }),
      ).rejects.toThrow("Task capture prefix does not match");
      await tx.transaction(async (child) => {
        await expect(
          boundary.captureCommittedBatchInTransaction(
            child,
            [{ taskId: fixture.taskId, sources: [] }],
            { lockedTaskPrefix: prefix },
          ),
        ).rejects.toThrow("Task capture prefix does not match");
      });
    });
  });

  it("reconciles a captured unchanged snapshot before suppressing its entity frame", async () => {
    const { db, fixture, boundary, frames } = await setup();
    await db
      .update(agents)
      .set({ state: "errored", stoppedAt: NOW })
      .where(eq(agents.id, fixture.coordinator.id));
    boundary.evict([fixture.taskId]);
    await warm(db, boundary, fixture.taskId);
    expect(await db.select().from(userNotifications)).toEqual([]);
    // Capture adopts the owner's cursor, even when it equals the resident version.
    await boundary.settle(
      db.transaction((tx) =>
        boundary.captureCommittedBatchInTransaction(tx, [
          { taskId: fixture.taskId, sources: ["agents.live"] },
        ]),
      ),
      [fixture.taskId],
    );
    expect(frames).toEqual([]);
    expect((await db.select().from(userNotifications))[0]).toMatchObject({
      category: "taskErrored",
      state: "pending",
    });
    boundary.evict([fixture.taskId]);
  });

  it("versions an action-only question claim and emits an empty entity patch", async () => {
    const { db, fixture, store, boundary, frames } = await setup();
    const questionId = "question-action-only";
    await db.insert(todos).values({
      id: questionId,
      taskId: fixture.taskId,
      seq: 1,
      content: "Ship it?",
      kind: "question",
      targetType: "user",
      targetUser: "testuser",
      targetUserId: fixture.userId,
    });
    // The owner row predates the warmed entity for this focused mutation.
    store.clear();
    await warm(db, boundary, fixture.taskId);
    const before = store.get(fixture.taskId)?.entity;

    const first = await claimPendingAnswer(
      db,
      {
        taskId: fixture.taskId,
        todoId: questionId,
        answers: ["yes"],
        byUserId: fixture.userId,
        byUserName: "testuser",
        via: "slack",
        now: () => new Date(1),
      },
      { boundary },
    );

    expect(first.status).toBe("claimed");
    expect(frames).toHaveLength(1);
    expect(frames[0]?.entity).toEqual({});
    expect(frames[0]?.lazySlices).toEqual(["todos"]);
    expect(frames[0]?.actions).toEqual(["task.actions"]);
    expect(frames[0]?.toVersion).toBe((before?.version ?? 0) + 1);
    expect(store.get(fixture.taskId)?.entity).toEqual({
      ...before,
      version: frames[0]?.toVersion,
    });
    await assertResidentMatchesDatabase(db, store, fixture.taskId);

    const afterClaim = store.get(fixture.taskId);
    const [versionAfterClaim] = await db
      .select({ value: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    const repeated = await claimPendingAnswer(
      db,
      {
        taskId: fixture.taskId,
        todoId: questionId,
        answers: ["no"],
        byUserId: fixture.userId,
        byUserName: "testuser",
        via: "slack",
        now: () => new Date(2),
      },
      { boundary },
    );

    expect(repeated.status).toBe("resume");
    expect(frames).toHaveLength(1);
    expect(store.get(fixture.taskId)).toEqual(afterClaim);
    const [versionAfterRepeat] = await db
      .select({ value: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    expect(versionAfterRepeat).toEqual(versionAfterClaim);
  });

  it("versions a goal parent when child membership changes", async () => {
    const { db, fixture, store, boundary, frames } = await setup();
    const child = { taskId: "goal-child-task", projectId: fixture.projectId };
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: child.taskId,
        projectId: fixture.projectId,
        number: 2,
        workflowId: fixture.workflowId,
        slug: "goal-child",
        title: "Goal child",
        content: "Goal child",
        deliveryCode: "required",
        resultRequirement: "required",
        createdBy: fixture.userId,
      }),
      commandId: "test:goal-child-task",
      ingress: "browser",
      receipt: { scope: "project", scopeId: fixture.projectId },
    });
    await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
    await db.transaction(async (tx) => {
      await Promise.resolve();
      registerTaskCardUpsert(
        tx,
        {
          taskId: fixture.taskId,
          projectId: fixture.projectId,
        },
        { touchUpdatedAt: false, boundaryFrame: true },
      );
      registerTaskCardUpsert(tx, child, { touchUpdatedAt: false, boundaryFrame: true });
    });
    store.clear();
    await warm(db, boundary, fixture.taskId);
    await warm(db, boundary, child.taskId);

    const transaction = db.transaction((tx) =>
      boundary.mutateBatchInTransaction(tx, [child.taskId, fixture.taskId], async (ownerTx) => {
        await updateTaskPolicy(ownerTx, child.taskId, { goalTaskId: fixture.taskId });
        return {
          value: null,
          targets: [
            { taskId: child.taskId, sources: ["tasks.goal_task"] },
            { taskId: fixture.taskId, sources: ["tasks.goal_task"] },
          ],
        };
      }),
    );
    await boundary.settle(transaction, [fixture.taskId, child.taskId]);

    expect(frames.find((frame) => frame.taskId === child.taskId)?.entity).toEqual({
      goalTaskId: fixture.taskId,
      parentTaskId: fixture.taskId,
    });
    expect(frames.find((frame) => frame.taskId === fixture.taskId)).toMatchObject({
      entity: {},
      actions: ["task.actions"],
    });
    await Promise.all([
      assertResidentMatchesDatabase(db, store, fixture.taskId),
      assertResidentMatchesDatabase(db, store, child.taskId),
    ]);
  });

  it("binds repeated same-task mutations and same-cursor capture into a contiguous frame chain", async () => {
    const { db, fixture, boundary, store, frames } = await setup();
    const before = store.get(fixture.taskId)?.entity.version;
    const commits = await db.transaction(async (tx) => {
      const first = await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "first prepared title" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
      expect(() => first.installs[0]?.frame?.toVersion).toThrow("not bound");
      await tx.update(tasks).set({ brief: "captured brief" }).where(eq(tasks.id, fixture.taskId));
      const capture = await boundary.captureCommittedBatchInTransaction(tx, [
        { taskId: fixture.taskId, sources: ["tasks.brief"] },
      ]);
      const second = await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "second prepared title" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
      return [first, capture, second];
    });
    expect(frames).toHaveLength(2);
    expect(frames[0]?.fromVersion).toBe(before);
    expect(frames[1]?.fromVersion).toBe(frames[0]?.toVersion);
    expect(frames[0]?.entity).toMatchObject({
      title: "first prepared title",
      briefExcerpt: "captured brief",
    });
    expect(frames[1]?.entity).toEqual({ title: "second prepared title" });
    expect(commits[0]?.installs[0]?.suppressed).toBe(true);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("restores the staged pre-image and publication chain after savepoint rollback", async () => {
    const { db, fixture, boundary, store, frames } = await setup();
    await db.transaction(async (tx) => {
      await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx.update(tasks).set({ title: "kept" }).where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
      await expect(
        tx.transaction(async (child) => {
          await boundary.mutateInTransaction(child, fixture.taskId, async (ownerTx) => {
            await ownerTx
              .update(tasks)
              .set({ title: "discarded" })
              .where(eq(tasks.id, fixture.taskId));
            return { value: null, sources: ["tasks.title"] };
          });
          throw new Error("rollback child");
        }),
      ).rejects.toThrow("rollback child");
      await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx.update(tasks).set({ title: "final" }).where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
    });
    expect(frames).toHaveLength(2);
    expect(frames[1]?.fromVersion).toBe(frames[0]?.toVersion);
    expect(frames[1]?.entity).toEqual({ title: "final" });
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("suppresses a prepared install when its task is deleted before the final statement", async () => {
    const { db, fixture, boundary, store, frames } = await setup();
    const commit = await db.transaction(async (tx) => {
      const commit = await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx
          .update(tasks)
          .set({ title: "not published" })
          .where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
      registerTaskCardDelete(tx, fixture);
      await tx.delete(tasks).where(eq(tasks.id, fixture.taskId));
      return commit;
    });
    expect(commit.installs[0]?.frame).toBeNull();
    expect(commit.installs[0]?.snapshot.entity.version).toBeNull();
    expect(frames).toEqual([]);
    expect(store.get(fixture.taskId)).toBeNull();
  });

  it("refreshes a prepared entity after a later owner write before binding its final cursor", async () => {
    const { db, fixture, boundary, store, frames } = await setup();
    const ref = await db.transaction(async (tx) => {
      await boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
        await ownerTx.update(tasks).set({ title: "prepared" }).where(eq(tasks.id, fixture.taskId));
        return { value: null, sources: ["tasks.title"] };
      });
      await tx.update(tasks).set({ brief: "late owner write" }).where(eq(tasks.id, fixture.taskId));
      await declareTaskEntitySources(tx, fixture.taskId, ["tasks.brief"]);
      return recordTaskCardUpsert(tx, { ...fixture, writerKind: "task" });
    });
    expect(frames).toHaveLength(2);
    expect(frames[1]?.fromVersion).toBe(frames[0]?.toVersion);
    expect(frames[1]?.toVersion).toBe(ref.value);
    expect(frames[1]?.entity).toMatchObject({ briefExcerpt: "late owner write" });
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });

  it("captures a demand-only owner cursor and its final task activity timestamp", async () => {
    const { db, fixture, boundary, store, frames } = await setup();
    const commit = await db.transaction(async (tx) => {
      await tx
        .update(tasks)
        .set({ title: "owner before capture" })
        .where(eq(tasks.id, fixture.taskId));
      const ref = await recordTaskCardUpsert(tx, { ...fixture, writerKind: "task" });
      const captured = await boundary.captureCommittedBatchInTransaction(tx, [
        { taskId: fixture.taskId, sources: ["tasks"] },
      ]);
      const fill = await boundary.fillInTransaction(tx, fixture.taskId);
      expect(() => fill?.entity.version).toThrow("not bound");
      return { captured, ref, fill };
    });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.toVersion).toBe(commit.ref.value);
    expect(commit.fill?.entity.version).toBe(commit.ref.value);
    await assertResidentMatchesDatabase(db, store, fixture.taskId);
  });
});
