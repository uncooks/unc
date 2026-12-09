import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createHash } from "node:crypto";
import { projectRepoSelection, requireRepo, type RepoProject } from "@/server/engine/repo";
import type { RawData } from "ws";
import { seedProjectGitToken, seedAccount } from "../helpers/secrets";
import { signalEnvelope, TEST_CONNECTION_ID } from "../helpers/runtime-signal";
import { describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import WebSocket from "../helpers/runtime-test-websocket";
import { agents, members, projects, roles, runtimes, tasks, users } from "@/server/db/schema";
import { ingestAndDrainForgeFacts } from "../helpers/forge-routing";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { waitFor } from "../helpers/assert";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
});

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function connectMockRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
): Promise<{ ws: WebSocket; commands: Record<string, string>[] }> {
  const commands: Record<string, string>[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      commands.push(parsed.data.command as Record<string, string>);
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
    }
  });
  // Handshake
  ws.send(
    JSON.stringify(
      signalEnvelope({
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      }),
    ),
  );
  return { ws, commands };
}

/** Seed org, runtime, project, manager role, manager task, and manager agent. */
async function seedManagerSetup(opts: {
  db: TestDb;
  runtimeId: string;
  accountId: string;
  userId: string;
  projectSlug: string;
  agentState?: "idle" | "unknown" | "working";
}) {
  const { db, runtimeId, accountId, userId, projectSlug, agentState = "idle" } = opts;

  // Project first (without managerRoleId to avoid circular FK)
  const projectId = ulid();
  await db.insert(projects).values({
    id: projectId,
    slug: projectSlug,
    accountId,
    repoUrl: "https://github.com/o/r",
    defaultBranch: "main",
    gitProvider: "github",
  });
  await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "tok" });

  // Role references project
  const managerRoleId = ulid();
  await db.insert(roles).values({
    id: managerRoleId,
    projectId,
    name: "manager",
    description: "Manager",
    systemPrompt: "manager prompt",
    agent: { type: "claude", model: "sonnet" },
  });

  // Update project with managerRoleId
  await db.update(projects).set({ managerRoleId }).where(eq(projects.id, projectId));

  // Seed manager task
  const taskId = ulid();
  await db.insert(tasks).values(
    withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 1,
      slug: `manager-task-${projectSlug}`,
      title: "Manager Task",
      content: "Manager task",
      kind: "manager",
      createdBy: userId,
    }),
  );
  await seedTaskOwners(db);

  // Seed manager agent
  const [agentRow] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId,
      roleId: managerRoleId,
      state: agentState,
      pid: agentState === "unknown" ? null : 123,
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/manager",
      branchName: "main",
      wireName: "manager",
      instanceIndex: 1,
    })
    .returning();

  if (!agentRow) throw new Error("agent insert failed");

  const project = (
    await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
  )[0];
  if (!project) throw new Error("project not found");

  return { project, agentRow };
}

async function ingestPush(db: TestDb, project: RepoProject, branch: string) {
  const deliveryId = ulid();
  const payload = {
    ref: `refs/heads/${branch}`,
    after: createHash("sha256").update(deliveryId).digest("hex").slice(0, 40),
  };
  expect(
    await ingestAndDrainForgeFacts(db, {
      project: { ...project, ...requireRepo(project) },
      route: "project",
      event: "push",
      payload,
      deliveryId,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    }),
  ).toMatchObject({ outcome: "done" });
}

describe("push ingress", () => {
  it("repeated pushes never refresh managers", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "push-acct", createdAt: new Date() });
      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "pushuser", email: "push@test.local" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { timeout: 5000, message: "runtime handshake not processed" },
      );

      const { project, agentRow } = await seedManagerSetup({
        db,
        runtimeId,
        accountId,
        userId,
        projectSlug: "push-proj",
      });

      for (const branch of ["main", "feature", "main"]) await ingestPush(db, project, branch);
      expect(commands.filter((c) => c.type === "RefreshWorktree")).toHaveLength(0);

      const secondUser = ulid(),
        secondTask = ulid();
      await db
        .insert(users)
        .values({ id: secondUser, name: "second", email: `${secondUser}@test.local` });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId: secondUser,
        role: "admin",
        createdAt: new Date(),
      });
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: secondTask,
          number: 2,
          projectId: project.id,
          slug: "second-manager",
          title: "Second manager",
          content: "Manager task",
          kind: "manager",
          createdBy: secondUser,
        }),
      );
      await seedTaskOwners(db);
      await db
        .insert(agents)
        .values({
          taskId: secondTask,
          runtimeId,
          roleId: agentRow.roleId,
          state: "idle",
          pid: 234,
          agentConfig: agentRow.agentConfig,
          worktreePath: "/second-manager",
          branchName: "main",
          wireName: "manager",
          instanceIndex: 1,
        })
        .returning();
      await db.update(agents).set({ state: "idle", pid: 123 }).where(eq(agents.id, agentRow.id));
      await ingestPush(db, project, "main");
      expect(commands.filter((c) => c.type === "RefreshWorktree")).toHaveLength(0);
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("scoped read-only manager does not receive host RefreshWorktree credentials", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "push-scoped", createdAt: new Date() });
      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "scoped", email: "scoped@test.local" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });
      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { timeout: 5000, message: "runtime handshake not processed" },
      );

      const { project, agentRow } = await seedManagerSetup({
        db,
        runtimeId,
        accountId,
        userId,
        projectSlug: "push-scoped-host",
      });
      const targetProjectId = ulid();
      await db.insert(projects).values({
        id: targetProjectId,
        slug: "push-scoped-target",
        accountId,
        repoUrl: "https://github.com/o/target",
        defaultBranch: "target-main",
        gitProvider: "github",
      });
      await seedProjectGitToken(db, {
        accountId,
        projectId: targetProjectId,
        plaintext: "target-token",
      });
      await db
        .update(agents)
        .set({
          executionProjectId: targetProjectId,
          executionRepo: {
            kind: "git",
            projectId: targetProjectId,
            repoUrl: "https://github.com/o/target",
            defaultBranch: "target-main",
            gitProvider: "github",
            readOnly: true,
          },
        })
        .where(eq(agents.id, agentRow.id));

      await ingestPush(db, project, "main");
      await new Promise((r) => setTimeout(r, 100));

      expect(mockRt.commands.filter((c) => c.type === "RefreshWorktree")).toHaveLength(0);
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("push to non-default branch does not send RefreshWorktree", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "push-acct2", createdAt: new Date() });
      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "pushuser2", email: "push2@test.local" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { timeout: 5000, message: "runtime handshake not processed" },
      );

      const { project } = await seedManagerSetup({
        db,
        runtimeId,
        accountId,
        userId,
        projectSlug: "push-proj2",
      });

      await ingestPush(db, project, "feature");

      // Wait briefly to ensure no command was sent
      await new Promise((r) => setTimeout(r, 100));

      const refreshCmds = commands.filter((c) => c.type === "RefreshWorktree");
      expect(refreshCmds).toHaveLength(0);
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("push to a custom task base branch does not refresh managers", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "push-acct4", createdAt: new Date() });
      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "pushuser4", email: "push4@test.local" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { timeout: 5000, message: "runtime handshake not processed" },
      );

      const { project } = await seedManagerSetup({
        db,
        runtimeId,
        accountId,
        userId,
        projectSlug: "push-proj4",
      });

      // A regular (non-manager) active task with a custom base branch — this
      // makes "feature-base" a "relevant branch" for the sibling-MR scan, but
      // must NOT unlock the manager worktree refresh, which stays gated on
      // the literal project default.
      const { roles, workflows, workflowRoles, tasks } = await import("@/server/db/schema");
      const coordRoleId = ulid();
      const workflowId = ulid();
      const taskId = ulid();
      await db.insert(roles).values({
        id: coordRoleId,
        projectId: project.id,
        name: "coordinator",
        description: "c",
        systemPrompt: "c",
        agent: { type: "claude", model: "sonnet" },
      });
      await db.insert(workflows).values({
        id: workflowId,
        projectId: project.id,
        name: "W",
        coordinatorRoleId: coordRoleId,
      });
      await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: taskId,
          projectId: project.id,
          number: 2,
          workflowId,
          slug: "t-2",
          title: "t",
          content: "t",
          baseBranch: "feature-base",
          createdBy: userId,
        }),
      );
      await seedTaskOwners(db);

      await ingestPush(db, project, "feature-base");

      // Wait briefly to ensure no command was sent
      await new Promise((r) => setTimeout(r, 100));

      const refreshCmds = commands.filter((c) => c.type === "RefreshWorktree");
      expect(refreshCmds).toHaveLength(0);
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("agent state unknown skips RefreshWorktree", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "push-acct3", createdAt: new Date() });
      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "pushuser3", email: "push3@test.local" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;

      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { timeout: 5000, message: "runtime handshake not processed" },
      );

      // Agent state is "unknown" — should not send command
      const { project } = await seedManagerSetup({
        db,
        runtimeId,
        accountId,
        userId,
        projectSlug: "push-proj3",
        agentState: "unknown",
      });

      await ingestPush(db, project, "main");

      // Wait briefly to ensure no command was sent
      await new Promise((r) => setTimeout(r, 100));

      const refreshCmds = commands.filter((c) => c.type === "RefreshWorktree");
      expect(refreshCmds).toHaveLength(0);
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});
