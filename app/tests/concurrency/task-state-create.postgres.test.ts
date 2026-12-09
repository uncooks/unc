import { and, eq } from "drizzle-orm";
import { agents, events, taskEffects, tasks } from "@/server/db/schema";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import {
  createPatHostRetirementJob,
  retirePatHostAgent,
} from "@/server/engine/pat-host-retirement";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/** Scoped task-creation command races require independent PostgreSQL sessions. */
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  CreateClaimPayloadConflictError,
  createTaskWithLifecycle,
  type CreateTaskWithLifecycleInput,
} from "@/server/task-state/create";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  buildTaskInsert,
  countCommitted,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

describePostgres("scoped task creation identity under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "create", schema: { kind: "app" } });
    seeder = await env.session("seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("concurrent PAT provisioning creates one workflow-less host beside a manager task", async () => {
    const f = await scaffoldTask(seeder.db, { withWorker: false });
    await seeder.db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, f.taskId));
    const left = await env.session("pat-create-left");
    const right = await env.session("pat-create-right");
    const opts = { projectId: f.projectId, userId: f.userId };
    const hosts = await Promise.all([
      ensureManagerTask(left.db, opts),
      ensureManagerTask(right.db, opts),
    ]);
    expect(hosts[0].id).toBe(hosts[1].id);
    expect(hosts[0].id).not.toBe(f.taskId);
    expect(hosts.every((host) => host.workflowId === null)).toBe(true);
    expect(await seeder.db.select().from(agents).where(eq(agents.taskId, hosts[0].id))).toEqual([]);
  });

  it.each([false, true])(
    "concurrent startup passes commit one exact offline stop and preserve token/workflow agents (legacy null owner: %s)",
    async (legacy) => {
      const f = await scaffoldTask(seeder.db, { withWorker: false, coordinatorState: "idle" });
      const { runtimeId } = await createTestRuntime(seeder.db, {
        accountId: f.accountId,
      });
      await seeder.db
        .update(tasks)
        .set({ kind: "manager", workflowId: null })
        .where(eq(tasks.id, f.taskId));
      const incarnation = legacy ? null : crypto.randomUUID();
      await seeder.db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation, pid: 1234 })
        .where(eq(agents.id, f.coordinator.id));
      await seedAgentLifecycleProjection(seeder.db, f.coordinator.id);
      const token = await insertClientMcpManagerAgent(seeder.db, {
        taskId: f.taskId,
        roleId: f.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const [before] = await seeder.db.select().from(agents).where(eq(agents.id, token.id));
      const job = createPatHostRetirementJob(seeder.db);
      expect(await job.claim(seeder.db, { limit: 100 })).toContainEqual({
        taskId: f.taskId,
        agentId: f.coordinator.id,
      });
      const left = await env.session("pat-stop-left");
      const right = await env.session("pat-stop-right");
      await Promise.all([
        retirePatHostAgent(left.db, f.taskId, f.coordinator.id),
        retirePatHostAgent(right.db, f.taskId, f.coordinator.id),
      ]);
      const stops = await seeder.db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_stop")));
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({
        runtimeId,
        agentId: String(f.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        state: "pending",
      });
      const facts = await seeder.db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, f.taskId), eq(events.eventType, "AgentLifecycleStopRequested")),
        );
      expect(facts).toHaveLength(1);
      expect((await seeder.db.select().from(agents).where(eq(agents.id, token.id)))[0]).toEqual(
        before,
      );
      expect(
        await createPatHostRetirementJob(seeder.db).claim(seeder.db, { limit: 100 }),
      ).not.toContainEqual({
        taskId: f.taskId,
        agentId: f.coordinator.id,
      });
      const backed = await scaffoldTask(seeder.db, { withWorker: false });
      await seeder.db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, backed.taskId));
      const [backedBefore] = await seeder.db
        .select()
        .from(agents)
        .where(eq(agents.id, backed.coordinator.id));
      await retirePatHostAgent(seeder.db, backed.taskId, backed.coordinator.id);
      expect(
        (await seeder.db.select().from(agents).where(eq(agents.id, backed.coordinator.id)))[0],
      ).toEqual(backedBefore);
    },
  );

  function input(
    fixture: ProjectFixture,
    opts: {
      taskId: string;
      number: number;
      commandId: string;
      hash?: string;
      receipt?: CreateTaskWithLifecycleInput["receipt"];
    },
  ): CreateTaskWithLifecycleInput {
    const semantic = opts.hash ?? "a";
    return {
      task: withTaskExecutionPolicy({
        ...buildTaskInsert(fixture, {
          taskId: opts.taskId,
          number: opts.number,
          slug: "scoped-create",
        }),
        title: `Scoped create ${semantic}`,
        content: `Scoped create ${semantic}`,

        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: opts.commandId,
      ingress: "mcp_agent",
      receipt: opts.receipt ?? { scope: "task", scopeId: fixture.projectId },
    };
  }

  it("keeps equal caller ids independent across domain scopes", async () => {
    const fixture = await seedProjectFixture(seeder);
    const session = await env.session("scoped-callers");
    const cases = [
      ["project", "project-a", "project-b", "shared-project-command"],
      ["provider", "integration-a", "integration-b", "shared-external-id"],
      ["task", "source-task-a", "source-task-b", "shared-clone-command"],
    ] as const;
    let number = 1;

    for (const [scope, leftScopeId, rightScopeId, commandId] of cases) {
      for (const scopeId of [leftScopeId, rightScopeId]) {
        const taskId = `${scopeId}-${ulid()}`;
        expect(
          await createTaskWithLifecycle(
            session.db,
            input(fixture, {
              taskId,
              number,
              commandId,
              receipt: { scope, scopeId },
            }),
          ),
        ).toBe(taskId);
        number += 1;
      }
    }

    expect(await countCommitted(env, "tasks", "project_id = $1", [fixture.projectId])).toBe(6);
    await session.end();
  });

  it("rolls the loser's task row back and hands it the winner's task id", async () => {
    const fixture = await seedProjectFixture(seeder);
    const winner = await env.session("create-winner");
    const loser = await env.session("create-loser");
    const commandId = `create-${ulid()}`;
    const winnerTaskId = `winner-${ulid()}`;
    const loserTaskId = `loser-${ulid()}`;

    const mayCommit = barrier();
    const inside = barrier();

    // Winner holds its transaction open with the task command already claimed.
    const winnerRun = winner.db.transaction(async (tx) => {
      const id = await createTaskWithLifecycle(
        tx,
        input(fixture, { taskId: winnerTaskId, number: 1, commandId }),
      );
      inside.release();
      await mayCommit.wait;
      return id;
    });
    await inside.wait;

    // Loser races with a different task id under the same command identity.
    const loserRun = createTaskWithLifecycle(
      loser.db,
      input(fixture, { taskId: loserTaskId, number: 2, commandId }),
    );

    // It is genuinely waiting on the winner's locks — the project card counter
    // row first, then the task command key.
    const blockers = await env.waitUntilBlocked(loser);
    expect(blockers).toContain(winner.pid);
    expect(await settleState(loserRun)).toBe("pending");
    expect(await countCommitted(env, "tasks", "project_id = $1", [fixture.projectId])).toBe(0);

    mayCommit.release();
    expect(await winnerRun).toBe(winnerTaskId);
    // The loser recovered in a fresh transaction and returns the WINNER's id.
    expect(await loserRun).toBe(winnerTaskId);

    // Exactly one task, one cycle-1 projection, one baseline lifecycle fact, one
    // command identity — all read through a connection that took part in neither.
    expect(await countCommitted(env, "tasks", "project_id = $1", [fixture.projectId])).toBe(1);
    expect(await countCommitted(env, "tasks", "id = $1", [winnerTaskId])).toBe(1);
    // The loser's whole transaction rolled back: its task row does not exist.
    expect(await countCommitted(env, "tasks", "id = $1", [loserTaskId])).toBe(0);
    expect(await countCommitted(env, "task_states", "task_id = $1", [loserTaskId])).toBe(0);
    expect(
      await countCommitted(env, "events", "task_id = $1 AND lifecycle_subject_kind = 'task'", [
        loserTaskId,
      ]),
    ).toBe(0);
    expect(
      await countCommitted(
        env,
        "events",
        "task_id = $1 AND lifecycle_subject_kind = 'task' AND event_type = 'TaskCreated'",
        [winnerTaskId],
      ),
    ).toBe(1);

    const states = await env.readCommitted<{ task_id: string; revision: number; cycle: number }>(
      `SELECT s.task_id, s.lifecycle_version AS revision, s.cycle FROM task_states s
         JOIN tasks t ON t.id = s.task_id WHERE t.project_id = $1`,
      [fixture.projectId],
    );
    expect(states).toEqual([{ task_id: winnerTaskId, revision: 1, cycle: 1 }]);

    const commands = await env.readCommitted<{ task_id: string; request_hash: string }>(
      `SELECT id AS task_id, creation_request_hash AS request_hash
         FROM tasks
        WHERE creation_command_scope = 'task'
          AND creation_command_scope_id = $1
          AND creation_command_id = $2`,
      [fixture.projectId, commandId],
    );
    expect(commands).toHaveLength(1);
    expect(commands[0]?.task_id).toBe(winnerTaskId);
    expect(typeof commands[0]?.request_hash).toBe("string");

    // The loser's rolled-back allocation did not consume a card cursor either.
    const counter = await env.readCommitted<{ seq: string }>(
      "SELECT seq::text AS seq FROM project_task_card_counters WHERE project_id = $1",
      [fixture.projectId],
    );
    expect(counter[0]?.seq).toBe("1");

    await Promise.all([winner.end(), loser.end()]);
  });

  it("replays a legacy-shaped receipt without derived policy or omitted defaults", async () => {
    const fixture = await seedProjectFixture(seeder);
    const request = input(fixture, { taskId: ulid(), number: 1, commandId: `legacy-${ulid()}` });
    expect(Object.hasOwn(request.task, "requirePlanApproval")).toBe(false);
    const legacyTask = Object.fromEntries(
      Object.entries(request.task).filter(
        ([key]) =>
          !["executionPolicy", "id", "number", "createdAt", "updatedAt", "cardChangeSeq"].includes(
            key,
          ),
      ),
    );
    const legacyHash = hashTaskStatePayload({
      kind: "create_task",
      ingress: request.ingress,
      task: legacyTask,
    });
    const taskId = await createTaskWithLifecycle(seeder.db, {
      ...request,
      receiptPayloadHash: legacyHash,
    });
    const replay = { ...request, task: { ...request.task, id: ulid(), number: 2 } };
    await expect(createTaskWithLifecycle(seeder.db, replay)).resolves.toBe(taskId);
    expect(await countCommitted(env, "tasks", "project_id = $1", [fixture.projectId])).toBe(1);
    expect(
      await countCommitted(env, "events", "task_id = $1 AND event_type = 'TaskCreated'", [taskId]),
    ).toBe(1);
  });

  it("rejects a replayed create whose payload hash differs, leaving one task", async () => {
    const fixture = await seedProjectFixture(seeder);
    const first = await env.session("hash-first");
    const second = await env.session("hash-second");
    const commandId = `create-${ulid()}`;
    const firstTaskId = `first-${ulid()}`;
    const secondTaskId = `second-${ulid()}`;

    expect(
      await createTaskWithLifecycle(
        first.db,
        input(fixture, { taskId: firstTaskId, number: 1, commandId, hash: "a" }),
      ),
    ).toBe(firstTaskId);

    // Same command identity, different payload: returning the recorded task
    // would hand the caller a task belonging to unrelated work.
    await expect(
      createTaskWithLifecycle(
        second.db,
        input(fixture, { taskId: secondTaskId, number: 2, commandId, hash: "b" }),
      ),
    ).rejects.toBeInstanceOf(CreateClaimPayloadConflictError);

    expect(await countCommitted(env, "tasks", "project_id = $1", [fixture.projectId])).toBe(1);
    expect(await countCommitted(env, "tasks", "id = $1", [secondTaskId])).toBe(0);
    expect(
      await countCommitted(
        env,
        "tasks",
        "creation_command_scope_id = $1 AND creation_command_id = $2",
        [fixture.projectId, commandId],
      ),
    ).toBe(1);

    await Promise.all([first.end(), second.end()]);
  });

  it("rejects a mismatched payload raced against an in-flight winner", async () => {
    const fixture = await seedProjectFixture(seeder);
    const winner = await env.session("hash-race-winner");
    const loser = await env.session("hash-race-loser");
    const commandId = `create-${ulid()}`;
    const winnerTaskId = `winner-${ulid()}`;
    const loserTaskId = `loser-${ulid()}`;

    const mayCommit = barrier();
    const inside = barrier();

    const winnerRun = winner.db.transaction(async (tx) => {
      const id = await createTaskWithLifecycle(
        tx,
        input(fixture, { taskId: winnerTaskId, number: 1, commandId, hash: "a" }),
      );
      inside.release();
      await mayCommit.wait;
      return id;
    });
    await inside.wait;

    const loserRun = createTaskWithLifecycle(
      loser.db,
      input(fixture, { taskId: loserTaskId, number: 2, commandId, hash: "c" }),
    ).then(
      (id) => ({ ok: true as const, id }),
      (err: Error) => ({ ok: false as const, name: err.name }),
    );

    expect(await env.waitUntilBlocked(loser)).toContain(winner.pid);
    expect(await settleState(loserRun)).toBe("pending");

    mayCommit.release();
    await winnerRun;
    expect(await loserRun).toEqual({ ok: false, name: "CreateClaimPayloadConflictError" });

    expect(await countCommitted(env, "tasks", "project_id = $1", [fixture.projectId])).toBe(1);
    expect(await countCommitted(env, "tasks", "id = $1", [loserTaskId])).toBe(0);

    await Promise.all([winner.end(), loser.end()]);
  });
});
