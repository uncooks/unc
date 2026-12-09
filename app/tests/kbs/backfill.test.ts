import { releaseTestAccountKeys, openSealedSecret } from "../helpers/secrets";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { createPgliteDb } from "../helpers/pglite-db";
import { accountKeys, secrets } from "@/server/db/schema";
import {
  backfillLegacySecrets,
  hasUnboundSecrets,
  sealLegacySecret,
  upgradeSecretBindings,
} from "@/server/kbs/backfill";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { getEnvelope } from "@/server/kbs/secrets-store";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { KBS_EXPAND_MIGRATION } from "../../scripts/db-migrate";

const itWithCurrentSchema = it.extend<{ db: TestDb }>({
  db: async ({}, runTest) => {
    const { db, pglite } = await createTestDatabase();
    try {
      await runTest(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
});
afterEach(() => {
  vi.restoreAllMocks();
});

const migrations = resolve("drizzle/migrations");

async function applyMigrations(
  pglite: PGlite,
  { after = "", through }: { after?: string; through?: string },
) {
  const names = (await readdir(migrations)).sort();
  if (through !== undefined && !names.includes(through))
    throw new Error(`Missing migration ${through}`);
  for (const name of names) {
    if (name <= after || (through !== undefined && name > through)) continue;
    await pglite.exec(await readFile(join(migrations, name, "migration.sql"), "utf8"));
  }
}

async function withKbsExpandDatabase(run: (db: TestDb, pglite: PGlite) => Promise<void>) {
  const pglite = new PGlite({ extensions: { vector } });
  try {
    await applyMigrations(pglite, { through: KBS_EXPAND_MIGRATION });
    await run(createPgliteDb(pglite), pglite);
  } finally {
    await pglite.close();
  }
}

itWithCurrentSchema(
  "upgrades v1 ciphertext to the active key with its owner binding and retries unchanged",
  async ({ db }) => {
    const s = await scaffoldTask(db, { withWorker: false });
    const broker = new LocalKbsBroker(db);
    const first = await broker.publicKey(s.accountId);
    const old = await sealLegacySecret(first.publicKey, first.kid, "synthetic-old-secret");
    await db.delete(secrets);
    await db.insert(secrets).values({
      id: randomUUID(),
      accountId: s.accountId,
      scope: "project",
      scopeId: s.projectId,
      name: "git_token",
      kid: old.kid,
      ciphertext: `${old.enc}.${old.ct}`,
    });
    const active = await db.transaction((tx) => broker.rotateAccountKey(tx, s.accountId));
    expect(await hasUnboundSecrets(db)).toBe(true);
    await db.transaction(upgradeSecretBindings);
    const envelope = await getEnvelope(db, {
      scope: "project",
      scopeId: s.projectId,
      name: "git_token",
    });
    expect(envelope).toMatchObject({
      v: 2,
      kid: active.kid,
      bind: { purpose: "git-token", target: "https://github.com", label: "" },
    });
    const keys = await releaseTestAccountKeys(db, s.accountId);
    try {
      const key = keys.find((key) => key.kid === active.kid);
      if (!key || !envelope) throw new Error("Missing upgraded key or envelope");
      expect(await openSealedSecret(key.privateKey, envelope)).toBe("synthetic-old-secret");
    } finally {
      for (const key of keys) key.privateKey.fill(0);
    }
    const before = await db.select().from(secrets);
    expect(await hasUnboundSecrets(db)).toBe(false);
    await db.transaction(upgradeSecretBindings);
    expect(await db.select().from(secrets)).toEqual(before);
  },
);

it("backfills the plaintext prefix without referencing binding columns, then upgrades", async () => {
  await withKbsExpandDatabase(async (db, pglite) => {
    await pglite.exec(`
      INSERT INTO accounts (id, slug, created_at) VALUES ('local', 'local', now());
      INSERT INTO projects (id, slug, account_id, repo_url, git_token)
      VALUES ('local-project', 'local-source', 'local', 'https://github.com/test/repo', 'synthetic-plaintext-secret');
    `);
    await db.transaction(backfillLegacySecrets);
    expect(await hasUnboundSecrets(db)).toBe(true);
    const before = await db.execute(sql`SELECT * FROM secrets`);
    await db.transaction(backfillLegacySecrets);
    expect((await db.execute(sql`SELECT * FROM secrets`)).rows).toEqual(before.rows);
    await applyMigrations(pglite, { after: KBS_EXPAND_MIGRATION });
    await db.transaction(upgradeSecretBindings);
    expect(
      await getEnvelope(db, { scope: "project", scopeId: "local-project", name: "git_token" }),
    ).toMatchObject({
      v: 2,
      bind: { purpose: "git-token", target: "https://github.com", label: "" },
    });
  });
});

itWithCurrentSchema(
  "deletes orphaned v1 rows without logging plaintext or ciphertext",
  async ({ db }) => {
    const s = await scaffoldTask(db, { withWorker: false });
    const key = await new LocalKbsBroker(db).publicKey(s.accountId);
    const old = await sealLegacySecret(key.publicKey, key.kid, "synthetic-orphan-secret");
    await db.delete(secrets);
    await db.insert(secrets).values({
      id: "orphan",
      accountId: s.accountId,
      scope: "project",
      scopeId: "deleted-project",
      name: "git_token",
      kid: old.kid,
      ciphertext: `${old.enc}.${old.ct}`,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await db.transaction(upgradeSecretBindings);
    expect(await db.select().from(secrets)).toEqual([]);
    expect(warn).toHaveBeenCalledWith("Deleted unbindable secret row orphan scope project");
  },
);

itWithCurrentSchema(
  "rolls back the binding upgrade when a row's key belongs to another account",
  async ({ db }) => {
    const s = await scaffoldTask(db, { withWorker: false });
    const other = await scaffoldTask(db, { withWorker: false, taskNumber: 2, taskSlug: "other" });
    const [key] = await db
      .select()
      .from(accountKeys)
      .where(eq(accountKeys.accountId, other.accountId));
    if (!key) throw new Error("Missing foreign key");
    const old = await sealLegacySecret(key.publicKey, key.id, "synthetic-foreign-secret");
    await db.delete(secrets);
    await db.insert(secrets).values({
      id: "foreign",
      accountId: s.accountId,
      scope: "project",
      scopeId: s.projectId,
      name: "git_token",
      kid: old.kid,
      ciphertext: `${old.enc}.${old.ct}`,
    });
    const before = await db.select().from(secrets);
    await expect(db.transaction(upgradeSecretBindings)).rejects.toThrow(
      "Secret backfill failed: secrets row foreign column ciphertext",
    );
    expect(await db.select().from(secrets)).toEqual(before);
  },
);

itWithCurrentSchema(
  "skips remote keys during binding upgrade and preserves their RESTRICT references",
  async ({ db }) => {
    const { createTestTrusteeAccount } = await import("../fixtures/kbs");
    const remote = await createTestTrusteeAccount(db);
    await db.insert(secrets).values({
      id: "remote-legacy",
      accountId: remote.accountId,
      scope: "account",
      scopeId: remote.accountId,
      name: "remote-legacy",
      kid: remote.bundle.kid,
      ciphertext: "not-local-ciphertext",
    });
    const beforeKeys = await db
      .select()
      .from(accountKeys)
      .where(eq(accountKeys.accountId, remote.accountId));
    const beforeSecrets = await db
      .select()
      .from(secrets)
      .where(eq(secrets.accountId, remote.accountId));
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", "");
    try {
      await db.transaction(upgradeSecretBindings);
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.accountId, remote.accountId)),
      ).toEqual(beforeKeys);
      expect(
        await db.select().from(secrets).where(eq(secrets.accountId, remote.accountId)),
      ).toEqual(beforeSecrets);
      await expect(
        db.delete(accountKeys).where(eq(accountKeys.id, remote.bundle.kid)),
      ).rejects.toThrow();
      expect(
        await db.select().from(accountKeys).where(eq(accountKeys.id, remote.bundle.kid)),
      ).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("skips remote plaintext sources and matching legacy ciphertext in the expand backfill", async () => {
  await withKbsExpandDatabase(async (db, pglite) => {
    // Add only the optional custody marker to the real expand schema.
    // oxlint-disable-next-line unc/no-unrestored-test-ddl -- The historical fixture owns and closes this PGlite instance.
    await pglite.exec(`
      ALTER TABLE accounts ADD COLUMN kbs_url text;
      INSERT INTO accounts (id, slug, created_at, kbs_url)
      VALUES ('remote', 'remote', now(), 'https://kbs.example.test');
      INSERT INTO projects (id, slug, account_id, repo_url, git_token)
      VALUES ('remote-project', 'remote-source', 'remote', 'https://github.com/test/repo', 'remote-plaintext');
      INSERT INTO account_keys (id, account_id, public_key, private_key_wrapped, status)
      VALUES ('remote-key', 'remote', 'remote-public-key', 'opaque-remote-key', 'active');
      INSERT INTO secrets (id, account_id, scope, scope_id, name, kid, ciphertext)
      VALUES ('remote-expand', 'remote', 'project', 'remote-project', 'git_token',
        'remote-key', 'opaque-remote-ciphertext');
    `);
    const provision = vi.spyOn(LocalKbsBroker.prototype, "provisionAccount");
    const hpke = await import("@/server/kbs/hpke-node");
    const unwrap = vi.spyOn(hpke, "unwrapPrivateKey");
    const beforeKeys = await pglite.query("SELECT * FROM account_keys");
    const beforeSecrets = await pglite.query("SELECT * FROM secrets");
    await db.transaction(backfillLegacySecrets);
    expect(provision).not.toHaveBeenCalled();
    expect(unwrap).not.toHaveBeenCalled();
    expect((await pglite.query("SELECT * FROM account_keys")).rows).toEqual(beforeKeys.rows);
    expect((await pglite.query("SELECT * FROM secrets")).rows).toEqual(beforeSecrets.rows);
    expect(
      (await pglite.query("SELECT git_token FROM projects WHERE id = 'remote-project'")).rows,
    ).toEqual([{ git_token: "remote-plaintext" }]);
  });
});
