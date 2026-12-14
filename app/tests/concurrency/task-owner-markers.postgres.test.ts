import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  settleState,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

describePostgres("validation round owner markers", () => {
  let env: PostgresTestEnv;
  let fixture: ProjectFixture;
  let nextTaskNumber = 1;
  let nextPlanNumber = 1;
  let nextValidationNumber = 1;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "round-owner-markers", schema: { kind: "app" } });
    const seeder = await env.session("round owner marker seeder");
    fixture = await seedProjectFixture(seeder);
    await seeder.end();
  }, 120_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function task(label: string): Promise<string> {
    const seeder = await env.session(`${label} task seeder`);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, {
      number: nextTaskNumber++,
      slug: `${label}-${String(nextTaskNumber)}`,
    });
    await seeder.end();
    return taskId;
  }

  async function planTarget(taskId: string, label: string): Promise<string> {
    const planId = `${label}-plan`;
    const seeder = await env.session(`${label} plan seeder`);
    await seeder.query(
      `INSERT INTO task_plan_cycle_claims (project_id, number, task_id, cycle)
       VALUES ($1, $2, $3, 1)`,
      [fixture.projectId, nextPlanNumber++, taskId],
    );
    await seeder.query(
      `INSERT INTO plans (id, task_id, content, approval_status, cycle, revision, is_current)
       VALUES ($1, $2, 'plan', 'pending', 1, 1, true)`,
      [planId, taskId],
    );
    await seeder.end();
    return planId;
  }

  it("serializes competing current Plan markers and rejects the loser", async () => {
    const taskId = await task("plan-marker-race");
    const first = await env.session("first current Plan");
    const second = await env.session("second current Plan");
    const inserted = barrier();
    const mayCommit = barrier();
    const claimSeeder = await env.session("plan claim seeder");
    await claimSeeder.query(
      `INSERT INTO task_plan_cycle_claims (project_id, number, task_id, cycle)
       VALUES ($1, $2, $3, 1)`,
      [fixture.projectId, nextPlanNumber++, taskId],
    );
    await claimSeeder.end();

    const winner = first.db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO plans (id, task_id, content, approval_status, cycle, revision, is_current)
        VALUES ('race-plan-one', ${taskId}, 'one', 'pending', 1, 1, true)
      `);
      inserted.release();
      await mayCommit.wait;
    });
    await inserted.wait;
    const loser = second.db.transaction((tx) =>
      tx.execute(sql`
        INSERT INTO plans (id, task_id, content, approval_status, cycle, revision, is_current)
        VALUES ('race-plan-two', ${taskId}, 'two', 'pending', 1, 2, true)
      `),
    );
    const loserOutcome = loser.then(
      () => ({ code: undefined, constraint: undefined }),
      (error: Error) => pgErrorInfo(error),
    );

    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(await settleState(loserOutcome)).toBe("pending");
    mayCommit.release();
    await winner;
    expect(await loserOutcome).toMatchObject({ code: "23505", constraint: "plans_current_idx" });
  });

  it("serializes competing active round markers and rejects the loser", async () => {
    const taskId = await task("round-marker-race");
    const planId = await planTarget(taskId, "round-marker-race");
    const first = await env.session("first active round");
    const second = await env.session("second active round");
    const inserted = barrier();
    const mayCommit = barrier();

    const winner = first.db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO validation_rounds
          (id, project_id, task_id, target_kind, plan_id, status)
        VALUES ('race-round-one', ${fixture.projectId}, ${taskId}, 'plan', ${planId}, 'running')
      `);
      inserted.release();
      await mayCommit.wait;
    });
    await inserted.wait;
    const loser = second.db.transaction((tx) =>
      tx.execute(sql`
        INSERT INTO validation_rounds
          (id, project_id, task_id, target_kind, plan_id, status)
        VALUES ('race-round-two', ${fixture.projectId}, ${taskId}, 'plan', ${planId}, 'running')
      `),
    );
    const loserOutcome = loser.then(
      () => ({ code: undefined, constraint: undefined }),
      (error: Error) => pgErrorInfo(error),
    );

    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(await settleState(loserOutcome)).toBe("pending");
    mayCommit.release();
    await winner;
    expect(await loserOutcome).toMatchObject({
      code: "23505",
      constraint: "validation_rounds_task_kind_active_uidx",
    });
  });

  it("allows terminal round history beside one active round", async () => {
    const taskId = await task("round-history");
    const planId = await planTarget(taskId, "round-history");
    const writer = await env.session("round history writer");
    await writer.query(
      `INSERT INTO validation_rounds
         (id, project_id, task_id, target_kind, plan_id, status, settled_at)
       VALUES
         ('settled-round-one', $1, $2, 'plan', $3, 'settled', now()),
         ('cancelled-round-two', $1, $2, 'plan', $3, 'cancelled', now()),
         ('active-round-three', $1, $2, 'plan', $3, 'running', NULL)`,
      [fixture.projectId, taskId, planId],
    );
    const rows = await env.readCommitted<{ status: string }>(
      "SELECT status FROM validation_rounds WHERE task_id = $1 ORDER BY id",
      [taskId],
    );
    expect(rows.map((row) => row.status).sort()).toEqual(["cancelled", "running", "settled"]);
  });

  it("rejects a round whose target columns disagree with target_kind", async () => {
    const taskId = await task("round-target-shape");
    const planId = await planTarget(taskId, "round-target-shape");
    const writer = await env.session("invalid round target writer");
    const outcome = writer
      .query(
        `INSERT INTO validation_rounds
           (id, project_id, task_id, target_kind, plan_id, status)
         VALUES ('invalid-result-round', $1, $2, 'result', $3, 'running')`,
        [fixture.projectId, taskId, planId],
      )
      .then(
        () => ({ code: undefined, constraint: undefined }),
        (error: Error) => pgErrorInfo(error),
      );
    await expect(outcome).resolves.toMatchObject({
      code: "23514",
      constraint: "validation_rounds_target_shape_check",
    });
  });

  it("makes a competing validator reservation wait, then rejects it by the partial unique", async () => {
    const firstTaskId = await task("reservation-one");
    const secondTaskId = await task("reservation-two");
    const firstPlanId = await planTarget(firstTaskId, "reservation-one");
    const secondPlanId = await planTarget(secondTaskId, "reservation-two");
    const seeder = await env.session("reservation topology seeder");
    const agentRows = await seeder.query<{ id: number }>(
      `INSERT INTO agents
         (task_id, role_id, state, agent_config, worktree_path, branch_name, wire_name)
       VALUES ($1, $2, 'working', '{"type":"claude","model":"sonnet"}',
               '/tmp/reserved-validator', 'reserved-validator', 'reserved_validator')
       RETURNING id`,
      [firstTaskId, fixture.roleId],
    );
    const validatorAgentId = agentRows[0]?.id;
    if (validatorAgentId === undefined) throw new Error("validator reservation agent missing");
    await seeder.query(
      `INSERT INTO validation_rounds
         (id, project_id, task_id, target_kind, plan_id, status)
       VALUES
         ('reservation-round-one', $1, $2, 'plan', $3, 'running'),
         ('reservation-round-two', $1, $4, 'plan', $5, 'running')`,
      [fixture.projectId, firstTaskId, firstPlanId, secondTaskId, secondPlanId],
    );
    await seeder.end();

    const first = await env.session("first validator reservation");
    const second = await env.session("second validator reservation");
    const inserted = barrier();
    const mayCommit = barrier();
    const winner = first.db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO validations (
          id, project_id, number, task_id, plan_id, round_id, kind, status,
          validator_agent_id, validator_execution_generation, reserved_runtime_id, purpose
        ) VALUES (
          'reservation-pass-one', ${fixture.projectId}, ${nextValidationNumber++}, ${firstTaskId},
          ${firstPlanId}, 'reservation-round-one', 'plan', 'running',
          ${validatorAgentId}, 0, 'reserved-runtime', 'fresh'
        )
      `);
      inserted.release();
      await mayCommit.wait;
    });
    await inserted.wait;
    const loser = second.db.transaction((tx) =>
      tx.execute(sql`
        INSERT INTO validations (
          id, project_id, number, task_id, plan_id, round_id, kind, status,
          validator_agent_id, validator_execution_generation, reserved_runtime_id, purpose
        ) VALUES (
          'reservation-pass-two', ${fixture.projectId}, ${nextValidationNumber++}, ${secondTaskId},
          ${secondPlanId}, 'reservation-round-two', 'plan', 'running',
          ${validatorAgentId}, 0, 'reserved-runtime', 'fresh'
        )
      `),
    );
    const loserOutcome = loser.then(
      () => ({ code: undefined, constraint: undefined }),
      (error: Error) => pgErrorInfo(error),
    );

    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(await settleState(loserOutcome)).toBe("pending");
    mayCommit.release();
    await winner;
    expect(await loserOutcome).toMatchObject({
      code: "23505",
      constraint: "validations_validator_reservation_active_uidx",
    });
  });
});
