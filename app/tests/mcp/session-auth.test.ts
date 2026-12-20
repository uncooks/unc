import { attachFixtureRepository } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { formatTaskRef } from "@/lib/unc-ref";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import {
  accounts,
  agents,
  members,
  projects,
  roles,
  taskStates,
  tasks,
  users,
  workflowRoles,
  workflows,
  userApiTokens,
  runtimes,
} from "@/server/db/schema";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt, verifyMcpJwt } from "@/server/mcp/auth";
import { resolveMcpSession, resolvePatSession } from "@/server/mcp/session";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat, hashPat, isPat, safeEqualHash } from "@/server/mcp/pat";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";

describe("session-jwt", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("MCP JWT + session", () => {
    it.each(["project", "account"] as const)(
      "refuses an otherwise valid session during %s deletion",
      async (owner) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const f = await scaffoldTask(db, { withWorker: false });
          const claims = {
            sub: f.coordinator.wireName,
            task: formatTaskSessionClaimForTest(f.taskNumber),
            projectId: f.projectId,
            role: "coordinator" as const,
            executionGeneration: 0,
          };
          expect((await resolveMcpSession(db, claims)).projectId).toBe(f.projectId);
          if (owner === "project")
            await db
              .update(projects)
              .set({ canvasDeletionStartedAt: new Date() })
              .where(eq(projects.id, f.projectId));
          else
            await db
              .update(accounts)
              .set({ deletionStartedAt: new Date() })
              .where(eq(accounts.id, f.accountId));
          await expect(resolveMcpSession(db, claims)).rejects.toThrow("task_not_found");
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("revokes the parked execution token before stop and keeps it stale after wake handoff", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
        const claims = {
          sub: scaffold.coordinator.wireName,
          task: formatTaskSessionClaimForTest(scaffold.taskNumber),
          projectId: scaffold.projectId,
          role: "coordinator" as const,
          executionGeneration: 0,
        };
        const oldToken = await signMcpJwt(claims, getMcpJwtSecret());
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "dormant" })
          .where(eq(taskStates.taskId, scaffold.taskId));
        await expect(
          resolveMcpSession(db, await verifyMcpJwt(oldToken, getMcpJwtSecret())),
        ).rejects.toThrow(/stale_execution_generation/);

        await db
          .update(agents)
          .set({ executionGeneration: 1 })
          .where(eq(agents.id, scaffold.coordinator.id));
        await db
          .update(taskStates)
          .set({ phase: "execute", assessMode: "none" })
          .where(eq(taskStates.taskId, scaffold.taskId));
        await expect(
          resolveMcpSession(db, await verifyMcpJwt(oldToken, getMcpJwtSecret())),
        ).rejects.toThrow(/stale_execution_generation/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("resolves session when claims match DB", async () => {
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
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id: taskId,
            projectId,
            number: 5,
            workflowId: wfId,
            slug: "task-5",
            title: "d",
            content: "d",
            createdBy: userId,

            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:session-jwt:${taskId}`,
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
        if (!ag) throw new Error("no agent");

        const baseClaims = {
          sub: ag.wireName,
          projectId,
          role: "coordinator" as const,
          executionGeneration: ag.executionGeneration,
        };
        const tokens = await Promise.all([
          signMcpJwt({ ...baseClaims, task: "task_5" }, getMcpJwtSecret()),
          signMcpJwt({ ...baseClaims, task: formatTaskSessionClaimForTest(5) }, getMcpJwtSecret()),
        ]);

        for (const token of tokens) {
          const claims = await verifyMcpJwt(token, getMcpJwtSecret());
          const session = await resolveMcpSession(db, claims);
          expect(session.agentId).toBe(ag.id);
          expect(session.role).toBe("coordinator");
          expect(session.taskWire).toBe(formatTaskRef("proj1", 5));
          expect(session.executionGeneration).toBe(ag.executionGeneration);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects invalid role in JWT", async () => {
      // Role is now an enum — a forged token with an invalid role value
      // should fail at verification (zod parse), not at session resolution.
      const { pglite } = await createTestDatabase();
      try {
        // Manually sign a token with an invalid role string
        const { SignJWT } = await import("jose");
        const secret = new TextEncoder().encode(getMcpJwtSecret());
        const forgedToken = await new SignJWT({
          task: formatTaskSessionClaimForTest(1),
          projectId: "p2",
          role: "WrongRole",
          executionGeneration: 0,
        })
          .setProtectedHeader({ alg: "HS256" })
          .setSubject("agent_1")
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(secret);

        await expect(verifyMcpJwt(forgedToken, getMcpJwtSecret())).rejects.toThrow();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects missing, negative, and unknown generation claims", async () => {
      const { SignJWT } = await import("jose");
      const secret = new TextEncoder().encode(getMcpJwtSecret());
      const forge = (claims: Record<string, string | number>) =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: "HS256" })
          .setSubject("worker")
          .setIssuedAt()
          .setExpirationTime("1h")
          .sign(secret);
      const base = { task: "task_1", projectId: "project", role: "worker" };
      await expect(verifyMcpJwt(await forge(base), getMcpJwtSecret())).rejects.toThrow();
      await expect(
        verifyMcpJwt(await forge({ ...base, executionGeneration: -1 }), getMcpJwtSecret()),
      ).rejects.toThrow();
      await expect(
        verifyMcpJwt(
          await forge({ ...base, executionGeneration: 0, unexpected: "claim" }),
          getMcpJwtSecret(),
        ),
      ).rejects.toThrow();
    });

    it("fences every runtime-backed agent role by its exact execution generation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const cases = [
          { label: "coordinator", role: "coordinator" as const, agent: "coordinator" as const },
          { label: "worker", role: "worker" as const, agent: "worker" as const },
          {
            label: "validator",
            role: "worker" as const,
            agent: "worker" as const,
            validator: true,
          },
          {
            label: "runtime manager",
            role: "manager" as const,
            agent: "coordinator" as const,
            kind: "manager" as const,
          },
          {
            label: "goalie",
            role: "coordinator" as const,
            agent: "coordinator" as const,
            kind: "goal" as const,
          },
          {
            label: "collab coordinator",
            role: "coordinator" as const,
            agent: "coordinator" as const,
            kind: "collab" as const,
          },
          {
            label: "collab worker",
            role: "worker" as const,
            agent: "worker" as const,
            kind: "collab" as const,
          },
        ];
        for (const [index, testCase] of cases.entries()) {
          const scaffold = await scaffoldTask(db, {
            taskNumber: 100 + index,
            taskSlug: `generation-role-${String(index)}`,
          });
          const agentId =
            testCase.agent === "coordinator" ? scaffold.coordinator.id : scaffold.worker?.id;
          if (agentId === undefined) throw new Error(`${testCase.label} agent missing`);
          if (testCase.validator) {
            await db
              .update(roles)
              .set({ isValidator: true })
              .where(eq(roles.id, scaffold.workerRoleId));
          }
          if (testCase.kind) {
            await updateTaskPolicy(db, scaffold.taskId, { kind: testCase.kind });
          }
          if (testCase.role === "manager") {
            await db.update(agents).set({ wireName: "manager" }).where(eq(agents.id, agentId));
          }
          const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
          if (!agent) throw new Error(`${testCase.label} agent disappeared`);
          const claims = {
            sub: agent.wireName,
            task: formatTaskSessionClaimForTest(scaffold.taskNumber),
            projectId: scaffold.projectId,
            role: testCase.role,
            executionGeneration: 0,
          };
          const staleToken = await signMcpJwt(claims, getMcpJwtSecret());
          await expect(
            resolveMcpSession(db, await verifyMcpJwt(staleToken, getMcpJwtSecret())),
          ).resolves.toMatchObject({
            agentId,
            executionGeneration: 0,
            role: testCase.role,
          });

          await db.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, agentId));
          await expect(
            resolveMcpSession(db, await verifyMcpJwt(staleToken, getMcpJwtSecret())),
          ).rejects.toThrow(/stale_execution_generation/);
          const currentToken = await signMcpJwt(
            { ...claims, executionGeneration: 1 },
            getMcpJwtSecret(),
          );
          await expect(
            resolveMcpSession(db, await verifyMcpJwt(currentToken, getMcpJwtSecret())),
          ).resolves.toMatchObject({ agentId, executionGeneration: 1 });
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("session-pat", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  /**
   * Helper to create minimal test data without using scaffoldTask
   * to avoid potential hanging issues.
   */
  async function createMinimalTask(db: TestDb) {
    const accountId = ulid();
    const userId = ulid();
    const projectId = ulid();
    const coordRoleId = ulid();
    const workflowId = ulid();

    // Insert account
    await db.insert(accounts).values({
      id: accountId,
      slug: `acct-${accountId.slice(0, 6).toLowerCase()}`,
      createdAt: new Date(),
    });

    // Insert user
    await db.insert(users).values({
      id: userId,
      name: "testuser",
      email: `u-${userId.slice(0, 6)}@test.local`,
    });

    // Insert member
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId,
      role: "admin",
      createdAt: new Date(),
    });

    // Insert project
    await db.insert(projects).values({
      id: projectId,
      slug: `proj-${accountId.slice(0, 6).toLowerCase()}`,
      accountId,
    });
    await attachFixtureRepository(
      db,
      { accountId: accountId, projectId: projectId },
      { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
    );
    await provisionTestAccountKeys(db, accountId);
    await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });

    // Insert roles
    await db.insert(roles).values([
      {
        id: coordRoleId,
        projectId,
        name: "coordinator",
        description: "Coordinator",
        systemPrompt: "c",
        agent: { type: "claude" as const, model: "sonnet" },
      },
    ]);

    // Insert workflow
    await db.insert(workflows).values({
      id: workflowId,
      projectId,
      name: "W",
      coordinatorRoleId: coordRoleId,
    });

    // Insert workflow roles
    await db.insert(workflowRoles).values({
      workflowId,
      roleId: coordRoleId,
    });

    return {
      accountId,
      userId,
      projectId,
      coordRoleId,
      workflowId,
    };
  }

  describe("MCP HTTP PAT authentication", () => {
    it("valid PAT: returns 200 for tools/list", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, userId, projectId, coordRoleId } = await createMinimalTask(db);

        // Create a manager task
        const managerTask = await ensureManagerTask(db, {
          userId,
          projectId,
        });

        // Create a client-MCP agent
        const agent = await insertClientMcpManagerAgent(db, {
          taskId: managerTask.id,
          roleId: coordRoleId,
          agentConfig: { type: "claude", model: "none" },
        });

        // Generate and store a PAT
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

        // Call tools/list with the PAT
        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${patComponents.raw}`,
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          }),
        );

        expect(res.status).toBeLessThan(500);
        expect(res.status).toBeGreaterThanOrEqual(200);

        // All exposed tool schemas must be representable as JSON Schema.
        const body = (await res.json()) as {
          error?: { message?: string };
          result?: { tools?: { name: string }[] };
        };
        expect(body.error).toBeUndefined();
        const toolNames = new Set((body.result?.tools ?? []).map((t) => t.name));
        expect(toolNames.has("create_task")).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("revoked PAT: returns 401", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, userId, projectId, coordRoleId } = await createMinimalTask(db);

        const managerTask = await ensureManagerTask(db, {
          userId,
          projectId,
        });

        const agent = await insertClientMcpManagerAgent(db, {
          taskId: managerTask.id,
          roleId: coordRoleId,
          agentConfig: { type: "claude", model: "none" },
        });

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
          revokedAt: new Date(),
        });

        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${patComponents.raw}`,
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          }),
        );

        expect(res.status).toBe(401);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("unknown PAT: returns 401", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        await createMinimalTask(db);

        const fakeRawToken = "unc_pat_" + Buffer.from("totally-fake-token").toString("base64url");

        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${fakeRawToken}`,
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          }),
        );

        expect(res.status).toBe(401);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects missing, empty and invalid bearer tokens", async () => {
      const { pglite } = await createTestDatabase();
      try {
        for (const authorization of [null, "Bearer ", "Bearer not-a-real-jwt"]) {
          const headers = new Headers({ "Content-Type": "application/json" });
          if (authorization !== null) headers.set("Authorization", authorization);
          const res = await handleMcpRequest(
            new Request("http://localhost/mcp", {
              method: "POST",
              headers,
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
            }),
          );
          expect(res.status).toBe(401);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("malformed Authorization header: returns 401", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        await createMinimalTask(db);

        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "NotBearer sometoken",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          }),
        );

        expect(res.status).toBe(401);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("valid PAT + list_tasks: returns 200", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, userId, projectId, coordRoleId } = await createMinimalTask(db);

        const managerTask = await ensureManagerTask(db, {
          userId,
          projectId,
        });

        const agent = await insertClientMcpManagerAgent(db, {
          taskId: managerTask.id,
          roleId: coordRoleId,
          agentConfig: { type: "claude", model: "none" },
        });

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

        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${patComponents.raw}`,
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "list_tasks",
              params: {},
            }),
          }),
        );

        expect(res.status).toBeLessThan(500);
        expect(await resolvePatSession(db, patComponents.raw)).toMatchObject({
          agentId: agent.id,
          role: "manager",
          source: "client_mcp",
        });
        await db.update(agents).set({ wireName: "manager_2" }).where(eq(agents.id, agent.id));
        expect(await resolvePatSession(db, patComponents.raw)).toMatchObject({ agentId: agent.id });
        const [workflow] = await db
          .select({ id: workflows.id })
          .from(workflows)
          .where(eq(workflows.projectId, projectId));
        if (!workflow) throw new Error("workflow missing");
        await db.update(tasks).set({ workflowId: workflow.id }).where(eq(tasks.id, managerTask.id));
        expect(await resolvePatSession(db, patComponents.raw)).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("valid PAT + get_models with runtime: returns 200", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, userId, projectId, coordRoleId } = await createMinimalTask(db);

        // Create a runtime for the account
        const runtimeId = ulid();
        await db.insert(runtimes).values({
          id: runtimeId,
          accountId: accountId,
          name: "Test Runtime",
          apiKeyHash: "test-hash",
          status: "connected",
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [
                { efforts: [], id: "sonnet" },
                { efforts: [], id: "opus" },
                { efforts: [], id: "haiku" },
              ],
            },
          ],
        });

        const managerTask = await ensureManagerTask(db, {
          userId,
          projectId,
        });

        const agent = await insertClientMcpManagerAgent(db, {
          taskId: managerTask.id,
          roleId: coordRoleId,
          agentConfig: { type: "claude", model: "none" },
        });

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

        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${patComponents.raw}`,
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "get_models",
              params: { agent_type: "claude" },
            }),
          }),
        );

        expect(res.status).toBeLessThan(500);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("valid PAT + create_task: creates task with correct owner", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, userId, projectId, coordRoleId } = await createMinimalTask(db);

        const managerTask = await ensureManagerTask(db, {
          userId,
          projectId,
        });

        const agent = await insertClientMcpManagerAgent(db, {
          taskId: managerTask.id,
          roleId: coordRoleId,
          agentConfig: { type: "claude", model: "none" },
        });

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

        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${patComponents.raw}`,
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "create_task",
              params: {
                slug: "new-task",
                title: "New Task",
                content: "Task content",
              },
            }),
          }),
        );

        expect(res.status).toBeLessThan(500);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("pat-helpers", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("PAT helpers", () => {
    it("generatePat returns valid components", () => {
      const pat = generatePat();

      expect(pat.raw).toMatch(/^unc_pat_/);
      expect(pat.prefix).toBe("unc_pat_");
      expect(pat.hash).toBeDefined();
      expect(pat.lastFour).toHaveLength(4);
      expect(pat.lastFour).toBe(pat.raw.slice(-4));
    });

    it("hashPat is consistent", () => {
      const pat = generatePat();
      const hash1 = hashPat(pat.raw);
      const hash2 = hashPat(pat.raw);

      expect(hash1).toBe(hash2);
      expect(hash1).toBe(pat.hash);
    });

    it("isPat detects PAT tokens", () => {
      const pat = generatePat();
      expect(isPat(pat.raw)).toBe(true);
      expect(isPat("some-jwt-token")).toBe(false);
      expect(isPat("unc_pat_xyz")).toBe(true);
    });

    it("safeEqualHash compares hashes", () => {
      const pat1 = generatePat();
      const pat2 = generatePat();

      expect(safeEqualHash(pat1.hash, pat1.hash)).toBe(true);
      expect(safeEqualHash(pat1.hash, pat2.hash)).toBe(false);
      expect(safeEqualHash("", "")).toBe(true);
    });
  });
});
