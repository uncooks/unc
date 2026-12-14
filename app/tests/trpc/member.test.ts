import * as canvasLocks from "@/server/integrations/slack/canvas-lock";
import { provisionTestAccountKeys, seedAccount, seedRuntimeEnv } from "../helpers/secrets";
import { listProjection } from "@/server/kbs/secrets-store";
import { hashPassword } from "better-auth/crypto";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { credentialAccountIdentity } from "@/server/auth/credential-provider";
import {
  accounts,
  agents,
  canvasSyncRequests,
  credentialAccounts,
  documentBindingWork,
  documentSyncDrains,
  documents,
  integrationOutbox,
  members,
  projects,
  projectLinks,
  runtimes,
  sessions,
  taskChannels,
  tasks,
  taskStates,
  uiMembershipInvalidations,
  users,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { scaffoldLinkedChildSurvival } from "../helpers/dev-task";

const publishRuntimeChangedMock = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishRuntimeChangedToAccounts: publishRuntimeChangedMock,
}));
const invalidateRuntimeSocketMock = vi.hoisted(() =>
  vi.fn<typeof import("@/server/runtime/connection").invalidateRuntimeSocketAuthority>(),
);
vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/runtime/connection")>();
  invalidateRuntimeSocketMock.mockImplementation(original.invalidateRuntimeSocketAuthority);
  return { ...original, invalidateRuntimeSocketAuthority: invalidateRuntimeSocketMock };
});

/** Insert a user + credential row directly (the public sign-up endpoint is closed). */
async function seedSecondUser(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  opts: {
    email: string;
    handle: string;
    password: string;
  },
): Promise<string> {
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    name: opts.handle,
    email: opts.email,
    emailVerified: true,
  });
  await db.insert(credentialAccounts).values({
    id: crypto.randomUUID(),
    ...credentialAccountIdentity(userId),
    userId,
    password: await hashPassword(opts.password),
  });
  return userId;
}

/** Guard-only snapshot: no Canvas lineage or positive withdrawal proof is fabricated. */
async function readRemovalGuardState(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  accountIds: string[],
) {
  const projectIds = db
    .select({ id: projects.id })
    .from(projects)
    .where(inArray(projects.accountId, accountIds));
  const taskIds = db
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.projectId, projectIds));
  const documentIds = db
    .select({ id: documents.id })
    .from(documents)
    .where(inArray(documents.projectId, projectIds));
  return {
    memberships: await db
      .select()
      .from(members)
      .where(inArray(members.organizationId, accountIds))
      .orderBy(members.id),
    runtimes: await db
      .select()
      .from(runtimes)
      .where(inArray(runtimes.accountId, accountIds))
      .orderBy(runtimes.id),
    tasks: await db
      .select()
      .from(tasks)
      .where(inArray(tasks.projectId, projectIds))
      .orderBy(tasks.id),
    taskStates: await db
      .select()
      .from(taskStates)
      .where(inArray(taskStates.taskId, taskIds))
      .orderBy(taskStates.taskId),
    channels: await db
      .select()
      .from(taskChannels)
      .where(inArray(taskChannels.taskId, taskIds))
      .orderBy(taskChannels.id),
    externalRefs: await db
      .select()
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(inArray(projects.accountId, accountIds))
      .orderBy(taskChannels.id),
    syncRequests: await db
      .select()
      .from(canvasSyncRequests)
      .where(inArray(canvasSyncRequests.projectId, projectIds))
      .orderBy(canvasSyncRequests.id),
    syncDrains: await db
      .select()
      .from(documentSyncDrains)
      .where(inArray(documentSyncDrains.documentId, documentIds))
      .orderBy(documentSyncDrains.documentId),
    bindingWork: await db
      .select()
      .from(documentBindingWork)
      .where(inArray(documentBindingWork.projectId, projectIds))
      .orderBy(documentBindingWork.id),
    outbox: await db
      .select()
      .from(integrationOutbox)
      .where(inArray(integrationOutbox.accountId, accountIds))
      .orderBy(integrationOutbox.id),
    invalidations: await db
      .select()
      .from(uiMembershipInvalidations)
      .where(inArray(uiMembershipInvalidations.accountId, accountIds))
      .orderBy(uiMembershipInvalidations.membershipId),
  };
}

describe("member router", () => {
  it("list returns rows ordered by role precedence (owner→admin→member) then createdAt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });

      const adminUserId = await seedSecondUser(db, {
        email: "admin@example.com",
        handle: "admin",
        password: "password12345",
      });
      const memberUserId = await seedSecondUser(db, {
        email: "member@example.com",
        handle: "member",
        password: "password12345",
      });

      // Insert in non-precedence order to verify ordering is by CASE not insertion.
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: memberUserId,
        role: "member",
        createdAt: new Date(2026, 0, 1),
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: adminUserId,
        role: "admin",
        createdAt: new Date(2026, 0, 2),
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const list = await caller.member.list({ accountId: organizationId });
      const roles = list.map((m) => m.role);
      // Owner first (the signed-in fixture creates owner), then admin, then member.
      expect(roles).toEqual(["owner", "admin", "member"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("setRole admin gate: plain member is forbidden", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });

      // Plain-member viewer.
      const memberUserId = await seedSecondUser(db, {
        email: "viewer@example.com",
        handle: "viewer",
        password: "password12345",
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: memberUserId,
        role: "member",
        createdAt: new Date(),
      });
      const targetMemberId = crypto.randomUUID();
      const targetUserId = await seedSecondUser(db, {
        email: "target@example.com",
        handle: "target",
        password: "password12345",
      });
      await db.insert(members).values({
        id: targetMemberId,
        organizationId,
        userId: targetUserId,
        role: "member",
        createdAt: new Date(),
      });

      // Build a context as the plain member.
      const memberHeaders = new Headers();
      const signInRes = await auth.api.signInEmail({
        body: { email: "viewer@example.com", password: "password12345" },
        asResponse: true,
      });
      const setCookie = signInRes.headers.get("set-cookie");
      const tokenMatch = setCookie?.match(/better-auth\.session_token=([^;]+)/);
      if (!tokenMatch) throw new Error("missing session token in sign-in response");
      memberHeaders.set("cookie", `better-auth.session_token=${tokenMatch[1] ?? ""}`);

      const ctx = await createTRPCContext(memberHeaders);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.member.setRole({
          accountId: organizationId,
          memberId: targetMemberId,
          role: "admin",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("setRole admin promotes member; rejects owner target", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const {
        headers,
        organizationId,
        userId: ownerId,
      } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });

      const targetMemberId = crypto.randomUUID();
      const targetUserId = await seedSecondUser(db, {
        email: "target@example.com",
        handle: "target",
        password: "password12345",
      });
      await db.insert(members).values({
        id: targetMemberId,
        organizationId,
        userId: targetUserId,
        role: "member",
        createdAt: new Date(),
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const r = await caller.member.setRole({
        accountId: organizationId,
        memberId: targetMemberId,
        role: "admin",
      });
      expect(r.role).toBe("admin");

      // Verify DB state.
      const [row] = await db.select().from(members).where(eq(members.id, targetMemberId));
      expect(row?.role).toBe("admin");

      // Owner target → BAD_REQUEST.
      const ownerMember = await db
        .select()
        .from(members)
        .where(eq(members.userId, ownerId))
        .limit(1);
      const ownerMemberId = ownerMember[0]?.id;
      if (!ownerMemberId) throw new Error("owner member row missing");
      await expect(
        caller.member.setRole({
          accountId: organizationId,
          memberId: ownerMemberId,
          role: "admin",
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: `Member ${ownerMemberId} is the organization owner; the owner's role cannot be changed`,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries removal when the Canvas task set grows after discovery", async () => {
    const { db, pglite } = await createTestDatabase();
    const lockCanvas = canvasLocks.lockCanvasTasksInTransaction;
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "prelock-owner@example.com",
        password: "password12345",
        handle: "prelock-owner",
        organizationHandle: "prelock-org",
      });
      const targetUserId = await seedSecondUser(db, {
        email: "prelock-target@example.com",
        handle: "prelock-target",
        password: "password12345",
      });
      const memberId = crypto.randomUUID();
      await db.insert(members).values({
        id: memberId,
        organizationId: owner.organizationId,
        userId: targetUserId,
        role: "member",
        createdAt: new Date(),
      });
      const a = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        taskSlug: "prelock-a",
        withWorker: false,
      });
      const b = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        taskSlug: "prelock-b",
        withWorker: false,
      });
      const ref = (task: typeof a) => ({
        id: crypto.randomUUID(),
        taskId: task.taskId,
        provider: "slack" as const,
        kind: "dm" as const,
        side: true,
        privacy: "private" as const,
        logicalKey: crypto.randomUUID(),
        coordinates: {},
        ownerUserId: targetUserId,
      });
      const retained = ref(a);
      await db.insert(taskChannels).values(retained);
      let grew = false;
      const prelock = vi
        .spyOn(canvasLocks, "lockCanvasTasksInTransaction")
        .mockImplementation(async (tx, taskIds) => {
          await lockCanvas(tx, taskIds);
          if (!grew) {
            grew = true;
            await tx.insert(taskChannels).values(ref(b));
          }
        });
      const ctx = await createTRPCContext(owner.headers);
      ctx.db = db;
      expect(
        await appRouter
          .createCaller(ctx)
          .member.remove({ accountId: owner.organizationId, memberId }),
      ).toEqual({ removed: true });
      expect(prelock).toHaveBeenCalledTimes(2);
      expect(prelock.mock.calls[1]?.[1]).toEqual([a.taskId]);
      const [closed] = await db.select().from(taskChannels).where(eq(taskChannels.id, retained.id));
      expect(closed?.ownerUserId).toBe(targetUserId);
      expect(closed?.status).toBe("closed");
      expect(closed?.closedAt).toBeInstanceOf(Date);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("remove rejects self and owner; admin removes member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const {
        headers,
        organizationId,
        userId: ownerId,
      } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });

      const memberId = crypto.randomUUID();
      const targetUserId = await seedSecondUser(db, {
        email: "target@example.com",
        handle: "target",
        password: "password12345",
      });
      await db.insert(members).values({
        id: memberId,
        organizationId,
        userId: targetUserId,
        role: "member",
        createdAt: new Date(),
      });
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: organizationId,
        assigneeUserId: targetUserId,
        name: "target runtime",
        apiKeyHash: "0".repeat(64),
        status: "connected",
        activeConnectionId: crypto.randomUUID(),
        activeConnectionSeq: 7,
      });

      await seedRuntimeEnv(db, {
        accountId: organizationId,
        runtimeId,
        env: { LEGACY: "synthetic-migrated-member-env" },
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      publishRuntimeChangedMock.mockReset();
      publishRuntimeChangedMock.mockImplementation(async () => {
        const membershipAtPublish = await db
          .select({ id: members.id })
          .from(members)
          .where(eq(members.id, memberId));
        expect(membershipAtPublish).toHaveLength(0);
      });

      const fixture = await scaffoldTask(db, {
        accountId: organizationId,
        userId: ownerId,
        withWorker: false,
      });
      const foreign = await scaffoldTask(db, { withWorker: false });
      const adminUserId = await seedSecondUser(db, {
        email: "removal-admin@example.com",
        handle: "removal-admin",
        password: "password12345",
      });
      const adminMemberId = crypto.randomUUID();
      await db.insert(members).values({
        id: adminMemberId,
        organizationId,
        userId: adminUserId,
        role: "admin",
        createdAt: new Date(),
      });
      const adminSignIn = await auth.api.signInEmail({
        body: { email: "removal-admin@example.com", password: "password12345" },
        asResponse: true,
      });
      const adminToken = adminSignIn.headers
        .get("set-cookie")
        ?.match(/better-auth\.session_token=([^;]+)/)?.[1];
      if (!adminToken) throw new Error("missing admin session token");
      const adminCtx = await createTRPCContext(
        new Headers({ cookie: `better-auth.session_token=${adminToken}` }),
      );
      adminCtx.db = db;
      const admin = appRouter.createCaller(adminCtx);
      const accountIds = [organizationId, foreign.accountId];
      const beforeRefusals = await readRemovalGuardState(db, accountIds);
      expect(beforeRefusals.tasks.some((task) => task.id === fixture.taskId)).toBe(true);
      expect(beforeRefusals.runtimes).toHaveLength(1);
      expect(beforeRefusals).toMatchObject({
        syncRequests: [],
        syncDrains: [],
        bindingWork: [],
        outbox: [],
        invalidations: [],
      });

      // Self removal forbidden.
      const ownerMember = await db
        .select()
        .from(members)
        .where(eq(members.userId, ownerId))
        .limit(1);
      const ownerMemberId = ownerMember[0]?.id;
      if (!ownerMemberId) throw new Error("owner member row missing");
      await expect(
        caller.member.remove({ accountId: organizationId, memberId: ownerMemberId }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "You cannot remove yourself from this organization",
      });
      expect(await readRemovalGuardState(db, accountIds)).toEqual(beforeRefusals);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();

      await expect(
        admin.member.remove({ accountId: organizationId, memberId: adminMemberId }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "You cannot remove yourself from this organization",
      });
      expect(await readRemovalGuardState(db, accountIds)).toEqual(beforeRefusals);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();

      await expect(
        admin.member.remove({ accountId: organizationId, memberId: ownerMemberId }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: `Member ${ownerMemberId} is the organization owner; the owner cannot be removed`,
      });
      expect(await readRemovalGuardState(db, accountIds)).toEqual(beforeRefusals);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();

      const missingMemberId = crypto.randomUUID();
      await expect(
        admin.member.remove({ accountId: organizationId, memberId: missingMemberId }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: `Member ${missingMemberId} not found in this organization`,
      });
      expect(await readRemovalGuardState(db, accountIds)).toEqual(beforeRefusals);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();

      await expect(
        admin.member.remove({ accountId: organizationId, memberId: foreign.membershipId }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: `Member ${foreign.membershipId} not found in this organization`,
      });
      expect(await readRemovalGuardState(db, accountIds)).toEqual(beforeRefusals);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();

      await expect(
        admin.member.remove({ accountId: foreign.accountId, memberId: foreign.membershipId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Not a member of this account" });
      expect(await readRemovalGuardState(db, accountIds)).toEqual(beforeRefusals);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();

      // Remove non-self, non-owner member: success through the actual admin session.
      const r = await admin.member.remove({ accountId: organizationId, memberId });
      expect(r.removed).toBe(true);
      const remaining = await db.select().from(members).where(eq(members.id, memberId));
      expect(remaining).toHaveLength(0);
      expect(
        await db
          .select({
            membershipId: uiMembershipInvalidations.membershipId,
            accountId: uiMembershipInvalidations.accountId,
            userId: uiMembershipInvalidations.userId,
          })
          .from(uiMembershipInvalidations)
          .where(eq(uiMembershipInvalidations.membershipId, memberId)),
      ).toEqual([{ membershipId: memberId, accountId: organizationId, userId: targetUserId }]);
      expect(await db.select().from(runtimes).where(eq(runtimes.id, runtimeId))).toEqual([]);
      expect(await listProjection(db, "runtime", runtimeId)).toEqual([]);
      expect(publishRuntimeChangedMock).toHaveBeenCalledWith(db, [organizationId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("remove moves the removed user's session off the organization to their remaining one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const target = await signUpAndCreateOrganization({
        auth,
        email: "target@example.com",
        password: "password12345",
        handle: "target",
        organizationHandle: "home-org",
      });
      const owner = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });
      const memberId = crypto.randomUUID();
      await db.insert(members).values({
        id: memberId,
        organizationId: owner.organizationId,
        userId: target.userId,
        role: "member",
        createdAt: new Date(),
      });
      await db
        .update(sessions)
        .set({ activeOrganizationId: owner.organizationId })
        .where(eq(sessions.userId, target.userId));
      const ctx = await createTRPCContext(owner.headers);
      ctx.db = db;
      expect(
        await appRouter
          .createCaller(ctx)
          .member.remove({ accountId: owner.organizationId, memberId }),
      ).toEqual({ removed: true });
      expect(
        await db
          .select({ activeOrganizationId: sessions.activeOrganizationId })
          .from(sessions)
          .where(eq(sessions.userId, target.userId)),
      ).toEqual([{ activeOrganizationId: target.organizationId }]);
      expect(
        await db
          .select({ activeOrganizationId: sessions.activeOrganizationId })
          .from(sessions)
          .where(eq(sessions.userId, owner.userId)),
      ).toEqual([{ activeOrganizationId: owner.organizationId }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves an admitted child's read, command and status paths after removing its admitting member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "link-owner@example.com",
        password: "password12345",
        handle: "link-owner",
        organizationHandle: "linked-child-org",
      });
      const userId = await seedSecondUser(db, {
        email: "linked-parent@example.com",
        handle: "linked-parent",
        password: "password12345",
      });
      const memberId = crypto.randomUUID();
      await db.insert(members).values({
        id: memberId,
        organizationId: owner.organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      });
      const parent = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId,
        withWorker: false,
      });
      const f = await scaffoldLinkedChildSurvival(db, parent);
      expect(f.admission.principalUserId).toBe(userId);
      const ctx = await createTRPCContext(owner.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await caller.member.remove({ accountId: owner.organizationId, memberId });
      expect(await db.select().from(members).where(eq(members.id, memberId))).toEqual([]);
      expect(
        await db.select().from(projectLinks).where(eq(projectLinks.id, f.linkId)),
      ).toHaveLength(1);
      await f.expectOwnedReads();
      await f.expectNoticeAndCommand();
      await f.expectUnrelatedReadWithGrant();

      // With the remaining project-wide grant removed, only the owned child is readable.
      await caller.project.removeLink({
        projectId: parent.projectId,
        targetProjectId: f.child.projectId,
      });
      await f.expectOwnedReads();
      await f.expectNoUnrelatedOrDeletingProjectAccess();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("remove deletes the target’s Dedicated runtime only in the removing account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });
      const otherAccountId = crypto.randomUUID();
      await db
        .insert(accounts)
        .values({ id: otherAccountId, slug: "other-acme", createdAt: new Date() });
      await provisionTestAccountKeys(db, otherAccountId);
      const targetUserId = await seedSecondUser(db, {
        email: "target@example.com",
        handle: "target",
        password: "password12345",
      });
      const memberId = crypto.randomUUID();
      await db.insert(members).values([
        {
          id: memberId,
          organizationId,
          userId: targetUserId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: crypto.randomUUID(),
          organizationId: otherAccountId,
          userId: targetUserId,
          role: "member",
          createdAt: new Date(),
        },
      ]);
      const pinned = async (accountId: string, seq: number) => {
        const id = crypto.randomUUID();
        const connectionId = crypto.randomUUID();
        await db.insert(runtimes).values({
          id,
          accountId: accountId,
          assigneeUserId: targetUserId,
          name: `runtime ${accountId}`,
          apiKeyHash: "0".repeat(64),
          status: "connected",
          activeConnectionId: connectionId,
          activeConnectionSeq: seq,
        });
        await seedRuntimeEnv(db, { accountId, runtimeId: id, env: { TOKEN: `token-${id}` } });
        return { id, connectionId, seq };
      };
      const ra = await pinned(organizationId, 4);
      const rb = await pinned(otherAccountId, 9);
      const rbSecretsBefore = await listProjection(db, "runtime", rb.id);
      expect(rbSecretsBefore).not.toEqual([]);
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      publishRuntimeChangedMock.mockReset();
      invalidateRuntimeSocketMock.mockClear();

      await appRouter.createCaller(ctx).member.remove({ accountId: organizationId, memberId });

      const state = async (id: string) =>
        (
          await db
            .select({
              status: runtimes.status,
              activeConnectionId: runtimes.activeConnectionId,
              activeConnectionSeq: runtimes.activeConnectionSeq,
            })
            .from(runtimes)
            .where(eq(runtimes.id, id))
        )[0];
      expect(await state(ra.id)).toBeUndefined();
      expect(await listProjection(db, "runtime", ra.id)).toEqual([]);
      expect(await state(rb.id)).toEqual({
        status: "connected",
        activeConnectionId: rb.connectionId,
        activeConnectionSeq: rb.seq,
      });
      expect(await listProjection(db, "runtime", rb.id)).toEqual(rbSecretsBefore);
      expect(invalidateRuntimeSocketMock.mock.calls).toEqual([
        [ra.id, ra.connectionId, ra.seq, "runtime removed"],
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("the former assignee cannot list agents for the retired Dedicated runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "listing-owner@example.com",
        password: "password12345",
        handle: "listing-owner",
        organizationHandle: "listing-b",
      });
      const targetUserId = await seedSecondUser(db, {
        email: "listing-target@example.com",
        handle: "listing-target",
        password: "password12345",
      });
      const targetMemberId = crypto.randomUUID();
      const otherAccount = await seedAccount(db, { slug: "listing-a" });
      await db.insert(members).values([
        {
          id: targetMemberId,
          organizationId,
          userId: targetUserId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: crypto.randomUUID(),
          organizationId: otherAccount.id,
          userId: targetUserId,
          role: "member",
          createdAt: new Date(),
        },
      ]);
      const runtimeId = crypto.randomUUID();
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: organizationId,
        assigneeUserId: targetUserId,
        name: "listing runtime",
        apiKeyHash: "2".repeat(64),
        status: "connected",
        activeConnectionId: crypto.randomUUID(),
        activeConnectionSeq: 5,
      });
      const fixture = await scaffoldTask(db, {
        accountId: organizationId,
        userId: targetUserId,
        withWorker: false,
      });
      await db
        .update(agents)
        .set({ runtimeId, pid: 77 })
        .where(eq(agents.id, fixture.coordinator.id));

      const signIn = await auth.api.signInEmail({
        body: { email: "listing-target@example.com", password: "password12345" },
        asResponse: true,
      });
      const token = signIn.headers
        .get("set-cookie")
        ?.match(/better-auth\.session_token=([^;]+)/)?.[1];
      if (!token) throw new Error("missing target session token");
      const targetCtx = await createTRPCContext(
        new Headers({ cookie: `better-auth.session_token=${token}` }),
      );
      targetCtx.db = db;
      const target = appRouter.createCaller(targetCtx);
      expect((await target.runtime.listAgents({ runtimeId })).map((row) => row.taskId)).toEqual([
        fixture.taskId,
      ]);

      const ownerCtx = await createTRPCContext(headers);
      ownerCtx.db = db;
      await appRouter
        .createCaller(ownerCtx)
        .member.remove({ accountId: organizationId, memberId: targetMemberId });

      await expect(target.runtime.listAgents({ runtimeId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("remove forbids plain member callers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });

      // Plain member viewer.
      const viewerUserId = await seedSecondUser(db, {
        email: "viewer@example.com",
        handle: "viewer",
        password: "password12345",
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId,
        userId: viewerUserId,
        role: "member",
        createdAt: new Date(),
      });

      // Another member, target.
      const targetMemberId = crypto.randomUUID();
      const targetUserId = await seedSecondUser(db, {
        email: "target@example.com",
        handle: "target",
        password: "password12345",
      });
      await db.insert(members).values({
        id: targetMemberId,
        organizationId,
        userId: targetUserId,
        role: "member",
        createdAt: new Date(),
      });

      const memberHeaders = new Headers();
      const signInRes = await auth.api.signInEmail({
        body: { email: "viewer@example.com", password: "password12345" },
        asResponse: true,
      });
      const setCookie = signInRes.headers.get("set-cookie");
      const tokenMatch = setCookie?.match(/better-auth\.session_token=([^;]+)/);
      if (!tokenMatch) throw new Error("missing session token");
      memberHeaders.set("cookie", `better-auth.session_token=${tokenMatch[1] ?? ""}`);

      const ctx = await createTRPCContext(memberHeaders);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const fixture = await scaffoldTask(db, {
        accountId: organizationId,
        userId: targetUserId,
        withWorker: false,
      });
      await db.insert(runtimes).values({
        id: crypto.randomUUID(),
        accountId: organizationId,
        assigneeUserId: targetUserId,
        name: "guarded target runtime",
        apiKeyHash: "1".repeat(64),
        status: "connected",
        activeConnectionId: crypto.randomUUID(),
        activeConnectionSeq: 3,
      });
      publishRuntimeChangedMock.mockReset();
      const beforeRefusal = await readRemovalGuardState(db, [organizationId]);
      expect(beforeRefusal.memberships.some((member) => member.id === targetMemberId)).toBe(true);
      expect(beforeRefusal.tasks.some((task) => task.id === fixture.taskId)).toBe(true);
      expect(beforeRefusal.runtimes).toHaveLength(1);
      expect(beforeRefusal).toMatchObject({
        syncRequests: [],
        syncDrains: [],
        bindingWork: [],
        outbox: [],
        invalidations: [],
      });
      await expect(
        caller.member.remove({ accountId: organizationId, memberId: targetMemberId }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: `Admin role required in organization ${organizationId}; you are member`,
      });
      expect(await readRemovalGuardState(db, [organizationId])).toEqual(beforeRefusal);
      expect(publishRuntimeChangedMock).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
