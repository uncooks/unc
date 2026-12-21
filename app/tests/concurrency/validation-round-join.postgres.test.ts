/**
 * A user mention joining a running validation round, raced against the
 * settlement of the round's last live pass on real Postgres backends.
 *
 * Both writers take the task row first, so a holder on that row orders them:
 *
 *   1. join first: the joined pass keeps the round running through the other
 *      pass's completion, and the round settles only after the joined pass;
 *   2. settlement first: the join sees a settled round, returns `round_closed`
 *      and writes nothing.
 *
 * In both orders a settled round never has a live pass. Final reads go through
 * a connection outside the racers.
 */
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents } from "@/server/db/schema";
import { mcpSubmitPlan } from "@/server/engine/plan";
import {
  joinRunningRound,
  openRound,
  userRequestValidationId,
  type JoinRunningRoundResult,
} from "@/server/engine/validation-rounds";
import { completeValidationPass } from "@/server/engine/validation";
import {
  buildMcpSession,
  createValidatorTopology,
  preparedValidatorFor,
  scaffoldTask,
  type ScaffoldResult,
  type ValidatorTopologyMember,
} from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

interface JoinFixture {
  scaffold: ScaffoldResult;
  planId: string;
  roundId: string;
  running: { validationId: string; todoId: string; agentId: number; wireName: string };
  joiner: ValidatorTopologyMember;
}

describePostgres("a mention joining a running validation round under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 3100;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "validation_round_join", schema: { kind: "app" } });
    seeder = await env.session("round join seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  /** A plan round with one running pass and a second idle validator to join. */
  async function fixture(): Promise<JoinFixture> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `round-join-${String(taskNumber)}`,
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
    });
    const topology = await createValidatorTopology(seeder.db, scaffold, {
      freezeExecution: true,
      count: 2,
      state: "working",
    });
    const [first, joiner] = topology.validators;
    if (!first || !joiner) throw new Error("expected two validators");
    const submitted = await mcpSubmitPlan(
      seeder.db,
      buildMcpSession(scaffold, "coordinator", { requirePlanApproval: true }),
      "Plan under a joined validation",
      { commandId: `submit-plan-${ulid()}`, currentPlanId: null },
    );
    const opened = await openRound(seeder.db, {
      target: { kind: "plan", taskId: scaffold.taskId, planId: submitted.planId },
      requester: {
        kind: "coordinator",
        validatorOwnerTaskId: scaffold.taskId,
        requestedByAgentId: scaffold.coordinator.id,
        requesterTaskId: scaffold.taskId,
      },
      passes: [{ roleSlug: first.roleName, assignment: "Validate the plan", purpose: "fresh" }],
      commandId: `round-${ulid()}`,
    });
    const pass = opened.validations[0];
    if (pass?.status !== "running") throw new Error("expected a running pass");
    return {
      scaffold,
      planId: submitted.planId,
      roundId: opened.roundId,
      running: {
        validationId: pass.validationId,
        todoId: pass.todoId,
        agentId: pass.validatorAgentId,
        wireName: pass.validatorWireName,
      },
      joiner,
    };
  }

  async function generationOf(agentId: number): Promise<number> {
    const [row] = await seeder.db
      .select({ executionGeneration: agents.executionGeneration })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!row) throw new Error("agent missing");
    return row.executionGeneration;
  }

  async function join(
    session: PostgresSession,
    f: JoinFixture,
    commandId: string,
  ): Promise<JoinRunningRoundResult> {
    return joinRunningRound(session.db, {
      target: { kind: "plan", taskId: f.scaffold.taskId, planId: f.planId },
      prepared: await preparedValidatorFor(seeder.db, {
        ...f.joiner.agent,
        taskId: f.scaffold.taskId,
      }),
      coordinator: {
        id: f.scaffold.coordinator.id,
        executionGeneration: await generationOf(f.scaffold.coordinator.id),
      },
      commandId,
      assignmentBody: () => Promise.resolve("Also check the rollout"),
    });
  }

  function complete(session: PostgresSession, f: JoinFixture) {
    return completeValidationPass(session.db, {
      validationId: f.running.validationId,
      todoId: f.running.todoId,
      summary: "No issues",
      senderAgentId: f.running.agentId,
      senderWire: f.running.wireName,
      commandId: `complete-${ulid()}`,
    });
  }

  async function committed(f: JoinFixture, joinedId: string) {
    const [row] = await env.readCommitted<{
      round: string;
      joined: string;
      inputs: string;
      settled_live: string;
    }>(
      `SELECT
         (SELECT status FROM validation_rounds WHERE id = $1) AS round,
         (SELECT count(*)::text FROM validations WHERE id = $2) AS joined,
         (SELECT count(*)::text FROM pending_agent_inputs WHERE target_agent_id = $3) AS inputs,
         (SELECT count(*)::text FROM validations v
            JOIN validation_rounds r ON r.id = v.round_id
           WHERE r.task_id = $4 AND r.status <> 'running'
             AND v.status IN ('running', 'queued')) AS settled_live`,
      [f.roundId, joinedId, f.joiner.agent.id, f.scaffold.taskId],
    );
    return row;
  }

  it("keeps the round running when the join commits before the last completion", async () => {
    const f = await fixture();
    const holder = await env.session("join-first holder");
    const joiner = await env.session("join-first joiner");
    const completer = await env.session("join-first completer");
    const commandId = `mention:join-first-${ulid()}:${String(f.joiner.agent.id)}`;

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
    const joining = join(joiner, f, commandId);
    expect(await env.waitUntilBlocked(joiner)).toContain(holder.pid);
    const completing = complete(completer, f);
    expect(await env.waitUntilBlocked(completer)).not.toHaveLength(0);
    await holder.query("COMMIT");

    const [joined, completed] = await Promise.all([joining, completing]);
    const joinedId = userRequestValidationId(commandId);
    expect(joined).toEqual({ kind: "joined", validationId: joinedId, deduped: false });
    expect(completed.settled).toBe(false);
    expect(await committed(f, joinedId)).toEqual({
      round: "running",
      joined: "1",
      inputs: "1",
      settled_live: "0",
    });
    await Promise.all([holder.end(), joiner.end(), completer.end()]);
  });

  it("returns round_closed and writes nothing when the last completion settles first", async () => {
    const f = await fixture();
    const holder = await env.session("settle-first holder");
    const joiner = await env.session("settle-first joiner");
    const completer = await env.session("settle-first completer");
    const commandId = `mention:settle-first-${ulid()}:${String(f.joiner.agent.id)}`;

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
    const completing = complete(completer, f);
    expect(await env.waitUntilBlocked(completer)).toContain(holder.pid);
    const joining = join(joiner, f, commandId);
    expect(await env.waitUntilBlocked(joiner)).not.toHaveLength(0);
    await holder.query("COMMIT");

    const [completed, joined] = await Promise.all([completing, joining]);
    expect(completed.settled).toBe(true);
    expect(joined).toEqual({ kind: "round_closed" });
    const joinedId = userRequestValidationId(commandId);
    const after = await committed(f, joinedId);
    expect(after).toMatchObject({ joined: "0", inputs: "0", settled_live: "0" });
    expect(after?.round).not.toBe("running");
    await Promise.all([holder.end(), joiner.end(), completer.end()]);
  });
});
