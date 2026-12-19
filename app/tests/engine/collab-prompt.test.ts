import { resolveNewAgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import { updateTaskPolicy } from "../helpers/fixtures";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, projects, roles, workflowRoles } from "@/server/db/schema";
import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, hostExecutionTarget, scopedExecutionTarget } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("collab coordinator prompt", () => {
  it.each(["scratch", "advisory"] as const)(
    "describes child ownership and delivery in a %s workspace",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldTask(db, { withWorker: false });
        await updateTaskPolicy(db, f.taskId, {
          kind: "collab",
          deliveryCode: "not_required",
          resultRequirement: "optional",
        });
        const executionTarget =
          mode === "advisory"
            ? await scopedExecutionTarget(db, f.projectId)
            : await resolveNewAgentExecutionTarget(
                db,
                f.projectId,
                f.coordinatorRoleId,
                "not_required",
              );
        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: f.taskId,
          projectId: f.projectId,
          roleId: f.coordinatorRoleId,
          adapterType: "claude",
          executionTarget,
        });
        for (const tool of [
          "create_child",
          "update_child",
          "cancel_child",
          "request_changes",
          "accept",
          "ask_child",
          "set_task_progress",
          "list_tasks",
          "read",
        ])
          expect(prompt).toContain(`\`${tool}`);
        for (const parameter of ["project", "product", "branch"])
          expect(prompt).toContain(`\`${parameter}\``);
        expect(prompt).toContain(
          "`user_managed` is derived, not an argument: code → true, other → false",
        );
        expect(prompt).toContain("members accept and merge it");
        expect(prompt).toContain("Collab `accept` refuses Code children");
        expect(prompt).toContain("Consult members before accepting Other children");
        expect(prompt).toContain("publishes its documents and memories to the child's project");
        expect(prompt).toContain(
          "Setting 100 does not accept children's Results or close this collab.",
        );
        expect(prompt).toContain("prefer unc refs over dumping text: the child can `read` them");
        expect(prompt).toContain("the answer will be delivered to you once it's ready");
        // Notices and tool descriptions carry finding triage, child questions,
        // pending acceptance and progress refusals.
        for (const moved of [
          "## Validation decisions",
          "request_validation",
          "answer_question",
          'acceptance: "pending"',
          "no active children and no untriaged drafts",
          "An untriaged draft blocks",
        ])
          expect(prompt).not.toContain(moved);
        expect(prompt).toContain("**Triage tasks your work creates.**");
        expect(prompt).toContain(
          "fold it into a child (`create_child` that covers it, then `cancel_task` the draft)",
        );
        expect(prompt).toContain("`promote_task_to_backlog` to hand it to the user's backlog");
        expect(prompt).not.toMatch(
          /member-created|created by a project member|create_dev_task|set_goal_progress|update_goal_child/,
        );
        if (mode === "advisory") {
          expect(prompt).toContain("Detached advisory read-only checkout");
          expect(prompt).toContain("Keep your own collab workspace read-only");
          expect(prompt).not.toContain("gitStatus: Current branch");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("selects the scratch facilitator archetype, restores custom role instructions, and suppresses git status", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskSlug: "facilitate",
        taskNumber: 7,
      });
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      await db
        .update(roles)
        .set({
          systemPrompt:
            "CUSTOM LEGACY OVERRIDE: Plan is required. verify acceptance criteria is met and commit your work. ### Git",
        })
        .where(eq(roles.id, s.coordinatorRoleId));

      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await resolveNewAgentExecutionTarget(
          db,
          s.projectId,
          s.coordinatorRoleId,
          "not_required",
        ),
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
      });

      expect(prompt).toContain("the coordinator for a conversational collaboration task");
      expect(prompt).toContain("written artifacts");
      expect(prompt).toContain("there is nothing here to branch or commit");
      expect(prompt).not.toContain("do not inspect");
      expect(prompt).not.toContain("modify repositories");
      expect(prompt).toContain("Use `create_child` with product `other` for work here");
      expect(prompt).not.toContain("For a UI-created collab task");
      expect(prompt).toContain(
        "`list_linked_dev_targets` shows this project and directly linked projects",
      );
      expect(prompt).toContain("Children deliver implementation");
      expect(prompt).toContain("CUSTOM LEGACY OVERRIDE");
      expect(prompt).toContain("Plan is required");
      expect(prompt).toContain("verify acceptance criteria is met and commit your work");
      expect(prompt).toContain("### Git");
      expect(prompt).toContain(
        "Apply this role's subject expertise. Where it conflicts with the collaboration contract above, the contract wins.",
      );
      expect(prompt).not.toContain("gitStatus: Current branch");
      for (const token of [
        "[ROLE]",
        "[COORDINATOR]",
        "[COLLEAGUES]",
        "[PLAN_PATH]",
        "[SUBAGENT_GUIDANCE]",
        "[COLLAB_CONTRACT]",
        "[COLLAB_HANDOFF]",
      ]) {
        expect(prompt).not.toContain(token);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits the role block when the custom role prompt is empty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskSlug: "empty-role",
        taskNumber: 8,
      });
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      await db.update(roles).set({ systemPrompt: "" }).where(eq(roles.id, s.coordinatorRoleId));

      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await resolveNewAgentExecutionTarget(
          db,
          s.projectId,
          s.coordinatorRoleId,
          "not_required",
        ),
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
      });

      expect(prompt).not.toContain("# Your Role");
      expect(prompt).not.toContain(
        "Apply this role's subject expertise. Where it conflicts with the collaboration contract above, the contract wins.",
      );
      expect(prompt).not.toContain("gitStatus: Current branch");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("states that a scratch project has no repository and closes with the authoritative override", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskSlug: "scratch-collab",
        taskNumber: 9,
      });
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      await db
        .update(projects)
        .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
        .where(eq(projects.id, s.projectId));
      await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);

      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        roleId: s.coordinatorRoleId,
        adapterType: "codex",
      });

      // "inspect" is deliberately gone: on a project with project_links there
      // is plenty to inspect, it just is not code in this directory.
      expect(prompt).toContain(
        "This project has no repository, so there is nothing here to branch or commit.",
      );
      expect(prompt).toContain(
        "Use `create_child` with product `other` for work here, or product `code` in a directly linked project with a repository.",
      );
      expect(prompt).not.toContain("For a UI-created collab task");
      expect(prompt).toContain(
        "`list_linked_dev_targets` shows this project and directly linked projects",
      );
      expect(prompt.endsWith("There is nothing to commit to.")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  /**
   * `collab.md` is the only coordinator archetype reachable NON-SOLO with no
   * `[COLLEAGUES]` placeholder. A collab workflow WITH worker roles produced a
   * coordinator holding `assign`/`ask_agent` and no idea who was on the task.
   *
   * `withWorker: false` is the shape that matters, not an oversight: both
   * first-start paths render and launch the coordinator BEFORE
   * `preCreateWorkflowAgents` creates the worker rows, so on the initial prompt
   * the only `agents` row is the coordinator. A roster built from `agentList`
   * would pass a test that seeded a worker agent and still ship an empty one.
   */
  it("names the workflow's worker roles before any worker agent row exists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskSlug: "roster",
        taskNumber: 11,
      });
      await updateTaskPolicy(db, s.taskId, {
        kind: "collab",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });

      // Exactly what the first spawn sees: the workflow binds a worker role,
      // and the coordinator is the only agent that exists.
      const agentRows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(agentRows).toHaveLength(1);

      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(prompt).toContain("## Colleagues");
      expect(prompt).toContain("- @dev (Developer)");
      expect(prompt).toContain("`list_agents` for their live state");
      // Never the coordinator naming itself, which is all `agentList` holds here.
      expect(prompt).not.toContain("- @coordinator");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("makes a plan-approval collab's Plan the first deliverable and keeps the direct collab plan-free", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const promptFor = async (requirePlanApproval: boolean) => {
        await updateTaskPolicy(db, f.taskId, {
          kind: "collab",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          requirePlanApproval,
        });
        return buildCoordinatorInitialPrompt(db, {
          taskId: f.taskId,
          projectId: f.projectId,
          roleId: f.coordinatorRoleId,
          adapterType: "claude",
          executionTarget: await hostExecutionTarget(db, f.projectId),
        });
      };
      const planned = await promptFor(true);
      expect(planned).toContain("## Plan approval");
      expect(planned).toContain(
        "4. While the task is in planning, write a Plan to `$UNC_AGENT_DIR/scratch/plan.md`, call `submit_plan`, and end your turn",
      );
      expect(planned).toContain(
        "While the task is in planning, your deliverable is a Plan submitted with `submit_plan`, even when the request needs no child tasks.",
      );
      expect(planned).toContain(
        "Handle later requests in execution directly, including children the Plan did not list.",
      );
      expect(planned).toContain(
        "A member may use Return to planning to review a fresh Plan before further work",
      );
      expect(planned).toContain(
        "Create no children while the task is in planning; once its Plan is approved, create the children it lists and handle later child requests directly.",
      );
      expect(planned).not.toContain("has no plan step");
      expect(planned).not.toMatch(/\[\/?(PLAN|DIRECT)\]/u);

      const direct = await promptFor(false);
      expect(direct).toContain("4. Produce the answer directly");
      expect(direct).toContain(
        "This collab starts in execution and has no plan step, so do not call `submit_plan`.",
      );
      expect(direct).not.toContain("## Plan approval");
      expect(direct).not.toContain("Create no children while the task is in planning");
      expect(direct).not.toMatch(/\[\/?(PLAN|DIRECT)\]/u);
      for (const prompt of [planned, direct])
        expect(prompt).toContain("do not create branches or make commits.");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent on a solo collab workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // `scaffoldTask` binds the worker role to the workflow regardless of
      // `withWorker` (that flag only decides whether an AGENT row exists), and
      // solo is derived from the workflow's active worker roles — so the bond
      // has to go for this to be a genuinely solo workflow.
      const solo = await scaffoldTask(db, {
        withWorker: false,
        taskSlug: "roster-solo",
        taskNumber: 12,
      });
      await db.delete(workflowRoles).where(eq(workflowRoles.roleId, solo.workerRoleId));
      await updateTaskPolicy(db, solo.taskId, {
        kind: "collab",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const alone = await buildCoordinatorInitialPrompt(db, {
        taskId: solo.taskId,
        projectId: solo.projectId,
        executionTarget: await hostExecutionTarget(db, solo.projectId),
        roleId: solo.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(alone).not.toContain("## Colleagues");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
