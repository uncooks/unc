import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { roles, workflowRoles, workflows } from "@/server/db/schema";
import { roleRouter } from "@/server/trpc/routers/role";
import { workflowRouter } from "@/server/trpc/routers/workflow";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

function buildCtx(db: PostgresSession["db"], scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId: scaffold.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "validator-constraint-race",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "validator-constraint@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

interface ConstraintFixture {
  scaffold: ScaffoldResult;
  workflowId: string;
  firstValidatorRoleId: string;
  secondRoleId: string;
}

describePostgres("validator constraint lock ordering", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 3000;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "validator_constraint_locks",
      schema: { kind: "app" },
    });
    seeder = await env.session("validator constraint seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  async function constraintFixture(isGoalWorkflow: boolean): Promise<ConstraintFixture> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `validator-constraint-${String(taskNumber)}`,
    });
    const firstValidatorRoleId = `${isGoalWorkflow ? "0" : "1"}-${ulid()}`;
    const secondRoleId = `${isGoalWorkflow ? "1" : "0"}-${ulid()}`;
    await seeder.db.insert(roles).values([
      {
        id: firstValidatorRoleId,
        projectId: scaffold.projectId,
        name: `validator-a-${String(taskNumber)}`,
        description: "Validator A",
        systemPrompt: "Validate A",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      },
      {
        id: secondRoleId,
        projectId: scaffold.projectId,
        name: `validator-b-${String(taskNumber)}`,
        description: "Validator B",
        systemPrompt: "Validate B",
        agent: { type: "claude", model: "sonnet" },
        isValidator: isGoalWorkflow,
      },
    ]);
    const workflowId = ulid();
    await seeder.db.insert(workflows).values({
      id: workflowId,
      projectId: scaffold.projectId,
      name: `Constraint workflow ${String(taskNumber)}`,
      coordinatorRoleId: scaffold.coordinatorRoleId,
      isGoalWorkflow,
      isCollabWorkflow: false,
      defaultValidatorRoleId: null,
      position: 99,
    });
    await seeder.db.insert(workflowRoles).values([
      { workflowId, roleId: firstValidatorRoleId },
      { workflowId, roleId: secondRoleId },
    ]);
    if (isGoalWorkflow) {
      // A third validator, so unmarking the default leaves two candidates and
      // the role flip cannot nominate a replacement by itself.
      const thirdValidatorRoleId = `2-${ulid()}`;
      await seeder.db.insert(roles).values({
        id: thirdValidatorRoleId,
        projectId: scaffold.projectId,
        name: `validator-c-${String(taskNumber)}`,
        description: "Validator C",
        systemPrompt: "Validate C",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      });
      await seeder.db.insert(workflowRoles).values({ workflowId, roleId: thirdValidatorRoleId });
      await seeder.db
        .update(workflows)
        .set({ defaultValidatorRoleId: firstValidatorRoleId })
        .where(eq(workflows.id, workflowId));
    }
    return { scaffold, workflowId, firstValidatorRoleId, secondRoleId };
  }

  async function holdProjectRoles(holder: PostgresSession, projectId: string): Promise<void> {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM roles WHERE project_id = $1 ORDER BY id FOR UPDATE", [
      projectId,
    ]);
  }

  it.each(["removal", "default-update"] as const)(
    "serializes default validator removal with $first first",
    async (first) => {
      const fixture = await constraintFixture(true);
      const holder = await env.session(`${first} default holder`);
      const remover = await env.session(`${first} default remover`);
      const updater = await env.session(`${first} default updater`);
      const roleCaller = roleRouter.createCaller(buildCtx(remover.db, fixture.scaffold));
      const workflowCaller = workflowRouter.createCaller(buildCtx(updater.db, fixture.scaffold));
      await holdProjectRoles(holder, fixture.scaffold.projectId);

      let removal: ReturnType<typeof roleCaller.update>;
      let update: ReturnType<typeof workflowCaller.update>;
      if (first === "removal") {
        removal = roleCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.firstValidatorRoleId,
          isValidator: false,
        });
        expect(await env.waitUntilBlocked(remover)).toContain(holder.pid);
        update = workflowCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.workflowId,
          defaultValidatorRoleId: fixture.secondRoleId,
        });
        expect(await env.waitUntilBlocked(updater)).not.toHaveLength(0);
      } else {
        update = workflowCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.workflowId,
          defaultValidatorRoleId: fixture.secondRoleId,
        });
        expect(await env.waitUntilBlocked(updater)).toContain(holder.pid);
        removal = roleCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.firstValidatorRoleId,
          isValidator: false,
        });
        expect(await env.waitUntilBlocked(remover)).not.toHaveLength(0);
      }
      const outcomes = Promise.allSettled([removal, update]);
      await holder.query("COMMIT");

      const [removalResult, updateResult] = await outcomes;
      if (first === "removal") {
        expect(removalResult.status).toBe("rejected");
        expect(updateResult.status).toBe("fulfilled");
        if (removalResult.status === "rejected") {
          expect(String(removalResult.reason)).toMatch(/choose its default validator first/);
        }
      } else {
        expect(updateResult.status).toBe("fulfilled");
        expect(removalResult.status).toBe("fulfilled");
      }
      const [storedWorkflow] = await env.readCommitted<{
        default_validator_role_id: string | null;
      }>("SELECT default_validator_role_id FROM workflows WHERE id = $1", [fixture.workflowId]);
      const [storedRole] = await env.readCommitted<{ is_validator: boolean }>(
        "SELECT is_validator FROM roles WHERE id = $1",
        [fixture.firstValidatorRoleId],
      );
      expect(storedWorkflow?.default_validator_role_id).toBe(fixture.secondRoleId);
      expect(storedRole?.is_validator).toBe(first === "removal");
    },
  );

  it.each(["role-flip", "workflow-update"] as const)(
    "serializes a role flip with $first first against a workflow kind update",
    async (first) => {
      const fixture = await constraintFixture(false);
      const holder = await env.session(`${first} flip holder`);
      const flipper = await env.session(`${first} role flipper`);
      const updater = await env.session(`${first} goal updater`);
      const roleCaller = roleRouter.createCaller(buildCtx(flipper.db, fixture.scaffold));
      const workflowCaller = workflowRouter.createCaller(buildCtx(updater.db, fixture.scaffold));
      await holdProjectRoles(holder, fixture.scaffold.projectId);

      let flip: ReturnType<typeof roleCaller.update>;
      let update: ReturnType<typeof workflowCaller.update>;
      if (first === "role-flip") {
        flip = roleCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.secondRoleId,
          isValidator: true,
        });
        expect(await env.waitUntilBlocked(flipper)).toContain(holder.pid);
        update = workflowCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.workflowId,
          isGoalWorkflow: true,
          defaultValidatorRoleId: fixture.firstValidatorRoleId,
        });
        expect(await env.waitUntilBlocked(updater)).not.toHaveLength(0);
      } else {
        update = workflowCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.workflowId,
          isGoalWorkflow: true,
          defaultValidatorRoleId: fixture.firstValidatorRoleId,
        });
        expect(await env.waitUntilBlocked(updater)).toContain(holder.pid);
        flip = roleCaller.update({
          projectId: fixture.scaffold.projectId,
          id: fixture.secondRoleId,
          isValidator: true,
        });
        expect(await env.waitUntilBlocked(flipper)).not.toHaveLength(0);
      }
      const outcomes = Promise.allSettled([flip, update]);
      await holder.query("COMMIT");

      const [flipResult, updateResult] = await outcomes;
      expect(updateResult.status).toBe("fulfilled");
      expect(flipResult.status).toBe(first === "role-flip" ? "rejected" : "fulfilled");
      if (flipResult.status === "rejected") {
        expect(String(flipResult.reason)).toMatch(/choose its default validator first/);
      }
      const [storedWorkflow] = await seeder.db
        .select({ isGoalWorkflow: workflows.isGoalWorkflow })
        .from(workflows)
        .where(eq(workflows.id, fixture.workflowId));
      const [storedRole] = await seeder.db
        .select({ isValidator: roles.isValidator })
        .from(roles)
        .where(eq(roles.id, fixture.secondRoleId));
      expect(storedWorkflow?.isGoalWorkflow).toBe(true);
      expect(storedRole?.isValidator).toBe(first === "workflow-update");
    },
  );
});
