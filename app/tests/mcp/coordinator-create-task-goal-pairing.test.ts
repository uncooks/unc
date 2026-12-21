import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { readCoordinationText, readWorkflowText } from "../helpers/mcp-text";
import { observeCreation } from "../helpers/creation-publication";
import { updateTaskPolicy } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { formatTaskRef } from "@/lib/unc-ref";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
/**
 * Coordinator-side half of the `kind='goal'` ⟺ `workflow.isGoalWorkflow`
 * pairing. `create_task` only ever inserts `kind='regular'`, so it
 * must never land on a goal workflow:
 *  - it isn't registered for the goalie at all (whose own workflow is a goal
 *    workflow, and who has `create_child` for children);
 *  - a goal workflow named explicitly is rejected;
 *  - a goal workflow inherited from the parent task is rejected.
 * `list_workflows` is the picker feeding it: available to EVERY coordinator
 * (previously goalie-only, while `create_task`'s schema pointed every
 * coordinator at it) and never lists a goal workflow.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import {
  accountIntegrationProjects,
  pendingAgentInputs,
  taskStates,
  tasks,
  workflows,
  roles,
  workflowRoles,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { makeWorkerValidator, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { applyUiPrefsPatch } from "@/server/ui/ui-prefs";
import { taskStatusSql } from "../helpers/task-lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpToolResponse {
  result?: { content?: { type: string; text: string }[]; tools?: { name: string }[] };
  error?: { message: string };
}

async function rpc(
  token: string,
  method: string,
  params: Record<string, unknown>,
  callId = crypto.randomUUID(),
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        "x-unc-mcp-call-id": callId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

const listTools = async (token: string): Promise<string[]> =>
  ((await rpc(token, "tools/list", {})).result?.tools ?? []).map((t) => t.name);

const callTool = (
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  callId?: string,
) => rpc(token, "tools/call", { name, arguments: args }, callId);

const toolText = (body: McpToolResponse): string => body.result?.content?.[0]?.text ?? "";

/** A tool-level rejection surfaces as a JSON `{"error": "..."}` payload. */
function toolError(body: McpToolResponse): string {
  const text = toolText(body);
  const parsed = readCoordinationText(text) as { error?: string };
  if (typeof parsed.error !== "string") {
    throw new Error(`expected an error payload, got: ${text}`);
  }
  return parsed.error;
}

/** Coordinator JWT for a scaffolded task. */
function coordToken(s: ScaffoldResult): Promise<string> {
  return signMcpJwt(
    {
      sub: s.coordinator.wireName,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

/** A goal workflow named "GW" alongside the scaffold's regular "W". */
async function insertGoalWorkflow(db: TestDb, s: ScaffoldResult): Promise<string> {
  const id = ulid();
  await db.insert(workflows).values({
    id,
    projectId: s.projectId,
    name: "GW",
    coordinatorRoleId: s.coordinatorRoleId,
    isGoalWorkflow: true,
  });
  return id;
}

describe("coordinator create_task / list_workflows — goal pairing", () => {
  it("publishes coordinator creation once and never on MCP replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const token = await coordToken(s);
      const observed = observeCreation(s);
      const args = { slug: "published-child", title: "Published child", content: "Work" };
      const first = await callTool(token, "create_task", args, "creation-publication");
      expect(first.error).toBeUndefined();
      const [created] = await db.select().from(tasks).where(eq(tasks.slug, args.slug));
      if (!created) throw new Error(toolText(first));
      observed.expectCreated(created.id, [s.projectId]);
      const parentFrame = observed.signals.find(
        (signal) => signal.type === "TaskEntityChanged" && signal.taskId === s.taskId,
      );
      if (parentFrame?.type !== "TaskEntityChanged") throw new Error("parent frame missing");
      expect(parentFrame.lazySlices).toContain("artifacts");
      expect(parentFrame.lazySlices).not.toContain("results");
      observed.clear();
      const replay = await callTool(token, "create_task", args, "creation-publication");
      expect(toolText(replay)).toBe(toolText(first));
      observed.expectNoCreation(created.id);
      expect(
        observed.signals.some(
          (signal) => signal.type === "taskCardChanged" && signal.taskId === s.taskId,
        ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("derives collab kind for explicitly selected and inherited workflows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 20,
        taskSlug: "collab-parent",
      });
      await db
        .update(workflows)
        .set({ isCollabWorkflow: true })
        .where(eq(workflows.id, s.workflowId));
      const token = await coordToken(s);

      const explicit = await callTool(token, "create_task", {
        slug: "explicit-collab",
        title: "Explicit collab",
        content: "Discuss",
        workflow: "W",
      });
      expect(toolText(explicit)).not.toContain("error");

      await updateTaskPolicy(db, s.taskId, { kind: "collab" });
      const inherited = await callTool(token, "create_task", {
        slug: "inherited-collab",
        title: "Inherited collab",
        content: "Discuss more",
      });
      expect(toolText(inherited)).not.toContain("error");

      const created = await db
        .select({
          id: tasks.id,
          status: taskStatusSql,
          kind: tasks.kind,
          deliveryCode: tasks.deliveryCode,
          requirePlanApproval: tasks.requirePlanApproval,
        })
        .from(tasks)
        .where(eq(tasks.relatedTaskId, s.taskId));
      expect(created).toHaveLength(2);
      expect(created.every((task) => task.status === "created")).toBe(true);
      expect(created.every((task) => task.kind === "collab")).toBe(true);
      expect(created.every((task) => task.deliveryCode === "not_required")).toBe(true);
      expect(created.every((task) => !task.requirePlanApproval)).toBe(true);
      for (const task of created) {
        const state = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
        expect(state).toHaveLength(1);
        expect(state[0]).toMatchObject({
          lifecycleVersion: 1,
          cycle: 1,
          phase: "setup",
        });
        const [identity] = await db.select().from(tasks).where(eq(tasks.id, task.id));
        expect(identity).toMatchObject({
          creationCommandScope: "task",
          creationCommandScopeId: s.taskId,
        });
        expect(typeof identity?.creationCommandId).toBe("string");
        expect(typeof identity?.creationRequestHash).toBe("string");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the parent creator's preferred validation effort and replays it after the preference changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await makeWorkerValidator(db, s.workerRoleId);
      await applyUiPrefsPatch(db, s.userId, { validationEffort: "medium" });
      const token = await coordToken(s);
      const input = { slug: "preferred-effort", title: "Preferred", content: "Work" };
      const first = await callTool(token, "create_task", input, "preferred-effort");
      const [created] = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      if (!created) throw new Error(toolText(first));
      expect(created.validationEffort).toBe("medium");
      await applyUiPrefsPatch(db, s.userId, { validationEffort: "full" });
      const replay = await callTool(token, "create_task", input, "preferred-effort");
      expect(toolText(replay)).toBe(toolText(first));
      const rows = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.validationEffort).toBe("medium");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays coordinator create_task under one MCP invocation identity after remote retirement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const token = await coordToken(s);
      const input = {
        slug: "coordinator-replay",
        title: "Coordinator replay",
        content: "Create this once",
      };
      const callId = "coordinator-create-replay";
      const remote = await defaultProjectRemote(db, s);
      if (!remote) throw new Error("Missing Git fixture repository");
      const first = await callTool(token, "create_task", input, callId);
      await db.transaction(async (tx) => {
        await retireProjectRemote(tx, remote, "retiring");
        await retireProjectRemote(tx, remote, "retired");
      });
      const replay = await callTool(token, "create_task", input, callId);

      expect(toolText(first)).toBe(toolText(replay));
      const created = await db
        .select()
        .from(tasks)
        .where(eq(tasks.creationCommandScopeId, s.taskId));
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        relatedTaskId: s.taskId,
        remoteId: remote.id,
        deliveryCode: "required",
        creationCommandScope: "task",
      });
      expect(typeof created[0]?.creationCommandId).toBe("string");
      expect(typeof created[0]?.creationRequestHash).toBe("string");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("create_task is not registered for the goalie, but is for a regular coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "reg-1" });
      expect(await listTools(await coordToken(s))).toContain("create_task");

      // Promote the task to a goal → the session resolves isGoalie
      // (session.ts: task.kind === 'goal' && role === 'coordinator').
      const goalWorkflowId = await insertGoalWorkflow(db, s);
      await updateTaskPolicy(db, s.taskId, { kind: "goal", workflowId: goalWorkflowId });

      const goalieTools = await listTools(await coordToken(s));
      expect(goalieTools).not.toContain("create_task");
      // The goalie's replacement for it is still there.
      expect(goalieTools).toContain("create_child");
      // list_workflows moved out of the goalie-only block — the goalie still
      // needs it to pick a workflow per child (goalie.md).
      expect(goalieTools).toContain("list_workflows");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("create_task rejects an explicitly named goal workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 2, taskSlug: "reg-2" });
      await insertGoalWorkflow(db, s);

      const body = await callTool(await coordToken(s), "create_task", {
        slug: "child",
        title: "Child",
        content: "Do it",
        workflow: "GW",
      });
      expect(toolError(body)).toMatch(/goal workflow/i);

      const rows = await db.select().from(tasks).where(eq(tasks.slug, "child"));
      expect(rows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("create_task rejects a goal workflow inherited from the parent task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 3, taskSlug: "reg-3" });
      // A regular task sitting on a goal workflow — the divergent state this
      // task set out to make unreachable. `create_task` must not propagate it
      // even if a row like this exists.
      const goalWorkflowId = await insertGoalWorkflow(db, s);
      await db.update(tasks).set({ workflowId: goalWorkflowId }).where(eq(tasks.id, s.taskId));

      const body = await callTool(await coordToken(s), "create_task", {
        slug: "child",
        title: "Child",
        content: "Do it",
        // workflow omitted → inherited from the parent
      });
      expect(toolError(body)).toMatch(/goal workflow/i);

      const rows = await db.select().from(tasks).where(eq(tasks.slug, "child"));
      expect(rows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("create_task still inherits a non-goal parent workflow when omitted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 4, taskSlug: "reg-4" });

      const body = await callTool(await coordToken(s), "create_task", {
        slug: "child",
        title: "Child",
        content: "Do it",
      });
      const created = readCoordinationText(toolText(body)) as { id?: string };
      expect(created.id).toBe(formatTaskRef(s.projectSlug, 5));

      const rows = await db.select().from(tasks).where(eq(tasks.slug, "child")).limit(1);
      expect(rows[0]?.workflowId).toBe(s.workflowId);
      expect(rows[0]?.kind).toBe("regular");
      expect(rows[0]?.deliveryCode).toBe("required");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("create_task defaults to an answer deliverable on a repo-less project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 6,
        taskSlug: "reg-6",
        repository: false,
      });

      const body = await callTool(await coordToken(s), "create_task", {
        slug: "answer-child",
        title: "Answer child",
        content: "Investigate and report",
      });
      const created = readCoordinationText(toolText(body)) as { id?: string };
      expect(created.id).toBe(formatTaskRef(s.projectSlug, 7));
      const rows = await db.select().from(tasks).where(eq(tasks.slug, "answer-child")).limit(1);
      expect(rows[0]?.kind).toBe("regular");
      expect(rows[0]?.deliveryCode).toBe("not_required");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("create_task leaves code work in setup when the repository has no usable connection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 8, taskSlug: "reg-8" });
      await db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.projectId, s.projectId));

      const body = await callTool(await coordToken(s), "create_task", {
        slug: "uncovered-child",
        title: "Uncovered child",
        content: "Change the code",
      });
      expect(toolText(body)).toBe(formatTaskRef(s.projectSlug, 9));
      const [draft] = await db.select().from(tasks).where(eq(tasks.slug, "uncovered-child"));
      const remote = await defaultProjectRemote(db, s);
      if (!remote) throw new Error("Missing code draft attachment");
      expect(draft).toMatchObject({
        deliveryCode: "required",
        remoteId: remote.id,
        baseBranch: remote.defaultBranch,
      });
      if (!draft) throw new Error("Missing code draft");
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, draft.id));
      expect(state?.phase).toBe("setup");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("list_workflows is available to a regular coordinator and omits goal workflows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 5, taskSlug: "reg-5" });
      const goalWorkflowId = await insertGoalWorkflow(db, s);
      const collabWorkflowId = ulid();
      await db.insert(workflows).values({
        id: collabWorkflowId,
        projectId: s.projectId,
        name: "CW",
        coordinatorRoleId: s.coordinatorRoleId,
        isCollabWorkflow: true,
      });
      const validatorRoleId = ulid();
      await db.insert(roles).values({
        id: validatorRoleId,
        projectId: s.projectId,
        name: "sec-review",
        description: "Security review",
        isValidator: true,
        systemPrompt: "Review",
        agent: { type: "claude", model: "sonnet" },
      });
      await db.insert(workflowRoles).values({ workflowId: s.workflowId, roleId: validatorRoleId });
      const token = await coordToken(s);

      expect(await listTools(token)).toContain("list_workflows");

      const parsed = readWorkflowText(toolText(await callTool(token, "list_workflows"))) as {
        workflows: {
          name: string;
          description: string;
          coordinator_role: string;
          worker_roles: string[];
          is_collab_workflow: boolean;
        }[];
      };
      const names = parsed.workflows.map((w) => w.name);
      expect(names).toContain("W");
      expect(toolText(await callTool(token, "list_workflows"))).toContain("sec-review (validator)");
      expect(names).toContain("CW");
      expect(names).not.toContain("GW");
      // is_goal_workflow is a manager-only field — with goal workflows filtered
      // out there's nothing here for it to disambiguate.
      expect(toolText(await callTool(token, "list_workflows"))).not.toContain("[goal]");

      // The coordinator can see a workflow's role pairing, same as the
      // manager's list_workflows, to pick a fitting workflow before create_task.
      const w = parsed.workflows.find((row) => row.name === "W");
      expect(w?.coordinator_role).toBe("coordinator");
      expect(w?.worker_roles).toContain("dev");
      expect(parsed.workflows.find((row) => row.name === "CW")?.is_collab_workflow).toBe(true);

      await updateTaskPolicy(db, s.taskId, { kind: "goal", workflowId: goalWorkflowId });
      const goalie = readWorkflowText(toolText(await callTool(token, "list_workflows"))) as {
        workflows: { name: string }[];
      };
      expect(goalie.workflows.map((workflow) => workflow.name)).toContain("W");
      expect(goalie.workflows.map((workflow) => workflow.name)).not.toContain("CW");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["collab", "goal"] as const)(
    "notifies the owning %s of a user-managed child's create_task draft",
    async (ownerKind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const owner = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        await updateTaskPolicy(db, owner.taskId, { kind: ownerKind });
        const child = await scaffoldTask(db, {
          accountId: owner.accountId,
          userId: owner.userId,
          withWorker: false,
          taskNumber: 90,
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: owner.projectId,
          workflowId: owner.workflowId,
          userManaged: true,
          ...(ownerKind === "goal" ? { goalTaskId: owner.taskId } : {}),
        });
        await db
          .update(tasks)
          .set({ parentTaskId: owner.taskId })
          .where(eq(tasks.id, child.taskId));
        const token = await coordToken({ ...child, projectId: owner.projectId });
        const response = await callTool(token, "create_task", {
          slug: "spun-off",
          title: "Spun off",
          content: "Follow-up work",
        });
        expect(response.error).toBeUndefined();
        await flushBackgroundWork();
        const [draft] = await db.select().from(tasks).where(eq(tasks.slug, "spun-off"));
        if (!draft) throw new Error(toolText(response));
        expect(draft.relatedTaskId).toBe(child.taskId);
        expect(draft.parentTaskId).toBeNull();
        const notices = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, owner.coordinator.id));
        expect(notices.map((notice) => [notice.kind, notice.refId])).toEqual([
          ["goal_relation_notice", `goal:descendant-task:${draft.id}`],
        ]);
        expect(notices[0]?.payload).toContain(
          ownerKind === "collab" ? "A collab descendant" : "A goal descendant",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
