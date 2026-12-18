import { storeTestBlob } from "../helpers/upload-storage";
import { uploads } from "@/server/db/schema";
import { formatTaskRef } from "@/lib/unc-ref";
import { activeTaskAttachmentSql } from "@/server/db/task-attachment-rows";

import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { resolveTaskState } from "@/server/task-state/resolve";

import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { sealTestSecret } from "../helpers/secrets";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/** Manager creation from a brief, ordinary Go, onboarding pre-creation and PAT-host refusal. */
/* eslint-disable @typescript-eslint/restrict-loop-expressions */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq, ne, notInArray } from "drizzle-orm";
import type { TestDb } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import { RESERVED_DOCUMENT_KINDS } from "@/lib/document-markdown";
import {
  agents,
  documentKinds,
  events,
  memoryKinds,
  pendingAgentInputs,
  projects,
  roles,
  taskAttachments,
  taskEffects,
  workflows,
  tasks,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

vi.mock("@/server/git/validate-project-credentials", async (original) => ({
  ...(await original<typeof import("@/server/git/validate-project-credentials")>()),
  validateProjectGitCredentials: vi.fn(() =>
    Promise.resolve({
      repoId: "test-repo",
      login: "test",
      email: null,
    }),
  ),
  checkBranchExists: vi.fn(() => Promise.resolve({ exists: true })),
}));

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockResolvedValue({
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "test",
    accepted: true,
  });
});

async function adminCaller(db: TestDb) {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: `a-${Date.now()}@example.com`,
    password: "password12345",
    handle: "admin",
    organizationHandle: `org-${Date.now()}`,
  });
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), accountId: organizationId, userId };
}

async function createProject(
  db: TestDb,
  caller: ReturnType<typeof appRouter.createCaller>,
  accountId: string,
) {
  const runtimeId = await seedConnectedRuntime(db, accountId);
  const project = must(
    await caller.project.createForAccount({
      accountId,
      slug: `p-${Date.now()}`,
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(db, accountId, "tok"),
    }),
    "project",
  );
  const [persistedProject] = await db.select().from(projects).where(eq(projects.id, project.id));
  const [role] = await db
    .select()
    .from(roles)
    .where(eq(roles.id, persistedProject?.managerRoleId ?? ""));
  return { project, role: must(role, "manager role"), runtimeId };
}

async function seedConnectedRuntime(db: TestDb, accountId: string) {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: accountId,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "sonnet" },
          { efforts: [], id: "opus" },
        ],
      },
    ],
  });
  await connectTestRuntime(db, runtimeId);
  return runtimeId;
}

describe("task.createManager", () => {
  it("refuses ordinary chat to a PAT host without admitting input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId, userId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      const host = await ensureManagerTask(db, { projectId: project.id, userId });
      await expect(
        caller.task.sendCoordinatorInput({
          projectId: project.id,
          taskId: host.id,
          commandId: crypto.randomUUID(),
          text: "Do not deliver",
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, host.id)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, host.id), eq(events.eventType, "UserChat"))),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["code", "other"] as const)(
    "creates two independent %s managers in setup from their briefs and replays the exact receipt",
    async (product) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, accountId, userId } = await adminCaller(db);
        const { project } = await createProject(db, caller, accountId);
        if (product === "other")
          await db
            .update(projects)
            .set({ repoUrl: null, gitProvider: null, defaultBranch: null })
            .where(eq(projects.id, project.id));
        const pat = await ensureManagerTask(db, { projectId: project.id, userId });
        const commandId = crypto.randomUUID();
        const brief = "## Plan the billing rewrite\n\nSplit it into tasks on our workflows.";
        const first = await caller.task.createManager({ projectId: project.id, commandId, brief });
        const second = await caller.task.createManager({
          projectId: project.id,
          commandId: crypto.randomUUID(),
          brief: "Another conversation",
        });
        expect(new Set([first.taskId, second.taskId, pat.id]).size).toBe(3);
        const [workflow] = await db
          .select()
          .from(workflows)
          .where(and(eq(workflows.projectId, project.id), eq(workflows.isManagerWorkflow, true)));
        expect(workflow).toBeDefined();
        const beforeReplay = await db.select().from(tasks).where(eq(tasks.projectId, project.id));
        const replay = await caller.task.createManager({ projectId: project.id, commandId, brief });
        expect(replay.taskId).toBe(first.taskId);
        expect(first.commandOutcome.replayed).toBe(false);
        expect(replay.commandOutcome.replayed).toBe(true);
        expect(await db.select().from(tasks).where(eq(tasks.projectId, project.id))).toEqual(
          beforeReplay,
        );
        const [firstRow] = await db.select().from(tasks).where(eq(tasks.id, first.taskId));
        expect(firstRow).toMatchObject({
          title: "Plan the billing rewrite",
          content: brief,
          brief: "",
          slug: "plan-the-billing-rewrite-split",
        });
        for (const taskId of [first.taskId, second.taskId]) {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
          expect(task).toMatchObject({
            kind: "manager",
            workflowId: workflow?.id,
            createdBy: userId,
            runtimeId: null,
            requirePlanApproval: false,
            resultRequirement: "optional",
            deliveryCode: product === "code" ? "required" : "not_required",
            executionPolicy: {
              startMode: "direct",
              retention: "conversation",
              planApproval: false,
            },
          });
          expect(await resolveTaskState(db, taskId)).toMatchObject({ phase: "setup" });
          expect(await db.select().from(agents).where(eq(agents.taskId, taskId))).toEqual([]);
          expect(
            await db
              .select()
              .from(events)
              .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserChat"))),
          ).toEqual([]);
          expect(
            await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
          ).toEqual([]);
          expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId))).toEqual(
            [],
          );
        }
        const [host] = await db.select().from(tasks).where(eq(tasks.id, pat.id));
        expect(host?.workflowId).toBeNull();
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("commits a Manager setup citation once across create replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId, userId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      const source = await scaffoldTask(db, { accountId, userId, withWorker: false });
      const input = {
        projectId: project.id,
        commandId: crypto.randomUUID(),
        brief: `Review ${formatTaskRef(source.projectSlug, source.taskNumber)}`,
      };
      const created = await caller.task.createManager(input);
      const replay = await caller.task.createManager(input);
      expect(replay.taskId).toBe(created.taskId);
      expect(
        await db
          .select({
            kind: taskAttachments.kind,
            source: taskAttachments.retentionSourceTaskId,
            setup: taskAttachments.setup,
            independent: taskAttachments.independent,
          })
          .from(taskAttachments)
          .where(
            and(
              eq(taskAttachments.taskId, created.taskId),
              activeTaskAttachmentSql(taskAttachments),
            ),
          ),
      ).toEqual([{ kind: "task", source: source.taskId, setup: true, independent: false }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a changed brief under a reused command id without mutating the creation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      const commandId = crypto.randomUUID();
      const created = await caller.task.createManager({
        projectId: project.id,
        commandId,
        brief: "first request",
      });
      const before = await db.select().from(tasks).where(eq(tasks.projectId, project.id));
      await expect(
        caller.task.createManager({
          projectId: project.id,
          commandId,
          brief: "a different request",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.select().from(tasks).where(eq(tasks.projectId, project.id))).toEqual(before);
      expect(await db.select().from(agents).where(eq(agents.taskId, created.taskId))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a blank brief", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      await expect(
        caller.task.createManager({
          projectId: project.id,
          commandId: crypto.randomUUID(),
          brief: "  \n ",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager brief admission and start", () => {
  it("adopts referenced draft uploads atomically and keeps ownership on replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId, userId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      await db
        .update(projects)
        .set({ repoUrl: null, gitProvider: null, defaultBranch: null })
        .where(eq(projects.id, project.id));
      const draftId = crypto.randomUUID(),
        uploadId = crypto.randomUUID();
      await db.insert(uploads).values({
        id: uploadId,
        projectId: project.id,
        draftId,
        uploadedBy: userId,
        blobId: await storeTestBlob(db),
        filename: "attachment.txt",
        sizeBytes: 1,
        mimeType: "text/plain",
        createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      });
      const before = await db.select().from(tasks).where(eq(tasks.projectId, project.id));
      await expect(
        caller.task.createManager({
          projectId: project.id,
          commandId: crypto.randomUUID(),
          draftId,
          brief: `[attachment](upload://${uploadId}) unc://${project.slug}/document/2147483647`,
        }),
      ).rejects.toThrow();
      expect(await db.select().from(tasks).where(eq(tasks.projectId, project.id))).toEqual(before);
      expect((await db.select().from(uploads).where(eq(uploads.id, uploadId)))[0]).toMatchObject({
        taskId: null,
        draftId,
      });
      const input = {
        projectId: project.id,
        commandId: crypto.randomUUID(),
        draftId,
        brief: `Review [attachment](upload://${uploadId})`,
      };
      const created = await deferredPostCommitWork.run([], () => caller.task.createManager(input));
      expect((await db.select().from(uploads).where(eq(uploads.id, uploadId)))[0]).toMatchObject({
        taskId: created.taskId,
        draftId: null,
      });
      const replay = await caller.task.createManager(input);
      expect(replay.taskId).toBe(created.taskId);
      expect(replay.commandOutcome.replayed).toBe(true);
      expect((await db.select().from(uploads).where(eq(uploads.id, uploadId)))[0]).toMatchObject({
        taskId: created.taskId,
        draftId: null,
      });
      await expect(
        caller.task.createManager({ ...input, draftId: crypto.randomUUID() }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts through the ordinary Go with the brief already in content, and chat never retitles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, runtimeId } = await createProject(db, caller, accountId);
      await db
        .update(projects)
        .set({ repoUrl: null, gitProvider: null, defaultBranch: null })
        .where(eq(projects.id, project.id));
      const brief = "Propose a release checklist";
      const created = await caller.task.createManager({
        projectId: project.id,
        commandId: crypto.randomUUID(),
        brief,
      });
      const startCommand = crypto.randomUUID();
      const start = () =>
        deferredPostCommitWork.run([], () =>
          caller.task.startTask({
            projectId: project.id,
            taskId: created.taskId,
            adapterType: "claude",
            model: "opus",
            runtimeId,
            action: { kind: "start_task", ownerKind: "task", ownerId: null },
            commandId: startCommand,
          }),
        );
      await start();
      const [task] = await db.select().from(tasks).where(eq(tasks.id, created.taskId));
      expect(task).toMatchObject({ title: brief, content: brief, runtimeId });
      expect(await resolveTaskState(db, created.taskId)).toMatchObject({
        phase: "execute",
        cycle: 1,
      });
      const owners = await db.select().from(agents).where(eq(agents.taskId, created.taskId));
      expect(owners).toHaveLength(1);
      expect(owners[0]).toMatchObject({ wireName: "coordinator", runtimeId });
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, created.taskId));
      expect(pending.filter((input) => input.kind === "task_assignment")).toHaveLength(1);
      expect(pending.filter((input) => input.kind === "user_chat")).toEqual([]);
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, created.taskId));
      expect(effects.filter((effect) => effect.effectKind === "runtime_spawn")).toHaveLength(1);
      // A lost response retried with the same command replays the start.
      await start();
      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, created.taskId)),
      ).toEqual(effects);
      await deferredPostCommitWork.run([], () =>
        caller.task.sendCoordinatorInput({
          projectId: project.id,
          taskId: created.taskId,
          commandId: crypto.randomUUID(),
          text: "first human chat",
        }),
      );
      const [after] = await db.select().from(tasks).where(eq(tasks.id, created.taskId));
      expect(after?.title).toBe(brief);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("onboarding Manager tasks", () => {
  it("pre-creates three setup-phase managers owned by the creator, listed by managerHome", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId, userId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      const onboarding = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, project.id), eq(tasks.kind, "manager")))
        .orderBy(tasks.number);
      expect(onboarding.map((task) => [task.title, task.content, task.creationCommandId])).toEqual([
        [
          "Propose initial memory kinds and document kinds for this project",
          "Propose initial memory kinds and document kinds for this project",
          "onboarding:kinds",
        ],
        [
          "Seed the project's initial memories",
          "Seed the project's initial memories",
          "onboarding:memories",
        ],
        [
          "Propose initial roles and workflows for this project",
          "Propose initial roles and workflows for this project",
          "onboarding:workflows",
        ],
      ]);
      for (const task of onboarding) {
        expect(task).toMatchObject({
          createdBy: userId,
          runtimeId: null,
          deliveryCode: "required",
        });
        expect(await resolveTaskState(db, task.id)).toMatchObject({ phase: "setup" });
        expect(await db.select().from(agents).where(eq(agents.taskId, task.id))).toEqual([]);
      }
      const ordinary = await caller.task.createManager({
        projectId: project.id,
        commandId: crypto.randomUUID(),
        brief: "Not onboarding",
      });
      const home = await caller.project.managerHome({ projectId: project.id });
      expect(home.onboardingTaskIds).toEqual(onboarding.map((task) => task.id));
      expect(home.onboardingTaskIds).not.toContain(ordinary.taskId);
      expect(home.coordinatorAgent).toEqual(
        (await db.select().from(roles).where(eq(roles.projectId, project.id)))[0]?.agent,
      );
      expect(home.steps.tasks).toBe(false);
      expect(home.steps.workflows).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives setup steps from project data and honours the Manager workflow's agent override", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project, role } = await createProject(db, caller, accountId);
      // Start from no project-type kinds, so each step flips on its own row.
      await db
        .delete(memoryKinds)
        .where(and(eq(memoryKinds.projectId, project.id), ne(memoryKinds.name, "unc")));
      await db.delete(documentKinds).where(
        and(
          eq(documentKinds.projectId, project.id),
          notInArray(
            documentKinds.name,
            RESERVED_DOCUMENT_KINDS.map((reserved) => reserved.name),
          ),
        ),
      );
      expect((await caller.project.managerHome({ projectId: project.id })).steps).toEqual({
        kinds: false,
        memories: false,
        workflows: false,
        tasks: false,
      });
      const kind = await caller.memory.createKind({
        projectId: project.id,
        name: "arch",
        description: "Architecture",
      });
      // A memory kind alone is half of the kinds step.
      expect((await caller.project.managerHome({ projectId: project.id })).steps.kinds).toBe(false);
      await db.insert(documentKinds).values({
        id: crypto.randomUUID(),
        projectId: project.id,
        name: "spec",
        description: "Specs",
      });
      await caller.memory.create({
        projectId: project.id,
        kindId: must(kind, "kind").id,
        description: "A memory",
        content: "Body",
      });
      await db
        .update(workflows)
        .set({ agentOverrides: { [role.id]: { type: "claude", model: "opus" } } })
        .where(and(eq(workflows.projectId, project.id), eq(workflows.isManagerWorkflow, true)));
      const after = await caller.project.managerHome({ projectId: project.id });
      expect(after.steps).toMatchObject({ kinds: true, memories: true });
      expect(after.coordinatorAgent).toEqual({ type: "claude", model: "opus" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates a memory-off project without memory onboarding, and its kinds step needs only a document kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const repoLess = must(
        await caller.project.createForAccount({
          accountId,
          slug: `scratch-${Date.now()}`,
          memoryEnabled: false,
          defaultKinds: false,
        }),
        "repo-less project",
      );
      const onboarding = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.projectId, repoLess.id), eq(tasks.kind, "manager")))
        .orderBy(tasks.number);
      expect(onboarding.map((task) => [task.content, task.creationCommandId])).toEqual([
        ["Propose initial document kinds for this project", "onboarding:kinds"],
        ["Propose initial roles and workflows for this project", "onboarding:workflows"],
      ]);
      const home = await caller.project.managerHome({ projectId: repoLess.id });
      expect(home.memoryEnabled).toBe(false);
      expect(home.onboardingTaskIds).toEqual(onboarding.map((task) => task.id));
      expect(home.steps.kinds).toBe(false);
      await db.insert(documentKinds).values({
        id: crypto.randomUUID(),
        projectId: repoLess.id,
        name: "decision",
        description: "Decisions",
      });
      expect((await caller.project.managerHome({ projectId: repoLess.id })).steps.kinds).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves existing onboarding tasks alone when memory is switched off later", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, accountId } = await adminCaller(db);
      const { project } = await createProject(db, caller, accountId);
      const before = await caller.project.managerHome({ projectId: project.id });
      expect(before.memoryEnabled).toBe(true);
      expect(before.onboardingTaskIds).toHaveLength(3);
      // Default code kinds are seeded: memory kinds and document kinds both exist.
      expect(before.steps.kinds).toBe(true);
      await db
        .delete(memoryKinds)
        .where(and(eq(memoryKinds.projectId, project.id), ne(memoryKinds.name, "unc")));
      expect((await caller.project.managerHome({ projectId: project.id })).steps.kinds).toBe(false);

      await caller.project.update({ id: project.id, memoryEnabled: false });
      const after = await caller.project.managerHome({ projectId: project.id });
      expect(after.memoryEnabled).toBe(false);
      expect(after.onboardingTaskIds).toEqual(before.onboardingTaskIds);
      // With memory off the document kind alone completes the kinds step.
      expect(after.steps.kinds).toBe(true);
      for (const id of before.onboardingTaskIds)
        expect(await resolveTaskState(db, id)).toMatchObject({ phase: "setup" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
