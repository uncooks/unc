import { replaceVerifiedPatSlot } from "@/server/git/pat-lifecycle";
import { seedTestGitPat } from "../helpers/secrets";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  registerExternalWorkKind,
} from "@/server/external-failure";
import { validateGitCredentialEnvelope } from "@/server/git/credentials";
import { GitProviderError } from "@/server/git/errors";
import { externalFailureCauses, externalFailureCredentialEpochs } from "@/server/db/schema";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import {
  releaseTestAccountKeys,
  seedAccount,
  seedSecret,
  sealTestSecret,
  provisionTestAccountKeys,
  openTestSecret,
} from "../helpers/secrets";
import {
  createTestDatabase,
  destroyTestDatabase,
  type TestDb,
  observeTestDatabase,
} from "../helpers/db";
import {
  deleteSecrets,
  getEnvelope,
  getEnvelopeWithIdentity,
  listEnvelopes,
  sealedEnvelopeRowsSql,
  decodeSealedEnvelopeRows,
  listProjection,
  mcpSecretProjection,
  putSealedSecret,
  SECRET_NAMES,
  secretExistsSql,
} from "@/server/kbs/secrets-store";
import { gitTokenBinding, mcpSecretBinding } from "@/lib/sealed-secret";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { accounts, secrets, accountKeys, members, users } from "@/server/db/schema";
import { type PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { accountRouter } from "@/server/trpc/routers/account";
import { createTRPCContext } from "@/server/trpc/context";
import { getAuth } from "@/server/auth/auth";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { runtimeKeySetFingerprint } from "@/server/kbs/runtime-key-set";

describe("secrets-store", () => {
  let db: TestDb;
  let pglite: PGlite;

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    await seedAccount(db, { id: "owner", slug: "owner" });
    await seedAccount(db, { id: "other", slug: "other" });
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  const identity = { scope: "project", scopeId: "project", name: "git_token" } as const;
  const plaintext = "synthetic-project-token";

  async function stored() {
    return seedSecret(db, { ...identity, accountId: "owner", plaintext });
  }

  it.each(["pat", "gitlab_bot"] as const)(
    "fences and clears %s failures atomically on token replacement",
    async (kind) => {
      const bot = { scope: "account" as const, scopeId: "bot", name: SECRET_NAMES.gitlabBotToken };
      const origin = "https://github.com";
      const patId =
        kind === "pat"
          ? await seedTestGitPat(db, {
              accountId: "owner",
              gitProvider: "github",
              origin,
              repositories: [],
              plaintext,
            })
          : null;
      const replace = async (value: string) => {
        if (patId) {
          const token = await sealTestSecret(db, "owner", value, gitTokenBinding(origin));
          await db.transaction((tx) => replaceVerifiedPatSlot(tx, "owner", patId, token));
        } else await seedSecret(db, { ...bot, accountId: "owner", plaintext: value });
      };
      await replace(plaintext);
      const [secret] = await db.select().from(secrets);
      if (!secret) throw new Error("secret missing");
      const credentialKey = kind === "pat" ? `pat:${secret.id}` : "gitlab_bot:bot";
      registerExternalWorkKind("forge_publish", {
        settleOutstanding: () => Promise.resolve(),
        unblock: () => Promise.resolve(),
      });
      const key = {
        accountId: "owner",
        system: "github" as const,
        scopeKey: "repo:github:github.com:7",
        workKind: "forge_publish:push",
        credentialKey,
      };
      const admission = await externalCauseGate(db, key);
      await recordExternalFailure(
        db,
        externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
      );
      await replace("replacement-token");
      expect((await db.select().from(externalFailureCauses))[0]).toMatchObject({
        blockedAt: null,
        firstFailedAt: null,
        episode: 1,
      });
      expect((await db.select().from(externalFailureCredentialEpochs))[0]?.epoch).toBe(2);
      expect(
        await recordExternalFailure(
          db,
          externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
        ),
      ).toBeNull();
    },
  );
  describe("sealed secrets store", () => {
    it("stores ciphertext and returns a projection with no ciphertext, kid or plaintext", async () => {
      const sealed = await stored();
      const [row] = await db.select().from(secrets);
      expect(row).toMatchObject({
        accountId: "owner",
        ...identity,
        kid: sealed.envelope.kid,
        ciphertext: `${sealed.envelope.enc}.${sealed.envelope.ct}`,
        last4: "oken",
      });
      expect(JSON.stringify(row)).not.toContain(plaintext);
      expect(await getEnvelope(db, identity)).toEqual(sealed.envelope);
      expect(await listEnvelopes(db, "project", "project")).toEqual({ git_token: sealed.envelope });
      const projection = await listProjection(db, "project", "project");
      expect(projection).toEqual([{ name: "git_token", last4: "oken", updatedAt: row?.updatedAt }]);
      expect(projection[0]?.updatedAt).toBeInstanceOf(Date);
      expect(await openTestSecret(db, "owner", sealed.envelope)).toBe(plaintext);
      await expect(openTestSecret(db, "other", sealed.envelope)).rejects.toThrow("belong");
    });

    it("keeps runtime env names independent from account PAT slots", async () => {
      const slot = {
        scope: "runtime" as const,
        scopeId: "runtime",
        name: SECRET_NAMES.gitPatToken,
      };
      const value = await seedSecret(db, { ...slot, accountId: "owner", plaintext });
      expect(await getEnvelope(db, slot)).toEqual(value.envelope);
    });

    it("binds an account gitlab_bot_token as a git token and refuses an MCP binding", async () => {
      const botIdentity = {
        scope: "account",
        scopeId: "integration-bot",
        name: SECRET_NAMES.gitlabBotToken,
      } as const;
      const wrong = await sealTestSecret(
        db,
        "owner",
        "glpat-synthetic-bot",
        mcpSecretBinding("mcp-header", "https://gitlab.example.test", "gitlab_bot_token"),
      );
      await expect(
        putSealedSecret(db, { ...botIdentity, accountId: "owner", ...wrong }),
      ).rejects.toThrow(
        "Invalid secret binding: sealed for purpose mcp-header, expected git-token",
      );
      const sealed = await sealTestSecret(
        db,
        "owner",
        "glpat-synthetic-bot",
        gitTokenBinding("https://gitlab.example.test"),
      );
      await putSealedSecret(db, { ...botIdentity, accountId: "owner", ...sealed });
      expect(await getEnvelope(db, botIdentity)).toEqual(sealed.envelope);
      expect(sealed.envelope.bind).toEqual({
        purpose: "git-token",
        target: "https://gitlab.example.test",
        label: "",
      });
      expect(await listProjection(db, "account", "integration-bot")).toEqual([
        expect.objectContaining({ name: "gitlab_bot_token", last4: "-bot" }),
      ]);
      expect(mcpSecretProjection(await listProjection(db, "account", "integration-bot"))).toEqual({
        bearerToken: null,
        staticHeaders: [],
        env: [],
      });
      await deleteSecrets(db, "account", "integration-bot", [SECRET_NAMES.gitlabBotToken]);
      expect(await getEnvelope(db, botIdentity)).toBeNull();
    });

    it("replaces one secret without duplicating its identity and keeps the row id", async () => {
      await stored();
      const [before] = await db.select().from(secrets);
      const replacement = await seedSecret(db, {
        ...identity,
        accountId: "owner",
        plaintext: "replacement-token-value",
      });
      const rows = await db.select().from(secrets);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(before?.id);
      expect(rows[0]?.last4).toBe("alue");
      expect(rows[0]?.updatedAt.getTime()).toBeGreaterThanOrEqual(before?.updatedAt.getTime() ?? 0);
      expect(await getEnvelope(db, identity)).toEqual(replacement.envelope);
    });

    it("advances stored authority versions within one transaction and across clock rollback", async () => {
      const sealed = await stored();
      await db.update(secrets).set({ updatedAt: new Date(Date.now() + 60_000) });
      await db.transaction(async (tx) => {
        const first = await getEnvelopeWithIdentity(tx, identity);
        await putSealedSecret(tx, { ...identity, accountId: "owner", ...sealed });
        const second = await getEnvelopeWithIdentity(tx, identity);
        await putSealedSecret(tx, { ...identity, accountId: "owner", ...sealed });
        const third = await getEnvelopeWithIdentity(tx, identity);
        expect(second?.secretId).toBe(first?.secretId);
        expect(third?.secretId).toBe(first?.secretId);
        expect(second?.secretUpdatedAt.localeCompare(first?.secretUpdatedAt ?? "")).toBe(1);
        expect(third?.secretUpdatedAt.localeCompare(second?.secretUpdatedAt ?? "")).toBe(1);
        expect(third?.envelope).toEqual(sealed.envelope);
      });
    });

    it("rejects another account's key and a scope identity owned by another account", async () => {
      const owner = await stored();
      const other = await sealTestSecret(db, "other", "other-account-secret");
      const before = await db.select().from(secrets);
      await expect(
        putSealedSecret(db, { ...identity, accountId: "owner", ...other }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        putSealedSecret(db, {
          ...identity,
          accountId: "owner",
          ...owner,
          envelope: { ...owner.envelope, kid: "missing-key" },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        putSealedSecret(db, { ...identity, accountId: "other", ...owner }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        putSealedSecret(db, { ...identity, accountId: "other", ...other }),
      ).rejects.toThrow("another account");
      expect(await db.select().from(secrets)).toEqual(before);
    });

    it("keeps retiring-key reads and refuses writes sealed to the retiring generation", async () => {
      const old = await stored();
      await db.transaction((tx) => new LocalKbsBroker(tx).rotateAccountKey(tx, "owner"));
      expect(await openTestSecret(db, "owner", old.envelope)).toBe(plaintext);
      await expect(
        putSealedSecret(db, { ...identity, accountId: "owner", ...old }),
      ).rejects.toThrow("active");
      expect(await getEnvelope(db, identity)).toEqual(old.envelope);
    });

    it("arms retiring-key writes without bypassing backoff or replacing a claim", async () => {
      const old = await stored();
      await db.transaction((tx) => new LocalKbsBroker(tx).rotateAccountKey(tx, "owner"));
      const retryAt = new Date(Date.now() + 60_000);
      await db
        .update(accountKeys)
        .set({
          resealDueAt: null,
          resealRetryNotBefore: retryAt,
          resealClaimToken: "live-reseal-claim",
          resealClaimUntil: retryAt,
        })
        .where(eq(accountKeys.id, old.envelope.kid));
      await putSealedSecret(
        db,
        { ...identity, accountId: "owner", ...old },
        { allowRetiringKey: true },
      );
      const [key] = await db.select().from(accountKeys).where(eq(accountKeys.id, old.envelope.kid));
      expect(key).toMatchObject({
        resealDueAt: retryAt,
        resealRetryNotBefore: retryAt,
        resealClaimToken: "live-reseal-claim",
        resealClaimUntil: retryAt,
      });
    });

    it("fences an OAuth refresh settlement's retiring-allowed puts FOR UPDATE once", async () => {
      const url = "https://mcp.example.test";
      const access = await sealTestSecret(
        db,
        "owner",
        "synthetic-access",
        mcpSecretBinding("mcp-oauth-access", url),
      );
      const refresh = await sealTestSecret(
        db,
        "owner",
        "synthetic-refresh",
        mcpSecretBinding("mcp-oauth-refresh", url),
      );
      const observer = observeTestDatabase(pglite);
      await observer.db.transaction(async (tx) => {
        await putSealedSecret(
          tx,
          {
            accountId: "owner",
            scope: "account",
            scopeId: "integration",
            name: SECRET_NAMES.mcpOauthAccessToken,
            ...access,
          },
          { allowRetiringKey: true },
        );
        await putSealedSecret(
          tx,
          {
            accountId: "owner",
            scope: "account",
            scopeId: "integration",
            name: SECRET_NAMES.mcpOauthRefreshToken,
            ...refresh,
          },
          { allowRetiringKey: true },
        );
      });
      const locks = observer.queries.filter(
        (query) =>
          query.sql.includes('from "account_keys"') && /for (share|update)/.test(query.sql),
      );
      expect(locks).toHaveLength(1);
      expect(locks[0]?.sql).toContain("for update");
    });
    it("refuses a SHARE to UPDATE fence upgrade within the same transaction", async () => {
      await expect(
        db.transaction(async (tx) => {
          await lockAccountKeyGenerations(tx, "owner");
          await lockAccountKeyGenerations(tx, "owner", "update");
        }),
      ).rejects.toThrow("cannot upgrade");
    });

    it.each(["retire_requested", "retired"] as const)(
      "refuses %s keys even for retiring-allowed writes and git credentials",
      async (phase) => {
        const old = await stored();
        const broker = new LocalKbsBroker(db);
        await db.transaction((tx) => broker.rotateAccountKey(tx, "owner"));
        await db
          .update(accountKeys)
          .set(
            phase === "retired"
              ? { status: "retired", retiredAt: new Date() }
              : { retireRequestedAt: new Date() },
          )
          .where(eq(accountKeys.id, old.envelope.kid));
        await expect(
          putSealedSecret(
            db,
            { ...identity, accountId: "owner", ...old },
            { allowRetiringKey: true },
          ),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          validateGitCredentialEnvelope(db, {
            accountId: "owner",
            repoUrl: old.envelope.bind.target,
            envelope: old.envelope,
          }),
        ).rejects.toMatchObject({
          name: "CredentialKeyRetiredError",
          errorClass: "credential_key_retired",
        });
        if (phase === "retired") {
          const released = await releaseTestAccountKeys(db, "owner");
          try {
            expect(released.some((key) => key.kid === old.envelope.kid)).toBe(false);
          } finally {
            for (const key of released) key.privateKey.fill(0);
          }
        }
      },
    );

    it.each(["name", "scopeId"] as const)("refuses an empty %s without writing", async (field) => {
      const sealed = await sealTestSecret(db, "owner", plaintext);
      await expect(
        putSealedSecret(db, { ...identity, [field]: "", accountId: "owner", ...sealed }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.select().from(secrets)).toEqual([]);
    });

    it("refuses an invalid envelope or last4 without replacing the stored value", async () => {
      const sealed = await stored();
      const before = await db.select().from(secrets);
      await expect(
        putSealedSecret(db, {
          ...identity,
          accountId: "owner",
          ...sealed,
          envelope: { ...sealed.envelope, enc: "invalid" },
        }),
      ).rejects.toThrow();
      await expect(
        putSealedSecret(db, { ...identity, accountId: "owner", ...sealed, last4: "too-long" }),
      ).rejects.toThrow();
      expect(await db.select().from(secrets)).toEqual(before);
    });

    it("uses identical scope and envelope validation in a combined preparation", async () => {
      await stored();
      await seedSecret(db, {
        scope: "runtime",
        scopeId: "project",
        name: "ENV",
        accountId: "owner",
        plaintext,
      });
      await seedSecret(db, {
        scope: "runtime",
        scopeId: "foreign",
        name: "FOREIGN",
        accountId: "owner",
        plaintext,
      });
      const read = async () => {
        const [row] = await db
          .select({ rows: sealedEnvelopeRowsSql("runtime", "project") })
          .from(sql`(SELECT 1) AS preparation`);
        if (!row) throw new Error("missing preparation");
        return decodeSealedEnvelopeRows(row.rows).get("project") ?? {};
      };
      expect(await read()).toEqual(await listEnvelopes(db, "runtime", "project"));
      expect(Object.keys(await read())).toEqual(["ENV"]);
      await db.update(secrets).set({ ciphertext: "malformed" }).where(eq(secrets.name, "ENV"));
      await expect(read()).rejects.toThrow("Invalid stored secret envelope");
      await expect(listEnvelopes(db, "runtime", "project")).rejects.toThrow(
        "Invalid stored secret envelope",
      );
    });

    it("isolates scope and scopeId, sorts projections and deletes only selected identities", async () => {
      await stored();
      for (const location of [
        { scope: "project", scopeId: "project", name: "aaa" },
        { scope: "runtime", scopeId: "project", name: "git_token" },
        { scope: "project", scopeId: "elsewhere", name: "git_token" },
      ] as const)
        await seedSecret(db, { ...location, accountId: "owner", plaintext });
      expect((await listProjection(db, "project", "project")).map((row) => row.name)).toEqual([
        "aaa",
        "git_token",
      ]);
      await deleteSecrets(db, "project", "project", []);
      expect(await db.select().from(secrets)).toHaveLength(4);
      await deleteSecrets(db, "project", "project", ["aaa", "absent"]);
      expect(await getEnvelope(db, { ...identity, name: "aaa" })).toBeNull();
      expect(await getEnvelope(db, identity)).not.toBeNull();
      await deleteSecrets(db, "project", "project");
      expect(await getEnvelope(db, identity)).toBeNull();
      expect(await db.select().from(secrets)).toHaveLength(2);
    });

    it("returns empty results for missing identities and correlates presence to the outer row", async () => {
      expect(await getEnvelope(db, identity)).toBeNull();
      expect(await listProjection(db, "project", "missing")).toEqual([]);
      expect(await listEnvelopes(db, "project", "missing")).toEqual({});
      await seedSecret(db, { ...identity, scopeId: "owner", accountId: "owner", plaintext });
      const rows = await db
        .select({
          id: accounts.id,
          present: secretExistsSql("project", sql`${accounts.id}`, "git_token"),
        })
        .from(accounts)
        .orderBy(accounts.id);
      expect(rows).toEqual([
        { id: "other", present: false },
        { id: "owner", present: true },
      ]);
    });

    it.each(["no-separator", "x.y.z", ".x", "x.", "invalid.invalid"])(
      "fails closed on corrupt stored ciphertext %s",
      async (ciphertext) => {
        await stored();
        await db.update(secrets).set({ ciphertext }).where(eq(secrets.scopeId, "project"));
        await expect(getEnvelope(db, identity)).rejects.toThrow();
        await expect(listEnvelopes(db, "project", "project")).rejects.toThrow();
      },
    );
  });
});

describe("broker", () => {
  let db: TestDb;
  let pglite: PGlite;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  describe("local broker transaction and failure boundaries", () => {
    it("rolls back a newly provisioned account key with the caller's transaction", async () => {
      await expect(
        db.transaction(async (tx) => {
          await tx
            .insert(accounts)
            .values({ id: "rolled-back", slug: "rolled-back", createdAt: new Date() });
          await provisionTestAccountKeys(tx, "rolled-back");
          throw new Error("synthetic caller rollback");
        }),
      ).rejects.toThrow("caller rollback");
      expect(await db.select().from(accounts)).toEqual([]);
      expect(await db.select().from(accountKeys)).toEqual([]);
    });

    it("rolls back retirement and replacement together with the caller's transaction", async () => {
      const account = await seedAccount(db, { slug: "owner" });
      const before = await db.select().from(accountKeys);
      await expect(
        db.transaction(async (tx) => {
          await new LocalKbsBroker(tx).rotateAccountKey(tx, account.id);
          throw new Error("synthetic caller rollback");
        }),
      ).rejects.toThrow("caller rollback");
      expect(await db.select().from(accountKeys)).toEqual(before);
      expect((await new LocalKbsBroker(db).publicKey(account.id)).kid).toBe(before[0]?.id);
    });

    it("refuses unknown accounts without minting orphan keys", async () => {
      const broker = new LocalKbsBroker(db);
      await expect(db.transaction((tx) => broker.provisionAccount(tx, "missing"))).rejects.toThrow(
        "Account not found",
      );
      await expect(db.transaction((tx) => broker.rotateAccountKey(tx, "missing"))).rejects.toThrow(
        "Account not found",
      );
      await expect(broker.publicKey("missing")).rejects.toThrow("not provisioned");
      expect(await db.select().from(accountKeys)).toEqual([]);
    });

    it("refuses rotation and release with a missing root without changing stored keys", async () => {
      const account = await seedAccount(db, { slug: "owner" });
      const before = await db.select().from(accountKeys);
      const broker = new LocalKbsBroker(db);
      vi.stubEnv("LOCAL_KBS_MASTER_KEY", undefined);
      await expect(db.transaction((tx) => broker.rotateAccountKey(tx, account.id))).rejects.toThrow(
        "LOCAL_KBS_MASTER_KEY",
      );
      await expect(releaseTestAccountKeys(db, account.id)).rejects.toThrow("LOCAL_KBS_MASTER_KEY");
      expect(await db.select().from(accountKeys)).toEqual(before);
    });

    it("fails closed on a different wrapping root or corrupt stored private key", async () => {
      const account = await seedAccount(db, { slug: "owner" });
      vi.stubEnv("LOCAL_KBS_MASTER_KEY", "34".repeat(32));
      await expect(releaseTestAccountKeys(db, account.id)).rejects.toThrow();
      vi.unstubAllEnvs();
      await db
        .update(accountKeys)
        .set({ privateKeyWrapped: "invalid" })
        .where(eq(accountKeys.accountId, account.id));
      await expect(releaseTestAccountKeys(db, account.id)).rejects.toThrow();
    });

    it("rejects a malformed runtime recipient key before releasing anything", async () => {
      const account = await seedAccount(db, { slug: "owner" });
      await expect(
        new LocalKbsBroker(db).release(account.id, {
          kind: "runtime",
          runtimePublicKey: "invalid",
        }),
      ).rejects.toThrow();
    });
  });
});

describe("account-public-key", () => {
  let db: TestDb;
  let pglite: PGlite;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  async function authenticated() {
    const signed = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "key-reader@example.com",
      password: "password12345",
      handle: "key-reader",
      organizationHandle: "key-reader",
    });
    const ctx = await createTRPCContext(signed.headers);
    ctx.db = db;
    return { ...signed, caller: accountRouter.createCaller(ctx) };
  }

  describe("account.publicKey", () => {
    it("returns exactly the active public key, including after rotation and without an available root", async () => {
      const { organizationId, caller } = await authenticated();
      const broker = new LocalKbsBroker(db);
      const before = await caller.publicKey({ accountId: organizationId });
      const next = await db.transaction((tx) => broker.rotateAccountKey(tx, organizationId));
      expect(next.kid).not.toBe(before.kid);
      vi.stubEnv("LOCAL_KBS_MASTER_KEY", undefined);
      expect(await caller.publicKey({ accountId: organizationId })).toEqual({
        accountId: organizationId,
        kid: next.kid,
        publicKey: next.publicKey,
      });
    });

    it("allows an ordinary member of a second account without changing the active account", async () => {
      const { caller, userId } = await authenticated();
      const account = await seedAccount(db, { slug: "second-account" });
      await db.insert(members).values({
        id: "second-membership",
        userId,
        organizationId: account.id,
        role: "member",
        createdAt: new Date(),
      });
      const key = await new LocalKbsBroker(db).publicKey(account.id);
      expect(await caller.publicKey({ accountId: account.id })).toEqual({
        accountId: account.id,
        kid: key.kid,
        publicKey: key.publicKey,
      });
    });

    it("rejects an outsider and unauthenticated callers", async () => {
      const { caller } = await authenticated();
      const account = await seedAccount(db, { slug: "outsider-account" });
      await expect(caller.publicKey({ accountId: account.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        accountRouter.createCaller({ db, session: null }).publicKey({ accountId: account.id }),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    });

    it("does not provision a missing key on a public-key read", async () => {
      const { caller, userId } = await authenticated();
      await db
        .insert(accounts)
        .values({ id: "bare-account", slug: "bare-account", createdAt: new Date() });
      await db.insert(members).values({
        id: "bare-member",
        userId,
        organizationId: "bare-account",
        role: "member",
        createdAt: new Date(),
      });
      await expect(caller.publicKey({ accountId: "bare-account" })).rejects.toThrow(
        "not provisioned",
      );
    });
  });
});

describe("runtime-key-set", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads fingerprints in one metadata query across ownership, rotation and removal", async () => {
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", "ab".repeat(32));
    const { db, pglite } = await createTestDatabase();
    try {
      await db
        .insert(accounts)
        .values({ id: "account", slug: "fingerprint-account", createdAt: new Date() });
      await db.insert(users).values({
        id: "user",
        name: "User",
        email: "fingerprint@example.test",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(members).values({
        id: "member",
        organizationId: "account",
        userId: "user",
        role: "member",
        createdAt: new Date(),
      });
      const broker = new LocalKbsBroker(db);
      const key = await db.transaction((tx) => broker.provisionAccount(tx, "account"));
      const accountRuntime = await createTestRuntime(db, {
        accountId: "account",
      });
      const userRuntime = await createTestRuntime(db, {
        assigneeUserId: "user",
        accountId: "account",
      });
      const observer = observeTestDatabase(pglite);
      const read = async (runtimeId: string) => {
        observer.queries.length = 0;
        const actual = await runtimeKeySetFingerprint(observer.db, runtimeId);
        expect(actual).not.toBeNull();
        expect(observer.queries).toHaveLength(1);
        expect(observer.queries[0]?.sql.toLowerCase()).not.toContain("private_key_wrapped");
        return actual;
      };
      const encoded = (keys: [string, string][]) => JSON.stringify({ accountId: "account", keys });
      const initial = encoded([[key.kid, "active"]]);
      expect(await read(accountRuntime.runtimeId)).toBe(initial);
      expect(await read(userRuntime.runtimeId)).toBe(initial);
      const rotated = await db.transaction((tx) => broker.rotateAccountKey(tx, "account"));
      const generations: [string, string][] = [key.kid, rotated.kid]
        .sort()
        .map((kid) => [kid, kid === key.kid ? "retiring" : "active"]);
      expect(await read(accountRuntime.runtimeId)).toBe(encoded(generations));
      expect(await read(userRuntime.runtimeId)).toBe(encoded(generations));
      expect(await runtimeKeySetFingerprint(db, "missing")).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Git credential resolver boundary", () => {
  it("keeps project git-token envelope reads inside the resolver", () => {
    const root = fileURLToPath(new URL("../../src", import.meta.url));
    const allowed = new Set([
      "server/git/credentials.ts",
      "server/git/gitlab-bot/coverage.ts",
      "server/db/dev-seed.ts",
      "server/trpc/routers/e2e.ts",
    ]);
    const violations: string[] = [];
    const scan = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          scan(path);
          continue;
        }
        if (!/\.tsx?$/.test(entry.name)) continue;
        const name = relative(root, path);
        if (allowed.has(name)) continue;
        const source = ts.createSourceFile(
          path,
          readFileSync(path, "utf8"),
          ts.ScriptTarget.Latest,
          true,
        );
        const loaders = new Set(["getEnvelope", "listEnvelopes"]);
        for (const statement of source.statements) {
          if (!ts.isImportDeclaration(statement)) continue;
          const bindings = statement.importClause?.namedBindings;
          if (!bindings || !ts.isNamedImports(bindings)) continue;
          for (const item of bindings.elements)
            if (loaders.has(item.propertyName?.text ?? item.name.text)) loaders.add(item.name.text);
        }
        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node)) {
            const callee = ts.isIdentifier(node.expression)
              ? node.expression.text
              : ts.isPropertyAccessExpression(node.expression)
                ? node.expression.name.text
                : "";
            const text = node.arguments.map((arg) => arg.getText(source)).join(",");
            const readsGitToken =
              /git_token|gitlab_bot_token|SECRET_NAMES\s*\.\s*(gitToken|gitlabBotToken)/.test(text);
            const listsProjectSecrets =
              /["']project["']/.test(text) && callee.includes("Envelopes");
            if (loaders.has(callee) && (readsGitToken || listsProjectSecrets))
              violations.push(
                `${name}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`,
              );
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
    };
    scan(root);
    expect(violations).toEqual([]);
  });
});
