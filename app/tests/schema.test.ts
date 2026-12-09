import { mkdtemp, readdir, readFile, cp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PGlite, Transaction } from "@electric-sql/pglite";
import type { JsonValue } from "@/lib/json-value";
import { uncCloudSettingSchema } from "@/server/db/json-types";
import { createTestDatabase, destroyTestDatabase } from "./helpers/db";

async function seedSelfHostedRows(pglite: PGlite) {
  await pglite.exec(`
    INSERT INTO users (id,name,email) VALUES ('cloud-test-user','Test User','cloud-test@example.test');
    INSERT INTO accounts (id,slug,created_at) VALUES ('cloud-test-account','cloud-test-account',now());
    INSERT INTO runtimes (id,account_id,name,api_key_hash,status)
      VALUES ('cloud-test-runtime','cloud-test-account','Test runtime','api-key-hash','disconnected');
    INSERT INTO credential_accounts (id,account_id,provider_id,user_id,forge_login,password) VALUES
      ('forge','forge-account','github','cloud-test-user','forge-login',NULL),
      ('password','cloud-test-user','credential','cloud-test-user',NULL,'password-hash');
  `);
}

async function expectUncCloudConstraints(pglite: PGlite) {
  const insertSetting = (value: JsonValue) =>
    pglite.query("INSERT INTO instance_settings (key,value) VALUES ('unc_cloud',$1::jsonb)", [
      JSON.stringify(value),
    ]);
  const invalidSettings: JsonValue[] = [
    { client_id: "id", clientSecret: "plaintext" },
    { client_secret: "plaintext" },
    { registrationAccessToken: "plaintext" },
    { client_secret_enc: "plaintext" },
    { registration_access_token_enc: "plaintext" },
    [],
    "not an object",
  ];
  for (const value of invalidSettings) {
    await expect(insertSetting(value)).rejects.toMatchObject({
      code: "23514",
      constraint: "instance_settings_unc_cloud_encrypted",
    });
  }
  await insertSetting({
    registration_state: "active",
    client_id: "test-client",
    client_secret_enc: "as1.envelope",
    registration_access_token_enc: "as1.other-envelope",
    registration_invalid_reason: "invalid_client",
    registration_invalid_at: "2026-11-25T00:00:00Z",
    capabilities_client_id: "test-client",
    capabilities: {
      features: { account: true, runtimes: true, uncover: false },
      cloudRuntimeProtocolVersions: [31],
      ttlSeconds: 86_400,
    },
  });
  await expect(
    pglite.exec("UPDATE runtimes SET type = 'other' WHERE id = 'cloud-test-runtime'"),
  ).rejects.toMatchObject({ code: "23514", constraint: "runtimes_type_check" });
  await pglite.exec("UPDATE runtimes SET type = 'unc_cloud' WHERE id = 'cloud-test-runtime'");

  const insertCredential = (provider: string, org: string | null) =>
    pglite.query(
      `INSERT INTO credential_accounts (id,account_id,provider_id,user_id,cloud_org_id)
        VALUES ('link','external',$1,'cloud-test-user',$2)`,
      [provider, org],
    );
  for (const [provider, org] of [
    ["unc_cloud", null],
    ["gitlab", "org"],
  ] as const) {
    await expect(insertCredential(provider, org)).rejects.toMatchObject({
      code: "23514",
      constraint: "credential_accounts_unc_cloud_org",
    });
  }
  await insertCredential("unc_cloud", "org");
}

describe("drizzle schema", () => {
  it("defaults runtimes to self and enforces the unc cloud CHECKs", async () => {
    const { pglite } = await createTestDatabase();
    try {
      await seedSelfHostedRows(pglite);
      expect(
        (await pglite.query("SELECT type FROM runtimes WHERE id = 'cloud-test-runtime'")).rows,
      ).toEqual([{ type: "self" }]);
      await expectUncCloudConstraints(pglite);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("validates strict unc cloud settings, including URLs, timestamps and envelopes", () => {
    expect(uncCloudSettingSchema.parse({})).toEqual({});
    const settings = {
      registration_state: "pending",
      client_id: "client",
      client_secret_enc: "as1.envelope",
      registration_access_token_enc: "as1.other-envelope",
      registration_client_uri: "https://cloud.example.test/register",
      registered_url: "https://self.example.test",
      pending_url: "https://next.example.test",
      registered_at: "2026-11-25T00:00:00Z",
      registration_invalid_reason: "revoked",
      registration_invalid_at: "2026-11-25T00:00:02+00:00",
      capabilities_client_id: "client",
      capabilities: {
        features: { account: true, runtimes: true, uncover: false },
        cloudRuntimeProtocolVersions: [31],
        ttlSeconds: 86_400,
      },
      capabilities_fetched_at: "2026-11-25T00:00:01+00:00",
    };
    expect(uncCloudSettingSchema.parse(settings)).toEqual(settings);
    for (const invalid of [
      { clientSecret: "plaintext" },
      { registration_state: "new" },
      { client_secret_enc: "plaintext" },
      { registration_access_token_enc: "plaintext" },
      { registration_client_uri: "/relative" },
      { registered_at: "2026-11-25" },
      { registration_invalid_reason: "unknown" },
      { registration_invalid_at: "yesterday" },
      { capabilities: [] },
      { capabilities: { ...settings.capabilities, ttlSeconds: 0 } },
      { capabilities: { ...settings.capabilities, unexpected: "field" } },
      { capabilities_fetched_at: "yesterday" },
    ]) {
      expect(uncCloudSettingSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("applies cleanly to PGlite via pushSchema", async () => {
    const { pglite } = await createTestDatabase();
    try {
      expect(pglite).toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("enforces telemetry settings shape and the heartbeat singleton and day constraints", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const settings = {
        instance_id: "297b3664-b83d-4f0e-be82-c03e437effb2",
        salt: "0".repeat(43),
        enabled: true,
        last_sent_day: null,
        last_sent_at: null,
      };
      const insert = (value: object) =>
        pglite.query("INSERT INTO instance_settings (key,value) VALUES ('telemetry',$1::jsonb)", [
          JSON.stringify(value),
        ]);
      for (const bad of [
        { ...settings, last_sent_day: undefined },
        { ...settings, enabled: "true" },
        { ...settings, salt: null },
      ]) {
        await expect(insert(bad)).rejects.toMatchObject({
          code: "23514",
          constraint: "instance_settings_telemetry_shape",
        });
      }
      await insert(settings);
      await expect(
        pglite.exec("INSERT INTO telemetry_heartbeat(id) VALUES ('foreign')"),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "telemetry_heartbeat_singleton_check",
      });
      await expect(
        pglite.exec("INSERT INTO telemetry_heartbeat(attempt_day) VALUES ('2026-1-01')"),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "telemetry_heartbeat_attempt_day_check",
      });
      await pglite.exec("INSERT INTO telemetry_heartbeat(attempt_day) VALUES ('2026-11-18')");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps fork capture errors without dev-server or wireframe request tables", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const tables = await pglite.query<{ name: string | null }>(`
        SELECT to_regclass('dev_server_start_requests') AS name
        UNION ALL SELECT to_regclass('wireframe_presentation_requests') AS name
      `);
      expect(tables.rows).toEqual([{ name: null }, { name: null }]);
      const error = await pglite.query<{ is_nullable: string }>(`
        SELECT is_nullable FROM information_schema.columns
        WHERE table_name = 'fork_spawn_attempts' AND column_name = 'capture_error'
      `);
      expect(error.rows).toEqual([{ is_nullable: "YES" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("declares provisional sessions and live spawn-owner indexes", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const column = await pglite.query<{
        is_nullable: string;
        column_default: string | null;
      }>(`
        SELECT is_nullable, column_default
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'agents'
          AND column_name = 'session_provisional'
      `);
      expect(column.rows).toEqual([{ is_nullable: "NO", column_default: "false" }]);

      const constraint = await pglite.query<{ definition: string }>(`
        SELECT pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
        WHERE conname = 'agents_session_provisional_requires_session_check'
      `);
      expect(constraint.rows).toHaveLength(1);
      expect(constraint.rows[0]?.definition).toContain("NOT session_provisional");
      expect(constraint.rows[0]?.definition).toContain("session_id IS NOT NULL");

      const indexes = await pglite.query<{ name: string; definition: string }>(`
        SELECT indexname AS name, indexdef AS definition
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'task_effects_live_agent_spawn_request_uidx',
            'task_effects_live_runtime_spawn_owner_uidx'
          )
        ORDER BY indexname
      `);
      expect(indexes.rows.map((row) => row.name)).toEqual([
        "task_effects_live_agent_spawn_request_uidx",
        "task_effects_live_runtime_spawn_owner_uidx",
      ]);
      expect(indexes.rows[0]?.definition).toContain("agent_spawn_request");
      expect(indexes.rows[0]?.definition).toContain("agent_spawn:%");
      expect(indexes.rows[0]?.definition).toContain("'ambiguous'");
      expect(indexes.rows[1]?.definition).toContain("runtime_spawn");
      expect(indexes.rows[1]?.definition).toContain("runtime_wake");
      expect(indexes.rows[1]?.definition).toContain("execution_generation");
      expect(indexes.rows[1]?.definition).toContain("'ambiguous'");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("accepts generated forge link columns in Better Auth's schema check", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { betterAuth } = await import("better-auth");
    const { drizzleAdapter } = await import("better-auth/adapters/drizzle");
    const { authAdapterSchema } = await import("@/server/db/schema");
    const context = await betterAuth({
      baseURL: "http://localhost:3000",
      database: drizzleAdapter(db, { provider: "pg", schema: authAdapterSchema }),
    }).$context;
    const check =
      "checkSchema" in context && typeof context.checkSchema === "function"
        ? (context.checkSchema as () => void | Promise<void>)
        : null;
    expect(check).toBeTypeOf("function");
    if (!check) throw new Error("Schema checker unavailable");
    await check();
    const columns = await pglite.query<{
      is_generated: string;
      generation_expression: string;
      is_nullable: string;
    }>(
      `SELECT is_generated, generation_expression, is_nullable FROM information_schema.columns WHERE table_name = 'credential_accounts' AND column_name = 'gitlab_instance_id'`,
    );
    expect(columns.rows[0]).toMatchObject({ is_generated: "ALWAYS", is_nullable: "YES" });
    expect(columns.rows[0]?.generation_expression).toContain("gitlab:%");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

/** PGlite whose migrator transaction runs multi-command published SQL unchanged. */
async function migrationPglite() {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite-pgvector");
  class MigrationPGlite extends PGlite {
    override transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      return super.transaction((tx) =>
        callback({
          ...tx,
          query: async (statement, params, options) => {
            if (params?.length) return tx.query(statement, params, options);
            // Published SQL can contain multiple commands per breakpoint. PGlite's
            // prepared query rejects these; exec runs the unchanged SQL in the
            // same transaction. The migrator ignores raw statements' results.
            await tx.exec(statement, options);
            return { rows: [], fields: [] };
          },
        }),
      );
    }
  }
  return new MigrationPGlite({ extensions: { vector } });
}

it("upgrades self-hosted rows through the unc cloud foundation migration", async () => {
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const migrationsFolder = resolve("drizzle/migrations");
  const migrations = (await readdir(migrationsFolder, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const migration = migrations.find((name) => name.endsWith("_unc_cloud_auth_foundation"));
  if (!migration) throw new Error("unc cloud foundation migration is missing");
  const prefix = await mkdtemp(join(tmpdir(), "unc-cloud-auth-migration-"));
  const pglite = await migrationPglite();
  try {
    for (const name of migrations.filter((name) => name < migration)) {
      await cp(join(migrationsFolder, name), join(prefix, name), { recursive: true });
    }
    const db = drizzle({ client: pglite });
    await migrate(db, { migrationsFolder: prefix });
    await seedSelfHostedRows(pglite);

    await migrate(db, { migrationsFolder });
    await expect(pglite.exec("INSERT INTO unc_cloud_sync DEFAULT VALUES")).resolves.toBeDefined();
    await expect(
      pglite.exec("INSERT INTO unc_cloud_sync (id) VALUES ('second')"),
    ).rejects.toMatchObject({ code: "23514", constraint: "unc_cloud_sync_singleton_check" });
    expect(
      (
        await pglite.query(
          "SELECT id,name,api_key_hash,type FROM runtimes WHERE id = 'cloud-test-runtime'",
        )
      ).rows,
    ).toEqual([
      {
        id: "cloud-test-runtime",
        name: "Test runtime",
        api_key_hash: "api-key-hash",
        type: "self",
      },
    ]);
    expect(
      (
        await pglite.query(`
        SELECT id, account_id, provider_id, forge_login, password, cloud_org_id
        FROM credential_accounts WHERE user_id = 'cloud-test-user' ORDER BY id
      `)
      ).rows,
    ).toEqual([
      {
        id: "forge",
        account_id: "forge-account",
        provider_id: "github",
        forge_login: "forge-login",
        password: null,
        cloud_org_id: null,
      },
      {
        id: "password",
        account_id: "cloud-test-user",
        provider_id: "credential",
        forge_login: null,
        password: "password-hash",
        cloud_org_id: null,
      },
    ]);
    await expectUncCloudConstraints(pglite);
  } finally {
    await pglite.close();
    await rm(prefix, { recursive: true, force: true });
  }
});

it("upgrades the C1 schema in the Drizzle migrator transaction with password, Slack and MCP rows intact", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite-pgvector");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const directory = await mkdtemp(join(tmpdir(), "unc-forge-migration-"));
  const migrations = resolve("drizzle/migrations");
  const migrationName = "20261018223655_c3_forge_oauth";
  const pglite = new PGlite({ extensions: { vector } });
  try {
    const db = drizzle({ client: pglite });
    // PGlite.exec accepts historical backfills with multiple statements per breakpoint.
    // The C3 migration itself runs through the Drizzle migrator below.
    for (const name of (await readdir(migrations)).sort()) {
      if (name < migrationName) {
        await pglite.exec(await readFile(join(migrations, name, "migration.sql"), "utf8"));
      }
    }
    await cp(join(migrations, migrationName), join(directory, migrationName), { recursive: true });
    await pglite.exec(`
      INSERT INTO users (id,name,email,email_verified,created_at,updated_at)
        VALUES ('forge-user','Forge User','forge@example.com',true,now(),now());
      INSERT INTO accounts (id,slug,created_at) VALUES ('forge-account','forge-account',now());
      INSERT INTO credential_accounts (id,account_id,provider_id,user_id,password)
        VALUES ('password','forge-user','credential','forge-user','password-hash');
      INSERT INTO account_integrations (id,account_id,provider,display_name)
        VALUES ('slack','forge-account','slack','Slack');
      INSERT INTO account_integrations (id,account_id,provider,display_name,alias,url,auth_type)
        VALUES ('mcp','forge-account','mcp','MCP','mcp','https://mcp.example.com','none');
    `);
    await migrate(db, { migrationsFolder: directory });
    expect(
      (
        await pglite.query<{ password: string; gitlab_instance_id: string | null }>(
          `SELECT password,gitlab_instance_id FROM credential_accounts WHERE id='password'`,
        )
      ).rows,
    ).toEqual([{ password: "password-hash", gitlab_instance_id: null }]);
    expect(
      (
        await pglite.query<{ provider: string }>(
          `SELECT provider FROM account_integrations ORDER BY id`,
        )
      ).rows,
    ).toEqual([{ provider: "mcp" }, { provider: "slack" }]);
    await pglite.exec(
      `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config) VALUES ('gitlab-instance','forge-account','gitlab_instance','GitLab','gitlab.example.com','{"applicationId":"app","clientSecretCiphertext":"as1.test.fake"}');`,
    );
    await expect(
      pglite.exec(
        `INSERT INTO credential_accounts (id,account_id,provider_id,user_id) VALUES ('link-missing','42','gitlab:missing','forge-user');`,
      ),
    ).rejects.toThrow();
    await pglite.exec(
      `INSERT INTO credential_accounts (id,account_id,provider_id,user_id) VALUES ('link','42','gitlab:gitlab-instance','forge-user');`,
    );
    await expect(
      pglite.exec(
        `INSERT INTO credential_accounts (id,account_id,provider_id,user_id) VALUES ('duplicate','43','gitlab:gitlab-instance','forge-user');`,
      ),
    ).rejects.toThrow();
    await pglite.exec(`DELETE FROM account_integrations WHERE id='gitlab-instance';`);
    expect(
      (await pglite.query(`SELECT id FROM credential_accounts WHERE id='link'`)).rows,
    ).toHaveLength(0);
    for (const config of [
      "{}",
      '{"applicationId":"app","clientSecret":"plain"}',
      '{"applicationId":"app","clientSecretCiphertext":"plaintext"}',
    ]) {
      await expect(
        pglite.query(
          `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config) VALUES ('bad','forge-account','gitlab_instance','GitLab','bad',$1::jsonb)`,
          [config],
        ),
      ).rejects.toThrow();
    }
    await expect(
      pglite.exec(`INSERT INTO instance_settings (key,value) VALUES ('auth_config','{}');`),
    ).rejects.toThrow();
    await pglite.exec(
      `INSERT INTO instance_settings (key,value) VALUES ('auth_config','{"revision":1}');`,
    );
  } finally {
    await pglite.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

it("adds GitHub App installations in one Drizzle migrator transaction with global installation uniqueness", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite-pgvector");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const directory = await mkdtemp(join(tmpdir(), "unc-github-app-migration-"));
  const migrations = resolve("drizzle/migrations");
  const migrationName = "20261019033330_c4_github_app_installations";
  const pglite = new PGlite({ extensions: { vector } });
  try {
    const db = drizzle({ client: pglite });
    for (const name of (await readdir(migrations)).sort()) {
      if (name < migrationName) {
        await pglite.exec(await readFile(join(migrations, name, "migration.sql"), "utf8"));
      }
    }
    await cp(join(migrations, migrationName), join(directory, migrationName), { recursive: true });
    await pglite.exec(`
      INSERT INTO users (id,name,email,email_verified,created_at,updated_at)
        VALUES ('app-user','App User','app@example.com',true,now(),now());
      INSERT INTO accounts (id,slug,created_at) VALUES ('first','first',now()), ('second','second',now());
      INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config) VALUES ('gitlab-instance','first','gitlab_instance','GitLab','gitlab.example.com','{"applicationId":"app","clientSecretCiphertext":"as1.test.fake"}');
    `);
    await migrate(db, { migrationsFolder: directory });
    const config = JSON.stringify({
      targetLogin: "acme",
      targetType: "Organization",
      repositorySelection: "all",
      suspendedAt: null,
      boundByUserId: "app-user",
      coverageSyncedAt: null,
    });
    const insertApp = (id: string, accountId: string, externalId: string, coverage = "[]") =>
      pglite.query(
        `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config,coverage) VALUES ($1,$2,'github_app','GitHub App',$3,$4::jsonb,$5::jsonb)`,
        [id, accountId, externalId, config, coverage],
      );
    await insertApp("first-app", "first", "42", '[{"repoId":"7","fullName":"acme/api"}]');
    await expect(insertApp("second-app", "second", "42")).rejects.toThrow(
      /account_integrations_github_app_installation_uidx/,
    );
    await expect(insertApp("bad-id", "second", "acme")).rejects.toThrow(
      /account_integrations_provider_shape_v2_check/,
    );
    await expect(
      pglite.query(
        `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config,coverage) VALUES ('no-coverage','second','github_app','GitHub App','43',$1::jsonb,NULL)`,
        [config],
      ),
    ).rejects.toThrow(/account_integrations_provider_shape_v2_check/);
    await expect(
      pglite.exec(
        `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config) VALUES ('digits','second','gitlab_instance','GitLab','12345','{"applicationId":"app","clientSecretCiphertext":"as1.test.fake"}');`,
      ),
    ).rejects.toThrow(/account_integrations_provider_shape_v2_check/);
    await expect(
      pglite.exec(
        `INSERT INTO account_integrations (id,account_id,provider,display_name,coverage) VALUES ('slack-coverage','second','slack','Slack','[]');`,
      ),
    ).rejects.toThrow(/account_integrations_provider_shape_v2_check/);
    await pglite.exec(`
      INSERT INTO webhook_deliveries (id,scope,installation_id,delivery_id,body_sha256,event,status,claim_token,lease_until)
        VALUES ('one','installation','42','guid','${"a".repeat(64)}','installation','claimed','token',now());
    `);
    await expect(
      pglite.exec(`
        INSERT INTO webhook_deliveries (id,scope,installation_id,delivery_id,body_sha256,event,status,completed_at)
          VALUES ('two','installation','42','guid','${"b".repeat(64)}','installation','done',now());
      `),
    ).rejects.toThrow(/webhook_deliveries_installation_delivery_uidx/);
    await pglite.exec(`
      INSERT INTO webhook_deliveries (id,scope,installation_id,delivery_id,body_sha256,event,status,completed_at)
        VALUES ('same-body','installation','42','other-guid','${"a".repeat(64)}','installation','done',now());
    `);
    await expect(
      pglite.exec(`
        INSERT INTO webhook_deliveries (id,scope,installation_id,delivery_id,body_sha256,event,status)
          VALUES ('app-with-installation','app','42','app-guid','${"c".repeat(64)}','ping','failed');
      `),
    ).rejects.toThrow(/webhook_deliveries_scope_check/);
    await pglite.exec(`
      INSERT INTO github_app_installation_reconciles (installation_id,generation,reconciled_generation)
        VALUES ('42',2,1), ('77',0,0);
    `);
    await expect(
      pglite.exec(
        `INSERT INTO github_app_installation_reconciles (installation_id,generation,reconciled_generation) VALUES ('43',1,2);`,
      ),
    ).rejects.toThrow(/github_app_installation_reconciles_generation_check/);
  } finally {
    await pglite.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);

it("indexes every incoming retention cascade edge after migrating, including lifecycle predecessors", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { vector } = await import("@electric-sql/pglite-pgvector");
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const directory = await mkdtemp(join(tmpdir(), "unc-retention-index-migration-"));
  const migrations = resolve("drizzle/migrations");
  const migrationName = "20261106102217_retention_fk_indexes";
  const pglite = new PGlite({ extensions: { vector } });
  // RI checks use equality predicates on referencing columns. Any one of those
  // columns can narrow a btree scan; a partial index cannot cover every RI check.
  const missingIndexesSql = `
    WITH RECURSIVE deleted_tables(oid) AS (
      SELECT 'tasks'::regclass::oid
      UNION
      SELECT c.conrelid
      FROM pg_constraint c JOIN deleted_tables d ON c.confrelid = d.oid
      WHERE c.contype = 'f' AND c.confdeltype = 'c'
    )
    SELECT c.conrelid::regclass::text AS table_name, c.conname AS constraint_name
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND c.confrelid IN (SELECT oid FROM deleted_tables)
      AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_am am ON am.oid = idx.relam
        WHERE i.indrelid = c.conrelid AND i.indisvalid AND i.indisready
          AND i.indpred IS NULL AND am.amname = 'btree'
          AND i.indkey[0] = ANY(c.conkey)
      )
    ORDER BY table_name, constraint_name
  `;
  try {
    for (const name of (await readdir(migrations)).sort()) {
      if (name < migrationName) {
        await pglite.exec(await readFile(join(migrations, name, "migration.sql"), "utf8"));
      }
    }
    const before = await pglite.query<{ table_name: string; constraint_name: string }>(
      missingIndexesSql,
    );
    expect(before.rows.length).toBeGreaterThan(0);
    expect(before.rows.some((row) => row.table_name === "events")).toBe(true);

    await cp(join(migrations, migrationName), join(directory, migrationName), { recursive: true });
    await migrate(drizzle({ client: pglite }), { migrationsFolder: directory });
    const after = await pglite.query<{ table_name: string; constraint_name: string }>(
      missingIndexesSql,
    );
    expect(after.rows).toEqual([]);

    const predecessors = await pglite.query<{ columns: string[] }>(`
      SELECT array_agg(a.attname ORDER BY k.ordinality) AS columns
      FROM pg_index i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ordinality)
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      JOIN pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_am am ON am.oid = idx.relam
      WHERE i.indrelid = 'events'::regclass AND i.indisvalid AND i.indisready
        AND i.indpred IS NULL AND am.amname = 'btree'
      GROUP BY i.indexrelid
    `);
    expect(predecessors.rows.map((row) => row.columns)).toEqual(
      expect.arrayContaining([
        ["agent_id"],
        ["lifecycle_subject_kind", "lifecycle_task_id", "previous_lifecycle_event_id"],
        ["lifecycle_agent_id", "previous_lifecycle_event_id"],
      ]),
    );
  } finally {
    await pglite.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("strips askUserAllowed, loop Result schemas and structured Result columns while keeping the rows", async () => {
  const { drizzle } = await import("drizzle-orm/pglite");
  const { migrate } = await import("drizzle-orm/pglite/migrator");
  const migrationsFolder = resolve("drizzle/migrations");
  const migrations = (await readdir(migrationsFolder, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const first = migrations.find((name) => name.endsWith("_strip_ask_user_allowed"));
  if (!first) throw new Error("askUserAllowed strip migration is missing");
  const prefix = await mkdtemp(join(tmpdir(), "unc-result-schema-migration-"));
  const pglite = await migrationPglite();
  try {
    for (const name of migrations.filter((name) => name < first))
      await cp(join(migrationsFolder, name), join(prefix, name), { recursive: true });
    const db = drizzle({ client: pglite });
    await migrate(db, { migrationsFolder: prefix });
    const policy = {
      version: 1,
      startMode: "plan",
      planApproval: false,
      askUserAllowed: false,
      autonomous: true,
      deliveryCode: "not_required",
      resultRequirement: "required",
      retention: "standard",
      dormancy: "disabled",
    };
    const schema = '{"type":"object","required":["ok"]}';
    const config = { title: "Loop", resultSchema: { type: "object" }, channels: [] };
    await pglite.exec("SET session_replication_role = replica");
    await pglite.query(
      `INSERT INTO tasks (id,slug,project_id,number,title,content,created_by,delivery_code,result_requirement,execution_policy,schema)
        VALUES ('task','task','project',1,'Task','Body','user','not_required','required',$1,$2)`,
      [JSON.stringify(policy), schema],
    );
    await pglite.query(
      `INSERT INTO project_loop_revisions (id,loop_id,project_id,revision_number,action,workflow_id,run_as_user_id,workflow_kind,config,created_by)
        VALUES ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','project',1,'create','workflow','user','regular',$1,'user')`,
      [JSON.stringify(config)],
    );
    await pglite.query(
      `INSERT INTO task_results (id,project_id,task_id,cycle,number) VALUES ('result','project','task',1,1)`,
    );
    await pglite.query(
      `INSERT INTO result_attempts (id,project_id,task_id,result_id,cycle,attempt_number,command_id,summary,structured_result,api_schema_hash,request_hash,validation_required)
        VALUES ('attempt','project','task','result',1,1,'command','Done.','{"ok":true}',$1,$2,false)`,
      ["a".repeat(64), "b".repeat(64)],
    );
    await pglite.exec("SET session_replication_role = DEFAULT");

    await migrate(db, { migrationsFolder });
    const stripped = Object.fromEntries(
      Object.entries(policy).filter(([key]) => key !== "askUserAllowed"),
    );
    expect(
      (await pglite.query("SELECT title, content, execution_policy FROM tasks WHERE id = 'task'"))
        .rows,
    ).toEqual([{ title: "Task", content: "Body", execution_policy: stripped }]);
    expect(
      (
        await pglite.query(
          "SELECT config FROM project_loop_revisions WHERE id = '00000000-0000-4000-8000-000000000001'",
        )
      ).rows,
    ).toEqual([{ config: { title: "Loop", channels: [] } }]);
    expect(
      (
        await pglite.query(
          "SELECT command_id, summary, request_hash FROM result_attempts WHERE id = 'attempt'",
        )
      ).rows,
    ).toEqual([{ command_id: "command", summary: "Done.", request_hash: "b".repeat(64) }]);
    expect(
      (
        await pglite.query(
          `SELECT table_name, column_name FROM information_schema.columns
            WHERE (table_name = 'tasks' AND column_name = 'schema')
               OR (table_name = 'result_attempts' AND column_name IN ('structured_result','api_schema_hash'))`,
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await pglite.close();
    await rm(prefix, { recursive: true, force: true });
  }
});
