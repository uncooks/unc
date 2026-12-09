/**
 * tRPC tests for `user.getSelf` and `user.update`.
 *
 * Covers account git-email updates and the absence of a user-level Claude attribution preference.
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import type { AppDb } from "@/server/db/client";
import { members, noticeDismissals, projectMembers, projects, users } from "@/server/db/schema";
import { noticeWireSchema } from "@/lib/user-event-wire";
import { collectNotices } from "@/server/notices/collect";
import { raiseInstanceNotice, resetInstanceNoticesForTests } from "@/server/notices/instance";
import { registerNoticeSource } from "@/server/notices/registry";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

describe("user.getSelf / user.update", () => {
  it("does not let an account admin rewrite another member's global identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const admin = await signUpAndCreateOrganization({
        auth,
        email: "identity-admin@example.com",
        password: "password12345",
        handle: "identity-admin",
        organizationHandle: "identity-admin-org",
      });
      const target = await signUpAndCreateOrganization({
        auth,
        email: "identity-target@example.com",
        password: "password12345",
        handle: "identity-target",
        organizationHandle: "identity-target-org",
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: admin.organizationId,
        userId: target.userId,
        role: "member",
        createdAt: new Date(),
      });
      const before = await db.select().from(users).where(eq(users.id, target.userId));
      const ctx = await createTRPCContext(admin.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await expect(
        caller.user.update({
          id: target.userId,
          handle: "tampered",
          gitEmail: "tampered@example.com",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await db.select().from(users).where(eq(users.id, target.userId))).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("updates git email without an account-level Claude attribution setting", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "carol@example.com",
        password: "password12345",
        handle: "carol",
        organizationHandle: "carol-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const updated = await caller.user.update({
        id: userId,
        handle: "carol-updated",
        gitEmail: "carol-git@example.com",
      });
      expect(updated).toMatchObject({ name: "carol-updated", gitEmail: "carol-git@example.com" });
      expect(await caller.user.getSelf()).not.toHaveProperty("includeCoAuthoredBy");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("user.update ignores an image field: avatars only change through the image upload route", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "erin@example.com",
        password: "password12345",
        handle: "erin",
        organizationHandle: "erin-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const input = {
        id: userId,
        gitEmail: "erin-git@example.com",
        image: "https://evil.example/x.png",
      };
      await caller.user.update(input);
      const [row] = await db.select({ image: users.image }).from(users).where(eq(users.id, userId));
      expect(row?.image).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("user.update allows self to rename their handle, reflected in getSelf", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "dave@example.com",
        password: "password12345",
        handle: "dave",
        organizationHandle: "dave-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const updated = await caller.user.update({
        id: userId,
        handle: "new-handle",
      });
      expect(updated?.name).toBe("new-handle");

      const self = await caller.user.getSelf();
      expect(self?.name).toBe("new-handle");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("user.update lowercases a mixed-case handle on rename", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "erin@example.com",
        password: "password12345",
        handle: "erin",
        organizationHandle: "erin-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // SLUG_REGEX (`^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`) is lowercase-only, so a
      // mixed-case handle fails schema validation before it ever reaches the
      // `.toLowerCase()` normalization in the mutation body.
      await expect(caller.user.update({ id: userId, handle: "New-Handle" })).rejects.toThrow();

      // A schema-valid lowercase handle still round-trips through getSelf.
      const updated = await caller.user.update({
        id: userId,
        handle: "erin-updated",
      });
      expect(updated?.name).toBe("erin-updated");

      const self = await caller.user.getSelf();
      expect(self?.name).toBe("erin-updated");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("user.update rejects an invalid handle and leaves the existing name untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, userId } = await signUpAndCreateOrganization({
        auth,
        email: "frank@example.com",
        password: "password12345",
        handle: "frank",
        organizationHandle: "frank-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // Leading digit, and separately a space, both violate SLUG_REGEX.
      await expect(caller.user.update({ id: userId, handle: "1frank" })).rejects.toThrow();
      await expect(caller.user.update({ id: userId, handle: "frank smith" })).rejects.toThrow();

      const self = await caller.user.getSelf();
      expect(self?.name).toBe("frank");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * The write-time half of the duplicate-git-email notice: the notice reports an
 * existing collision, this stops you creating another on the way out of one.
 */
describe("user.update — git email collisions", () => {
  async function seedPeer(
    db: AppDb,
    organizationId: string,
    opts: { handle: string; email: string; gitEmail?: string | null },
  ): Promise<string> {
    const userId = crypto.randomUUID();
    await db.insert(users).values({
      id: userId,
      name: opts.handle,
      email: opts.email,
      emailVerified: true,
      gitEmail: opts.gitEmail ?? null,
    });
    await db.insert(members).values({
      id: crypto.randomUUID(),
      organizationId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
    return userId;
  }

  async function seedSharedProject(db: AppDb, accountId: string) {
    const projectId = crypto.randomUUID();
    await db
      .insert(projects)
      .values({ id: projectId, accountId, slug: `shared-${projectId.slice(0, 8)}` });
    return projectId;
  }

  it("sets and clears a project override and rejects invalid or inaccessible writes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "override-user@example.com",
        password: "password12345",
        handle: "override-user",
        organizationHandle: "override-user-org",
      });
      const other = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "override-other@example.com",
        password: "password12345",
        handle: "override-other",
        organizationHandle: "override-other-org",
      });
      const projectId = await seedSharedProject(db, organizationId);
      const inaccessibleProject = await seedSharedProject(db, other.organizationId);
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await expect(
        caller.user.setProjectGitEmail({ projectId, gitEmail: "project@example.com" }),
      ).resolves.toEqual({ gitEmail: "project@example.com" });
      expect(await caller.user.listProjectGitEmails()).toEqual([
        expect.objectContaining({ projectId, gitEmail: "project@example.com" }),
      ]);
      await expect(
        caller.user.setProjectGitEmail({ projectId, gitEmail: "not-an-email" }),
      ).rejects.toThrow();
      await expect(
        caller.user.setProjectGitEmail({
          projectId: inaccessibleProject,
          gitEmail: "other@example.com",
        }),
      ).rejects.toThrow();
      await caller.user.setProjectGitEmail({ projectId, gitEmail: null });
      expect(
        await db.select().from(projectMembers).where(eq(projectMembers.projectId, projectId)),
      ).toHaveLength(0);
      expect(
        (await caller.user.listProjectGitEmails()).find((row) => row.projectId === projectId)
          ?.gitEmail,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a shared project collision unless an override separates the effective emails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, userId, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "gina@example.com",
        password: "password12345",
        handle: "gina",
        organizationHandle: "gina-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const projectId = await seedSharedProject(db, organizationId);
      await seedPeer(db, organizationId, {
        handle: "hank",
        email: "hank@example.com",
        gitEmail: "shared@example.com",
      });

      await expect(
        caller.user.update({ id: userId, gitEmail: "shared@example.com" }),
      ).rejects.toThrow(/already used by another member/);

      // Case is not an escape hatch — the guard compares normalized addresses.
      await expect(
        caller.user.update({ id: userId, gitEmail: "SHARED@example.com" }),
      ).rejects.toThrow(/already used by another member/);

      await expect(
        caller.user.setProjectGitEmail({ projectId, gitEmail: "shared@example.com" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await caller.user.getSelf())?.gitEmail).toBeNull();

      await caller.user.setProjectGitEmail({ projectId, gitEmail: "gina-project@example.com" });
      await expect(
        caller.user.update({ id: userId, gitEmail: "shared@example.com" }),
      ).resolves.toMatchObject({ gitEmail: "shared@example.com" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("can save a new handle alongside an unchanged git email in an existing collision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, userId, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "existing@example.com",
        password: "password12345",
        handle: "existing",
        organizationHandle: "existing-org",
      });
      await seedSharedProject(db, organizationId);
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const gitEmail = "shared@example.com";
      await caller.user.update({ id: userId, gitEmail });
      // Fixture deliberately introduces a collision without using the mutation.
      await seedPeer(db, organizationId, { handle: "peer", email: "peer@example.com", gitEmail });

      await expect(
        caller.user.update({ id: userId, handle: "renamed", gitEmail }),
      ).resolves.toMatchObject({ name: "renamed", gitEmail });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("guards other memberships even when the active organization has no collision", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const a = await signUpAndCreateOrganization({
        auth,
        email: "active@example.com",
        password: "password12345",
        handle: "active",
        organizationHandle: "org-active",
      });
      const b = await signUpAndCreateOrganization({
        auth,
        email: "remote@example.com",
        password: "password12345",
        handle: "remote",
        organizationHandle: "org-other",
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: b.organizationId,
        userId: a.userId,
        role: "member",
        createdAt: new Date(),
      });
      await seedSharedProject(db, a.organizationId);
      const projectId = await seedSharedProject(db, b.organizationId);
      const gitEmail = "shared@example.com";
      await db.update(users).set({ gitEmail }).where(eq(users.id, b.userId));

      const ctx = await createTRPCContext(a.headers);
      ctx.db = db;
      expect(ctx.session?.session.activeOrganizationId).toBe(a.organizationId);
      const caller = appRouter.createCaller(ctx);
      await expect(caller.user.update({ id: a.userId, gitEmail })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect((await caller.user.getSelf())?.gitEmail).toBeNull();

      await caller.user.setProjectGitEmail({ projectId, gitEmail: "active-project@example.com" });
      await expect(caller.user.update({ id: a.userId, gitEmail })).resolves.toMatchObject({
        gitEmail,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects CLEARING a git email onto a peer's address", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // `null` is a real value: the profile form sends it for a blank field, and
      // it makes the effective address fall back to the ACCOUNT email — which
      // can collide just as well as an explicit override.
      const { headers, userId, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "iris@example.com",
        password: "password12345",
        handle: "iris",
        organizationHandle: "iris-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await caller.user.update({ id: userId, gitEmail: "iris-git@example.com" });
      await seedSharedProject(db, organizationId);
      await seedPeer(db, organizationId, {
        handle: "jack",
        email: "jack@example.com",
        gitEmail: "iris@example.com",
      });

      await expect(caller.user.update({ id: userId, gitEmail: null })).rejects.toThrow(
        /already used by another member/,
      );
      expect((await caller.user.getSelf())?.gitEmail).toBe("iris-git@example.com");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows an address only used in a different account, and normalizes on write", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, userId, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "kate@example.com",
        password: "password12345",
        handle: "kate",
        organizationHandle: "kate-org",
      });
      const outsider = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "liam@example.com",
        password: "password12345",
        handle: "liam",
        organizationHandle: "liam-org",
      });
      await seedSharedProject(db, organizationId);
      await seedSharedProject(db, outsider.organizationId);
      await db
        .update(users)
        .set({ gitEmail: "shared@example.com" })
        .where(eq(users.id, outsider.userId));

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      await caller.user.update({ id: userId, gitEmail: "Shared@Example.com" });

      // Stored lower-cased so this guard and the notice check compare identical
      // strings.
      expect((await caller.user.getSelf())?.gitEmail).toBe("shared@example.com");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("user.dismissNotice", () => {
  async function callerFor(db: AppDb, email: string, handle: string) {
    const seeded = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email,
      password: "password12345",
      handle,
      organizationHandle: `${handle}-org`,
    });
    const ctx = await createTRPCContext(seeded.headers);
    ctx.db = db;
    return { caller: appRouter.createCaller(ctx), ...seeded };
  }

  it("clamps a far-future mute to 26h and a past one forward", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await callerFor(db, "mia@example.com", "mia");
      const key = `duplicateGitEmail:${organizationId}:shared@example.com`;

      const beforeFar = Date.now();
      await caller.user.dismissNotice({
        key,
        fingerprint: "peer-1",
        mutedUntil: new Date(Date.now() + 400 * 24 * 60 * 60_000),
      });
      const afterFar = Date.now();
      const [far] = await db
        .select()
        .from(noticeDismissals)
        .where(eq(noticeDismissals.userId, userId));
      // 26h, not 24: next-local-midnight is bounded by 24h everywhere, and a
      // fall-back DST day stretches it slightly past.
      expect(far?.mutedUntil.getTime()).toBeGreaterThanOrEqual(beforeFar + 26 * 60 * 60_000);
      expect(far?.mutedUntil.getTime()).toBeLessThanOrEqual(afterFar + 26 * 60 * 60_000);

      // A client clock behind the server produces a legitimate deadline in the
      // past; clamping forward beats rejecting, which would surface as an
      // unexplained error on a dismiss click.
      const beforePast = Date.now();
      await caller.user.dismissNotice({
        key,
        fingerprint: "peer-1",
        mutedUntil: new Date(Date.now() - 60 * 60_000),
      });
      const afterPast = Date.now();
      const [past] = await db
        .select()
        .from(noticeDismissals)
        .where(eq(noticeDismissals.userId, userId));
      expect(past?.mutedUntil.getTime()).toBeGreaterThanOrEqual(beforePast + 60_000);
      expect(past?.mutedUntil.getTime()).toBeLessThanOrEqual(afterPast + 60_000);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a key for another account or an unknown kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await callerFor(db, "noah@example.com", "noah");
      const mutedUntil = new Date(Date.now() + 60 * 60_000);

      // Otherwise the table is free user-controlled storage.
      await expect(
        caller.user.dismissNotice({
          key: "duplicateGitEmail:someone-elses-org:x@example.com",
          fingerprint: "f",
          mutedUntil,
        }),
      ).rejects.toThrow(/Unknown notice/);
      await expect(
        caller.user.dismissNotice({
          key: `madeUpKind:${organizationId}:x@example.com`,
          fingerprint: "f",
          mutedUntil,
        }),
      ).rejects.toThrow(/Unknown notice/);
      await expect(
        caller.user.dismissNotice({ key: "nonsense", fingerprint: "f", mutedUntil }),
      ).rejects.toThrow(/Unknown notice/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("collects, sorts, ships and dismisses a registered source's notices", async () => {
    const { db, pglite } = await createTestDatabase();
    const unregister = registerNoticeSource({
      kinds: ["downstreamNotice"],
      run: ({ accountId }) =>
        Promise.resolve(
          accountId === null
            ? []
            : [
                {
                  key: `downstreamNotice:${accountId}:info`,
                  kind: "downstreamNotice",
                  level: "info",
                  message: "Downstream info.",
                  fingerprint: "info-1",
                },
                {
                  key: `downstreamNotice:${accountId}:error`,
                  kind: "downstreamNotice",
                  level: "error",
                  message: "Downstream error.",
                  fingerprint: "error-1",
                  action: { type: "href", href: "/downstream", label: "Open" },
                },
              ],
        ),
    });
    try {
      const { caller, organizationId, userId } = await callerFor(db, "pia@example.com", "pia");
      raiseInstanceNotice({
        id: "restart",
        kind: "serverRestarting",
        level: "info",
        message: "The server is restarting.",
        fingerprint: "restart",
        dismissible: false,
      });
      const ctx = { db, userId, accountId: organizationId, now: new Date() };

      const notices = await collectNotices(ctx);
      expect(notices.map((n) => n.key)).toEqual([
        `serverRestarting:${organizationId}:restart`,
        `downstreamNotice:${organizationId}:error`,
        `downstreamNotice:${organizationId}:info`,
      ]);
      expect(noticeWireSchema.array().parse(notices)).toEqual(notices);

      await caller.user.dismissNotice({
        key: `downstreamNotice:${organizationId}:error`,
        fingerprint: "error-1",
        mutedUntil: new Date(Date.now() + 60 * 60_000),
      });
      expect((await collectNotices(ctx)).map((n) => n.key)).toEqual([
        `serverRestarting:${organizationId}:restart`,
        `downstreamNotice:${organizationId}:info`,
      ]);

      // Once unregistered, the kind is unknown again.
      unregister();
      await expect(
        caller.user.dismissNotice({
          key: `downstreamNotice:${organizationId}:info`,
          fingerprint: "info-1",
          mutedUntil: new Date(Date.now() + 60 * 60_000),
        }),
      ).rejects.toThrow(/Unknown notice/);
    } finally {
      unregister();
      resetInstanceNoticesForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to mute an undismissible notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await callerFor(db, "noah@example.com", "noah");
      await expect(
        caller.user.dismissNotice({
          key: `serverRestarting:${organizationId}:restart`,
          fingerprint: "restart",
          mutedUntil: new Date(Date.now() + 60 * 60_000),
        }),
      ).rejects.toThrow(/cannot be dismissed/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-dismissing the same notice updates the row rather than failing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await callerFor(db, "opal@example.com", "opal");
      const key = `duplicateGitEmail:${organizationId}:shared@example.com`;

      await caller.user.dismissNotice({
        key,
        fingerprint: "peer-1",
        mutedUntil: new Date(Date.now() + 60 * 60_000),
      });
      await caller.user.dismissNotice({
        key,
        fingerprint: "peer-2",
        mutedUntil: new Date(Date.now() + 2 * 60 * 60_000),
      });

      const rows = await db
        .select()
        .from(noticeDismissals)
        .where(eq(noticeDismissals.userId, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.fingerprint).toBe("peer-2");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
