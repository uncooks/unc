import { TRPCError } from "@trpc/server";
import { isInstanceAdmin } from "@/server/auth/instance-admin";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { POST as accountSignUp } from "@/app/api/account/sign-up/route";
import { POST as invitationSignUp } from "@/app/api/invitations/[token]/sign-up/route";
import { getAuth } from "@/server/auth/auth";
import {
  invitations,
  members,
  users,
  onboardingProgress,
  credentialAccounts,
  emailOutbox,
  sessions,
} from "@/server/db/schema";
import { resetServerEnvCache } from "@/env/server";
import { resetAuthForTests } from "@/server/auth/auth";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

function jsonRequest(url: string, body: Record<string, string>): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/account/sign-up (onboarding gate)", () => {
  it("requires an allowlisted first email without writes and admits its normalized admin", async () => {
    const { db, pglite } = await createTestDatabase();
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "Ops@example.com");
    try {
      const body = { email: "other@example.com", password: "password12345", handle: "first" };
      const rejected = await accountSignUp(
        jsonRequest("http://localhost/api/account/sign-up", body),
      );
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toEqual({ error: "onboarding_admin_email" });
      expect(await db.select().from(users)).toEqual([]);
      expect(await db.select().from(credentialAccounts)).toEqual([]);
      expect(await db.select().from(onboardingProgress)).toEqual([]);
      const accepted = await accountSignUp(
        jsonRequest("http://localhost/api/account/sign-up", { ...body, email: "OPS@example.com" }),
      );
      expect(accepted.status).toBe(200);
      const [user] = await db.select().from(users);
      if (!user) throw new Error("First user missing");
      expect(await isInstanceAdmin(db, user)).toBe(true);
      expect(await db.select().from(onboardingProgress)).toEqual([
        expect.objectContaining({ userId: user.id, step: "organization", revision: 0 }),
      ]);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses invalid details per field before any lookup", async () => {
    const res = await accountSignUp(
      jsonRequest("http://localhost/api/account/sign-up", {
        email: "not-an-email",
        password: "short",
        handle: "first",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({
        error: "invalid_body",
        fields: {
          email: "Enter a valid email address",
          password: "Password must be at least 8 characters",
        },
      }),
    );
  });

  it("succeeds when DB has zero users", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const res = await accountSignUp(
        jsonRequest("http://localhost/api/account/sign-up", {
          email: "first@example.com",
          password: "password12345",
          handle: "first",
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { userId: string };
      expect(typeof body.userId).toBe("string");

      const rows = await db.select().from(users).where(eq(users.email, "first@example.com"));
      expect(rows).toHaveLength(1);

      // Set-Cookie forwarded.
      const setCookies = res.headers.getSetCookie();
      expect(setCookies.length).toBeGreaterThan(0);
      expect(setCookies.some((c) => c.includes("better-auth.session_token"))).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["throws", "is refused"] as const)(
    "commits the account and returns signInRequired when sign-in %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      const spy = vi.spyOn((await getAuth()).api, "signInEmail");
      if (failure === "throws") spy.mockRejectedValueOnce(new Error("sign-in store unavailable"));
      // asResponse: true returns a Response; the overload type models the JSON body.
      else spy.mockResolvedValueOnce(new Response(null, { status: 429 }) as never);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const res = await accountSignUp(
          jsonRequest("http://localhost/api/account/sign-up", {
            email: "first@example.com",
            password: "password12345",
            handle: "first",
          }),
        );
        expect(spy).toHaveBeenCalledOnce();
        expect(res.status).toBe(200);
        const [user] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, "first@example.com"));
        expect(await res.json()).toEqual({ userId: user?.id, signInRequired: true });
        expect(res.headers.getSetCookie()).toEqual([]);
        expect(await db.select().from(onboardingProgress)).toHaveLength(1);
      } finally {
        spy.mockRestore();
        errors.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("with email enabled, returns verificationRequired, no session, and queues the link", async () => {
    vi.stubEnv("EMAIL_BACKEND", "log");
    vi.stubEnv("EMAIL_FROM", "unc@example.com");
    const { db, pglite } = await createTestDatabase();
    try {
      const res = await accountSignUp(
        jsonRequest("http://localhost/api/account/sign-up", {
          email: "first@example.com",
          password: "password12345",
          handle: "first",
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        userId: expect.any(String) as string,
        verificationRequired: true,
      });
      expect(res.headers.getSetCookie()).toEqual([]);
      const [user] = await db.select().from(users).where(eq(users.email, "first@example.com"));
      expect(user?.emailVerified).toBe(false);
      expect(
        await db.select({ tag: emailOutbox.tag, to: emailOutbox.toAddress }).from(emailOutbox),
      ).toEqual([{ tag: "email-verification", to: "first@example.com" }]);
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
      resetAuthForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("returns 403 when DB already has users", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "acme",
      });

      const res = await accountSignUp(
        jsonRequest("http://localhost/api/account/sign-up", {
          email: "second@example.com",
          password: "password12345",
          handle: "second",
        }),
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("signup_closed");
      expect(body.message).toBe(
        "Sign-up is closed: this server already has 1 user; ask an admin for an invitation",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("/api/invitations/[token]/sign-up (invitation gate)", () => {
  it.each([false, true])(
    "commits invitation signup whether immediate sign-in fails (%s) or not",
    async (failSignIn) => {
      const { db, pglite } = await createTestDatabase();
      let restoreSignIn: (() => void) | undefined;
      try {
        const auth = await getAuth();
        const { organizationId, userId: ownerId } = await signUpAndCreateOrganization({
          auth,
          email: "owner@example.com",
          password: "password12345",
          handle: "owner",
          organizationHandle: "acme",
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "newperson@example.com",
          role: "admin",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: ownerId,
          createdAt: new Date(),
        });

        if (failSignIn) {
          const signIn = vi
            .spyOn(auth.api, "signInEmail")
            .mockRejectedValue(new Error("sign-in unavailable"));
          restoreSignIn = () => {
            signIn.mockRestore();
          };
        }
        const res = await invitationSignUp(
          jsonRequest(`http://localhost/api/invitations/${inviteId}/sign-up`, {
            password: "password12345",
            handle: "newperson",
          }),
          { params: Promise.resolve({ token: inviteId }) },
        );
        expect(res.status).toBe(200);
        const setCookies = res.headers.getSetCookie();
        if (failSignIn) {
          expect(await res.json()).toEqual({ slug: "acme", signInRequired: true });
          expect(setCookies).toEqual([]);
          expect(auth.api.signInEmail).toHaveBeenCalledOnce();
        } else {
          expect(await res.json()).toEqual({ slug: "acme" });
          expect(setCookies.some((c) => c.includes("better-auth.session_token"))).toBe(true);
        }

        // User created.
        const userRows = await db
          .select()
          .from(users)
          .where(eq(users.email, "newperson@example.com"));
        expect(userRows).toHaveLength(1);
        const newUserId = userRows[0]?.id ?? "";
        const credentials = await db
          .select()
          .from(credentialAccounts)
          .where(eq(credentialAccounts.userId, newUserId));
        expect(credentials).toHaveLength(1);
        expect(credentials[0]).toMatchObject({
          providerId: "credential",
          password: expect.any(String) as string,
        });
        expect(credentials[0]?.password).not.toBe("password12345");
        expect(await db.select().from(sessions).where(eq(sessions.userId, newUserId))).toHaveLength(
          failSignIn ? 0 : 1,
        );

        // Member row inserted with the invitation role.
        const memberRows = await db
          .select()
          .from(members)
          .where(eq(members.organizationId, organizationId));
        expect(memberRows.length).toBe(2); // owner + newperson
        const newpersonMember = memberRows.find((m) => m.userId === newUserId);
        expect(newpersonMember?.role).toBe("admin");

        // Invitation flipped.
        const [updatedInvite] = await db
          .select()
          .from(invitations)
          .where(eq(invitations.id, inviteId));
        expect(updatedInvite?.status).toBe("accepted");
      } finally {
        restoreSignIn?.();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([null, "alice"])(
    "returns 409 when a user already exists for the invitation email (handle %s)",
    async (handle) => {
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

        // A user with the invitation email already exists.
        await db.insert(users).values({
          id: crypto.randomUUID(),
          name: "alice",
          email: "alice@example.com",
          emailVerified: true,
        });

        const inviteId = crypto.randomUUID();
        await db.insert(invitations).values({
          id: inviteId,
          organizationId,
          email: "alice@example.com",
          handle,
          role: "member",
          status: "pending",
          expiresAt: new Date(Date.now() + 86400000),
          inviterId: ownerId,
          createdAt: new Date(),
        });

        const res = await invitationSignUp(
          jsonRequest(`http://localhost/api/invitations/${inviteId}/sign-up`, {
            password: "password12345",
            handle: "alice",
          }),
          { params: Promise.resolve({ token: inviteId }) },
        );
        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: string; message: string };
        expect(body.error).toBe("already_user");
        // A handle invitation names the handle, never the address it resolved to.
        if (handle === null) expect(body.message).toContain("alice@example.com");
        else {
          expect(body.message).toContain("@alice");
          expect(JSON.stringify(body)).not.toContain("alice@example.com");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("returns 404 when the invitation token is unknown", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const res = await invitationSignUp(
        jsonRequest("http://localhost/api/invitations/missing/sign-up", {
          password: "password12345",
          handle: "x",
        }),
        { params: Promise.resolve({ token: "missing" }) },
      );
      expect(res.status).toBe(404);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns 400 expired for past-expiry invitations", async () => {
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

      const inviteId = crypto.randomUUID();
      await db.insert(invitations).values({
        id: inviteId,
        organizationId,
        email: "newperson@example.com",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() - 1000),
        inviterId: ownerId,
        createdAt: new Date(),
      });

      const res = await invitationSignUp(
        jsonRequest(`http://localhost/api/invitations/${inviteId}/sign-up`, {
          password: "password12345",
          handle: "newperson",
        }),
        { params: Promise.resolve({ token: inviteId }) },
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("expired");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an allowlisted email unless the inviter is an instance admin at redemption", async () => {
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
      const inviteId = crypto.randomUUID();
      await db.insert(invitations).values({
        id: inviteId,
        organizationId,
        email: "ops@example.com",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86400000),
        inviterId: ownerId,
        createdAt: new Date(),
      });
      const redeem = () =>
        invitationSignUp(
          jsonRequest(`http://localhost/api/invitations/${inviteId}/sign-up`, {
            password: "password12345",
            handle: "ops",
          }),
          { params: Promise.resolve({ token: inviteId }) },
        );

      // The owner is not on the list, so the allowlist names only ops.
      vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "ops@example.com");
      const refused = await redeem();
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toBe("instance_admin_email");
      expect(await db.select().from(users).where(eq(users.email, "ops@example.com"))).toHaveLength(
        0,
      );

      vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "owner@example.com,ops@example.com");
      expect((await redeem()).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sign-up failure responses", () => {
  it.each(["account", "invitation"])("hides unexpected %s database failures", async (route) => {
    const { db, pglite } = await createTestDatabase();
    const failure = new Error("PRIVATE_SIGNUP_SQL insert users params: password /srv/db.ts");
    const select = vi.spyOn(db, "select").mockImplementation(() => {
      throw failure;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response =
        route === "account"
          ? await accountSignUp(
              jsonRequest("http://localhost/api/account/sign-up", {
                email: "first@example.com",
                password: "password12345",
                handle: "first",
              }),
            )
          : await invitationSignUp(
              jsonRequest("http://localhost/api/invitations/test/sign-up", {
                password: "password12345",
                handle: "first",
              }),
              { params: Promise.resolve({ token: "test" }) },
            );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Internal server error" });
      expect(log).toHaveBeenCalledWith("[sign-up] failed:", failure);
    } finally {
      select.mockRestore();
      log.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("hides explicit server errors in the invitation adapter", async () => {
    const { db, pglite } = await createTestDatabase();
    const failure = new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "PRIVATE_EXPLICIT_SQL",
    });
    const select = vi.spyOn(db, "select").mockImplementation(() => {
      throw failure;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await invitationSignUp(
        jsonRequest("http://localhost/api/invitations/test/sign-up", {
          password: "password12345",
          handle: "first",
        }),
        { params: Promise.resolve({ token: "test" }) },
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Internal server error" });
      expect(log).toHaveBeenCalledWith("[sign-up] failed:", failure);
    } finally {
      select.mockRestore();
      log.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});
