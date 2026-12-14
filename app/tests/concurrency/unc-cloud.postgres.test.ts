import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { setTestDb } from "@/server/db/client";
import { credentialAccounts, uncCloudSync } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { uncCloudRouter } from "@/server/trpc/routers/unc-cloud";
import {
  requestCapabilitiesRefresh,
  runUncCloudCapabilities,
  UNC_CLOUD_SYNC_LEASE_MS,
} from "@/server/unc-cloud/capabilities";
import {
  recordVerifiedCloudGrant,
  runWithUncCloudCallback,
  type VerifiedCloudGrant,
} from "@/server/unc-cloud/callback-context";
import { decryptCloudCredentialToken } from "@/server/unc-cloud/credential";
import { writeUncCloudLink } from "@/server/unc-cloud/link-write";
import { UNC_CLOUD_BASE_SCOPES, UNC_CLOUD_PATHS } from "@/server/unc-cloud/protocol";
import { ensureRegistration, reregister } from "@/server/unc-cloud/registration";
import { readUncCloudSettings } from "@/server/unc-cloud/settings";
import { getUncCloudAccessToken, UncCloudReauthRequiredError } from "@/server/unc-cloud/user-token";
import { must } from "../helpers/assert";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { installTriggerGate } from "../helpers/postgres-lock-probes";
import {
  cloudIdentity,
  cloudMember,
  cloudOwner,
  cloudProvider,
  startCloudProtocolFixture,
} from "../helpers/unc-cloud-protocol";

describePostgres("unc cloud concurrency", () => {
  let fixture: Awaited<ReturnType<typeof startCloudProtocolFixture>>;
  let pg: PostgresTestEnv | undefined;
  let observer: PostgresSession;

  beforeAll(async () => {
    fixture = await startCloudProtocolFixture();
  });

  beforeEach(async () => {
    fixture.reset();
    fixture.boot(fixture.a, "all", "postgres");
    pg = await createPostgresTestEnv({ label: "unc_cloud", schema: { kind: "app" } });
    observer = await pg.session("cloud proof and fixture seed");
    setTestDb(observer.db);
    resetAuthForTests();
  });

  afterEach(async () => {
    setTestDb(null);
    resetAuthForTests();
    vi.unstubAllEnvs();
    resetServerEnvCache();
    await pg?.destroy();
    pg = undefined;
  });

  afterAll(async () => {
    await fixture.shutdown();
  });

  const env = () => must(pg, "Cloud Postgres fixture");
  const remote = () => fixture.fake.control.inspect();
  const calls = () => fixture.endpoints();
  const credential = async (userId: string) =>
    must(
      (
        await observer.db
          .select()
          .from(credentialAccounts)
          .where(eq(credentialAccounts.userId, userId))
      ).find(({ providerId }) => providerId === cloudProvider),
      "Cloud credential",
    );

  async function activate() {
    const result = await ensureRegistration(observer.db);
    if (result.state !== "active") throw new Error(`Cloud activation failed: ${result.state}`);
    const now = new Date();
    const claim = "cloud-concurrency-capabilities";
    await requestCapabilitiesRefresh(observer.db);
    await observer.db.update(uncCloudSync).set({
      claimToken: claim,
      claimExpiresAt: new Date(now.getTime() + UNC_CLOUD_SYNC_LEASE_MS),
    });
    expect(await runUncCloudCapabilities(observer.db, claim, { now })).toHaveProperty("next");
    return result.bundle;
  }

  function person() {
    return getAuth().then((auth) =>
      signUpAndCreateOrganization({
        auth,
        email: "pg-cloud@example.test",
        password: "pg-cloud-password",
        handle: "pg-cloud",
        organizationHandle: "pg-cloud-org",
      }),
    );
  }

  async function linked() {
    await activate();
    const user = await person();
    const flow = await fixture.consent(user.headers, cloudIdentity, {
      reason: "runtimes",
      accountId: user.organizationId,
    });
    expect((await fixture.finish(flow)).pathname).toBe("/done");
    const current = await credential(user.userId);
    await observer.db
      .update(credentialAccounts)
      .set({ accessTokenExpiresAt: new Date(0) })
      .where(eq(credentialAccounts.id, current.id));
    return { user, current };
  }

  it("makes one DCR when two first-registration callers contend through Verify", async () => {
    const first = await env().session("first registration");
    const second = await env().session("contending registration");
    fixture.fake.control.queueFault({ endpoint: "verify", before: "registered-pending" });
    const running = ensureRegistration(first.db);
    const settled = Promise.allSettled([running]);
    try {
      await fixture.reached("registered-pending");
      expect(await readUncCloudSettings(observer.db)).toMatchObject({
        registration_state: "pending",
      });
      await assertSessionConnectionFree(first);
      expect(await ensureRegistration(second.db)).toEqual({ state: "registration_pending" });
      expect(calls()).toEqual(["register", "verify"]);
    } finally {
      fixture.fake.control.releaseBarrier("registered-pending");
      await settled;
    }
    expect(await running).toMatchObject({ state: "active" });
    expect(calls()).toEqual(["register", "verify"]);
    expect(remote().instances).toMatchObject([{ state: "active" }]);
  });

  it("settles the newer generation after both first-link writers pass the missing-row check", async () => {
    const bundle = await activate();
    const user = await person();
    const first = await env().session("generation one");
    const second = await env().session("generation two");
    const keeper = await env().session("before-insert gates");
    const older = await installTriggerGate(
      keeper,
      "credential_accounts",
      "INSERT",
      "NEW.cloud_grant_gen = 1",
    );
    const newer = await installTriggerGate(
      keeper,
      "credential_accounts",
      "INSERT",
      "NEW.cloud_grant_gen = 2",
    );
    await older.close();
    await newer.close();

    function create(session: PostgresSession, gen: number, org: typeof cloudOwner) {
      const gid = `grant-${String(gen)}`;
      const expiresAt = new Date(Date.now() + 600_000);
      const grant: VerifiedCloudGrant = {
        userId: user.userId,
        clientId: bundle.client_id,
        gid,
        expiresAt,
        redirectUri: bundle.registered_url + UNC_CLOUD_PATHS.callback,
        claims: {
          iss: fixture.fake.origin,
          aud: bundle.client_id,
          sub: cloudIdentity.sub,
          exp: Math.floor(expiresAt.getTime() / 1_000),
          unc_org: org.id,
          unc_org_slug: org.slug,
          gid,
          gen,
        },
        token: {
          gid,
          gen,
          access_token: `access-${String(gen)}`,
          refresh_token: `refresh-${String(gen)}`,
          id_token: `id-${String(gen)}`,
          expires_in: 600,
          token_type: "Bearer",
          scope: UNC_CLOUD_BASE_SCOPES.join(" "),
        },
      };
      return runWithUncCloudCallback(() => {
        recordVerifiedCloudGrant(grant);
        return writeUncCloudLink(session.db, {
          kind: "create",
          userId: user.userId,
          accountId: cloudIdentity.sub,
        });
      });
    }

    const a = create(first, 1, cloudOwner);
    let b: ReturnType<typeof create> | undefined;
    void a.catch(() => undefined);
    try {
      expect(await env().waitUntilBlocked(first, { operation: a })).toContain(keeper.pid);
      b = create(second, 2, cloudMember);
      void b.catch(() => undefined);
      expect(await env().waitUntilBlocked(second, { operation: b })).toContain(keeper.pid);
      expect(
        await env().readCommitted(
          "SELECT id FROM credential_accounts WHERE provider_id = 'unc_cloud'",
        ),
      ).toEqual([]);
      await older.open();
      const committed = await a;
      expect(await credential(user.userId)).toMatchObject({ id: committed.id, cloudGrantGen: 1 });
      await newer.open();
      expect(await b).toMatchObject({ id: committed.id, accessToken: "access-2" });
      const stored = await credential(user.userId);
      expect(stored).toMatchObject({
        id: committed.id,
        cloudGrantGen: 2,
        cloudOrgId: cloudMember.id,
      });
      expect(decryptCloudCredentialToken("refreshToken", stored)).toBe("refresh-2");
      expect(
        await env().readCommitted(
          "SELECT id FROM credential_accounts WHERE provider_id = 'unc_cloud'",
        ),
      ).toEqual([{ id: committed.id }]);
    } finally {
      await older.open();
      await newer.open();
      await Promise.allSettled([a, b]);
      await older.drop();
      await newer.drop();
    }
  });

  it("performs one refresh for ten concurrent billing reads with the same expired token", async () => {
    const { user, current } = await linked();
    const context = await createTRPCContext(user.headers);
    const read = (actor: PostgresSession) =>
      uncCloudRouter.createCaller({ ...context, db: actor.db }).billing({
        accountId: user.organizationId,
      });
    const leader = await env().session("refresh winner");
    const contenders = await Promise.all(
      Array.from({ length: 9 }, (_, i) => env().session(`refresh contender ${String(i + 1)}`)),
    );
    fixture.fake.control.queueFault({ endpoint: "token", before: "refresh-wait" });
    const first = read(leader);
    const reads = [first];
    void first.catch(() => undefined);
    try {
      await fixture.reached("refresh-wait");
      for (const actor of contenders) {
        const result = read(actor);
        void result.catch(() => undefined);
        reads.push(result);
      }
      await env().waitUntilBlockedBy(contenders, leader);
      expect(
        remote().requests.filter(({ grantType }) => grantType === "refresh_token"),
      ).toHaveLength(1);
      expect((await credential(user.userId)).accessToken).toBe(current.accessToken);
    } finally {
      fixture.fake.control.releaseBarrier("refresh-wait");
      await Promise.allSettled(reads);
    }
    const results = await Promise.all(reads);
    const updated = await credential(user.userId);
    expect(results).toEqual(
      Array.from({ length: 10 }, () => ({ orgSlug: cloudOwner.slug, canProvision: true })),
    );
    expect(updated.accessToken).not.toBe(current.accessToken);
    expect(remote().requests.filter(({ grantType }) => grantType === "refresh_token")).toHaveLength(
      1,
    );
    expect(calls().filter((endpoint) => endpoint === "billing")).toHaveLength(10);
  });

  it("commits reauth before throwing invalid_grant to the reader", async () => {
    const {
      user: { userId },
      current,
    } = await linked();
    const actor = await env().session("invalid_grant refresh");
    fixture.fake.control.revokeGrant(must(current.cloudGrantId, "Issued grant"));
    const at = new Date();
    await expect(getUncCloudAccessToken(userId, actor.db, { now: at })).rejects.toBeInstanceOf(
      UncCloudReauthRequiredError,
    );
    expect(await credential(userId)).toMatchObject({
      cloudReauthRequiredAt: at,
      accessToken: current.accessToken,
      refreshToken: current.refreshToken,
    });
    const previous = calls();
    await expect(getUncCloudAccessToken(userId, actor.db)).rejects.toBeInstanceOf(
      UncCloudReauthRequiredError,
    );
    expect(calls()).toEqual(previous);
  });

  it("cannot retain a first-link callback from client A across admin Re-register", async () => {
    const clientA = await activate();
    const user = await person();
    const callbackActor = await env().session("old-client callback");
    const admin = await env().session("new-client registration");
    const keeper = await env().session("old-client insert gate");
    const gate = await installTriggerGate(
      keeper,
      "credential_accounts",
      "INSERT",
      "NEW.provider_id = 'unc_cloud'",
    );
    await gate.close();
    setTestDb(callbackActor.db);
    resetAuthForTests();
    const flow = await fixture.consent(user.headers);
    const callback = fixture.finish(flow);
    void callback.catch(() => undefined);
    let replacement: ReturnType<typeof reregister> | undefined;
    try {
      expect(await env().waitUntilBlocked(callbackActor, { operation: callback })).toContain(
        keeper.pid,
      );
      expect(remote().grants).toMatchObject([{ clientId: clientA.client_id, state: "issued" }]);
      replacement = reregister(admin.db);
      void replacement.catch(() => undefined);
      expect(await env().waitUntilBlocked(admin, { operation: replacement })).toContain(
        callbackActor.pid,
      );
      expect(await readUncCloudSettings(observer.db)).toMatchObject({
        client_id: clientA.client_id,
      });
      await gate.open();
      expect(await replacement).toMatchObject({ state: "active" });
      await callback;
      expect((await readUncCloudSettings(observer.db))?.client_id).not.toBe(clientA.client_id);
      expect(
        await env().readCommitted(
          "SELECT id FROM credential_accounts WHERE provider_id = 'unc_cloud'",
        ),
      ).toEqual([]);
    } finally {
      await gate.open();
      await Promise.allSettled([callback, replacement]);
      await gate.drop();
    }
  });
});
