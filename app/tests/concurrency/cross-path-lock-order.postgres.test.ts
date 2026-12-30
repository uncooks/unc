import { createTestRuntime } from "../helpers/runtime-fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  seedMemoryStageFixture,
  siblingMemoryStageFixture,
  stagedWrite,
} from "../helpers/memory-stage-postgres";
import { expectRowLockWait, nowaitProbe } from "../helpers/postgres-lock-probes";
import { migrationStatements } from "../helpers/migration-sql";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { agents, runtimes, tasks, taskEffects } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { mcpCreateGoalChild } from "@/server/engine/goal-tools";
import { cascadeGoalTerminal } from "@/server/engine/goal-terminal-cascade";
import { lockProjectArtifactDeletion } from "@/server/artifacts/project-serial";
import { preDeleteWave1ProjectData } from "@/server/db/wave1-deletion";
import { accountIntegrations, projectIntegrations } from "@/server/db/schema";
import { openRound } from "@/server/engine/validation-rounds";
import {
  backfillTerminalTeardownEffects,
  terminalTeardownBackfillKey,
} from "@/server/engine/terminal-teardown-backfill";
import { failEffect } from "@/server/task-state/effects/lease";
import { settleEffectOwnerMutation } from "@/server/task-state/effects/settlement";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { resolveTaskState } from "@/server/task-state/resolve";
import { commitTaskCardMutation } from "@/server/task-state/card-publication";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { taskCreationPolicy } from "@/lib/task-policy";
import { taskStatusSql } from "../helpers/task-lifecycle";
import {
  mcpTaskState,
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  runPostgresCleanup,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { flushBackgroundWork } from "@/server/engine/background";

const runtimeAuthority = vi.hoisted(() => ({
  enabled: false,
  connectionId: "cross-path-runtime-connection",
  activeConnectionSeq: 1,
}));

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    authorityForRuntime: vi.fn((runtimeId: string) =>
      runtimeAuthority.enabled
        ? {
            runtimeId,
            connectionId: runtimeAuthority.connectionId,
            activeConnectionSeq: runtimeAuthority.activeConnectionSeq,
            assertHeld: vi.fn(() => Promise.resolve()),
            async runFenced<T>(
              db: AppDb,
              fn: (tx: AppDbOrTx) => Promise<T>,
            ): Promise<T | undefined> {
              return db.transaction(fn);
            },
          }
        : null,
    ),
    runtimeHasCapability: vi.fn(() => true),
  });
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      (...args: Parameters<typeof actual.sendRuntimeCommand>) => acceptRuntimeCommand(...args),
    ),
  };
});

// The concurrency lane never loads the real model (the runner sets
// SKIP_EMBED_TESTS). save_memory embeds before it takes its task locks, so a
// cold model load would hold the staged write short of the lock past the
// blocked-wait deadline. It gets a fixed unit vector.
vi.mock("@/server/engine/memory/embedding/embed", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/engine/memory/embedding/embed")>();
  const vector = (): number[] => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
  return {
    ...original,
    embed: (texts: string[]) => Promise.resolve(texts.map(() => vector())),
    embedOne: () => Promise.resolve(vector()),
  };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function expectNotDeadlock(result: { status: "fulfilled" } | PromiseRejectedResult): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

interface GoalFixture {
  s: ScaffoldResult;
  runtimeId: string;

  session: ReturnType<typeof buildMcpSession>;
}

describePostgres("cross-path canonical lock order", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "cross_path_locks", schema: { kind: "app" } });
    seeder = await env.session("cross-path-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });
  // Only the database is shared. Each case owns its sessions and closes them when it ends,
  // so finished cases' idle backends do not accumulate until the file's teardown.
  const actors: PostgresSession[] = [];
  async function caseSession(name: string, options?: Parameters<PostgresTestEnv["session"]>[1]) {
    const actor = await env.session(name, options);
    actors.push(actor);
    return actor;
  }
  afterEach(async () => {
    await runPostgresCleanup([
      flushBackgroundWork,
      ...actors.splice(0).map((actor) => () => actor.end()),
    ]);
  });

  async function holdProjectCardCounter(holder: PostgresSession, projectId: string): Promise<void> {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT seq FROM project_task_card_counters WHERE project_id = $1 FOR UPDATE",
      [projectId],
    );
  }

  async function seedGoalFixture(): Promise<GoalFixture> {
    const s = await scaffoldTask(seeder.db, {
      freezeGitExecution: true,
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
      taskSlug: `goal-${ulid()}`,
    });
    const runtimeId = ulid();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: `goal runtime ${runtimeId}`,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      activeConnectionId: runtimeAuthority.connectionId,
      activeConnectionSeq: runtimeAuthority.activeConnectionSeq,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ],
    });
    await connectTestRuntime(seeder.db, runtimeId);
    await seeder.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    await updateTaskPolicy(seeder.db, s.taskId, { kind: "goal" });

    return {
      s,
      runtimeId,

      session: buildMcpSession(s, "coordinator", {
        taskKind: "goal",
        taskState: mcpTaskState("running"),
        isGoalie: true,
        scopeTaskId: s.taskId,
      }),
    };
  }

  async function createChild(
    writer: PostgresSession,
    fixture: GoalFixture,
    title: string,
    hooks?: { afterSharedLocks?: () => void | Promise<void> },
  ) {
    return mcpCreateGoalChild(
      writer.db,
      fixture.session,
      { user_managed: false, title, assignment: "Implement the exact child", workflow: "W" },
      hooks,
    );
  }

  for (const first of ["child", "terminal"] as const) {
    it(`serializes goal-child creation with ${first}-first terminal cascade`, async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const fixture = await seedGoalFixture();
        const creator = await caseSession(`terminal-child-${first}-${String(attempt)}`);
        const terminal = await caseSession(`goal-terminal-${first}-${String(attempt)}`);
        const state = await resolveTaskState(terminal.db, fixture.s.taskId);
        if (state === null) throw new Error("goal state missing");
        const close = () =>
          claimTaskCloseTransition(terminal.db, fixture.s.taskId, {
            status: "cancelled",
            cause: "user",
            commandId: `cancel-goal-${ulid()}`,
            ingress: "browser",
            expectedRevision: state.revision,
          });

        let creation: ReturnType<typeof createChild>;
        let closure: ReturnType<typeof close>;
        if (first === "child") {
          const locked = deferred();
          const release = deferred();
          creation = createChild(creator, fixture, `before-terminal-${String(attempt)}`, {
            afterSharedLocks: async () => {
              locked.resolve();
              await release.promise;
            },
          });
          await locked.promise;
          closure = close();
          expect(await env.waitUntilBlocked(terminal)).toContain(creator.pid);
          release.resolve();
        } else {
          const holder = await caseSession(`terminal-card-holder-${String(attempt)}`);
          await holdProjectCardCounter(holder, fixture.s.projectId);
          closure = close();
          expect(await env.waitUntilBlocked(terminal)).toContain(holder.pid);
          creation = createChild(creator, fixture, `after-terminal-${String(attempt)}`);
          expect(await env.waitUntilBlocked(creator)).not.toHaveLength(0);
          await holder.query("COMMIT");
        }

        const results = await Promise.allSettled([creation, closure]);
        for (const result of results) expectNotDeadlock(result);
        expect(results[1].status).toBe("fulfilled");
        expect(results[0].status).toBe(first === "child" ? "fulfilled" : "rejected");
        if (first === "terminal") {
          if (results[0].status !== "rejected") {
            throw new Error("terminal-first child creation unexpectedly committed");
          }
          expect(String(results[0].reason)).toMatch(/no longer executing/i);
        }
        const [goal] = await seeder.db
          .select({ status: taskStatusSql })
          .from(tasks)
          .where(eq(tasks.id, fixture.s.taskId));
        expect(goal?.status).toBe("cancelled");
        const children = await seeder.db
          .select({ status: taskStatusSql })
          .from(tasks)
          .where(eq(tasks.goalTaskId, fixture.s.taskId));
        if (first === "terminal") {
          expect(children).toEqual([]);
        } else {
          expect(children).toEqual([{ status: "cancelled" }]);
        }
        const liveChildren = await seeder.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.goalTaskId, fixture.s.taskId), eq(taskStatusSql, "created")));
        expect(liveChildren).toEqual([]);
        const runnable = await seeder.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .innerJoin(tasks, eq(tasks.id, taskEffects.taskId))
          .where(
            and(
              eq(tasks.goalTaskId, fixture.s.taskId),
              sql`${taskEffects.effectKind} IN ('runtime_spawn', 'runtime_wake', 'agent_spawn_request')`,
              sql`${taskEffects.state} IN ('pending', 'leased')`,
            ),
          );
        expect(runnable).toEqual([]);
        // Both operations settled: close this attempt's sessions before the next one opens more.
        await runPostgresCleanup([
          flushBackgroundWork,
          ...actors.splice(0).map((actor) => () => actor.end()),
        ]);
      }
    });
  }

  it("does not prelock the project card counter for a completed teardown continuation", async () => {
    const fixture = await seedGoalFixture();
    await claimTaskCloseTransition(seeder.db, fixture.s.taskId, {
      status: "cancelled",
      cause: "user",
      commandId: `browser:cancel-for-backfill:${fixture.s.taskId}`,
      ingress: "browser",
    });
    const closed = await resolveTaskState(seeder.db, fixture.s.taskId);
    if (closed === null) throw new Error("closed state missing");

    const holder = await caseSession("teardown-card-holder");
    const writer = await caseSession("teardown-backfill");
    await holdProjectCardCounter(holder, fixture.s.projectId);

    try {
      await expect(
        backfillTerminalTeardownEffects(writer.db, {
          taskId: fixture.s.taskId,
          originCycle: closed.cycle,
        }),
      ).resolves.toEqual({ outcome: "complete" });
    } finally {
      await holder.query("COMMIT");
    }
  });
  describe("teardown continuation restart migration", () => {
    const leaseToken = "teardown-worker";

    /** A closed goal whose continuation is leased 25 hours into a 24-hour retry episode. */
    async function seedStalledContinuation() {
      const { s } = await seedGoalFixture();
      await claimTaskCloseTransition(seeder.db, s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `browser:cancel-for-restart:${s.taskId}`,
        ingress: "browser",
      });
      const closed = await resolveTaskState(seeder.db, s.taskId);
      if (closed === null) throw new Error("closed state missing");
      const repairKey = terminalTeardownBackfillKey(s.taskId);
      const [effect] = await seeder.db
        .insert(taskEffects)
        .values({
          id: ulid(),
          originKey: `lifecycle:${closed.transitionId}`,
          taskId: s.taskId,
          effectKind: "db_repair",
          target: s.taskId,
          state: "leased",
          leaseToken,
          leaseExpiresAt: sql`clock_timestamp() + interval '1 hour'`,
          attemptState: "dispatched",
          attempts: 290,
          retryAttempts: 290,
          retryFirstFailedAt: sql`clock_timestamp() - interval '25 hours'`,
          retryLastError: "Internal server error",
          originCycle: closed.cycle,
          payload: { repairKey },
        })
        .returning();
      if (!effect) throw new Error("continuation missing");
      return { taskId: s.taskId, effect };
    }
    async function migrate(session: PostgresSession, beforeCommit?: () => Promise<void>) {
      await session.db.transaction(async (tx) => {
        for (const statement of migrationStatements("_rearm_terminal_teardown_backfills"))
          await tx.execute(sql.raw(statement));
        await beforeCommit?.();
      });
    }
    const fail = (effect: typeof taskEffects.$inferSelect) => ({
      effect,
      leaseToken,
      error: "Internal server error",
      reconciliation: null,
    });
    const read = async (id: string) =>
      (await seeder.db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0];

    it("restarts the row a settlement ahead of it marked dead", async () => {
      const { taskId, effect } = await seedStalledContinuation();
      const settler = await caseSession("teardown-settler-first");
      const migrator = await caseSession("teardown-migrator-second");
      const settled = deferred();
      const release = deferred();
      let settledState: string | undefined;
      const settlement = settleEffectOwnerMutation(settler.db, effect, async (tx) => {
        const result = await failEffect(tx, fail(effect));
        const [row] = await tx.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        settledState = row?.state;
        settled.resolve();
        await release.promise;
        return result;
      });
      const observedSettlement = Promise.allSettled([settlement]);
      await Promise.race([settled.promise, settlement]);
      const migration = migrate(migrator);
      const observedMigration = Promise.allSettled([migration]);
      try {
        expect(settledState).toBe("dead");
        await expectRowLockWait(
          env,
          migrator,
          settler,
          { table: "tasks", ids: [taskId] },
          { operation: migration },
        );
      } finally {
        release.resolve();
        await Promise.all([observedSettlement, observedMigration]);
      }
      await Promise.all([settlement, migration]);
      expect(await read(effect.id)).toMatchObject({
        state: "pending",
        leaseToken: null,
        attempts: 0,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryGaveUpAt: null,
      });
    });

    it("makes a settlement behind it start a fresh retry episode", async () => {
      const { taskId, effect } = await seedStalledContinuation();
      const migrator = await caseSession("teardown-migrator-first");
      const settler = await caseSession("teardown-settler-second");
      const migrated = deferred();
      const release = deferred();
      const migration = migrate(migrator, async () => {
        migrated.resolve();
        await release.promise;
      });
      const observedMigration = Promise.allSettled([migration]);
      await Promise.race([migrated.promise, migration]);
      const settlement = failEffect(settler.db, fail(effect));
      const observedSettlement = Promise.allSettled([settlement]);
      try {
        await expectRowLockWait(
          env,
          settler,
          migrator,
          { table: "tasks", ids: [taskId] },
          { operation: settlement },
        );
      } finally {
        release.resolve();
        await Promise.all([observedMigration, observedSettlement]);
      }
      await Promise.all([migration, settlement]);
      const row = await read(effect.id);
      expect(row).toMatchObject({ state: "pending", retryAttempts: 1, retryGaveUpAt: null });
      expect(row?.retryFirstFailedAt?.getTime()).toBeGreaterThan(
        effect.retryFirstFailedAt?.getTime() ?? Infinity,
      );
    });
  });
  it("leaves the goal card unchanged when a cascade has no descendants", async () => {
    const fixture = await seedGoalFixture();
    const holder = await caseSession("empty-cascade-card-holder");
    const cascader = await caseSession("empty-goal-cascade");
    const [before] = await seeder.db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.s.taskId));
    await holdProjectCardCounter(holder, fixture.s.projectId);
    try {
      await cascadeGoalTerminal(cascader.db, { id: fixture.s.taskId }, null, "cancelled");
      const [after] = await seeder.db
        .select({ seq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, fixture.s.taskId));
      expect(after).toEqual(before);
    } finally {
      await holder.query("COMMIT");
    }
  });

  /**
   * A create carrying `relatedTaskId` ends by invalidating the related task's
   * frozen Result, which locks that task row. Allocating the new card first
   * would put the counter above that row while a parent writer holds the row
   * and waits for the counter.
   */
  it("locks the related task before a create takes the project card counter", async () => {
    const parent = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `rel-p-${ulid().slice(-12)}`,
    });
    const writer = await caseSession("related-parent-writer");
    const creator = await caseSession("related-creator");
    const held = deferred();
    const release = deferred();

    // Holds the parent row, and asks for the counter only once released.
    const parentMutation = commitTaskCardMutation(
      writer.db,
      { projectId: parent.projectId, taskId: parent.taskId, writerKind: "task", signals: [] },
      async (tx) => {
        await tx.update(tasks).set({ brief: "parent moved" }).where(eq(tasks.id, parent.taskId));
        held.resolve();
        await release.promise;
      },
    );
    await held.promise;

    const childId = ulid();
    const creation = creator.db.transaction((tx) =>
      createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy({
          id: childId,
          projectId: parent.projectId,
          number: 5_000,
          kind: "regular",
          ...taskCreationPolicy({ product: "code" }),
          workflowId: parent.workflowId,
          relatedTaskId: parent.taskId,
          slug: `rel-child-${childId.slice(-12)}`,
          title: "Related child",
          content: "Child of the parent task",
          baseBranch: "main",
          createdBy: parent.userId,
          requirePlanApproval: false,
        }),
        commandId: `create-related-${ulid()}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: parent.projectId },
      }),
    );
    expect(await env.waitUntilBlocked(creator)).toContain(writer.pid);
    release.resolve();

    // A create that takes the counter first parks on the parent row holding it,
    // and the parent writer then asks for that counter: 40P01, one side dead.
    const results = await Promise.allSettled([parentMutation, creation]);
    for (const result of results) expectNotDeadlock(result);
    if (results[0].status !== "fulfilled") throw results[0].reason;
    if (results[1].status !== "fulfilled") throw results[1].reason;
    const [child] = await seeder.db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, childId));
    expect(child?.cardChangeSeq).not.toBeNull();
    await Promise.all([writer.end(), creator.end()]);
  });

  /**
   * Deletion cannot see an uncommitted task insert, so scanning task rows is
   * not enough: the project row is the fence a `tasks` insert takes a key-share
   * lock on. Taking it before the counter is what keeps the creator, which is
   * about to ask for that counter, from deadlocking with the deletion.
   */
  it("fences an in-flight task insert before deletion takes the card counter", async () => {
    const target = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `del-fence-${ulid().slice(-12)}`,
    });
    const creator = await caseSession("deletion-fence-creator");
    const deleter = await caseSession("deletion-fence-deleter");
    const inserted = deferred();
    const release = deferred();

    const taskId = ulid();
    const creation = creator.db.transaction((tx) =>
      createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: target.projectId,
          number: 6_000,
          kind: "regular",
          ...taskCreationPolicy({ product: "code" }),
          workflowId: target.workflowId,
          slug: `del-child-${taskId.slice(-12)}`,
          title: "Racing insert",
          content: "Inserted while deletion locks",
          baseBranch: "main",
          createdBy: target.userId,
          requirePlanApproval: false,
        }),
        commandId: `create-fenced-${ulid()}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: target.projectId },
        beforeCardAllocation: async () => {
          inserted.resolve();
          await release.promise;
          return null;
        },
      }),
    );
    await inserted.promise;

    const deletion = deleter.db.transaction((tx) =>
      lockProjectArtifactDeletion(tx, [target.projectId]),
    );
    expect(await env.waitUntilBlocked(deleter)).toContain(creator.pid);
    release.resolve();

    const results = await Promise.allSettled([creation, deletion]);
    for (const result of results) expectNotDeadlock(result);
    if (results[0].status !== "fulfilled") throw results[0].reason;
    if (results[1].status !== "fulfilled") throw results[1].reason;
    await Promise.all([creator.end(), deleter.end()]);
  });

  /**
   * `beginResultCardDeletion` reaches the project row through the
   * installation and binding rows, in its own earlier transaction. A deletion
   * that grabbed the project row first would hold it while asking for those
   * same integration rows inside `preDeleteWave1ProjectData`, and a peer
   * deletion still inside the fence holds them while asking for the project.
   */
  it("takes the integration deletion graph before the project row", async () => {
    const target = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `del-graph-${ulid().slice(-12)}`,
    });
    const installationId = ulid();
    await seeder.db.insert(accountIntegrations).values({
      id: installationId,
      accountId: target.accountId,
      provider: "slack",
      displayName: "Deletion order workspace",
      createdBy: target.userId,
    });
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: target.accountId,
      name: "Binding runtime",
    });
    await seeder.db.insert(projectIntegrations).values({
      id: ulid(),
      accountId: target.accountId,
      projectId: target.projectId,
      accountIntegrationId: installationId,
      runtimeId,
      workflowId: target.workflowId,
      createdBy: target.userId,
    });

    const peer = await caseSession("deletion-graph-peer");
    const deleter = await caseSession("deletion-graph-deleter");
    // The report fence's order: installation row, then binding, then project.
    await peer.query("BEGIN");
    await peer.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      installationId,
    ]);

    const deletion = deleter.db.transaction(async (tx) => {
      await lockProjectArtifactDeletion(tx, [target.projectId]);
      await preDeleteWave1ProjectData(tx, [target.projectId]);
    });
    expect(await env.waitUntilBlocked(deleter)).toContain(peer.pid);
    // Waiting on the installation row before it took anything of its own: the
    // project counter is still free, so a probe does not queue behind it.
    const probe = await caseSession("deletion-graph-probe");
    await probe.query("BEGIN");
    // Fails loudly instead of hanging when the counter is already taken.
    await probe.query("SET LOCAL statement_timeout = '5s'");
    await probe.query(
      "SELECT seq FROM project_task_card_counters WHERE project_id = $1 FOR UPDATE",
      [target.projectId],
    );
    await env.assertNotBlocked(probe);
    await probe.query("COMMIT");
    await probe.end();

    // The deleter holds no project row yet, so the fence still closes.
    await peer.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [target.projectId]);
    await peer.query("COMMIT");

    const settled = await Promise.allSettled([deletion]);
    for (const result of settled) expectNotDeadlock(result);
    if (settled[0].status !== "fulfilled") throw settled[0].reason;
    await Promise.all([peer.end(), deleter.end()]);
  });

  it("takes runtime capacity before validator agent and target task rows", async () => {
    const s = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
      taskSlug: `validation-lock-${ulid().slice(-8)}`,
    });
    const runtimeId = ulid();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: `validation runtime ${runtimeId}`,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ],
    });
    await connectTestRuntime(seeder.db, runtimeId);
    const topology = await createValidatorTopology(seeder.db, s, {
      count: 1,
      runtimeIds: [runtimeId],
      state: "working",
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator lock-order fixture missing");
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      taskId: s.taskId,
      planId,
      content: "Validate runtime-first admission",
    });
    const deleter = await caseSession("runtime-terminalize");
    const admitter = await caseSession("round-admission");

    await deleter.query("BEGIN");
    await deleter.query("SET LOCAL statement_timeout = '3s'");
    await deleter.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE", [runtimeId]);

    const admission = openRound(admitter.db, {
      target: { kind: "plan", taskId: s.taskId, planId },
      requester: { kind: "system", validatorOwnerTaskId: s.taskId },
      passes: [
        {
          roleSlug: validator.roleName,
          assignment: "Validate the exact plan",
          purpose: "fresh",
        },
      ],
      commandId: `runtime-first-round-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(admitter)).toContain(deleter.pid);

    await deleter.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [validator.agent.id]);
    await deleter.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
    await deleter.query("COMMIT");

    const settled = await Promise.allSettled([admission]);
    for (const result of settled) expectNotDeadlock(result);
    expect(settled[0].status).toBe("fulfilled");
    await Promise.all([deleter.end(), admitter.end()]);
  });
  it("a goal-child stage write waits on the goal owner before taking its child row, without a project lock", async () => {
    const f = await seedMemoryStageFixture(seeder),
      child = await siblingMemoryStageFixture(seeder, f);
    await seeder.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, f.scaffold.taskId));
    await seeder.db
      .update(tasks)
      .set({ goalTaskId: f.scaffold.taskId, parentTaskId: f.scaffold.taskId })
      .where(eq(tasks.id, child.scaffold.taskId));
    const holder = await caseSession("goal memory owner holder"),
      writer = await caseSession("child stage writer");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.scaffold.taskId]);
    const writing = stagedWrite(writer, child, "save_memory", {
      description: "Child knowledge",
      content: "Reusable child knowledge",
      kind: f.kindName,
    });
    const observed = Promise.allSettled([writing]);
    try {
      expect(await env.waitUntilBlocked(writer, { operation: writing })).toContain(holder.pid);
      expect(
        await nowaitProbe(seeder, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          child.scaffold.taskId,
        ]),
      ).toBe("acquired");
      expect(
        await nowaitProbe(seeder, "SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT", [
          f.scaffold.projectId,
        ]),
      ).toBe("acquired");
    } finally {
      await holder.query("ROLLBACK");
      await observed;
    }
    const saved = await writing;
    expect(
      await env.readCommitted("SELECT owner_task_id FROM memory_stages WHERE id=$1", [
        saved.stageId,
      ]),
    ).toEqual([{ owner_task_id: child.scaffold.taskId }]);
  });
});
