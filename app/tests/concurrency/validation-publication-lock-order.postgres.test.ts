import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { tasks, agents, runtimes, validations, taskStates } from "@/server/db/schema";
import { terminalizeValidationReservationsForRuntimesInTransaction } from "@/server/engine/validation-rounds";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { scaffoldTask, createValidatorTopology, buildMcpSession } from "../helpers/fixtures";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { completeValidationPass } from "@/server/engine/validation";
import { createPostgresTestEnv, describePostgres, barrier } from "../helpers/postgres";
describePostgres("partial settlement versus sibling completion", () => {
  let env: Awaited<ReturnType<typeof createPostgresTestEnv>>;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_partial", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  it("does not deadlock while an MCP completion owns its session task", async () => {
    const seed = await env.session("seed");
    const actor = await env.session("fenced sibling");
    const lost = await env.session("unavailable partial");
    const s = await scaffoldTask(seed.db, {
      taskStatus: "planning",
      withWorker: false,
      requirePlanApproval: true,
    });
    const topology = await createValidatorTopology(seed.db, s, { freezeExecution: true, count: 2 });
    const planId = crypto.randomUUID();
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId: s.taskId,
      planId,
      content: "Review plan",
    });
    const r = await openRound(seed.db, {
      target: { kind: "plan", taskId: s.taskId, planId },
      requester: { kind: "user", validatorOwnerTaskId: s.taskId, requesterUserId: s.userId },
      passes: topology.validators.map((v) => ({
        validatorAgentId: v.agent.id,
        assignment: "Review",
        roleSlug: normalizeValidatorRoleSlug(v.roleName),
      })),
    });
    const [a, b] = r.validations;
    if (!a || !b) throw new Error("validation fixtures missing");
    const { todoId, validatorAgentId, validatorWireName } = b;
    if (!todoId || !validatorAgentId || !validatorWireName)
      throw new Error("validator binding missing");
    const held = barrier(),
      resume = barrier();
    const sibling = topology.validators[1];
    if (!sibling) throw new Error("sibling validator missing");
    const session = buildMcpSession(s, "worker", {
      agent: { ...sibling.agent, roleId: sibling.roleId, isValidator: true },
      requirePlanApproval: true,
    });
    const completing = withRuntimeMcpMutationFence(
      actor.db,
      session,
      "complete_validation",
      async (tx) => {
        // The production MCP fence acquires this task row before invoking completion.
        held.release();
        await resume.wait;
        return completeValidationPass(tx, {
          validationId: b.validationId,
          todoId,
          senderAgentId: validatorAgentId,
          senderWire: validatorWireName,
          commandId: "complete-b",
          summary: "No findings",
        });
      },
    );
    await held.wait;
    const settling = settleRoundIfTerminal(lost.db, {
      validationId: a.validationId,
      status: "unavailable",
      unavailableReason: "Validator unavailable",
    });
    const outcomes = Promise.allSettled([settling, completing]);
    try {
      expect(await env.waitUntilBlocked(lost)).toContain(actor.pid);
    } finally {
      resume.release();
    }
    const result = await outcomes;
    expect(result.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    expect(
      await seed.db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, a.validationId)),
    ).toEqual([{ status: "unavailable" }]);
    expect(
      await seed.db
        .select({ status: validations.status })
        .from(validations)
        .where(eq(validations.id, b.validationId)),
    ).toEqual([{ status: "completed" }]);
    expect(
      await seed.db
        .select({ gate: taskStates.planGate })
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId)),
    ).toEqual([{ gate: "awaiting_user" }]);
    await Promise.all([seed.end(), actor.end(), lost.end()]);
  }, 120_000);
});

describePostgres("runtime deletion and task-first MCP authority", () => {
  let env: Awaited<ReturnType<typeof createPostgresTestEnv>>;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_runtime", schema: { kind: "app" } });
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  it("does not invert the task/agent lock order", async () => {
    const seed = await env.session("seed"),
      actor = await env.session("MCP authority"),
      deleter = await env.session("runtime deletion");
    const s = await scaffoldTask(seed.db, { taskStatus: "running", withWorker: false });
    const runtimeId = crypto.randomUUID();
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: "Runtime",
      apiKeyHash: "0".repeat(64),
      status: "disconnected",
    });
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    const held = barrier(),
      resume = barrier();
    const calling = actor.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, s.taskId)).for("update");
      held.release();
      await resume.wait;
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id))
        .for("update");
    });
    await held.wait;
    const publication = captureValidationEntityPublication(deleter.db);
    const deleting = deleter.db.transaction(async (tx) => {
      await terminalizeValidationReservationsForRuntimesInTransaction(tx, [runtimeId], publication);
      await tx.delete(runtimes).where(eq(runtimes.id, runtimeId));
    });
    const outcomes = Promise.allSettled([calling, deleting]);
    try {
      expect(await env.waitUntilBlocked(deleter)).toContain(actor.pid);
    } finally {
      resume.release();
    }
    const result = await outcomes;
    expect(result.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    await publication.publish();
    expect(
      await seed.db.select({ id: runtimes.id }).from(runtimes).where(eq(runtimes.id, runtimeId)),
    ).toEqual([]);
    await Promise.all([seed.end(), actor.end(), deleter.end()]);
  }, 120_000);
});
