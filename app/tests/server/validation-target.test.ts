import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { taskStates } from "@/server/db/schema";
import { getAuth } from "@/server/auth/auth";
import { resolveValidations } from "@/server/engine/task-views";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  createValidatorTopology,
  scaffoldTask,
  signUpAndCreateOrganization,
} from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";

// The findings drawer's one query: a selector names a pass, a plan revision or
// a Result attempt, and the target it resolves to is the whole Result (or plan
// cycle) — a later attempt's pass resolves what an earlier one reported.

describe("task.getValidationTarget", () => {
  it("scopes a result selector to the Result, collapses lineages in All, and carries the note", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "owner-org",
      });
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      const scaffold = await scaffoldTask(db, {
        accountId: organizationId,
        userId,
        taskStatus: "running",
      });
      const topology = await createValidatorTopology(db, scaffold, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      const result = await seedSubmittedResultV2(db, scaffold.taskId, { attemptNumber: 2 });
      const [firstAttempt, secondAttempt] = result.attemptIds;
      if (!firstAttempt || !secondAttempt) throw new Error("two attempts expected");
      const pass = (attemptId: string, purpose: "fresh" | "reverify") =>
        seedValidationRound(db, scaffold, {
          target: { targetKind: "result", resultId: result.resultId, attemptId },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: validator.agent.id,
              requestedRoleId: validator.roleId,
              requestedRoleSlug: validator.roleName,
              purpose,
              isReverification: purpose === "reverify",
              requesterKind: "system",
              result: `${purpose} summary`,
            },
          ],
        });
      const first = (await pass(firstAttempt, "fresh")).passes[0];
      const second = (await pass(secondAttempt, "reverify")).passes[0];
      if (!first || !second) throw new Error("pass fixture missing");
      // Pass 1 reported the finding; the child disputed it; pass 2 carried it
      // forward as a successor, so `All` shows one finding, the successor.
      const root = await seedValidationFinding(db, scaffold, {
        validationId: first.id,
        attemptId: firstAttempt,
        title: "Bound the retry loop",
        status: "closed",
        closedReason: "superseded",
        decision: "wont_fix",
        decisionStatus: "resolved",
        decisions: [
          {
            decision: "wont_fix",
            actorKind: "coordinator",
            actorAgentId: scaffold.coordinator.id,
            comment: "The queue depth bounds it already.",
          },
        ],
      });
      await seedValidationFinding(db, scaffold, {
        validationId: second.id,
        attemptId: secondAttempt,
        title: "Bound the retry loop",
        supersedesFindingId: root.findingId,
        lineageRootFindingId: root.findingId,
      });

      const scope = { projectId: scaffold.projectId, taskId: scaffold.taskId };
      const foreign = await scaffoldTask(db);
      const foreignResult = await seedSubmittedResultV2(db, foreign.taskId);
      await expect(
        caller.task.getValidationTarget({
          ...scope,
          selector: { kind: "result", attemptId: foreignResult.attemptId },
        }),
      ).resolves.toBeNull();
      await expect(
        caller.task.getValidationTarget({
          ...scope,
          selector: { kind: "result", attemptId: null },
        }),
      ).resolves.toMatchObject({ target: { resultId: null, attemptId: null }, passes: [] });

      const byAttempt = await caller.task.getValidationTarget({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        selector: { kind: "result", attemptId: secondAttempt },
      });
      if (!byAttempt) throw new Error("target not found");
      expect(byAttempt.viewVersion).toBeTypeOf("number");
      expect(byAttempt.target.kind).toBe("result");
      expect(byAttempt.target.label).toMatch(
        new RegExp(`^unc://${scaffold.projectSlug}/result/\\d+$`),
      );
      expect(byAttempt.target.canActOnFindings).toBe(true);
      expect(byAttempt.selectedValidationId).toBeNull();
      expect(byAttempt.passes.map((p) => [p.id, p.purpose, p.summary])).toEqual([
        [first.id, "fresh", "fresh summary"],
        [second.id, "reverify", "reverify summary"],
      ]);
      expect(byAttempt.all).toHaveLength(1);
      expect(byAttempt.all[0]).toMatchObject({
        validationId: second.id,
        ref: `unc://${scaffold.projectSlug}/validation/${String(second.number)}/1`,
        status: "open",
        decision: "wont_fix",
        decisionStatus: "resolved",
        note: { author: "coordinator", text: "The queue depth bounds it already." },
      });
      // The pass tab keeps the original, closed as superseded, with the same note.
      expect(byAttempt.passes[0]?.findings).toEqual([
        expect.objectContaining({
          id: root.findingId,
          status: "closed",
          closedReason: "superseded",
          note: { author: "coordinator", text: "The queue depth bounds it already." },
        }),
      ]);

      const byPass = await caller.task.getValidationTarget({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        selector: { validationId: first.id },
      });
      expect(byPass?.selectedValidationId).toBe(first.id);
      expect(byPass?.passes.map((p) => p.id)).toEqual([first.id, second.id]);
      // Owner actions are task-wide: any pass of a task that is not closed.
      expect(byPass?.target.canActOnFindings).toBe(true);

      await db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "abandoned",
          closureCause: "user",
          finishedAt: new Date(),
        })
        .where(eq(taskStates.taskId, scaffold.taskId));
      const closed = await caller.task.getValidationTarget({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        selector: { validationId: first.id },
      });
      expect(closed?.target.canActOnFindings).toBe(false);
      const [closedRow] = await resolveValidations(db, scaffold.taskId);
      expect(closedRow?.canActOnFindings).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries the owner's reject reason as the note once it is the last word", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "owner-org",
      });
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      const scaffold = await scaffoldTask(db, {
        accountId: organizationId,
        userId,
        taskStatus: "running",
      });
      const topology = await createValidatorTopology(db, scaffold, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      const result = await seedSubmittedResultV2(db, scaffold.taskId);
      const [attemptId] = result.attemptIds;
      if (!attemptId) throw new Error("attempt expected");
      const round = await seedValidationRound(db, scaffold, {
        target: { targetKind: "result", resultId: result.resultId, attemptId },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: validator.agent.id,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
            result: "fresh summary",
          },
        ],
      });
      const pass = round.passes[0];
      if (!pass) throw new Error("pass fixture missing");
      // The coordinator disputed it; the owner rejected it with a reason.
      // The owner's reason is the newer comment, so it is the note everywhere.
      await seedValidationFinding(db, scaffold, {
        validationId: pass.id,
        attemptId,
        title: "Bound the retry loop",
        status: "closed",
        closedReason: "rejected",
        decision: "reject",
        decisionStatus: "resolved",
        decisions: [
          {
            decision: "wont_fix",
            actorKind: "coordinator",
            actorAgentId: scaffold.coordinator.id,
            comment: "The queue depth bounds it already.",
          },
          {
            decision: "reject",
            actorKind: "user",
            actorUserId: userId,
            comment: "Out of scope for this release.",
          },
        ],
      });
      const note = { author: "user", text: "Out of scope for this release." };

      const target = await caller.task.getValidationTarget({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        selector: { validationId: pass.id },
      });
      expect(target?.all).toEqual([
        expect.objectContaining({ status: "closed", closedReason: "rejected", note }),
      ]);

      const [live] = await resolveValidations(db, scaffold.taskId);
      expect(live?.findings).toEqual([
        expect.objectContaining({ status: "closed", closedReason: "rejected", note }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resolveValidations", () => {
  it("names a validator owned by another task, as a goal-requested reviewer is", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const goal = await scaffoldTask(db, { taskStatus: "running" });
      // The reviewer belongs to the goal; its pass belongs to the reviewed child.
      const topology = await createValidatorTopology(db, goal, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      const result = await seedSubmittedResultV2(db, scaffold.taskId);
      const [attemptId] = result.attemptIds;
      if (!attemptId) throw new Error("attempt expected");
      await seedValidationRound(db, scaffold, {
        target: { targetKind: "result", resultId: result.resultId, attemptId },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: validator.agent.id,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
            result: "goal review",
          },
        ],
      });

      const [row] = await resolveValidations(db, scaffold.taskId);
      expect(row?.validatorAgentId).toBe(validator.agent.id);
      expect(row?.validator).toEqual({
        taskId: goal.taskId,
        wireName: validator.agent.wireName,
        roleId: validator.roleId,
        instanceIndex: 1,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
