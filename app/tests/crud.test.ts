import { sealTestSecret } from "./helpers/secrets";
import { getDb } from "@/server/db/client";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { GLOBAL_READ_ONLY_MEMORY_ERROR } from "@/lib/agent-rules";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  analyticsArchivedAgents,
  analyticsArchivedTasks,
  memoryCalls,
  projects,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "./helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "./helpers/db";
import { signUpAndCreateOrganization } from "./helpers/fixtures";

async function adminCaller() {
  const auth = await getAuth();
  const { headers, organizationId } = await signUpAndCreateOrganization({
    auth,
    email: "admin@example.com",
    password: "password12345",
    handle: "admin",
    organizationHandle: "test-org",
  });
  const ctx = await createTRPCContext(headers);
  return { caller: appRouter.createCaller(ctx), organizationId };
}

describe("CRUD routers", () => {
  it("task.create rejects archived workflow", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "tw",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "C",
          description: "Coordinator",
          systemPrompt: "c",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "W",
          coordinatorRoleId: coord.id,
          roleIds: [],
        }),
        "wf",
      );
      await caller.workflow.delete({ projectId: project.id, id: wf.id });
      await expect(
        caller.task.create({
          projectId: project.id,
          workflowId: wf.id,
          slug: "x",
          title: "x",
          content: "x",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("project + task number increments per project", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-1",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project create",
      );
      const t1 = must(
        await caller.task.create({
          projectId: project.id,
          slug: "first",
          title: "First",
          content: "First",
        }),
        "task 1",
      );
      const t2 = must(
        await caller.task.create({
          projectId: project.id,
          slug: "second",
          title: "Second",
          content: "Second",
        }),
        "task 2",
      );
      // #1–#3 are the project's onboarding Manager tasks.
      expect(t1.number).toBe(4);
      expect(t2.number).toBe(5);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("memory CRUD and auto-increment number", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "mp",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "gitlab",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project",
      );
      const kind = must(
        await caller.memory.createKind({
          projectId: project.id,
          name: "general",
          description: "General memories",
        }),
        "kind",
      );
      await expect(
        caller.memory.createKind({
          projectId: project.id,
          name: "general",
          description: "Duplicate",
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "A memory kind named 'general' already exists in this project.",
      });
      await expect(
        caller.memory.create({
          projectId: project.id,
          description: "forged\nheading",
          kindId: kind.id,
          content: "body",
        }),
      ).rejects.toThrow();
      const m1 = must(
        await caller.memory.create({
          projectId: project.id,
          description: "First note",
          kindId: kind.id,
          content: "hello",
        }),
        "memory 1",
      );
      const m2 = must(
        await caller.memory.create({
          projectId: project.id,
          description: "Second note",
          kindId: kind.id,
          content: "world",
        }),
        "memory 2",
      );
      // project.create seeds unc-kind memories first (hidden from memory.list
      // by default), so user memories start at seq 3.
      expect(m1.seq).toBeGreaterThan(0);
      expect(m2.seq).toBe(m1.seq + 1);
      expect(m1.readOnly).toBe(false);
      expect(m2.readOnly).toBe(false);

      const updated = must(
        await caller.memory.update({
          projectId: project.id,
          id: m1.id,
          description: "First note (edited)",
        }),
        "updated",
      );
      expect(updated.description).toBe("First note (edited)");
      await expect(
        caller.memory.update({
          projectId: project.id,
          id: m2.id,
          description: "forged\rheading",
        }),
      ).rejects.toThrow();

      await caller.memory.delete({ projectId: project.id, id: m1.id });
      const remaining = await caller.memory.list({ projectId: project.id });
      expect(remaining.items).toHaveLength(1);
      expect(remaining.total).toBe(1);
      expect(remaining.items[0]?.seq).toBe(m2.seq);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("memory list with kind filter", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "glob",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
          defaultKinds: false,
        }),
        "project",
      );
      const backendKind = must(
        await caller.memory.createKind({
          projectId: project.id,
          name: "backend",
          description: "Backend",
        }),
        "backend kind",
      );
      const uiKind = must(
        await caller.memory.createKind({ projectId: project.id, name: "ui", description: "UI" }),
        "ui kind",
      );
      await caller.memory.create({
        projectId: project.id,
        description: "backend A",
        kindId: backendKind.id,
        content: "1",
      });
      await caller.memory.create({
        projectId: project.id,
        description: "backend B",
        kindId: backendKind.id,
        content: "2",
      });
      await caller.memory.create({
        projectId: project.id,
        description: "frontend",
        kindId: uiKind.id,
        content: "3",
      });
      const listed = await caller.memory.list({ projectId: project.id, kindId: backendKind.id });
      expect(listed.items.map((m) => m.description).sort()).toEqual(["backend A", "backend B"]);
      const kindList = await caller.memory.kinds({ projectId: project.id });
      // project.create seeds the reserved `unc` kind in addition to any
      // user-created kinds.
      expect(kindList.map((k) => k.name).sort()).toEqual(["backend", "ui", "unc"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("global readOnly memory authoring redirects to Rules", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "enf",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project",
      );
      const kind = must(
        await caller.memory.createKind({
          projectId: project.id,
          name: "core",
          description: "Core",
        }),
        "core kind",
      );
      await expect(
        caller.memory.create({
          projectId: project.id,
          description: "readonly mem",
          kindId: kind.id,
          content: "always in prompt",
          readOnly: true,
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: GLOBAL_READ_ONLY_MEMORY_ERROR,
      });

      const m2 = must(
        await caller.memory.create({
          projectId: project.id,
          description: "normal mem",
          kindId: kind.id,
          content: "discoverable only",
        }),
        "normal memory",
      );
      expect(m2.readOnly).toBe(false);

      await expect(
        caller.memory.update({ projectId: project.id, id: m2.id, readOnly: true }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: GLOBAL_READ_ONLY_MEMORY_ERROR,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("memory and role writes check the normalized text they store", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "nd",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project",
      );
      const kind = must(
        await caller.memory.createKind({
          projectId: project.id,
          name: "general",
          description: "G",
        }),
        "kind",
      );
      // `&#34;` closes the quoted label once normalizeMarkdown decodes it.
      const broken = '```mermaid\nflowchart TD\n  A["a&#34;b"] --> B\n```';
      const refused = (field: string) => ({
        code: "BAD_REQUEST",
        message: expect.stringContaining(
          `\`${field}\` has mermaid diagrams that do not parse`,
        ) as string,
      });
      await expect(
        caller.memory.create({
          projectId: project.id,
          description: "Broken",
          kindId: kind.id,
          content: broken,
        }),
      ).rejects.toMatchObject(refused("content"));
      const memory = must(
        await caller.memory.create({
          projectId: project.id,
          description: "Fine",
          kindId: kind.id,
          content: "fine",
        }),
        "memory",
      );
      await expect(
        caller.memory.update({ projectId: project.id, id: memory.id, content: broken }),
      ).rejects.toMatchObject(refused("content"));
      const roleInput = {
        projectId: project.id,
        name: "Worker",
        description: "Worker",
        agent: { type: "claude" as const, model: "sonnet" },
      };
      await expect(
        caller.role.create({ ...roleInput, systemPrompt: broken }),
      ).rejects.toMatchObject(refused("systemPrompt"));
      const role = must(
        await caller.role.create({ ...roleInput, systemPrompt: "You work." }),
        "role",
      );
      await expect(
        caller.role.update({ projectId: project.id, id: role.id, systemPrompt: broken }),
      ).rejects.toMatchObject(refused("systemPrompt"));
      expect((await caller.role.get({ projectId: project.id, id: role.id }))?.systemPrompt).toBe(
        "You work.",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("role and workflow CRUD", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "wf",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
        }),
        "project",
      );
      const coord = must(
        await caller.role.create({
          projectId: project.id,
          name: "Coordinator",
          description: "Coordinator",
          systemPrompt: "You coordinate.",
          agent: { type: "claude", model: "sonnet" },
        }),
        "coord role",
      );
      const worker = must(
        await caller.role.create({
          projectId: project.id,
          name: "Worker",
          description: "Worker",
          systemPrompt: "You work.",
          agent: { type: "claude", model: "sonnet" },
        }),
        "worker role",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "Default",
          coordinatorRoleId: coord.id,
          roleIds: [worker.id],
        }),
        "workflow",
      );
      const fetched = await caller.workflow.get({ projectId: project.id, id: wf.id });
      expect(fetched?.roleIds).toContain(worker.id);
      await caller.workflow.delete({ projectId: project.id, id: wf.id });
      const wfAfter = await caller.workflow.get({ projectId: project.id, id: wf.id });
      expect(wfAfter?.deletedAt).toBeInstanceOf(Date);
      await caller.role.delete({ projectId: project.id, id: worker.id });
      await caller.role.delete({ projectId: project.id, id: coord.id });
      const coordAfter = await caller.role.get({ projectId: project.id, id: coord.id });
      expect(coordAfter?.deletedAt).toBeInstanceOf(Date);
      await caller.project.deleteForAccount({ accountId: organizationId, id: project.id });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("project.deleteForAccount succeeds with live agent + workflow_roles (cascade order)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller();
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-cascade",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), organizationId, "tok"),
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
          agent: { type: "claude", model: "sonnet" },
        }),
        "worker",
      );
      const wf = must(
        await caller.workflow.create({
          projectId: project.id,
          name: "W",
          coordinatorRoleId: coord.id,
          roleIds: [worker.id],
        }),
        "workflow",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          workflowId: wf.id,
          slug: "t1",
          title: "t1",
          content: "x",
        }),
        "task",
      );
      // Agent.role_id RESTRICTs roles; workflow_roles.role_id RESTRICTs roles.
      // If the project DELETE cascades roles before tasks/workflows, PG fires
      // RESTRICT. The handler must pre-delete tasks/workflows first.
      await db.insert(agents).values({
        taskId: task.id,
        runtimeId: null,
        roleId: coord.id,
        state: "working",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/w",
        branchName: "b",
        wireName: "coord",
        instanceIndex: 1,
      });
      // Retained-task analytics tombstones disappear with their project.
      await db
        .insert(analyticsArchivedTasks)
        .values({ taskId: "retained-task", projectId: project.id, createdBy: null });
      await db.insert(analyticsArchivedAgents).values({
        agentId: -1,
        taskId: "retained-task",
        createdAt: new Date(),
        tokenUsage: {},
      });
      await db.insert(memoryCalls).values({
        eventId: "retained-event",
        projectId: project.id,
        taskId: "retained-task",
        tool: "get_memory",
        createdAt: new Date(),
      });
      await caller.project.deleteForAccount({ accountId: organizationId, id: project.id });
      expect(await db.select().from(analyticsArchivedTasks)).toEqual([]);
      expect(await db.select().from(analyticsArchivedAgents)).toEqual([]);
      expect(await db.select().from(memoryCalls)).toEqual([]);
      const remaining = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, project.id));
      expect(remaining).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
