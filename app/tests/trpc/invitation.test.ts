import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { credentialAccounts, invitations, members, users } from "@/server/db/schema";
import { credentialAccountIdentity } from "@/server/auth/credential-provider";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { TRPCError } from "@trpc/server";

describe("invitation", () => {
  async function seedUser(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    opts: {
      email: string;
      handle: string;
      password?: string;
    },
  ): Promise<string> {
    const userId = crypto.randomUUID();
    await db.insert(users).values({
      id: userId,
      name: opts.handle,
      email: opts.email,
      emailVerified: true,
    });
    if (opts.password) {
      await db.insert(credentialAccounts).values({
        id: crypto.randomUUID(),
        ...credentialAccountIdentity(userId),
        userId,
        password: await hashPassword(opts.password),
      });
    }
    return userId;
  }

  async function callerForUser(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    email: string,
    password: string,
  ): Promise<ReturnType<typeof appRouter.createCaller>> {
    const auth = await getAuth();
    const signInRes = await auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
    });
    if (!signInRes.ok) throw new Error(`sign-in failed: ${String(signInRes.status)}`);
    const setCookie = signInRes.headers.get("set-cookie");
    const tokenMatch = setCookie?.match(/better-auth\.session_token=([^;]+)/);
    if (!tokenMatch) throw new Error("missing session token");
    const headers = new Headers();
    headers.set("cookie", `better-auth.session_token=${tokenMatch[1] ?? ""}`);
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    return appRouter.createCaller(ctx);
  }

  describe("invitation router", () => {
    it("create stores literal email; create resolves handle to email; rejects already-member, already-invited, missing handle", async () => {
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
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        // Email path.
        const r1 = await caller.invitation.create({
          accountId: organizationId,
          identifier: "Newperson@Example.com",
          role: "member",
        });
        expect(r1.email).toBe("newperson@example.com");
        expect(r1.role).toBe("member");
        expect(r1.expiresAt.getTime()).toBeGreaterThan(Date.now());

        // Already-invited.
        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "newperson@example.com",
            role: "member",
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          message: "newperson@example.com already has a pending invitation to this organization",
        });

        // Handle path: seed an existing user, invite by handle.
        await seedUser(db, { email: "alice@example.com", handle: "alice" });
        const r2 = await caller.invitation.create({
          accountId: organizationId,
          identifier: "alice",
          role: "admin",
        });
        // The resolved address stays private: stored for delivery, never returned.
        expect(r2).toMatchObject({ email: null, handle: "alice", role: "admin" });
        expect(r1).toMatchObject({ handle: null });
        expect(
          await db
            .select({ email: invitations.email, handle: invitations.handle })
            .from(invitations)
            .where(eq(invitations.id, r2.id)),
        ).toEqual([{ email: "alice@example.com", handle: "alice" }]);
        const listed = await caller.invitation.list({ accountId: organizationId });
        expect(listed.map(({ email, handle }) => ({ email, handle }))).toEqual([
          { email: "newperson@example.com", handle: null },
          { email: null, handle: "alice" },
        ]);
        expect(JSON.stringify(listed)).not.toContain("alice@example.com");

        // Already-member case: seed user that's a member, invite by handle.
        const memberUserId = await seedUser(db, { email: "bob@example.com", handle: "bob" });
        await db.insert(members).values({
          id: crypto.randomUUID(),
          organizationId,
          userId: memberUserId,
          role: "member",
          createdAt: new Date(),
        });
        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "bob",
            role: "member",
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          message: "bob is already a member of this organization",
        });

        // Missing handle.
        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "ghost",
            role: "member",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "No user has the handle ghost" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("create refuses a new allowlisted instance-admin email unless the caller is an instance admin", async () => {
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
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "ops@example.com");
        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "OPS@example.com",
            role: "member",
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: "instance_admin_email" });
        expect(await db.select().from(invitations)).toHaveLength(0);

        // An existing instance admin is no new identity: inviting them is allowed.
        await seedUser(db, { email: "ops@example.com", handle: "ops" });
        const existing = await caller.invitation.create({
          accountId: organizationId,
          identifier: "ops@example.com",
          role: "member",
        });
        expect(existing.email).toBe("ops@example.com");

        vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "owner@example.com,ops2@example.com");
        const byAdmin = await caller.invitation.create({
          accountId: organizationId,
          identifier: "ops2@example.com",
          role: "member",
        });
        expect(byAdmin.email).toBe("ops2@example.com");
      } finally {
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    });

    it("create denied for plain member", async () => {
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

        const viewerUserId = await seedUser(db, {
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

        const caller = await callerForUser(db, "viewer@example.com", "password12345");
        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "newperson@example.com",
            role: "member",
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("list returns only pending invitations", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers, organizationId, userId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        // Pending.
        await db.insert(invitations).values({
          id: crypto.randomUUID(),
          organizationId,
          email: "p1@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: userId,
          createdAt: new Date(),
        });
        // Accepted.
        await db.insert(invitations).values({
          id: crypto.randomUUID(),
          organizationId,
          email: "p2@example.com",
          role: "member",
          status: "accepted",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: userId,
          createdAt: new Date(),
        });
        // Revoked.
        await db.insert(invitations).values({
          id: crypto.randomUUID(),
          organizationId,
          email: "p3@example.com",
          role: "member",
          status: "revoked",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: userId,
          createdAt: new Date(),
        });

        // Pending but past its expiry.
        await db.insert(invitations).values({
          id: crypto.randomUUID(),
          organizationId,
          email: "p4@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() - 1000),
          inviterId: userId,
          createdAt: new Date(),
        });

        const list = await caller.invitation.list({ accountId: organizationId });
        expect(list.map((i) => i.email).sort()).toEqual(["p1@example.com"]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("list returns the redeem token to admins and owners only", async () => {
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
        const ownerCtx = await createTRPCContext(headers);
        ownerCtx.db = db;
        const owner = appRouter.createCaller(ownerCtx);
        const invite = await owner.invitation.create({
          accountId: organizationId,
          identifier: "victim@corp.com",
          role: "admin",
        });

        const callerWithRole = async (role: "member" | "admin") => {
          const email = `${role}@example.com`;
          const userId = await seedUser(db, { email, handle: role, password: "password12345" });
          await db.insert(members).values({
            id: crypto.randomUUID(),
            organizationId,
            userId,
            role,
            createdAt: new Date(),
          });
          return callerForUser(db, email, "password12345");
        };
        const member = await callerWithRole("member");
        const admin = await callerWithRole("admin");

        const memberList = await member.invitation.list({ accountId: organizationId });
        expect(memberList).toMatchObject([{ email: "victim@corp.com", role: "admin", id: null }]);
        for (const caller of [admin, owner]) {
          const list = await caller.invitation.list({ accountId: organizationId });
          expect(list.map((i) => i.id)).toEqual([invite.id]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("create replaces an expired pending invitation for the same email", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { headers, organizationId, userId } = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        const expiredId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: expiredId,
          organizationId,
          email: "late@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() - 1000),
          inviterId: userId,
          createdAt: new Date(),
        });

        const reissued = await caller.invitation.create({
          accountId: organizationId,
          identifier: "late@example.com",
          role: "admin",
        });

        const rows = await db
          .select({ id: invitations.id, status: invitations.status, role: invitations.role })
          .from(invitations)
          .where(eq(invitations.email, "late@example.com"));
        expect(rows.sort((a, b) => a.status.localeCompare(b.status))).toEqual([
          { id: expiredId, status: "expired", role: "member" },
          { id: reissued.id, status: "pending", role: "admin" },
        ]);
        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "late@example.com",
            role: "member",
          }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          message: "late@example.com already has a pending invitation to this organization",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("revoke flips status; rejects non-pending; denied for plain member", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { headers, organizationId, userId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const ownerCaller = appRouter.createCaller(ctx);

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "p1@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: userId,
          createdAt: new Date(),
        });

        // Plain-member denied.
        const viewerUserId = await seedUser(db, {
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
        const memberCaller = await callerForUser(db, "viewer@example.com", "password12345");
        await expect(
          memberCaller.invitation.revoke({ accountId: organizationId, invitationId: inviteId }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        // Owner revokes.
        const r = await ownerCaller.invitation.revoke({
          accountId: organizationId,
          invitationId: inviteId,
        });
        expect(r.revoked).toBe(true);
        const [row] = await db.select().from(invitations).where(eq(invitations.id, inviteId));
        expect(row?.status).toBe("revoked");

        // Re-revoke names the status that refused it.
        await expect(
          ownerCaller.invitation.revoke({ accountId: organizationId, invitationId: inviteId }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: `Invitation ${inviteId} was already revoked`,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("invitation.accept", () => {
  async function seedUser(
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

  async function callerForUser(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    email: string,
    password: string,
  ): Promise<ReturnType<typeof appRouter.createCaller>> {
    const auth = await getAuth();
    const signInRes = await auth.api.signInEmail({
      body: { email, password },
      asResponse: true,
    });
    if (!signInRes.ok) throw new Error(`sign-in failed: ${String(signInRes.status)}`);
    const setCookie = signInRes.headers.get("set-cookie");
    const tokenMatch = setCookie?.match(/better-auth\.session_token=([^;]+)/);
    if (!tokenMatch) throw new Error("missing session token");
    const headers = new Headers();
    headers.set("cookie", `better-auth.session_token=${tokenMatch[1] ?? ""}`);
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    return appRouter.createCaller(ctx);
  }

  describe("invitation.accept", () => {
    it("happy path: inserts member row, marks invitation accepted, returns slug", async () => {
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

        // Seed an invitee user (matching invitation email).
        const aliceUserId = await seedUser(db, {
          email: "alice@example.com",
          handle: "alice",
          password: "password12345",
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "alice@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: ownerId,
          createdAt: new Date(),
        });

        const caller = await callerForUser(db, "alice@example.com", "password12345");
        const r = await caller.invitation.accept({ token: inviteId });
        expect(r.slug).toBe("acme");
        expect(r.accountId).toBe(organizationId);

        await expect(caller.invitation.accept({ token: inviteId })).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "This invitation was already accepted",
        });

        const ownerCtx = await createTRPCContext(headers);
        ownerCtx.db = db;
        await expect(
          appRouter.createCaller(ownerCtx).invitation.revoke({
            accountId: organizationId,
            invitationId: inviteId,
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: `Invitation ${inviteId} was already accepted`,
        });

        // Member row inserted.
        const aliceMembers = await db
          .select()
          .from(members)
          .where(eq(members.organizationId, organizationId));
        expect(aliceMembers.length).toBe(2); // owner + alice
        expect(aliceMembers.some((m) => m.role === "member")).toBe(true);
        expect(aliceMembers.filter((m) => m.userId === aliceUserId)).toHaveLength(1);

        // Invitation status flipped.
        const [updated] = await db.select().from(invitations).where(eq(invitations.id, inviteId));
        expect(updated?.status).toBe("accepted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects expired invitation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { organizationId, userId: ownerId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });

        await seedUser(db, {
          email: "alice@example.com",
          handle: "alice",
          password: "password12345",
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "alice@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() - 1000), // already expired
          inviterId: ownerId,
          createdAt: new Date(),
        });

        const caller = await callerForUser(db, "alice@example.com", "password12345");
        await expect(caller.invitation.accept({ token: inviteId })).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: expect.stringMatching(/^This invitation expired on \d{4}-/) as string,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects an invitation after its owner revokes it", async () => {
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

        const inviteeId = await seedUser(db, {
          email: "alice@example.com",
          handle: "alice",
          password: "password12345",
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "alice@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: ownerId,
          createdAt: new Date(),
        });

        const ownerCtx = await createTRPCContext(headers);
        ownerCtx.db = db;
        await expect(
          appRouter.createCaller(ownerCtx).invitation.revoke({
            accountId: organizationId,
            invitationId: inviteId,
          }),
        ).resolves.toEqual({ revoked: true });

        const caller = await callerForUser(db, "alice@example.com", "password12345");
        await expect(caller.invitation.accept({ token: inviteId })).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "This invitation was already revoked",
        });
        expect(await db.select().from(members).where(eq(members.userId, inviteeId))).toEqual([]);
        const [updated] = await db.select().from(invitations).where(eq(invitations.id, inviteId));
        expect(updated?.status).toBe("revoked");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects email mismatch with FORBIDDEN", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { organizationId, userId: ownerId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });

        // Sign-in user has a different email than the invitation target.
        await seedUser(db, {
          email: "bob@example.com",
          handle: "bob",
          password: "password12345",
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "alice@example.com", // bob is signed in but invite is for alice
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: ownerId,
          createdAt: new Date(),
        });

        const caller = await callerForUser(db, "bob@example.com", "password12345");
        await expect(caller.invitation.accept({ token: inviteId })).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "This invitation is for a different email address than bob@example.com",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects when caller is already a member", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const auth = await getAuth();
        const { organizationId, userId: ownerId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });

        const aliceUserId = await seedUser(db, {
          email: "alice@example.com",
          handle: "alice",
          password: "password12345",
        });
        // Alice is already a member.
        await db.insert(members).values({
          id: crypto.randomUUID(),
          organizationId,
          userId: aliceUserId,
          role: "member",
          createdAt: new Date(),
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "alice@example.com",
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: ownerId,
          createdAt: new Date(),
        });

        const caller = await callerForUser(db, "alice@example.com", "password12345");
        await expect(caller.invitation.accept({ token: inviteId })).rejects.toMatchObject({
          code: "CONFLICT",
          message: "You are already a member of acme",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("UNAUTHORIZED when called without a session", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const ctx = await createTRPCContext(new Headers());
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        await expect(caller.invitation.accept({ token: "anything" })).rejects.toBeInstanceOf(
          TRPCError,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("invitation.ambiguous-handle", () => {
  /**
   * Handles are non-unique. Refuse ambiguous matches because invitees are outside
   * the account and cannot be disambiguated through its membership.
   */
  describe("invitation.create by handle", () => {
    it("refuses an ambiguous handle instead of inviting an arbitrary match", async () => {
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
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);

        await db.insert(users).values([
          { id: crypto.randomUUID(), name: "sam", email: "sam@colleague.example" },
          { id: crypto.randomUUID(), name: "sam", email: "sam@stranger.example" },
        ]);

        await expect(
          caller.invitation.create({
            accountId: organizationId,
            identifier: "sam",
            role: "member",
          }),
        ).rejects.toThrow("More than one user has the handle sam; invite by email instead");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
