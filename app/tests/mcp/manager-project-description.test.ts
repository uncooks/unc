import { insertProjectRemote, setDefaultProjectRemote } from "@/server/git/project-remotes";
import { tasks } from "@/server/db/schema";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * `set_project_description` + the four project-scoped prompt injections.
 *
 * `projects.description` exists because a repo-less (collab) superproject's
 * agents spawn into an empty scratch directory: there is no code to read and,
 * on a fresh project, no memories either. Without this the agent does not know
 * what the project IS, which breaks routing — deciding who should do what — not
 * merely orientation. It is injected on every spawn, which is why the write
 * boundary caps it.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat } from "@/server/mcp/pat";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import {
  accounts,
  members,
  memoryKinds,
  PROJECT_DESCRIPTION_MAX,
  projects,
  roles,
  userApiTokens,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { buildCoordinatorInitialPrompt, buildInitialPrompt } from "@/server/engine/lifecycle";
import { buildManagerContext } from "@/server/engine/manager";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { hostExecutionTarget } from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpToolResponse {
  result?: { content: { type: string; text: string }[] };
  error?: { message: string };
}

async function callTool(
  rawToken: string,
  toolName: string,
  args: Record<string, string> = {},
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${rawToken}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

function payload(body: McpToolResponse): Record<string, string | null> {
  const text = body.result?.content[0]?.text;
  if (!text) throw new Error("no text content in MCP response");
  const description = /(?:^|\n)description:\s*([\s\S]*)$/u.exec(text)?.[1];
  return { description: description ?? null };
}

interface Scaffold {
  accountId: string;
  projectId: string;
  rawToken: string;
  coordRoleId: string;
  workerRoleId: string;
  taskId: string;
  userId: string;
}

/** A REPO-LESS project with a manager PAT, a workflow and one regular task. */
async function scaffold(db: TestDb): Promise<Scaffold> {
  const accountId = ulid();
  const userId = ulid();
  const projectId = ulid();
  const mgrRoleId = ulid();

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
    slug: `product-${accountId.slice(0, 6).toLowerCase()}`,
    accountId,
    repoUrl: null,
    defaultBranch: null,
    gitProvider: null,
  });
  await db.insert(memoryKinds).values({
    id: ulid(),
    projectId,
    name: "unc",
    description: "System guidance",
  });
  await db.insert(roles).values([
    {
      id: mgrRoleId,
      projectId,
      name: "manager",
      description: "Manager",
      systemPrompt: "m",
      agent: { type: "claude", model: "sonnet" },
    },
  ]);
  await db.update(projects).set({ managerRoleId: mgrRoleId }).where(eq(projects.id, projectId));

  const coordRoleId = ulid();
  const workerRoleId = ulid();
  await db.insert(roles).values([
    {
      id: coordRoleId,
      projectId,
      name: "Coordinator",
      description: "c",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    },
    {
      id: workerRoleId,
      projectId,
      name: "dev",
      description: "d",
      systemPrompt: "d",
      agent: { type: "claude", model: "sonnet" },
    },
  ]);
  const workflowId = ulid();
  await db
    .insert(workflows)
    .values({ id: workflowId, projectId, name: "collab", coordinatorRoleId: coordRoleId });
  await db.insert(workflowRoles).values({ workflowId, roleId: workerRoleId });

  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 2,
      workflowId,
      slug: "t-2",
      title: "t",
      content: "t",
      createdBy: userId,
    }),
    commandId: `test:project-description:${taskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: projectId },
  });

  const managerTask = await ensureManagerTask(db, { userId, projectId });
  const agent = await insertClientMcpManagerAgent(db, {
    taskId: managerTask.id,
    roleId: mgrRoleId,
    agentConfig: { type: "claude", model: "none" },
  });
  const pat = generatePat();
  await db.insert(userApiTokens).values({
    id: ulid(),
    userId,
    accountId,
    projectId,
    agentId: agent.id,
    label: "Test PAT",
    tokenPrefix: pat.prefix,
    tokenLastFour: pat.lastFour,
    tokenHash: pat.hash,
  });

  return { accountId, projectId, rawToken: pat.raw, coordRoleId, workerRoleId, taskId, userId };
}

describe("set_project_description", () => {
  it("describes the attached default without moving an existing task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const attach = (name: string, forgeRepoId: string) =>
        db.transaction((tx) =>
          insertProjectRemote(tx, {
            accountId: s.accountId,
            projectId: s.projectId,
            name,
            forgeRepoId,
            state: "attached",
            origin: "https://github.com",
            gitProvider: "github",
            repoUrl: "https://github.com/team/" + name,
            defaultBranch: name,
          }),
        );
      const a = await attach("first", "11");
      await db
        .update(tasks)
        .set({ remoteId: a.id, baseBranch: a.defaultBranch })
        .where(eq(tasks.id, s.taskId));
      const b = await attach("second", "12");
      const summary = async () =>
        (await callTool(s.rawToken, "get_project")).result?.content[0]?.text;
      expect(await summary()).toContain(a.repoUrl);
      await db.transaction((tx) => setDefaultProjectRemote(tx, b));
      const text = await summary();
      expect(text).toContain(b.repoUrl);
      expect(text).toContain("default branch: second");
      expect(text).not.toContain(a.repoUrl);
      expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toMatchObject([
        { remoteId: a.id, baseBranch: a.defaultBranch },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes, surfaces via get_project, and clears back to null", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);

      expect(payload(await callTool(s.rawToken, "get_project")).description).toBeNull();

      await callTool(s.rawToken, "set_project_description", {
        description: "  Product org — roadmap, specs and cross-team decisions.  ",
      });
      const row = (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0];
      expect(row?.description).toBe("Product org — roadmap, specs and cross-team decisions.");
      expect(payload(await callTool(s.rawToken, "get_project")).description).toBe(
        "Product org — roadmap, specs and cross-team decisions.",
      );

      // Cleared to NULL, not "": absent is a real state — it decides whether
      // the prompt block is injected at all.
      await callTool(s.rawToken, "set_project_description", { description: "" });
      const cleared = (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0];
      expect(cleared?.description).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accepts 333 characters and rejects 334 without changing the description", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      expect(PROJECT_DESCRIPTION_MAX).toBe(333);
      const accepted = "x".repeat(PROJECT_DESCRIPTION_MAX);
      await callTool(s.rawToken, "set_project_description", { description: accepted });
      const saved = (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0];
      expect(saved?.description).toBe(accepted);
      const res = await callTool(s.rawToken, "set_project_description", {
        description: "x".repeat(PROJECT_DESCRIPTION_MAX + 1),
      });
      // Schema validation rejects it — either as a protocol error or a tool
      // error payload; what matters is that nothing was written.
      expect(res.error !== undefined || res.result !== undefined).toBe(true);
      const row = (await db.select().from(projects).where(eq(projects.id, s.projectId)))[0];
      expect(row?.description).toBe(accepted);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("project description injection", () => {
  it("reaches the coordinator, worker and manager prompts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const description = "Product org — owns roadmap and specs; does not own any code repository.";
      await db.update(projects).set({ description }).where(eq(projects.id, s.projectId));

      const coord = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, s.projectId),
      });
      expect(coord).toContain("## Project");
      expect(coord).toContain(description);

      const worker = await buildInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.workerRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, s.projectId),
      });
      expect(worker).toContain("## Project");
      expect(worker).toContain(description);

      // The manager is the agent that routes work — it needs this most.
      const manager = await buildManagerContext(db, {
        projectId: s.projectId,
        creatorId: s.userId,
      });
      expect(manager).toContain(`Description: ${description}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("builds the manager context from manager.md, not the Manager role's prompt additions", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      await db
        .update(roles)
        .set({ systemPrompt: "MANAGER_ADDITIONS_SENTINEL" })
        .where(eq(roles.name, "manager"));
      const manager = await buildManagerContext(db, {
        projectId: s.projectId,
        creatorId: s.userId,
      });
      expect(manager).toContain("You are a manager agent for this project.");
      expect(manager).not.toContain("MANAGER_ADDITIONS_SENTINEL");
      expect(manager).not.toContain("<!-- unc:manager-document-guidance -->");
      expect(manager.split("`create_document` publishes to the Library")).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits the block entirely when unset, so a project that never sets one pays nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const coord = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, s.projectId),
      });
      expect(coord).not.toContain("## Project");
      const manager = await buildManagerContext(db, {
        projectId: s.projectId,
        creatorId: s.userId,
      });
      expect(manager).not.toContain("Description:");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves git context to the coordinator part, even for a repo-backed project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      await db
        .update(projects)
        .set({
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
        })
        .where(eq(projects.id, s.projectId));
      const manager = await buildManagerContext(db, {
        projectId: s.projectId,
        creatorId: s.userId,
      });
      expect(manager).toContain("[project]\nSlug: ");
      expect(manager).not.toMatch(/^(Repo|Branch|Provider): /m);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
