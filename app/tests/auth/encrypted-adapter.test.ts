import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Account, DBAdapter } from "better-auth/types";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppSecretError } from "@/server/app-secrets";
import { getAuth } from "@/server/auth/auth";
import { encryptAuthAdapter, withEncryptedAuthTokens } from "@/server/auth/encrypted-adapter";
import { authAdapterSchema, credentialAccounts, users } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must } from "../helpers/assert";

const TOKENS = {
  accessToken: "synthetic-access-船",
  refreshToken: "synthetic-refresh",
  idToken: "synthetic-id-token",
};
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await db.insert(users).values([
    { id: "oauth-user", name: "OAuth user", email: "oauth@example.test" },
    { id: "oauth-other", name: "Other OAuth user", email: "other-oauth@example.test" },
  ]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

async function create(adapter: Pick<DBAdapter, "create">, external = "external-account") {
  return adapter.create<Account>({
    model: "account",
    data: {
      userId: external === "external-account" ? "oauth-user" : "oauth-other",
      accountId: external,
      providerId: "synthetic-provider",
      ...TOKENS,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  });
}
async function stored(id: string) {
  return must(
    (await db.select().from(credentialAccounts).where(eq(credentialAccounts.id, id)))[0],
    "Stored auth account",
  );
}
function assertEnvelopes(row: typeof credentialAccounts.$inferSelect) {
  for (const field of ["accessToken", "refreshToken", "idToken"] as const) {
    expect(row[field]).toMatch(/^as1\.test\./);
    expect(row[field]).not.toBe(TOKENS[field]);
  }
}

it("uses the production Better Auth account create/update/updateMany/find boundary", async () => {
  const { adapter } = await (await getAuth()).$context;
  const first = await create(adapter);
  const second = await create(adapter, "external-second");
  expect(first).toMatchObject(TOKENS);
  assertEnvelopes(await stored(first.id));
  assertEnvelopes(await stored(second.id));
  const changed = await adapter.update<Account>({
    model: "account",
    where: [{ field: "id", value: first.id }],
    update: { accessToken: "changed-access", refreshToken: null, idToken: "" },
  });
  expect(changed).toMatchObject({ accessToken: "changed-access", refreshToken: null, idToken: "" });
  expect((await stored(first.id)).refreshToken).toBeNull();
  expect((await stored(first.id)).idToken).toMatch(/^as1\.test\./);
  for (const id of [first.id, second.id]) {
    const count = await adapter.updateMany({
      model: "account",
      where: [{ field: "id", value: id }],
      update: { refreshToken: "changed-refresh" },
    });
    expect(count).toBe(1);
  }
  expect((await stored(first.id)).refreshToken).toMatch(/^as1\.test\./);
  expect(
    await adapter.updateMany({
      model: "account",
      where: [{ field: "providerId", value: "synthetic-provider" }],
      update: { scope: "bulk-scope" },
    }),
  ).toBe(2);
  expect(
    await adapter.findOne<Account>({ model: "account", where: [{ field: "id", value: first.id }] }),
  ).toMatchObject({ accessToken: "changed-access", refreshToken: "changed-refresh", idToken: "" });
  const found = await adapter.findMany<Account>({
    model: "account",
    where: [{ field: "providerId", value: "synthetic-provider" }],
  });
  expect(found).toHaveLength(2);
  expect(found.find((row) => row.id === second.id)).toMatchObject({
    ...TOKENS,
    refreshToken: "changed-refresh",
  });
});

it("preserves partial selects and null/absent tokens without adding fields", async () => {
  const { adapter } = await (await getAuth()).$context;
  const account = await create(adapter);
  expect(
    await adapter.findOne({
      model: "account",
      where: [{ field: "id", value: account.id }],
      select: ["id", "accessToken"],
    }),
  ).toEqual({ id: account.id, accessToken: TOKENS.accessToken });
  expect(
    await adapter.findMany({
      model: "account",
      where: [{ field: "id", value: account.id }],
      select: ["id"],
    }),
  ).toEqual([{ id: account.id }]);
  const update = await adapter.update({
    model: "account",
    where: [{ field: "id", value: account.id }],
    update: { scope: "read-only" },
  });
  expect(update).toMatchObject(TOKENS);
  const noTokens = await adapter.create<Account>({
    model: "account",
    data: {
      userId: "oauth-user",
      providerId: "synthetic-provider-empty",
      accountId: "no-tokens",
      accessToken: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    select: ["id", "accessToken"],
  });
  expect(noTokens.accessToken).toBeNull();
  expect(noTokens).not.toHaveProperty("refreshToken");
  expect(
    await adapter.findOne({ model: "account", where: [{ field: "id", value: "missing" }] }),
  ).toBeNull();
});

it("wraps the fresh transaction-scoped adapter, including rollback", async () => {
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "synthetic-transaction-secret-32-characters",
    database: withEncryptedAuthTokens(
      drizzleAdapter(db, { provider: "pg", schema: authAdapterSchema, transaction: true }),
    ),
    account: { encryptOAuthTokens: false },
  });
  const { adapter } = await auth.$context;
  const committed = await adapter.transaction(async (child) => {
    const row = await child.create<Account>({
      model: "account",
      data: {
        userId: "oauth-user",
        providerId: "synthetic-provider",
        accountId: "transaction",
        ...TOKENS,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    expect(row).toMatchObject(TOKENS);
    const updated = await child.update<Account>({
      model: "account",
      where: [{ field: "id", value: row.id }],
      update: { accessToken: "transaction-access" },
    });
    expect(updated?.accessToken).toBe("transaction-access");
    expect(
      await child.updateMany({
        model: "account",
        where: [{ field: "id", value: row.id }],
        update: { refreshToken: "transaction-refresh" },
      }),
    ).toBe(1);
    expect(
      await child.findOne({ model: "account", where: [{ field: "id", value: row.id }] }),
    ).toMatchObject({ accessToken: "transaction-access", refreshToken: "transaction-refresh" });
    return row;
  });
  assertEnvelopes(await stored(committed.id));
  await expect(
    adapter.transaction(async (child) => {
      await child.create<Account>({
        model: "account",
        data: {
          userId: "oauth-user",
          providerId: "synthetic-provider-rollback",
          accountId: "rollback",
          ...TOKENS,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
      throw new Error("abort transaction");
    }),
  ).rejects.toThrow("abort transaction");
  expect(
    await db.select().from(credentialAccounts).where(eq(credentialAccounts.accountId, "rollback")),
  ).toEqual([]);
});

it("decrypts fallback account joins for findOne and findMany", async () => {
  const { adapter } = await (await getAuth()).$context;
  const account = await create(adapter);
  const joined = await adapter.findOne<{ id: string; account: Account[] }>({
    model: "user",
    where: [{ field: "id", value: "oauth-user" }],
    join: { account: true },
  });
  expect(joined?.account).toHaveLength(1);
  expect(joined?.account[0]).toMatchObject({ id: account.id, ...TOKENS });
  const many = await adapter.findMany<{ id: string; account: Account[] }>({
    model: "user",
    where: [{ field: "id", value: "oauth-user" }],
    join: { account: true },
  });
  expect(many[0]?.account[0]).toMatchObject(TOKENS);
  assertEnvelopes(await stored(account.id));
});

it("rejects ciphertext transplanted between token columns before returning it", async () => {
  const { adapter } = await (await getAuth()).$context;
  const account = await create(adapter);
  const row = await stored(account.id);
  await db
    .update(credentialAccounts)
    .set({ accessToken: row.refreshToken })
    .where(eq(credentialAccounts.id, account.id));
  await expect(
    adapter.findOne({ model: "account", where: [{ field: "id", value: account.id }] }),
  ).rejects.toThrow(AppSecretError);
});

// Better Auth 1.7.7 native joins pass SQL filters incompatible with Drizzle 1.0.0-rc.4.
// Production keeps native joins disabled; these stubs exercise canonical native results.
it.each(["object", "array", "null"] as const)(
  "decodes canonical joined account %s and leaves other models unchanged",
  async (shape) => {
    const { options } = await getAuth();
    const raw = drizzleAdapter(db, { provider: "pg", schema: authAdapterSchema })(options);
    const adapter = encryptAuthAdapter(raw);
    const account = await create(adapter);
    const ciphertext = await stored(account.id);
    const joined = shape === "null" ? null : shape === "array" ? [ciphertext] : ciphertext;
    vi.spyOn(raw, "findOne").mockResolvedValue({ id: "oauth-user", account: joined });
    const result = await adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "oauth-user" }],
    });
    expect(result).toMatchObject({
      id: "oauth-user",
      account: shape === "null" ? null : shape === "array" ? [TOKENS] : TOKENS,
    });
  },
);

it("rejects invalid token input on every write path without changing persisted ciphertext", async () => {
  const { adapter } = await (await getAuth()).$context;
  const account = await create(adapter);
  const before = await stored(account.id);
  const where = [{ field: "id", value: account.id }];
  await expect(
    adapter.update({ model: "account", where, update: { accessToken: 42 } }),
  ).rejects.toThrow(AppSecretError);
  await expect(
    adapter.updateMany({ model: "account", where, update: { refreshToken: 42 } }),
  ).rejects.toThrow(AppSecretError);
  await expect(
    adapter.incrementOne({ model: "account", where, increment: {}, set: { idToken: 42 } }),
  ).rejects.toThrow(AppSecretError);
  expect(await stored(account.id)).toEqual(before);
});

it("rejects another account's token ciphertext transplanted into a row", async () => {
  const { adapter } = await (await getAuth()).$context;
  const source = await create(adapter);
  const target = await create(adapter, "external-second");
  await db
    .update(credentialAccounts)
    .set({ accessToken: (await stored(source.id)).accessToken })
    .where(eq(credentialAccounts.id, target.id));
  const where = [{ field: "id", value: target.id }];
  await expect(adapter.findOne({ model: "account", where })).rejects.toThrow(AppSecretError);
  await expect(
    adapter.findOne({ model: "account", where, select: ["accessToken"] }),
  ).rejects.toThrow(AppSecretError);
  await expect(
    adapter.findMany({ model: "account", where: [{ field: "userId", value: "oauth-other" }] }),
  ).rejects.toThrow(AppSecretError);
});

it("reads token-only projections through the row identity and returns only selected fields", async () => {
  const { adapter } = await (await getAuth()).$context;
  const account = await create(adapter);
  expect(
    await adapter.findOne({
      model: "account",
      where: [{ field: "id", value: account.id }],
      select: ["accessToken"],
    }),
  ).toEqual({ accessToken: TOKENS.accessToken });
  const created = await adapter.create<Account>({
    model: "account",
    data: {
      userId: "oauth-other",
      providerId: "synthetic-provider",
      accountId: "projected",
      ...TOKENS,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    select: ["id", "refreshToken"],
  });
  expect(created).toEqual({ id: created.id, refreshToken: TOKENS.refreshToken });
});

it("binds updated tokens to the target row and refuses identity changes and multi-row token writes", async () => {
  const { adapter } = await (await getAuth()).$context;
  const first = await create(adapter);
  const second = await create(adapter, "external-second");
  const before = [await stored(first.id), await stored(second.id)];
  await expect(
    adapter.updateMany({
      model: "account",
      where: [{ field: "providerId", value: "synthetic-provider" }],
      update: { refreshToken: "bulk-refresh" },
    }),
  ).rejects.toThrow(AppSecretError);
  await expect(
    adapter.update({
      model: "account",
      where: [{ field: "id", value: first.id }],
      update: { userId: "oauth-other", accessToken: "moved" },
    }),
  ).rejects.toThrow(AppSecretError);
  await expect(
    adapter.update({
      model: "account",
      where: [{ field: "id", value: first.id }],
      update: { accountId: "renamed" },
    }),
  ).rejects.toThrow(AppSecretError);
  expect([await stored(first.id), await stored(second.id)]).toEqual(before);
  expect(
    await adapter.update<Account>({
      model: "account",
      where: [{ field: "id", value: first.id }],
      update: { providerId: "synthetic-provider", accessToken: "relinked" },
    }),
  ).toMatchObject({ accessToken: "relinked" });
  expect(
    await adapter.update({
      model: "account",
      where: [{ field: "id", value: "missing" }],
      update: { accessToken: "nobody" },
    }),
  ).toBeNull();
  // The stored ciphertext opens only under the first row's identity.
  await db
    .update(credentialAccounts)
    .set({ accessToken: (await stored(first.id)).accessToken })
    .where(eq(credentialAccounts.id, second.id));
  await expect(
    adapter.findOne({ model: "account", where: [{ field: "id", value: second.id }] }),
  ).rejects.toThrow(AppSecretError);
});

it("preserves schema checks on pooled and transaction-bound auth adapters", async () => {
  const { createAuthForExecutor } = await import("@/server/auth/auth");
  const { schemaCheckFor } = await import("@better-auth/core/db/internal");
  const auth = await getAuth();
  const context = await auth.$context;
  expect(context.checkSchema).toBeTypeOf("function");
  await context.checkSchema?.();
  await db.transaction(async (tx) => {
    const bound = createAuthForExecutor(tx, auth);
    const child = await bound.$context;
    expect(child.checkSchema).toBeTypeOf("function");
    await child.checkSchema?.();
  });
  const factory = withEncryptedAuthTokens(
    drizzleAdapter(db, { provider: "pg", schema: authAdapterSchema, transaction: true }),
  );
  const adapter = factory(auth.options);
  expect(schemaCheckFor(adapter)).toBeTypeOf("function");
  await adapter.transaction(async (child) => {
    expect(schemaCheckFor(child)).toBeTypeOf("function");
    await schemaCheckFor(child)?.();
  });
});
