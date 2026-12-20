import type { WebhookSetupFailureCode } from "@/server/db/json-types";
import { seedTestGitPat } from "../helpers/secrets";
/**
 * `collectNotices` — the whole server-side surface of the global-notice system.
 * SSR, the socket publisher and the `/ws/user` connect frame all go through it,
 * so these cases pin behaviour every delivery path inherits.
 *
 * Mute state is resolved HERE and never crosses the wire; the client shows what
 * it is handed. The two suppression cases below are what keep that true.
 */
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import {
  accountIntegrations,
  members,
  noticeDismissals,
  projectMembers,
  projectGitRemotes,
  projects,
  users,
} from "@/server/db/schema";
import { attachFixtureRepository } from "../helpers/fixtures";
import { collectNotices } from "@/server/notices/collect";
import {
  clearInstanceNotice,
  raiseInstanceNotice,
  resetInstanceNoticesForTests,
  type InstanceNotice,
} from "@/server/notices/instance";
import { registerNoticeSource } from "@/server/notices/registry";
import type { NoticeSource } from "@/server/notices/types";
import type { AppDb } from "@/server/db/client";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

/**
 * Seed a second member of `organizationId` holding `gitEmail`.
 *
 * Writes the column directly rather than going through `user.update`, which
 * rejects exactly this (the collision guard). A fixture that used the router
 * would start failing the moment that guard is exercised.
 */
async function addMember(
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

async function setGitEmail(db: AppDb, userId: string, gitEmail: string | null): Promise<void> {
  await db.update(users).set({ gitEmail }).where(eq(users.id, userId));
}

async function seedSharedProject(db: AppDb, accountId: string, slug = "shared") {
  const id = crypto.randomUUID();
  await db.insert(projects).values({ id, accountId, slug });
  return id;
}

const now = new Date("2026-03-01T12:00:00Z");

describe("collectNotices — webhookRegistrationFailed", () => {
  it("uses project membership, current delivery mode, and a code-only fingerprint", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId: accountId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "webhook-notice@example.com",
        password: "password12345",
        handle: "webhook-notice",
        organizationHandle: "webhook-notice-org",
      });
      const teammate = await addMember(db, accountId, {
        handle: "teammate",
        email: "teammate@example.com",
      });
      const outsider = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "outsider@example.com",
        password: "password12345",
        handle: "outsider",
        organizationHandle: "outsider-org",
      });
      const projectId = await seedSharedProject(db, accountId, "hook-test");
      const repository = {
        repoUrl: "https://github.com/org/repo",
        forgeRepoId: "7",
        name: "origin",
      };
      const remote = await attachFixtureRepository(db, { accountId, projectId }, repository);
      const setRemote = (patch: Partial<typeof projectGitRemotes.$inferInsert>) =>
        db.update(projectGitRemotes).set(patch).where(eq(projectGitRemotes.id, remote.id));
      const notices = async (viewer = userId, active: string | null = accountId) =>
        (await collectNotices({ db, userId: viewer, accountId: active, now })).filter(
          ({ kind }) => kind === "webhookRegistrationFailed",
        );
      const key = `webhookRegistrationFailed:${accountId}:${projectId}:${remote.id}`;
      const expectedCopy: Record<WebhookSetupFailureCode, string> = {
        token_invalid: "Verify a replacement",
        token_permission: "does not have permission",
        repo_not_found: "the token cannot see it",
        provider_rejected: "GitHub rejected the webhook",
        rate_limited: "Try again in a few minutes",
        token_missing: "No token is available",
        bot_denied: "The GitLab bot needs Maintainer",
        connection_problem: "The repository connection is not ready",
        runtime_unavailable: "No eligible runtime can reach github.com",
        public_origin: "UNC_PUBLIC_URL",
        unknown: "Webhook registration failed",
      };
      for (const [code, copy] of Object.entries(expectedCopy) as [
        WebhookSetupFailureCode,
        string,
      ][]) {
        await setRemote({ webhookSetupFailure: { code, at: now.toISOString() } });
        const [notice] = await notices();
        expect(notice).toMatchObject({
          key,
          level: "warning",
          fingerprint: code,
          action: {
            type: "projectSettings",
            projectId,
            remoteId: remote.id,
            tab: "general",
            focus: "webhook",
            label: "Open webhook settings",
          },
        });
        expect(notice?.message).toContain(copy);
        expect(notice?.message).toContain("hook-test (origin)");
        expect(notice?.message).not.toContain(repository.repoUrl);
      }
      expect(await notices(teammate)).toHaveLength(1);
      expect(await notices(outsider.userId)).toEqual([]);
      expect(await notices(userId, null)).toEqual([]);
      expect(await notices(userId, outsider.organizationId)).toEqual([]);

      const gitlab = await attachFixtureRepository(
        db,
        { accountId, projectId },
        {
          repoUrl: "https://gitlab.com/group/repo",
          forgeRepoId: "8",
          name: "sibling",
        },
      );
      const setGitLabFailure = (code: WebhookSetupFailureCode) =>
        db
          .update(projectGitRemotes)
          .set({ webhookSetupFailure: { code, at: now.toISOString() } })
          .where(eq(projectGitRemotes.id, gitlab.id));
      await setGitLabFailure("provider_rejected");
      const siblingKey = `webhookRegistrationFailed:${accountId}:${projectId}:${gitlab.id}`;
      const both = await notices();
      expect(both.map((notice) => notice.key)).toEqual([key, siblingKey]);
      expect(both[1]?.message).toContain("GitLab rejected the webhook");
      expect(both[1]?.action).toMatchObject({ remoteId: gitlab.id });

      const integrationId = crypto.randomUUID();
      await db.insert(accountIntegrations).values({
        id: integrationId,
        accountId,
        provider: "github_app",
        externalId: "42",
        accessMode: "all_projects",
        displayName: "GitHub App",
        config: {
          targetLogin: "org",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: userId,
          coverageSyncedAt: new Date().toISOString(),
          capabilities: {
            events: null,
            appPermissions: null,
            permissions: { contents: "write", workflows: "write", metadata: "read" },
            checkedAt: new Date().toISOString(),
          },
        },
        coverage: [{ repoId: "7", fullName: "org/repo", key: "org/repo" }],
      });
      expect((await notices()).map((notice) => notice.key)).toEqual([siblingKey]);
      await db
        .update(accountIntegrations)
        .set({ coverage: [] })
        .where(eq(accountIntegrations.id, integrationId));
      expect(await notices()).toHaveLength(2);
      await setRemote({ webhookId: "42" });
      expect(await notices()).toHaveLength(1);
      await setRemote({ webhookId: null, webhookSetupFailure: null });
      expect(await notices()).toHaveLength(1);
      await db
        .update(projectGitRemotes)
        .set({ webhookSetupFailure: null })
        .where(eq(projectGitRemotes.id, gitlab.id));
      expect(await notices()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collectNotices — duplicateGitEmail", () => {
  it("raises for BOTH colliding members and not for a third", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      await seedSharedProject(db, organizationId);
      await setGitEmail(db, userId, "shared@example.com");
      const bob = await addMember(db, organizationId, {
        handle: "bob",
        email: "bob@example.com",
        gitEmail: "shared@example.com",
      });
      const carol = await addMember(db, organizationId, {
        handle: "carol",
        email: "carol@example.com",
      });

      const mine = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(mine).toHaveLength(1);
      expect(mine[0]?.kind).toBe("duplicateGitEmail");
      expect(mine[0]?.level).toBe("warning");
      // The other party is named by handle — the notice is actionable only if
      // you know who you are colliding with.
      expect(mine[0]?.message).toContain("bob");
      expect(mine[0]?.message).toContain("shared@example.com");

      // The other side of the collision sees it too: they cannot otherwise know.
      const theirs = await collectNotices({ db, userId: bob, accountId: organizationId, now });
      expect(theirs).toHaveLength(1);
      expect(theirs[0]?.message).toContain("ada");

      const uninvolved = await collectNotices({
        db,
        userId: carol,
        accountId: organizationId,
        now,
      });
      expect(uninvolved).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("catches a collision through the account email, and is case-insensitive", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      // Ada overrides to Bob's ACCOUNT email, which Bob has no override for —
      // the effective address is what collides, not the `gitEmail` column.
      await seedSharedProject(db, organizationId);
      await setGitEmail(db, userId, "BOB@example.com");
      await addMember(db, organizationId, { handle: "bob", email: "bob@example.com" });

      const notices = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(notices).toHaveLength(1);
      expect(notices[0]?.message).toContain("bob@example.com");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("names only the colliding project and clears after a separating override", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId: accountId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      const colliding = await seedSharedProject(db, accountId, "colliding-repo");
      const separate = await seedSharedProject(db, accountId, "separate-repo");
      await setGitEmail(db, userId, "shared@example.com");
      const bob = await addMember(db, accountId, {
        handle: "bob",
        email: "bob@example.com",
        gitEmail: "shared@example.com",
      });
      await db.insert(projectMembers).values({
        id: crypto.randomUUID(),
        accountId,
        projectId: separate,
        userId: bob,
        gitEmail: "bob-separate@example.com",
        inDirectory: false,
      });

      const ctx = { db, userId, accountId, now };
      const notices = await collectNotices(ctx);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.message).toContain("bob on colliding-repo");
      expect(notices[0]?.message).not.toContain("separate-repo");
      expect(notices[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);

      await db.insert(projectMembers).values({
        id: crypto.randomUUID(),
        accountId,
        projectId: colliding,
        userId,
        gitEmail: "ada-own@example.com",
        inDirectory: false,
      });
      expect(await collectNotices(ctx)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not raise across accounts sharing an address", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      const other = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "zed@example.com",
        password: "password12345",
        handle: "zed",
        organizationHandle: "zed-org",
      });
      await seedSharedProject(db, organizationId);
      await setGitEmail(db, userId, "shared@example.com");
      await seedSharedProject(db, other.organizationId);
      await setGitEmail(db, other.userId, "shared@example.com");

      const notices = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(notices).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns nothing without an active org", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      await seedSharedProject(db, organizationId);
      await setGitEmail(db, userId, "shared@example.com");
      await addMember(db, organizationId, {
        handle: "bob",
        email: "bob@example.com",
        gitEmail: "shared@example.com",
      });

      expect(await collectNotices({ db, userId, accountId: null, now })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * Four conditions, and three of them exist to keep the notice QUIET. Each has
 * its own case below, because the failure mode of this check is nagging people
 * who have done nothing wrong.
 */
describe("collectNotices — missingGitIdentity", () => {
  async function setTokenOwner(db: AppDb, integrationId: string, email: string | null) {
    await db
      .update(accountIntegrations)
      .set({
        config: sql`jsonb_set(config, '{owner}', ${JSON.stringify({ login: "bot", email })}::jsonb)`,
      })
      .where(eq(accountIntegrations.id, integrationId));
  }

  async function seedProject(
    db: AppDb,
    accountId: string,
    opts: { slug: string; tokenEmail: string | null },
  ) {
    const id = crypto.randomUUID();
    await db.insert(projects).values({ id, accountId, slug: opts.slug });
    const repository = { repoUrl: "https://github.com/acme/app", forgeRepoId: "123" };
    await attachFixtureRepository(db, { accountId, projectId: id }, repository);
    const integrationId = await seedTestGitPat(db, {
      accountId,
      gitProvider: "github",
      origin: "https://github.com",
      projectIds: [id],
      repositories: [{ ...repository, repoUrlKey: "github.com/acme/app" }],
    });
    await setTokenOwner(db, integrationId, opts.tokenEmail);
    return { projectId: id, integrationId };
  }

  async function seedAccountWithTwo(db: AppDb) {
    const { organizationId, userId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "ada@example.com",
      password: "password12345",
      handle: "ada",
      organizationHandle: "ada-org",
    });
    await addMember(db, organizationId, { handle: "bob", email: "bob@example.com" });
    return { organizationId, userId };
  }

  it("fires when the viewer has no git email and the token belongs to someone else", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await seedAccountWithTwo(db);
      await seedProject(db, organizationId, { slug: "app", tokenEmail: "ci-bot@example.com" });

      const notices = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(notices).toHaveLength(1);
      expect(notices[0]?.kind).toBe("missingGitIdentity");
      expect(notices[0]?.message).toContain("ada@example.com");
      expect(notices[0]?.message).toContain("ci-bot@example.com");
      expect(notices[0]?.message).toContain("app");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent on a solo account", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // One member pushing with their own token is the intended setup.
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "solo@example.com",
        password: "password12345",
        handle: "solo",
        organizationHandle: "solo-org",
      });
      await seedProject(db, organizationId, { slug: "app", tokenEmail: "ci-bot@example.com" });

      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent once the viewer has chosen a git email", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await seedAccountWithTwo(db);
      await seedProject(db, organizationId, { slug: "app", tokenEmail: "ci-bot@example.com" });
      await setGitEmail(db, userId, "ada-git@example.com");

      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent when the token's owner is unknown", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Null means the forge would not say — never infer a negative from that.
      const { organizationId, userId } = await seedAccountWithTwo(db);
      await seedProject(db, organizationId, { slug: "app", tokenEmail: null });

      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stays silent when the token is the viewer's own address", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await seedAccountWithTwo(db);
      await seedProject(db, organizationId, { slug: "app", tokenEmail: "ada@example.com" });

      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("an explicit login-email override silences only the project it belongs to", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId: accountId, userId } = await seedAccountWithTwo(db);
      const { projectId: first } = await seedProject(db, accountId, {
        slug: "first",
        tokenEmail: "bot@example.com",
      });
      const { projectId: second } = await seedProject(db, accountId, {
        slug: "second",
        tokenEmail: "bot@example.com",
      });
      const ctx = { db, userId, accountId, now };
      expect((await collectNotices(ctx)).map((notice) => notice.key).sort()).toEqual(
        [
          `missingGitIdentity:${accountId}:${first}`,
          `missingGitIdentity:${accountId}:${second}`,
        ].sort(),
      );

      await db.insert(projectMembers).values({
        id: crypto.randomUUID(),
        accountId,
        projectId: first,
        userId,
        gitEmail: "ada@example.com",
        inDirectory: false,
      });
      expect((await collectNotices(ctx)).map((notice) => notice.key)).toEqual([
        `missingGitIdentity:${accountId}:${second}`,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-raises through a live mute when the token is rotated to a new owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await seedAccountWithTwo(db);
      const { integrationId } = await seedProject(db, organizationId, {
        slug: "app",
        tokenEmail: "ci-bot@example.com",
      });
      const [first] = await collectNotices({ db, userId, accountId: organizationId, now });
      if (!first) throw new Error("expected a notice to seed the mute from");

      await db.insert(noticeDismissals).values({
        userId,
        noticeKey: first.key,
        fingerprint: first.fingerprint,
        mutedUntil: new Date(now.getTime() + 60_000),
      });
      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);

      await setTokenOwner(db, integrationId, "other-bot@example.com");

      const again = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(again).toHaveLength(1);
      expect(again[0]?.key).toBe(first.key);
      expect(again[0]?.fingerprint).not.toBe(first.fingerprint);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collectNotices — mute resolution", () => {
  async function seedCollision(db: AppDb) {
    const { organizationId, userId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "ada@example.com",
      password: "password12345",
      handle: "ada",
      organizationHandle: "ada-org",
    });
    await seedSharedProject(db, organizationId);
    await setGitEmail(db, userId, "shared@example.com");
    const bob = await addMember(db, organizationId, {
      handle: "bob",
      email: "bob@example.com",
      gitEmail: "shared@example.com",
    });
    const [notice] = await collectNotices({ db, userId, accountId: organizationId, now });
    if (!notice) throw new Error("expected a collision notice to seed from");
    return { organizationId, userId, bob, notice };
  }

  it("a live mute suppresses; a lapsed one does not", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId, notice } = await seedCollision(db);

      await db.insert(noticeDismissals).values({
        userId,
        noticeKey: notice.key,
        fingerprint: notice.fingerprint,
        mutedUntil: new Date(now.getTime() + 60_000),
      });
      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);

      // Same row, clock past the deadline — the notice is back with no write.
      const later = new Date(now.getTime() + 120_000);
      const back = await collectNotices({ db, userId, accountId: organizationId, now: later });
      expect(back).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a changed fingerprint re-raises while the mute is still live", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId, bob, notice } = await seedCollision(db);
      await db.insert(noticeDismissals).values({
        userId,
        noticeKey: notice.key,
        fingerprint: notice.fingerprint,
        mutedUntil: new Date(now.getTime() + 60_000),
      });
      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);

      // Bob leaves the collision and Carol takes the same address: same key,
      // materially new condition, so a stale mute must not hide it.
      await setGitEmail(db, bob, "bob-own@example.com");
      await addMember(db, organizationId, {
        handle: "carol",
        email: "carol@example.com",
        gitEmail: "shared@example.com",
      });

      const raised = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(raised).toHaveLength(1);
      expect(raised[0]?.key).toBe(notice.key);
      expect(raised[0]?.fingerprint).not.toBe(notice.fingerprint);
      expect(raised[0]?.message).toContain("carol");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a mute in one org does not suppress the same condition in another", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId, notice } = await seedCollision(db);

      // The same user, colliding again inside a second org they belong to.
      const second = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "zed@example.com",
        password: "password12345",
        handle: "zed",
        organizationHandle: "zed-org",
      });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: second.organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      });
      await seedSharedProject(db, second.organizationId);
      await setGitEmail(db, second.userId, "shared@example.com");

      await db.insert(noticeDismissals).values({
        userId,
        noticeKey: notice.key,
        fingerprint: notice.fingerprint,
        mutedUntil: new Date(now.getTime() + 60_000),
      });

      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);
      // The key carries the account, so the other org's notice is a different
      // row entirely and stays visible.
      const elsewhere = await collectNotices({
        db,
        userId,
        accountId: second.organizationId,
        now,
      });
      expect(elsewhere).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collectNotices — instance notices", () => {
  const restart: InstanceNotice = {
    id: "restart",
    kind: "serverRestarting",
    level: "info",
    message: "The server is restarting.",
    fingerprint: "restart",
    dismissible: false,
  };

  afterEach(() => {
    resetInstanceNoticesForTests();
  });

  it("raises per account with an account-scoped key, and clears", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      raiseInstanceNotice(restart);
      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([
        {
          key: `serverRestarting:${organizationId}:restart`,
          kind: "serverRestarting",
          level: "info",
          message: "The server is restarting.",
          fingerprint: "restart",
          dismissible: false,
        },
      ]);
      expect(await collectNotices({ db, userId, accountId: null, now })).toEqual([]);

      clearInstanceNotice("restart");
      expect(await collectNotices({ db, userId, accountId: organizationId, now })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sorts ahead of an account warning whatever its level", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "ada@example.com",
        password: "password12345",
        handle: "ada",
        organizationHandle: "ada-org",
      });
      await seedSharedProject(db, organizationId);
      await setGitEmail(db, userId, "shared@example.com");
      await addMember(db, organizationId, {
        handle: "bob",
        email: "bob@example.com",
        gitEmail: "shared@example.com",
      });
      raiseInstanceNotice(restart);

      // The bar renders [0] and counts the rest: the restart must be [0].
      const notices = await collectNotices({ db, userId, accountId: organizationId, now });
      expect(notices.map((n) => n.kind)).toEqual(["serverRestarting", "duplicateGitEmail"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the store on globalThis so every module copy shares it", () => {
    raiseInstanceNotice(restart);
    const slot = (globalThis as { __uncInstanceNotices?: Map<string, InstanceNotice> })
      .__uncInstanceNotices;
    expect(slot?.get("restart")).toEqual(restart);
  });
});

describe("registerNoticeSource", () => {
  const quiet = () => Promise.resolve([]);

  it("rejects a malformed name, a built-in kind and a kind another source claimed", () => {
    expect(() => registerNoticeSource({ kinds: ["Bad"], run: quiet })).toThrow(/Invalid/);
    expect(() => registerNoticeSource({ kinds: ["a:b"], run: quiet })).toThrow(/Invalid/);
    expect(() => registerNoticeSource({ kinds: [`a${"b".repeat(64)}`], run: quiet })).toThrow(
      /Invalid/,
    );
    expect(() => registerNoticeSource({ kinds: ["duplicateGitEmail"], run: quiet })).toThrow(
      /built in/,
    );
    const unregister = registerNoticeSource({ kinds: ["downstreamA"], run: quiet });
    try {
      expect(() =>
        registerNoticeSource({ kinds: ["downstreamB", "downstreamA"], run: quiet }),
      ).toThrow(/already registered/);
    } finally {
      unregister();
    }
    // The failed registration claimed nothing.
    registerNoticeSource({ kinds: ["downstreamB"], run: quiet })();
  });

  it("keeps the registry on globalThis so every module copy shares it", () => {
    const source = { kinds: ["downstreamA"], run: quiet };
    const unregister = registerNoticeSource(source);
    try {
      const slot = (globalThis as Record<symbol, NoticeSource[] | undefined>)[
        Symbol.for("unc.notices.sources")
      ];
      expect(slot).toEqual([source]);
    } finally {
      unregister();
    }
  });
});

describe("collectNotices — provider delivery degradation", () => {
  it("is quiet below three and scopes one safe notice per account and provider to every member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffoldTask } = await import("../helpers/fixtures");
      const { integrationProviderHealth } = await import("@/server/db/schema");
      const owner = await scaffoldTask(db);
      const other = await scaffoldTask(db);
      const member = await addMember(db, owner.accountId, {
        handle: "delivery-member",
        email: "delivery-member@test.local",
      });
      for (const count of [0, 1, 2, 3]) {
        await db
          .insert(integrationProviderHealth)
          .values({
            accountId: owner.accountId,
            provider: "gitlab",
            consecutiveFailures: count,
            episodeStartedAt: now,
          })
          .onConflictDoUpdate({
            target: [integrationProviderHealth.accountId, integrationProviderHealth.provider],
            set: { consecutiveFailures: count },
          });
        const notices = await collectNotices({
          db,
          userId: owner.userId,
          accountId: owner.accountId,
          now,
        });
        expect(notices).toHaveLength(count < 3 ? 0 : 1);
      }
      const expected = [
        {
          key: `providerDeliveryDegraded:${owner.accountId}:gitlab`,
          kind: "providerDeliveryDegraded",
          level: "warning",
          message: "Deliveries to GitLab are failing.",
          fingerprint: now.toISOString(),
        },
      ];
      expect(
        await collectNotices({ db, userId: owner.userId, accountId: owner.accountId, now }),
      ).toEqual(expected);
      expect(await collectNotices({ db, userId: member, accountId: owner.accountId, now })).toEqual(
        expected,
      );
      expect(
        await collectNotices({ db, userId: other.userId, accountId: other.accountId, now }),
      ).toEqual([]);
      expect(await collectNotices({ db, userId: owner.userId, accountId: null, now })).toEqual([]);
      await db.insert(integrationProviderHealth).values({
        accountId: owner.accountId,
        provider: "github",
        consecutiveFailures: 3,
        episodeStartedAt: now,
      });
      expect(
        (await collectNotices({ db, userId: owner.userId, accountId: owner.accountId, now }))
          .map((notice) => notice.key)
          .sort(),
      ).toEqual(
        [
          `providerDeliveryDegraded:${owner.accountId}:github`,
          `providerDeliveryDegraded:${owner.accountId}:gitlab`,
        ].sort(),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("mutes only the viewer and episode, clears on success, and re-raises a new episode before the mute expires", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffoldTask } = await import("../helpers/fixtures");
      const { integrationProviderHealth } = await import("@/server/db/schema");
      const owner = await scaffoldTask(db);
      const member = await addMember(db, owner.accountId, {
        handle: "delivery-observer",
        email: "delivery-observer@test.local",
      });
      await db.insert(integrationProviderHealth).values({
        accountId: owner.accountId,
        provider: "gitlab",
        consecutiveFailures: 3,
        episodeStartedAt: now,
      });
      const [notice] = await collectNotices({
        db,
        userId: owner.userId,
        accountId: owner.accountId,
        now,
      });
      expect(notice).toBeDefined();
      if (!notice) throw new Error("missing provider notice");
      await db.insert(noticeDismissals).values({
        userId: owner.userId,
        noticeKey: notice.key,
        fingerprint: notice.fingerprint,
        mutedUntil: new Date(now.getTime() + 86400000),
      });
      await db.update(integrationProviderHealth).set({ consecutiveFailures: 4 });
      expect(
        await collectNotices({ db, userId: owner.userId, accountId: owner.accountId, now }),
      ).toEqual([]);
      expect(await collectNotices({ db, userId: member, accountId: owner.accountId, now })).toEqual(
        [notice],
      );
      await db
        .update(integrationProviderHealth)
        .set({ consecutiveFailures: 0, episodeStartedAt: null, lastSuccessAt: now });
      expect(await collectNotices({ db, userId: member, accountId: owner.accountId, now })).toEqual(
        [],
      );
      const next = new Date(now.getTime() + 60000);
      await db
        .update(integrationProviderHealth)
        .set({ consecutiveFailures: 3, episodeStartedAt: next });
      expect(
        await collectNotices({ db, userId: owner.userId, accountId: owner.accountId, now: next }),
      ).toEqual([{ ...notice, fingerprint: next.toISOString() }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("external failure notices", () => {
  it("applies task privacy before admin/participant external-failure notice keys and URLs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffoldTask, updateTaskPolicy } = await import("../helpers/fixtures");
      const {
        tasks,
        taskParticipants,
        externalFailureCauses: causes,
        externalFailureBlockedWork: links,
      } = await import("@/server/db/schema");
      const { externalFailureBlockedSource } =
        await import("@/server/notices/checks/external-failure-blocked");
      const f = await scaffoldTask(db, { withWorker: false });
      const admin = await addMember(db, f.accountId, {
        handle: "privateadmin",
        email: "privateadmin@example.com",
      });
      await db.update(members).set({ role: "admin" }).where(eq(members.userId, admin));
      const participant = await addMember(db, f.accountId, {
        handle: "privateparticipant",
        email: "privateparticipant@example.com",
      });
      await db
        .insert(taskParticipants)
        .values({ taskId: f.taskId, userId: participant, role: "participant" });
      await db.insert(causes).values({
        id: "private-cause",
        accountId: f.accountId,
        projectId: f.projectId,
        system: "git",
        scopeKey: "private",
        credentialKey: "test",
        workKind: "task_effects:test",
        blockedAt: now,
      });
      await db.insert(links).values({
        causeId: "private-cause",
        workKind: "task_effects",
        workId: "private",
        taskId: f.taskId,
        projectId: f.projectId,
        blockedAt: now,
      });
      const run = (userId: string) =>
        externalFailureBlockedSource.run({ db, userId, accountId: f.accountId, now });
      expect(await run(admin)).toHaveLength(1);
      expect(await run(participant)).toHaveLength(1);
      await updateTaskPolicy(db, f.taskId, { kind: "manager" });
      const ownerNotices = await run(f.userId);
      expect(ownerNotices).toHaveLength(1);
      expect(ownerNotices[0]?.key).toContain(f.taskId);
      expect(await run(admin)).toEqual([]);
      expect(await run(participant)).toEqual([]);
      await db.update(tasks).set({ workflowId: null }).where(eq(tasks.id, f.taskId));
      expect(await run(f.userId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("groups by provider-task, caps admin notices, restricts participants and removes cleared groups", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffoldTask } = await import("../helpers/fixtures");
      const {
        externalFailureCauses: causes,
        externalFailureBlockedWork: links,
        taskParticipants,
      } = await import("@/server/db/schema");
      const { externalFailureBlockedSource } =
        await import("@/server/notices/checks/external-failure-blocked");
      const { registerExternalWorkKind } = await import("@/server/external-failure");
      const f = await scaffoldTask(db, { withWorker: false });
      const participant = await addMember(db, f.accountId, {
        handle: "participant",
        email: "participant@example.com",
      });
      const outsider = await addMember(db, f.accountId, {
        handle: "outsider",
        email: "outsider@example.com",
      });
      await db
        .insert(taskParticipants)
        .values({ taskId: f.taskId, userId: participant, role: "participant" });
      for (const [index, system] of ["github", "github", "slack", "gitlab", "mcp"].entries()) {
        const id = `external-${String(index)}`;
        await db.insert(causes).values({
          id,
          accountId: f.accountId,
          projectId: f.projectId,
          system,
          scopeKey: id,
          credentialKey: "test",
          workKind: "forge_ci_read:readCommitChecks",
          disposition: "access",
          message: "RAW_SECRET",
          hint: "RAW_SECRET",
          blockedAt: new Date(now.getTime() + index),
        });
        if (index < 2)
          await db.insert(links).values({
            causeId: id,
            workKind: "task_effects",
            workId: id,
            taskId: f.taskId,
            projectId: f.projectId,
            blockedAt: now,
          });
      }
      const run = (userId: string) =>
        externalFailureBlockedSource.run({ db, userId, accountId: f.accountId, now });
      const { externalFailureRouter } = await import("@/server/trpc/routers/external-failure");
      const caller = (userId: string) =>
        externalFailureRouter.createCaller({
          db,
          session: {
            session: {
              id: "test",
              userId,
              token: "test",
              createdAt: now,
              updatedAt: now,
              expiresAt: new Date(now.getTime() + 86400000),
              activeOrganizationId: f.accountId,
            },
            user: {
              id: userId,
              name: "viewer",
              email: "viewer@example.com",
              emailVerified: true,
              image: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
      const projectFailures = await caller(participant).listForProject({ projectId: f.projectId });
      expect(projectFailures.failures).toHaveLength(3);
      expect(JSON.stringify(projectFailures)).not.toContain("RAW_SECRET");
      await expect(caller(participant).retry({ causeId: "external-0" })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await db.insert(causes).values({
        id: "operator",
        accountId: null,
        system: "storage",
        scopeKey: "operator",
        credentialKey: "operator",
        workKind: "storage_delete:DeleteObject",
        blockedAt: now,
      });
      await expect(caller(f.userId).retry({ causeId: "operator" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const admin = await run(f.userId);
      expect(admin).toHaveLength(3);
      expect(admin.every((notice) => notice.action?.type === "externalFailureRetry")).toBe(true);
      const mine = await run(participant);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.action).toBeUndefined();
      expect(mine[0]?.href).toBeTruthy();
      expect(JSON.stringify(mine)).not.toContain("RAW_SECRET");
      expect(await run(outsider)).toEqual([]);
      registerExternalWorkKind("forge_ci_read", {
        settleOutstanding: () => Promise.resolve(),
        unblock: () => Promise.resolve(),
      });
      const noticeKey = mine[0]?.key;
      if (!noticeKey) throw new Error("expected grouped notice");
      await caller(f.userId).retry({ noticeKey });
      expect(await run(participant)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
