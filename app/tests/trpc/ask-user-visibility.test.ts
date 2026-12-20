import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedProjectGitToken } from "../helpers/secrets";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { and, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  members,
  pendingAgentInputs,
  projects,
  roles,
  sessions,
  todos,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { mcpAskUser } from "@/server/engine/todo-create";
import { getDb } from "@/server/db/client";
import { manualSignUp } from "@/server/auth/manual-signup";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { mcpTaskState, signInEmail, signUpAndCreateOrganization } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { resolveTaskState } from "@/server/task-state/resolve";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";

/**
 * ask_user visibility + attribution:
 *  - getPendingUserQuestion is project-wide: any project member sees the question.
 *  - answerUserQuestion attributes the answer to the actual answerer
 *    (`by user_<answerer>`), regardless of who the agent originally targeted.
 */
describe("ask_user — multi-user visibility & attribution", () => {
  it("non-target project member sees the question and answers attribute to them", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();

      // Owner of org (also the user the coordinator originally addresses).
      const {
        headers: ownerHeaders,
        organizationId,
        userId: ownerId,
      } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "vis-org",
      });

      // Second user — same org, different user. They are NOT the targetUser
      // of the upcoming ask_user call.
      const globalDb = getDb();
      await manualSignUp(globalDb, {
        email: "viewer@example.com",
        password: "password12345",
        handle: "viewer",
      });
      const viewerSignInHeaders = await signInEmail({
        auth,
        email: "viewer@example.com",
        password: "password12345",
      });
      const viewerHeaders = new Headers();
      const cookie = viewerSignInHeaders.get("cookie");
      if (cookie) viewerHeaders.set("cookie", cookie);
      const viewerSession = await auth.api.getSession({ headers: viewerHeaders });
      if (!viewerSession) throw new Error("no session for viewer");
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: viewerSession.user.id,
        role: "member",
        createdAt: new Date(),
      });
      await db
        .update(sessions)
        .set({ activeOrganizationId: organizationId })
        .where(eq(sessions.id, viewerSession.session.id));

      // Project + workflow + task + coordinator agent — minimal scaffold.
      const projectId = ulid();
      await db.insert(projects).values({
        id: projectId,
        slug: "vis-proj",
        accountId: organizationId,
      });
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/o/r", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId,
        plaintext: "t",
      });

      const coordRoleId = ulid();
      await db.insert(roles).values({
        id: coordRoleId,
        projectId,
        name: "coordinator",
        description: "c",
        systemPrompt: "c",
        agent: { type: "claude", model: "sonnet" },
      });

      const workflowId = ulid();
      await db.insert(workflows).values({
        id: workflowId,
        projectId,
        name: "W",
        coordinatorRoleId: coordRoleId,
      });
      await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });

      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          slug: "vis-task",
          title: "vis",
          content: "c",
          requirePlanApproval: false,
          createdBy: ownerId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `test:ask-user-visibility:${taskId}`,
        ingress: "browser",

        receipt: { scope: "project", scopeId: projectId },
      });

      const [coord] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: null,
          roleId: coordRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w",
          branchName: "b",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!coord) throw new Error("coord insert failed");
      await installLegacyTaskStatusPreset(db, taskId, "running");

      // Coordinator asks the OWNER.
      const askResult = await mcpAskUser(
        db,
        {
          agentId: coord.id,
          roleId: coordRoleId,
          agentWire: coord.wireName,
          taskId,
          taskNumber: 1,
          taskWire: "task-1",
          projectId,
          projectSlug: "vis-proj",
          projectWire: "vis-proj",
          accountId: organizationId,
          role: "coordinator",
          isValidator: false,
          agentState: "working",
          agentRuntimeId: null,
          executionGeneration: coord.executionGeneration,
          taskKind: "regular",
          taskOrigin: "ui",
          taskDeliveryCode: "required",
          taskState: mcpTaskState("running"),
          requirePlanApproval: false,
          validationEffort: "off",
          workflowId,
          solo: false,
          source: "runtime",
          isGoalie: false,
          scopeTaskId: null,
          scopeProjectId: null,
          goalEscalationTaskId: null,
          memoryEnabled: true,
          memoryLinkedProjectAvailable: false,
          invocationScope: {
            runtimeCallId: null,
            mcpSessionId: `mcp-session-${String(coord.id)}`,
            credentialNonce: `spawn-${String(coord.id)}`,
          },
        },
        { user: "owner", questions: [{ content: "Pick a path?", choices: ["A", "B"] }] },
      );

      // Viewer (NOT the targetUser) calls getPendingUserQuestion.
      const viewerCtx = await createTRPCContext(viewerHeaders);
      viewerCtx.db = db;
      const viewerCaller = appRouter.createCaller(viewerCtx);

      const pending = await viewerCaller.task.getPendingUserQuestion({ projectId, taskId });
      expect(pending).not.toBeNull();
      expect(pending?.seq).toBe(askResult.id);
      expect(pending?.targetUser).toBe("owner");
      expect(pending?.questions[0]?.content).toBe("Pick a path?");
      const renderedState = await resolveTaskState(db, taskId);
      const answerAction = renderedState?.availableActions.find(
        (action) => action.kind === "answer_question" && action.ownerId === askResult.todoId,
      );
      if (answerAction === undefined) throw new Error("answer action missing");

      // Viewer submits an answer — attribution must be `user_viewer`, NOT `user_owner`.
      await viewerCaller.task.answerUserQuestion({
        projectId,
        taskId,
        todoSeq: askResult.id,
        commandId: crypto.randomUUID(),
        action: toTaskAvailableAction(answerAction),
        answers: ["A"],
      });

      const todoRows = await db.select().from(todos).where(eq(todos.id, askResult.todoId));
      expect(todoRows[0]?.completed).toBe(true);
      expect(todoRows[0]?.resolution).toBe("A");

      // Owner sees the same panel as the viewer (visibility is project-wide).
      const ownerCtx = await createTRPCContext(ownerHeaders);
      ownerCtx.db = db;
      const ownerCaller = appRouter.createCaller(ownerCtx);
      const afterAnswer = await ownerCaller.task.getPendingUserQuestion({ projectId, taskId });
      expect(afterAnswer).toBeNull();

      // The delivery line carries `by user_viewer` so the coordinator knows
      // who actually answered.
      const pendingInputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, coord.id),
            eq(pendingAgentInputs.kind, "question_answered"),
          ),
        );
      expect(pendingInputs).toHaveLength(1);
      expect(pendingInputs[0]?.payload).toContain("by user_viewer");
      expect(pendingInputs[0]?.payload).not.toContain("user_owner");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
