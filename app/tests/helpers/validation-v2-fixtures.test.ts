import { and, asc, eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  findingDecisions,
  resultAttempts,
  roles,
  taskResults,
  tasks,
  validationFindings,
  validationKindEnum,
  validationPurposeEnum,
  validationRounds,
  validations,
  validationTargetKindEnum,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { validationCredentials } from "./action-envelope";
import { createTestDatabase, destroyTestDatabase } from "./db";
import {
  buildMcpSession,
  createValidatorTopology,
  makeWorkerValidator,
  scaffoldTask,
} from "./fixtures";
import { seedResultAtAttemptFive } from "./result-fixtures";
import {
  seedFindingReverificationPass,
  seedPendingDecisionFinding,
  seedSupersededPendingDecisionFinding,
  seedValidationRound,
  setValidationPassOffsets,
} from "./validation-v2-schema";

describe("validation v2 compatibility fixtures", () => {
  it("builds several validator roles and agents with a nominated default", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const topology = await createValidatorTopology(db, s, {
        count: 3,
        defaultIndex: 1,
        executionGenerations: [2, 4, 6],
        sessionIds: ["validator-session-1", "validator-session-2", null],
      });

      expect(topology.validators).toHaveLength(3);
      expect(topology.defaultValidatorRoleId).toBe(topology.validators[1]?.roleId);
      expect(topology.defaultValidatorAgentId).toBe(topology.validators[1]?.agent.id);
      const roleIds = topology.validators.map((validator) => validator.roleId);
      const storedRoles = await db.select().from(roles).where(inArray(roles.id, roleIds));
      const storedWorkflowRoles = await db
        .select()
        .from(workflowRoles)
        .where(
          and(eq(workflowRoles.workflowId, s.workflowId), inArray(workflowRoles.roleId, roleIds)),
        );
      const storedAgents = await db
        .select()
        .from(agents)
        .where(
          inArray(
            agents.id,
            topology.validators.map((validator) => validator.agent.id),
          ),
        );
      const [storedWorkflow] = await db
        .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
        .from(workflows)
        .where(eq(workflows.id, s.workflowId))
        .limit(1);

      expect(storedRoles.every((role) => role.isValidator)).toBe(true);
      expect(storedWorkflowRoles).toHaveLength(3);
      expect(storedWorkflow?.defaultValidatorRoleId).toBe(topology.validators[1]?.roleId);
      expect(storedAgents.map((agent) => agent.executionGeneration).sort()).toEqual([2, 4, 6]);
      expect(storedAgents.map((agent) => agent.sessionId).sort()).toEqual([
        null,
        "validator-session-1",
        "validator-session-2",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("builds an MCP session for a selected agent with runtime, generation and goal scope", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const topology = await createValidatorTopology(db, s, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");

      const session = buildMcpSession(s, "worker", {
        agent: { ...validator.agent, executionGeneration: 3 },
        validationEffort: "full",
        runtimeId: "runtime-validation-v2",
        executionGeneration: 7,
        sessionId: "mcp-validation-v2",
        goalScope: {
          taskId: "goal-task-id",
          projectId: s.projectId,
          escalationTaskId: "goal-escalation-task-id",
          isGoalie: true,
        },
      });

      expect(session).toMatchObject({
        agentId: validator.agent.id,
        roleId: validator.roleId,
        role: "worker",
        isValidator: true,
        validationEffort: "full",
        agentRuntimeId: "runtime-validation-v2",
        executionGeneration: 7,
        scopeTaskId: "goal-task-id",
        scopeProjectId: s.projectId,
        goalEscalationTaskId: "goal-escalation-task-id",
        isGoalie: true,
      });
      expect(session.invocationScope.mcpSessionId).toBe("mcp-validation-v2");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("selects one validator explicitly and retains the exactly-one fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const single = await scaffoldTask(db);
      await makeWorkerValidator(db, single.workerRoleId);
      const fallback = await validationCredentials(db, single.taskId);
      expect(fallback.request.validatorRoleId).toBe(single.workerRoleId);

      const several = await scaffoldTask(db, {
        accountId: single.accountId,
        userId: single.userId,
        taskNumber: 2,
        taskSlug: "task-2",
      });
      const topology = await createValidatorTopology(db, several, {
        count: 2,
        executionGenerations: [3, 8],
      });
      const selected = topology.validators[1];
      if (!selected) throw new Error("selected validator fixture missing");

      const credentials = await validationCredentials(db, several.taskId, undefined, {
        roleId: selected.roleId,
        agentId: selected.agent.id,
      });
      expect(credentials.request.validatorRoleId).toBe(selected.roleId);
      const defaultCredentials = await validationCredentials(db, several.taskId);
      expect(defaultCredentials.request.validatorRoleId).toBe(topology.defaultValidatorRoleId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("seeds a task whose current submitted Result is attempt five", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const seeded = await seedResultAtAttemptFive(db, s.taskId, "Attempt cap fixture");
      const attempts = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.resultId, seeded.resultId))
        .orderBy(asc(resultAttempts.attemptNumber));
      const [result] = await db
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, seeded.resultId))
        .limit(1);

      expect(seeded.attemptNumber).toBe(5);
      expect(seeded.attemptIds).toHaveLength(5);
      expect(attempts.map((attempt) => attempt.attemptNumber)).toEqual([1, 2, 3, 4, 5]);
      expect(attempts.map((attempt) => attempt.state)).toEqual([
        "changes_requested",
        "changes_requested",
        "changes_requested",
        "changes_requested",
        "submitted",
      ]);
      expect(result?.currentAttemptId).toBe(seeded.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("seeds a round with mixed pass states and exact requester snapshots", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const topology = await createValidatorTopology(db, s, { count: 2 });
      const result = await seedResultAtAttemptFive(db, s.taskId);
      const first = topology.validators[0];
      const second = topology.validators[1];
      if (!first || !second) throw new Error("validator topology is incomplete");
      const target = {
        targetKind: validationTargetKindEnum[1],
        resultId: result.resultId,
        attemptId: result.attemptId,
      } as const;

      const seeded = await seedValidationRound(db, s, {
        target,
        passes: [
          {
            kind: validationKindEnum[1],
            status: "queued",
            requestedRoleId: first.roleId,
            requestedRoleSlug: first.roleName,
            purpose: validationPurposeEnum[0],
            isReverification: false,
            requesterKind: "user",
            requesterUserId: s.userId,
          },
          {
            kind: validationKindEnum[1],
            status: "completed",
            requestedRoleId: second.roleId,
            requestedRoleSlug: second.roleName,
            purpose: validationPurposeEnum[0],
            isReverification: false,
            requesterKind: "coordinator",
            requestedByAgentId: s.coordinator.id,
            requesterTaskId: s.taskId,
            validatorAgentId: second.agent.id,
          },
        ],
      });
      const [round] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, seeded.roundId));
      const passRows = await db
        .select()
        .from(validations)
        .where(eq(validations.roundId, seeded.roundId));

      expect(round?.status).toBe("running");
      expect(passRows.map((pass) => pass.status).sort()).toEqual(["completed", "queued"]);
      expect(passRows.find((pass) => pass.status === "queued")).toMatchObject({
        requesterKind: "user",
        requesterUserId: s.userId,
        requestedRoleId: first.roleId,
      });
      expect(passRows.find((pass) => pass.status === "completed")).toMatchObject({
        requesterKind: "coordinator",
        requestedByAgentId: s.coordinator.id,
        requesterTaskId: s.taskId,
        requestedRoleId: second.roleId,
      });
      expect(passRows.find((pass) => pass.status === "completed")?.completedAt).not.toBeNull();

      await setValidationPassOffsets(db, s.taskId, { plan: 2, result: 4 });
      const [task] = await db
        .select({
          plan: tasks.planValidationPassOffset,
          result: tasks.resultValidationPassOffset,
        })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      expect(task).toEqual({ plan: 2, result: 4 });
      await expect(setValidationPassOffsets(db, s.taskId, { result: -1 })).rejects.toThrow(
        "non-negative integers",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("seeds pending decisions, superseded lineage and a bound re-verification", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const topology = await createValidatorTopology(db, s, { count: 2 });
      const result = await seedResultAtAttemptFive(db, s.taskId);
      const first = topology.validators[0];
      const second = topology.validators[1];
      if (!first || !second) throw new Error("validator topology is incomplete");
      const target = {
        targetKind: validationTargetKindEnum[1],
        resultId: result.resultId,
        attemptId: result.attemptId,
      } as const;
      const originalRound = await seedValidationRound(db, s, {
        target,
        status: "settled",
        passes: [first, second].map((validator) => ({
          kind: validationKindEnum[1],
          status: "completed" as const,
          requestedRoleId: validator.roleId,
          requestedRoleSlug: validator.roleName,
          purpose: validationPurposeEnum[0],
          isReverification: false,
          requesterKind: "system" as const,
          validatorAgentId: validator.agent.id,
        })),
      });
      const originalValidationId = originalRound.passes[0]?.id;
      const secondOriginalValidationId = originalRound.passes[1]?.id;
      if (!originalValidationId || !secondOriginalValidationId) {
        throw new Error("original validation passes are incomplete");
      }
      const pending = await seedPendingDecisionFinding(db, s, {
        validationId: originalValidationId,
        validatorAgentId: first.agent.id,
        title: "Owner must choose",
        proposal: "Approve the contract change",
      });
      const reverify = await seedFindingReverificationPass(db, s, {
        findingId: pending.findingId,
        target,
        pass: {
          kind: validationKindEnum[1],
          status: "running",
          requestedRoleId: first.roleId,
          requestedRoleSlug: first.roleName,
          requesterKind: "coordinator",
          requestedByAgentId: s.coordinator.id,
          requesterTaskId: s.taskId,
          validatorAgentId: first.agent.id,
        },
      });
      const superseded = await seedSupersededPendingDecisionFinding(db, s, {
        originalValidationId: secondOriginalValidationId,
        successorValidationId: reverify.validationId,
        validatorAgentId: second.agent.id,
      });
      const rows = await db
        .select()
        .from(validationFindings)
        .where(
          inArray(validationFindings.id, [
            pending.findingId,
            superseded.lineageRootFindingId,
            superseded.successorFindingId,
          ]),
        );
      const root = rows.find((finding) => finding.id === superseded.lineageRootFindingId);
      const successor = rows.find((finding) => finding.id === superseded.successorFindingId);
      const pendingRow = rows.find((finding) => finding.id === pending.findingId);

      expect(pendingRow?.reverifyValidationId).toBe(reverify.validationId);
      expect(pendingRow?.decisionOptions).toEqual([
        "Approve the contract change",
        "Keep the current scope.",
      ]);
      expect(root).toMatchObject({
        status: "closed",
        closedReason: "superseded",
        decisionStatus: "pending",
        lineageRootFindingId: superseded.lineageRootFindingId,
      });
      expect(successor).toMatchObject({
        status: "open",
        decisionStatus: "none",
        supersedesFindingId: superseded.lineageRootFindingId,
        lineageRootFindingId: superseded.lineageRootFindingId,
      });
      const decisions = await db
        .select()
        .from(findingDecisions)
        .where(
          inArray(findingDecisions.findingId, [pending.findingId, superseded.lineageRootFindingId]),
        );
      expect(decisions).toHaveLength(2);
      // Only a coordinator escalation makes a decision pending.
      expect(decisions.every((decision) => decision.actorKind === "coordinator")).toBe(true);
      expect(decisions.every((decision) => decision.decision === "needs_decision")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
