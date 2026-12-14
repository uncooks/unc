import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { formatPlanRevisionRef } from "@/lib/unc-ref";
import { events, pendingAgentInputs, plans, taskPlanCycleClaims } from "@/server/db/schema";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { submitPlanComments } from "@/server/engine/plan-comments";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/engine/background", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/background")>();
  return { ...actual, runInBackground: vi.fn() };
});

describePostgres("plan revisions under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "plan_revisions", schema: { kind: "app" } });
    seeder = await env.session("plan-revision-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("serializes concurrent resubmissions into one numbered cycle chain", async () => {
    const fixture = await scaffoldTask(seeder.db, {
      taskStatus: "planning",
      withWorker: false,
      requirePlanApproval: true,
      taskSlug: "concurrent-plan-revisions",
    });
    const holder = await env.session("plan-task-holder");
    const first = await env.session("plan-first-writer");
    const second = await env.session("plan-second-writer");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);

    const session = buildMcpSession(fixture, "coordinator", { requirePlanApproval: true });
    const firstRun = mcpSubmitPlan(first.db, session, "First concurrent revision", {
      commandId: "concurrent-plan-first",
    });
    const secondRun = mcpSubmitPlan(second.db, session, "Second concurrent revision", {
      commandId: "concurrent-plan-second",
    });
    expect(await env.waitUntilBlocked(first)).not.toHaveLength(0);
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    await holder.query("COMMIT");

    const submissions = await Promise.all([firstRun, secondRun]);
    expect(submissions.map((submission) => submission.approval_status)).toEqual([
      "pending",
      "pending",
    ]);

    const claims = await seeder.db
      .select()
      .from(taskPlanCycleClaims)
      .where(eq(taskPlanCycleClaims.taskId, fixture.taskId));
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      cycle: 1,
      number: 1,
    });
    const claim = claims[0];
    if (!claim) throw new Error("plan cycle claim missing");

    const rows = await seeder.db
      .select()
      .from(plans)
      .where(eq(plans.taskId, fixture.taskId))
      .orderBy(asc(plans.revision));
    expect(rows.map((row) => row.revision)).toEqual([1, 2]);
    expect(rows.map((row) => row.cycle)).toEqual([1, 1]);
    expect(rows.filter((row) => row.isCurrent)).toHaveLength(1);
    expect(rows.filter((row) => row.approvalStatus === "pending")).toHaveLength(1);
    expect(
      rows.map((row) => formatPlanRevisionRef(fixture.projectSlug, claim.number, row.revision)),
    ).toEqual([`unc://${fixture.projectSlug}/plan/1-1`, `unc://${fixture.projectSlug}/plan/1-2`]);

    const planColumns = await env.readCommitted<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'plans'
         AND column_name IN ('number', 'revision')`,
    );
    expect(planColumns).toEqual([{ column_name: "revision" }]);

    await expect(
      seeder.db.insert(plans).values({
        id: "duplicate-plan-revision",
        taskId: fixture.taskId,
        content: "duplicate",
        approvalStatus: "rejected",
        cycle: 1,
        revision: 2,
        isCurrent: false,
      }),
    ).rejects.toThrow();
  });

  /**
   * The comment-only footer button delivers to the coordinator without moving
   * the plan, so the only thing standing between it and feedback about a plan
   * nobody is deciding on any more is WHERE it checks. Under an unlocked
   * preflight the approval below lands between the check and the write and the
   * comment still goes out. `tasks` FOR UPDATE is what closes that window, and
   * PGlite cannot prove it: one backend, one connection, `FOR UPDATE` never
   * blocks.
   */
  it("refuses a plan comment when the plan is approved before the comment can write", async () => {
    const fixture = await scaffoldTask(seeder.db, {
      taskStatus: "planning",
      coordinatorState: "idle",
      withWorker: false,
      requirePlanApproval: true,
      taskSlug: "concurrent-plan-comment",
    });
    const submitted = await mcpSubmitPlan(
      seeder.db,
      buildMcpSession(fixture, "coordinator", { requirePlanApproval: true }),
      "Plan the comment is written against",
      { commandId: "plan-comment-race-submit" },
    );
    const holder = await env.session("plan-comment-holder");
    const commenter = await env.session("plan-comment-writer");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);

    const commentRun = submitPlanComments(commenter.db, {
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      planId: submitted.planId,
      commandId: "plan-comment-race",
      comments: [{ quote: "", body: "One more thing before you start." }],
      userId: fixture.userId,
    });
    expect(await env.waitUntilBlocked(commenter)).not.toHaveLength(0);

    await holder.query("UPDATE plans SET approval_status = 'approved' WHERE id = $1", [
      submitted.planId,
    ]);
    await holder.query("COMMIT");

    await expect(commentRun).rejects.toThrow(/not pending approval/);
    expect(
      await seeder.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, fixture.taskId), eq(events.eventType, "UserPlanComments"))),
    ).toHaveLength(0);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, fixture.taskId)),
    ).toHaveLength(0);
  });
});
