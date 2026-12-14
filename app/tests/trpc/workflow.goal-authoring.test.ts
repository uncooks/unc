import { sealTestSecret } from "../helpers/secrets";
/**
 * Goal-workflow authoring (unc/goal-workflow-authoring-504): tests for the
 * `isGoalWorkflow` + `description` fields threaded through workflow.create /
 * update / get / list / matrix, the validator constraints on a goal workflow's
 * role set, and the `resolveWorkflowList` kind filter.
 *
 * Validator constraints by kind (unc/goal-workflows-need-to-have-abi-518):
 * a GOAL workflow may carry several validator worker roles (the goalie spawns a
 * fresh validator per child via `add_worker`, selecting the role by slug); a
 * REGULAR workflow keeps the ≤1 rule. "The coordinator cannot be a validator"
 * holds for both kinds.
 */
import { describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { resolveWorkflowList } from "@/server/engine/task-views";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

async function setup(email: string, handle: string) {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  return { headers, organizationId };
}

describe("workflow.create/update — isGoalWorkflow + description", () => {
  it("stores per-role agent overrides and returns them as effective task-setup configs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup(
        "wf-agent-overrides@example.com",
        "wf-agent-overrides",
      );
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-agent-overrides-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const worker = must(
        await caller.role.create({
          projectId: project.id,
          name: "Worker",
          description: "Worker",
          systemPrompt: "w",
          agent: { type: "claude", model: "haiku" },
        }),
        "worker",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Configured",
          coordinatorRoleId: coord.id,
          roleIds: [worker.id],
          agentOverrides: {
            [coord.id]: { type: "codex", model: "gpt-5.2", effort: "high" },
            [worker.id]: { type: "claude", model: "opus", effort: "medium" },
            "not-a-member": { type: "claude", model: "opus" },
          },
        }),
        "wf",
      );

      expect(wf.agentOverrides).toEqual({
        [coord.id]: { type: "codex", model: "gpt-5.2", effort: "high" },
        [worker.id]: { type: "claude", model: "opus", effort: "medium" },
      });
      const got = must(await caller.workflow.get({ projectId: project.id, id: wf.id }), "get");
      expect(got.coordinatorAgent).toEqual({ type: "codex", model: "gpt-5.2", effort: "high" });
      expect(got.workerRoles[0]?.agent).toEqual({
        type: "claude",
        model: "opus",
        effort: "medium",
      });
      const matrix = await caller.workflow.matrix({ projectId: project.id });
      expect(matrix.workflows.find((row) => row.id === wf.id)?.agentOverrides).toEqual(
        wf.agentOverrides,
      );

      const updated = must(
        await caller.workflow.update({
          projectId: project.id,
          id: wf.id,
          agentOverrides: {
            [coord.id]: coord.agent,
            [worker.id]: { type: "codex", model: "gpt-5.2" },
          },
        }),
        "updated",
      );
      expect(updated.agentOverrides).toEqual({
        [worker.id]: { type: "codex", model: "gpt-5.2" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists isGoalWorkflow + description on create, round-tripping through get/list/matrix", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-c1@example.com", "wf-goal-c1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-c1-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );

      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Goalflow",
          coordinatorRoleId: coord.id,
          roleIds: [],
          isGoalWorkflow: true,
          description: "A goal-authoring workflow",
        }),
        "wf",
      );
      expect(wf.isGoalWorkflow).toBe(true);
      expect(wf.description).toBe("A goal-authoring workflow");

      const got = must(await caller.workflow.get({ projectId: project.id, id: wf.id }), "get");
      expect(got.isGoalWorkflow).toBe(true);
      expect(got.description).toBe("A goal-authoring workflow");

      const list = await caller.workflow.list({ projectId: project.id });
      const listed = list.find((w) => w.id === wf.id);
      expect(listed?.isGoalWorkflow).toBe(true);
      expect(listed?.description).toBe("A goal-authoring workflow");

      const matrix = await caller.workflow.matrix({ projectId: project.id });
      const matrixed = matrix.workflows.find((w) => w.id === wf.id);
      expect(matrixed?.isGoalWorkflow).toBe(true);
      expect(matrixed?.description).toBe("A goal-authoring workflow");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defaults isGoalWorkflow to false and description to '' when omitted on create", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-c2@example.com", "wf-goal-c2");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-c2-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );

      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Regular",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "wf",
      );
      expect(wf.isGoalWorkflow).toBe(false);
      expect(wf.description).toBe("");
      expect(wf.delegationStyle).toBe("focused");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a description over 2000 chars", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-c3@example.com", "wf-goal-c3");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-c3-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );

      await expect(
        caller.workflow.create({
          projectId: project.id,
          name: "TooLong",
          coordinatorRoleId: coord.id,
          roleIds: [],
          description: "x".repeat(2001),
        }),
      ).rejects.toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("toggling isGoalWorkflow + changing description via update persists both", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-u1@example.com", "wf-goal-u1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-u1-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Flippable",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "wf",
      );
      expect(wf.isGoalWorkflow).toBe(false);

      const updated = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        isGoalWorkflow: true,
        description: "Now a goal",
      });
      expect(updated?.isGoalWorkflow).toBe(true);
      expect(updated?.description).toBe("Now a goal");

      // Omitting both on a subsequent update leaves prior values intact.
      const reupdated = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        name: "Flippable-Renamed",
      });
      expect(reupdated?.isGoalWorkflow).toBe(true);
      expect(reupdated?.description).toBe("Now a goal");
      expect(reupdated?.name).toBe("Flippable-Renamed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delegationStyle persists on create, survives omitted updates and switches back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-deleg@example.com", "wf-deleg");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-deleg-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const dev = must(
        await caller.role.create({
          projectId: project.id,
          name: "Dev",
          description: "Dev",
          systemPrompt: "d",
          agent: { type: "claude", model: "sonnet" },
        }),
        "dev",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Parallel",
          coordinatorRoleId: coord.id,
          roleIds: [],
          delegationStyle: "fan_out",
        }),
        "wf",
      );
      expect(wf.delegationStyle).toBe("fan_out");
      const matrixRow = async () =>
        (await caller.workflow.matrix({ projectId: project.id })).workflows.find(
          (w) => w.id === wf.id,
        );
      expect((await matrixRow())?.delegationStyle).toBe("fan_out");

      // Name, description and membership edits omit the setting and keep it.
      const renamed = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        name: "Parallel-Renamed",
        description: "Fan-out team",
      });
      expect(renamed?.delegationStyle).toBe("fan_out");
      const withMember = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        coordinatorRoleId: coord.id,
        roleIds: [dev.id],
      });
      expect(withMember?.delegationStyle).toBe("fan_out");

      const focused = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        delegationStyle: "focused",
      });
      expect(focused?.delegationStyle).toBe("focused");
      expect((await matrixRow())?.delegationStyle).toBe("focused");

      await expect(
        caller.workflow.update({
          projectId: project.id,
          id: wf.id,
          delegationStyle: "swarm" as never,
        }),
      ).rejects.toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows a goal workflow with a coordinator + exactly one validator worker role", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-v1@example.com", "wf-goal-v1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-v1-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const validator = must(
        await caller.role.create({
          projectId: project.id,
          name: "Validator",
          description: "Validator",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        }),
        "validator",
      );

      const wf = await caller.workflow.create({
        projectId: project.id,
        name: "Goal-with-validator",
        coordinatorRoleId: coord.id,
        roleIds: [validator.id],
        isGoalWorkflow: true,
        description: "goal + validator",
      });
      expect(wf?.isGoalWorkflow).toBe(true);
      expect(wf?.defaultValidatorRoleId).toBe(validator.id);

      const matrix = await caller.workflow.matrix({ projectId: project.id });
      const matrixed = matrix.workflows.find((w) => w.id === wf?.id);
      expect(matrixed?.roleIds).toContain(validator.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still rejects a coordinator role that is a validator (BAD_REQUEST)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-v2@example.com", "wf-goal-v2");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-v2-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coordValidator = must(
        await caller.role.create({
          projectId: project.id,
          name: "CoordValidator",
          description: "Coordinator+Validator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        }),
        "coordValidator",
      );

      await expect(
        caller.workflow.create({
          projectId: project.id,
          name: "Bad",
          coordinatorRoleId: coordValidator.id,
          roleIds: [],
          isGoalWorkflow: true,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a coordinator role that is also listed as a participant (BAD_REQUEST)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-coord-dup@example.com", "wf-coord-dup");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-coord-dup-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );

      // Same role in both slots — must be rejected on create…
      await expect(
        caller.workflow.create({
          projectId: project.id,
          name: "Dup",
          coordinatorRoleId: coord.id,
          roleIds: [coord.id],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // …and on update, when the roleIds would come to include the coordinator.
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Clean",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "wf",
      );
      await expect(
        caller.workflow.update({ projectId: project.id, id: wf.id, roleIds: [coord.id] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows two validator worker roles with a default on goal and regular workflows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-v3@example.com", "wf-goal-v3");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-v3-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const validator1 = must(
        await caller.role.create({
          projectId: project.id,
          name: "Validator1",
          description: "Validator",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        }),
        "validator1",
      );
      const validator2 = must(
        await caller.role.create({
          projectId: project.id,
          name: "Validator2",
          description: "Validator",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        }),
        "validator2",
      );

      await expect(
        caller.workflow.create({
          projectId: project.id,
          name: "Goal-missing-default",
          coordinatorRoleId: coord.id,
          roleIds: [validator1.id, validator2.id],
          isGoalWorkflow: true,
        }),
      ).rejects.toThrow(/must nominate a default validator role/i);

      const goalWf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Goal-two-validators",
          coordinatorRoleId: coord.id,
          roleIds: [validator1.id, validator2.id],
          defaultValidatorRoleId: validator1.id,
          isGoalWorkflow: true,
        }),
        "goalWf",
      );
      expect(goalWf.isGoalWorkflow).toBe(true);
      const matrix = await caller.workflow.matrix({ projectId: project.id });
      const matrixed = matrix.workflows.find((w) => w.id === goalWf.id);
      expect(matrixed?.roleIds).toEqual(expect.arrayContaining([validator1.id, validator2.id]));
      expect(matrixed?.defaultValidatorRoleId).toBe(validator1.id);

      // A regular workflow follows the same rules.
      await expect(
        caller.workflow.create({
          projectId: project.id,
          name: "Regular-missing-default",
          coordinatorRoleId: coord.id,
          roleIds: [validator1.id, validator2.id],
          isGoalWorkflow: false,
        }),
      ).rejects.toThrow(/must nominate a default validator role/i);
      const regularWf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Regular-two-validators",
          coordinatorRoleId: coord.id,
          roleIds: [validator1.id, validator2.id],
          defaultValidatorRoleId: validator2.id,
          isGoalWorkflow: false,
        }),
        "regularWf",
      );
      expect(regularWf.defaultValidatorRoleId).toBe(validator2.id);

      // A regular workflow with one validator nominates it without being asked.
      const soleWf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Regular-one-validator",
          coordinatorRoleId: coord.id,
          roleIds: [validator1.id],
        }),
        "soleWf",
      );
      expect(soleWf.defaultValidatorRoleId).toBe(validator1.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("update: a workflow accepts a second validator and a default switch, but never a validator coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-v4@example.com", "wf-goal-v4");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-v4-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const validator1 = must(
        await caller.role.create({
          projectId: project.id,
          name: "Validator1",
          description: "Validator",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        }),
        "validator1",
      );
      const validator2 = must(
        await caller.role.create({
          projectId: project.id,
          name: "Validator2",
          description: "Validator",
          systemPrompt: "v",
          agent: { type: "claude", model: "sonnet" },
          isValidator: true,
        }),
        "validator2",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Goal-wf",
          coordinatorRoleId: coord.id,
          roleIds: [validator1.id],
          isGoalWorkflow: true,
        }),
        "wf",
      );

      // Adding a second validator to a goal workflow is now allowed.
      const updated = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        roleIds: [validator1.id, validator2.id],
      });
      expect(updated?.isGoalWorkflow).toBe(true);
      const matrix = await caller.workflow.matrix({ projectId: project.id });
      expect(matrix.workflows.find((w) => w.id === wf.id)?.roleIds).toEqual(
        expect.arrayContaining([validator1.id, validator2.id]),
      );
      expect(matrix.workflows.find((w) => w.id === wf.id)?.defaultValidatorRoleId).toBe(
        validator1.id,
      );

      // Removing the default membership and leaving one eligible validator
      // atomically reselects that remaining role.
      const reselected = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        roleIds: [validator2.id],
      });
      expect(reselected?.defaultValidatorRoleId).toBe(validator2.id);

      await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        roleIds: [validator1.id, validator2.id],
        defaultValidatorRoleId: validator1.id,
      });

      // An explicit default wins over the stored one while both stay members.
      const switched = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        defaultValidatorRoleId: validator2.id,
      });
      expect(switched?.defaultValidatorRoleId).toBe(validator2.id);
      await expect(
        caller.workflow.update({ projectId: project.id, id: wf.id, defaultValidatorRoleId: null }),
      ).rejects.toThrow(/must nominate a default validator role/i);

      // The coordinator may still never be a validator, goal or not.
      await expect(
        caller.workflow.update({
          projectId: project.id,
          id: wf.id,
          coordinatorRoleId: validator2.id,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // A two-validator workflow can turn regular and keeps its default.
      const regular = await caller.workflow.update({
        projectId: project.id,
        id: wf.id,
        isGoalWorkflow: false,
      });
      expect(regular?.isGoalWorkflow).toBe(false);
      expect(regular?.defaultValidatorRoleId).toBe(validator2.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("resolveWorkflowList — goal-kind filter", () => {
  it("returns only the goal workflow for forGoal=true, only the regular one for forGoal=false", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-rwl@example.com", "wf-goal-rwl");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-rwl-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );

      const regular = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Regular",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "regular",
      );
      const goal = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Goal",
          coordinatorRoleId: coord.id,
          roleIds: [],
          isGoalWorkflow: true,
          description: "goal workflow",
        }),
        "goal",
      );

      const goalList = await resolveWorkflowList(db, project.id, true);
      expect(goalList.map((w) => w.id)).toEqual([goal.id]);

      const regularList = await resolveWorkflowList(db, project.id, false);
      expect(regularList.map((w) => w.id)).toEqual([regular.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * The workflow-side half of the `task.kind === 'goal'` ⟺ `isGoalWorkflow`
 * pairing. Every task-write surface validates the workflow at write
 * time, which can't catch a LATER flip of the flag — so the flip itself has to
 * refuse to strand the tasks already bound to the workflow.
 */
describe("workflow.update — isGoalWorkflow flip guard", () => {
  it("refuses to flip a workflow that regular tasks already use, and back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-f1@example.com", "wf-goal-f1");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-f1-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const regular = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Regular",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "regular workflow",
      );
      const goal = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Goal",
          coordinatorRoleId: coord.id,
          roleIds: [],
          isGoalWorkflow: true,
        }),
        "goal workflow",
      );

      await caller.task.createQuick({
        projectId: project.id,
        brief: "Fix it",
        workflowId: regular.id,
      });
      await caller.task.createQuick({
        projectId: project.id,
        brief: "Ship it",
        workflowId: goal.id,
        kind: "goal",
      });

      // Flipping "Regular" → goal would strand the regular task on it.
      await expect(
        caller.workflow.update({ projectId: project.id, id: regular.id, isGoalWorkflow: true }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      // ...and the reverse would strand the live goal.
      await expect(
        caller.workflow.update({ projectId: project.id, id: goal.id, isGoalWorkflow: false }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const after = must(
        await caller.workflow.get({ projectId: project.id, id: regular.id }),
        "regular after",
      );
      expect(after.isGoalWorkflow).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows the flip while no task uses the workflow, and a no-op write always", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("wf-goal-f2@example.com", "wf-goal-f2");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf-goal-f2-p",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Fresh",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "workflow",
      );

      // Unused → free to convert.
      await caller.workflow.update({ projectId: project.id, id: wf.id, isGoalWorkflow: true });
      expect(
        must(await caller.workflow.get({ projectId: project.id, id: wf.id }), "wf").isGoalWorkflow,
      ).toBe(true);

      // Now in use by a goal — a re-assert of the SAME value must not fail
      // (only an actual flip is guarded), nor must an unrelated field edit.
      await caller.task.createQuick({
        projectId: project.id,
        brief: "Ship it",
        workflowId: wf.id,
        kind: "goal",
      });
      await caller.workflow.update({ projectId: project.id, id: wf.id, isGoalWorkflow: true });
      await caller.workflow.update({ projectId: project.id, id: wf.id, description: "still fine" });
      const after = must(
        await caller.workflow.get({ projectId: project.id, id: wf.id }),
        "wf after",
      );
      expect(after.isGoalWorkflow).toBe(true);
      expect(after.description).toBe("still fine");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
