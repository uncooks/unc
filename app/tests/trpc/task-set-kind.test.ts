import * as remoteGit from "@/server/git/remote-credentials";
import {
  insertProjectRemote,
  defaultProjectRemote,
  setDefaultProjectRemote,
  retireProjectRemote,
} from "@/server/git/project-remotes";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import { GitProviderError } from "@/server/git/errors";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { getRepoBlobUrl } from "@/lib/repo-blob-url";
import {
  attachFixtureRepository,
  DEFAULT_FIXTURE_REPOSITORY,
  updateTaskPolicy,
} from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedProjectGitToken } from "../helpers/secrets";
import { seedPinnedGithubCredential } from "../helpers/verified-git-execution";
/**
 * `task.setTaskKind`: the setup view's identity write (regular, goal, collab;
 * workflow and product together).
 *  - Created-only gate: rejects a task that has left `created`.
 *  - Flips `tasks.kind` and RESETS `workflowId` to the first workflow of the
 *    target kind (deterministic default), or null when the project has none of
 *    that kind.
 *  - Ownership-checked (rejects a task in another account's project / missing).
 */
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  members,
  projects,
  roles,
  tasks,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

/** Project + coordinator role + N regular and N goal workflows (position-ordered). */
async function scaffoldProjectWithWorkflows(
  db: TestDb,
  opts: {
    accountId: string;
    regularCount?: number;
    goalCount?: number;
    collabCount?: number;
    /** Seed a git token; without one the repository connection is not ready. */
    connected?: boolean;
    /** The repository editor seeds its own attachments. */
    attachRepository?: boolean;
  },
): Promise<{
  projectId: string;
  regularWorkflowIds: string[];
  goalWorkflowIds: string[];
  collabWorkflowIds: string[];
}> {
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: `p-${projectId.slice(-8).toLowerCase()}`,
    accountId: opts.accountId,
  });
  if (opts.attachRepository !== false) {
    const owner = { accountId: opts.accountId, projectId };
    await attachFixtureRepository(db, owner, DEFAULT_FIXTURE_REPOSITORY);
    if (opts.connected !== false) await seedProjectGitToken(db, { ...owner, plaintext: "t" });
  }
  const coordRoleId = ulid();
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "coordinator",
    description: "c",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  const regularWorkflowIds: string[] = [];
  const goalWorkflowIds: string[] = [];
  let position = 0;
  for (let i = 0; i < (opts.regularCount ?? 1); i++) {
    const id = ulid();
    regularWorkflowIds.push(id);
    await db.insert(workflows).values({
      id,
      projectId,
      name: `R${String(i)}`,
      coordinatorRoleId: coordRoleId,
      isGoalWorkflow: false,
      position: position++,
    });
    await db.insert(workflowRoles).values({ workflowId: id, roleId: coordRoleId });
  }
  for (let i = 0; i < (opts.goalCount ?? 1); i++) {
    const id = ulid();
    goalWorkflowIds.push(id);
    await db.insert(workflows).values({
      id,
      projectId,
      name: `G${String(i)}`,
      coordinatorRoleId: coordRoleId,
      isGoalWorkflow: true,
      position: position++,
    });
    await db.insert(workflowRoles).values({ workflowId: id, roleId: coordRoleId });
  }
  const collabWorkflowIds: string[] = [];
  for (let i = 0; i < (opts.collabCount ?? 0); i++) {
    const id = ulid();
    collabWorkflowIds.push(id);
    await db.insert(workflows).values({
      id,
      projectId,
      name: `C${String(i)}`,
      coordinatorRoleId: coordRoleId,
      isCollabWorkflow: true,
      position: position++,
    });
    await db.insert(workflowRoles).values({ workflowId: id, roleId: coordRoleId });
  }
  return { projectId, regularWorkflowIds, goalWorkflowIds, collabWorkflowIds };
}

let taskNumber = 0;

async function insertTask(
  db: TestDb,
  opts: {
    projectId: string;
    userId: string;
    workflowId: string | null;
    kind?: "regular" | "goal" | "collab";
    status?: string;
    goalTaskId?: string;
    integrationOriginChannelKey?: string;
    baseBranch?: string;
  },
): Promise<string> {
  const id = ulid();
  const project = must(
    (
      await db
        .select({ accountId: projects.accountId })
        .from(projects)
        .where(eq(projects.id, opts.projectId))
    )[0],
    "project",
  );
  const remote =
    opts.kind === "collab"
      ? null
      : await defaultProjectRemote(db, { ...project, projectId: opts.projectId });
  const task = withTaskExecutionPolicy({
    id,
    projectId: opts.projectId,
    number: ++taskNumber,
    kind: opts.kind ?? "regular",
    workflowId: opts.workflowId,
    slug: "t1",
    title: "T",
    content: "",
    brief: "seed",
    requirePlanApproval: false,
    createdBy: opts.userId,
    goalTaskId: opts.goalTaskId ?? null,
    integrationOriginChannelKey: opts.integrationOriginChannelKey ?? null,
    remoteId: remote?.id ?? null,
    baseBranch: remote ? (opts.baseBranch ?? remote.defaultBranch) : null,
    deliveryCode: opts.kind === "collab" ? "not_required" : "required",
    resultRequirement: opts.kind === "collab" ? "optional" : "required",
  }) satisfies typeof tasks.$inferInsert;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy(task),
    commandId: `test:set-kind:${id}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: task.projectId },
  });
  if (opts.status && opts.status !== "created") {
    await installLegacyTaskStatusPreset(db, id, opts.status as "running");
  }
  return id;
}

async function loadTask(db: TestDb, taskId: string) {
  return must((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0], "task row");
}

async function setup(email: string, handle: string) {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email,
    password: "password12345",
    handle,
    organizationHandle: `${handle}-org`,
  });
  return { headers, organizationId, userId };
}

type Caller = ReturnType<typeof appRouter.createCaller>;

async function setKind(caller: Caller, input: Parameters<Caller["task"]["setTaskKind"]>[0]) {
  const { cardChangeSeq } = await caller.task.repositorySetup({
    projectId: input.projectId,
    taskId: input.taskId,
  });
  return caller.task.setTaskKind({ expectedCardChangeSeq: cardChangeSeq, ...input });
}

const CHILD_CFG = { type: "claude" as const, model: "opus" };

describe("task.setTaskKind", () => {
  it("flips regular→goal and resets workflowId to the first goal workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk1@example.com", "stk1");
      const { projectId, regularWorkflowIds, goalWorkflowIds } = await scaffoldProjectWithWorkflows(
        db,
        {
          accountId: organizationId,
          regularCount: 1,
          goalCount: 2,
        },
      );
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: must(regularWorkflowIds[0], "reg wf"),
        kind: "regular",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const updated = await setKind(caller, { projectId, taskId, kind: "goal" });
      expect(updated).not.toHaveProperty("remoteId");
      expect(updated.kind).toBe("goal");
      // First goal workflow by (position asc) is goalWorkflowIds[0].
      expect(updated.workflowId).toBe(goalWorkflowIds[0]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("takes the picked workflowId when it matches the target kind, and refuses one that does not", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk-pick@example.com", "stkpick");
      const { projectId, regularWorkflowIds, goalWorkflowIds } = await scaffoldProjectWithWorkflows(
        db,
        { accountId: organizationId, regularCount: 1, goalCount: 2 },
      );
      const other = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        regularCount: 1,
        goalCount: 1,
      });
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: must(regularWorkflowIds[0], "reg wf"),
        kind: "regular",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // A regular workflow cannot back a goal.
      await expect(
        setKind(caller, {
          projectId,
          taskId,
          kind: "goal",
          workflowId: must(regularWorkflowIds[0], "reg wf"),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      // Another project's goal workflow is refused too.
      await expect(
        setKind(caller, {
          projectId,
          taskId,
          kind: "goal",
          workflowId: must(other.goalWorkflowIds[0], "foreign goal wf"),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await loadTask(db, taskId)).kind).toBe("regular");

      const second = must(goalWorkflowIds[1], "second goal wf");
      const updated = await setKind(caller, {
        projectId,
        taskId,
        kind: "goal",
        workflowId: second,
      });
      expect(updated.kind).toBe("goal");
      expect(updated.workflowId).toBe(second);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("flips goal→regular and resets workflowId to the first regular workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk2@example.com", "stk2");
      const { projectId, regularWorkflowIds, goalWorkflowIds } = await scaffoldProjectWithWorkflows(
        db,
        {
          accountId: organizationId,
          regularCount: 1,
          goalCount: 1,
        },
      );
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: must(goalWorkflowIds[0], "goal wf"),
        kind: "goal",
      });
      const policy = {
        workerAgentOverrides: { [`${must(regularWorkflowIds[0], "wf")}:coord`]: CHILD_CFG },
        goalChildValidationEffort: { [must(regularWorkflowIds[0], "wf")]: "off" as const },
      };
      await db.update(tasks).set(policy).where(eq(tasks.id, taskId));
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const updated = await setKind(caller, { projectId, taskId, kind: "regular" });
      expect(updated.kind).toBe("regular");
      expect(updated.workflowId).toBe(regularWorkflowIds[0]);
      // goal↔regular keeps the child policy; only collab transitions reset it.
      expect(await loadTask(db, taskId)).toMatchObject(policy);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips a collab workflow when selecting the default for goal→regular", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup(
        "stk-collab@example.com",
        "stkcollab",
      );
      const { projectId, regularWorkflowIds, goalWorkflowIds } = await scaffoldProjectWithWorkflows(
        db,
        {
          accountId: organizationId,
          regularCount: 2,
          goalCount: 1,
        },
      );
      const first = must(regularWorkflowIds[0], "first workflow");
      const standard = must(regularWorkflowIds[1], "standard workflow");
      await db.update(workflows).set({ isCollabWorkflow: true }).where(eq(workflows.id, first));
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: must(goalWorkflowIds[0], "goal workflow"),
        kind: "goal",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const updated = await setKind(caller, { projectId, taskId, kind: "regular" });
      expect(updated.kind).toBe("regular");
      expect(updated.workflowId).toBe(standard);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects changing an answer task to a goal without rewriting it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup(
        "stk-answer@example.com",
        "stkanswer",
      );
      const { projectId, regularWorkflowIds } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        regularCount: 1,
        goalCount: 1,
      });
      const regularWorkflowId = must(regularWorkflowIds[0], "regular workflow");
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: regularWorkflowId,
        kind: "regular",
      });
      await updateTaskPolicy(db, taskId, {
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(setKind(caller, { projectId, taskId, kind: "goal" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });

      const row = await loadTask(db, taskId);
      expect(row.kind).toBe("regular");
      expect(row.deliveryCode).toBe("not_required");
      expect(row.workflowId).toBe(regularWorkflowId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resets workflowId to null when the project has no workflow of the target kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk3@example.com", "stk3");
      // Only a regular workflow exists; flipping to goal → null.
      const { projectId, regularWorkflowIds } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        regularCount: 1,
        goalCount: 0,
      });
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: must(regularWorkflowIds[0], "reg wf"),
        kind: "regular",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const updated = await setKind(caller, { projectId, taskId, kind: "goal" });
      expect(updated.kind).toBe("goal");
      expect(updated.workflowId).toBeNull();

      // Persisted, not just returned.
      const row = await loadTask(db, taskId);
      expect(row.kind).toBe("goal");
      expect(row.workflowId).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a task that has left 'created' status", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk4@example.com", "stk4");
      const { projectId, regularWorkflowIds } = await scaffoldProjectWithWorkflows(db, {
        accountId: organizationId,
        regularCount: 1,
        goalCount: 1,
      });
      const regWf = must(regularWorkflowIds[0], "reg wf");
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: regWf,
        kind: "regular",
        status: "running",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(setKind(caller, { projectId, taskId, kind: "goal" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });

      // Unchanged.
      const row = await loadTask(db, taskId);
      expect(row.kind).toBe("regular");
      expect(row.workflowId).toBe(regWf);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a collab's plan-approval opt-in across a collab workflow change", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk-cc@example.com", "stkcc");
      const { projectId, regularWorkflowIds, collabWorkflowIds } =
        await scaffoldProjectWithWorkflows(db, {
          accountId: organizationId,
          regularCount: 1,
          collabCount: 2,
        });
      const [firstCollab, secondCollab] = collabWorkflowIds;
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: must(regularWorkflowIds[0], "regular wf"),
        kind: "regular",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await setKind(caller, {
        projectId,
        taskId,
        kind: "collab",
        workflowId: must(firstCollab, "first collab"),
      });
      await caller.task.setRequirePlanApproval({ projectId, taskId, requirePlanApproval: true });
      expect((await loadTask(db, taskId)).executionPolicy).toMatchObject({
        startMode: "plan",
        planApproval: true,
      });

      await setKind(caller, {
        projectId,
        taskId,
        kind: "collab",
        workflowId: must(secondCollab, "second collab"),
      });
      const row = await loadTask(db, taskId);
      expect(row).toMatchObject({ workflowId: secondCollab, requirePlanApproval: true });
      expect(row.executionPolicy).toMatchObject({
        startMode: "plan",
        planApproval: true,
        retention: "conversation",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("walks regular → collab → goal → collab → regular with policy following the kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk-walk@example.com", "stkwalk");
      const { projectId, regularWorkflowIds, goalWorkflowIds, collabWorkflowIds } =
        await scaffoldProjectWithWorkflows(db, {
          accountId: organizationId,
          regularCount: 1,
          goalCount: 1,
          collabCount: 1,
        });
      const regularWf = must(regularWorkflowIds[0], "regular wf");
      const goalWf = must(goalWorkflowIds[0], "goal wf");
      const collabWf = must(collabWorkflowIds[0], "collab wf");
      const taskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: regularWf,
        kind: "regular",
        baseBranch: "feature/x",
      });
      await db
        .update(tasks)
        .set({
          runDevServer: true,
          workerAgentOverrides: { dev: CHILD_CFG, [`${regularWf}:coord`]: CHILD_CFG },
          goalChildValidationEffort: { [regularWf]: "off" },
        })
        .where(eq(tasks.id, taskId));
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await setKind(caller, { projectId, taskId, kind: "collab", workflowId: collabWf });
      let row = await loadTask(db, taskId);
      // Entering collab starts a clean child policy; plain role keys stay.
      expect(row).toMatchObject({
        workerAgentOverrides: { dev: CHILD_CFG },
        goalChildValidationEffort: null,
      });
      await db
        .update(tasks)
        .set({
          workerAgentOverrides: { [`${goalWf}:coord`]: CHILD_CFG },
          goalChildValidationEffort: { [regularWf]: "light" },
        })
        .where(eq(tasks.id, taskId));
      expect(row).toMatchObject({
        kind: "collab",
        workflowId: collabWf,
        deliveryCode: "not_required",
        requirePlanApproval: false,
        baseBranch: null,
        runDevServer: false,
      });
      expect(row.executionPolicy).toMatchObject({
        startMode: "direct",
        retention: "conversation",
        planApproval: false,
        deliveryCode: "not_required",
      });

      // Chat → Goal in one write: the explicit Code product converts it.
      await setKind(caller, {
        projectId,
        taskId,
        kind: "goal",
        workflowId: goalWf,
        deliverable: "code",
      });
      row = await loadTask(db, taskId);
      expect(row).toMatchObject({
        kind: "goal",
        workflowId: goalWf,
        deliveryCode: "required",
        requirePlanApproval: true,
        workerAgentOverrides: null,
        goalChildValidationEffort: null,
      });
      expect(row.executionPolicy).toMatchObject({
        startMode: "plan",
        retention: "standard",
        planApproval: true,
      });

      await setKind(caller, { projectId, taskId, kind: "collab", workflowId: collabWf });
      expect((await loadTask(db, taskId)).kind).toBe("collab");

      await setKind(caller, {
        projectId,
        taskId,
        kind: "regular",
        workflowId: regularWf,
        deliverable: "code",
      });
      row = await loadTask(db, taskId);
      expect(row).toMatchObject({
        kind: "regular",
        workflowId: regularWf,
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: true,
      });
      expect(row.executionPolicy.retention).toBe("standard");

      // A same-kind product change goes through the same write.
      await setKind(caller, {
        projectId,
        taskId,
        kind: "regular",
        workflowId: regularWf,
        deliverable: "answer",
      });
      expect(await loadTask(db, taskId)).toMatchObject({
        kind: "regular",
        deliveryCode: "not_required",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses unsupported identity requests and leaves the row untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk-ref@example.com", "stkref");
      const { projectId, regularWorkflowIds, goalWorkflowIds, collabWorkflowIds } =
        await scaffoldProjectWithWorkflows(db, {
          accountId: organizationId,
          regularCount: 1,
          goalCount: 1,
          collabCount: 1,
        });
      const regularWf = must(regularWorkflowIds[0], "regular wf");
      const goalWf = must(goalWorkflowIds[0], "goal wf");
      const collabWf = must(collabWorkflowIds[0], "collab wf");
      const taskId = await insertTask(db, { projectId, userId, workflowId: regularWf });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const before = await loadTask(db, taskId);

      await expect(setKind(caller, { projectId, taskId, kind: "collab" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(
        setKind(caller, {
          projectId,
          taskId,
          kind: "collab",
          workflowId: collabWf,
          deliverable: "code",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        setKind(caller, {
          projectId,
          taskId,
          kind: "goal",
          workflowId: goalWf,
          deliverable: "answer",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        setKind(caller, { projectId, taskId, kind: "collab", workflowId: regularWf }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await loadTask(db, taskId)).toEqual(before);

      // Structural children and provider conversations keep their identity.
      const goalTaskId = await insertTask(db, {
        projectId,
        userId,
        workflowId: goalWf,
        kind: "goal",
      });
      const child = await insertTask(db, {
        projectId,
        userId,
        workflowId: regularWf,
        goalTaskId,
      });
      const provider = await insertTask(db, {
        projectId,
        userId,
        workflowId: regularWf,
        integrationOriginChannelKey: "slack:C1:1",
      });
      for (const id of [child, provider]) {
        await expect(
          setKind(caller, { projectId, taskId: id, kind: "collab", workflowId: collabWf }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect((await loadTask(db, id)).kind).toBe("regular");
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("gates only an Other → Code change on repository readiness", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await setup("stk-rdy@example.com", "stkrdy");
      const { projectId, regularWorkflowIds, goalWorkflowIds, collabWorkflowIds } =
        await scaffoldProjectWithWorkflows(db, {
          accountId: organizationId,
          regularCount: 1,
          goalCount: 1,
          collabCount: 1,
          connected: false,
        });
      const regularWf = must(regularWorkflowIds[0], "regular wf");
      const goalWf = must(goalWorkflowIds[0], "goal wf");
      const collabWf = must(collabWorkflowIds[0], "collab wf");
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const chat = await insertTask(db, {
        projectId,
        userId,
        workflowId: collabWf,
        kind: "collab",
      });
      await expect(
        setKind(caller, {
          projectId,
          taskId: chat,
          kind: "goal",
          workflowId: goalWf,
          deliverable: "code",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(await loadTask(db, chat)).toMatchObject({
        kind: "collab",
        workflowId: collabWf,
        deliveryCode: "not_required",
      });
      // Other is reachable without a connection.
      await setKind(caller, {
        projectId,
        taskId: chat,
        kind: "regular",
        workflowId: regularWf,
        deliverable: "answer",
      });
      expect((await loadTask(db, chat)).kind).toBe("regular");

      // An existing Code draft may still change workflow.
      const code = await insertTask(db, { projectId, userId, workflowId: regularWf });
      await setKind(caller, {
        projectId,
        taskId: code,
        kind: "goal",
        workflowId: goalWf,
        deliverable: "code",
      });
      expect(await loadTask(db, code)).toMatchObject({ kind: "goal", workflowId: goalWf });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a missing task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await setup("stk5@example.com", "stk5");
      const { projectId } = await scaffoldProjectWithWorkflows(db, { accountId: organizationId });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.setTaskKind({ projectId, taskId: ulid(), kind: "goal" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a task in another account's project (ownership check)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const a = await setup("stk6a@example.com", "stk6a");
      const b = await setup("stk6b@example.com", "stk6b");
      const { projectId, regularWorkflowIds } = await scaffoldProjectWithWorkflows(db, {
        accountId: a.organizationId,
      });
      const taskId = await insertTask(db, {
        projectId,
        userId: a.userId,
        workflowId: must(regularWorkflowIds[0], "reg wf"),
        kind: "regular",
      });

      // Caller b is not a member of a's project → getProjectForUser rejects.
      const ctx = await createTRPCContext(b.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(caller.task.setTaskKind({ projectId, taskId, kind: "goal" })).rejects.toThrow();

      // Left untouched.
      const row = await loadTask(db, taskId);
      expect(row.kind).toBe("regular");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function editorFixture(db: TestDb) {
  const {
    headers,
    organizationId: accountId,
    userId,
  } = await setup("editor@example.com", "editor");
  const { projectId, regularWorkflowIds } = await scaffoldProjectWithWorkflows(db, {
    accountId,
    connected: false,
    attachRepository: false,
  });
  const owner = { accountId, projectId };
  const attach = (name: string, forgeRepoId: string) =>
    db.transaction((tx) =>
      insertProjectRemote(tx, {
        ...owner,
        name,
        forgeRepoId,
        state: "attached",
        origin: "https://github.com",
        repoUrl: `https://github.com/org/${name}`,
        gitProvider: "github",
        defaultBranch: "main",
      }),
    );
  const a = await attach("origin", "17");
  const taskId = await insertTask(db, {
    projectId,
    userId,
    workflowId: must(regularWorkflowIds[0], "workflow"),
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  const caller = appRouter.createCaller(ctx);
  const input = { projectId, taskId };
  const read = () => caller.task.repositorySetup(input);
  const rules = vi.fn().mockResolvedValue({ requiresSignedCommits: null });
  const check = vi.fn().mockResolvedValue({ exists: true });
  const provider = vi.spyOn(remoteGit, "createRemoteProvider").mockImplementation((_, ref) =>
    Promise.resolve({
      branchRules: rules,
      checkBranch: check,
      listFiles: ({ ref: branch }: { ref: string }) =>
        Promise.resolve({
          truncated: false,
          files: [
            { path: `${ref.remoteId === a.id ? "one" : "two"}/${branch}/readme.md`, type: "blob" },
          ],
        }),
    } as never),
  );
  return { owner, a, attach, input, caller, read, provider, rules, check };
}

describe("task repository editor", () => {
  it("isolates saved and draft trees and branch checks across changes of remote, default and Type", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { owner, a, attach, input, caller, read, provider, rules, check } =
        await editorFixture(db);
      const { projectId, taskId } = input;
      const initial = await read();
      expect(initial.remotes).toEqual([
        {
          id: a.id,
          name: "origin",
          isDefault: true,
          defaultBranch: "main",
          ready: false,
          problem: "No eligible credential. Check repository coverage in Integrations.",
          webUrl: "https://github.com/org/origin",
        },
      ]);
      expect(
        await caller.project.checkBranchExists({ projectId, branch: " release/next " }),
      ).toMatchObject({ baseBranch: "release/next", remoteId: a.id, exists: true });
      expect(rules).toHaveBeenCalledWith("release/next");
      expect(check).toHaveBeenCalledWith("release/next");
      check.mockClear();
      const b = await attach("another", "18");
      expect((await read()).remotes.find((r) => r.id === b.id)?.webUrl).toBe(
        "https://github.com/org/another",
      );
      const scope = { taskId, expectedCardChangeSeq: initial.cardChangeSeq, remoteId: a.id };
      const draft = { deliverable: "code" as const, remoteId: b.id };
      const preview = { ...scope, remoteId: b.id, draft };
      const files = async (s: typeof scope & { draft?: typeof draft }) =>
        (await caller.project.listRepoFiles({ projectId, scope: s, ref: "main" })).files.filter(
          (f) => f.path.includes("readme"),
        );
      expect(await files(scope)).toEqual([{ path: "one/main/readme.md", type: "blob" }]);
      expect(await files(preview)).toEqual([{ path: "two/main/readme.md", type: "blob" }]);
      expect(await files(scope)).toEqual([{ path: "one/main/readme.md", type: "blob" }]);
      await expect(
        caller.project.listRepoFiles({ projectId, scope, ref: "elsewhere" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(files({ ...scope, remoteId: b.id })).rejects.toMatchObject({ code: "CONFLICT" });
      const branch = "release/next";
      const pasted = " release/next ";
      const pending = { ...preview, draft: { ...draft, baseBranch: pasted } };
      expect(
        await caller.project.listRepoFiles({ projectId, scope: pending, ref: pasted }),
      ).toMatchObject({
        baseBranch: branch,
        files: [{ path: "two/release/next/readme.md" }],
      });
      const blank = { ...preview, draft: { ...draft, baseBranch: "   " } };
      expect(
        await caller.project.listRepoFiles({ projectId, scope: blank, ref: "main" }),
      ).toMatchObject({ baseBranch: "main" });
      await expect(
        caller.project.listRepoFiles({ projectId, scope: blank, ref: "   " }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const lookup = () =>
        caller.project.checkBranchExists({ projectId, branch: pasted, scope: pending });
      // A scoped check refuses on a refused rules read; only the loop editor's
      // unscoped check treats it as advisory.
      rules.mockRejectedValueOnce(new GitProviderError("no administration permission", 403));
      await expect(lookup()).rejects.toThrow("no administration permission");
      expect(check).not.toHaveBeenCalled();
      rules.mockResolvedValueOnce({ requiresSignedCommits: null });
      check.mockResolvedValueOnce({ exists: false });
      expect(await lookup()).toMatchObject({
        exists: false,
        remoteId: b.id,
        baseBranch: branch,
        requiresSignedCommits: null,
      });
      expect(provider).toHaveBeenLastCalledWith(db, { ...owner, remoteId: b.id });
      expect(check).toHaveBeenLastCalledWith(branch);
      rules.mockResolvedValueOnce({ requiresSignedCommits: true });
      await expect(lookup()).rejects.toThrow(/signed commits/i);
      expect(check).toHaveBeenCalledTimes(1);
      check.mockRejectedValueOnce(new GitProviderError("denied", 403));
      await expect(lookup()).rejects.toThrow("denied");
      const save = {
        ...input,
        expectedCardChangeSeq: scope.expectedCardChangeSeq,
        remoteId: b.id,
        baseBranch: pasted,
      };
      await expect(caller.task.update(save)).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      await seedPinnedGithubCredential(db, owner.accountId, [b]);
      await caller.task.update(save);
      const saved = await read();
      expect(saved).toMatchObject({ remoteId: b.id, baseBranch: branch });
      await expect(caller.task.update(save)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(lookup()).rejects.toMatchObject({ code: "CONFLICT" });
      await db.transaction((tx) => setDefaultProjectRemote(tx, b));
      expect((await read()).remotes.find((r) => r.isDefault)?.id).toBe(b.id);
      await db.transaction((tx) => setDefaultProjectRemote(tx, a));
      expect((await read()).cardChangeSeq).toBe(saved.cardChangeSeq);
      const current = { taskId, expectedCardChangeSeq: saved.cardChangeSeq, remoteId: b.id };
      expect(await caller.project.listRepoFiles({ projectId, scope: current })).toMatchObject({
        files: [{ path: "two/release/next/readme.md" }],
      });
      expect(
        await caller.project.listRepoFiles({
          projectId,
          scope: { ...current, remoteId: null, draft: { deliverable: "answer" } },
        }),
      ).toEqual({ files: [] });
      await caller.task.update({
        ...input,
        expectedCardChangeSeq: saved.cardChangeSeq,
        deliverable: "answer",
      });
      const scratch = await read();
      expect(scratch.remoteId).toBeNull();
      expect(scratch.identity).toMatchObject({ kind: "regular", deliveryCode: "not_required" });
      expect(await files({ ...preview, expectedCardChangeSeq: scratch.cardChangeSeq })).toEqual([
        { path: "two/main/readme.md", type: "blob" },
      ]);
      await caller.task.setTaskKind({
        ...input,
        ...draft,
        kind: "regular",
        expectedCardChangeSeq: scratch.cardChangeSeq,
      });
      const pinned = await read();
      expect(pinned.remoteId).toBe(b.id);
      expect(pinned.identity).toMatchObject({ kind: "regular", deliveryCode: "required" });
      await db.transaction((tx) => retireProjectRemote(tx, b, "retiring"));
      expect((await read()).remotes).toEqual(initial.remotes);
      await expect(
        files({ ...current, expectedCardChangeSeq: pinned.cardChangeSeq }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await db.transaction((tx) => retireProjectRemote(tx, b, "retired"));
      await expect(
        files({ ...current, expectedCardChangeSeq: pinned.cardChangeSeq }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      await db.transaction((tx) => retireProjectRemote(tx, a, "retiring"));
      expect(await caller.project.listRepoFiles({ projectId })).toEqual({ files: [] });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
  it("projects each remote's browser address from its verified HTTPS endpoint", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { owner, read } = await editorFixture(db);
      const lab = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...owner,
          ...repositoryCoordinates("http://gl.example:80/group/sub/project.git"),
          name: "lab",
          forgeRepoId: "19",
          state: "attached",
          defaultBranch: "main",
        }),
      );
      const webUrl = (await read()).remotes.find((r) => r.id === lab.id)?.webUrl;
      expect(webUrl).toBe("https://gl.example:80/group/sub/project");
      expect(getRepoBlobUrl({ repoUrl: webUrl, ref: "release/next", path: "src/a b.ts" })).toBe(
        "https://gl.example:80/group/sub/project/-/blob/release%2Fnext/src/a%20b.ts",
      );
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
  it("enforces owner, project, PR and local base restrictions before provider access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { owner, a, attach, input, caller, read, provider } = await editorFixture(db);
      const { projectId, taskId } = input;
      const other = await setup("viewer@example.com", "viewer");
      const ctx = await createTRPCContext(other.headers);
      ctx.db = db;
      const viewer = appRouter.createCaller(ctx);
      await expect(viewer.project.listRepoFiles({ projectId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await db.insert(members).values({
        id: ulid(),
        userId: other.userId,
        organizationId: owner.accountId,
        role: "member",
        createdAt: new Date(),
      });
      const b = await attach("other", "22");
      const update = (patch: Partial<typeof tasks.$inferInsert>) =>
        db.update(tasks).set(patch).where(eq(tasks.id, taskId));
      await update({ kind: "manager", remoteId: null, baseBranch: null });
      const manager = await read();
      const scope = { taskId, expectedCardChangeSeq: manager.cardChangeSeq, remoteId: a.id };
      expect(manager).toMatchObject({ fixed: true, remoteId: a.id });
      await expect(viewer.task.repositorySetup(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(viewer.project.listRepoFiles({ projectId, scope })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(provider).not.toHaveBeenCalled();
      expect(await caller.project.listRepoFiles({ projectId, scope })).toMatchObject({
        remoteId: a.id,
      });
      const foreign = await scaffoldProjectWithWorkflows(db, { accountId: other.organizationId });
      await expect(
        caller.project.listRepoFiles({ projectId: foreign.projectId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        viewer.project.listRepoFiles({ projectId: foreign.projectId, scope }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await update({
        kind: "regular",
        remoteId: a.id,
        baseBranch: "goal/local",
        autoStartRequestedAt: new Date(),
      });
      const rejectDraft = async () => {
        const expectedCardChangeSeq = (await read()).cardChangeSeq;
        const draft = { remoteId: b.id, deliverable: "code" as const };
        await expect(
          caller.project.listRepoFiles({
            projectId,
            scope: { taskId, expectedCardChangeSeq, remoteId: b.id, draft },
          }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await expect(
          caller.task.update({ ...input, expectedCardChangeSeq, remoteId: b.id }),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      };
      await rejectDraft();
      await update({ autoStartRequestedAt: null });
      const [role] = await db.select().from(roles).where(eq(roles.projectId, projectId));
      await db.insert(agents).values({
        taskId,
        roleId: must(role, "role").id,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/work",
        branchName: "local",
        wireName: "coordinator",
        instanceIndex: 1,
      });
      await rejectDraft();
      await db.delete(agents).where(eq(agents.taskId, taskId));
      const goalTaskId = await insertTask(db, {
        projectId,
        userId: other.userId,
        workflowId: null,
        kind: "goal",
      });
      await update({ goalTaskId });
      expect(await read()).toMatchObject({ fixed: true, local: true, baseBranch: "goal/local" });
      expect(await caller.project.listRepoFiles({ projectId, scope })).toEqual({ files: [] });
      await rejectDraft();
      expect(provider).toHaveBeenCalledTimes(1);
      await updateTaskPolicy(db, taskId, {
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      await update({
        goalTaskId: null,
        remoteId: a.id,
        baseBranch: "release/pr",
        codeTarget: taskCodeTargetSchema.parse({
          kind: "trigger_pr_head",
          repository: { provider: "github", repoUrl: a.repoUrl, forgeRepoId: a.forgeRepoId },
          branch: "feature",
          baseBranch: "release/pr",
          initialHeadSha: "a".repeat(40),
        }),
      });
      await rejectDraft();
      const pr = await read();
      expect(
        await caller.project.listRepoFiles({
          projectId,
          scope: { ...scope, expectedCardChangeSeq: pr.cardChangeSeq },
        }),
      ).toMatchObject({ remoteId: a.id, baseBranch: "release/pr" });
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});
