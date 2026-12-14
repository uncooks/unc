import { persistRuntimeStoreReport } from "@/server/kbs/account-custody";
import { runtimeKeySetDigest } from "@/server/kbs/runtime-key-set";
import { putSealedSecret } from "@/server/kbs/secrets-store";
import { sealSecret, gitTokenBinding } from "@/lib/sealed-secret";
import { RESERVED_ACCOUNT_SLUGS, SLUG_REGEX } from "@/lib/slug-regex";
import { GLOBAL_ROUTE_SEGMENTS } from "@/lib/global-route-segments";
import { scaffoldTask } from "../helpers/fixtures";
import { gitPushRequests, projects, secrets } from "@/server/db/schema";
import { beforeEach } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import * as releaseAuthority from "@/server/kbs/release-authority-client";
import {
  createTestTrusteeKeyPair,
  signTestAccountKeyBundle,
  TEST_TRUSTEE_URL,
} from "../fixtures/kbs";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { runtimes, kbsAccountCreations } from "@/server/db/schema";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { getAuth } from "@/server/auth/auth";
import { accounts, accountKeys, members } from "@/server/db/schema";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { createAccount } from "@/server/account/create-account";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { must } from "../helpers/assert";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetServerEnvCache();
});

describe("account.create", () => {
  it("refuses reserved and overlength account slugs and global project slugs on create and rename", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "slug-validation@example.com",
        password: "password12345",
        handle: "slug-validator",
        organizationHandle: "slug-allowed",
      });
      const caller = appRouter.createCaller(await createTRPCContext(headers));
      for (const slug of [...RESERVED_ACCOUNT_SLUGS, "a".repeat(64)]) {
        await expect(caller.account.create({ slug }), slug).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
        await expect(
          caller.account.updateSlug({ accountId: organizationId, slug }),
          slug,
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }

      const project = must(
        await caller.project.createForAccount({ accountId: organizationId, slug: "docs" }),
        "non-global project",
      );
      for (const slug of GLOBAL_ROUTE_SEGMENTS) {
        if (!SLUG_REGEX.test(slug)) continue;
        await expect(
          caller.project.createForAccount({ accountId: organizationId, slug }),
          slug,
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(caller.project.update({ id: project.id, slug }), slug).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists personal organization order and refuses foreign, duplicate and incomplete lists", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const alice = await signUpAndCreateOrganization({
        auth,
        email: "order-a@example.com",
        password: "password12345",
        handle: "ordera",
        organizationHandle: "alpha-order",
      });
      const bob = await signUpAndCreateOrganization({
        auth,
        email: "order-b@example.com",
        password: "password12345",
        handle: "orderb",
        organizationHandle: "bob-order",
      });
      const ctx = await createTRPCContext(alice.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const zulu = await caller.account.create({ slug: "zulu-order" });
      await db.insert(members).values({
        id: crypto.randomUUID(),
        userId: bob.userId,
        organizationId: zulu.id,
        role: "member",
        createdAt: new Date(),
      });
      await caller.account.reorder({ orderedIds: [zulu.id, alice.organizationId] });
      expect((await caller.account.listMine()).map((org) => org.id)).toEqual([
        zulu.id,
        alice.organizationId,
      ]);
      const bobContext = await createTRPCContext(bob.headers);
      bobContext.db = db;
      expect(
        (await appRouter.createCaller(bobContext).account.listMine()).map((org) => org.slug),
      ).toEqual(["bob-order", "zulu-order"]);
      await expect(
        caller.account.reorder({ orderedIds: [zulu.id, zulu.id] }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.account.reorder({ orderedIds: [bob.organizationId, zulu.id] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller.account.reorder({ orderedIds: [zulu.id] })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect((await caller.account.listMine()).map((org) => org.id)).toEqual([
        zulu.id,
        alice.organizationId,
      ]);
      await caller.project.createForAccount({ slug: "ordered-project", accountId: zulu.id });
      expect(
        (await caller.project.list()).find((project) => project.accountId === zulu.id)
          ?.accountPosition,
      ).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("inserts an accounts row + owner members row, and is visible via account.listMine", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const {
        headers,
        organizationId: soloOrgId,
        userId,
      } = await signUpAndCreateOrganization({
        auth,
        email: "alice@example.com",
        password: "password12345",
        handle: "alice",
        organizationHandle: "solo-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      // Pre-condition: alice already belongs to solo-org via signUpAndCreateOrganization.
      const beforeList = await caller.account.listMine();
      expect(beforeList.map((o) => o.slug).sort()).toEqual(["solo-org"]);

      const result = await caller.account.create({ slug: "new-org" });
      expect(result.slug).toBe("new-org");
      expect(typeof result.id).toBe("string");

      // accounts row exists.
      const acctRows = await db.select().from(accounts).where(eq(accounts.slug, "new-org"));
      expect(acctRows).toHaveLength(1);
      expect(acctRows[0]?.id).toBe(result.id);
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.accountId, result.id)),
      ).toEqual([expect.objectContaining({ accountId: result.id, status: "active" })]);

      // owner member row exists for alice.
      const memberRows = await db
        .select()
        .from(members)
        .where(eq(members.organizationId, result.id));
      expect(memberRows).toHaveLength(1);
      expect(memberRows[0]?.userId).toBe(userId);
      expect(memberRows[0]?.role).toBe("owner");

      // listMine now shows both.
      const afterList = await caller.account.listMine();
      const slugs = afterList.map((o) => o.slug).sort();
      expect(slugs).toEqual(["new-org", "solo-org"]);

      // solo-org is alice's only personal org; new-org has just alice too, so isPersonal=true.
      const newOrg = afterList.find((o) => o.slug === "new-org");
      expect(newOrg?.role).toBe("owner");
      expect(newOrg?.isPersonal).toBe(true);

      // Sanity: solo-org id matches what fixtures returned.
      expect(afterList.find((o) => o.slug === "solo-org")?.id).toBe(soloOrgId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("provisions ownerless local and remote organizations without creating memberships", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const trustAnchor = createTestTrusteeKeyPair().publicKey;
      const local = must(
        await db.transaction((tx) =>
          createAccount(tx, { slug: "ownerless-local", custody: { kind: "local" } }),
        ),
        "ownerless local account",
      );
      const remote = must(
        await db.transaction((tx) =>
          createAccount(tx, {
            slug: "ownerless-remote",
            custody: { kind: "remote", url: TEST_TRUSTEE_URL, trustAnchor },
          }),
        ),
        "ownerless remote account",
      );
      expect(local).toMatchObject({
        kbsUrl: null,
        kbsAuthorityType: null,
        kbsTrustAnchor: null,
      });
      expect(remote).toMatchObject({
        kbsUrl: TEST_TRUSTEE_URL,
        kbsAuthorityType: "trustee",
        kbsTrustAnchor: trustAnchor,
      });
      expect(await db.select().from(members).where(eq(members.organizationId, local.id))).toEqual(
        [],
      );
      expect(await db.select().from(members).where(eq(members.organizationId, remote.id))).toEqual(
        [],
      );
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.accountId, remote.id)),
      ).toEqual([]);
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.accountId, local.id)),
      ).toEqual([expect.objectContaining({ accountId: local.id, status: "active" })]);

      await expect(
        db.transaction((tx) => createAccount(tx, { slug: local.slug, custody: { kind: "local" } })),
      ).resolves.toBeNull();
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.accountId, local.id)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a duplicate slug with CONFLICT", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers } = await signUpAndCreateOrganization({
        auth,
        email: "bob@example.com",
        password: "password12345",
        handle: "bob",
        organizationHandle: "bob-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await caller.account.create({ slug: "shared-slug" });

      await expect(caller.account.create({ slug: "shared-slug" })).rejects.toBeInstanceOf(
        TRPCError,
      );
      try {
        await caller.account.create({ slug: "shared-slug" });
      } catch (e) {
        expect(e).toBeInstanceOf(TRPCError);
        if (e instanceof TRPCError) {
          expect(e.code).toBe("CONFLICT");
        }
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not change session.activeOrganizationId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId: soloOrgId } = await signUpAndCreateOrganization({
        auth,
        email: "carol@example.com",
        password: "password12345",
        handle: "carol",
        organizationHandle: "carol-org",
      });

      const beforeCtx = await createTRPCContext(headers);
      beforeCtx.db = db;
      expect(beforeCtx.session?.session.activeOrganizationId).toBe(soloOrgId);

      const caller = appRouter.createCaller(beforeCtx);
      await caller.account.create({ slug: "another-org" });

      const afterCtx = await createTRPCContext(headers);
      afterCtx.db = db;
      expect(afterCtx.session?.session.activeOrganizationId).toBe(soloOrgId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([undefined, "", "a".repeat(63), "g".repeat(64)])(
    "refuses creation without a valid master key: %s",
    async (root) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { headers } = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: "refused@example.com",
          password: "password12345",
          handle: "refused",
          organizationHandle: "refused",
        });
        const ctx = await createTRPCContext(headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        const before = {
          accounts: await db.select().from(accounts),
          keys: await db.select().from(accountKeys),
          members: await db.select().from(members),
        };
        vi.stubEnv("LOCAL_KBS_MASTER_KEY", root);
        const refused = caller.account.create({ slug: "blocked-account" });
        await expect(refused).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        await expect(refused).rejects.toThrow(
          "Organization setup is unavailable: this server's key service has no master key configured, so organization keys cannot be provisioned",
        );
        expect(await db.select().from(accounts)).toEqual(before.accounts);
        expect(await db.select().from(accountKeys)).toEqual(before.keys);
        expect(await db.select().from(members)).toEqual(before.members);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rolls back the account and key when provisioning fails after inserting the key", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "rollback@example.com",
        password: "password12345",
        handle: "rollback",
        organizationHandle: "rollback",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const beforeKeys = await db.select().from(accountKeys);
      const beforeMembers = await db.select().from(members);
      const broker = new LocalKbsBroker(db);
      const original = broker.provisionAccount.bind(broker);
      vi.spyOn(LocalKbsBroker.prototype, "provisionAccount").mockImplementationOnce(
        async (tx, accountId) => {
          await original(tx, accountId);
          throw new Error("synthetic key provisioning failure");
        },
      );
      await expect(
        appRouter.createCaller(ctx).account.create({ slug: "rolled-back-account" }),
      ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
      expect(
        await db.select().from(accounts).where(eq(accounts.slug, "rolled-back-account")),
      ).toEqual([]);
      expect(await db.select().from(accountKeys)).toEqual(beforeKeys);
      expect(await db.select().from(members)).toEqual(beforeMembers);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("account remote key custody", () => {
  let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
  let caller: ReturnType<typeof appRouter.createCaller>;
  let ctx: Awaited<ReturnType<typeof createTRPCContext>>;
  let userId: string;
  let authority: ReturnType<typeof createTestTrusteeKeyPair>;
  beforeEach(async () => {
    resetServerEnvCache();
    fixture = await createTestDatabase();
    const session = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "remote@example.com",
      password: "password12345",
      handle: "remote",
      organizationHandle: "local-owner",
    });
    userId = session.userId;
    ctx = await createTRPCContext(session.headers);
    ctx.db = fixture.db;
    caller = appRouter.createCaller(ctx);
    authority = createTestTrusteeKeyPair();
  });
  afterEach(async () => {
    await destroyTestDatabase(fixture.pglite);
  });
  function external() {
    return { kind: "external" as const, url: TEST_TRUSTEE_URL, trustAnchor: authority.publicKey };
  }
  function hostedFetch(mode: "success" | "signature" | "payload" | "unreachable") {
    vi.stubEnv(
      "UNC_HOSTED_KBS",
      JSON.stringify({ url: TEST_TRUSTEE_URL, trustAnchor: authority.publicKey }),
    );
    resetServerEnvCache();
    const original = releaseAuthority.provisionHostedAccountKey;
    const fetchImpl = vi.fn<NonNullable<Parameters<typeof original>[1]>>(async (url) => {
      if (mode === "unreachable") throw new Error("unreachable");
      const accountId = String(url).split("/").at(-2);
      if (!accountId) throw new Error("Invalid fixture URL");
      const bundle = await signTestAccountKeyBundle(
        mode === "payload" ? "wrong-account" : accountId,
        mode === "signature" ? createTestTrusteeKeyPair().privateKey : authority.privateKey,
      );
      return Response.json(bundle);
    });
    vi.spyOn(releaseAuthority, "provisionHostedAccountKey").mockImplementation((id) =>
      original(id, fetchImpl),
    );
    return fetchImpl;
  }
  it("external creation canonicalizes URL, never calls authority, and registers an active signed public key once", async () => {
    const outbound = vi.spyOn(releaseAuthority, "provisionHostedAccountKey");
    const result = await caller.account.create({
      slug: "external",
      kbs: { ...external(), url: "https://TRUSTEE.example.test:443/" },
    });
    expect(outbound).not.toHaveBeenCalled();
    expect(result.warning).toBe("kbs_key_pending");
    expect(await caller.account.kbsStatus({ accountId: result.id })).toMatchObject({
      pending: true,
      hosted: false,
      url: TEST_TRUSTEE_URL,
    });
    await expect(caller.account.publicKey({ accountId: result.id })).rejects.toThrow(
      "kbs_key_pending",
    );
    const bundle = await signTestAccountKeyBundle(result.id, authority.privateKey);
    await expect(caller.account.registerKbsKey({ accountId: result.id, bundle })).resolves.toEqual({
      ok: true,
    });
    expect(await caller.account.publicKey({ accountId: result.id })).toMatchObject({
      accountId: result.id,
      kid: bundle.kid,
      publicKey: bundle.publicKey,
      authority: { signature: bundle.signature, trustAnchor: authority.publicKey },
    });
    expect(
      await fixture.db.select().from(accountKeys).where(eq(accountKeys.accountId, result.id)),
    ).toEqual([
      expect.objectContaining({
        privateKeyWrapped: null,
        authoritySignature: bundle.signature,
        status: "active",
      }),
    ]);
    const runtime = await createTestRuntime(fixture.db, {
      accountId: result.id,
    });
    for (const key of [
      await caller.runtime.envSealingKey({ runtimeId: runtime.runtimeId }),
      await caller.runtime.authSealingKey({ runtimeId: runtime.runtimeId }),
    ])
      expect(key).toMatchObject({
        accountId: result.id,
        kid: bundle.kid,
        authority: { signature: bundle.signature },
      });
    await expect(
      caller.account.registerKbsKey({ accountId: result.id, bundle }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it.each(["private", "curve", "http", "userinfo", "query", "fragment"])(
    "refuses external %s input before insertion",
    async (reason) => {
      const kbs = external();
      const patch =
        reason === "private"
          ? { trustAnchor: { ...authority.publicKey, d: "secret" } }
          : reason === "curve"
            ? { trustAnchor: { ...authority.publicKey, crv: "P-384" } }
            : {
                url: (
                  {
                    http: "http://trustee.example.test",
                    userinfo: "https://user:pass@trustee.example.test",
                    query: TEST_TRUSTEE_URL + "?x=y",
                    fragment: TEST_TRUSTEE_URL + "#frag",
                  } as Record<string, string>
                )[reason],
              };
      await expect(
        caller.account.create({ slug: "invalid-external", kbs: { ...kbs, ...patch } as never }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await fixture.db.select().from(accounts).where(eq(accounts.slug, "invalid-external")),
      ).toHaveLength(0);
      expect(await fixture.db.select().from(kbsAccountCreations)).toHaveLength(0);
    },
  );
  it("rejects bad signatures and wrong-account bundles without activating custody; non-admin cannot register", async () => {
    const result = await caller.account.create({ slug: "external", kbs: external() });
    for (const bundle of [
      await signTestAccountKeyBundle(result.id, createTestTrusteeKeyPair().privateKey),
      await signTestAccountKeyBundle("another-account", authority.privateKey),
    ])
      await expect(
        caller.account.registerKbsKey({ accountId: result.id, bundle }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await caller.account.kbsStatus({ accountId: result.id })).toMatchObject({
      pending: true,
    });
    await fixture.db
      .update(members)
      .set({ role: "member" })
      .where(eq(members.organizationId, result.id));
    const bundle = await signTestAccountKeyBundle(result.id, authority.privateKey);
    await expect(
      caller.account.registerKbsKey({ accountId: result.id, bundle }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await fixture.db.select().from(accountKeys).where(eq(accountKeys.accountId, result.id)),
    ).toHaveLength(0);
  });
  it("hosted success verifies injected fetch response and stores no wrapped private key", async () => {
    const fetchImpl = hostedFetch("success");
    const result = await caller.account.create({ slug: "hosted", kbs: { kind: "hosted" } });
    expect(result.warning).toBeUndefined();
    expect(await caller.account.kbsStatus({ accountId: result.id })).toMatchObject({
      pending: false,
      hosted: true,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `${TEST_TRUSTEE_URL}/unc/v0/accounts/${result.id}/account-key`,
      { method: "POST", redirect: "error" },
      {
        httpsOnly: true,
        maxBodyBytes: 65536,
        totalDeadlineMs: 15000,
        privateHostAllowlist: [{ hostname: "trustee.example.test", cidrs: [] }],
      },
    );
    await expect(caller.account.retryHostedKey({ accountId: result.id })).resolves.toEqual({
      ok: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each(["signature", "payload", "unreachable"] as const)(
    "hosted %s failure stays pending and retry succeeds",
    async (mode) => {
      hostedFetch(mode);
      const result = await caller.account.create({ slug: "hosted", kbs: { kind: "hosted" } });
      expect(result.warning).toBe("kbs_key_pending");
      expect(await caller.account.kbsStatus({ accountId: result.id })).toMatchObject({
        pending: true,
      });
      await expect(caller.account.retryHostedKey({ accountId: result.id })).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      vi.restoreAllMocks();
      const retryFetch = hostedFetch("success");
      await expect(caller.account.retryHostedKey({ accountId: result.id })).resolves.toEqual({
        ok: true,
      });
      expect(retryFetch).toHaveBeenCalledTimes(1);
      expect(await caller.account.kbsStatus({ accountId: result.id })).toMatchObject({
        pending: false,
      });
    },
  );
  it("pending custody refuses Shared and Dedicated creation and account/runtime sealing", async () => {
    const result = await caller.account.create({ slug: "pending", kbs: external() });
    if (!ctx.session) throw new Error("Missing fixture session");
    const pendingCtx = {
      ...ctx,
      session: {
        ...ctx.session,
        session: { ...ctx.session.session, activeOrganizationId: result.id },
      },
    };
    const pendingCaller = appRouter.createCaller(pendingCtx);
    for (const assigneeUserId of [null, userId])
      await expect(
        pendingCaller.runtime.create({ name: "pending", accountId: result.id, assigneeUserId }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: "kbs_key_pending" });
    const runtime = await createTestRuntime(fixture.db, {
      accountId: result.id,
    });
    for (const query of [
      caller.account.publicKey({ accountId: result.id }),
      caller.runtime.envSealingKey({ runtimeId: runtime.runtimeId }),
      caller.runtime.authSealingKey({ runtimeId: runtime.runtimeId }),
    ])
      await expect(query).rejects.toThrow("kbs_key_pending");
    expect(await fixture.db.select().from(runtimes)).toHaveLength(1);
  });
  it("quota survives account deletion and prunes expired rows after the window", async () => {
    for (let i = 0; i < 5; i++) {
      const result = await caller.account.create({ slug: `remote-${i}`, kbs: external() });
      expect(
        await fixture.db
          .select()
          .from(kbsAccountCreations)
          .where(eq(kbsAccountCreations.accountId, result.id)),
      ).toEqual([expect.objectContaining({ userId, accountId: result.id })]);
      await fixture.db.delete(accounts).where(eq(accounts.id, result.id));
    }
    await expect(caller.account.create({ slug: "sixth", kbs: external() })).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect(
      await fixture.db
        .select()
        .from(kbsAccountCreations)
        .where(eq(kbsAccountCreations.userId, userId)),
    ).toHaveLength(5);
    await fixture.db
      .update(kbsAccountCreations)
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where(eq(kbsAccountCreations.userId, userId));
    await expect(
      caller.account.create({ slug: "after-window", kbs: external() }),
    ).resolves.toHaveProperty("id");
    expect(await fixture.db.select().from(kbsAccountCreations)).toHaveLength(1);
  });
  function rotationBundle(bundle: Awaited<ReturnType<typeof signTestAccountKeyBundle>>) {
    return { kid: bundle.kid, publicKey: bundle.publicKey, signature: bundle.signature };
  }
  async function registeredExternal() {
    const account = await caller.account.create({ slug: "rotating", kbs: external() });
    const first = await signTestAccountKeyBundle(account.id, authority.privateKey);
    await caller.account.registerKbsKey({ accountId: account.id, bundle: first });
    const next = await signTestAccountKeyBundle(account.id, authority.privateKey);
    return { accountId: account.id, first, next };
  }
  it("rotates BYO generations atomically, arms reseal, and refuses stale or invalid bundles", async () => {
    const { accountId, first, next } = await registeredExternal();
    await expect(
      caller.account.rotateKbsKey({ accountId, expectedKid: first.kid }),
    ).rejects.toThrow("requires");
    const bad = await signTestAccountKeyBundle(accountId, createTestTrusteeKeyPair().privateKey);
    await expect(
      caller.account.rotateKbsKey({
        accountId,
        expectedKid: first.kid,
        bundle: rotationBundle(bad),
      }),
    ).rejects.toThrow("Invalid");
    await expect(
      caller.account.rotateKbsKey({
        accountId,
        expectedKid: "stale",
        bundle: rotationBundle(next),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller.account.rotateKbsKey({
        accountId,
        expectedKid: first.kid,
        bundle: rotationBundle(first),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const input = { accountId, expectedKid: first.kid, bundle: rotationBundle(next) };
    await caller.account.rotateKbsKey(input);
    await expect(caller.account.rotateKbsKey(input)).resolves.toEqual({ ok: true });
    const rows = await fixture.db
      .select()
      .from(accountKeys)
      .where(eq(accountKeys.accountId, accountId));
    expect(rows).toHaveLength(2);
    const retiring = rows.find((row) => row.id === first.kid);
    expect(retiring?.status).toBe("retiring");
    expect(retiring?.resealDueAt).toBeInstanceOf(Date);
    expect(await caller.account.publicKey({ accountId })).toMatchObject({ kid: next.kid });
    const third = await signTestAccountKeyBundle(accountId, authority.privateKey);
    await expect(
      caller.account.rotateKbsKey({
        accountId,
        expectedKid: next.kid,
        bundle: rotationBundle(third),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await caller.account.kbsStatus({ accountId })).toMatchObject({
      rotation: {
        retiringKid: first.kid,
        oldSecrets: 0,
        pendingPushes: 0,
        converged: true,
        phase: "ready",
      },
    });
  });
  it("requires Trustee custody and account admin for rotation and both retirement actions", async () => {
    const local = await caller.account.create({ slug: "local-rotation" });
    const localKey = await caller.account.publicKey({ accountId: local.id });
    await expect(
      caller.account.rotateKbsKey({ accountId: local.id, expectedKid: localKey.kid }),
    ).rejects.toThrow("no remote KBS");
    const { accountId, first, next } = await registeredExternal();
    await fixture.db
      .update(members)
      .set({ role: "member" })
      .where(eq(members.organizationId, accountId));
    for (const action of [
      () =>
        caller.account.rotateKbsKey({
          accountId,
          expectedKid: first.kid,
          bundle: rotationBundle(next),
        }),
      () => caller.account.retireKbsKey({ accountId, kid: first.kid }),
      () => caller.account.confirmKbsRetirement({ accountId, kid: first.kid }),
    ])
      await expect(action()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      (await caller.account.kbsStatus({ accountId })).generations.map((row) => row.status),
    ).toEqual(["active"]);
  });
  it("requires BYO request then confirmation, and changes the served digest only on retirement status", async () => {
    const { accountId, first, next } = await registeredExternal();
    const { runtimeId } = await createTestRuntime(fixture.db, {
      accountId,
    });
    await fixture.db.transaction((tx) =>
      persistRuntimeStoreReport(tx, runtimeId, accountId, { encrypted: false, tokenKid: null }),
    );
    const before = await runtimeKeySetDigest(fixture.db, runtimeId);
    await caller.account.rotateKbsKey({
      accountId,
      expectedKid: first.kid,
      bundle: rotationBundle(next),
    });
    const rotating = await runtimeKeySetDigest(fixture.db, runtimeId);
    expect(rotating).not.toBe(before);
    await expect(
      caller.account.confirmKbsRetirement({ accountId, kid: first.kid }),
    ).rejects.toThrow("not been requested");
    await expect(caller.account.retireKbsKey({ accountId, kid: next.kid })).rejects.toThrow(
      "not retiring",
    );
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).resolves.toEqual({
      phase: "awaiting_authority",
    });
    expect(await runtimeKeySetDigest(fixture.db, runtimeId)).toBe(rotating);
    expect(await caller.account.kbsStatus({ accountId })).toMatchObject({
      rotation: { phase: "awaiting_authority" },
    });
    // Scope is fixed at creation. A fresh runtime starts with the authority's active generation.
    await expect(
      caller.runtime.create({ name: "fresh", accountId, assigneeUserId: userId }),
    ).resolves.toHaveProperty("id");
    await caller.account.confirmKbsRetirement({ accountId, kid: first.kid });
    expect(await runtimeKeySetDigest(fixture.db, runtimeId)).not.toBe(rotating);
    await expect(
      caller.account.confirmKbsRetirement({ accountId, kid: first.kid }),
    ).resolves.toEqual({ phase: "retired" });
    const status = await caller.account.kbsStatus({ accountId });
    expect(status.rotation).toBeNull();
    const retired = status.generations.find((key) => key.kid === first.kid);
    expect(retired?.status).toBe("retired");
    expect(retired?.retiredAt).toBeInstanceOf(Date);
    const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
    await fixture.db.transaction((tx) =>
      persistRuntimeStoreReport(tx, runtimeId, accountId, { encrypted: true, tokenKid: first.kid }),
    );
    const late = await caller.account.kbsStatus({ accountId });
    expect(late.rotation).toBeNull();
    expect(late.runtimes.find((runtime) => runtime.id === runtimeId)?.state).toBe("old_key");
    expect(logged).toHaveBeenCalled();
  });
  it("blocks retirement on old secrets and on unreported or old-key device reports", async () => {
    const { accountId, first, next } = await registeredExternal();
    const envelope = await sealSecret(first.publicKey, first.kid, "synthetic-env", {
      purpose: "runtime-env",
      target: "",
      label: "TOKEN",
    });
    await putSealedSecret(fixture.db, {
      accountId,
      scope: "runtime",
      scopeId: "env",
      name: "TOKEN",
      envelope,
      last4: null,
    });
    await caller.account.rotateKbsKey({
      accountId,
      expectedKid: first.kid,
      bundle: rotationBundle(next),
    });
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).rejects.toThrow(
      '"oldSecrets":1',
    );
    await fixture.db.delete(secrets).where(eq(secrets.accountId, accountId));
    const { runtimeId } = await createTestRuntime(fixture.db, {
      assigneeUserId: userId,
      accountId,
    });
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).rejects.toThrow(
      '"unconvergedRuntimes":1',
    );
    expect(await caller.account.kbsStatus({ accountId })).toMatchObject({
      runtimes: [expect.objectContaining({ state: "not_reported" })],
    });
    await fixture.db.transaction((tx) =>
      persistRuntimeStoreReport(tx, runtimeId, accountId, { encrypted: true, tokenKid: first.kid }),
    );
    expect(await caller.account.kbsStatus({ accountId })).toMatchObject({
      runtimes: [expect.objectContaining({ state: "old_key" })],
    });
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).rejects.toThrow(
      '"unconvergedRuntimes":1',
    );
    await fixture.db.transaction((tx) =>
      persistRuntimeStoreReport(tx, runtimeId, accountId, { encrypted: true, tokenKid: next.kid }),
    );
    await caller.account.retireKbsKey({ accountId, kid: first.kid });
    const logged = vi.spyOn(console, "error").mockReturnValue(undefined);
    await fixture.db.transaction((tx) =>
      persistRuntimeStoreReport(tx, runtimeId, accountId, { encrypted: true, tokenKid: first.kid }),
    );
    expect(logged).toHaveBeenCalled();
    expect(await caller.account.kbsStatus({ accountId })).toMatchObject({
      runtimes: [expect.objectContaining({ state: "old_key" })],
    });
  });
  it.each(["command", "renewal_command"] as const)(
    "blocks retirement on non-terminal %s snapshots only",
    async (column) => {
      const { accountId, first, next } = await registeredExternal();
      const scaffold = await scaffoldTask(fixture.db, { withWorker: false });
      await fixture.db
        .update(projects)
        .set({ accountId })
        .where(eq(projects.id, scaffold.projectId));
      const envelope = await sealSecret(
        first.publicKey,
        first.kid,
        "synthetic-git",
        gitTokenBinding("https://github.com/example/repo"),
      );
      await caller.account.rotateKbsKey({
        accountId,
        expectedKid: first.kid,
        bundle: rotationBundle(next),
      });
      const snapshot =
        column === "command" ? { gitToken: envelope } : { body: { gitToken: envelope } };
      await fixture.db.execute(
        sql`INSERT INTO git_push_requests (id, task_id, project_id, runtime_id, coordinator_agent_id, repo_url, git_provider, default_branch, branch, origin, timeout_seconds, deadline_at, ${sql.identifier(column)}) VALUES ('pending-push', ${scaffold.taskId}, ${scaffold.projectId}, 'rt', ${scaffold.coordinator.id}, 'https://github.com/example/repo', 'github', 'main', 'work', 'manual', 60, date_trunc('milliseconds', now()) + interval '1 hour', ${JSON.stringify(snapshot)}::jsonb)`,
      );
      await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).rejects.toThrow(
        '"pendingPushes":1',
      );
      await fixture.db
        .update(gitPushRequests)
        .set({ state: "succeeded", completedAt: new Date() })
        .where(eq(gitPushRequests.id, "pending-push"));
      await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).resolves.toEqual({
        phase: "awaiting_authority",
      });
    },
  );
  it("hosted rotation verifies transport binding and retirement resumes after authority failure", async () => {
    hostedFetch("success");
    const { id: accountId } = await caller.account.create({
      slug: "hosted-rotate",
      kbs: { kind: "hosted" },
    });
    const first = await caller.account.publicKey({ accountId });
    const next = await signTestAccountKeyBundle(accountId, authority.privateKey);
    const originalRotate = releaseAuthority.rotateHostedAccountKey;
    const fetchRotate = vi.fn<NonNullable<Parameters<typeof originalRotate>[2]>>(() =>
      Promise.resolve(Response.json({ bundle: next, previousKid: first.kid })),
    );
    vi.spyOn(releaseAuthority, "rotateHostedAccountKey").mockImplementation((id, kid) =>
      originalRotate(id, kid, fetchRotate),
    );
    await caller.account.rotateKbsKey({ accountId, expectedKid: first.kid });
    await caller.account.rotateKbsKey({ accountId, expectedKid: first.kid });
    expect(fetchRotate).toHaveBeenCalledWith(
      `${TEST_TRUSTEE_URL}/unc/v0/accounts/${accountId}/account-key/rotate`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ expectedKid: first.kid }) }),
      expect.objectContaining({ httpsOnly: true, totalDeadlineMs: 15000 }),
    );
    const originalRetire = releaseAuthority.retireHostedAccountKey;
    const fetchRetire = vi
      .fn<NonNullable<Parameters<typeof originalRetire>[2]>>()
      .mockRejectedValueOnce(new Error("unreachable"))
      .mockResolvedValue(Response.json({ retiredKid: first.kid }));
    vi.spyOn(releaseAuthority, "retireHostedAccountKey").mockImplementation((id, kid) =>
      originalRetire(id, kid, fetchRetire),
    );
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).rejects.toThrow(
      "kbs_retirement_pending",
    );
    const [requested] = await fixture.db
      .select()
      .from(accountKeys)
      .where(eq(accountKeys.id, first.kid));
    expect(requested).toMatchObject({ status: "retiring", retiredAt: null });
    expect(requested?.retireRequestedAt).toBeInstanceOf(Date);
    await expect(
      caller.account.confirmKbsRetirement({ accountId, kid: first.kid }),
    ).rejects.toThrow("Hosted");
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).resolves.toEqual({
      phase: "retired",
    });
    await expect(caller.account.retireKbsKey({ accountId, kid: first.kid })).resolves.toEqual({
      phase: "retired",
    });
    expect(fetchRetire).toHaveBeenCalledTimes(2);
  });
});
