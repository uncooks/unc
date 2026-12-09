import { updateTaskPolicy } from "../helpers/fixtures";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  closeOrdinaryFindingsOnAcceptance,
  decideFinding,
  closeOrdinaryFindingsForBudgetExhaustion,
} from "@/server/engine/findings";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  seedSubmittedResultV2,
  type SeedSubmittedResultV2Result,
} from "../helpers/result-fixtures";
import {
  seedPendingDecisionFinding,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";

interface ResultFindingFixture {
  scaffold: ScaffoldResult;
  result: SeedSubmittedResultV2Result;
  validationId: string;
  validatorAgentId: number;
}

describePostgres("validation findings under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 2900;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "validation_findings", schema: { kind: "app" } });
    seeder = await env.session("validation finding seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function resultFindingFixture(): Promise<ResultFindingFixture> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `finding-race-${String(taskNumber)}`,
      coordinatorState: "idle",
    });
    const topology = await createValidatorTopology(seeder.db, scaffold, {
      count: 1,
      state: "working",
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validation finding validator missing");
    await updateTaskPolicy(seeder.db, scaffold.taskId, { deliveryCode: "not_required" });
    const result = await seedSubmittedResultV2(seeder.db, scaffold.taskId);
    const round = await seedValidationRound(seeder.db, scaffold, {
      target: {
        targetKind: "result",
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      status: "settled",
      settlementReason: "fixture settled",
      passes: [
        {
          kind: "result",
          status: "completed",
          requestedRoleId: validator.roleId,
          requestedRoleSlug: validator.roleName,
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
          validatorAgentId: validator.agent.id,
          result: "Validation complete",
        },
      ],
    });
    const validationId = round.passes[0]?.id;
    if (!validationId) throw new Error("validation finding pass missing");
    return {
      scaffold,
      result,
      validationId,
      validatorAgentId: validator.agent.id,
    };
  }

  it("allows exactly one of two conflicting pending-decision resolutions", async () => {
    const fixture = await resultFindingFixture();
    const seeded = await seedPendingDecisionFinding(seeder.db, fixture.scaffold, {
      validationId: fixture.validationId,
      validatorAgentId: fixture.validatorAgentId,
      title: "Choose one incompatible contract",
      proposal: "Pick contract A or contract B",
    });
    const first = await env.session("finding decision first");
    const second = await env.session("finding decision second");
    const decided = barrier();
    const mayCommit = barrier();

    const firstDecision = first.db.transaction(async (tx) => {
      const finding = await decideFinding(tx, {
        findingId: seeded.findingId,
        commandId: `decision-a-${ulid()}`,
        actor: { kind: "user", userId: fixture.scaffold.userId },
        decision: "answer",
        authorizedChange: "Contract A",
      });
      decided.release();
      await mayCommit.wait;
      return finding;
    });
    await decided.wait;
    const secondDecision = decideFinding(second.db, {
      findingId: seeded.findingId,
      commandId: `decision-b-${ulid()}`,
      actor: { kind: "user", userId: fixture.scaffold.userId },
      decision: "answer",
      authorizedChange: "Contract B",
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    mayCommit.release();

    const [winner, loser] = await Promise.allSettled([firstDecision, secondDecision]);
    expect(winner.status).toBe("fulfilled");
    expect(loser.status).toBe("rejected");
    if (loser.status !== "rejected") throw new Error("expected the second decision to lose");
    expect(String(loser.reason)).toMatch(/requires a pending decision/);
    const rows = await env.readCommitted<{
      decision: string | null;
      decision_status: string | null;
      authorized_change: string | null;
      approved: string;
    }>(
      `SELECT f.decision, f.decision_status, f.authorized_change,
              (SELECT count(*)::text FROM finding_decisions d
                WHERE d.finding_id = f.id AND d.decision = 'answer') AS approved
         FROM validation_findings f WHERE f.id = $1`,
      [seeded.findingId],
    );
    expect(rows[0]).toEqual({
      decision: "answer",
      decision_status: "resolved",
      authorized_change: "Contract A",
      approved: "1",
    });
  });

  it("makes acceptance wait for the last pending decision and observe its commit", async () => {
    const fixture = await resultFindingFixture();
    const seeded = await seedPendingDecisionFinding(seeder.db, fixture.scaffold, {
      validationId: fixture.validationId,
      validatorAgentId: fixture.validatorAgentId,
      severity: "MINOR",
      title: "Approve a harmless contract change",
      proposal: "Allow the documented output rename",
    });
    const state = await resolveTaskState(seeder.db, fixture.scaffold.taskId);
    if (!state) throw new Error("Result acceptance state missing");
    const decider = await env.session("last pending decision");
    const accepter = await env.session("acceptance after pending decision");
    const decided = barrier();
    const mayCommit = barrier();

    const decision = decider.db.transaction(async (tx) => {
      const finding = await decideFinding(tx, {
        findingId: seeded.findingId,
        commandId: `last-pending-decision-${ulid()}`,
        actor: { kind: "user", userId: fixture.scaffold.userId },
        decision: "answer",
        authorizedChange: "The output rename is accepted",
      });
      decided.release();
      await mayCommit.wait;
      return finding;
    });
    await decided.wait;
    const acceptance = acceptResultAttempt(accepter.db, {
      taskId: fixture.scaffold.taskId,
      resultId: fixture.result.resultId,
      attemptId: fixture.result.attemptId,
      actor: { kind: "user", id: fixture.scaffold.userId },
      decision: "accept",
      commandId: `accept-after-decision-${ulid()}`,
      expectedRevision: state.revision,
      expectedCycle: state.cycle,
    });
    expect(await env.waitUntilBlocked(accepter)).toContain(decider.pid);
    mayCommit.release();

    await expect(decision).resolves.toMatchObject({ decisionStatus: "resolved" });
    await expect(acceptance).resolves.toMatchObject({ decision: "accept", replayed: false });
    const rows = await env.readCommitted<{
      status: string | null;
      closed_reason: string | null;
      decision_status: string | null;
    }>("SELECT status, closed_reason, decision_status FROM validation_findings WHERE id = $1", [
      seeded.findingId,
    ]);
    expect(rows[0]).toEqual({
      status: "closed",
      closed_reason: "accepted",
      decision_status: "resolved",
    });
  });

  it.each(["budget", "acceptance"] as const)(
    "serializes budget exhaustion with $first first and preserves decisionStatus",
    async (first) => {
      const fixture = await resultFindingFixture();
      const seeded = await seedValidationFinding(seeder.db, fixture.scaffold, {
        validationId: fixture.validationId,
        severity: "MAJOR",
        title: "Ordinary decided finding",
        decision: "fix",
        decisionStatus: "resolved",
      });
      const holder = await env.session(`${first} closure holder`);
      const budget = await env.session(`${first} budget closer`);
      const acceptance = await env.session(`${first} acceptance closer`);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
        fixture.scaffold.taskId,
      ]);

      const budgetInput = {
        taskId: fixture.scaffold.taskId,
        target: { targetKind: "result" as const, attemptId: fixture.result.attemptId },
        commandId: `budget-close-${ulid()}`,
      };
      const acceptanceInput = {
        taskId: fixture.scaffold.taskId,
        target: { targetKind: "result" as const, attemptId: fixture.result.attemptId },
        commandId: `acceptance-close-${ulid()}`,
      };
      let budgetClose: ReturnType<typeof closeOrdinaryFindingsForBudgetExhaustion>;
      let acceptanceClose: ReturnType<typeof closeOrdinaryFindingsOnAcceptance>;
      if (first === "budget") {
        budgetClose = closeOrdinaryFindingsForBudgetExhaustion(budget.db, budgetInput);
        expect(await env.waitUntilBlocked(budget)).toContain(holder.pid);
        acceptanceClose = closeOrdinaryFindingsOnAcceptance(acceptance.db, acceptanceInput);
        expect(await env.waitUntilBlocked(acceptance)).not.toHaveLength(0);
      } else {
        acceptanceClose = closeOrdinaryFindingsOnAcceptance(acceptance.db, acceptanceInput);
        expect(await env.waitUntilBlocked(acceptance)).toContain(holder.pid);
        budgetClose = closeOrdinaryFindingsForBudgetExhaustion(budget.db, budgetInput);
        expect(await env.waitUntilBlocked(budget)).not.toHaveLength(0);
      }
      await holder.query("COMMIT");

      const [budgetResult, acceptanceResult] = await Promise.all([budgetClose, acceptanceClose]);
      expect(budgetResult.length + acceptanceResult.length).toBe(1);
      const [finding] = await env.readCommitted<{
        status: string | null;
        closed_reason: string | null;
        decision: string | null;
        decision_status: string | null;
      }>(
        "SELECT status, closed_reason, decision, decision_status FROM validation_findings WHERE id = $1",
        [seeded.findingId],
      );
      expect(finding?.status).toBe("closed");
      expect(finding?.decision_status).toBe("resolved");
      // Whichever closure wins, the decision column is the coordinator's and
      // neither writer touches it. Only the reason says why the row closed.
      expect(finding).toMatchObject({
        closed_reason: budgetResult.length === 1 ? "budget_exhausted" : "accepted",
        decision: "fix",
      });
    },
  );
});
