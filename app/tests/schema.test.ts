import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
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
        last_sent_day: null,
        last_sent_at: null,
      };
      const insert = (value: object) =>
        pglite.query("INSERT INTO instance_settings (key,value) VALUES ('telemetry',$1::jsonb)", [
          JSON.stringify(value),
        ]);
      for (const bad of [
        { ...settings, last_sent_day: undefined },
        { ...settings, last_sent_at: undefined },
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

it("indexes every incoming retention cascade edge, including lifecycle predecessors", async () => {
  const { pglite } = await createTestDatabase();
  // RI checks use equality predicates on referencing columns, and each equality
  // implies its column IS NOT NULL. Any one of those columns can narrow a btree
  // scan, through a full index or one partial on exactly that column IS NOT NULL.
  // Any other predicate cannot cover every RI check.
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
        JOIN pg_attribute lead ON lead.attrelid = i.indrelid AND lead.attnum = i.indkey[0]
        WHERE i.indrelid = c.conrelid AND i.indisvalid AND i.indisready
          AND am.amname = 'btree' AND i.indkey[0] = ANY(c.conkey)
          AND (i.indpred IS NULL
            OR pg_get_expr(i.indpred, i.indrelid) = format('(%I IS NOT NULL)', lead.attname))
      )
    ORDER BY table_name, constraint_name
  `;
  try {
    const missing = await pglite.query<{ table_name: string; constraint_name: string }>(
      missingIndexesSql,
    );
    expect(missing.rows).toEqual([]);

    await pglite.exec(`
      CREATE TABLE retention_index_probe (
        task_id text REFERENCES tasks(id) ON DELETE CASCADE,
        kind text
      );
      CREATE INDEX retention_index_probe_kind_idx ON retention_index_probe (task_id)
        WHERE kind = 'probe';
    `);
    expect((await pglite.query(missingIndexesSql)).rows).toEqual([
      {
        table_name: "retention_index_probe",
        constraint_name: "retention_index_probe_task_id_fkey",
      },
    ]);
    await pglite.exec(`CREATE INDEX retention_index_probe_task_idx ON retention_index_probe (task_id)
      WHERE task_id IS NOT NULL`);
    expect((await pglite.query(missingIndexesSql)).rows).toEqual([]);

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
    await pglite.exec(`DROP INDEX IF EXISTS retention_index_probe_task_idx;
      DROP INDEX IF EXISTS retention_index_probe_kind_idx;
      DROP TABLE IF EXISTS retention_index_probe;`);
    await destroyTestDatabase(pglite);
  }
});
