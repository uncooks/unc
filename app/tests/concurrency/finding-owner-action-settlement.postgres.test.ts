import { updateTaskPolicy } from "../helpers/fixtures";
/**
 * Real PostgreSQL proofs that a user may reject an open finding after its
 * round settles and after a newer Plan revision or Result attempt carries it
 * into re-verification. Targets move through real submission and settlement;
 * each race pins its writers behind a held task or validator row and reads the
 * outcome from a connection outside them.
 */
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import { withDbRetry } from "@/server/db/retry";

import { formatValidationFindingRef } from "@/lib/unc-ref";
import {
  pendingAgentInputs,
  plans,
  resultAttempts,
  tasks,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { submitResult } from "@/server/engine/results/service";
import { completeValidationPass } from "@/server/engine/validation";
import { taskAcceptsFindingOwnerActions } from "@/server/engine/task-views";
import { openRound } from "@/server/engine/validation-rounds";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

type TargetKind = "plan" | "result";

interface SettlementFixture {
  kind: TargetKind;
  scaffold: ScaffoldResult;
  /** The Plan id or the Result attempt id the round reviewed. */
  targetId: string;
  roundValidationId: string;
  /** The validator agent, a candidate every submission on the task locks. */
  validatorAgentId: number;
  findings: { id: string; ref: string }[];
  settle: () => Promise<void>;
}

function ctx(session: PostgresSession, scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db: session.db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "finding-owner-action-settlement",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describePostgres("finding reject after round settlement", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 97_600;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "finding_owner_action_settlement",
      schema: { kind: "app" },
    });
    seeder = await env.session("finding reject settlement seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  /** A live round on a fresh target with two MAJOR findings, not yet settled. */
  async function liveRound(kind: TargetKind, findingCount = 2): Promise<SettlementFixture> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `reject-settlement-${String(taskNumber)}`,
      taskStatus: kind === "plan" ? "planning" : "running",
      coordinatorState: "idle",
      requirePlanApproval: true,
    });
    if (kind === "result") {
      // An answer Result: no repository head to probe or publish.
      await updateTaskPolicy(seeder.db, scaffold.taskId, { deliveryCode: "not_required" });
    }
    const topology = await createValidatorTopology(seeder.db, scaffold, {
      freezeExecution: true,
      count: 1,
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    let targetId: string;
    let target: Parameters<typeof openRound>[1]["target"];
    if (kind === "plan") {
      const submitted = await mcpSubmitPlan(
        seeder.db,
        buildMcpSession(scaffold, "coordinator", { requirePlanApproval: true }),
        "Plan whose findings the user rejects after settlement",
        { commandId: `submit-plan-${ulid()}`, currentPlanId: null },
      );
      targetId = submitted.planId;
      target = { kind: "plan", taskId: scaffold.taskId, planId: submitted.planId };
    } else {
      const submitted = await submitResult(
        seeder.db,
        {
          taskId: scaffold.taskId,
          projectId: scaffold.projectId,
          coordinatorAgentId: scaffold.coordinator.id,
          executionGeneration: 0,
        },
        { commandId: `submit-result-${ulid()}`, summary: "First Result attempt", include: [] },
      );
      targetId = submitted.attemptId;
      target = {
        kind: "result",
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
      };
    }
    const opened = await openRound(seeder.db, {
      target,
      requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
      passes: [{ assignment: "Review the target" }],
      commandId: `reject-settlement-round-${ulid()}`,
    });
    const pass = opened.validations[0];
    if (pass?.status !== "running" || !pass.todoId) throw new Error("validation pass missing");
    const [row] = await seeder.db
      .select({ number: validations.number })
      .from(validations)
      .where(eq(validations.id, pass.validationId));
    if (!row) throw new Error("validation row missing");
    const findings: { id: string; ref: string }[] = [];
    for (let position = 1; position <= findingCount; position += 1) {
      const finding = await reportFinding(seeder.db, {
        validationId: pass.validationId,
        callerAgentId: pass.validatorAgentId,
        commandId: `reject-settlement-finding-${String(position)}-${pass.validationId}`,
        severity: "MAJOR",
        title: `Settled finding ${String(position)}`,
      });
      findings.push({
        id: finding.id,
        ref: formatValidationFindingRef(scaffold.projectSlug, row.number, position),
      });
    }
    const todoId = pass.todoId;
    return {
      kind,
      scaffold,
      targetId,
      roundValidationId: pass.validationId,
      validatorAgentId: validator.agent.id,
      findings,
      settle: async () => {
        const completed = await completeValidationPass(seeder.db, {
          validationId: pass.validationId,
          todoId,
          summary: "Severe findings remain.",
          senderAgentId: pass.validatorAgentId,
          senderWire: validator.agent.wireName,
          commandId: `complete-${pass.validationId}`,
        });
        expect(completed.settled).toBe(true);
      },
    };
  }

  function allowed(db: PostgresSession["db"], fixture: SettlementFixture): Promise<boolean> {
    return taskAcceptsFindingOwnerActions(db, fixture.scaffold.taskId);
  }

  async function targetState(fixture: SettlementFixture) {
    if (fixture.kind === "plan") {
      const [plan] = await seeder.db
        .select({ state: plans.approvalStatus, isCurrent: plans.isCurrent })
        .from(plans)
        .where(eq(plans.id, fixture.targetId));
      return plan;
    }
    const [attempt] = await seeder.db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, fixture.targetId));
    return attempt;
  }

  function reject(session: PostgresSession, fixture: SettlementFixture, findingIndex: number) {
    const finding = fixture.findings[findingIndex];
    if (!finding) throw new Error("finding fixture missing");
    return taskOrchestrationRouter
      .createCaller(ctx(session, fixture.scaffold))
      .actOnValidationFinding({
        projectId: fixture.scaffold.projectId,
        taskId: fixture.scaffold.taskId,
        findingRef: finding.ref,
        action: "reject",
        text: "The user accepts this risk.",
        commandId: `reject-${finding.id}`,
      });
  }

  /** The coordinator answers every open finding, as the submission gate requires. */
  async function coordinatorAnswers(fixture: SettlementFixture, findingIndexes: number[]) {
    for (const index of findingIndexes) {
      const finding = fixture.findings[index];
      if (!finding) throw new Error("finding fixture missing");
      await decideFinding(seeder.db, {
        findingId: finding.id,
        commandId: `fixed-${finding.id}`,
        actor: { kind: "coordinator", agentId: fixture.scaffold.coordinator.id },
        decision: "fixed",
      });
    }
  }

  type RaceOutcome = Awaited<ReturnType<typeof reject>> | null;

  async function resubmit(session: PostgresSession, fixture: SettlementFixture) {
    if (fixture.kind === "plan") {
      await mcpSubmitPlan(
        session.db,
        buildMcpSession(fixture.scaffold, "coordinator", { requirePlanApproval: true }),
        "Revised plan",
        { commandId: `resubmit-plan-${ulid()}`, currentPlanId: fixture.targetId },
      );
      return;
    }
    await submitResult(
      session.db,
      {
        taskId: fixture.scaffold.taskId,
        projectId: fixture.scaffold.projectId,
        coordinatorAgentId: fixture.scaffold.coordinator.id,
        executionGeneration: 0,
      },
      { commandId: `resubmit-result-${ulid()}`, summary: "Second Result attempt", include: [] },
    );
  }

  async function findingRow(findingId: string) {
    const [row] = await seeder.db
      .select()
      .from(validationFindings)
      .where(eq(validationFindings.id, findingId));
    if (!row) throw new Error("finding row missing");
    return row;
  }

  it.each(["plan", "result"] as const)(
    "%s: reject holds through settlement and follows the lineage into re-verification",
    async (kind) => {
      const fixture = await liveRound(kind);
      expect(await allowed(seeder.db, fixture)).toBe(true);

      await fixture.settle();
      expect(await targetState(fixture)).toMatchObject(
        kind === "plan" ? { state: "rejected", isCurrent: true } : { state: "changes_requested" },
      );
      expect(await allowed(seeder.db, fixture)).toBe(true);

      const rejecter = await env.session(`${kind} settled rejecter`);
      await expect(reject(rejecter, fixture, 0)).resolves.toMatchObject({ replayed: false });
      const first = fixture.findings[0];
      if (!first) throw new Error("finding fixture missing");
      expect(await findingRow(first.id)).toMatchObject({
        status: "closed",
        closedReason: "rejected",
        decision: "reject",
      });
      // Nobody reviews a settled round, so the coordinator is the only recipient.
      expect(
        (
          await seeder.db
            .select({ targetAgentId: pendingAgentInputs.targetAgentId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, first.id))
        ).map((row) => row.targetAgentId),
      ).toEqual([fixture.scaffold.coordinator.id]);

      await coordinatorAnswers(fixture, [1]);
      await resubmit(seeder, fixture);
      const second = fixture.findings[1];
      if (!second) throw new Error("finding fixture missing");
      // The newer target carries the open lineage into re-verification; the
      // owner may still reject it, and the reviewing validator hears of it.
      const carried = await findingRow(second.id);
      expect(carried.status).toBe("open");
      expect(carried.reverifyValidationId).not.toBeNull();
      expect(await allowed(seeder.db, fixture)).toBe(true);
      await expect(reject(rejecter, fixture, 1)).resolves.toMatchObject({ replayed: false });
      expect(await findingRow(second.id)).toMatchObject({
        status: "closed",
        closedReason: "rejected",
      });
      expect(
        (
          await seeder.db
            .select({ targetAgentId: pendingAgentInputs.targetAgentId })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.refId, second.id))
        ).map((row) => row.targetAgentId),
      ).toContain(fixture.scaffold.coordinator.id);
      // The lineage rejected before resubmission never reaches re-verification.
      expect((await findingRow(first.id)).reverifyValidationId).toBeNull();
    },
  );

  it.each([
    ["plan", "resubmission"],
    ["plan", "reject"],
    ["result", "resubmission"],
    ["result", "reject"],
  ] as const)("%s: reject racing resubmission with the %s first", async (kind, first) => {
    const fixture = await liveRound(kind, 1);
    await fixture.settle();
    await coordinatorAnswers(fixture, [0]);
    const finding = fixture.findings[0];
    if (!finding) throw new Error("finding fixture missing");

    // Submission locks the task row before its agents. Resubmission first: a
    // held validator row stops the submission while it owns the task row, so
    // the reject queues behind it. Result submission authorizes in its own
    // transaction without that row. Reject first: a held task row queues the
    // reject ahead of the submission.
    const holder = await env.session(`${kind} ${first} holder`);
    const resubmitter = await env.session(`${kind} ${first} resubmitter`);
    const rejecter = await env.session(`${kind} ${first} rejecter`);
    let holderOpen = true;
    await holder.query("BEGIN");
    if (first === "resubmission") {
      await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
        fixture.validatorAgentId,
      ]);
    } else {
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
        fixture.scaffold.taskId,
      ]);
    }
    const start = {
      resubmission: async () => {
        await resubmit(resubmitter, fixture);
        return null;
      },
      reject: () => reject(rejecter, fixture, 0),
    };
    const session = { resubmission: resubmitter, reject: rejecter };
    const second = first === "resubmission" ? "reject" : "resubmission";
    const runs: Promise<RaceOutcome>[] = [];
    try {
      const firstRun = start[first]();
      runs.push(firstRun);
      expect(await env.waitUntilBlocked(session[first])).toContain(holder.pid);
      const secondRun = start[second]();
      runs.push(secondRun);
      // A second waiter on the held task row queues behind the first one's
      // tuple lock, so either pid may be reported.
      expect(await env.waitUntilBlocked(session[second])).toEqual(
        expect.arrayContaining([
          first === "resubmission"
            ? resubmitter.pid
            : expect.toSatisfy((pid: number) => pid === holder.pid || pid === rejecter.pid),
        ]),
      );
      await holder.query("COMMIT");
      holderOpen = false;
      const [firstOutcome, secondOutcome] = await Promise.allSettled([firstRun, secondRun]);
      const outcomes = {
        [first]: firstOutcome,
        [second]: secondOutcome,
      } as Record<"resubmission" | "reject", PromiseSettledResult<RaceOutcome>>;

      if (outcomes.resubmission.status === "rejected") throw outcomes.resubmission.reason;
      const stored = await findingRow(finding.id);
      if (first === "resubmission") {
        // The newer target took over first: the reject read its recipients
        // before the re-verification pass existed, so it refuses and a retry
        // reaches the reviewing validator too.
        if (outcomes.reject.status !== "rejected") throw new Error("stale reject committed");
        expect(outcomes.reject.reason).toMatchObject({
          code: "CONFLICT",
          message: "finding recipients changed while the action was prepared",
        });
        expect(stored.status).toBe("open");
        expect(stored.reverifyValidationId).not.toBeNull();
      } else {
        // The reject settled the finding first, so the submission gate had
        // nothing left to hold and both commands committed.
        expect(outcomes.reject.status).toBe("fulfilled");
        expect(stored).toMatchObject({ status: "closed", closedReason: "rejected" });
        expect(stored.reverifyValidationId).toBeNull();
      }
      expect(await allowed(seeder.db, fixture)).toBe(true);
      const newerTargets =
        kind === "plan"
          ? await seeder.db
              .select({ id: plans.id })
              .from(plans)
              .where(and(eq(plans.taskId, fixture.scaffold.taskId), eq(plans.isCurrent, true)))
          : await seeder.db
              .select({ id: resultAttempts.id })
              .from(resultAttempts)
              .where(
                and(
                  eq(resultAttempts.taskId, fixture.scaffold.taskId),
                  eq(resultAttempts.attemptNumber, 2),
                ),
              );
      expect(newerTargets).toHaveLength(1);
      expect(newerTargets[0]?.id).not.toBe(fixture.targetId);
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await Promise.allSettled(runs);
    }
  });
  // A Result attempt under validation is in assessment, which refuses a new
  // attempt, so only a Plan can be resubmitted while its pass is live.
  it("plan: a live-pass reject and a resubmission that close a lock cycle both settle", async () => {
    const kind = "plan";
    const fixture = await liveRound(kind, 1);
    await coordinatorAnswers(fixture, [0]);
    const finding = fixture.findings[0];
    if (!finding) throw new Error("finding fixture missing");

    // Both queue behind one held task row. Whichever commits second may find
    // the other's writes: PostgreSQL may break a lock cycle with 40P01, the
    // fenced submit_plan retries a victim, which this test mirrors by
    // wrapping the unfenced body, and the reject retries its own.
    const holder = await env.session(`${kind} live-pass task holder`);
    const resubmitter = await env.session(`${kind} live-pass resubmitter`);
    const rejecter = await env.session(`${kind} live-pass rejecter`);
    let holderOpen = true;
    const runs: Promise<RaceOutcome>[] = [];
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.scaffold.taskId]);
    try {
      const resubmission = withDbRetry(async () => {
        await resubmit(resubmitter, fixture);
        return null;
      });
      runs.push(resubmission);
      expect(await env.waitUntilBlocked(resubmitter)).toContain(holder.pid);
      const rejected = reject(rejecter, fixture, 0);
      runs.push(rejected);
      expect(await env.waitUntilBlocked(rejecter)).not.toHaveLength(0);
      await holder.query("COMMIT");
      holderOpen = false;
      const [submitted, rejectOutcome] = await Promise.allSettled([resubmission, rejected]);

      if (submitted.status === "rejected") throw submitted.reason;
      const stored = await findingRow(finding.id);
      if (rejectOutcome.status === "fulfilled") {
        expect(stored).toMatchObject({ closedReason: "rejected", decision: "reject" });
      } else {
        // The submission committed first and moved the lineage's review.
        expect(rejectOutcome.reason).toMatchObject({ code: "CONFLICT" });
        expect(stored.closedReason).not.toBe("rejected");
      }
      expect(await allowed(seeder.db, fixture)).toBe(true);
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await Promise.allSettled(runs);
    }
  });

  /**
   * The coordinator escalates in its own transaction, task row first as the
   * MCP fence takes it, and holds the commit until released.
   */
  function escalate(
    session: PostgresSession,
    fixture: SettlementFixture,
    hold?: { decided: ReturnType<typeof barrier>; mayCommit: ReturnType<typeof barrier> },
  ) {
    const finding = fixture.findings[0];
    if (!finding) throw new Error("finding fixture missing");
    return session.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.scaffold.taskId))
        .for("update");
      const decided = await decideFinding(tx, {
        findingId: finding.id,
        commandId: `escalate-${finding.id}`,
        actor: { kind: "coordinator", agentId: fixture.scaffold.coordinator.id },
        decision: "needs_decision",
        comment: "Should the retry limit be part of this plan?",
        options: ["Add the retry limit to this plan.", "Leave the retry limit to the runtime."],
      });
      if (hold) {
        hold.decided.release();
        await hold.mayCommit.wait;
      }
      return decided;
    });
  }

  async function escalationFixture() {
    const fixture = await liveRound("plan", 1);
    await fixture.settle();
    const finding = fixture.findings[0];
    if (!finding) throw new Error("finding fixture missing");
    await decideFinding(seeder.db, {
      findingId: finding.id,
      commandId: `wont-fix-${finding.id}`,
      actor: { kind: "coordinator", agentId: fixture.scaffold.coordinator.id },
      decision: "wont_fix",
      comment: "The runtime owns the retry limit.",
    });
    return { fixture, finding };
  }

  it("plan: an escalation that commits first refuses the resubmission that waited behind it", async () => {
    const { fixture, finding } = await escalationFixture();
    const coordinator = await env.session("escalating coordinator");
    const resubmitter = await env.session("resubmission behind escalation");
    const hold = { decided: barrier(), mayCommit: barrier() };
    try {
      const escalation = escalate(coordinator, fixture, hold);
      await hold.decided.wait;
      const resubmission = resubmit(resubmitter, fixture);
      expect(await env.waitUntilBlocked(resubmitter)).toContain(coordinator.pid);
      hold.mayCommit.release();
      const [escalated, submitted] = await Promise.allSettled([escalation, resubmission]);

      expect(escalated.status).toBe("fulfilled");
      if (submitted.status !== "rejected") throw new Error("resubmission should be refused");
      expect(String(submitted.reason)).toContain(
        `submit_plan_pending_finding_decisions:${finding.ref}`,
      );
      const stored = await findingRow(finding.id);
      expect(stored).toMatchObject({ status: "open", decisionStatus: "pending" });
      expect(stored.reverifyValidationId).toBeNull();
    } finally {
      hold.mayCommit.release();
    }
  });

  it("plan: a resubmission that commits first refuses the escalation that waited behind it", async () => {
    const { fixture, finding } = await escalationFixture();
    // The held validator row stops the submission while it owns the task row,
    // so the escalation queues behind the submission.
    const holder = await env.session("validator holder");
    const resubmitter = await env.session("resubmission first");
    const coordinator = await env.session("escalation behind resubmission");
    let holderOpen = true;
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
      fixture.validatorAgentId,
    ]);
    const runs: (ReturnType<typeof resubmit> | ReturnType<typeof escalate>)[] = [];
    try {
      const resubmission = resubmit(resubmitter, fixture);
      runs.push(resubmission);
      expect(await env.waitUntilBlocked(resubmitter)).toContain(holder.pid);
      const escalation = escalate(coordinator, fixture);
      runs.push(escalation);
      expect(await env.waitUntilBlocked(coordinator)).toContain(resubmitter.pid);
      await holder.query("COMMIT");
      holderOpen = false;
      const [submitted, escalated] = await Promise.allSettled([resubmission, escalation]);

      if (submitted.status === "rejected") throw submitted.reason;
      if (escalated.status !== "rejected") throw new Error("escalation should be refused");
      expect(String(escalated.reason)).toContain(`finding ${finding.ref} is under re-verification`);
      const stored = await findingRow(finding.id);
      expect(stored.decisionStatus).not.toBe("pending");
      expect(stored.reverifyValidationId).not.toBeNull();
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await Promise.allSettled(runs);
    }
  });
});
