import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as scheduledDispatch from "@/server/engine/scheduled-dispatch";
import * as dispatcher from "@/server/task-state/effects/dispatcher";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { runtimeAdmissionHooks } from "@/server/scheduler/admission";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { assertAdminOfAccount } from "@/server/trpc/access";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { memberRouter } from "@/server/trpc/routers/member";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedRuntimeEnv } from "../helpers/secrets";
import { insertTaskWithBaselineState, seedProjectFixture } from "../helpers/postgres-task-state";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

function callerContext(
  session: PostgresSession,
  { accountId, userId }: { accountId: string; userId: string },
) {
  const now = new Date();
  return {
    db: session.db,
    session: {
      session: {
        id: `member-runtime-${userId}`,
        userId,
        token: "test",
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describePostgres("member removal and runtime admission lock order", () => {
  let env: PostgresTestEnv, seed: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "member_runtime_order", schema: { kind: "app" } });
    seed = await env.session("member order seed");
  }, 180_000);
  afterAll(async () => env.destroy());

  it("prelocks reverse-insertion Dedicated runtimes in ascending id without 40P01", async () => {
    const f = await seedProjectFixture(seed);
    const targetId = `target-${f.userId}`,
      memberId = `member-${targetId}`;
    await seed.query("INSERT INTO users (id, name, email) VALUES ($1, $1, $2)", [
      targetId,
      `${targetId}@example.com`,
    ]);
    await seed.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now()), ($4, $2, $5, 'member', now())",
      [`owner-${f.userId}`, f.accountId, f.userId, memberId, targetId],
    );
    const low = `a-${targetId}`,
      high = `z-${targetId}`;
    for (const id of [high, low])
      await createTestRuntime(seed.db, {
        accountId: f.accountId,
        assigneeUserId: targetId,
        id,
      });
    await seed.query(
      "UPDATE runtimes SET status = 'connected', active_connection_id = 'order-session', active_connection_seq = 1, connection_lease_at = clock_timestamp() WHERE assignee_user_id = $1",
      [targetId],
    );
    const { runtimeId: shared } = await createTestRuntime(seed.db, { accountId: f.accountId });
    const creator = { ...f, userId: targetId };
    const dedicatedTask = await insertTaskWithBaselineState(seed, creator, { number: 1 });
    const sharedTask = await insertTaskWithBaselineState(seed, creator, { number: 2 });
    await seed.query("UPDATE tasks SET runtime_id = $1 WHERE id = $2", [low, dedicatedTask]);
    await seed.query("UPDATE tasks SET runtime_id = $1 WHERE id = $2", [shared, sharedTask]);
    const pass = await env.session("ascending runtime pass"),
      removal = await env.session("member removal"),
      probe = await env.session("runtime order probe");
    // Force the unordered production query to visit heap insertion order.
    await removal.query(
      "SET enable_indexscan = off; SET enable_bitmapscan = off; SET enable_indexonlyscan = off",
    );
    expect(
      (
        await removal.query<{ id: string }>("SELECT id FROM runtimes WHERE assignee_user_id = $1", [
          targetId,
        ])
      ).map((row) => row.id),
    ).toEqual([high, low]);
    const locked = barrier(),
      proceed = barrier();
    const admission = runtimeAdmissionHooks(
      {
        db: pass.db,
        runtimeId: low,
        leaseToken: "unused",
        authority: sessionAuthority(low, "order-session", 1),
        now: new Date(),
        passStartedAt: new Date(),
      },
      [high],
    );
    const passing = pass.db.transaction(async (tx) => {
      await lockRuntimeAuthorityGates(tx, [low, high]);
      await tx.execute(sql`SELECT id FROM runtimes WHERE id = ${low} FOR NO KEY UPDATE`);
      locked.release();
      await proceed.wait;
      await admission.prelock?.(tx);
    });
    await locked.wait;
    const deleting = memberRouter
      .createCaller(callerContext(removal, f))
      .remove({ accountId: f.accountId, memberId });
    try {
      expect(await env.waitUntilBlocked(removal)).toContain(pass.pid);
      // The second runtime must remain unlocked while removal waits on the first.
      await probe.query("BEGIN");
      await expect(
        probe.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE NOWAIT", [high]),
      ).resolves.toEqual([{ id: high }]);
    } finally {
      await probe.query("ROLLBACK");
      proceed.release();
      await Promise.allSettled([passing, deleting]);
    }
    await expect(passing).resolves.toBeUndefined();
    await expect(deleting).resolves.toEqual({ removed: true });
    expect(await env.readCommitted("SELECT id FROM members WHERE id = $1", [memberId])).toEqual([]);
    expect(
      await env.readCommitted(
        "SELECT id, status, active_connection_id FROM runtimes WHERE assignee_user_id = $1 ORDER BY id",
        [targetId],
      ),
    ).toEqual([]);
    expect(
      await env.readCommitted("SELECT runtime_id FROM tasks WHERE id = $1", [dedicatedTask]),
    ).toEqual([{ runtime_id: null }]);
    expect(
      await env.readCommitted("SELECT runtime_id FROM tasks WHERE id = $1", [sharedTask]),
    ).toEqual([{ runtime_id: shared }]);
  });

  async function seedMemberships(role: "member" | "admin") {
    const f = await seedProjectFixture(seed);
    const targetId = `target-${f.userId}`;
    const memberId = `member-${targetId}`;
    await seed.query("INSERT INTO users (id, name, email) VALUES ($1, $1, $2)", [
      targetId,
      `${targetId}@example.com`,
    ]);
    await seed.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now()), ($4, $2, $5, $6, now())",
      [`owner-${f.userId}`, f.accountId, f.userId, memberId, targetId, role],
    );
    return { f, targetId, memberId };
  }

  it("rescans and deletes a Dedicated runtime committed while removal waits on the assignee", async () => {
    const { f, targetId, memberId } = await seedMemberships("member");
    const creator = await env.session("runtime creator");
    const removal = await env.session("assignee offboarding");
    const inserted = barrier();
    const commit = barrier();
    const transaction = creator.db.transaction.bind(creator.db);
    const pause = vi.spyOn(creator.db, "transaction").mockImplementation((run, config) =>
      transaction(async (tx) => {
        const result = await run(tx);
        inserted.release();
        await commit.wait;
        return result;
      }, config),
    );
    const creating = runtimeRouter.createCaller(callerContext(creator, f)).create({
      accountId: f.accountId,
      assigneeUserId: targetId,
      name: "Concurrent Dedicated",
    });
    const creation = Promise.allSettled([creating]);
    let removalResult: Promise<PromiseSettledResult<{ removed: boolean }>[]> | undefined;
    try {
      await Promise.race([inserted.wait, creating]);
      expect(
        await env.readCommitted("SELECT id FROM runtimes WHERE account_id = $1", [f.accountId]),
      ).toEqual([]);
      const deleting = memberRouter.createCaller(callerContext(removal, f)).remove({
        accountId: f.accountId,
        memberId,
      });
      removalResult = Promise.allSettled([deleting]);
      expect(await env.waitUntilBlocked(removal, { operation: deleting })).toContain(creator.pid);
      commit.release();
      const created = await creating;
      expect(created).toMatchObject({ assigneeUserId: targetId, kind: "dedicated" });
      await expect(deleting).resolves.toEqual({ removed: true });
      expect(await env.readCommitted("SELECT id FROM members WHERE id = $1", [memberId])).toEqual(
        [],
      );
      expect(
        await env.readCommitted("SELECT id FROM runtimes WHERE account_id = $1", [f.accountId]),
      ).toEqual([]);
    } finally {
      commit.release();
      await creation;
      await removalResult;
      pause.mockRestore();
    }
  });

  it.each(["create", "delete"] as const)(
    "rejects runtime %s when an authorized admin is offboarded before the mutation transaction",
    async (operation) => {
      const { f, targetId, memberId } = await seedMemberships("admin");
      const { runtimeId } = await createTestRuntime(seed.db, { accountId: f.accountId });
      const actor = await env.session(`runtime ${operation} administrator`);
      const removal = await env.session(`runtime ${operation} offboarding`);
      const atTransaction = barrier();
      const proceed = barrier();
      const transaction = actor.db.transaction.bind(actor.db);
      const pause = vi.spyOn(actor.db, "transaction").mockImplementation(async (run, config) => {
        atTransaction.release();
        await proceed.wait;
        return transaction(run, config);
      });
      // This read establishes the preflight authority without holding it across offboarding.
      await assertAdminOfAccount(actor.db, targetId, f.accountId);
      const caller = runtimeRouter.createCaller(callerContext(actor, { ...f, userId: targetId }));
      const mutation =
        operation === "create"
          ? caller.create({ accountId: f.accountId, name: "Revoked admin runtime" })
          : caller.delete({ id: runtimeId });
      const settled = Promise.allSettled([mutation]);
      try {
        await Promise.race([atTransaction.wait, mutation]);
        await expect(
          memberRouter.createCaller(callerContext(removal, f)).remove({
            accountId: f.accountId,
            memberId,
          }),
        ).resolves.toEqual({ removed: true });
        proceed.release();
        await expect(mutation).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Only organization admins can create or remove runtimes",
        });
        expect(
          await env.readCommitted("SELECT id FROM runtimes WHERE account_id = $1", [f.accountId]),
        ).toEqual([{ id: runtimeId }]);
      } finally {
        proceed.release();
        await settled;
        pause.mockRestore();
      }
    },
  );

  it("refuses to remove a member and their Dedicated runtime if the acting admin is demoted", async () => {
    const { f, targetId: adminId, memberId: adminMemberId } = await seedMemberships("admin");
    const userId = `assignee-${f.userId}`;
    const memberId = `member-${userId}`;
    await seed.query("INSERT INTO users (id, name, email) VALUES ($1, $1, $2)", [
      userId,
      `${userId}@example.com`,
    ]);
    await seed.query(
      "INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', now())",
      [memberId, f.accountId, userId],
    );
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: f.accountId,
      assigneeUserId: userId,
    });
    await seedRuntimeEnv(seed.db, {
      accountId: f.accountId,
      runtimeId,
      env: { TEST_TOKEN: "retain this sealed token" },
    });
    const readEnv = () =>
      env.readCommitted(
        "SELECT id, ciphertext FROM secrets WHERE scope = 'runtime' AND scope_id = $1",
        [runtimeId],
      );
    const sealed = await readEnv();
    expect(sealed).toHaveLength(1);

    const admin = await env.session("member removal as administrator");
    const owner = await env.session("demote administrator");
    const demotionStaged = barrier();
    const commitDemotion = barrier();
    const demotion = owner.db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE members SET role = 'member' WHERE id = ${adminMemberId}`);
      demotionStaged.release();
      await commitDemotion.wait;
    });
    const demotionSettled = Promise.allSettled([demotion]);
    let removalSettled: Promise<PromiseSettledResult<{ removed: boolean }>[]> | undefined;
    try {
      await Promise.race([demotionStaged.wait, demotion]);
      const removal = memberRouter
        .createCaller(callerContext(admin, { ...f, userId: adminId }))
        .remove({ accountId: f.accountId, memberId });
      removalSettled = Promise.allSettled([removal]);
      expect(await env.waitUntilBlocked(admin, { operation: removal })).toContain(owner.pid);
      commitDemotion.release();
      await demotion;
      await expect(removal).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      commitDemotion.release();
      await Promise.all([demotionSettled, removalSettled]);
    }

    expect(await env.readCommitted("SELECT id FROM members WHERE id = $1", [memberId])).toEqual([
      { id: memberId },
    ]);
    expect(await env.readCommitted("SELECT id FROM runtimes WHERE id = $1", [runtimeId])).toEqual([
      { id: runtimeId },
    ]);
    expect(await readEnv()).toEqual(sealed);
  });

  it.each([
    { procedure: "startTask", kind: "Shared", committed: false },
    { procedure: "startTask", kind: "Shared", committed: true },
    { procedure: "startTask", kind: "Dedicated", committed: false },
    { procedure: "spawnCoordinator", kind: "Dedicated", committed: false },
  ] as const)(
    "fences $procedure after offboarding on a $kind host (prior admission: $committed)",
    async ({ procedure, kind, committed }) => {
      const { f, targetId, memberId } = await seedMemberships("member");
      const { runtimeId } = await createTestRuntime(seed.db, {
        accountId: f.accountId,
        ...(kind === "Dedicated" ? { assigneeUserId: targetId } : {}),
      });
      await connectTestRuntime(seed.db, runtimeId, { localReady: kind === "Shared" });
      const taskId = await insertTaskWithBaselineState(
        seed,
        { ...f, userId: targetId },
        {
          number: 1,
          preserveCreationCard: true,
        },
      );
      const actor = await env.session("first-start preflight");
      const other = await env.session("first-start commit and offboarding");
      const invocation = {
        projectId: f.projectId,
        taskId,
        runtimeId,
        adapterType: "claude" as const,
        model: "sonnet",
        action: { kind: "start_task", ownerKind: "task", ownerId: null } as const,
        commandId: `first-start-offboarding:${taskId}`,
      };
      const atAdmission = barrier();
      const resume = barrier();
      const admit = scheduledDispatch.spawnCoordinatorAndDeliverTask;
      const pause = vi
        .spyOn(scheduledDispatch, "spawnCoordinatorAndDeliverTask")
        .mockImplementation(async (db, input) => {
          if (db === actor.db) {
            atAdmission.release();
            await resume.wait;
          }
          return admit(db, input);
        });
      const effects = () =>
        env.readCommitted<{ id: string; effect_kind: string }>(
          "SELECT id, effect_kind FROM task_effects WHERE task_id = $1 ORDER BY id",
          [taskId],
        );
      const assignment = () =>
        env.readCommitted("SELECT id FROM pending_agent_inputs WHERE task_id = $1 ORDER BY id", [
          taskId,
        ]);
      const start = (session: PostgresSession, work: DeferredPostCommitWork[]) => {
        const caller = taskOrchestrationRouter.createCaller(
          callerContext(session, { ...f, userId: targetId }),
        );
        return deferredPostCommitWork.run(work, () => caller[procedure](invocation));
      };
      const replayWork: DeferredPostCommitWork[] = [];
      const pending = start(actor, replayWork);
      const settled = Promise.allSettled([pending]);
      try {
        await Promise.race([atAdmission.wait, pending]);
        const winner = committed ? await start(other, []) : null;
        const recorded = await effects();
        const recordedAssignments = await assignment();
        expect(recorded.map((effect) => effect.effect_kind)).toEqual(
          committed ? ["runtime_spawn"] : [],
        );
        expect(recordedAssignments).toHaveLength(committed ? 1 : 0);
        await expect(
          memberRouter.createCaller(callerContext(other, f)).remove({
            accountId: f.accountId,
            memberId,
          }),
        ).resolves.toEqual({ removed: true });
        expect(
          await env.readCommitted("SELECT id FROM runtimes WHERE id = $1", [runtimeId]),
        ).toEqual(kind === "Shared" ? [{ id: runtimeId }] : []);
        resume.release();
        if (winner === null) {
          await expect(pending).rejects.toMatchObject({
            code: "FORBIDDEN",
            message: "Runtime is not available to this user in this organization",
          });
          expect(replayWork).toEqual([]);
        } else {
          await expect(pending).resolves.toMatchObject({
            agentId: winner.agentId,
            commandOutcome: { replayed: true },
          });
          const sweeps = replayWork.filter(
            (job) => job.label === "first start spawn and assignment",
          );
          expect(sweeps).toHaveLength(1);
          const sweep = vi.spyOn(dispatcher, "runEffectSweep").mockResolvedValue({
            claimed: 0,
            completed: 0,
            failed: 0,
            ambiguous: 0,
            notImplemented: 0,
            lostLease: 0,
          });
          try {
            await sweeps[0]?.run(actor.db);
            expect(sweep).toHaveBeenCalledExactlyOnceWith(actor.db, {
              kinds: ["runtime_spawn"],
              effectIds: recorded.map(({ id }) => id),
              limit: 1,
            });
          } finally {
            sweep.mockRestore();
          }
        }
        expect(await effects()).toEqual(recorded);
        expect(await assignment()).toEqual(recordedAssignments);
      } finally {
        resume.release();
        await settled;
        pause.mockRestore();
      }
    },
  );
});
