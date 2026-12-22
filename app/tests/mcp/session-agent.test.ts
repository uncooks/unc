import { fixtureCodePin } from "../helpers/fixtures";
import { attachFixtureRepository } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { makeGate, pauseFirstUpdate } from "../helpers/db-gate";
import { flushBackgroundWork } from "@/server/engine/background";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import {
  accounts,
  agents,
  members,
  projects,
  projectLinks,
  roles,
  tasks,
  users,
  workflowRoles,
  workflows,
  userApiTokens,
} from "@/server/db/schema";
import { getMcpJwtSecret, signMcpJwt, verifyMcpJwt } from "@/server/mcp/auth";
import { resolveMcpSession, resolvePatSession, McpSessionError } from "@/server/mcp/session";
import { generatePat } from "@/server/mcp/pat";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { formatTaskRef } from "@/lib/unc-ref";

describe("session-goal", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  /** Minimal account/user/project/role/workflow scaffold, shared by every case below. */
  async function scaffoldProject(db: TestDb) {
    const accountId = ulid();
    const userId = ulid();
    const projectId = ulid();
    const coordRoleId = ulid();
    const workflowId = ulid();

    await db.insert(accounts).values({
      id: accountId,
      slug: `acct-${accountId.slice(0, 6).toLowerCase()}`,
      createdAt: new Date(),
    });
    await db
      .insert(users)
      .values({ id: userId, name: "testuser", email: `u-${userId.slice(0, 6)}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId,
      role: "admin",
      createdAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      slug: `proj-${accountId.slice(0, 6).toLowerCase()}`,
      accountId,
    });
    await attachFixtureRepository(
      db,
      { accountId: accountId, projectId: projectId },
      { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
    );
    await provisionTestAccountKeys(db, accountId);
    await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });
    await db.insert(roles).values({
      id: coordRoleId,
      projectId,
      name: "Coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    });
    await db
      .insert(workflows)
      .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
    await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });

    return { accountId, userId, projectId, coordRoleId, workflowId };
  }

  async function insertTask(
    db: TestDb,
    opts: {
      projectId: string;
      workflowId: string;
      userId: string;
      number: number;
      kind?: "regular" | "manager" | "goal" | "collab";
      goalTaskId?: string | null;
    },
  ) {
    const taskId = ulid();
    const task = withTaskExecutionPolicy({
      ...(opts.goalTaskId ? await fixtureCodePin(db, opts.projectId) : {}),
      id: taskId,
      projectId: opts.projectId,
      number: opts.number,
      workflowId: opts.workflowId,
      kind: opts.kind ?? "regular",
      goalTaskId: opts.goalTaskId ?? null,
      parentTaskId: opts.goalTaskId ?? null,
      relatedTaskId: opts.goalTaskId ?? null,
      slug: `task-${String(opts.number)}`,
      title: "t",
      content: "t",
      createdBy: opts.userId,
      deliveryCode: opts.kind === "collab" ? "not_required" : "required",
      resultRequirement: opts.kind === "collab" ? "optional" : "required",
    }) satisfies typeof tasks.$inferInsert;
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy(task),
      commandId: `test:mcp-session-goal:${taskId}`,
      ingress: "mcp_agent",

      receipt: { scope: "project", scopeId: task.projectId },
    });
    await installLegacyTaskStatusPreset(db, taskId, "running");
    return taskId;
  }

  async function insertAgent(
    db: TestDb,
    opts: { taskId: string; roleId: string; wireName: string },
  ) {
    const [ag] = await db
      .insert(agents)
      .values({
        taskId: opts.taskId,
        runtimeId: null,
        roleId: opts.roleId,
        state: "idle",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w",
        branchName: "b",
        wireName: opts.wireName,
        instanceIndex: 1,
      })
      .returning();
    if (!ag) throw new Error("agent insert failed");
    return ag;
  }

  async function resolveSessionFor(
    db: TestDb,
    opts: {
      taskNumber: number;
      projectId: string;
      wireName: string;
      role: "coordinator" | "worker";
    },
  ) {
    const token = await signMcpJwt(
      {
        sub: opts.wireName,
        task: formatTaskSessionClaimForTest(opts.taskNumber),
        projectId: opts.projectId,
        role: opts.role,
        executionGeneration: 0,
      },
      getMcpJwtSecret(),
    );
    const claims = await verifyMcpJwt(token, getMcpJwtSecret());
    return resolveMcpSession(db, claims);
  }

  describe("goal session derivation (isGoalie / scopeTaskId)", () => {
    // Deliberately a single shared DB/project for all `resolveMcpSession` cases
    // below (goal coordinator, goal non-coordinator, goal child, plain regular
    // task) rather than one `createTestDatabase()` per case — sequential PGlite
    // create/destroy cycles are expensive, and these four assertions don't need
    // isolated databases from each other.
    it("derives isGoalie/scopeTaskId correctly across goal, goal-child, and regular tasks", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { projectId, workflowId, userId, coordRoleId } = await scaffoldProject(db);

        // 1. Goal task + coordinator role => isGoalie true, scopeTaskId = own task id.
        const goalTaskId = await insertTask(db, {
          projectId,
          workflowId,
          userId,
          number: 1,
          kind: "goal",
        });
        const goalie = await insertAgent(db, {
          taskId: goalTaskId,
          roleId: coordRoleId,
          wireName: "goaliecoord",
        });
        const goalieSession = await resolveSessionFor(db, {
          taskNumber: 1,
          projectId,
          wireName: goalie.wireName,
          role: "coordinator",
        });
        expect(goalieSession.taskKind).toBe("goal");
        expect(goalieSession.isGoalie).toBe(true);
        expect(goalieSession.childParent).toBe("goal");
        expect(goalieSession.scopeTaskId).toBe(goalTaskId);

        // 2. Same goal task, but a non-coordinator role => isGoalie false (the
        // formula requires role='coordinator'), yet scopeTaskId is still the
        // goal's own id (scope is derived from task.kind, independent of role).
        const goalWorker = await insertAgent(db, {
          taskId: goalTaskId,
          roleId: coordRoleId,
          wireName: "goalworker",
        });
        const goalWorkerSession = await resolveSessionFor(db, {
          taskNumber: 1,
          projectId,
          wireName: goalWorker.wireName,
          role: "worker",
        });
        expect(goalWorkerSession.isGoalie).toBe(false);
        expect(goalWorkerSession.childParent).toBeNull();
        expect(goalWorkerSession.scopeTaskId).toBe(goalTaskId);

        // 3. Goal-child task (regular kind, goalTaskId set) => isGoalie false,
        // scopeTaskId inherits the parent goal's id.
        const childTaskId = await insertTask(db, {
          projectId,
          workflowId,
          userId,
          number: 2,
          kind: "regular",
          goalTaskId,
        });
        const childCoord = await insertAgent(db, {
          taskId: childTaskId,
          roleId: coordRoleId,
          wireName: "childcoord",
        });
        const childSession = await resolveSessionFor(db, {
          taskNumber: 2,
          projectId,
          wireName: childCoord.wireName,
          role: "coordinator",
        });
        expect(childSession.taskKind).toBe("regular");
        expect(childSession.isGoalie).toBe(false);
        expect(childSession.scopeTaskId).toBe(goalTaskId);
        expect(childSession.goalEscalationTaskId).toBe(goalTaskId);

        // 4. Plain regular task, no goalTaskId => isGoalie false, scopeTaskId
        // null — never falls back to the session's own taskId.
        const plainTaskId = await insertTask(db, {
          projectId,
          workflowId,
          userId,
          number: 3,
          kind: "regular",
        });
        const plainCoord = await insertAgent(db, {
          taskId: plainTaskId,
          roleId: coordRoleId,
          wireName: "plaincoord",
        });
        const plainSession = await resolveSessionFor(db, {
          taskNumber: 3,
          projectId,
          wireName: plainCoord.wireName,
          role: "coordinator",
        });
        expect(plainSession.isGoalie).toBe(false);
        expect(plainSession.childParent).toBeNull();
        expect(plainSession.scopeTaskId).toBeNull();
        expect(plainSession.goalEscalationTaskId).toBeNull();

        // 5. Collab owns a host memory scope, but is not a goal escalation.
        const collabTaskId = await insertTask(db, {
          projectId,
          workflowId,
          userId,
          number: 4,
          kind: "collab",
        });
        const collabCoord = await insertAgent(db, {
          taskId: collabTaskId,
          roleId: coordRoleId,
          wireName: "collabcoord",
        });
        const collabSession = await resolveSessionFor(db, {
          taskNumber: 4,
          projectId,
          wireName: collabCoord.wireName,
          role: "coordinator",
        });
        expect(collabSession.scopeTaskId).toBe(collabTaskId);
        expect(collabSession.childParent).toBe("collab");
        expect(collabSession.goalEscalationTaskId).toBeNull();

        // 6. Legacy foreign and non-goal relations never grant inherited goal scope.
        const foreignProjectId = ulid();
        const [localProject] = await db
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1);
        if (localProject === undefined) throw new Error("local project missing");
        await db.insert(projects).values({
          id: foreignProjectId,
          slug: `foreign-${foreignProjectId.slice(0, 6).toLowerCase()}`,
          accountId: localProject.accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: localProject.accountId, projectId: foreignProjectId },
          { repoUrl: "https://github.com/x/foreign", defaultBranch: "main", forgeRepoId: "123" },
        );
        await seedProjectGitToken(db, {
          accountId: localProject.accountId,
          projectId: foreignProjectId,
          plaintext: "t",
        });
        const foreignGoalId = await insertTask(db, {
          projectId: foreignProjectId,
          workflowId,
          userId,
          number: 5,
          kind: "goal",
        });
        const foreignChildId = await insertTask(db, {
          projectId,
          workflowId,
          userId,
          number: 5,
          goalTaskId: foreignGoalId,
        });
        const foreignChildAgent = await insertAgent(db, {
          taskId: foreignChildId,
          roleId: coordRoleId,
          wireName: "foreignchild",
        });
        await expect(
          resolveSessionFor(db, {
            taskNumber: 5,
            projectId,
            wireName: foreignChildAgent.wireName,
            role: "coordinator",
          }),
        ).rejects.toThrow(/invalid_goal_scope/);

        await updateTaskPolicy(db, foreignChildId, { goalTaskId: plainTaskId });
        await expect(
          resolveSessionFor(db, {
            taskNumber: 5,
            projectId,
            wireName: foreignChildAgent.wireName,
            role: "coordinator",
          }),
        ).rejects.toThrow(/invalid_goal_scope/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("resolvePatSession sets isGoalie:false, scopeTaskId:null explicitly (manager-only PAT path)", async () => {
      const { db, pglite } = await createTestDatabase();
      const writeGate = makeGate();
      try {
        const { accountId, userId, projectId, workflowId, coordRoleId } = await scaffoldProject(db);
        const taskId = await insertTask(db, {
          projectId,
          workflowId,
          userId,
          number: 1,
          kind: "manager",
        });
        const agent = await insertAgent(db, { taskId, roleId: coordRoleId, wireName: "manager" });

        await db.update(tasks).set({ workflowId: null }).where(eq(tasks.id, taskId));
        await db.update(agents).set({ source: "client_mcp" }).where(eq(agents.id, agent.id));

        const patComponents = generatePat();
        await db.insert(userApiTokens).values({
          id: ulid(),
          userId,
          accountId,
          projectId,
          agentId: agent.id,
          label: "Test PAT",
          tokenPrefix: patComponents.prefix,
          tokenLastFour: patComponents.lastFour,
          tokenHash: patComponents.hash,
        });

        const session = await resolvePatSession(
          pauseFirstUpdate(db, userApiTokens, writeGate),
          patComponents.raw,
        );
        expect(session).not.toBeNull();
        await writeGate.reached;
        let drained = false;
        const completion = flushBackgroundWork().then(() => {
          drained = true;
        });
        const [pendingToken] = await db.select().from(userApiTokens);
        expect(pendingToken?.lastUsedAt).toBeNull();
        expect(drained).toBe(false);
        writeGate.release();
        await completion;
        expect(drained).toBe(true);
        const [usedToken] = await db.select().from(userApiTokens);
        expect(usedToken?.lastUsedAt).toBeInstanceOf(Date);
        expect(session).not.toBeNull();
        expect(session?.isGoalie).toBe(false);
        expect(session?.childParent).toBeNull();
        expect(session?.scopeTaskId).toBeNull();
        expect(session?.scopeProjectId).toBeNull();
      } finally {
        writeGate.release();
        await destroyTestDatabase(pglite);
      }
    });

    it("accepts only a forward same-account project link for a configured role scope", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldProject(db);
        const targetId = ulid();
        await db.insert(projects).values({
          id: targetId,
          slug: `target-${targetId.slice(0, 6).toLowerCase()}`,
          accountId: s.accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: s.accountId, projectId: targetId },
          { repoUrl: "https://github.com/x/target", defaultBranch: "main", forgeRepoId: "123" },
        );
        await seedProjectGitToken(db, {
          accountId: s.accountId,
          projectId: targetId,
          plaintext: "t",
        });
        await db.update(roles).set({ scopeProjectId: targetId }).where(eq(roles.id, s.coordRoleId));
        const taskId = await insertTask(db, {
          projectId: s.projectId,
          workflowId: s.workflowId,
          userId: s.userId,
          number: 9,
        });
        const agent = await insertAgent(db, {
          taskId,
          roleId: s.coordRoleId,
          wireName: "scopedcoord",
        });
        await db
          .update(agents)
          .set({
            executionRepo: {
              kind: "git",
              projectId: targetId,
              repoUrl: "https://github.com/x/target",
              defaultBranch: "main",
              gitProvider: "github",
              readOnly: true,
            },
            executionProjectId: targetId,
          })
          .where(eq(agents.id, agent.id));

        await expect(
          resolveSessionFor(db, {
            taskNumber: 9,
            projectId: s.projectId,
            wireName: agent.wireName,
            role: "coordinator",
          }),
        ).rejects.toMatchObject({ code: "invalid_scope_project" });

        const otherAccountId = ulid(),
          otherProjectId = ulid();
        await db.insert(accounts).values({
          id: otherAccountId,
          slug: `other-${otherAccountId.slice(0, 6).toLowerCase()}`,
          createdAt: new Date(),
        });
        await db.insert(projects).values({
          id: otherProjectId,
          slug: `other-${otherProjectId.slice(0, 6).toLowerCase()}`,
          accountId: otherAccountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: otherAccountId, projectId: otherProjectId },
          { repoUrl: "https://github.com/x/other", defaultBranch: "main", forgeRepoId: "123" },
        );
        await provisionTestAccountKeys(db, otherAccountId);
        await seedProjectGitToken(db, {
          accountId: otherAccountId,
          projectId: otherProjectId,
          plaintext: "t",
        });
        await db
          .update(roles)
          .set({ scopeProjectId: otherProjectId })
          .where(eq(roles.id, s.coordRoleId));
        await expect(
          resolveSessionFor(db, {
            taskNumber: 9,
            projectId: s.projectId,
            wireName: agent.wireName,
            role: "coordinator",
          }),
        ).rejects.toMatchObject({ code: "invalid_scope_project" });
        await db.update(roles).set({ scopeProjectId: targetId }).where(eq(roles.id, s.coordRoleId));

        // Reverse direction is not authorization.
        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: targetId,
          targetProjectId: s.projectId,
        });
        await expect(
          resolveSessionFor(db, {
            taskNumber: 9,
            projectId: s.projectId,
            wireName: agent.wireName,
            role: "coordinator",
          }),
        ).rejects.toMatchObject({ code: "invalid_scope_project" });

        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: targetId,
        });
        const session = await resolveSessionFor(db, {
          taskNumber: 9,
          projectId: s.projectId,
          wireName: agent.wireName,
          role: "coordinator",
        });
        expect(session.scopeProjectId).toBe(targetId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("session-solo", () => {
  // Solo follows agent rows, independently of workflow role declarations.
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  /**
   * Build a project + coordinator role + workflow + coordinator agent, then wire
   * `workflow_roles` from `memberRoleIds`. Additional roles named in `extraRoles`
   * are created first (so `memberRoleIds` can reference them). Returns the task
   * number for `resolveMcpSession` plus the ids the caller may reference.
   */
  async function scaffoldWorkflow(
    db: TestDb,
    opts: {
      taskNumber: number;
      /** roles to create before wiring membership; keyed by a local alias. */
      extraRoles?: { alias: string; isValidator: boolean }[];
      /** builds the workflow_roles membership from coordinator id + alias map. */
      members: (ids: { coordRoleId: string; alias: (a: string) => string }) => string[];
    },
  ) {
    const accountId = ulid();
    const userId = ulid();
    const projectId = ulid();
    const coordRoleId = ulid();
    const workflowId = ulid();

    await db.insert(accounts).values({
      id: accountId,
      slug: `acct-${accountId.slice(0, 6).toLowerCase()}`,
      createdAt: new Date(),
    });
    await db
      .insert(users)
      .values({ id: userId, name: "testuser", email: `u-${userId.slice(0, 6)}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId,
      role: "admin",
      createdAt: new Date(),
    });
    await db.insert(projects).values({
      id: projectId,
      slug: `proj-${accountId.slice(0, 6).toLowerCase()}`,
      accountId,
    });
    await attachFixtureRepository(
      db,
      { accountId: accountId, projectId: projectId },
      { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
    );
    await provisionTestAccountKeys(db, accountId);
    await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });
    await db.insert(roles).values({
      id: coordRoleId,
      projectId,
      name: "Coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    });

    const aliasToId = new Map<string, string>();
    for (const r of opts.extraRoles ?? []) {
      const id = ulid();
      aliasToId.set(r.alias, id);
      await db.insert(roles).values({
        id,
        projectId,
        name: r.alias,
        description: r.alias,
        systemPrompt: "x",
        agent: { type: "claude", model: "sonnet" },
        isValidator: r.isValidator,
      });
    }
    const alias = (a: string): string => {
      const id = aliasToId.get(a);
      if (!id) throw new Error(`unknown role alias ${a}`);
      return id;
    };

    await db
      .insert(workflows)
      .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
    const memberRoleIds = opts.members({ coordRoleId, alias });
    await db.insert(workflowRoles).values(memberRoleIds.map((roleId) => ({ workflowId, roleId })));

    const taskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId,
        number: opts.taskNumber,
        workflowId,
        slug: `task-${String(opts.taskNumber)}`,
        title: "t",
        content: "t",
        createdBy: userId,

        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `test:session-solo:${taskId}`,
      ingress: "browser",

      receipt: { scope: "project", scopeId: projectId },
    });
    await installLegacyTaskStatusPreset(db, taskId, "running");

    const [ag] = await db
      .insert(agents)
      .values({
        taskId,
        runtimeId: null,
        roleId: coordRoleId,
        state: "idle",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w",
        branchName: "b",
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning();
    if (!ag) throw new Error("agent insert failed");

    return { projectId, taskNumber: opts.taskNumber, coordRoleId, taskId, alias };
  }

  async function resolveCoordinatorSession(
    db: TestDb,
    opts: { taskNumber: number; projectId: string },
  ) {
    const token = await signMcpJwt(
      {
        sub: "coordinator",
        task: formatTaskSessionClaimForTest(opts.taskNumber),
        projectId: opts.projectId,
        role: "coordinator",
        executionGeneration: 0,
      },
      getMcpJwtSecret(),
    );
    const claims = await verifyMcpJwt(token, getMcpJwtSecret());
    return resolveMcpSession(db, claims);
  }

  describe("resolveMcpSession.solo follows task colleagues", () => {
    it("solo=true when workflow_roles holds only the coordinator role (corrupted data)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const wf = await scaffoldWorkflow(db, {
          taskNumber: 1,
          members: ({ coordRoleId }) => [coordRoleId],
        });
        const session = await resolveCoordinatorSession(db, {
          taskNumber: wf.taskNumber,
          projectId: wf.projectId,
        });
        expect(session.solo).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("solo=true when the only non-coordinator member is a validator role", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const wf = await scaffoldWorkflow(db, {
          taskNumber: 2,
          extraRoles: [{ alias: "val", isValidator: true }],
          members: ({ coordRoleId, alias }) => [coordRoleId, alias("val")],
        });
        const session = await resolveCoordinatorSession(db, {
          taskNumber: wf.taskNumber,
          projectId: wf.projectId,
        });
        expect(session.solo).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("solo follows joined agents in every state, not declared worker roles", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const wf = await scaffoldWorkflow(db, {
          taskNumber: 3,
          extraRoles: [
            { alias: "val", isValidator: true },
            { alias: "dev", isValidator: false },
          ],
          members: ({ coordRoleId, alias }) => [coordRoleId, alias("val"), alias("dev")],
        });
        const session = await resolveCoordinatorSession(db, {
          taskNumber: wf.taskNumber,
          projectId: wf.projectId,
        });
        expect(session.solo).toBe(true);
        await db.insert(agents).values({
          taskId: wf.taskId,
          roleId: wf.alias("val"),
          wireName: "validator",
          worktreePath: "/validator",
          branchName: "validator",
          state: "idle",
          agentConfig: { type: "claude", model: "sonnet" },
        });
        expect((await resolveCoordinatorSession(db, wf)).solo).toBe(true);
        const [worker] = await db
          .insert(agents)
          .values({
            taskId: wf.taskId,
            roleId: wf.alias("dev"),
            wireName: "dev",
            worktreePath: "/dev",
            branchName: "dev",
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
          })
          .returning();
        if (!worker) throw new Error("Worker fixture missing");
        for (const state of ["unknown", "idle", "errored"] as const) {
          await db.update(agents).set({ state }).where(eq(agents.id, worker.id));
          expect((await resolveCoordinatorSession(db, wf)).solo).toBe(false);
        }
        await db
          .update(agents)
          .set({ state: "idle", stoppedAt: new Date() })
          .where(eq(agents.id, worker.id));
        expect((await resolveCoordinatorSession(db, wf)).solo).toBe(false);
        await db
          .update(roles)
          .set({ deletedAt: new Date() })
          .where(eq(roles.id, wf.alias("dev")));
        expect((await resolveCoordinatorSession(db, wf)).solo).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("session-wire-name", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  async function insertRunningTask(
    db: TestDb,
    task: Omit<typeof tasks.$inferInsert, "executionPolicy"> & { id: string },
  ): Promise<void> {
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        ...task,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `test:session-wire-name:${task.id}`,
      ingress: "browser",

      receipt: {
        scope: "project",
        scopeId: {
          ...task,
          deliveryCode: "required",
          resultRequirement: "required",
        }.projectId,
      },
    });
    await installLegacyTaskStatusPreset(db, task.id, "running");
  }

  describe("MCP session resolution with wire_name", () => {
    it("resolves worker JWT with wire_name sub claim", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: "acct-slug",
          createdAt: new Date(),
        });
        const userId = ulid();
        await db.insert(users).values({
          id: userId,
          name: "U",
          email: "u@test.local",
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId,
          role: "admin",
          createdAt: new Date(),
        });
        const projectId = ulid();
        await db.insert(projects).values({
          id: projectId,
          slug: "proj1",
          accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: accountId, projectId: projectId },
          { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
        );
        await provisionTestAccountKeys(db, accountId);
        await seedProjectGitToken(db, {
          accountId: accountId,
          projectId: projectId,
          plaintext: "t",
        });
        const coordRoleId = ulid();
        const workerRoleId = ulid();
        await db.insert(roles).values([
          {
            id: coordRoleId,
            projectId,
            name: "Coordinator",
            description: "Coordinator",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
          {
            id: workerRoleId,
            projectId,
            name: "TypeScript",
            description: "TypeScript Worker",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
        ]);
        const wfId = ulid();
        await db.insert(workflows).values({
          id: wfId,
          projectId,
          name: "W",
          coordinatorRoleId: coordRoleId,
        });
        await db.insert(workflowRoles).values([
          { workflowId: wfId, roleId: coordRoleId },
          { workflowId: wfId, roleId: workerRoleId },
        ]);
        const taskId = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: taskId,
            projectId,
            number: 5,
            workflowId: wfId,
            slug: "task-5",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );
        const [worker] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId: null,
            roleId: workerRoleId,
            state: "idle",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "b",
            wireName: "ts",
            instanceIndex: 1,
          })
          .returning();
        if (!worker) throw new Error("no agent");

        const token = await signMcpJwt(
          {
            sub: "ts",
            task: formatTaskSessionClaimForTest(5),
            projectId,
            role: "worker",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const claims = await verifyMcpJwt(token, getMcpJwtSecret());
        const session = await resolveMcpSession(db, claims);
        expect(session.agentId).toBe(worker.id);
        expect(session.agentWire).toBe("ts");
        expect(session.role).toBe("worker");
        expect(session.taskWire).toBe(formatTaskRef("proj1", 5));
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("resolves coordinator JWT with wire_name sub='coordinator'", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: "acct-slug",
          createdAt: new Date(),
        });
        const userId = ulid();
        await db.insert(users).values({
          id: userId,
          name: "U",
          email: "u@test.local",
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId,
          role: "admin",
          createdAt: new Date(),
        });
        const projectId = ulid();
        await db.insert(projects).values({
          id: projectId,
          slug: "proj1",
          accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: accountId, projectId: projectId },
          { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
        );
        await provisionTestAccountKeys(db, accountId);
        await seedProjectGitToken(db, {
          accountId: accountId,
          projectId: projectId,
          plaintext: "t",
        });
        const coordRoleId = ulid();
        await db.insert(roles).values({
          id: coordRoleId,
          projectId,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        });
        const wfId = ulid();
        await db.insert(workflows).values({
          id: wfId,
          projectId,
          name: "W",
          coordinatorRoleId: coordRoleId,
        });
        await db.insert(workflowRoles).values({ workflowId: wfId, roleId: coordRoleId });
        const taskId = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: taskId,
            projectId,
            number: 3,
            workflowId: wfId,
            slug: "task-3",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );
        const [coord] = await db
          .insert(agents)
          .values({
            taskId,
            runtimeId: null,
            roleId: coordRoleId,
            state: "idle",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "b",
            wireName: "coordinator",
            instanceIndex: 1,
          })
          .returning();
        if (!coord) throw new Error("no agent");

        const token = await signMcpJwt(
          {
            sub: "coordinator",
            task: formatTaskSessionClaimForTest(3),
            projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const claims = await verifyMcpJwt(token, getMcpJwtSecret());
        const session = await resolveMcpSession(db, claims);
        expect(session.agentId).toBe(coord.id);
        expect(session.agentWire).toBe("coordinator");
        expect(session.role).toBe("coordinator");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects old agent_<n> format in JWT sub claim", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: "acct-slug",
          createdAt: new Date(),
        });
        const userId = ulid();
        await db.insert(users).values({
          id: userId,
          name: "U",
          email: "u@test.local",
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId,
          role: "admin",
          createdAt: new Date(),
        });
        const projectId = ulid();
        await db.insert(projects).values({
          id: projectId,
          slug: "proj1",
          accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: accountId, projectId: projectId },
          { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
        );
        await provisionTestAccountKeys(db, accountId);
        await seedProjectGitToken(db, {
          accountId: accountId,
          projectId: projectId,
          plaintext: "t",
        });
        const taskId = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: taskId,
            projectId,
            number: 1,
            slug: "task-1",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );

        // Manually create a token with old agent_42 format
        const { SignJWT } = await import("jose");
        const secret = new TextEncoder().encode(getMcpJwtSecret());
        const forgedToken = await new SignJWT({
          task: formatTaskSessionClaimForTest(1),
          projectId,
          role: "worker",
          executionGeneration: 0,
        })
          .setProtectedHeader({ alg: "HS256" })
          .setSubject("agent_42")
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(secret);

        const claims = await verifyMcpJwt(forgedToken, getMcpJwtSecret());
        await expect(resolveMcpSession(db, claims)).rejects.toThrow(McpSessionError);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects hyphen in wire_name (should use underscore)", async () => {
      const { pglite } = await createTestDatabase();
      try {
        // Create a token with hyphen (invalid)
        const { SignJWT } = await import("jose");
        const secret = new TextEncoder().encode(getMcpJwtSecret());
        const forgedToken = await new SignJWT({
          task: formatTaskSessionClaimForTest(1),
          projectId: "proj1",
          role: "worker",
          executionGeneration: 0,
        })
          .setProtectedHeader({ alg: "HS256" })
          .setSubject("code-review")
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(secret);

        // Verification should fail because "code-review" has a hyphen which is not allowed
        await expect(verifyMcpJwt(forgedToken, getMcpJwtSecret())).rejects.toThrow();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects wire_name for wrong task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: "acct-slug",
          createdAt: new Date(),
        });
        const userId = ulid();
        await db.insert(users).values({
          id: userId,
          name: "U",
          email: "u@test.local",
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId,
          role: "admin",
          createdAt: new Date(),
        });
        const projectId = ulid();
        await db.insert(projects).values({
          id: projectId,
          slug: "proj1",
          accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: accountId, projectId: projectId },
          { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
        );
        await provisionTestAccountKeys(db, accountId);
        await seedProjectGitToken(db, {
          accountId: accountId,
          projectId: projectId,
          plaintext: "t",
        });
        const coordRoleId = ulid();
        const workerRoleId = ulid();
        await db.insert(roles).values([
          {
            id: coordRoleId,
            projectId,
            name: "Coordinator",
            description: "Coordinator",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
          {
            id: workerRoleId,
            projectId,
            name: "TypeScript",
            description: "TypeScript Worker",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
        ]);
        const wfId = ulid();
        await db.insert(workflows).values({
          id: wfId,
          projectId,
          name: "W",
          coordinatorRoleId: coordRoleId,
        });
        await db.insert(workflowRoles).values([
          { workflowId: wfId, roleId: coordRoleId },
          { workflowId: wfId, roleId: workerRoleId },
        ]);

        const task1Id = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: task1Id,
            projectId,
            number: 1,
            workflowId: wfId,
            slug: "task-1",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );

        const task2Id = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: task2Id,
            projectId,
            number: 2,
            workflowId: wfId,
            slug: "task-2",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );

        // Create agent on task 1 with wire_name "ts"
        await db
          .insert(agents)
          .values({
            taskId: task1Id,
            runtimeId: null,
            roleId: workerRoleId,
            state: "idle",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "b",
            wireName: "ts",
            instanceIndex: 1,
          })
          .returning();

        // Try to resolve a JWT with task 2 number but "ts" wire_name
        // This should fail because "ts" doesn't exist on task 2
        const token = await signMcpJwt(
          {
            sub: "ts",
            task: formatTaskSessionClaimForTest(2),
            projectId,
            role: "worker",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const claims = await verifyMcpJwt(token, getMcpJwtSecret());
        await expect(resolveMcpSession(db, claims)).rejects.toThrow(McpSessionError);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("resolves wire_name correctly per task (isolation)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: "acct-slug",
          createdAt: new Date(),
        });
        const userId = ulid();
        await db.insert(users).values({
          id: userId,
          name: "U",
          email: "u@test.local",
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId,
          role: "admin",
          createdAt: new Date(),
        });
        const projectId = ulid();
        await db.insert(projects).values({
          id: projectId,
          slug: "proj1",
          accountId,
        });
        await attachFixtureRepository(
          db,
          { accountId: accountId, projectId: projectId },
          { repoUrl: "https://github.com/x/y", defaultBranch: "main", forgeRepoId: "123" },
        );
        await provisionTestAccountKeys(db, accountId);
        await seedProjectGitToken(db, {
          accountId: accountId,
          projectId: projectId,
          plaintext: "t",
        });
        const coordRoleId = ulid();
        const workerRoleId = ulid();
        await db.insert(roles).values([
          {
            id: coordRoleId,
            projectId,
            name: "Coordinator",
            description: "Coordinator",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
          {
            id: workerRoleId,
            projectId,
            name: "TypeScript",
            description: "TypeScript Worker",
            systemPrompt: "c",
            agent: { type: "claude", model: "sonnet" },
          },
        ]);
        const wfId = ulid();
        await db.insert(workflows).values({
          id: wfId,
          projectId,
          name: "W",
          coordinatorRoleId: coordRoleId,
        });
        await db.insert(workflowRoles).values([
          { workflowId: wfId, roleId: coordRoleId },
          { workflowId: wfId, roleId: workerRoleId },
        ]);

        const task1Id = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: task1Id,
            projectId,
            number: 1,
            workflowId: wfId,
            slug: "task-1",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );

        const task2Id = ulid();
        await insertRunningTask(
          db,
          withTaskExecutionPolicy({
            id: task2Id,
            projectId,
            number: 2,
            workflowId: wfId,
            slug: "task-2",
            title: "d",
            content: "d",
            createdBy: userId,
          }),
        );

        const [worker1] = await db
          .insert(agents)
          .values({
            taskId: task1Id,
            runtimeId: null,
            roleId: workerRoleId,
            state: "idle",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "b",
            wireName: "ts",
            instanceIndex: 1,
          })
          .returning();

        const [worker2] = await db
          .insert(agents)
          .values({
            taskId: task2Id,
            runtimeId: null,
            roleId: workerRoleId,
            state: "idle",
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "b",
            wireName: "ts",
            instanceIndex: 1,
          })
          .returning();

        if (!worker1 || !worker2) throw new Error("no agents");

        // Task 1's "ts" agent should resolve correctly
        const token1 = await signMcpJwt(
          {
            sub: "ts",
            task: formatTaskSessionClaimForTest(1),
            projectId,
            role: "worker",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const claims1 = await verifyMcpJwt(token1, getMcpJwtSecret());
        const session1 = await resolveMcpSession(db, claims1);
        expect(session1.agentId).toBe(worker1.id);

        // Task 2's "ts" agent should resolve to task 2's agent, not task 1's
        const token2 = await signMcpJwt(
          {
            sub: "ts",
            task: formatTaskSessionClaimForTest(2),
            projectId,
            role: "worker",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const claims2 = await verifyMcpJwt(token2, getMcpJwtSecret());
        const session2 = await resolveMcpSession(db, claims2);
        expect(session2.agentId).toBe(worker2.id);
        expect(session2.agentId).not.toBe(worker1.id);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
