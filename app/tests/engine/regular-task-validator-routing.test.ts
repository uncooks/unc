import { RECYCLE_STOP_REFUSED_REASON } from "@/server/db/lifecycle";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
/**
 * A regular task with several validators: fresh automatic passes go to the
 * default validator, and a finding re-verifies with the validator that
 * reported it.
 */
import { eq, or, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  pendingAgentInputs,
  taskEffects,
  tasks,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { planPassesForTarget } from "@/server/engine/validation";
import { openRound } from "@/server/engine/validation-rounds";
import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";

async function twoValidatorTask(db: TestDb, scaffold: ScaffoldResult) {
  await db.update(tasks).set({ validationEffort: "medium" }).where(eq(tasks.id, scaffold.taskId));
  const topology = await createValidatorTopology(db, scaffold, {
    count: 2,
    defaultIndex: 0,
    sessionIds: ["session-a", "session-b"],
  });
  const [a, b] = topology.validators;
  if (!a || !b) throw new Error("validator fixture missing");
  return { a, b };
}

async function reviewedBy(
  db: TestDb,
  scaffold: ScaffoldResult,
  reviewer: { agent: { id: number }; roleId: string; roleName: string },
) {
  const result = await seedSubmittedResultV2(db, scaffold.taskId);
  const round = await seedValidationRound(db, scaffold, {
    target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
    status: "settled",
    passes: [
      {
        kind: "result",
        status: "completed",
        validatorAgentId: reviewer.agent.id,
        requestedRoleId: reviewer.roleId,
        requestedRoleSlug: reviewer.roleName,
        requesterKind: "user",
        purpose: "fresh",
        isReverification: false,
      },
    ],
  });
  const pass = round.passes[0];
  if (!pass) throw new Error("pass fixture missing");
  return { result, pass };
}

describe("regular task validator routing", () => {
  it("re-verifies a fix finding with the non-default validator that reported it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const { b } = await twoValidatorTask(db, scaffold);
      const { result, pass } = await reviewedBy(db, scaffold, b);
      const finding = await seedValidationFinding(db, scaffold, {
        validationId: pass.id,
        attemptId: result.attemptId,
        decision: "fix",
      });

      const planned = await planPassesForTarget(db, {
        kind: "result",
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      expect(planned.map((p) => [p.purpose, p.roleSlug, p.lineageRootFindingIds])).toEqual([
        ["reverify", normalizeValidatorRoleSlug(b.roleName), [finding.findingId]],
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-verifies a manual second instance's finding on that instance, routed by role id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const { b } = await twoValidatorTask(db, scaffold);
      const [row] = await db.select().from(agents).where(eq(agents.id, b.agent.id));
      if (!row) throw new Error("validator row missing");
      const wireName = `${row.wireName}_2`;
      const [second] = await db
        .insert(agents)
        .values({
          ...row,
          id: undefined,
          wireName,
          instanceIndex: 2,
          sessionId: "session-b2",
          lastLifecycleEventId: null,
        })
        .returning();
      if (!second) throw new Error("second instance missing");
      // A row that stored the instance wire name instead of the role slug.
      const { result, pass } = await reviewedBy(db, scaffold, {
        agent: second,
        roleId: b.roleId,
        roleName: wireName,
      });
      const finding = await seedValidationFinding(db, scaffold, {
        validationId: pass.id,
        attemptId: result.attemptId,
        decision: "fix",
      });
      const target = {
        kind: "result" as const,
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      };

      const planned = await planPassesForTarget(db, target);
      expect(
        planned.map((p) => [
          p.purpose,
          p.roleSlug,
          p.reverifyValidationId,
          p.lineageRootFindingIds,
        ]),
      ).toEqual([
        ["reverify", normalizeValidatorRoleSlug(b.roleName), pass.id, [finding.findingId]],
      ]);
      const repair = planned[0];
      if (!repair) throw new Error("repair missing");
      const opened = await openRound(db, { target, requester: repair.requester, passes: planned });
      const [reverify] = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, opened.roundId));
      expect(reverify).toMatchObject({
        validatorAgentId: second.id,
        requestedRoleId: b.roleId,
        requestedRoleSlug: normalizeValidatorRoleSlug(b.roleName),
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-verifies a buried reviewer's finding with a fresh instance of the same role", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const { b } = await twoValidatorTask(db, scaffold);
      const { result, pass } = await reviewedBy(db, scaffold, b);
      const finding = await seedValidationFinding(db, scaffold, {
        validationId: pass.id,
        attemptId: result.attemptId,
        decision: "fix",
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: scaffold.accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { efforts: [], id: "opus" },
            ],
          },
        ],
      });
      await connectTestRuntime(db, runtimeId);
      await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
      await db
        .update(agents)
        .set({
          runtimeId,
          state: "unknown",
          pid: null,
          intentionalStopAt: new Date(),
          stopReason: RECYCLE_STOP_REFUSED_REASON,
        })
        .where(eq(agents.id, b.agent.id));

      const target = { kind: "result" as const, taskId: scaffold.taskId, ...result };
      const passes = await planPassesForTarget(db, target);
      const repair = passes[0];
      if (!repair) throw new Error("re-verification missing");
      expect(repair).toMatchObject({
        reverifyValidationId: pass.id,
        lineageRootFindingIds: [finding.findingId],
      });
      const opened = await openRound(db, { target, requester: repair.requester, passes });
      const [reverify] = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, opened.roundId));
      if (!reverify) throw new Error("fresh re-verification missing");
      expect(reverify).toMatchObject({
        status: "running",
        requestedRoleId: b.roleId,
        isReverification: true,
      });
      expect(reverify.validatorAgentId).not.toBe(b.agent.id);
      const [lineage] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.findingId));
      expect(lineage).toMatchObject({
        status: "open",
        validationId: pass.id,
        lineageRootFindingId: finding.findingId,
        reverifyValidationId: reverify.id,
      });
      const [assignment] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `validation:${reverify.id}:assignment`));
      expect(assignment?.targetAgentId).toBe(reverify.validatorAgentId);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            or(
              eq(taskEffects.agentId, String(b.agent.id)),
              sql`split_part(${taskEffects.target}, ':', 1) = ${String(b.agent.id)}`,
            ),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends a fresh automatic pass to the default validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const { a, b } = await twoValidatorTask(db, scaffold);
      const { result } = await reviewedBy(db, scaffold, b);

      const planned = await planPassesForTarget(db, {
        kind: "result",
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      });
      expect(planned.map((p) => [p.purpose, p.roleSlug])).toEqual([
        ["fresh", normalizeValidatorRoleSlug(a.roleName)],
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
