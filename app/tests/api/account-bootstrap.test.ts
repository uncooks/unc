import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/account/bootstrap/route";
import { POST as ensureActive } from "@/app/api/account/ensure-active/route";
import { RESERVED_ACCOUNT_SLUGS } from "@/lib/slug-regex";
import { readOnboarding } from "@/server/onboarding/progress";
import { getAuth } from "@/server/auth/auth";
import { accounts, accountKeys, members, sessions, onboardingProgress } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

afterEach(() => vi.unstubAllEnvs());

function request(headers: Headers, slug: string) {
  return new Request("http://localhost:3000/api/account/bootstrap", {
    method: "POST",
    headers,
    body: JSON.stringify({ slug }),
  });
}

async function fixture(handle: string) {
  return signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `${handle}@example.com`,
    password: "password12345",
    handle,
    organizationHandle: handle,
  });
}

describe("onboarding repository draft", () => {
  it("defaults to connecting a repository when the insert omits draft", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId } = await fixture("draft-default");
      await db.insert(onboardingProgress).values({ userId });
      const progress = await readOnboarding(db, userId);
      expect(progress?.draft).toMatchObject({ connectRepository: true });
      expect(progress?.draft).not.toHaveProperty("projectType");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["collaboration", false],
    ["code", true],
    [undefined, true],
  ] as const)("backfills a legacy %s onboarding draft", async (projectType, connectRepository) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { userId } = await fixture("draft-backfill");
      const repoUrl = "https://github.com/example/unfinished";
      const legacyDraft = { projectType, slug: "unfinished", repoUrl, playbookIds: ["collab"] };
      await db.execute(sql`INSERT INTO onboarding_progress (user_id, draft, revision)
        VALUES (${userId}, ${JSON.stringify(legacyDraft)}::jsonb, 5)`);
      const migration = await readFile(
        new URL(
          "../../drizzle/migrations/20261126115016_backfill_onboarding_connect_repository/migration.sql",
          import.meta.url,
        ),
        "utf8",
      );
      await pglite.exec(migration);
      const progress = await readOnboarding(db, userId);
      expect(progress).toMatchObject({
        revision: 5,
        draft: { connectRepository, slug: "unfinished", repoUrl, playbookIds: ["collab"] },
      });
      expect(progress?.draft).not.toHaveProperty("projectType");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("account bootstrap admission", () => {
  it("rejects reserved and overlength account slugs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const caller = await fixture("slug-validation");
      await db.insert(onboardingProgress).values({ userId: caller.userId });
      for (const slug of [...RESERVED_ACCOUNT_SLUGS, "a".repeat(64)]) {
        expect((await POST(request(caller.headers, slug))).status, slug).toBe(400);
      }
      expect((await POST(request(caller.headers, "a".repeat(63)))).status).toBe(200);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates one owner and atomically activates the account; repeated calls reuse membership", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const caller = await fixture("caller");
      await db.insert(onboardingProgress).values({ userId: caller.userId });
      const response = await POST(request(caller.headers, "new-org"));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { organizationId: string };
      expect((await db.select().from(onboardingProgress))[0]).toMatchObject({
        accountId: body.organizationId,
        step: "runtime",
        revision: 1,
      });
      await db.delete(onboardingProgress);
      expect((await POST(request(caller.headers, "new-org"))).status).toBe(200);
      const rows = await db
        .select()
        .from(members)
        .where(eq(members.organizationId, body.organizationId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: caller.userId, role: "owner" });
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.accountId, body.organizationId)),
      ).toEqual([expect.objectContaining({ accountId: body.organizationId, status: "active" })]);
      expect(
        (await db.select().from(sessions).where(eq(sessions.userId, caller.userId)))[0]
          ?.activeOrganizationId,
      ).toBe(body.organizationId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resumes a committed organization step on a same-handle retry and refuses another handle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const caller = await fixture("retry");
      await db.insert(onboardingProgress).values({ userId: caller.userId });
      const first = await POST(request(caller.headers, "retry-org"));
      expect(first.status).toBe(200);
      const { organizationId } = z.object({ organizationId: z.string() }).parse(await first.json());
      // The first response was lost; the browser retries the same request.
      const retry = await POST(request(caller.headers, "retry-org"));
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ ok: true, organizationId });
      const other = await POST(request(caller.headers, "another-org"));
      expect(other.status).toBe(409);
      expect(await other.json()).toEqual({
        error: "CONFLICT",
        message: "Setup moved to the runtime step, not organization. Reload to continue.",
      });
      expect(await db.select().from(onboardingProgress)).toEqual([
        expect.objectContaining({ accountId: organizationId, step: "runtime", revision: 1 }),
      ]);
      expect(await db.select().from(accounts).where(eq(accounts.slug, "retry-org"))).toHaveLength(
        1,
      );
      expect(await db.select().from(accounts).where(eq(accounts.slug, "another-org"))).toEqual([]);
      expect(
        await db.select().from(members).where(eq(members.organizationId, organizationId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("denies an outsider on slug insert conflict without changing membership or session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await fixture("owner");
      const caller = await fixture("caller");
      const before = await db.select().from(members);
      expect((await POST(request(caller.headers, "owner"))).status).toBe(403);
      expect(await db.select().from(members)).toEqual(before);
      expect(
        (await db.select().from(sessions).where(eq(sessions.userId, caller.userId)))[0]
          ?.activeOrganizationId,
      ).toBe(caller.organizationId);
      expect(
        await db.select().from(members).where(eq(members.organizationId, owner.organizationId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("activates an existing member after another member's row without promoting them", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await fixture("owner");
      const caller = await fixture("caller");
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: owner.organizationId,
        userId: caller.userId,
        role: "member",
        createdAt: new Date(),
      });
      expect((await POST(request(caller.headers, "owner"))).status).toBe(200);
      const rows = await db
        .select()
        .from(members)
        .where(eq(members.organizationId, owner.organizationId));
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.userId === caller.userId)?.role).toBe("member");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back account and membership on session activation failure and sanitizes errors", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const caller = await fixture("caller");
      await pglite.exec(
        `ALTER TABLE sessions ADD CONSTRAINT bootstrap_test_failure CHECK (active_organization_id = '${caller.organizationId}')`,
      );
      const before = await db.select().from(members);
      const beforeKeys = await db.select().from(accountKeys);
      const response = await POST(request(caller.headers, "new-org"));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "bootstrap_failed" });
      expect(await db.select().from(accounts).where(eq(accounts.slug, "new-org"))).toEqual([]);
      expect(await db.select().from(members)).toEqual(before);
      expect(await db.select().from(accountKeys)).toEqual(beforeKeys);
    } finally {
      await pglite.exec("ALTER TABLE sessions DROP CONSTRAINT IF EXISTS bootstrap_test_failure");
      await destroyTestDatabase(pglite);
    }
  });

  it("requires a session and a valid slug", async () => {
    const { pglite } = await createTestDatabase();
    try {
      expect((await POST(request(new Headers(), "new-org"))).status).toBe(401);
      const caller = await fixture("caller");
      expect((await POST(request(caller.headers, "bad slug"))).status).toBe(400);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([undefined, "", "a".repeat(63), "g".repeat(64)])(
    "refuses bootstrap without a valid master key: %s",
    async (root) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const caller = await fixture("refused");
        const before = {
          accounts: await db.select().from(accounts),
          keys: await db.select().from(accountKeys),
          members: await db.select().from(members),
          sessions: await db.select().from(sessions),
        };
        vi.stubEnv("LOCAL_KBS_MASTER_KEY", root);
        const response = await POST(request(caller.headers, "blocked-account"));
        expect(response.status).toBe(503);
        const body = z
          .object({ error: z.string() })
          .strict()
          .parse(await response.json());
        expect(body.error).toMatch(
          /^Organization setup is unavailable: this server.s key service has no master key configured/,
        );
        expect(body.error).not.toContain("LOCAL_KBS_MASTER_KEY");
        expect(await db.select().from(accounts)).toEqual(before.accounts);
        expect(await db.select().from(accountKeys)).toEqual(before.keys);
        expect(await db.select().from(members)).toEqual(before.members);
        expect(await db.select().from(sessions)).toEqual(before.sessions);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("ensure-active", () => {
  const ensure = (headers: Headers) =>
    ensureActive(
      new Request("http://localhost:3000/api/account/ensure-active", { method: "POST", headers }),
    );

  it("switches a session off an organization the user was removed from", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const user = await fixture("stale");
      const other = await fixture("other");
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: other.organizationId,
        userId: user.userId,
        role: "member",
        createdAt: new Date(),
      });
      const activeOrg = async () =>
        (await db.select().from(sessions).where(eq(sessions.userId, user.userId)))[0]
          ?.activeOrganizationId;
      await db
        .update(sessions)
        .set({ activeOrganizationId: other.organizationId })
        .where(eq(sessions.userId, user.userId));

      // Still a member: the active organization is kept.
      expect(await (await ensure(user.headers)).json()).toEqual({
        ok: true,
        organizationId: other.organizationId,
      });
      expect(await activeOrg()).toBe(other.organizationId);

      // Removed from it: the session moves to the remaining membership.
      await db.delete(members).where(eq(members.userId, user.userId));
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: user.organizationId,
        userId: user.userId,
        role: "owner",
        createdAt: new Date(),
      });
      await db
        .update(sessions)
        .set({ activeOrganizationId: other.organizationId })
        .where(eq(sessions.userId, user.userId));
      expect(await (await ensure(user.headers)).json()).toEqual({
        ok: true,
        organizationId: user.organizationId,
      });
      expect(await activeOrg()).toBe(user.organizationId);

      // No membership left: the session is cleared.
      await db.delete(members).where(eq(members.userId, user.userId));
      expect(await (await ensure(user.headers)).json()).toEqual({
        ok: true,
        organizationId: null,
      });
      expect(await activeOrg()).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
