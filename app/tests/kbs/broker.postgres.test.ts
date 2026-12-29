import * as runtimeRows from "@/server/runtime/runtime-row-lock";
import * as authorityGates from "@/server/runtime/authority-gate";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { connectTestRuntime, seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { scaffoldTask } from "../helpers/fixtures";
import { gitPushRequests, accountIntegrations, agents, tasks } from "@/server/db/schema";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import * as remoteCoverage from "@/server/git/remote-connection";
import * as repoRuntime from "@/server/engine/repo-runtime";
import {
  driveGitPush,
  prepareGitPushCredentialRenewal,
  sendGitPushCredentialRenewal,
  startCoordinatorPush,
} from "@/server/engine/git-push-requests";
import * as custody from "@/server/kbs/account-custody";
import { putSealedSecret } from "@/server/kbs/secrets-store";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import { members, secrets } from "@/server/db/schema";
import { runtimeEnvBinding, sealSecret } from "@/lib/sealed-secret";
import { createAccountKeyResealJob } from "@/server/engine/account-key-reseal";
import * as runtimeCommands from "@/server/runtime/commands";
import * as runtimeConnection from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { accountRouter } from "@/server/trpc/routers/account";
import { createTestTrusteeKeyPair, TEST_TRUSTEE_URL } from "../fixtures/kbs";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, assert, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";
import {
  accountKeys,
  accounts,
  runtimes,
  runtimeAuthorityGates,
  users,
  kbsAccountCreations,
} from "@/server/db/schema";
import { LocalKbsBroker, RemoteKbsBroker } from "@/server/kbs/key-broker";
import { rotateTestAccountKey } from "../helpers/kbs-rotation";
import * as hpkeNode from "@/server/kbs/hpke-node";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import { handleHandshakeSignal } from "@/server/runtime/signals/handshake";
import { testSignalContext } from "../helpers/runtime-signal";
import { attestRuntime, releaseRuntimeKeys } from "@/server/kbs/kbs-endpoint";
import * as apiKeyHash from "@/server/runtime/api-key-hash";
import { apiKeyHashDigest, verifyAdmissionToken } from "@/server/kbs/admission-token";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("local broker provisioning locks", () => {
  let env: PostgresTestEnv;
  let holder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "kbs-provision", schema: { kind: "app" } });
    holder = await env.session("account lock holder");
    first = await env.session("first provisioner");
    second = await env.session("second provisioner");
  }, 180_000);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    await env.destroy();
  });

  async function seed() {
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", "ab".repeat(32));
    const accountId = randomUUID();
    await holder.db
      .insert(accounts)
      .values({ id: accountId, slug: accountId, createdAt: new Date() });
    return accountId;
  }

  it("reads an existing active key while another session holds the account lock", async () => {
    const accountId = await seed();
    const broker = new LocalKbsBroker(first.db);
    const key = await first.db.transaction((tx) => broker.provisionAccount(tx, accountId));
    const locked = barrier();
    const release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx.select().from(accounts).where(eq(accounts.id, accountId)).for("update");
      locked.release();
      await release.wait;
    });
    try {
      await locked.wait;
      const existing = await first.db.transaction(async (tx) => {
        await tx.execute("SET LOCAL lock_timeout = '1s'");
        return broker.provisionAccount(tx, accountId);
      });
      expect(existing.kid).toBe(key.kid);
      await env.assertNotBlocked(first);
    } finally {
      release.release();
      await holding;
    }
  });

  it.each([false, true])(
    "rechecks concurrent minting after the first caller rollback=%s",
    async (rollback) => {
      const accountId = await seed();
      const locked = barrier();
      const release = barrier();
      const broker = new LocalKbsBroker(first.db);
      const firstMint = first.db.transaction(async (tx) => {
        const key = await broker.provisionAccount(tx, accountId);
        locked.release();
        await release.wait;
        if (rollback) throw new Error("synthetic caller rollback");
        return key;
      });
      const firstOutcome = firstMint.then(
        (key) => ({ key }),
        (error: Error) => ({ error }),
      );
      await locked.wait;
      const secondMint = second.db.transaction((tx) =>
        new LocalKbsBroker(tx).provisionAccount(tx, accountId),
      );
      try {
        await env.waitUntilBlocked(second);
      } finally {
        release.release();
      }
      const result = await firstOutcome;
      const winner = await secondMint;
      if (rollback) {
        expect(result).toMatchObject({ error: { message: "synthetic caller rollback" } });
      } else {
        expect(result).toMatchObject({ key: { kid: winner.kid } });
      }
      const keys = await env.readCommitted<{ id: string; status: string }>(
        "SELECT id, status FROM account_keys WHERE account_id = $1",
        [accountId],
      );
      expect(keys).toEqual([{ id: winner.kid, status: "active" }]);
      expect(
        await second.db
          .select()
          .from(accountKeys)
          .where(and(eq(accountKeys.accountId, accountId), eq(accountKeys.status, "active"))),
      ).toHaveLength(1);
    },
  );

  it("serializes concurrent remote-account creation at the per-user quota and retains usage after deletion", async () => {
    const userId = randomUUID();
    const [user] = await holder.db
      .insert(users)
      .values({
        id: userId,
        name: "quota-racer",
        email: `${userId}@quota.test`,
      })
      .returning();
    assert(user);
    const limit = 5;
    await holder.db.insert(kbsAccountCreations).values(
      Array.from({ length: limit - 1 }, () => ({
        id: randomUUID(),
        userId,
        accountId: randomUUID(),
      })),
    );
    const authority = createTestTrusteeKeyPair();
    const kbs = {
      kind: "external" as const,
      url: TEST_TRUSTEE_URL,
      trustAnchor: authority.publicKey,
    };
    const racers = [
      first,
      second,
      await env.session("third account creator"),
      await env.session("fourth account creator"),
    ];
    const callerFor = (session: PostgresSession) =>
      accountRouter.createCaller({
        db: session.db,
        session: {
          session: {
            id: randomUUID(),
            userId,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 60_000),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          user,
        },
      });
    const callers = racers.map(callerFor);
    const locked = barrier();
    const release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`kbs-account-create:${userId}`}, 0))`,
      );
      locked.release();
      await release.wait;
    });
    await locked.wait;
    const prefix = `quota-${randomUUID()}`;
    const outcomes = Promise.allSettled(
      callers.map((caller, index) => caller.create({ slug: `${prefix}-${String(index)}`, kbs })),
    );
    try {
      // Witness every independent backend parked on the user quota gate before allowing a winner.
      await env.waitUntilBlockedBy(racers, holder);
    } finally {
      release.release();
      await holding;
      await outcomes;
    }
    const results = await outcomes;
    const successes = results.filter((result) => result.status === "fulfilled");
    const refusals = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(refusals).toHaveLength(racers.length - 1);
    for (const result of refusals)
      expect(result.reason).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    const winner = successes[0];
    assert(winner);
    expect(
      await env.readCommitted<{ n: number }>(
        "SELECT count(*)::int AS n FROM kbs_account_creations WHERE user_id=$1",
        [userId],
      ),
    ).toEqual([{ n: limit }]);
    expect(
      await env.readCommitted<{ n: number }>(
        "SELECT count(*)::int AS n FROM accounts WHERE slug LIKE $1",
        [prefix + "%"],
      ),
    ).toEqual([{ n: 1 }]);
    await holder.db.delete(accounts).where(eq(accounts.id, winner.value.id));
    expect(
      await holder.db.select().from(accounts).where(eq(accounts.id, winner.value.id)),
    ).toHaveLength(0);
    await expect(
      callerFor(first).create({ slug: prefix + "-after-delete", kbs }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(
      await env.readCommitted<{ n: number }>(
        "SELECT count(*)::int AS n FROM kbs_account_creations WHERE user_id=$1",
        [userId],
      ),
    ).toEqual([{ n: limit }]);
  }, 30_000);

  async function runtimeFixture() {
    const accountId = await seed();
    const runtimeId = randomUUID();
    const apiKey = `rt_${randomUUID()}`;
    await holder.db.insert(runtimes).values({
      id: runtimeId,
      accountId,
      name: runtimeId,
      apiKeyHash: hashApiKey(apiKey),
      status: "disconnected",
      availableAdapters: [],
    });
    const pair = await hpkeNode.generateAccountKeyPair();
    const body = {
      "tee-pubkey": { kty: "OKP" as const, crv: "X25519" as const, x: pair.publicKey },
      "tee-evidence": { runtimeId, apiKey, nonce: Buffer.alloc(32).toString("base64url") },
    };
    return { accountId, runtimeId, apiKey, pair, body };
  }

  it.each([
    ["attest", "runtime"],
    ["attest", "gate"],
    ["release", "runtime"],
    ["release", "gate"],
  ] as const)("retries KBS %s silently while the %s row is locked", async (operation, target) => {
    const { accountId, runtimeId, pair, body } = await runtimeFixture();
    await seedRuntimeAuthorityGates(holder.db);
    const admission = operation === "release" ? await attestRuntime(first.db, body, {}) : null;
    const locked = barrier();
    const release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      if (target === "gate") {
        const rows = await tx
          .select({ id: runtimeAuthorityGates.runtimeId })
          .from(runtimeAuthorityGates)
          .where(eq(runtimeAuthorityGates.runtimeId, runtimeId))
          .for("update");
        expect(rows).toEqual([{ id: runtimeId }]);
      } else {
        await tx
          .select({ id: runtimes.id })
          .from(runtimes)
          .where(eq(runtimes.id, runtimeId))
          .for("update");
      }
      locked.release();
      await release.wait;
    });
    const done = Promise.allSettled([holding]);
    const rolledBack = barrier();
    const siteSql = (sql: string) =>
      sql.includes(target === "gate" ? 'from "runtime_authority_gates"' : 'from "runtimes"');
    const trace = instrumentPostgresPool(first.db.$client, {
      observe: ({ type, query }) => {
        if (
          type === "query-end" &&
          query?.kind === "rollback" &&
          rolledBackSkip(trace.queries, siteSql)
        ) {
          rolledBack.release();
        }
      },
    });
    const lock =
      target === "gate"
        ? vi.spyOn(authorityGates, "lockRuntimeAuthorityGates")
        : vi.spyOn(runtimeRows, "claimRuntimeAdmissionRow");
    trace.start();
    let work: ReturnType<typeof attestRuntime> | ReturnType<typeof releaseRuntimeKeys> | undefined;
    try {
      await Promise.race([locked.wait, holding]);
      work = admission
        ? releaseRuntimeKeys(first.db, admission.token, accountId, {})
        : attestRuntime(first.db, body, {});
      const settled = Promise.allSettled([work]);
      await Promise.race([
        rolledBack.wait,
        work.then(() => {
          throw new Error("KBS completed before the held-row refusal rolled back");
        }),
      ]);
      const skipped = rolledBackSkip(trace.queries, siteSql);
      const busy = lock.mock.settledResults.find((result) => result.type === "rejected");
      expect(busy?.value).toBeInstanceOf(RowLockBusyError);
      expect(busy?.value).toMatchObject({
        code: "55P03",
        site: target === "gate" ? "runtime authority gate" : "runtime admission row",
      });
      expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      expect(
        await second.db.select().from(accountKeys).where(eq(accountKeys.accountId, accountId)),
      ).toHaveLength(admission ? 1 : 0);
      release.release();
      await holding;
      const result = await work;
      expect(result.accountId).toBe(accountId);
      if (admission) {
        expect("keys" in result && result.keys).toHaveLength(1);
      } else {
        expect("token" in result && (await verifyAdmissionToken(result.token)).account_id).toBe(
          accountId,
        );
      }
      await settled;
      const retried = trace.queries.find(
        (query) =>
          query.transaction !== skipped?.transaction &&
          query.rowCount === 1 &&
          /for update skip locked/i.test(query.sql) &&
          siteSql(query.sql),
      );
      expect(retried).toBeDefined();
      expect(trace.queries).toContainEqual(
        expect.objectContaining({ kind: "commit", transaction: retried?.transaction }),
      );
      expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
    } finally {
      release.release();
      await done;
      if (work) await Promise.allSettled([work]);
      lock.mockRestore();
      trace.restore();
      pair.privateKey.fill(0);
    }
  });

  it("checks the resource fingerprint before a paused key release and rejects stale WS staging", async () => {
    const { accountId, runtimeId, pair, body } = await runtimeFixture();
    const admission = await attestRuntime(first.db, body, {});
    const originalKey = await new LocalKbsBroker(first.db).publicKey(accountId);
    const released = barrier(),
      resume = barrier();
    const releaseAccountKey = hpkeNode.releaseAccountKey;
    vi.spyOn(hpkeNode, "releaseAccountKey").mockImplementation(async (...args) => {
      const sealed = await releaseAccountKey(...args);
      released.release();
      await resume.wait;
      return sealed;
    });
    const releasing = releaseRuntimeKeys(first.db, admission.token, accountId, {});
    try {
      await released.wait;
      const rotated = await second.db.transaction((tx) => rotateTestAccountKey(tx, accountId));
      expect(rotated.kid).not.toBe(originalKey.kid);
      resume.release();
      const resource = await releasing;
      expect(resource.keys.map((key) => key.kid)).toEqual([originalKey.kid]);
      const ctx = testSignalContext();
      const close = vi.fn();
      ctx.ws.close = close;
      const span = trace.getTracer("test").startSpan("stale-resource-admission");
      try {
        await expect(
          handleHandshakeSignal(
            first.db,
            {
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              runtimeId,
              admission: {
                kind: "local",
                admissionToken: admission.token,
                runtimePublicKey: pair.publicKey,
              },
              connectionId: randomUUID(),
              instanceId: randomUUID(),

              version: "rotation-test",
              availableAdapters: [],
            },
            ctx,
            span,
          ),
        ).resolves.toBeUndefined();
        expect(close).toHaveBeenCalledWith(4001, "readmit");
      } finally {
        span.end();
      }
      expect(
        await env.readCommitted<{ status: string; active_connection_id: string | null }>(
          "SELECT status, active_connection_id FROM runtimes WHERE id=$1",
          [runtimeId],
        ),
      ).toEqual([{ status: "disconnected", active_connection_id: null }]);
    } finally {
      resume.release();
      await releasing;
      pair.privateKey.fill(0);
    }
  });

  it("cannot mint a new-key akh when the API key rotates during attest verification", async () => {
    const { runtimeId, pair, body } = await runtimeFixture();
    const verified = barrier(),
      resume = barrier();
    const verify = apiKeyHash.verifyApiKey;
    vi.spyOn(apiKeyHash, "verifyApiKey").mockImplementation(async (...args) => {
      const valid = await verify(...args);
      verified.release();
      await resume.wait;
      return valid;
    });
    const issuing = attestRuntime(first.db, body, {}).then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    try {
      await verified.wait;
      const newHash = hashApiKey("rotated-key");
      await second.db
        .update(runtimes)
        .set({ apiKeyHash: newHash })
        .where(eq(runtimes.id, runtimeId));
      resume.release();
      const result = await issuing;
      expect(result).toMatchObject({ error: { message: "unauthorized" } });
      if ("value" in result)
        expect((await verifyAdmissionToken(result.value.token)).akh).not.toBe(
          apiKeyHashDigest(newHash),
        );
    } finally {
      resume.release();
      await issuing;
      pair.privateKey.fill(0);
    }
  });

  it.each(["before resource", "after resource"])("fences API-key rotation %s", async (when) => {
    const { accountId, runtimeId, pair, body } = await runtimeFixture();
    try {
      const admission = await attestRuntime(first.db, body, {});
      if (when === "after resource")
        expect(
          (await releaseRuntimeKeys(first.db, admission.token, accountId, {})).keys,
        ).toHaveLength(1);
      await second.db
        .update(runtimes)
        .set({ apiKeyHash: hashApiKey("rotated-key") })
        .where(eq(runtimes.id, runtimeId));
      if (when === "before resource") {
        await expect(
          releaseRuntimeKeys(first.db, admission.token, accountId, {}),
        ).rejects.toMatchObject({ status: 409, code: "stale_admission" });
      } else {
        const span = trace.getTracer("test").startSpan("rotated-api-key");
        const ctx = testSignalContext();
        const close = vi.fn();
        ctx.ws.close = close;
        try {
          await expect(
            handleHandshakeSignal(
              first.db,
              {
                type: "Handshake",
                store: { encrypted: false, tokenKid: null },
                runtimeId,
                admission: {
                  kind: "local",
                  admissionToken: admission.token,
                  runtimePublicKey: pair.publicKey,
                },

                connectionId: randomUUID(),
                instanceId: randomUUID(),
                version: "test",
                availableAdapters: [],
              },
              ctx,
              span,
            ),
          ).resolves.toBeUndefined();
          expect(close).toHaveBeenCalledWith(4001, "readmit");
        } finally {
          span.end();
        }
      }
    } finally {
      pair.privateKey.fill(0);
    }
  });
});

describePostgres("retirement producer fences", () => {
  let env: PostgresTestEnv;
  let holder: PostgresSession;
  let writer: PostgresSession;
  let retire: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "retire-fences", schema: { kind: "app" } });
    holder = await env.session("inventory reader");
    writer = await env.session("inventory producer");
    retire = await env.session("retire tx1");
  }, 180_000);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await env.destroy();
  });

  function observe<T>(operation: Promise<T>) {
    return Promise.allSettled([operation.then(() => undefined)]);
  }

  async function reached<T>(gate: ReturnType<typeof barrier>, operation: Promise<T>) {
    await Promise.race([
      gate.wait,
      operation.then(() => {
        throw new Error("Operation settled before lock-step gate");
      }),
    ]);
  }

  async function seed() {
    const accountId = randomUUID();
    await holder.db.insert(accounts).values({
      id: accountId,
      slug: accountId,
      createdAt: new Date(),
      kbsAuthorityType: "trustee",
      kbsUrl: TEST_TRUSTEE_URL,
      kbsTrustAnchor: createTestTrusteeKeyPair().publicKey,
    });
    const oldKid = randomUUID(),
      activeKid = randomUUID();
    const pair = await hpkeNode.generateAccountKeyPair();
    await holder.db.insert(accountKeys).values([
      {
        id: oldKid,
        accountId,
        status: "retiring",
        authoritySignature: "test",
        publicKey: pair.publicKey,
      },
      {
        id: activeKid,
        accountId,
        status: "active",
        authoritySignature: "test",
        publicKey: pair.publicKey,
      },
    ]);
    pair.privateKey.fill(0);
    const runtimeId = randomUUID();
    await holder.db.insert(runtimes).values({
      id: runtimeId,
      accountId,
      name: runtimeId,
      apiKeyHash: hashApiKey(randomUUID()),
      status: "disconnected",
      availableAdapters: [],
      storeEncrypted: false,
      storeReportedAt: new Date(),
    });
    const userId = randomUUID();
    const [user] = await holder.db
      .insert(users)
      .values({ id: userId, name: "retire admin", email: `${userId}@test.invalid` })
      .returning();
    assert(user);
    await holder.db.insert(members).values({
      id: randomUUID(),
      userId,
      organizationId: accountId,
      createdAt: new Date(),
      role: "admin",
    });
    const caller = runtimeRouter.createCaller({
      db: writer.db,
      session: {
        user,
        session: {
          id: randomUUID(),
          userId,
          token: randomUUID(),
          activeOrganizationId: accountId,
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    });
    const envelope = await sealSecret(
      pair.publicKey,
      oldKid,
      "synthetic-token",
      runtimeEnvBinding("TOKEN"),
    );
    const put = () =>
      putSealedSecret(
        writer.db,
        { accountId, scope: "runtime", scopeId: runtimeId, name: "TOKEN", envelope, last4: "oken" },
        { allowRetiringKey: true },
      );
    const report = () =>
      writer.db.transaction((tx) =>
        custody.persistRuntimeStoreReport(tx, runtimeId, accountId, {
          encrypted: true,
          tokenKid: oldKid,
        }),
      );
    const create = () => caller.create({ name: "fresh-device", accountId });
    return { accountId, oldKid, activeKid, runtimeId, userId, put, report, create, envelope };
  }

  for (const kind of ["put", "create", "report"] as const) {
    it(`${kind} holding the fence first makes retire recheck committed inventory`, async () => {
      const f = await seed();
      const locked = barrier(),
        release = barrier();
      const lock = custody.lockAccountKeyGenerations;
      vi.spyOn(custody, "lockAccountKeyGenerations").mockImplementation(async (...args) => {
        await lock(...args);
        if (args[1] === f.accountId) {
          locked.release();
          await release.wait;
        }
      });
      const producing =
        kind === "report"
          ? writer.db.transaction(async (tx) => {
              await custody.persistRuntimeStoreReport(tx, f.runtimeId, f.accountId, {
                encrypted: true,
                tokenKid: f.oldKid,
              });
              locked.release();
              await release.wait;
            })
          : f[kind]().then(() => undefined);
      const produced = observe(producing);
      let retired: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await reached(locked, producing);
        const retiring = retire.db.transaction((tx) =>
          custody.requestAccountKeyRetirement(tx, f.accountId, f.oldKid),
        );
        retired = observe(retiring);
        await env.waitUntilBlocked(retire, { operation: retiring });
      } finally {
        release.release();
        await produced;
        await retired;
      }
      expect((await produced)[0].status).toBe("fulfilled");
      assert(retired);
      expect((await retired)[0]).toMatchObject({
        status: "rejected",
        reason: { code: "PRECONDITION_FAILED" },
      });
      const status = await custody.accountKeyRotationStatus(holder.db, f.accountId);
      expect(status.generations.find((k) => k.kid === f.oldKid)?.retireRequestedAt).toBeNull();
      if (kind === "put") expect(status.rotation?.oldSecrets).toBe(1);
      if (kind === "report")
        expect(status.runtimes).toContainEqual(
          expect.objectContaining({ id: f.runtimeId, state: "old_key" }),
        );
      if (kind === "create")
        expect(status.runtimes).toContainEqual(
          expect.objectContaining({ name: "fresh-device", state: "not_reported" }),
        );
    });

    it(`${kind} acquiring the fence after tx1 commits revalidates retirement`, async () => {
      const f = await seed();
      const requested = barrier(),
        release = barrier();
      const retiring = retire.db.transaction(async (tx) => {
        await custody.requestAccountKeyRetirement(tx, f.accountId, f.oldKid);
        requested.release();
        await release.wait;
      });
      const retired = observe(retiring);
      let produced: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await requested.wait;
        const producing = f[kind]().then(() => undefined);
        produced = observe(producing);
        await env.waitUntilBlocked(writer, { operation: producing });
      } finally {
        release.release();
        await retired;
        await produced;
      }
      expect((await retired)[0].status).toBe("fulfilled");
      assert(produced);
      const result = (await produced)[0];
      if (kind === "put")
        expect(result).toMatchObject({ status: "rejected", reason: { code: "BAD_REQUEST" } });
      else expect(result?.status).toBe("fulfilled");
      const status = await custody.accountKeyRotationStatus(holder.db, f.accountId);
      expect(status.rotation?.phase).toBe("awaiting_authority");
      if (kind === "put") expect(status.rotation?.oldSecrets).toBe(0);
      if (kind === "report")
        expect(status.runtimes).toContainEqual(
          expect.objectContaining({ id: f.runtimeId, storeKeyKid: f.oldKid, state: "old_key" }),
        );
      if (kind === "create") {
        expect(status.runtimes).toContainEqual(
          expect.objectContaining({ name: "fresh-device", state: "not_reported" }),
        );
        await expect(
          retire.db.transaction((tx) =>
            custody.requestAccountKeyRetirement(tx, f.accountId, f.oldKid),
          ),
        ).resolves.toMatchObject({ retired: false });
      }
    });
  }

  for (const kind of ["freeze", "renewal"] as const) {
    for (const order of ["producer first", "retire first"] as const) {
      it(`${kind}: ${order} rechecks the kid under the fence`, async () => {
        const f = await seed();
        const [retiringKey] = await holder.db
          .select()
          .from(accountKeys)
          .where(eq(accountKeys.id, f.oldKid));
        assert(retiringKey);
        const repoUrl = "https://github.com/rotation/fence";
        const task = await scaffoldTask(holder.db, {
          accountId: f.accountId,
          userId: f.userId,
          repository: { repoUrl, forgeRepoId: "7" },
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: f.runtimeId },
        });
        const [row] = await holder.db.select().from(tasks).where(eq(tasks.id, task.taskId));
        assert(row);
        const pin = await readTaskRepositoryIdentity(holder.db, row);
        await holder.db
          .update(agents)
          .set({
            executionProjectId: task.projectId,
            executionRepo: {
              kind: "git",
              projectId: task.projectId,
              repoUrl: pin.savedUrl,
              effectiveRepoUrl: pin.repoUrl,
              defaultBranch: pin.baseBranch,
              gitProvider: pin.verifiedOwner.provider,
              verifiedOwner: pin.verifiedOwner,
              readOnly: false,
            },
            turnIncarnationId: randomUUID(),
          })
          .where(eq(agents.id, task.coordinator.id));
        await holder.db.insert(accountIntegrations).values({
          id: randomUUID(),
          accountId: f.accountId,
          provider: "github_app",
          externalId: String(
            4242 + (kind === "renewal" ? 2 : 0) + (order === "retire first" ? 1 : 0),
          ),
          displayName: "Pinned push key fence fixture",
          accessMode: "all_projects",
          config: {
            targetLogin: "rotation",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: f.userId,
            coverageSyncedAt: new Date().toISOString(),
            capabilities: {
              events: null,
              appPermissions: null,
              permissions: { contents: "write", workflows: "write", metadata: "read" },
              checkedAt: new Date().toISOString(),
            },
          },
          coverage: [{ repoId: "7", fullName: "rotation/fence", key: "rotation/fence" }],
        });
        const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
          token: "synthetic-installation-push-token",
          expiresAt: new Date(Date.now() + 3_600_000),
          repositorySelection: "selected",
          repositoryIds: [7],
          permissions: { contents: "write", workflows: "write", metadata: "read" },
        });
        await holder.db
          .update(runtimes)
          .set({ capabilities: ["pinned_push_v1"] })
          .where(eq(runtimes.id, f.runtimeId));
        await connectTestRuntime(holder.db, f.runtimeId);
        vi.spyOn(repoRuntime, "sendRepoRuntimeCommand").mockImplementation(
          (_db, _target, command) =>
            Promise.resolve({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: randomUUID(),
              accepted: true,
              ...(command.type === "GitPush"
                ? { result: { pushId: command.pushId, started: true } }
                : {}),
            }),
        );
        const started = await startCoordinatorPush(holder.db, {
          taskId: task.taskId,
          origin: "manual",
        });
        assert(started.started, JSON.stringify(started));
        const pushId = started.pushId;
        const renewalId = randomUUID();
        if (kind === "renewal") {
          const initial = await driveGitPush(holder.db, pushId, { credential: { kind: "token" } });
          expect(initial).toMatchObject({
            state: "running",
            command: { gitToken: { kid: f.activeKid } },
            credentialPrincipal: "github_app",
          });
          expect(
            await holder.db.transaction((tx) =>
              prepareGitPushCredentialRenewal(tx, { runtimeId: f.runtimeId, pushId, renewalId }),
            ),
          ).toBe(true);
        }
        // Model a producer that obtained the old public key immediately before the rotation.
        const brokerKey = vi.spyOn(RemoteKbsBroker.prototype, "publicKey").mockResolvedValue({
          accountId: f.accountId,
          kid: retiringKey.id,
          publicKey: retiringKey.publicKey,
          status: "retiring",
        });
        const produce = () =>
          kind === "freeze"
            ? driveGitPush(writer.db, pushId, { credential: { kind: "token" } })
            : sendGitPushCredentialRenewal(writer.db, {
                runtimeId: f.runtimeId,
                pushId,
                renewalId,
              });
        const locked = barrier(),
          release = barrier();
        let producing: Promise<void>;
        let produced: Promise<PromiseSettledResult<void>[]>,
          retired: Promise<PromiseSettledResult<void>[]>;
        if (order === "producer first") {
          const lock = custody.lockAccountKeyGenerations;
          vi.spyOn(custody, "lockAccountKeyGenerations").mockImplementation(async (...args) => {
            await lock(...args);
            if (args[1] === f.accountId) {
              locked.release();
              await release.wait;
            }
          });
          producing = produce().then(() => undefined);
          produced = observe(producing);
          try {
            await reached(locked, producing);
            const retiring = retire.db.transaction((tx) =>
              custody.requestAccountKeyRetirement(tx, f.accountId, f.oldKid),
            );
            retired = observe(retiring);
            await env.waitUntilBlocked(retire, { operation: retiring });
          } finally {
            release.release();
            await produced;
          }
          assert(retired);
          expect((await retired)[0]).toMatchObject({
            status: "rejected",
            reason: { code: "PRECONDITION_FAILED" },
          });
          expect(
            (await custody.accountKeyRotationStatus(holder.db, f.accountId)).rotation
              ?.pendingPushes,
          ).toBe(1);
        } else {
          // Pause after the advisory check, before either producer owner lock.
          // Coverage locks the account before the key fence, so retirement
          // cannot get to tx1 while the producer holds it.
          const lock = remoteCoverage.lockProjectCoverage;
          vi.spyOn(remoteCoverage, "lockProjectCoverage").mockImplementation(async (...args) => {
            if (args[1] === f.accountId) {
              expect(brokerKey).toHaveBeenCalledWith(f.accountId);
              locked.release();
              await release.wait;
            }
            return lock(...args);
          });
          producing = produce().then(() => undefined);
          produced = observe(producing);
          try {
            await reached(locked, producing);
            await retire.db.transaction((tx) =>
              custody.requestAccountKeyRetirement(tx, f.accountId, f.oldKid),
            );
          } finally {
            release.release();
            await produced;
          }
          const [push] = await holder.db
            .select()
            .from(gitPushRequests)
            .where(eq(gitPushRequests.id, pushId));
          expect(push).toMatchObject({ state: "failed", errorClass: "credential_key_retired" });
          expect(kind === "freeze" ? push?.command : push?.renewalCommand).toBeNull();
        }
        expect((await produced)[0]?.status).toBe("fulfilled");
        expect(mint).toHaveBeenCalledTimes(kind === "renewal" ? 2 : 1);
        expect(brokerKey).toHaveBeenCalledWith(f.accountId);
      });
    }
  }

  it.each(["producer", "custody"] as const)(
    "account FK insertion and NO KEY UPDATE complete with %s first",
    async (first) => {
      const f = await seed();
      const locked = barrier(),
        release = barrier();
      // A distinct FK-bearing row avoids uniqueness contention with the admin membership.
      const userId = randomUUID();
      await holder.db
        .insert(users)
        .values({ id: userId, name: "FK producer", email: `${userId}@test.invalid` });
      const produce = async (tx: Parameters<typeof custody.lockAccountKeyGenerations>[0]) => {
        await tx.insert(members).values({
          id: randomUUID(),
          organizationId: f.accountId,
          userId,
          createdAt: new Date(),
          role: "member",
        });
      };
      const holding = (first === "producer" ? writer : retire).db.transaction(async (tx) => {
        if (first === "producer") {
          await produce(tx);
          await custody.lockAccountKeyGenerations(tx, f.accountId);
        } else {
          await tx.select().from(accounts).where(eq(accounts.id, f.accountId)).for("no key update");
          await custody.lockAccountKeyGenerations(tx, f.accountId, "update");
        }
        locked.release();
        await release.wait;
      });
      const held = observe(holding);
      let otherOutcome: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await locked.wait;
        const other =
          first === "producer"
            ? retire.db.transaction((tx) =>
                custody.requestAccountKeyRetirement(tx, f.accountId, f.oldKid),
              )
            : writer.db.transaction(async (tx) => {
                await produce(tx);
                await custody.lockAccountKeyGenerations(tx, f.accountId);
              });
        otherOutcome = observe(other.then(() => undefined));
        await env.waitUntilBlocked(first === "producer" ? retire : writer, { operation: other });
      } finally {
        release.release();
        await held;
        await otherOutcome;
      }
      assert(otherOutcome);
      expect((await otherOutcome)[0]?.status).toBe("fulfilled");
      expect((await held)[0].status).toBe("fulfilled");
    },
  );

  it.each(["edit", "delete"] as const)(
    "re-seal CAS skips a concurrent %s committed after its snapshot",
    async (mode) => {
      const f = await seed();
      await f.put();
      const [original] = await holder.db
        .select()
        .from(secrets)
        .where(eq(secrets.accountId, f.accountId));
      assert(original);
      const connectionId = randomUUID();
      await holder.db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: connectionId,
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, f.runtimeId));
      const authority = sessionAuthority(f.runtimeId, connectionId, 1);
      vi.spyOn(runtimeConnection, "readyRuntimeSessions").mockReturnValue([
        { runtimeId: f.runtimeId, connectionId, activeConnectionSeq: 1 },
      ]);
      vi.spyOn(runtimeConnection, "authorityForRuntime").mockReturnValue(authority);
      const sent = barrier(),
        resume = barrier();
      checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
        async (_id, command) => {
          assert(command.type === "RewrapAccountSecrets");
          sent.release();
          await resume.wait;
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            accepted: true,
            commandId: randomUUID(),
            result: {
              secrets: command.secrets.map((item) => ({
                id: item.id,
                envelope: { ...item.envelope, kid: command.targetKid },
              })),
              failures: [],
            },
          };
        },
      );
      const job = createAccountKeyResealJob(writer.db);
      const claim = (await job.claim(writer.db, { limit: 100 })).find(
        (row) => row.accountId === f.accountId,
      );
      assert(claim);
      const running = job.run(claim);
      const outcome = observe(running);
      const editedCiphertext = `${f.envelope.enc}.${Buffer.alloc(32, 7).toString("base64url")}`;
      const edited = barrier(),
        commitEdit = barrier();
      let editing: Promise<void> | undefined;
      let editOutcome: Promise<PromiseSettledResult<void>[]> | undefined;
      try {
        await reached(sent, running);
        editing = holder.db.transaction(async (tx) => {
          if (mode === "delete") await tx.delete(secrets).where(eq(secrets.id, original.id));
          else
            await tx
              .update(secrets)
              .set({ ciphertext: editedCiphertext, last4: "edit" })
              .where(eq(secrets.id, original.id));
          edited.release();
          await commitEdit.wait;
        });
        editOutcome = observe(editing);
        await reached(edited, editing);
        resume.release();
        await env.waitUntilBlocked(writer, { operation: running });
      } finally {
        resume.release();
        commitEdit.release();
        await editOutcome;
        await outcome;
      }
      assert(editOutcome);
      expect((await editOutcome)[0]?.status).toBe("fulfilled");
      expect((await outcome)[0].status).toBe("fulfilled");
      const rows = await holder.db.select().from(secrets).where(eq(secrets.id, original.id));
      if (mode === "delete") expect(rows).toEqual([]);
      else
        expect(rows).toEqual([
          expect.objectContaining({ kid: f.oldKid, ciphertext: editedCiphertext, last4: "edit" }),
        ]);
    },
  );
});
