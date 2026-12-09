import { eq } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import * as patProvisioning from "@/server/engine/manager-provisioning";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as bootstrap } from "@/app/api/account/bootstrap/route";
import { POST as ensureActive } from "@/app/api/account/ensure-active/route";
import * as activeOrganization from "@/server/auth/active-organization";
import * as authModule from "@/server/auth/auth";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import * as dbClient from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import { members, onboardingProgress, projects } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const password = "password12345";

describePostgres("session active organization across independent backends", () => {
  let env: PostgresTestEnv;
  let keeper: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "active_org_race", schema: { kind: "app" } });
    keeper = await env.session("keeper");
    setTestDb(keeper.db);
  }, 180_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    setTestDb(null);
    resetAuthForTests();
    await env.destroy();
  });

  async function fixture(handle: string) {
    return signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `${handle}@example.test`,
      password,
      handle,
      organizationHandle: `${handle}-org`,
    });
  }

  async function caller(headers: Headers, actor: PostgresSession) {
    const ctx = await createTRPCContext(headers);
    ctx.db = actor.db;
    return appRouter.createCaller(ctx);
  }

  async function sessionOf(userId: string) {
    const [row] = await env.readCommitted<{ id: string; active: string | null }>(
      "SELECT id, active_organization_id AS active FROM sessions WHERE user_id = $1",
      [userId],
    );
    if (!row) throw new Error(`no session for ${userId}`);
    return row;
  }

  async function join(organizationId: string, userId: string, createdAt: Date) {
    const id = crypto.randomUUID();
    await keeper.db
      .insert(members)
      .values({ id, organizationId, userId, role: "member", createdAt });
    return id;
  }

  /**
   * Serve the next `count` route handlers as `user` on the given backends:
   * `getAuth()` itself reads `getDb()`, so the session lookup is stubbed out
   * and each handler's own `getDb()` returns its actor.
   */
  async function routeAs(user: { userId: string }, ...actors: PostgresSession[]) {
    const session = await sessionOf(user.userId);
    const auth = {
      api: {
        getSession: () =>
          Promise.resolve({
            session: { id: session.id, userId: user.userId },
            user: { id: user.userId },
          }),
      },
    };
    vi.spyOn(authModule, "getAuth").mockResolvedValue(auth as never);
    const getDb = vi.spyOn(dbClient, "getDb");
    for (const actor of actors) getDb.mockReturnValueOnce(actor.db);
  }

  it("removal waits for a concurrent activation of the removed organization and moves the session on", async () => {
    const owner = await fixture("owner");
    const target = await fixture("target");
    // The removed organization is the target's earliest membership.
    const memberId = await join(owner.organizationId, target.userId, new Date(0));
    await keeper.query("UPDATE sessions SET active_organization_id = NULL WHERE user_id = $1", [
      target.userId,
    ]);
    const { id: sessionId } = await sessionOf(target.userId);
    const activator = await env.session("activator", { eager: true });
    const remover = await env.session("remover", { eager: true });
    const removeCaller = await caller(owner.headers, remover);
    await routeAs(target, activator);

    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE", [sessionId]);
    const activation = ensureActive(
      new Request("http://localhost/api/account/ensure-active", { method: "POST" }),
    );
    const pending: Promise<PromiseSettledResult<Response | { removed: true }>[]>[] = [
      Promise.allSettled([activation]),
    ];
    let removal: ReturnType<typeof removeCaller.member.remove>;
    try {
      // Activation holds the earliest membership and waits on the session row.
      expect(await env.waitUntilBlocked(activator, { operation: activation })).toContain(
        keeper.pid,
      );
      removal = removeCaller.member.remove({ accountId: owner.organizationId, memberId });
      pending.push(Promise.allSettled([removal]));
      expect(await env.waitUntilBlocked(remover, { operation: removal })).toContain(activator.pid);
    } finally {
      await keeper.query("COMMIT");
      await Promise.all(pending);
    }

    expect(await (await activation).json()).toEqual({
      ok: true,
      organizationId: owner.organizationId,
    });
    await expect(removal).resolves.toEqual({ removed: true });
    expect((await sessionOf(target.userId)).active).toBe(target.organizationId);
  });

  it("removal waits for a bootstrap activating an existing membership and moves the session on", async () => {
    const owner = await fixture("owner");
    const target = await fixture("target");
    const memberId = await join(owner.organizationId, target.userId, new Date());
    const { id: sessionId, active } = await sessionOf(target.userId);
    expect(active).toBe(target.organizationId);
    const bootstrapper = await env.session("bootstrapper", { eager: true });
    const remover = await env.session("remover", { eager: true });
    const removeCaller = await caller(owner.headers, remover);
    await routeAs(target, bootstrapper);

    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE", [sessionId]);
    // The slug exists and the caller is a member: bootstrap only activates it.
    const activation = bootstrap(
      new Request("http://localhost/api/account/bootstrap", {
        method: "POST",
        body: JSON.stringify({ slug: "owner-org" }),
      }),
    );
    const pending: Promise<PromiseSettledResult<Response | { removed: true }>[]>[] = [
      Promise.allSettled([activation]),
    ];
    let removal: ReturnType<typeof removeCaller.member.remove>;
    try {
      expect(await env.waitUntilBlocked(bootstrapper, { operation: activation })).toContain(
        keeper.pid,
      );
      removal = removeCaller.member.remove({ accountId: owner.organizationId, memberId });
      pending.push(Promise.allSettled([removal]));
      expect(await env.waitUntilBlocked(remover, { operation: removal })).toContain(
        bootstrapper.pid,
      );
    } finally {
      await keeper.query("COMMIT");
      await Promise.all(pending);
    }

    expect(await (await activation).json()).toEqual({
      ok: true,
      organizationId: owner.organizationId,
    });
    await expect(removal).resolves.toEqual({ removed: true });
    expect((await sessionOf(target.userId)).active).toBe(target.organizationId);
  });

  async function patFixture() {
    const owner = await fixture("pat-owner");
    const target = await fixture("pat-member");
    const accountId = owner.organizationId;
    const memberId = await join(accountId, target.userId, new Date());
    const { projectId, coordinatorRoleId } = await scaffoldTask(keeper.db, {
      accountId,
      userId: owner.userId,
    });
    await keeper.db
      .update(projects)
      .set({ managerRoleId: coordinatorRoleId })
      .where(eq(projects.id, projectId));
    const host = await patProvisioning.ensureManagerTask(keeper.db, {
      userId: target.userId,
      projectId,
    });
    const issuer = await env.session("pat-issuer", { eager: true });
    const remover = await env.session("pat-remover", { eager: true });
    const memberCaller = await caller(target.headers, issuer);
    const adminCaller = await caller(owner.headers, remover);
    return {
      issuer,
      remover,
      host,
      target,
      projectId,
      accountId,
      create: () => memberCaller.tokens.create({ projectId, label: "Membership-fenced PAT" }),
      remove: () => adminCaller.member.remove({ accountId, memberId }),
      refresh: (id: string) => memberCaller.tokens.refresh({ id }),
    };
  }

  /** Park a real removal after it revoked PATs and deleted the membership, before commit. */
  function parkRemovalBeforeCommit() {
    const removed = barrier();
    const continueRemoval = barrier();
    const repoint = activeOrganization.repointSessionsAfterMembershipRemoval;
    vi.spyOn(activeOrganization, "repointSessionsAfterMembershipRemoval").mockImplementationOnce(
      async (...args) => {
        await repoint(...args);
        removed.release();
        await continueRemoval.wait;
      },
    );
    return { removed, continueRemoval };
  }

  async function revokedAt(tokenId: string) {
    const [token] = await env.readCommitted<{ revoked_at: Date | null }>(
      "SELECT revoked_at FROM user_api_tokens WHERE id = $1",
      [tokenId],
    );
    return token?.revoked_at;
  }

  it.each([false, true])(
    "refuses a PAT refresh that waits on an uncommitted removal (re-invited: %s)",
    async (reinvite) => {
      const pat = await patFixture();
      const { id } = await pat.create();
      const { removed, continueRemoval } = parkRemovalBeforeCommit();
      const removal = pat.remove();
      const removalSettled = Promise.allSettled([removal]);
      let refresh: ReturnType<typeof pat.refresh> | undefined;
      let refreshSettled:
        | Promise<PromiseSettledResult<Awaited<ReturnType<typeof pat.refresh>>>[]>
        | undefined;
      try {
        await Promise.race([removed.wait, removal]);
        refresh = pat.refresh(id);
        refreshSettled = Promise.allSettled([refresh]);
        expect(await env.waitUntilBlocked(pat.issuer, { operation: refresh })).toContain(
          pat.remover.pid,
        );
      } finally {
        continueRemoval.release();
        await removalSettled;
        await refreshSettled;
      }
      await expect(removal).resolves.toEqual({ removed: true });
      if (reinvite) await join(pat.accountId, pat.target.userId, new Date());
      await expect(refresh).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await revokedAt(id)).toBeInstanceOf(Date);
    },
  );

  it("refuses a PAT refresh whose admitted membership was replaced by a re-invite", async () => {
    const pat = await patFixture();
    const { id } = await pat.create();
    const admitted = barrier();
    const continueRefresh = barrier();
    const transaction = pat.issuer.db.transaction.bind(pat.issuer.db);
    vi.spyOn(pat.issuer.db, "transaction").mockImplementationOnce(async (...args) => {
      admitted.release();
      await continueRefresh.wait;
      return transaction(...args);
    });
    const refresh = pat.refresh(id);
    const refreshSettled = Promise.allSettled([refresh]);
    try {
      await Promise.race([admitted.wait, refresh]);
      await expect(pat.remove()).resolves.toEqual({ removed: true });
      await join(pat.accountId, pat.target.userId, new Date());
    } finally {
      continueRefresh.release();
      await refreshSettled;
    }
    await expect(refresh).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await revokedAt(id)).toBeInstanceOf(Date);
  });

  it("revokes a PAT refreshed while removal waits for its membership lock", async () => {
    const pat = await patFixture();
    const { id } = await pat.create();
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM user_api_tokens WHERE id = $1 FOR UPDATE", [id]);
    const refresh = pat.refresh(id);
    const refreshSettled = Promise.allSettled([refresh]);
    let removalSettled:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof pat.remove>>>[]>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(pat.issuer, { operation: refresh })).toContain(keeper.pid);
      const removal = pat.remove();
      removalSettled = Promise.allSettled([removal]);
      expect(await env.waitUntilBlocked(pat.remover, { operation: removal })).toContain(
        pat.issuer.pid,
      );
    } finally {
      await keeper.query("COMMIT");
      await refreshSettled;
      await removalSettled;
    }
    expect((await refresh).rawToken).toMatch(/^unc_pat_/);
    await expect(removalSettled).resolves.toEqual([
      { status: "fulfilled", value: { removed: true } },
    ]);
    await join(pat.accountId, pat.target.userId, new Date());
    expect(await revokedAt(id)).toBeInstanceOf(Date);
  });

  it("revokes a PAT issued while removal waits for its membership lock", async () => {
    const pat = await patFixture();
    await keeper.query("BEGIN");
    await keeper.query(`SELECT id FROM tasks WHERE id = $1 FOR ${TASK_ROW_LOCK.toUpperCase()}`, [
      pat.host.id,
    ]);
    const issuance = pat.create();
    const issuanceSettled = Promise.allSettled([issuance]);
    let removalSettled:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof pat.remove>>>[]>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(pat.issuer, { operation: issuance })).toContain(keeper.pid);
      const removal = pat.remove();
      removalSettled = Promise.allSettled([removal]);
      expect(await env.waitUntilBlocked(pat.remover, { operation: removal })).toContain(
        pat.issuer.pid,
      );
    } finally {
      await keeper.query("COMMIT");
      await issuanceSettled;
      await removalSettled;
    }
    const { id } = await issuance;
    await expect(removalSettled).resolves.toEqual([
      { status: "fulfilled", value: { removed: true } },
    ]);
    await join(pat.accountId, pat.target.userId, new Date());
    const [token] = await env.readCommitted<{ revoked_at: Date | null }>(
      "SELECT revoked_at FROM user_api_tokens WHERE id = $1",
      [id],
    );
    expect(token?.revoked_at).toBeInstanceOf(Date);
  });

  it.each([false, true])(
    "refuses PAT issuance after removal invalidates the admitted membership (rejoined: %s)",
    async (rejoin) => {
      const pat = await patFixture();
      const admitted = barrier();
      const continueIssuance = barrier();
      const removed = barrier();
      const continueRemoval = barrier();
      const ensureManagerTask = patProvisioning.ensureManagerTask;
      vi.spyOn(patProvisioning, "ensureManagerTask").mockImplementationOnce(async (...args) => {
        admitted.release();
        await continueIssuance.wait;
        return ensureManagerTask(...args);
      });
      const repoint = activeOrganization.repointSessionsAfterMembershipRemoval;
      vi.spyOn(activeOrganization, "repointSessionsAfterMembershipRemoval").mockImplementationOnce(
        async (...args) => {
          await repoint(...args);
          removed.release();
          await continueRemoval.wait;
        },
      );
      const issuance = pat.create();
      const issuanceSettled = Promise.allSettled([issuance]);
      let removal: ReturnType<typeof pat.remove> | undefined;
      let removalSettled:
        | Promise<PromiseSettledResult<Awaited<ReturnType<typeof pat.remove>>>[]>
        | undefined;
      try {
        await Promise.race([admitted.wait, issuance]);
        removal = pat.remove();
        removalSettled = Promise.allSettled([removal]);
        await Promise.race([removed.wait, removal]);
        if (rejoin) {
          continueRemoval.release();
          await expect(removal).resolves.toEqual({ removed: true });
          await join(pat.accountId, pat.target.userId, new Date());
        }
        continueIssuance.release();
        if (!rejoin)
          expect(await env.waitUntilBlocked(pat.issuer, { operation: issuance })).toContain(
            pat.remover.pid,
          );
      } finally {
        continueRemoval.release();
        continueIssuance.release();
        await issuanceSettled;
        await removalSettled;
      }
      await expect(removal).resolves.toEqual({ removed: true });
      await expect(issuance).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(
        await env.readCommitted("SELECT id FROM user_api_tokens WHERE project_id = $1", [
          pat.projectId,
        ]),
      ).toEqual([]);
      expect(
        await env.readCommitted("SELECT id FROM agents WHERE task_id = $1", [pat.host.id]),
      ).toEqual([]);
    },
  );

  it("an overlapping removal of the fallback organization moves the session on again", async () => {
    const ownerA = await fixture("owner-a");
    const ownerB = await fixture("owner-b");
    const target = await fixture("target");
    const memberA = await join(ownerA.organizationId, target.userId, new Date(0));
    // B precedes the target's own organization, so it is the first fallback.
    const memberB = await join(ownerB.organizationId, target.userId, new Date(1000));
    await keeper.query("UPDATE sessions SET active_organization_id = $1 WHERE user_id = $2", [
      ownerA.organizationId,
      target.userId,
    ]);
    const removerA = await env.session("remover-a", { eager: true });
    const removerB = await env.session("remover-b", { eager: true });
    const callerA = await caller(ownerA.headers, removerA);
    const callerB = await caller(ownerB.headers, removerB);
    const parked = barrier();
    const repointed = barrier();
    const repoint = activeOrganization.repointSessionsAfterMembershipRemoval;
    vi.spyOn(activeOrganization, "repointSessionsAfterMembershipRemoval").mockImplementationOnce(
      async (...args) => {
        await repoint(...args);
        repointed.release();
        await parked.wait;
      },
    );

    // Removal A repoints the session to B and parks before committing.
    const removalA = callerA.member.remove({
      accountId: ownerA.organizationId,
      memberId: memberA,
    });
    const pending = [Promise.allSettled([removalA])];
    let removalB: ReturnType<typeof callerB.member.remove>;
    try {
      await Promise.race([repointed.wait, removalA]);
      removalB = callerB.member.remove({ accountId: ownerB.organizationId, memberId: memberB });
      pending.push(Promise.allSettled([removalB]));
      expect(await env.waitUntilBlocked(removerB, { operation: removalB })).toContain(removerA.pid);
    } finally {
      parked.release();
      await Promise.all(pending);
    }

    await expect(removalA).resolves.toEqual({ removed: true });
    await expect(removalB).resolves.toEqual({ removed: true });
    expect((await sessionOf(target.userId)).active).toBe(target.organizationId);
  });

  it("a bootstrap retry queued behind the original resumes its committed organization", async () => {
    const user = await fixture("founder");
    await keeper.db.insert(onboardingProgress).values({ userId: user.userId });
    const first = await env.session("first", { eager: true });
    const second = await env.session("second", { eager: true });
    const post = () =>
      bootstrap(
        new Request("http://localhost/api/account/bootstrap", {
          method: "POST",
          body: JSON.stringify({ slug: "founded" }),
        }),
      );
    await routeAs(user, first, second);

    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM onboarding_progress WHERE user_id = $1 FOR UPDATE", [
      user.userId,
    ]);
    const original = post();
    const pending = [Promise.allSettled([original])];
    let retry: ReturnType<typeof post>;
    try {
      expect(await env.waitUntilBlocked(first, { operation: original })).toContain(keeper.pid);
      retry = post();
      pending.push(Promise.allSettled([retry]));
      await env.waitUntilBlockedBy([first, second], keeper);
    } finally {
      await keeper.query("COMMIT");
      await Promise.all(pending);
    }

    const originalResponse = await original;
    const retryResponse = await retry;
    expect(originalResponse.status).toBe(200);
    const body = (await originalResponse.json()) as { organizationId: string };
    expect(retryResponse.status).toBe(200);
    expect(await retryResponse.json()).toEqual({ ok: true, organizationId: body.organizationId });
    expect(
      await env.readCommitted(
        `SELECT
          (SELECT count(*)::int FROM accounts WHERE slug = 'founded') AS accounts,
          (SELECT count(*)::int FROM account_keys WHERE account_id = $1) AS keys,
          (SELECT count(*)::int FROM members WHERE organization_id = $1) AS members,
          (SELECT revision FROM onboarding_progress WHERE user_id = $2) AS revision,
          (SELECT step FROM onboarding_progress WHERE user_id = $2) AS step`,
        [body.organizationId, user.userId],
      ),
    ).toEqual([{ accounts: 1, keys: 1, members: 1, revision: 1, step: "runtime" }]);
    expect((await sessionOf(user.userId)).active).toBe(body.organizationId);
  });
});
