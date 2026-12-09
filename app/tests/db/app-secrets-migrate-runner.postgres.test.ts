import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { appSecretFingerprint, decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import { detectLegacyAppSecrets } from "@/server/app-secrets/backfill";
import {
  CREDENTIAL_ACCOUNT_TOKEN_COLUMNS,
  credentialAccountTokenRef,
  detectUnboundCredentialTokens,
} from "@/server/app-secrets/credential-accounts";
import { appRelations } from "@/server/db/schema";
import {
  APP_SECRETS_CONTRACT_CHECKS_MIGRATION,
  APP_SECRETS_CONTRACT_MIGRATION,
  APP_SECRETS_EXPAND_MIGRATION,
  CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION,
  CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION,
  KBS_CONTRACT_MIGRATION,
  KBS_EXPAND_MIGRATION,
  runMigrations,
} from "../../scripts/db-migrate";
import {
  describePostgres,
  postgresTestUrl,
  TEMPLATE_DB_PREFIX,
  withDatabase,
  scratchDatabasePrefix,
} from "../helpers/postgres";
import { must } from "../helpers/assert";
import { TEST_APP_SECRETS_KEYRING } from "../fixtures/app-secrets";
import { TEST_LOCAL_KBS_MASTER_KEY } from "../fixtures/kbs";

const MIGRATIONS = resolve("drizzle/migrations");
/** Clears pending OAuth states, which predate their authorization-fence columns. */
const MCP_OAUTH_PENDING_CLEARED_MIGRATION = "20261123063435_clear_mcp_oauth_pending";
/** Identity of the seeded `credential` row once the binding stage has run. */
const CREDENTIAL_BOUND_IDENTITY = JSON.stringify(["user", "synthetic", "external-account"]);
const SECRET = 'synthetic-app-secret-船\n"quoted"';
const COLUMNS = [
  {
    table: "slack_installation_secrets",
    key: "account_integration_id",
    id: "slack",
    identity: "slack",
    old: "bot_token",
    value: SECRET,
  },
  {
    table: "slack_installation_secrets",
    key: "account_integration_id",
    id: "slack",
    identity: "slack",
    old: "signing_secret",
    value: "synthetic-signing",
  },
  {
    table: "projects",
    key: "id",
    id: "project",
    identity: "project",
    old: "webhook_secret",
    value: SECRET,
  },
  {
    table: "credential_accounts",
    key: "id",
    id: "credential",
    identity: "",
    old: "access_token",
    value: SECRET,
  },
  {
    table: "credential_accounts",
    key: "id",
    id: "credential",
    identity: "",
    old: "refresh_token",
    value: SECRET,
  },
  {
    table: "credential_accounts",
    key: "id",
    id: "credential",
    identity: "",
    old: "id_token",
    value: "",
  },
  {
    table: "user_push_subscriptions",
    key: "id",
    id: "push",
    identity: "https://push.example.test/subscription",
    old: "auth",
    value: SECRET,
  },
  {
    table: "mcp_oauth_pending",
    key: "state",
    id: "state",
    identity: "state",
    old: "code_verifier",
    value: SECRET,
  },
] as const;

/** Drizzle wraps the PostgreSQL error raised by a migration statement. */
function migrationFailure(error: Error | null): string {
  return error?.cause instanceof Error ? error.cause.message : (error?.message ?? "");
}

function cli(databaseUrl: string, keyring: string | null = TEST_APP_SECRETS_KEYRING) {
  const child = spawn(
    process.execPath,
    ["node_modules/tsx/dist/cli.mjs", "scripts/db-migrate.ts"],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        LOCAL_KBS_MASTER_KEY: TEST_LOCAL_KBS_MASTER_KEY,
        ...(keyring === null ? {} : { APP_SECRETS_KEYRING: keyring }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, output });
    });
  });
}

describePostgres("app-secret and credential-token migration runner", () => {
  let admin: Client;
  let client: Client;
  let base: string;
  let database: string;
  let databaseUrl: string;
  let directory: string;
  const templates = new Map<string, string>();
  const prefixes = new Map<string, string>();

  async function prefixThrough(last: string) {
    const cached = prefixes.get(last);
    if (cached) return cached;
    const folder = join(directory, last);
    for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name <= last) {
        await cp(join(MIGRATIONS, entry.name), join(folder, entry.name), { recursive: true });
      }
    }
    prefixes.set(last, folder);
    return folder;
  }

  beforeAll(async () => {
    base = must(postgresTestUrl(), "PostgreSQL URL required");
    directory = await mkdtemp(join(tmpdir(), "unc-app-secrets-runner-"));
    admin = new Client({ connectionString: base });
    await admin.connect();
    const folders = (await readdir(MIGRATIONS)).sort();
    const beforeKbs = must(
      folders.filter((name) => name < KBS_EXPAND_MIGRATION).at(-1),
      "Historical prefix required",
    );
    const beforeBinding = must(
      folders.filter((name) => name < CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION).at(-1),
      "Pre-binding prefix required",
    );
    for (const [label, last] of [
      ["pre-kbs", beforeKbs],
      ["pre-app", KBS_CONTRACT_MIGRATION],
      ["pre-binding", beforeBinding],
    ]) {
      const name = `${TEMPLATE_DB_PREFIX}apps_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
      templates.set(must(label, "Template label"), name);
      await admin.query(`CREATE DATABASE "${name}"`);
      const connection = new Client({ connectionString: withDatabase(base, name) });
      await connection.connect();
      try {
        await migrate(drizzle({ client: connection }), {
          migrationsFolder: await prefixThrough(must(last, "Prefix boundary")),
        });
      } finally {
        await connection.end();
      }
    }
  }, 180_000);

  async function clone(label: string) {
    if (database) await client.end();
    if (database) await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    database = `${scratchDatabasePrefix()}apps_${process.pid}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    databaseUrl = withDatabase(base, database);
    await admin.query(
      `CREATE DATABASE "${database}" TEMPLATE "${must(templates.get(label), "Template required")}"`,
    );
    client = new Client({ connectionString: databaseUrl, application_name: "unc-migrate" });
    await client.connect();
  }

  beforeEach(async () => {
    vi.stubEnv("APP_SECRETS_KEYRING", TEST_APP_SECRETS_KEYRING);
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", TEST_LOCAL_KBS_MASTER_KEY);
    await clone("pre-app");
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await client.end();
    if (database) await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    database = "";
  }, 60_000);
  afterAll(async () => {
    for (const name of templates.values())
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }, 60_000);

  const db = () => drizzle({ client, relations: appRelations });
  const journal = async () =>
    (
      await client.query<{ name: string }>(
        "SELECT name FROM drizzle.__drizzle_migrations ORDER BY name",
      )
    ).rows.map((row) => row.name);
  async function legacyColumns() {
    const result = await client.query<{ table_name: string; column_name: string }>(
      "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public'",
    );
    return result.rows
      .map((r) => `${r.table_name}.${r.column_name}`)
      .filter((name) => COLUMNS.some((c) => `${c.table}.${c.old}` === name))
      .sort();
  }
  async function seed() {
    await client.query(`
      INSERT INTO accounts (id,slug,created_at) VALUES ('account','synthetic-account',now());
      INSERT INTO users (id,name,email) VALUES ('user','Synthetic','apps@example.test');
      INSERT INTO members (id,user_id,organization_id,role,created_at) VALUES ('member','user','account','owner',now());
      INSERT INTO projects (id,slug,account_id) VALUES ('project','synthetic-project','account');
      INSERT INTO account_integrations (id,account_id,provider,display_name) VALUES ('slack','account','slack','Synthetic Slack');
      INSERT INTO account_integrations (id,account_id,provider,display_name,alias,url,auth_type)
        VALUES ('mcp','account','mcp','Synthetic MCP','mcp','https://mcp.example.test','oauth');
      INSERT INTO slack_installation_secrets (account_integration_id,account_id,external_workspace_id,bot_token,signing_secret,bot_user_id,self_serve_claim_enabled)
        VALUES ('slack','account','T_SYNTHETIC','placeholder','synthetic-signing','U_SYNTHETIC',false);
      INSERT INTO credential_accounts (id,account_id,provider_id,user_id,access_token,refresh_token,id_token)
        VALUES ('credential','external-account','synthetic','user','placeholder',NULL,''),
        ('credential-null','external-null','synthetic-null','user',NULL,NULL,NULL);
      INSERT INTO user_push_subscriptions (id,user_id,endpoint,p256dh,auth)
        VALUES ('push','user','https://push.example.test/subscription','synthetic-public-key','placeholder');
      INSERT INTO roles (id,project_id,name,description,system_prompt,agent)
        VALUES ('role','project','Coordinator','','','{"type":"claude","model":"claude"}');
      INSERT INTO workflows (id,project_id,name,coordinator_role_id) VALUES ('workflow','project','Default','role');
      INSERT INTO queues (id,project_id,name,created_by) VALUES ('queue','project','Queue','user');
      INSERT INTO project_api_keys (id,project_id,queue_id,workflow_id,label,token_prefix,token_last_four,token_hash,created_by,webhook_auth_value)
        VALUES ('api','project','queue','workflow','Synthetic','unc_api_','0000','synthetic-api-hash','user',NULL);
      INSERT INTO mcp_oauth_pending (state,account_id,account_integration_id,code_verifier,token_endpoint,redirect_uri,expires_at)
        VALUES ('state','account','mcp','placeholder','https://mcp.example.test/token','https://unc.example.test/callback',now()+interval '1 hour');
      INSERT INTO tasks (id,slug,project_id,number,title,content,created_by) VALUES ('task','synthetic-task','project',1,'Synthetic','','user');
    `);
    for (const column of COLUMNS) {
      await client.query(
        `UPDATE "${column.table}" SET "${column.old}"=$1 WHERE "${column.key}"=$2`,
        [column.value, column.id],
      );
    }
  }
  async function columnCiphertexts() {
    const values: (string | null)[] = [];
    for (const c of COLUMNS) {
      const row = (
        await client.query<{ value: string | null }>(
          `SELECT "${c.old}_ciphertext" AS value FROM "${c.table}" WHERE "${c.key}"=$1`,
          [c.id],
        )
      ).rows[0];
      values.push(row?.value ?? null);
    }
    return values;
  }
  /** Stage 2 leaves credential tokens under the empty identity; stage 3 binds them to the row. */
  async function assertEncryptedColumns(credentialTokens: "cutover" | "bound" = "bound") {
    const values = await columnCiphertexts();
    const pendingCleared = (await journal()).includes(MCP_OAUTH_PENDING_CLEARED_MIGRATION);
    if (pendingCleared)
      expect(
        (await client.query("SELECT count(*)::int AS count FROM mcp_oauth_pending")).rows,
      ).toEqual([{ count: 0 }]);
    for (const [index, c] of COLUMNS.entries()) {
      if (pendingCleared && c.table === "mcp_oauth_pending") continue;
      const ciphertext = values[index];
      expect(ciphertext).toMatch(/^as1\.test\./);
      const rowId =
        c.table === "credential_accounts" && credentialTokens === "bound"
          ? CREDENTIAL_BOUND_IDENTITY
          : c.identity;
      expect(
        decryptAppSecret(
          { table: c.table, column: `${c.old}_ciphertext`, rowId },
          must(ciphertext, "Ciphertext required"),
        ),
      ).toBe(c.value);
    }
    expect(
      (
        await client.query<{ bot_token_fingerprint: string | null }>(
          "SELECT bot_token_fingerprint FROM slack_installation_secrets",
        )
      ).rows[0]?.bot_token_fingerprint,
    ).toBe(appSecretFingerprint(SECRET));
    expect(
      (await client.query("SELECT endpoint,p256dh FROM user_push_subscriptions")).rows,
    ).toEqual([{ endpoint: COLUMNS[6].identity, p256dh: "synthetic-public-key" }]);
    expect(
      (
        await client.query(
          "SELECT access_token_ciphertext,refresh_token_ciphertext,id_token_ciphertext FROM credential_accounts WHERE id='credential-null'",
        )
      ).rows,
    ).toEqual([
      { access_token_ciphertext: null, refresh_token_ciphertext: null, id_token_ciphertext: null },
    ]);
  }

  it("migrates a fresh empty database through both stages", async () => {
    await client.query(
      "DROP SCHEMA public CASCADE; DROP SCHEMA drizzle CASCADE; CREATE SCHEMA public",
    );
    expect(await db().transaction((tx) => detectLegacyAppSecrets(tx))).toBe(false);
    const result = await cli(databaseUrl);
    expect(result.code, result.output).toBe(0);
    expect(await legacyColumns()).toEqual([]);
    expect(await journal()).toContain(KBS_CONTRACT_MIGRATION);
    expect(await journal()).toContain(APP_SECRETS_CONTRACT_MIGRATION);
    expect(await journal()).toContain(CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION);
    expect(await db().transaction((tx) => detectLegacyAppSecrets(tx))).toBe(false);
    expect(await db().transaction((tx) => detectUnboundCredentialTokens(tx))).toBe(false);
  }, 180_000);

  it("upgrades populated history from before stage 1 and preserves its hook boundary", async () => {
    await clone("pre-kbs");
    await seed();
    await client.query("UPDATE projects SET git_token=$1 WHERE id='project'", [
      "synthetic-stage-one-token",
    ]);
    let stageOneHook = false;
    await runMigrations({
      databaseUrl,
      beforeContract: async () => {
        stageOneHook = true;
        expect(await journal()).not.toContain(KBS_CONTRACT_MIGRATION);
        expect(await journal()).not.toContain(APP_SECRETS_EXPAND_MIGRATION);
        expect(
          (await client.query<{ count: number }>("SELECT count(*)::int AS count FROM secrets"))
            .rows[0]?.count,
        ).toBe(1);
      },
    });
    expect(stageOneHook).toBe(true);
    await assertEncryptedColumns();
    expect(await legacyColumns()).toEqual([]);
  }, 180_000);

  it("upgrades completed KBS history and reruns online without resealing secrets", async () => {
    await seed();
    expect(await journal()).toContain(KBS_CONTRACT_MIGRATION);
    await runMigrations({ databaseUrl });
    await assertEncryptedColumns();
    expect(await legacyColumns()).toEqual([]);
    const before = {
      journal: await journal(),
      ciphertexts: await columnCiphertexts(),
    };
    const app = new Client({ connectionString: databaseUrl, application_name: "unc-app" });
    await app.connect();
    try {
      await runMigrations({ databaseUrl });
      expect({
        journal: await journal(),
        ciphertexts: await columnCiphertexts(),
      }).toEqual(before);
      expect((await app.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
    } finally {
      await app.end();
    }
  }, 180_000);

  it("refuses stage-2-only legacy clients before any migration", async () => {
    await seed();
    const before = await journal();
    const app = new Client({ connectionString: databaseUrl, application_name: "unc-app" });
    await app.connect();
    try {
      const result = await cli(databaseUrl);
      expect(result.code).toBe(1);
      expect(result.output).toContain('application_names: "unc-app": 1');
      expect(result.output).not.toContain(SECRET);
      expect(await journal()).toEqual(before);
      expect(await legacyColumns()).toHaveLength(COLUMNS.length);
      expect(
        (
          await client.query(
            "SELECT column_name FROM information_schema.columns WHERE table_name='projects' AND column_name='webhook_secret_ciphertext'",
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await app.end();
    }
  }, 180_000);

  it("rolls back earlier ciphertext writes when a later encryption fails and blocks contract", async () => {
    await seed();
    let calls = 0;
    const beforeContract = vi.fn();
    await expect(
      runMigrations({
        databaseUrl,
        beforeAppSecretsContract: beforeContract,
        appSecretsBackfill: {
          encrypt: (ref, value) => {
            calls += 1;
            if (calls === 2) throw new Error(SECRET);
            return encryptAppSecret(ref, value);
          },
        },
      }),
    ).rejects.toThrow(
      "App secret backfill failed: slack_installation_secrets row slack column signing_secret",
    );
    expect(calls).toBe(2);
    expect(beforeContract).not.toHaveBeenCalled();
    expect(await columnCiphertexts()).toEqual(COLUMNS.map(() => null));
    expect(
      (
        await client.query<{ bot_token_fingerprint: string | null }>(
          "SELECT bot_token_fingerprint FROM slack_installation_secrets",
        )
      ).rows[0]?.bot_token_fingerprint,
    ).toBeNull();
    expect(await journal()).toContain(APP_SECRETS_EXPAND_MIGRATION);
    expect(await journal()).not.toContain(APP_SECRETS_CONTRACT_CHECKS_MIGRATION);
    expect(await legacyColumns()).toHaveLength(COLUMNS.length);
  }, 180_000);

  it("reconciles changed, null and deleted source rows after committed backfill and contract DDL failure", async () => {
    await seed();
    await expect(
      runMigrations({
        databaseUrl,
        beforeAppSecretsContract: async () => {
          await client.query(
            "CREATE VIEW app_secret_contract_blocker AS SELECT webhook_secret FROM projects",
          );
        },
      }),
    ).rejects.toThrow();
    expect(await legacyColumns()).toHaveLength(COLUMNS.length);
    expect(await journal()).not.toContain(APP_SECRETS_CONTRACT_MIGRATION);
    await assertEncryptedColumns("cutover");
    const before = await columnCiphertexts();
    await client.query(
      "DROP VIEW app_secret_contract_blocker; UPDATE projects SET webhook_secret=NULL; DELETE FROM mcp_oauth_pending;",
    );
    await client.query("UPDATE slack_installation_secrets SET bot_token=$1", [
      "synthetic-replacement",
    ]);
    await runMigrations({ databaseUrl });
    const after = await columnCiphertexts();
    expect(after[0]).not.toBe(before[0]);
    expect(
      decryptAppSecret(
        { table: "slack_installation_secrets", column: "bot_token_ciphertext", rowId: "slack" },
        must(after[0], "Updated token"),
      ),
    ).toBe("synthetic-replacement");
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBeNull();
    expect(after[7]).toBeNull();
    expect(
      (
        await client.query<{ bot_token_fingerprint: string | null }>(
          "SELECT bot_token_fingerprint FROM slack_installation_secrets",
        )
      ).rows[0]?.bot_token_fingerprint,
    ).toBe(appSecretFingerprint("synthetic-replacement"));
    expect(
      (
        await client.query(
          "SELECT access_token_ciphertext,refresh_token_ciphertext,id_token_ciphertext FROM credential_accounts WHERE id='credential-null'",
        )
      ).rows,
    ).toEqual([
      { access_token_ciphertext: null, refresh_token_ciphertext: null, id_token_ciphertext: null },
    ]);
    expect(await legacyColumns()).toEqual([]);
  }, 180_000);

  it("contract checks reject skipped encryption for every active secret source pair", async () => {
    await seed();
    await expect(
      runMigrations({
        databaseUrl,
        beforeAppSecretsContract: () => Promise.reject(new Error("pause before contract")),
      }),
    ).rejects.toThrow("pause before contract");
    const ciphertexts = await columnCiphertexts();
    for (const [index, c] of COLUMNS.entries()) {
      await client.query(`UPDATE "${c.table}" SET "${c.old}_ciphertext"=NULL WHERE "${c.key}"=$1`, [
        c.id,
      ]);
      await expect(
        migrate(db(), {
          migrationsFolder: await prefixThrough(APP_SECRETS_CONTRACT_CHECKS_MIGRATION),
        }),
      ).rejects.toThrow();
      expect(await journal()).not.toContain(APP_SECRETS_CONTRACT_CHECKS_MIGRATION);
      await client.query(`UPDATE "${c.table}" SET "${c.old}_ciphertext"=$1 WHERE "${c.key}"=$2`, [
        ciphertexts[index],
        c.id,
      ]);
    }
    await migrate(db(), {
      migrationsFolder: await prefixThrough(APP_SECRETS_CONTRACT_CHECKS_MIGRATION),
    });
    expect(await journal()).toContain(APP_SECRETS_CONTRACT_CHECKS_MIGRATION);
    await client.query("UPDATE slack_installation_secrets SET bot_token_fingerprint=NULL");
    await expect(migrate(db(), { migrationsFolder: MIGRATIONS })).rejects.toThrow();
    expect(await legacyColumns()).toHaveLength(COLUMNS.length);
    await client.query("UPDATE slack_installation_secrets SET bot_token_fingerprint=$1", [
      appSecretFingerprint(SECRET),
    ]);
    // Bypassing the runner leaves empty-identity credential tokens; the binding guard refuses them.
    const bypass = await migrate(db(), { migrationsFolder: MIGRATIONS }).then(
      () => null,
      (error: Error) => error,
    );
    expect(migrationFailure(bypass)).toContain("not bound to their row identity");
    expect(await legacyColumns()).toHaveLength(COLUMNS.length);
    expect(await journal()).not.toContain(CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION);
    await runMigrations({ databaseUrl });
    expect(await legacyColumns()).toEqual([]);
    expect(await journal()).toContain(APP_SECRETS_CONTRACT_MIGRATION);
    expect(await journal()).toContain(CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION);
    await assertEncryptedColumns();
  }, 180_000);

  const BINDING_ROWS = [
    {
      id: "bound-a",
      identity: { userId: "user", providerId: "github", accountId: "1001" },
      tokens: { accessToken: SECRET, refreshToken: "synthetic-refresh", idToken: "" },
    },
    {
      id: "bound-b",
      identity: { userId: "other", providerId: "github", accountId: "2002" },
      tokens: { accessToken: "synthetic-other-access", refreshToken: null, idToken: null },
    },
  ] as const;
  const EMPTY_IDENTITY = { userId: "", providerId: "", accountId: "" };
  function legacyTokenRef(column: string) {
    return { table: "credential_accounts", column, rowId: "" };
  }
  async function seedBinding() {
    await client.query(`
      INSERT INTO users (id,name,email) VALUES ('user','Synthetic','apps@example.test'),
        ('other','Other','other@example.test');
      INSERT INTO credential_accounts (id,account_id,provider_id,user_id,password)
        VALUES ('password','user','credential','user','synthetic-hash');
    `);
    for (const row of BINDING_ROWS) {
      const values = Object.entries(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS).map(([key, column]) => {
        const value = row.tokens[key as keyof typeof row.tokens];
        return value === null ? null : encryptAppSecret(legacyTokenRef(column), value);
      });
      await client.query(
        `INSERT INTO credential_accounts (id,user_id,provider_id,account_id,access_token_ciphertext,refresh_token_ciphertext,id_token_ciphertext)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [row.id, row.identity.userId, row.identity.providerId, row.identity.accountId, ...values],
      );
    }
  }
  async function tokenCiphertexts() {
    return (
      await client.query<Record<string, string | null>>(
        "SELECT id,access_token_ciphertext,refresh_token_ciphertext,id_token_ciphertext FROM credential_accounts ORDER BY id",
      )
    ).rows;
  }
  async function markerColumn() {
    return (
      await client.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name='credential_accounts' AND column_name='token_identity_bound'",
      )
    ).rows.length;
  }
  async function assertBoundTokens() {
    const rows = await tokenCiphertexts();
    for (const seeded of BINDING_ROWS) {
      const stored = must(
        rows.find((row) => row.id === seeded.id),
        "Bound row",
      );
      for (const [key, column] of Object.entries(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS)) {
        const expected = seeded.tokens[key as keyof typeof seeded.tokens];
        const envelope = stored[column] ?? null;
        if (expected === null) {
          expect(envelope).toBeNull();
          continue;
        }
        const ciphertext = must(envelope, "Bound ciphertext");
        expect(
          decryptAppSecret(credentialAccountTokenRef(column, seeded.identity), ciphertext),
        ).toBe(expected);
        expect(() => decryptAppSecret(legacyTokenRef(column), ciphertext)).toThrow();
        expect(() =>
          decryptAppSecret(credentialAccountTokenRef(column, EMPTY_IDENTITY), ciphertext),
        ).toThrow();
      }
    }
    const transplanted = must(
      rows.find((row) => row.id === "bound-a")?.access_token_ciphertext,
      "Source access token",
    );
    expect(() =>
      decryptAppSecret(
        credentialAccountTokenRef("access_token_ciphertext", BINDING_ROWS[1].identity),
        transplanted,
      ),
    ).toThrow();
  }

  it("binds empty-identity credential tokens once after refusing live clients", async () => {
    await clone("pre-binding");
    await seedBinding();
    expect(await db().transaction((tx) => detectUnboundCredentialTokens(tx))).toBe(true);
    const before = { journal: await journal(), tokens: await tokenCiphertexts() };
    const app = new Client({ connectionString: databaseUrl, application_name: "unc-app" });
    await app.connect();
    try {
      const result = await cli(databaseUrl);
      expect(result.code).toBe(1);
      expect(result.output).toContain('application_names: "unc-app": 1');
      expect(result.output).not.toContain("synthetic-other-access");
      expect({ journal: await journal(), tokens: await tokenCiphertexts() }).toEqual(before);
    } finally {
      await app.end();
    }
    await runMigrations({ databaseUrl });
    await assertBoundTokens();
    expect(await markerColumn()).toBe(0);
    expect(await journal()).toContain(CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION);
    expect(await db().transaction((tx) => detectUnboundCredentialTokens(tx))).toBe(false);
    const after = { journal: await journal(), tokens: await tokenCiphertexts() };
    await runMigrations({ databaseUrl });
    expect({ journal: await journal(), tokens: await tokenCiphertexts() }).toEqual(after);
  }, 180_000);

  it("rolls back credential token binding when a later encryption fails and blocks contract", async () => {
    await clone("pre-binding");
    await seedBinding();
    const before = await tokenCiphertexts();
    const beforeContract = vi.fn();
    let calls = 0;
    await expect(
      runMigrations({
        databaseUrl,
        beforeCredentialTokenContract: beforeContract,
        credentialTokenBinding: {
          encrypt: (ref, value) => {
            calls += 1;
            if (calls === 2) throw new Error(SECRET);
            return encryptAppSecret(ref, value);
          },
        },
      }),
    ).rejects.toThrow(
      "Credential token binding failed: credential_accounts row bound-a column refresh_token_ciphertext",
    );
    expect(beforeContract).not.toHaveBeenCalled();
    expect(await tokenCiphertexts()).toEqual(before);
    expect(
      (await client.query("SELECT id FROM credential_accounts WHERE token_identity_bound")).rows,
    ).toEqual([]);
    expect(await journal()).toContain(CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION);
    expect(await journal()).not.toContain(CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION);
  }, 180_000);

  it("keeps committed bindings when contract DDL fails and completes on rerun", async () => {
    await clone("pre-binding");
    await seedBinding();
    await expect(
      runMigrations({
        databaseUrl,
        beforeCredentialTokenContract: async () => {
          await client.query(
            "CREATE VIEW credential_binding_blocker AS SELECT token_identity_bound FROM credential_accounts",
          );
        },
      }),
    ).rejects.toThrow();
    expect(await journal()).not.toContain(CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION);
    expect(await markerColumn()).toBe(1);
    await assertBoundTokens();
    const bound = await tokenCiphertexts();
    await client.query("DROP VIEW credential_binding_blocker");
    await runMigrations({ databaseUrl });
    expect(await tokenCiphertexts()).toEqual(bound);
    expect(await markerColumn()).toBe(0);
    expect(await journal()).toContain(CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION);
  }, 180_000);

  it.each([
    { name: "missing", value: null },
    { name: "malformed", value: `bad:${SECRET}` },
  ])(
    "refuses $name keyring before connecting with a valid KBS key",
    async ({ value }) => {
      const result = await cli("postgres://unc:unc@127.0.0.1:1/unreachable", value);
      expect(result.code).toBe(1);
      expect(result.output).toContain("APP_SECRETS_KEYRING");
      expect(result.output).toContain("kid:hex64");
      expect(result.output).not.toContain(SECRET);
      expect(result.output).not.toContain("ECONNREFUSED");
    },
    30_000,
  );
});
