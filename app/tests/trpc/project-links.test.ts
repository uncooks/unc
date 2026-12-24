import { removalPending } from "@/server/engine/agent-data-removal";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { seedTestGitPat } from "../helpers/secrets";
/* eslint-disable @typescript-eslint/no-restricted-types */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as userSignals from "@/server/engine/user-signals";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  memories,
  memoryChangelog,
  memorySeqCounters,
  memoryKinds,
  members,
  projectLinks,
  projects,
  roles,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { errText, okJson } from "@/server/mcp/register-tools";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { scaffoldLinkedChildSurvival } from "../helpers/dev-task";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  attachFixtureRepository,
  buildMcpSession,
  scaffoldTask,
  signUpAndCreateOrganization,
} from "../helpers/fixtures";

interface Result {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type Handler = (input: Record<string, unknown>) => Promise<Result>;

function mockServer() {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { handlers, server };
}

function runTool() {
  return async <T>(_name: string, _input: object, fn: () => Promise<T>) => {
    try {
      const value = await fn();
      if (
        typeof value === "object" &&
        value !== null &&
        (value as { _brand?: string })._brand === "__unc_plain_text__"
      ) {
        return {
          content: [{ type: "text" as const, text: (value as unknown as { text: string }).text }],
        };
      }
      if (
        typeof value === "object" &&
        value !== null &&
        (value as { _brand?: string })._brand === "__unc_with_meta__"
      ) {
        return okJson((value as unknown as { data: never }).data);
      }
      return okJson(value as never);
    } catch (error) {
      return errText(
        error instanceof McpToolError
          ? error.message
          : error instanceof Error
            ? error.message
            : "error",
      );
    }
  };
}

function json(result: Result): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

async function callerFor(db: TestDb, headers: Headers) {
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return appRouter.createCaller(ctx);
}

describe("project link permission grants", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let ownerCaller: ReturnType<typeof appRouter.createCaller>;
  let adminCaller: ReturnType<typeof appRouter.createCaller>;
  let memberCaller: ReturnType<typeof appRouter.createCaller>;
  let outsiderCaller: ReturnType<typeof appRouter.createCaller>;
  let accountId: string;
  let ownerUserId: string;
  let outsiderProjectId: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const auth = await getAuth();
    const owner = await signUpAndCreateOrganization({
      auth,
      email: "project-links-owner@example.com",
      password: "password12345",
      handle: "project-links-owner",
      organizationHandle: "project-links-org",
    });
    accountId = owner.organizationId;
    ownerUserId = owner.userId;
    ownerCaller = await callerFor(db, owner.headers);

    const admin = await signUpAndCreateOrganization({
      auth,
      email: "project-links-admin@example.com",
      password: "password12345",
      handle: "project-links-admin",
      organizationHandle: "project-links-admin-org",
    });
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId: admin.userId,
      role: "admin",
      createdAt: new Date(),
    });
    adminCaller = await callerFor(db, admin.headers);

    const member = await signUpAndCreateOrganization({
      auth,
      email: "project-links-member@example.com",
      password: "password12345",
      handle: "project-links-member",
      organizationHandle: "project-links-member-org",
    });
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId: member.userId,
      role: "member",
      createdAt: new Date(),
    });
    memberCaller = await callerFor(db, member.headers);

    const outsider = await signUpAndCreateOrganization({
      auth,
      email: "project-links-outsider@example.com",
      password: "password12345",
      handle: "project-links-outsider",
      organizationHandle: "project-links-outsider-org",
    });
    outsiderCaller = await callerFor(db, outsider.headers);
    const outsiderProject = await outsiderCaller.projectRemotes.createForAccount({
      accountId: outsider.organizationId,
      slug: "foreign-target",
    });
    outsiderProjectId = outsiderProject.id;
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("owner CRUD is directed and fenced while member, self, and cross-account grants are refused", async () => {
    const source = await ownerCaller.projectRemotes.createForAccount({ accountId, slug: "source" });
    const target = await ownerCaller.projectRemotes.createForAccount({ accountId, slug: "target" });
    const other = await ownerCaller.projectRemotes.createForAccount({ accountId, slug: "other" });
    const sourceId = source.id;
    const targetId = target.id;
    const otherId = other.id;

    await Promise.all([
      ownerCaller.project.addLink({ projectId: sourceId, targetProjectId: targetId }),
      ownerCaller.project.addLink({ projectId: sourceId, targetProjectId: targetId }),
    ]);
    expect(
      await db
        .select()
        .from(projectLinks)
        .where(
          and(
            eq(projectLinks.sourceProjectId, sourceId),
            eq(projectLinks.targetProjectId, targetId),
          ),
        ),
    ).toHaveLength(1);

    const listed = await ownerCaller.project.listLinks({ projectId: sourceId });
    expect(listed.canManage).toBe(true);
    expect(listed.links.map((link) => link.id)).toEqual([targetId]);
    expect(listed.availableTargets.map((project) => project.id)).toEqual([otherId]);
    await expect(ownerCaller.project.listLinks({ projectId: targetId })).resolves.toMatchObject({
      links: [],
    });

    await expect(
      memberCaller.project.addLink({
        projectId: sourceId,
        targetProjectId: otherId,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      ownerCaller.project.addLink({
        projectId: sourceId,
        targetProjectId: sourceId,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      ownerCaller.project.addLink({
        projectId: sourceId,
        targetProjectId: outsiderProjectId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await memberCaller.project.listLinks({ projectId: sourceId })).canManage).toBe(false);

    await expect(
      memberCaller.project.removeLink({
        projectId: sourceId,
        targetProjectId: targetId,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      ownerCaller.project.removeLink({
        projectId: targetId,
        targetProjectId: sourceId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await ownerCaller.project.listLinks({ projectId: sourceId })).links).toHaveLength(1);

    await expect(
      ownerCaller.project.removeLink({
        projectId: sourceId,
        targetProjectId: targetId,
      }),
    ).resolves.toEqual({ ok: true });
    expect((await ownerCaller.project.listLinks({ projectId: sourceId })).links).toEqual([]);
  });

  async function scopedWorkerFor(targetId: string, suffix: string) {
    const s = await scaffoldTask(db, {
      accountId,
      userId: ownerUserId,
      taskNumber: 1,
      taskSlug: `invalidation-${suffix}-${ulid().slice(-5).toLowerCase()}`,
      coordinatorState: "idle",
      workerState: "idle",
    });
    if (!s.worker) throw new Error("expected worker");
    await db.update(roles).set({ scopeProjectId: targetId }).where(eq(roles.id, s.workerRoleId));
    const pin = await defaultProjectRemote(db, { accountId, projectId: targetId });
    if (!pin?.forgeRepoId) throw new Error("Missing execution pin");
    await db
      .update(agents)
      .set({
        worktreePath: "",
        executionProjectId: targetId,
        executionRepo: {
          kind: "git",
          projectId: targetId,
          repoUrl: pin.repoUrl,
          effectiveRepoUrl: pin.repoUrl,
          gitProvider: pin.gitProvider,
          defaultBranch: pin.defaultBranch,
          readOnly: true,
          verifiedOwner: {
            provider: pin.gitProvider,
            forgeOrigin: pin.origin,
            repositoryId: pin.forgeRepoId,
          },
        },
      })
      .where(eq(agents.id, s.worker.id));
    return s;
  }

  async function makeRepoTarget(slug: string) {
    const project = await ownerCaller.projectRemotes.createForAccount({ accountId, slug });
    const first = await attachFixtureRepository(
      db,
      { accountId, projectId: project.id },
      {
        repoUrl: `https://github.com/o/${slug}`,
        forgeRepoId: "42",
        defaultBranch: "main",
      },
    );
    await seedTestGitPat(db, {
      accountId,
      gitProvider: first.gitProvider,
      origin: first.origin,
      projectIds: [project.id],
      repositories: [first],
    });
    return { ...project, first };
  }

  it("an account admin can add, list and remove links without crossing the account fence", async () => {
    const source = must(
      await ownerCaller.projectRemotes.createForAccount({ accountId, slug: "admin-source" }),
      "source",
    );
    const target = must(
      await ownerCaller.projectRemotes.createForAccount({ accountId, slug: "admin-target" }),
      "target",
    );
    const input = { projectId: source.id, targetProjectId: target.id };
    await expect(
      adminCaller.project.addLink({ ...input, targetProjectId: outsiderProjectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Open task views of the source list its links (collab Subtasks groups).
    const published = vi.spyOn(userSignals, "publishProjectChanged");
    try {
      await adminCaller.project.addLink(input);
      expect(published.mock.calls.map(([, projectId]) => projectId)).toEqual([source.id]);
      const listed = await adminCaller.project.listLinks({ projectId: source.id });
      expect(listed.canManage).toBe(true);
      expect(listed.links.map((link) => link.id)).toEqual([target.id]);
      await expect(adminCaller.project.removeLink(input)).resolves.toEqual({ ok: true });
      expect(published.mock.calls.map(([, projectId]) => projectId)).toEqual([
        source.id,
        source.id,
      ]);
    } finally {
      published.mockRestore();
    }
    await expect(ownerCaller.project.listLinks({ projectId: source.id })).resolves.toMatchObject({
      links: [],
    });
  });

  it("preserves an admitted child's read, command and status paths after removing the project grant", async () => {
    const parent = await scaffoldTask(db, { accountId, userId: ownerUserId, withWorker: false });
    const f = await scaffoldLinkedChildSurvival(db, parent);
    await f.expectOwnedReads();
    await f.expectUnrelatedReadWithGrant();
    await ownerCaller.project.removeLink({
      projectId: parent.projectId,
      targetProjectId: f.child.projectId,
    });
    expect(await db.select().from(projectLinks).where(eq(projectLinks.id, f.linkId))).toEqual([]);

    await f.expectOwnedReads();
    await f.expectNoticeAndCommand();
    await f.expectNoUnrelatedOrDeletingProjectAccess();
  });

  it("invalidates a scoped execution when its directed link is revoked", async () => {
    const revoked = await makeRepoTarget(`revoke-${ulid().toLowerCase()}`);
    const revokedTask = await scopedWorkerFor(revoked.id, "revoked");
    await ownerCaller.project.addLink({
      projectId: revokedTask.projectId,
      targetProjectId: revoked.id,
    });
    await ownerCaller.project.removeLink({
      projectId: revokedTask.projectId,
      targetProjectId: revoked.id,
    });
    expect(
      (
        await db
          .select()
          .from(agents)
          .where(eq(agents.id, revokedTask.worker?.id ?? -1))
      )[0],
    ).toMatchObject({ state: "errored" });
  });

  it("keeps the scoped worker live when a different attachment becomes default", async () => {
    const edited = await makeRepoTarget(`edited-${ulid().toLowerCase()}`);
    const scope = { accountId, projectId: edited.id };
    const editedTask = await scopedWorkerFor(edited.id, "edited");
    await ownerCaller.project.addLink({
      projectId: editedTask.projectId,
      targetProjectId: edited.id,
    });
    const alternate = await attachFixtureRepository(db, scope, {
      repoUrl: "https://github.com/o/alternate",
      forgeRepoId: "43",
      defaultBranch: "main",
      name: "alternate",
    });
    const api = ownerCaller.projectRemotes;
    const { version } = await api.get(scope);
    await api.setDefault({ ...scope, version, remoteId: alternate.id });
    await expect(api.get(scope)).resolves.toMatchObject({ defaultRemoteId: alternate.id });
    expect(
      (
        await db
          .select()
          .from(agents)
          .where(eq(agents.id, editedTask.worker?.id ?? -1))
      )[0]?.state,
    ).toBe("idle");
    expect(
      (await ownerCaller.project.listLinks({ projectId: editedTask.projectId })).links.map(
        ({ id }) => id,
      ),
    ).toContain(edited.id);
  });

  it("deletes the linked target while its offline worker's removal remains pending", async () => {
    const target = await makeRepoTarget(`pending-${ulid().toLowerCase()}`);
    const host = await scopedWorkerFor(target.id, "pending");
    const worker = must(host.worker, "host worker");
    const { runtimeId } = await createTestRuntime(db, { accountId });
    await db.update(agents).set({ runtimeId, worktreePath: "/w2" }).where(eq(agents.id, worker.id));
    await ownerCaller.project.addLink({ projectId: host.projectId, targetProjectId: target.id });
    await expect(
      ownerCaller.project.deleteForAccount({ accountId, id: target.id }),
    ).resolves.toEqual({
      status: "deleted",
    });
    expect(await db.select().from(projects).where(eq(projects.id, target.id))).toHaveLength(0);
    expect(await db.select().from(projects).where(eq(projects.id, host.projectId))).toHaveLength(1);
    expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
      state: "errored",
      errorType: "execution_repo_invalidated",
    });
    expect(await removalPending(db, runtimeId, worker.id)).toMatchObject({ scope: "agent" });
  });

  it("removes the target's memory history without deleting its host project", async () => {
    const deleted = await makeRepoTarget(`deleted-${ulid().toLowerCase()}`);
    const deletedTask = await scopedWorkerFor(deleted.id, "deleted");
    await ownerCaller.project.addLink({
      projectId: deletedTask.projectId,
      targetProjectId: deleted.id,
    });
    await db.insert(memoryChangelog).values({
      id: ulid().toLowerCase(),
      projectId: deleted.id,
      seq: 1,
      action: "memory-deleted",
      rationale: "Project deletion cleanup regression",
    });
    await db
      .insert(memorySeqCounters)
      .values({ projectId: deleted.id, nextSeq: 42 })
      .onConflictDoUpdate({ target: memorySeqCounters.projectId, set: { nextSeq: 42 } });
    await expect(
      ownerCaller.project.deleteForAccount({ accountId, id: deleted.id }),
    ).resolves.toEqual({ status: "deleted" });
    expect(
      await db.select().from(memorySeqCounters).where(eq(memorySeqCounters.projectId, deleted.id)),
    ).toHaveLength(0);
    expect(
      await db.select().from(memoryChangelog).where(eq(memoryChangelog.projectId, deleted.id)),
    ).toHaveLength(0);
    expect(
      (
        await db
          .select()
          .from(agents)
          .where(eq(agents.id, deletedTask.worker?.id ?? -1))
      )[0],
    ).toMatchObject({ taskId: deletedTask.taskId });
    expect(await db.select().from(projects).where(eq(projects.id, deleted.id))).toHaveLength(0);
  }, 30_000);

  it("a tRPC grant authorizes explicit memory and kind reads for unscoped and differently scoped host sessions only", async () => {
    const host = await scaffoldTask(db, { accountId, userId: ownerUserId, withWorker: false });
    // No default kinds: the test inserts its own `entity` kind.
    const target = await ownerCaller.projectRemotes.createForAccount({
      accountId,
      slug: "read-target",
      defaultKinds: false,
    });
    const otherScope = await ownerCaller.projectRemotes.createForAccount({
      accountId,
      slug: "other-scope",
    });
    const transitive = await ownerCaller.projectRemotes.createForAccount({
      accountId,
      slug: "transitive-only",
    });
    const targetId = target.id;
    const otherScopeId = otherScope.id;
    const transitiveId = transitive.id;
    const kindId = ulid();
    await db.insert(memoryKinds).values({
      id: kindId,
      projectId: targetId,
      name: "entity",
      description: "target entities",
    });
    await db.insert(memories).values({
      id: ulid(),
      projectId: targetId,
      seq: 99,
      kindId,
      description: "granted target memory",
      content: "target body",
      visibility: MEMORY_VISIBILITY_ALL,
    });

    await ownerCaller.project.addLink({ projectId: host.projectId, targetProjectId: targetId });
    await ownerCaller.project.addLink({ projectId: host.projectId, targetProjectId: otherScopeId });
    // This edge must not become an A→D grant through graph traversal.
    await ownerCaller.project.addLink({ projectId: targetId, targetProjectId: transitiveId });

    for (const scopeProjectId of [null, otherScopeId]) {
      const session = buildMcpSession(host, "coordinator", { scopeProjectId });
      const m = mockServer();
      registerMemoryTools(m.server, db, session, runTool());

      const search = json(
        await must(
          m.handlers.get("memory_search"),
          "memory_search",
        )({
          project: "read-target",
          query: "granted",
          limit: 20,
          skip: 0,
        }),
      );
      expect(search.memories).toEqual([
        expect.objectContaining({ project: "read-target", description: "granted target memory" }),
      ]);
      const kinds = json(
        await must(
          m.handlers.get("list_memory_kinds"),
          "list_memory_kinds",
        )({
          project: "read-target",
        }),
      );
      expect(kinds.kinds).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ project: "read-target", name: "entity" }),
        ]),
      );

      const unavailable = await must(
        m.handlers.get("memory_search"),
        "memory_search",
      )({
        project: "transitive-only",
        limit: 20,
        skip: 0,
      });
      expect(unavailable.isError).toBe(true);
    }

    const reverseSession = buildMcpSession(host, "coordinator", {
      projectId: targetId,
      projectSlug: "read-target",
      scopeProjectId: null,
    });
    const reverse = mockServer();
    registerMemoryTools(reverse.server, db, reverseSession, runTool());
    expect(
      (
        await must(
          reverse.handlers.get("memory_search"),
          "memory_search",
        )({
          project: host.projectSlug,
          limit: 20,
          skip: 0,
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await must(
          reverse.handlers.get("memory_search"),
          "memory_search",
        )({
          project: "foreign-target",
          limit: 20,
          skip: 0,
        })
      ).isError,
    ).toBe(true);
  }, 60_000);
});
