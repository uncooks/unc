import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  findingDecisions,
  roles,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { reportFinding } from "@/server/engine/findings";
import { requestValidation } from "@/server/engine/validation";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

function ctx(session: PostgresSession, scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db: session.db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "finding-reject-cancel-race",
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

function rejectedError<T>(outcome: PromiseSettledResult<T> | undefined): Error {
  if (outcome?.status !== "rejected" || !(outcome.reason instanceof Error)) {
    throw new Error("expected a rejected Error outcome");
  }
  return outcome.reason;
}

describePostgres("finding reject versus validation cancellation", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "finding_reject_cancel",
      schema: { kind: "app" },
    });
    seeder = await env.session("finding reject seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("takes task and agent locks before validation and finding locks and commits one valid terminal outcome", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      freezeGitExecution: true,
      taskNumber: 97_500,
      taskSlug: "finding-reject-cancel-race",
      taskStatus: "planning",
      requirePlanApproval: true,
    });
    if (!scaffold.worker) throw new Error("validator fixture missing");
    await seeder.db
      .update(roles)
      .set({ isValidator: true })
      .where(eq(roles.id, scaffold.workerRoleId));
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seeder.db, {
      planId,
      taskId: scaffold.taskId,
      content: "Plan whose finding races cancellation.",
    });
    const requested = await requestValidation(seeder.db, {
      taskId: scaffold.taskId,
      kind: "plan",
      automatic: true,
    });
    const [pass] = await seeder.db
      .select()
      .from(validations)
      .where(eq(validations.id, requested.validationId))
      .limit(1);
    if (!pass?.roundId) throw new Error("validation round missing");
    const finding = await reportFinding(seeder.db, {
      validationId: pass.id,
      callerAgentId: scaffold.worker.id,
      commandId: "finding-reject-cancel-race",
      severity: "MAJOR",
      title: "Cancellation races this finding",
    });
    const findingRef = formatValidationFindingRef(scaffold.projectSlug, pass.number, 1);

    const agentHolder = await env.session("agent lock holder");
    const validationHolder = await env.session("validation lock holder");
    const canceller = await env.session("validation canceller");
    const rejecter = await env.session("finding rejecter");
    const findingProbe = await env.session("finding lock probe");
    let agentHolderOpen = true;
    let validationHolderOpen = true;
    let findingProbeOpen = false;
    await agentHolder.query("BEGIN");
    await agentHolder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [scaffold.worker.id]);
    await validationHolder.query("BEGIN");
    await validationHolder.query("SELECT id FROM validations WHERE id = $1 FOR UPDATE", [pass.id]);

    const cancel = taskOrchestrationRouter.createCaller(ctx(canceller, scaffold)).cancelValidation({
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      roundId: pass.roundId,
      target: { targetKind: "plan", planId },
      commandId: "cancel-racing-reject",
    });
    const reject = taskOrchestrationRouter
      .createCaller(ctx(rejecter, scaffold))
      .actOnValidationFinding({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        findingRef,
        action: "reject",
        text: "The user accepts this risk.",
        commandId: "reject-racing-cancel",
      });
    const outcomes = Promise.allSettled([cancel, reject]);

    try {
      await env.waitUntilBlockedBy([canceller, rejecter], agentHolder);
      await agentHolder.query("COMMIT");
      agentHolderOpen = false;

      await env.waitUntilBlockedBy([canceller, rejecter], validationHolder);

      await findingProbe.query("BEGIN");
      findingProbeOpen = true;
      await expect(
        findingProbe.query("SELECT id FROM validation_findings WHERE id = $1 FOR UPDATE NOWAIT", [
          finding.id,
        ]),
      ).resolves.toBeDefined();
      await findingProbe.query("ROLLBACK");
      findingProbeOpen = false;

      await validationHolder.query("COMMIT");
      validationHolderOpen = false;
      const [cancelled, rejected] = await outcomes;
      expect(cancelled.status).toBe("fulfilled");

      const [storedRound] = await seeder.db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, pass.roundId));
      const [storedPass] = await seeder.db
        .select()
        .from(validations)
        .where(eq(validations.id, pass.id));
      const [storedFinding] = await seeder.db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, finding.id));
      const decisions = await seeder.db
        .select()
        .from(findingDecisions)
        .where(eq(findingDecisions.findingId, finding.id));

      expect(storedRound?.status).toBe("cancelled");
      expect(storedPass?.status).toBe("cancelled");
      expect(storedFinding?.status).toBe("closed");
      expect(["cancelled", "rejected"]).toContain(storedFinding?.closedReason);
      if (storedFinding?.closedReason === "rejected") {
        expect(rejected.status).toBe("fulfilled");
        expect(decisions).toEqual([
          expect.objectContaining({ decision: "reject", commandId: "reject-racing-cancel" }),
        ]);
      } else {
        const error = rejectedError(rejected);
        expect(error).toMatchObject({
          code: "CONFLICT",
          message: "finding recipients changed while the action was prepared",
        });
        expect(decisions).toHaveLength(0);
      }
    } finally {
      await Promise.allSettled([
        ...(findingProbeOpen ? [findingProbe.query("ROLLBACK")] : []),
        ...(agentHolderOpen ? [agentHolder.query("ROLLBACK")] : []),
        ...(validationHolderOpen ? [validationHolder.query("ROLLBACK")] : []),
      ]);
      await outcomes;
    }
  });
});
