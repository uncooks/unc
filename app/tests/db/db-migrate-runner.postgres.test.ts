import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { LOOP_SEED_INVALIDATION_SQL } from "@/server/db/loop-seed-invalidation";
import { releaseTestAccountKeys, openTestSecret, openSealedSecret } from "../helpers/secrets";
import { sealLegacySecret } from "@/server/kbs/backfill";
import { TEST_APP_SECRETS_KEYRING } from "../fixtures/app-secrets";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { access, cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getColumns, getTableName, sql, type Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { Client, Pool } from "pg";
import type { JsonValue } from "@/lib/json-value";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { appRelations, tasks, taskStates } from "@/server/db/schema";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import * as dbClient from "@/server/db/client";
import { handleKbsAuth, handleKbsAttest, handleKbsResource } from "@/server/kbs/kbs-endpoint";
import { projectGitEnvelope as envelopeForProject } from "../helpers/secrets";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  createHpkeSuite,
  decodeBase64Url,
  sealedEnvelopeSchema,
  utf8,
} from "@/lib/sealed-secret";
import {
  KBS_CONTRACT_MIGRATION,
  KBS_EXPAND_MIGRATION,
  RUNTIME_OWNERSHIP_BACKFILL_MIGRATION,
  runMigrations,
} from "../../scripts/db-migrate";
import {
  describePostgres,
  createPostgresTestEnv,
  trackPostgresPoolClosure,
  runPostgresCleanup,
  postgresTestUrl,
  TEMPLATE_DB_PREFIX,
  withDatabase,
  scratchDatabasePrefix,
} from "../helpers/postgres";

const MASTER = "12".repeat(32);
const API_KEY = "rt_synthetic_migration_runner";
const MIGRATIONS = resolve("drizzle/migrations");
const LEGACY = [
  "projects.git_token",
  "account_integrations.bearer_token",
  "account_integrations.static_headers",
  "integration_oauth_tokens.access_token",
  "integration_oauth_tokens.refresh_token",
  "runtimes.env",
].sort();
const values = {
  git: "synthetic-git-token-1234",
  unicode: '船の合成秘密\n"quoted"-雪山',
  large: "L".repeat(65_536),
  access: "synthetic-access-token-5678",
  refresh: "synthetic-refresh-token-9012",
};
const expected = [
  {
    account: "a",
    scope: "project",
    id: "git",
    name: "git_token",
    value: values.git,
    last4: "1234",
  },
  { account: "a", scope: "project", id: "empty", name: "git_token", value: "", last4: null },
  {
    account: "b",
    scope: "project",
    id: "unicode",
    name: "git_token",
    value: values.unicode,
    last4: '"-雪山',
  },
  {
    account: "a",
    scope: "account",
    id: "mcp",
    name: "mcp_bearer_token",
    value: values.large,
    last4: "LLLL",
  },
  { account: "a", scope: "account", id: "mcp", name: "mcp_header:X-Empty", value: "", last4: null },
  {
    account: "a",
    scope: "account",
    id: "mcp",
    name: "mcp_header:X-Short",
    value: "xy",
    last4: null,
  },
  {
    account: "a",
    scope: "account",
    id: "mcp",
    name: "mcp_header:X-Unicode",
    value: values.unicode,
    last4: '"-雪山',
  },
  {
    account: "a",
    scope: "account",
    id: "oauth",
    name: "mcp_oauth_access_token",
    value: values.access,
    last4: "5678",
  },
  {
    account: "b",
    scope: "account",
    id: "oauth-b",
    name: "mcp_oauth_access_token",
    value: "",
    last4: null,
  },
  {
    account: "b",
    scope: "account",
    id: "oauth-b",
    name: "mcp_oauth_refresh_token",
    value: values.refresh,
    last4: "9012",
  },
  { account: "a", scope: "runtime", id: "account-rt", name: "EMPTY", value: "", last4: null },
  { account: "a", scope: "runtime", id: "account-rt", name: "SHORT", value: "abc", last4: null },
  {
    account: "b",
    scope: "runtime",
    id: "scoped-rt",
    name: "UNICODE",
    value: values.unicode,
    last4: '"-雪山',
  },
  {
    account: "a",
    scope: "runtime",
    id: "unpinned-rt",
    name: "LEGACY",
    value: "synthetic-legacy-env-3456",
    last4: "3456",
  },
];

type SubprocessEnv = Record<string, string | undefined>;

function subprocess(command: string, args: string[], env: SubprocessEnv, input?: string) {
  // Subprocesses can omit NODE_ENV despite Next augmenting ProcessEnv with a required field.
  const child = spawn(command, args, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    stderr += chunk.toString();
  });
  child.stdin.end(input);
  const done = new Promise<{ code: number | null; output: string; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        resolve({ code, output, stdout, stderr });
      });
    },
  );
  return { child, done };
}

async function until(check: () => Promise<boolean>, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error("Migration barrier did not reach the expected state");
}

interface SecretRow {
  id: string;
  account_id: string;
  scope: string;
  scope_id: string;
  name: string;
  kid: string;
  ciphertext: string;
  bind_purpose: string | null;
  bind_target: string | null;
  bind_label: string | null;
  last4: string | null;
  created_at: Date;
  updated_at: Date;
}

describePostgres("sealed-secret migration runner against historical PostgreSQL", () => {
  let admin: Client;
  let appPool: Pool;
  let closeAppPool: () => Promise<void>;
  let cleanupDatabase: (() => Promise<void>) | undefined;
  let baseUrl: string;
  let client: Client;
  let database: string;
  let databaseUrl: string;
  let template: string;
  let directory: string;
  let historical: string;

  const rows = async () =>
    (await client.query<SecretRow>("SELECT * FROM secrets ORDER BY scope, scope_id, name")).rows;
  const journalState = async () =>
    (
      await client.query<{ name: string }>(
        "SELECT * FROM drizzle.__drizzle_migrations ORDER BY name",
      )
    ).rows;
  const journal = async () => (await journalState()).map((row) => row.name);
  const columns = async () => {
    const result = await client.query<{ table_name: string; column_name: string }>(`
      SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public'
    `);
    return result.rows
      .map((row) => `${row.table_name}.${row.column_name}`)
      .filter((name) => LEGACY.includes(name))
      .sort();
  };
  const cli = (key: string | null = MASTER, extra: SubprocessEnv = {}, minimal = false) => {
    // PATH lets pnpm execute its tsx shim; no unrelated app configuration is inherited.
    const env: SubprocessEnv = minimal ? { PATH: process.env.PATH } : { ...process.env };
    delete env.LOCAL_KBS_MASTER_KEY;
    return subprocess("pnpm", ["db:migrate"], {
      ...env,
      DATABASE_URL: databaseUrl,
      APP_SECRETS_KEYRING: TEST_APP_SECRETS_KEYRING,
      ...(key === null ? {} : { LOCAL_KBS_MASTER_KEY: key }),
      ...extra,
    });
  };
  const succeeds = async () => {
    const result = await cli().done;
    expect(result.output).not.toContain(values.git);
    expect(result.code, result.output).toBe(0);
  };

  beforeAll(async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    baseUrl = base;
    directory = await mkdtemp(join(tmpdir(), "unc-kbs-runner-test-"));
    historical = join(directory, "historical");
    template = `${TEMPLATE_DB_PREFIX}kbs_${String(process.pid)}_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
    admin = new Client({ connectionString: base });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${template}"`);
    const prefixClient = new Client({ connectionString: withDatabase(base, template) });
    await prefixClient.connect();
    try {
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name < KBS_EXPAND_MIGRATION) {
          await cp(join(MIGRATIONS, entry.name), join(historical, entry.name), { recursive: true });
        }
      }
      await migrate(drizzle({ client: prefixClient }), { migrationsFolder: historical });
    } finally {
      await prefixClient.end();
    }
  }, 180_000);

  beforeEach(async () => {
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", MASTER);
    database = `${scratchDatabasePrefix()}kbs_${String(process.pid)}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    databaseUrl = withDatabase(baseUrl, database);
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE "${template}"`);
    client = new Client({ connectionString: databaseUrl, application_name: "unc-migrate" });
    await client.connect();
    appPool = new Pool({ connectionString: databaseUrl, application_name: "unc-migrate" });
    closeAppPool = trackPostgresPoolClosure(appPool);
    const observer = client;
    const name = database;
    const close = closeAppPool;
    cleanupDatabase = () =>
      runPostgresCleanup([
        close,
        () => observer.end(),
        async () => {
          await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        },
      ]);
  }, 60_000);

  async function teardown() {
    const cleanup = cleanupDatabase;
    cleanupDatabase = undefined;
    await cleanup?.();
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    await teardown();
  }, 60_000);
  afterAll(async () => {
    if (template) await admin.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
    await admin.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }, 60_000);

  it("surfaces a terminated pool backend while closing the observer and dropping its database", async () => {
    const pooled = await appPool.connect();
    const poolPid = (await pooled.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]
      ?.pid;
    const observerPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
      .rows[0]?.pid;
    const terminated = new Promise<void>((resolve) =>
      pooled.once("error", () => {
        resolve();
      }),
    );
    expect(poolPid).toEqual(expect.any(Number));
    expect(observerPid).toEqual(expect.any(Number));
    pooled.release();
    await admin.query("SELECT pg_terminate_backend($1)", [poolPid]);
    await terminated;
    let observerEnded = false;
    client.once("end", () => {
      observerEnded = true;
    });
    const failure = await teardown().catch((error: Error) => error);
    const reported = z
      .object({ errors: z.array(z.object({ errors: z.array(z.object({ code: z.string() })) })) })
      .parse(failure);
    expect(reported.errors).toHaveLength(1);
    expect(reported.errors[0]?.errors.map((error) => error.code)).toContain("57P01");
    expect(observerEnded).toBe(true);
    expect(
      (await admin.query("SELECT datname FROM pg_database WHERE datname=$1", [database])).rows,
    ).toEqual([]);
    expect(
      (await admin.query("SELECT pid FROM pg_stat_activity WHERE pid=$1", [observerPid])).rows,
    ).toEqual([]);
  });

  async function seed() {
    await client.query(`
      INSERT INTO accounts (id,slug,created_at) VALUES ('a','synthetic-a',now()),('b','synthetic-b',now()),('no-runtime','synthetic-no-runtime',now());
      INSERT INTO users (id,name,email) VALUES ('user','Synthetic','synthetic@example.test');
      INSERT INTO members (id,user_id,organization_id,role,created_at) VALUES
        ('later','user','b','member','2025-01-02'),('earlier','user','a','member','2025-01-01');
      INSERT INTO projects (id,slug,account_id,git_token) VALUES
        ('git','git','a',NULL),('empty','empty','a',''),('null','null','a',NULL),('unicode','unicode','b',NULL);
      INSERT INTO account_integrations (id,account_id,provider,display_name,alias,url,auth_type) VALUES
        ('mcp','a','mcp','Synthetic bearer','mcp','https://mcp.example.test','bearer'),
        ('oauth','a','mcp','Synthetic OAuth','oauth','https://oauth.example.test','oauth'),
        ('oauth-b','b','mcp','Synthetic OAuth B','oauth-b','https://oauth-b.example.test','oauth');
    `);
    await client.query(
      "UPDATE projects SET repo_url='https://github.com/o/r',git_provider='github',default_branch='main' WHERE id IN ('git','empty','unicode')",
    );
    await client.query("UPDATE projects SET git_token=$1 WHERE id='git'", [values.git]);
    await client.query("UPDATE projects SET git_token=$1 WHERE id='unicode'", [values.unicode]);
    await client.query(
      "UPDATE account_integrations SET bearer_token=$1,static_headers=$2::jsonb WHERE id='mcp'",
      [
        values.large,
        JSON.stringify({ "X-Empty": "", "X-Short": "xy", "X-Unicode": values.unicode }),
      ],
    );
    await client.query(
      `INSERT INTO integration_oauth_tokens (id,account_id,provider,account_integration_id,access_token,refresh_token)
      VALUES ('oauth-token','a','mcp','oauth',$1,NULL),('oauth-token-b','b','mcp','oauth-b','',$2)`,
      [values.access, values.refresh],
    );
    for (const [id, ownerType, owner, pin, env] of [
      ["account-rt", "account", "a", null, { EMPTY: "", SHORT: "abc" }],
      ["b-rt", "account", "b", null, {}],
      ["scoped-rt", "user", "user", "b", { UNICODE: values.unicode }],
      ["unpinned-rt", "user", "user", null, { LEGACY: "synthetic-legacy-env-3456" }],
    ] as const) {
      await client.query(
        `INSERT INTO runtimes (id,owner_type,owner_id,scoped_account_id,name,api_key_hash,status,env)
        VALUES ($1,$2,$3,$4,$1,$5,'disconnected',$6::jsonb)`,
        [id, ownerType, owner, pin, hashApiKey(API_KEY), JSON.stringify(env)],
      );
    }
  }

  async function legacySnapshot() {
    return (
      await client.query<{ snapshot: JsonValue }>(`SELECT jsonb_build_object(
      'projects',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM projects p),
      'integrations',(SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM account_integrations i),
      'oauth',(SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM integration_oauth_tokens o),
      'runtimes',(SELECT jsonb_agg(to_jsonb(r) - 'admission_ordinal' ORDER BY id) FROM runtimes r)) AS snapshot`)
    ).rows;
  }

  it.each([null, "", " ", "x".repeat(64), "ab".repeat(31)])(
    "refuses key %j before changing columns or journal",
    async (key) => {
      await seed();
      const before = await legacySnapshot();
      const names = await journalState();
      const result = await cli(key).done;
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("LOCAL_KBS_MASTER_KEY");
      expect(await columns()).toEqual(LEGACY);
      expect(await journalState()).toEqual(names);
      expect(await legacySnapshot()).toEqual(before);
    },
    120_000,
  );

  it("rolls back pinning, keys and secrets for a user runtime without membership", async () => {
    await seed();
    await client.query(
      "INSERT INTO users (id,name,email) VALUES ('orphan','Synthetic orphan','orphan@example.test')",
    );
    await client.query(`INSERT INTO runtimes (id,owner_type,owner_id,name,api_key_hash,status)
      VALUES ('zzz-orphan','user','orphan','Synthetic orphan','synthetic-unused-hash','disconnected')`);
    const before = await legacySnapshot();
    const result = await cli().done;
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(
      "Secret backfill failed: runtimes row zzz-orphan column scoped_account_id",
    );
    expect(await columns()).toEqual(LEGACY);
    expect(await legacySnapshot()).toEqual(before);
    expect(await rows()).toEqual([]);
    expect((await client.query("SELECT * FROM account_keys")).rows).toEqual([]);
    expect(await journal()).toContain(KBS_EXPAND_MIGRATION);
    expect(await journal()).not.toContain(KBS_CONTRACT_MIGRATION);
  }, 120_000);

  it("breaks equal membership timestamps by organization id when pinning", async () => {
    await seed();
    await client.query(`
      INSERT INTO users (id,name,email) VALUES ('tie-user','Synthetic tie','tie@example.test');
      INSERT INTO members (id,user_id,organization_id,role,created_at) VALUES
        ('tie-first','tie-user','b','member','2025-01-01'),
        ('tie-last','tie-user','a','member','2025-01-01');
      INSERT INTO runtimes (id,owner_type,owner_id,name,api_key_hash,status,env)
        VALUES ('tie-rt','user','tie-user','Synthetic tie','synthetic-unused-hash','disconnected',
          '{"TIE":"synthetic-tie-env-1234"}'::jsonb);
    `);
    await succeeds();
    expect(
      (await client.query("SELECT account_id, assignee_user_id FROM runtimes WHERE id='tie-rt'"))
        .rows,
    ).toEqual([{ account_id: "a", assignee_user_id: "tie-user" }]);
    const stored = (await rows()).filter((row) => row.scope_id === "tie-rt");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      account_id: "a",
      scope: "runtime",
      name: "TIE",
      last4: "1234",
    });
    expect(
      (await client.query("SELECT account_id FROM account_keys WHERE id=$1", [stored[0]?.kid]))
        .rows,
    ).toEqual([{ account_id: "a" }]);
  }, 120_000);

  it("seals env under the historical pin and retires the departed member’s runtime at ownership cutover", async () => {
    await seed();
    await client.query(`
      INSERT INTO users (id,name,email) VALUES ('left-user','Synthetic former member','left@example.test');
      INSERT INTO members (id,user_id,organization_id,role,created_at) VALUES
        ('left-current','left-user','a','member','2025-01-01'),
        ('left-former','left-user','b','member','2025-01-02');
      INSERT INTO runtimes (id,owner_type,owner_id,scoped_account_id,name,api_key_hash,status,env)
        VALUES ('left-rt','user','left-user','b','Synthetic pinned','synthetic-unused-hash','disconnected',
          '{"PINNED":"synthetic-pinned-env-5678"}'::jsonb);
      DELETE FROM members WHERE id='left-former';
    `);
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", MASTER);
    let inspectedLegacyPin = false;
    await runMigrations({
      databaseUrl,
      beforeContract: async () => {
        expect(
          (await client.query("SELECT scoped_account_id FROM runtimes WHERE id='left-rt'")).rows,
        ).toEqual([{ scoped_account_id: "b" }]);
        expect((await rows()).filter((row) => row.scope_id === "left-rt")).toMatchObject([
          { account_id: "b", scope: "runtime", name: "PINNED", last4: "5678" },
        ]);
        inspectedLegacyPin = true;
      },
    });
    expect(inspectedLegacyPin).toBe(true);
    expect(
      (await client.query("SELECT organization_id FROM members WHERE user_id='left-user'")).rows,
    ).toEqual([{ organization_id: "a" }]);
    expect((await client.query("SELECT id FROM runtimes WHERE id='left-rt'")).rows).toEqual([]);
    expect((await rows()).filter((row) => row.scope_id === "left-rt")).toEqual([]);
  }, 120_000);

  it("upgrades a v1-era database to active-generation destination-bound envelopes", async () => {
    await seed();
    await succeeds();
    const db = drizzle({ client: appPool, relations: appRelations });
    const broker = new LocalKbsBroker(db);
    const source = await broker.publicKey("a");
    const legacy = await sealLegacySecret(source.publicKey, source.kid, values.git);
    const active = await db.transaction((tx) => broker.rotateAccountKey(tx, "a"));
    await client.query("DELETE FROM secrets");
    await client.query(
      "ALTER TABLE secrets DROP CONSTRAINT secrets_binding_check; ALTER TABLE secrets DROP COLUMN bind_purpose, DROP COLUMN bind_target, DROP COLUMN bind_label",
    );
    await client.query(
      "INSERT INTO secrets (id,account_id,scope,scope_id,name,kid,ciphertext) VALUES ('v1','a','project','git','git_token',$1,$2)",
      [legacy.kid, `${legacy.enc}.${legacy.ct}`],
    );
    await client.query(
      "DELETE FROM drizzle.__drizzle_migrations WHERE name LIKE '%_secret_bindings_v2'",
    );
    await succeeds();
    const [row] = await rows();
    expect(row).toMatchObject({
      id: "v1",
      kid: active.kid,
      bind_purpose: "git-token",
      bind_target: "https://github.com",
      bind_label: "",
    });
    const before = await rows();
    await succeeds();
    expect(await rows()).toEqual(before);
  }, 120_000);

  it("rolls back partial sealing after A and retries successfully", async () => {
    await seed();
    const before = await legacySnapshot();
    let sealed = 0;
    await expect(
      runMigrations({
        databaseUrl,
        backfill: {
          seal: async (...args) => {
            if (++sealed === 3) throw new Error("synthetic seal failure");
            return sealLegacySecret(...args);
          },
        },
      }),
    ).rejects.toThrow("Secret backfill failed:");
    expect(sealed).toBe(3);
    expect(await legacySnapshot()).toEqual(before);
    expect(await columns()).toEqual(LEGACY);
    expect(await rows()).toEqual([]);
    expect((await client.query("SELECT * FROM account_keys")).rows).toEqual([]);
    expect(await journal()).toContain(KBS_EXPAND_MIGRATION);
    expect(await journal()).not.toContain(KBS_CONTRACT_MIGRATION);
    await succeeds();
  }, 120_000);

  async function resourceThroughEndpoint(
    runtimeId: string,
    runtimePublicKey: string,
    accountId: string,
  ) {
    const appDb = drizzle({ client: appPool, relations: appRelations });
    const injected = vi.spyOn(dbClient, "getAdmissionDb").mockReturnValue(appDb);
    const request = (path: string, body?: object, extra: Record<string, string> = {}) =>
      new Request(`https://cp.test/api/kbs/v0/${path}`, {
        method: body ? "POST" : "GET",
        headers: { "x-unc-peer-source": randomUUID(), ...extra },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    try {
      const auth = await handleKbsAuth(
        request("auth", { version: "0.1.0", tee: "unc-software", "extra-params": { runtimeId } }),
      );
      expect(auth.status).toBe(200);
      const { nonce } = z.object({ nonce: z.string() }).parse(await auth.json());
      const cookie = auth.headers.get("set-cookie")?.split(";")[0] ?? "";
      const attest = await handleKbsAttest(
        request(
          "attest",
          {
            "tee-pubkey": { kty: "OKP", crv: "X25519", x: runtimePublicKey },
            "tee-evidence": { runtimeId, apiKey: API_KEY, nonce },
          },
          { cookie },
        ),
      );
      expect(attest.status).toBe(200);
      const { token, accountId: attestedAccountId } = z
        .strictObject({ token: z.string(), accountId: z.string() })
        .parse(await attest.json());
      expect(attestedAccountId).toBe(accountId);
      const response = await handleKbsResource(
        request(`resource/${accountId}/account-key/current`, undefined, {
          authorization: `Bearer ${token}`,
        }),
        accountId,
        "current",
      );
      expect(response.status).toBe(200);
      return z
        .object({
          accountId: z.string(),
          keys: z.array(
            z.object({
              kid: z.string(),
              status: z.enum(["active", "retiring"]),
              publicKey: z.string(),
              enc: z.string(),
              ct: z.string(),
            }),
          ),
        })
        .parse(await response.json());
    } finally {
      injected.mockRestore();
    }
  }

  it("contracts historical secrets, releases opening keys through the handler, and reruns unchanged", async () => {
    await seed();
    await succeeds();
    expect(await columns()).toEqual([]);
    expect(await journal()).toContain(KBS_CONTRACT_MIGRATION);
    expect(
      (await client.query("SELECT account_id FROM runtimes WHERE id='unpinned-rt'")).rows,
    ).toEqual([{ account_id: "a" }]);
    expect(
      (await client.query("SELECT account_id FROM runtimes WHERE id='scoped-rt'")).rows,
    ).toEqual([{ account_id: "b" }]);
    const stored = await rows();
    expect(stored).toHaveLength(expected.length);
    expect(
      (await client.query("SELECT account_id FROM account_keys ORDER BY account_id")).rows,
    ).toEqual([{ account_id: "a" }, { account_id: "b" }, { account_id: "no-runtime" }]);
    for (const entry of expected) {
      const row = stored.find(
        (row) => row.scope === entry.scope && row.scope_id === entry.id && row.name === entry.name,
      );
      expect(row).toMatchObject({ account_id: entry.account, last4: entry.last4 });
      expect(row?.ciphertext.split(".")).toHaveLength(2);
      if (entry.value) expect(row?.ciphertext).not.toBe(entry.value);
    }
    for (const [runtimeId, account] of [
      ["account-rt", "a"],
      ["b-rt", "b"],
      ["scoped-rt", "b"],
      ["unpinned-rt", "a"],
    ] as const) {
      const recipient = await generateAccountKeyPair();
      try {
        const resource = await resourceThroughEndpoint(runtimeId, recipient.publicKey, account);
        expect(resource.accountId).toBe(account);
        const suite = createHpkeSuite();
        for (const key of resource.keys) {
          const context = await suite.createRecipientContext({
            recipientKey: await suite.kem.deserializePrivateKey(recipient.privateKey),
            enc: decodeBase64Url(key.enc),
            info: utf8.encode(ACCOUNT_KEY_RELEASE_INFO),
          });
          const raw = new Uint8Array(
            await context.open(decodeBase64Url(key.ct), utf8.encode(key.kid)),
          );
          try {
            for (const row of stored.filter((row) => row.kid === key.kid)) {
              const [enc, ct] = row.ciphertext.split(".");
              const entry = expected.find(
                (entry) =>
                  entry.scope === row.scope && entry.id === row.scope_id && entry.name === row.name,
              );
              expect(
                await openSealedSecret(
                  raw,
                  sealedEnvelopeSchema.parse({
                    v: 2,
                    kid: row.kid,
                    enc,
                    ct,
                    bind: {
                      purpose: row.bind_purpose,
                      target: row.bind_target,
                      label: row.bind_label,
                    },
                  }),
                ),
              ).toBe(entry?.value);
            }
          } finally {
            raw.fill(0);
          }
        }
      } finally {
        recipient.privateKey.fill(0);
      }
    }
    const keys = (await client.query("SELECT * FROM account_keys ORDER BY id")).rows;
    const names = await journalState();
    await succeeds();
    expect(await rows()).toEqual(stored);
    expect((await client.query("SELECT * FROM account_keys ORDER BY id")).rows).toEqual(keys);
    expect(await journalState()).toEqual(names);
  }, 180_000);

  it("reconciles edits and deletions after committed backfill and failed contract", async () => {
    await seed();
    await expect(
      runMigrations({
        databaseUrl,
        beforeContract: async () => {
          await client.query(
            "CREATE VIEW synthetic_contract_guard AS SELECT git_token FROM projects",
          );
        },
      }),
    ).rejects.toThrow();
    const previous = await rows();
    expect(previous).toHaveLength(expected.length);
    expect(
      (await client.query("SELECT to_regclass('synthetic_contract_guard') AS view")).rows,
    ).toEqual([{ view: "synthetic_contract_guard" }]);
    expect(await columns()).toEqual(LEGACY);
    expect(await journal()).not.toContain(KBS_CONTRACT_MIGRATION);
    await expect(runMigrations({ databaseUrl })).rejects.toThrow();
    expect(await rows()).toEqual(previous);
    await client.query("DROP VIEW synthetic_contract_guard");
    await client.query(
      "UPDATE projects SET git_token='synthetic-updated-token-8888' WHERE id='git'",
    );
    await client.query("UPDATE projects SET git_token=NULL WHERE id='empty'");
    await client.query("DELETE FROM projects WHERE id='unicode'");
    await client.query(`UPDATE runtimes SET env=env-'SHORT' WHERE id='account-rt'`);
    await client.query(
      `UPDATE account_integrations SET static_headers=static_headers-'X-Short' WHERE id='mcp'`,
    );
    await client.query("DELETE FROM integration_oauth_tokens WHERE id='oauth-token'");
    await succeeds();
    const current = await rows();
    const db = drizzle({ client: appPool, relations: appRelations });
    const updated = await envelopeForProject(db, "git");
    if (!updated) throw new Error("Updated git token disappeared");
    expect(await openTestSecret(db, "a", updated)).toBe("synthetic-updated-token-8888");
    expect(current).toHaveLength(previous.length - 5);
    for (const row of current.filter((row) => row.scope_id !== "git")) {
      const original = previous.find((candidate) => candidate.id === row.id);
      if (!original) throw new Error("Migrated row identity changed");
      expect(row).toMatchObject({
        id: original.id,
        account_id: original.account_id,
        scope: original.scope,
        scope_id: original.scope_id,
        name: original.name,
        kid: original.kid,
        last4: original.last4,
        created_at: original.created_at,
      });
      expect(row.ciphertext).not.toBe(original.ciphertext);
      const entry = expected.find(
        (entry) =>
          entry.scope === row.scope && entry.id === row.scope_id && entry.name === row.name,
      );
      if (!entry) throw new Error("Migrated row has no expected plaintext");
      const keys = await releaseTestAccountKeys(db, row.account_id);
      try {
        const key = keys.find((key) => key.kid === row.kid);
        if (!key) throw new Error("Migrated row key is unavailable");
        const [enc, ct] = row.ciphertext.split(".");
        expect(
          await openSealedSecret(
            key.privateKey,
            sealedEnvelopeSchema.parse({
              v: 2,
              kid: row.kid,
              enc,
              ct,
              bind: { purpose: row.bind_purpose, target: row.bind_target, label: row.bind_label },
            }),
          ),
        ).toBe(entry.value);
      } finally {
        for (const key of keys) key.privateKey.fill(0);
      }
    }
    await succeeds();
    expect(await rows()).toEqual(current);
    expect(current.find((row) => row.scope_id === "git")).toMatchObject({ last4: "8888" });
    expect(current.find((row) => row.scope_id === "git")?.ciphertext).not.toBe(
      previous.find((row) => row.scope_id === "git")?.ciphertext,
    );
    for (const [id, name] of [
      ["empty", "git_token"],
      ["unicode", "git_token"],
      ["account-rt", "SHORT"],
      ["mcp", "mcp_header:X-Short"],
      ["oauth", "mcp_oauth_access_token"],
    ]) {
      expect(current.some((row) => row.scope_id === id && row.name === name)).toBe(false);
    }
  }, 120_000);

  it("aborts a conflicting stored ciphertext before B without changing legacy data", async () => {
    await seed();
    await expect(
      runMigrations({
        databaseUrl,
        beforeContract: () => Promise.reject(new Error("hold before B")),
      }),
    ).rejects.toThrow("hold before B");
    await client.query(
      "UPDATE secrets SET ciphertext='synthetic-corrupt-envelope' WHERE scope_id='git'",
    );
    const before = await legacySnapshot();
    const stored = await rows();
    const result = await cli().done;
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toContain("Secret backfill failed: projects row git column git_token");
    expect(result.output).not.toContain(values.git);
    expect(await legacySnapshot()).toEqual(before);
    expect(await rows()).toEqual(stored);
    expect(await columns()).toEqual(LEGACY);
    expect(await journal()).not.toContain(KBS_CONTRACT_MIGRATION);
  }, 120_000);

  it.each(["account", "kid"])(
    "aborts an existing secret with conflicting %s ownership before B",
    async (conflict) => {
      await seed();
      await expect(
        runMigrations({
          databaseUrl,
          beforeContract: () => Promise.reject(new Error("hold before B")),
        }),
      ).rejects.toThrow("hold before B");
      if (conflict === "account") {
        await client.query("UPDATE secrets SET account_id='b' WHERE scope_id='git'");
      } else {
        await client.query(
          "UPDATE secrets SET kid=(SELECT id FROM account_keys WHERE account_id='b') WHERE scope_id='git'",
        );
      }
      const before = await legacySnapshot();
      const stored = await rows();
      const names = await journalState();
      const result = await cli().done;
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toContain("Secret backfill failed: projects row git column git_token");
      expect(result.output).not.toContain(values.git);
      expect(await columns()).toEqual(LEGACY);
      expect(await legacySnapshot()).toEqual(before);
      expect(await rows()).toEqual(stored);
      expect(await journalState()).toEqual(names);
      expect(await journal()).not.toContain(KBS_CONTRACT_MIGRATION);
    },
    120_000,
  );

  it.skipIf(process.env.UNC_TEST_RUST_OPEN_CHECK !== "1")(
    "opens every migrated credential kind with the real Rust KBS client",
    async () => {
      await seed();
      await succeeds();
      const stored = await rows();
      const runRust = (argument: string) =>
        subprocess(
          "cargo",
          [
            "run",
            "--quiet",
            "--manifest-path",
            "../runtime/Cargo.toml",
            "--example",
            "kbs_open_check",
            "--",
            argument,
          ],
          process.env,
        ).done;
      const observed = new Set<string>();
      for (const [runtimeId, account] of [
        ["account-rt", "a"],
        ["b-rt", "b"],
        ["scoped-rt", "b"],
        ["unpinned-rt", "a"],
      ] as const) {
        const generated = await runRust("keygen");
        expect(generated.code, generated.stderr).toBe(0);
        const pair = z
          .object({ runtimePrivateKey: z.string(), runtimePublicKey: z.string() })
          .parse(JSON.parse(generated.stdout));
        const resource = await resourceThroughEndpoint(runtimeId, pair.runtimePublicKey, account);
        expect(resource.accountId).toBe(account);
        const envelopes = stored
          .filter((row) => row.account_id === account)
          .map((row) => {
            const [enc, ct] = row.ciphertext.split(".");
            const name =
              row.scope === "runtime"
                ? "runtime_env"
                : row.name.startsWith("mcp_header:")
                  ? "mcp_static_header"
                  : row.name;
            observed.add(name);
            return {
              name,
              envelope: {
                v: 2,
                kid: row.kid,
                enc,
                ct,
                bind: { purpose: row.bind_purpose, target: row.bind_target, label: row.bind_label },
              },
            };
          });
        const file = join(directory, `${runtimeId}.json`);
        try {
          await writeFile(
            file,
            JSON.stringify({ runtimePrivateKey: pair.runtimePrivateKey, resource, envelopes }),
            { mode: 0o600 },
          );
          const opened = await runRust(file);
          expect(opened.code, opened.stderr).toBe(0);
          const counts = z
            .record(z.string(), z.number().int().positive())
            .parse(JSON.parse(opened.stdout));
          const expectedCounts: Record<string, number> = {};
          for (const item of envelopes)
            expectedCounts[item.name] = (expectedCounts[item.name] ?? 0) + 1;
          expect(counts).toEqual(expectedCounts);
          expect(opened.stdout).not.toContain(values.git);
        } finally {
          await rm(file, { force: true });
        }
      }
      expect([...observed].sort()).toEqual(
        [
          "git_token",
          "mcp_bearer_token",
          "mcp_static_header",
          "mcp_oauth_access_token",
          "mcp_oauth_refresh_token",
          "runtime_env",
        ].sort(),
      );
    },
    900_000,
  );

  it.each(["unc-app", "", "pre-upgrade-app"])(
    "refuses cutover while legacy columns and a client session named %j exist",
    async (applicationName) => {
      const app = new Client({ connectionString: databaseUrl, application_name: applicationName });
      await app.connect();
      const names = await journalState();
      try {
        const result = await cli().done;
        expect(result.code).not.toBe(0);
        expect(result.output).toContain("Close every client session on the app database");
        expect(result.output).toContain("1 client database session(s)");
        expect(result.output).toContain(`${JSON.stringify(applicationName)}: 1`);
        expect(result.output).not.toContain("SELECT");
        expect(await columns()).toEqual(LEGACY);
        expect(await journalState()).toEqual(names);
      } finally {
        await app.end();
      }
    },
    120_000,
  );

  it.each(["unc-app", "", "pre-upgrade-app"])(
    "reruns after contract with a client session named %j connected",
    async (applicationName) => {
      await seed();
      const first = await cli().done;
      expect(first.code, first.output).toBe(0);
      expect(await columns()).toEqual([]);
      const before = await journalState();
      const app = new Client({ connectionString: databaseUrl, application_name: applicationName });
      await app.connect();
      try {
        const second = await cli().done;
        expect(second.code, second.output).toBe(0);
        expect(await columns()).toEqual([]);
        expect(await journalState()).toEqual(before);
        expect((await app.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
      } finally {
        await app.end();
      }
    },
    120_000,
  );

  it("serializes two CLI runners on the advisory lock with file hold barriers", async () => {
    await seed();
    const firstBarrier = join(directory, "first");
    const secondBarrier = join(directory, "second");
    const first = cli(MASTER, { NODE_ENV: "test", UNC_DB_MIGRATE_TEST_LOCK_BARRIER: firstBarrier });
    let second: ReturnType<typeof cli> | undefined;
    try {
      await until(async () => {
        try {
          await access(`${firstBarrier}.ready`);
          return true;
        } catch {
          return false;
        }
      });
      second = cli(MASTER, { NODE_ENV: "test", UNC_DB_MIGRATE_TEST_LOCK_BARRIER: secondBarrier });
      await until(
        async () =>
          (
            await client.query(
              `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='unc-migrate' AND wait_event='advisory' AND cardinality(pg_blocking_pids(pid))>0`,
            )
          ).rowCount === 1,
      );
      await expect(access(`${secondBarrier}.ready`)).rejects.toThrow();
      expect(await columns()).toEqual(LEGACY);
      await writeFile(`${firstBarrier}.release`, "go");
      expect((await first.done).code).toBe(0);
      await until(async () => {
        try {
          await access(`${secondBarrier}.ready`);
          return true;
        } catch {
          return false;
        }
      });
      const stable = await rows();
      await writeFile(`${secondBarrier}.release`, "go");
      expect((await second.done).code).toBe(0);
      expect(await rows()).toEqual(stable);
    } finally {
      await writeFile(`${firstBarrier}.release`, "cleanup");
      await writeFile(`${secondBarrier}.release`, "cleanup");
      await first.done;
      if (second) await second.done;
    }
  }, 120_000);

  it("backfills populated history with only DATABASE_URL and both root keys", async () => {
    await seed();
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(0);
    expect(await columns()).toEqual([]);
    expect(await rows()).toHaveLength(expected.length);
  }, 180_000);

  it("prints the redacted PostgreSQL cause when a migration statement fails", async () => {
    await client.query(
      "DROP SCHEMA public CASCADE; DROP SCHEMA drizzle CASCADE; CREATE SCHEMA public; CREATE TABLE users (synthetic text)",
    );
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain(
      'Database migration failed: relation "users" already exists (SQLSTATE 42P07)',
    );
    expect(result.output).not.toContain("Failed query");
    expect(result.output).not.toContain("Plaintext columns remain");
  }, 120_000);

  it("migrates a bare fresh database with only the database URL and both root keys", async () => {
    await client.query(
      "DROP SCHEMA public CASCADE; DROP SCHEMA drizzle CASCADE; CREATE SCHEMA public",
    );
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(0);
    expect(await columns()).toEqual([]);
    expect(await journal()).toContain(KBS_CONTRACT_MIGRATION);
    expect(await rows()).toEqual([]);
    const storageTables = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('file_blobs','session_exports','storage_maintenance') ORDER BY table_name",
    );
    expect(storageTables.rows.map((row: { table_name: string }) => row.table_name)).toEqual([
      "file_blobs",
      "session_exports",
      "storage_maintenance",
    ]);
    const locators = await client.query(
      "SELECT table_name,column_name,is_nullable FROM information_schema.columns WHERE table_schema='public' AND ((table_name='uploads' AND column_name IN ('stored_path','blob_id')) OR (table_name='artifacts' AND column_name='blob_id')) ORDER BY table_name,column_name",
    );
    expect(locators.rows).toHaveLength(3);
    expect(locators.rows.every((row: { is_nullable: string }) => row.is_nullable === "YES")).toBe(
      true,
    );
    await expect(
      client.query(
        "INSERT INTO file_blobs (id,backend,kind,object_key,state) VALUES (gen_random_uuid(),'s3','upload','invalid','pending')",
      ),
    ).rejects.toThrow("file_blobs_pending_expiry_check");
  }, 180_000);
});

describePostgres("goal migration tail", () => {
  it("replays a fresh chain and upgrades a populated main prefix to the same schema", async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    const admin = new Client({ connectionString: base });
    await admin.connect();
    const directory = await mkdtemp(join(tmpdir(), "unc-goal-tail-"));
    const names: string[] = [];
    const clients: Client[] = [];
    try {
      const prefix = join(directory, "main");
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name <= "20261024110947_rearm-memory-repair-obligations")
          await cp(join(MIGRATIONS, entry.name), join(prefix, entry.name), { recursive: true });
      }
      for (const seeded of [false, true]) {
        const name = `${scratchDatabasePrefix()}tail_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
        await admin.query(`CREATE DATABASE "${name}"`);
        names.push(name);
        const client = new Client({
          connectionString: withDatabase(base, name),
          application_name: "unc-migrate",
        });
        await client.connect();
        clients.push(client);
        const retainedStartQuery =
          "SELECT id,task_id,effect_kind,target,runtime_id,agent_id,execution_generation,spawn_incarnation_id,origin_cycle,state,payload,lease_token,lease_expires_at FROM task_effects WHERE id IN ('tail-spawn-compat','tail-wake-compat') ORDER BY id";
        interface RetainedStart {
          id: string;
          task_id: string;
          effect_kind: string;
          target: string;
          runtime_id: string;
          agent_id: string;
          execution_generation: number;
          spawn_incarnation_id: string;
          origin_cycle: number;
          state: string;
          payload: JsonValue;
          lease_token: string;
          lease_expires_at: Date;
        }
        let retainedStarts: RetainedStart[] = [];
        if (seeded) {
          await migrate(drizzle({ client }), { migrationsFolder: prefix });
          await client.query(`
            INSERT INTO users(id,name,email) VALUES ('tail-user','Tail user','tail@example.test');
            INSERT INTO accounts(id,slug,created_at) VALUES ('tail-account','tail-account',now());
            INSERT INTO members(id,organization_id,user_id,role,created_at)
              VALUES ('tail-member','tail-account','tail-user','owner',now());
            INSERT INTO projects(id,slug,account_id) VALUES ('tail-project','tail-project','tail-account');
            INSERT INTO roles(id,project_id,name,description,system_prompt,agent)
              VALUES ('tail-role','tail-project','Coordinator','','','{"type":"claude","model":"claude"}');
            INSERT INTO workflows(id,project_id,name,coordinator_role_id)
              VALUES ('tail-workflow','tail-project','Default','tail-role');
            INSERT INTO queues(id,project_id,name,created_by)
              VALUES ('tail-queue','tail-project','General','tail-user');
            INSERT INTO project_api_keys(id,project_id,queue_id,workflow_id,label,token_prefix,token_last_four,token_hash,created_by)
              VALUES ('tail-key','tail-project','tail-queue','tail-workflow','API','unc_api_','1234','tail-hash','tail-user');
            INSERT INTO tasks(id,project_id,number,slug,title,content,created_by,kind,origin,workflow_id)
              VALUES ('tail-api','tail-project',1,'tail-api','API','Legacy','tail-user','api','api','tail-workflow'),
                     ('tail-collab','tail-project',2,'tail-collab','Collab','Legacy','tail-user','collab','channel','tail-workflow'),
                     ('tail-user-task','tail-project',3,'tail-user-task','User','Retained','tail-user','regular','ui','tail-workflow'),
                     ('tail-manager','tail-project',4,'tail-manager','Manager','Retained','tail-user','manager','ui','tail-workflow');
            INSERT INTO runtimes(id,owner_type,owner_id,name,api_key_hash,status)
              VALUES ('tail-runtime','account','tail-account','Retained runtime','tail-runtime-hash','disconnected');
            UPDATE queues SET runtime_id='tail-runtime' WHERE id='tail-queue';
            UPDATE tasks SET queue_id='tail-queue',queued_at=now(),queue_position=1 WHERE id='tail-user-task';
            INSERT INTO task_scheduler_claims(id,task_id,project_id,queue_id,runtime_id,kind,status,cycle,slot_key,expires_at,consumed_at)
              VALUES ('tail-claim','tail-user-task','tail-project','tail-queue','tail-runtime','start','handoff',1,'tail-slot',now()+interval '1 hour',now());
            INSERT INTO task_results(id,project_id,task_id,cycle,number)
              VALUES ('tail-result','tail-project','tail-api',1,1);
            INSERT INTO result_attempts(id,project_id,task_id,result_id,attempt_number,command_id,summary,request_hash,cycle,validation_required)
              VALUES ('tail-attempt','tail-project','tail-api','tail-result',1,'tail-command','Legacy',repeat('a',64),1,false);
            UPDATE task_results SET current_attempt_id='tail-attempt' WHERE id='tail-result';
            INSERT INTO task_pending_comments(id,task_id,project_id,comment_key,comment)
              VALUES ('tail-comment','tail-api','tail-project','legacy','{}');
            INSERT INTO users(id,name,email) VALUES ('tail-ex-user','Former member','tail-ex@example.test');
            INSERT INTO projects(id,slug,account_id)
              SELECT 'tail-'||v, 'tail-'||v, 'tail-account'
              FROM unnest(ARRAY['revoked','archived','noqueue','leftmember','deletedrole','goalonly','empty']) v;
            INSERT INTO roles(id,project_id,name,description,system_prompt,agent,deleted_at)
              SELECT p.id||'-role',p.id,'Coordinator','','','{"type":"claude","model":"claude"}',
                CASE WHEN p.id='tail-deletedrole' THEN now() END
              FROM projects p WHERE p.id <> 'tail-project' AND p.id <> 'tail-empty';
            INSERT INTO workflows(id,project_id,name,coordinator_role_id,deleted_at,is_goal_workflow)
              SELECT p.id||'-workflow',p.id,'Default',p.id||'-role',
                CASE WHEN p.id IN ('tail-revoked','tail-archived') THEN now() END, p.id='tail-goalonly'
              FROM projects p WHERE p.id <> 'tail-project' AND p.id <> 'tail-empty';
            INSERT INTO queues(id,project_id,name,created_by,kind)
              SELECT p.id||'-queue',p.id,'General','tail-user',
                CASE WHEN p.id='tail-noqueue' THEN 'goal' ELSE 'general' END
              FROM projects p WHERE p.id <> 'tail-project' AND p.id <> 'tail-empty';
            INSERT INTO project_api_keys(id,project_id,queue_id,workflow_id,label,token_prefix,token_last_four,token_hash,created_by,revoked_at)
              SELECT p.id||'-key',p.id,p.id||'-queue',p.id||'-workflow','API','unc_api_','1234',p.id||'-hash',
                CASE WHEN p.id='tail-leftmember' THEN 'tail-ex-user' ELSE 'tail-user' END,
                CASE WHEN p.id='tail-revoked' THEN now() END
              FROM projects p WHERE p.id <> 'tail-project' AND p.id <> 'tail-empty';
            INSERT INTO project_api_keys(id,project_id,queue_id,workflow_id,label,token_prefix,token_last_four,token_hash,created_by,created_at,revoked_at)
              VALUES ('tail-old-key','tail-project','tail-queue','tail-workflow','Revoked','unc_api_','1234','tail-old-hash','tail-ex-user',now()-interval '2 days',now()),
                     ('tail-departed-key','tail-project','tail-queue','tail-workflow','Departed active','unc_api_','5678','tail-departed-hash','tail-ex-user',now()-interval '1 day',NULL);
            INSERT INTO tasks(id,project_id,number,slug,title,content,created_by,workflow_id,next_run_at,repeat_count,repeat_unit)
              VALUES ('tail-repeat','tail-project',5,'tail-repeat','Repeat','Retained','tail-user','tail-workflow',now(),2,'day'),
                     ('tail-one-shot','tail-project',6,'tail-one-shot','One shot','Retained','tail-user','tail-workflow',now(),NULL,NULL),
                     ('tail-repeat-fields','tail-project',7,'tail-repeat-fields','Repeat fields','Retained','tail-user','tail-workflow',NULL,3,'hour');
            UPDATE tasks SET require_plan_approval=false,delivery_code='not_required',result_requirement='optional'
              WHERE id='tail-user-task';
            INSERT INTO task_effects(id,task_id,effect_kind,target,state,origin_cycle,lease_token,lease_expires_at)
              VALUES ('tail-repeat-effect','tail-repeat','periodic_clone','repeat','leased',1,'old-lease',now()+interval '1 hour'),
                     ('tail-callback-effect','tail-user-task','api_completion_callback','callback','ambiguous',1,'old-lease',now()+interval '1 hour'),
                     ('tail-live-effect','tail-user-task','worktree_cleanup','input','pending',1,NULL,NULL),
                     ('tail-settled-effect','tail-repeat','periodic_clone','settled','succeeded',1,NULL,NULL);
            INSERT INTO memory_changelog(id,task_id,project_id,staged_goal_task_id,action,rationale)
              VALUES ('tail-history-retained','tail-user-task',NULL,NULL,'update','Retained task'),
                     ('tail-history-retired','tail-api',NULL,NULL,'update','Retired task'),
                     ('tail-history-orphan',NULL,NULL,'retained-absent-goal','update','Orphaned history'),
                     ('tail-history-owned',NULL,'retained-absent-project',NULL,'update','Explicit owner');
            INSERT INTO artifacts(id,task_id,project_id,type,title,ref_data)
              VALUES ('tail-pr-missing','tail-user-task','tail-project','pr','Legacy','{}'),
                     ('tail-pr-null','tail-user-task','tail-project','pr','Null repository','{"repository":null}'),
                     ('tail-push-malformed','tail-user-task','tail-project','branch-pushed','Malformed','{"repository":7}'),
                     ('tail-pr-valid','tail-user-task','tail-project','pr','Retained','{"repository":{"provider":"github","host":"github.com","forgeRepoId":"7"}}'),
                     ('tail-other-artifact','tail-user-task','tail-project','commit','Retained','{}');
            INSERT INTO validations(id,project_id,task_id,number,kind,status,attempt_id)
              VALUES ('tail-validation','tail-project','tail-api',1,'code','passed','tail-attempt');
            INSERT INTO validation_findings(id,project_id,validation_id,position,severity,title,lineage_root_finding_id)
              VALUES ('tail-finding','tail-project','tail-validation',1,'major','Retired','tail-finding');

          `);
        }
        if (seeded) {
          for (const [kind, agentId] of [
            ["runtime_spawn", "77"],
            ["runtime_wake", "78"],
          ]) {
            const incarnation = randomUUID();
            await client.query(
              `INSERT INTO task_effects(id,task_id,effect_kind,target,runtime_id,agent_id,execution_generation,spawn_incarnation_id,origin_cycle,state,payload,lease_token,lease_expires_at)
               VALUES ($1,'tail-user-task',$2,$3,'tail-runtime',$3,0,$4,1,'leased',$5,'compat-lease',now()+interval '1 hour')`,
              [
                kind === "runtime_spawn" ? "tail-spawn-compat" : "tail-wake-compat",
                kind,
                agentId,
                incarnation,
                JSON.stringify({
                  requestId: `compat-${kind}`,
                  restartBudget: "none",
                  schedulerClaimId: "tail-claim",
                  schedulerClaim: {
                    id: "tail-claim",
                    projectId: "tail-project",
                    queueId: "tail-queue",
                    runtimeId: "tail-runtime",
                    kind: "start",
                    cycle: 1,
                    planId: null,
                    slotKey: "tail-slot",
                  },
                }),
              ],
            );
          }
          retainedStarts = (await client.query<RetainedStart>(retainedStartQuery)).rows;
        }
        await runMigrations({ databaseUrl: withDatabase(base, name) });
        expect(
          (
            await client.query(
              "SELECT to_regclass('queues') AS queues, to_regclass('task_scheduler_claims') AS claims",
            )
          ).rows,
        ).toEqual([{ queues: null, claims: null }]);
        expect(
          (
            await client.query(
              "SELECT column_name FROM information_schema.columns WHERE table_name='tasks' AND column_name IN ('queue_id','queued_at','queue_position')",
            )
          ).rows,
        ).toEqual([]);
        // Bootstrap is invoked independently of migration replay on a contracted schema.
        await client.query(LOOP_SEED_INVALIDATION_SQL);
        await client.query(LOOP_SEED_INVALIDATION_SQL);
        const firstJournal = await client.query(
          "SELECT * FROM drizzle.__drizzle_migrations ORDER BY id",
        );
        await runMigrations({ databaseUrl: withDatabase(base, name) });
        expect(
          (await client.query("SELECT * FROM drizzle.__drizzle_migrations ORDER BY id")).rows,
        ).toEqual(firstJournal.rows);
        expect(
          (await client.query("SELECT to_regclass('task_external_refs') AS legacy")).rows,
        ).toEqual([{ legacy: null }]);
        expect(
          (await client.query("SELECT to_regclass('integration_inbox') IS NOT NULL AS present"))
            .rows,
        ).toEqual([{ present: true }]);
        if (seeded) {
          expect(
            (await client.query("SELECT to_regclass('project_api_keys') AS keys")).rows,
          ).toEqual([{ keys: null }]);
          expect(
            (await client.query("SELECT id FROM project_loops WHERE system_key='api_default'"))
              .rows,
          ).toEqual([]);
          expect(
            (await client.query("SELECT id, execution_policy FROM tasks ORDER BY id")).rows,
          ).toMatchObject([
            {
              id: "tail-manager",
              execution_policy: {
                startMode: "direct",
                retention: "standard",
                autonomous: false,
                dormancy: "enabled",
              },
            },
            { id: "tail-one-shot", execution_policy: { autonomous: true, dormancy: "disabled" } },
            { id: "tail-repeat", execution_policy: { autonomous: true, dormancy: "disabled" } },
            {
              id: "tail-repeat-fields",
              execution_policy: { autonomous: true, dormancy: "disabled" },
            },
            {
              id: "tail-user-task",
              execution_policy: {
                startMode: "plan",
                autonomous: false,
                dormancy: "enabled",
                planApproval: false,
                deliveryCode: "not_required",
                resultRequirement: "optional",
              },
            },
          ]);
          expect((await client.query("SELECT id FROM task_results")).rows).toEqual([]);
          expect((await client.query("SELECT id FROM validations")).rows).toEqual([]);
          expect((await client.query("SELECT id FROM validation_findings")).rows).toEqual([]);
          expect((await client.query("SELECT id FROM project_loops")).rows).toEqual([]);
          expect((await client.query(retainedStartQuery)).rows).toEqual(retainedStarts);
          expect(
            (
              await client.query(
                "SELECT id,state,lease_token,lease_expires_at FROM task_effects WHERE id NOT IN ('tail-spawn-compat','tail-wake-compat') ORDER BY id",
              )
            ).rows,
          ).toEqual([
            {
              id: "tail-callback-effect",
              state: "dead",
              lease_token: null,
              lease_expires_at: null,
            },
            { id: "tail-live-effect", state: "pending", lease_token: null, lease_expires_at: null },
            { id: "tail-repeat-effect", state: "dead", lease_token: null, lease_expires_at: null },
            {
              id: "tail-settled-effect",
              state: "succeeded",
              lease_token: null,
              lease_expires_at: null,
            },
          ]);
          expect(
            (await client.query("SELECT id,task_id,project_id FROM memory_changelog ORDER BY id"))
              .rows,
          ).toEqual([
            { id: "tail-history-orphan", task_id: null, project_id: null },
            { id: "tail-history-owned", task_id: null, project_id: "retained-absent-project" },
            { id: "tail-history-retained", task_id: "tail-user-task", project_id: "tail-project" },
            { id: "tail-history-retired", task_id: null, project_id: "tail-project" },
          ]);
          expect((await client.query("SELECT id FROM artifacts ORDER BY id")).rows).toEqual([
            { id: "tail-other-artifact" },
            { id: "tail-pr-valid" },
          ]);
          expect(
            (await client.query("SELECT count(*)::int AS count FROM integration_inbox")).rows,
          ).toEqual([{ count: 0 }]);
        }
      }
      const catalog = async (client: Client) =>
        (
          await client.query<{
            relname: string;
            attname: string;
            type: string;
            attnotnull: boolean;
            expression: string | null;
          }>(`
        SELECT c.relname, a.attname, format_type(a.atttypid,a.atttypmod) AS type,
          a.attnotnull, pg_get_expr(d.adbin,d.adrelid) AS expression
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
        WHERE n.nspname='public' AND c.relkind='r' ORDER BY c.relname,a.attname
      `)
        ).rows;
      const [fresh, upgraded] = clients;
      if (!fresh || !upgraded) throw new Error("Both migration databases are required");
      expect(await catalog(upgraded)).toEqual(await catalog(fresh));
      const schemaDefinitions = async (client: Client) =>
        (
          await client.query<{ kind: string; identity: string; definition: string }>(`
        SELECT kind, identity, definition FROM (
          SELECT 'constraint' AS kind, c.conrelid::regclass::text||'.'||c.conname AS identity,
            pg_get_constraintdef(c.oid, true) AS definition FROM pg_constraint c
            JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public'
          UNION ALL
          SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname='public'
          UNION ALL
          SELECT 'function', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
            FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind <> 'a'
          UNION ALL
          SELECT 'enum', t.typname, string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
            FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace JOIN pg_enum e ON e.enumtypid=t.oid
            WHERE n.nspname='public' GROUP BY t.typname
          UNION ALL
          SELECT 'view', c.relname, pg_get_viewdef(c.oid, true) FROM pg_class c
            JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('v','m')
          UNION ALL
          SELECT 'trigger', t.tgrelid::regclass::text||'.'||t.tgname, pg_get_triggerdef(t.oid, true)
            FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='public' AND NOT t.tgisinternal
          UNION ALL
          SELECT 'sequence', s.schemaname||'.'||s.sequencename,
            concat_ws(',',s.data_type,s.start_value,s.min_value,s.max_value,s.increment_by,s.cycle,s.cache_size)
            FROM pg_sequences s WHERE s.schemaname='public'
        ) definitions ORDER BY kind,identity
      `)
        ).rows;
      expect(await schemaDefinitions(upgraded)).toEqual(await schemaDefinitions(fresh));
    } finally {
      for (const client of clients) await client.end();
      for (const name of names) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});

/** Immutable evidence intentionally uses its recorded domain spelling. */
describePostgres("loop physical rename migration", () => {
  it("preserves populated routing ownership and history, rewrites scopes, and reruns through the ledger", async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    const admin = new Client({ connectionString: base });
    await admin.connect();
    const directory = await mkdtemp(join(tmpdir(), "unc-loop-rename-"));
    const name = `${scratchDatabasePrefix()}loops_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let client: Client | undefined;
    try {
      const prefix = join(directory, "prefix");
      // The cutover window ends at the loop contract, so later migrations cannot change
      // the index, constraint and ledger identities this test compares.
      const loops = join(directory, "loops");
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name > "20261108075133_loop-scope-contract") continue;
        if (entry.name < "20261108074840_loop-table-renames")
          await cp(join(MIGRATIONS, entry.name), join(prefix, entry.name), { recursive: true });
        await cp(join(MIGRATIONS, entry.name), join(loops, entry.name), { recursive: true });
      }
      await admin.query(`CREATE DATABASE "${name}"`);
      client = new Client({ connectionString: withDatabase(base, name) });
      await client.connect();
      await migrate(drizzle({ client }), { migrationsFolder: prefix });
      await client.query(`
        INSERT INTO users(id,name,email) VALUES ('loop-user','Loop user','loop-migration@example.test');
        INSERT INTO accounts(id,slug,created_at) VALUES ('loop-account','loop-account',now());
        INSERT INTO members(id,organization_id,user_id,role,created_at) VALUES ('loop-member','loop-account','loop-user','owner',now());
        INSERT INTO projects(id,slug,account_id) VALUES ('loop-project','loop-project','loop-account');
        INSERT INTO roles(id,project_id,name,description,system_prompt,agent) VALUES ('loop-role','loop-project','Coordinator','','','{"type":"claude","model":"claude"}');
        INSERT INTO workflows(id,project_id,name,coordinator_role_id) VALUES ('loop-workflow','loop-project','Default','loop-role');
        INSERT INTO queues(id,project_id,name,created_by) VALUES ('loop-queue','loop-project','General','loop-user');
        INSERT INTO project_templates(id,account_id,project_id,name,action,created_by,system_key,seed_version,seed_definition_hash,seed_enabled_override,enabled)
          VALUES ('10000000-0000-4000-8000-000000000001','loop-account','loop-project','API','create','loop-user','stable-seed',1,repeat('b',64),false,false);
        INSERT INTO project_template_revisions(id,template_id,project_id,revision_number,action,workflow_id,queue_id,run_as_user_id,workflow_kind,config,created_by)
          VALUES ('10000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','loop-project',1,'create','loop-workflow','loop-queue','loop-user','regular','{"action":"create","dedupeKeyTemplate":"{{payload.id}}"}','loop-user');
        UPDATE project_templates SET current_revision_id='10000000-0000-4000-8000-000000000002';
        INSERT INTO project_subscriptions(id,account_id,project_id,template_id,provider,authority_kind,authority_config,connection_key,event_types,payload_schemas)
          VALUES ('10000000-0000-4000-8000-000000000003','loop-account','loop-project','10000000-0000-4000-8000-000000000001','api','api','{}','loop-connection',ARRAY['api.task.create'],'{}');
        INSERT INTO project_api_keys(id,project_id,template_id,label,token_prefix,token_last_four,token_hash,created_by)
          VALUES ('loop-key','loop-project','10000000-0000-4000-8000-000000000001','API','unc_api_','1234',repeat('c',64),'loop-user');
        INSERT INTO tasks(id,project_id,number,slug,title,content,created_by,workflow_id,execution_policy,template_revision_id,creation_command_scope,creation_command_scope_id,creation_command_id,creation_request_hash)
          VALUES ('loop-task','loop-project',1,'loop-task','Task','Retained','loop-user','loop-workflow','{"autonomous":true,"dormancy":"disabled"}','10000000-0000-4000-8000-000000000002','provider','template:10000000-0000-4000-8000-000000000001','loop-command',repeat('a',64));
        INSERT INTO task_subscriptions(account_id,project_id,task_id,template_id,template_revision_id,purpose,followup_row,key_scope,key,status,acceptance)
          SELECT 'loop-account','loop-project','loop-task','10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002','continuation','repeats',scope,'same-key',status::task_subscription_status,'{}'
          FROM (VALUES ('template:10000000-0000-4000-8000-000000000001','open'),('dedupe:template:10000000-0000-4000-8000-000000000001','reopenable')) v(scope,status);
        INSERT INTO integration_receipts(id,account_id,provider,connection_key,occurrence_id,payload_hash) VALUES ('10000000-0000-4000-8000-000000000004','loop-account','api','loop-connection','loop-occurrence',repeat('d',64));
        INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
          VALUES ('10000000-0000-4000-8000-000000000005','loop-account','api','loop-connection','loop-occurrence',repeat('d',64),'fresh','api.task.create','{}','{}','{"templateId":"provider text"}','{"kind":"api","frozen":{"templateId":"10000000-0000-4000-8000-000000000001"}}',now());
        INSERT INTO integration_inbox_deliveries(inbox_id,account_id,receipt_id,candidates,selected_template_id,selected_revision_id,events_template_id,decision_state,decision_activation)
          VALUES ('10000000-0000-4000-8000-000000000005','loop-account','10000000-0000-4000-8000-000000000004','[{"templateId":"10000000-0000-4000-8000-000000000001","unknown":null}]','10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','{"outcome":{"kind":"new","templateId":"10000000-0000-4000-8000-000000000001"}}','{"selection":{"newFromTemplateId":"10000000-0000-4000-8000-000000000001"}}');
      `);
      const historyQuery = `SELECT (SELECT jsonb_build_object('candidates',candidates,'decision_state',decision_state,'decision_activation',decision_activation) FROM integration_inbox_deliveries) AS delivery,
        (SELECT jsonb_build_object('payload',payload,'access',access_target) FROM integration_inbox) AS inbox,
        (SELECT jsonb_build_object('scope',creation_command_scope_id,'hash',creation_request_hash) FROM tasks WHERE id='loop-task') AS receipt`;
      const history = (await client.query(historyQuery)).rows;
      const constraintsQuery = `SELECT oid,contype,confdeltype,confupdtype,replace(pg_get_constraintdef(oid),'template','loop') AS definition FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY oid`;
      const constraints = (await client.query(constraintsQuery)).rows;
      const indexQuery = `SELECT oid,replace(relname,'template','loop') AS name FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('i','I') AND relname<>'task_subscriptions_holder_revision_idx' ORDER BY oid`;
      const indexes = (await client.query(indexQuery)).rows;
      // A normalized identity collision refuses before any scope rewrite.
      await client.query(`INSERT INTO task_subscriptions(account_id,project_id,task_id,template_id,template_revision_id,purpose,followup_row,key_scope,key,status,acceptance)
        SELECT account_id,project_id,task_id,template_id,template_revision_id,purpose,followup_row,replace(key_scope,'template:','loop:'),key,status,acceptance
        FROM task_subscriptions WHERE key_scope LIKE 'template:%'`);
      await expect(migrate(drizzle({ client }), { migrationsFolder: loops })).rejects.toMatchObject(
        {
          cause: { message: "loop scope cutover collision" },
        },
      );
      expect((await client.query(historyQuery)).rows).toEqual(history);
      await client.query(`DELETE FROM task_subscriptions WHERE key_scope LIKE 'loop:%'`);
      await migrate(drizzle({ client }), { migrationsFolder: loops });
      expect((await client.query(historyQuery)).rows).toEqual(history);
      expect(
        (await client.query(`SELECT key_scope FROM task_subscriptions ORDER BY key_scope`)).rows,
      ).toEqual([
        { key_scope: "dedupe:loop:10000000-0000-4000-8000-000000000001" },
        { key_scope: "loop:10000000-0000-4000-8000-000000000001" },
      ]);
      expect(
        (
          await client.query(
            `SELECT h.id,h.current_revision_id,k.loop_id,r.loop_id AS revision_owner,t.loop_revision_id,h.seed_definition_hash,h.seed_enabled_override,h.enabled FROM project_loops h JOIN project_api_keys k ON k.loop_id=h.id JOIN project_loop_revisions r ON r.id=h.current_revision_id JOIN tasks t ON t.loop_revision_id=r.id`,
          )
        ).rows,
      ).toEqual([
        {
          id: "10000000-0000-4000-8000-000000000001",
          current_revision_id: "10000000-0000-4000-8000-000000000002",
          loop_id: "10000000-0000-4000-8000-000000000001",
          revision_owner: "10000000-0000-4000-8000-000000000001",
          loop_revision_id: "10000000-0000-4000-8000-000000000002",
          seed_definition_hash: "b".repeat(64),
          seed_enabled_override: false,
          enabled: false,
        },
      ]);
      expect(
        (
          await client.query(
            `SELECT name FROM (SELECT relname AS name FROM pg_class WHERE relnamespace='public'::regnamespace UNION ALL SELECT conname FROM pg_constraint WHERE connamespace='public'::regnamespace UNION ALL SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace UNION ALL SELECT typname FROM pg_type WHERE typnamespace='public'::regnamespace UNION ALL SELECT attname FROM pg_attribute WHERE attrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace) AND NOT attisdropped UNION ALL SELECT tgname FROM pg_trigger WHERE NOT tgisinternal) names WHERE name LIKE '%template%'`,
          )
        ).rows,
      ).toEqual([]);
      expect((await client.query(constraintsQuery)).rows).toEqual(constraints);
      expect((await client.query(indexQuery)).rows).toEqual(indexes);
      await expect(
        client.query(`DELETE FROM project_loops WHERE id='10000000-0000-4000-8000-000000000001'`),
      ).rejects.toMatchObject({ code: "23001" });
      await expect(
        client.query(`INSERT INTO task_subscriptions(account_id,project_id,task_id,loop_id,loop_revision_id,purpose,followup_row,key_scope,key,status,acceptance)
        SELECT account_id,project_id,task_id,loop_id,loop_revision_id,purpose,followup_row,key_scope,key,status,acceptance FROM task_subscriptions WHERE status='open'`),
      ).rejects.toMatchObject({ code: "23505" });
      const ledger = (await client.query(`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`))
        .rows;
      await migrate(drizzle({ client }), { migrationsFolder: loops });
      expect(
        (await client.query(`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`)).rows,
      ).toEqual(ledger);
      expect((await client.query(historyQuery)).rows).toEqual(history);
      await client.query(
        `UPDATE projects SET forge_automation='{"provider":"github","connectionKey":"pat:loop-project"}' WHERE id='loop-project'; DELETE FROM integration_loop_seed_demands; UPDATE projects SET repo_url='https://github.com/test/loops' WHERE id='loop-project'`,
      );
      expect(
        (await client.query(`SELECT provider,connection_key FROM integration_loop_seed_demands`))
          .rows,
      ).toEqual([{ provider: "github", connection_key: "pat:loop-project" }]);
      const routineQuery = `SELECT oid::regprocedure::text AS signature,pg_get_functiondef(oid) AS definition FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE '%loop_seed%' ORDER BY signature`;
      const routines = (await client.query(routineQuery)).rows;
      // Replay the frozen prefix's function definitions, not a later schema's installer.
      const historicalFunctions = readMigrationFiles({ migrationsFolder: loops })
        .flatMap((migration) => migration.sql)
        .filter((statement) =>
          /^CREATE OR REPLACE FUNCTION unc_(?:loop_seed|dirty_loop_seed)/.test(statement.trim()),
        );
      expect(historicalFunctions).toHaveLength(4);
      for (const statement of historicalFunctions) await client.query(statement);
      expect((await client.query(routineQuery)).rows).toEqual(routines);
      await client.query(
        `DELETE FROM integration_loop_seed_demands; BEGIN; SELECT set_config('unc.loop_seed_target',jsonb_build_array('loop-project','github','pat:loop-project')::text,true); UPDATE projects SET repo_url=NULL WHERE id='loop-project'; COMMIT;`,
      );
      expect((await client.query(`SELECT * FROM integration_loop_seed_demands`)).rows).toEqual([]);
    } finally {
      await client?.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});

/** Applied SQL keeps its historical names and is executed at its actual schema boundary. */
describePostgres("historical Forge push seed retirement", () => {
  it.each(["github", "gitlab"] as const)(
    "retires %s seeded push heads including authored edits, preserving authored/nonmatching heads and every revision",
    async (provider) => {
      const base = postgresTestUrl();
      if (!base) throw new Error("PostgreSQL URL required");
      const retirement = "20261030193659_retire-forge-push-follow-up-seeds";
      const directory = await mkdtemp(join(tmpdir(), "unc-forge-retirement-"));
      const prefix = join(directory, "prefix");
      const name = `${scratchDatabasePrefix()}retire_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const admin = new Client({ connectionString: base });
      let client: Client | undefined;
      await admin.connect();
      try {
        for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name < retirement)
            await cp(join(MIGRATIONS, entry.name), join(prefix, entry.name), { recursive: true });
        }
        await admin.query(`CREATE DATABASE "${name}"`);
        client = new Client({ connectionString: withDatabase(base, name) });
        await client.connect();
        await migrate(drizzle({ client }), { migrationsFolder: prefix });
        await client.query(`
          INSERT INTO users(id,name,email) VALUES ('retire-user','Retire user','retire@example.test');
          INSERT INTO accounts(id,slug,created_at) VALUES ('retire-account','retire-account',now());
          INSERT INTO projects(id,slug,account_id) VALUES ('retire-project','retire-project','retire-account');
        `);
        const fixtures = [
          {
            name: "Untouched seed",
            key: `forge:${provider}:pat:retire-project:repo:follow-up:push`,
            versions: 1,
          },
          {
            name: "Edited seed",
            key: `forge:${provider}:pat:other-connection:repo:follow-up:push`,
            versions: 2,
          },
          { name: "Authored push", key: null, versions: 1 },
          {
            name: "Nonmatching tag seed",
            key: `forge:${provider}:pat:retire-project:repo:follow-up:tag`,
            versions: 1,
          },
        ];
        const heads: string[] = [];
        for (const fixture of fixtures) {
          const id = randomUUID();
          heads.push(id);
          await client.query(
            `INSERT INTO project_templates(id,account_id,project_id,name,action,created_by,system_key,deletable,seed_version,seed_definition_hash)
            VALUES ($1,'retire-account','retire-project',$2,'follow_up','retire-user',$3,$4,1,repeat('a',64))`,
            [id, fixture.name, fixture.key, fixture.key === null],
          );
          for (let revision = 1; revision <= fixture.versions; revision++) {
            const revisionId = randomUUID();
            await client.query(
              `INSERT INTO project_template_revisions(id,template_id,project_id,revision_number,action,run_as_user_id,config,created_by)
              VALUES ($1,$2,'retire-project',$3,'follow_up','retire-user',$4,'retire-user')`,
              [
                revisionId,
                id,
                revision,
                JSON.stringify({
                  action: "follow_up",
                  messages: {
                    [`${provider}.push`]:
                      revision === 1 ? "{event.text}" : "Owner edit {payload.headSha}",
                  },
                }),
              ],
            );
            await client.query(`UPDATE project_templates SET current_revision_id=$1 WHERE id=$2`, [
              revisionId,
              id,
            ]);
          }
          await client.query(
            `INSERT INTO project_subscriptions(account_id,project_id,template_id,provider,authority_kind,authority_config,connection_key,event_types,payload_schemas)
            VALUES ('retire-account','retire-project',$1,$2,'forge','{}','retire-connection',$3,'{}')`,
            [id, provider, [`${provider}.push`]],
          );
        }
        const retired = heads.slice(0, 2);
        const untouched = heads.slice(2);
        const revisionsBefore = (
          await client.query<{ id: string; config: JsonValue }>(
            `SELECT * FROM project_template_revisions ORDER BY id`,
          )
        ).rows;
        const headsBefore = (
          await client.query<{
            id: string;
            name: string;
            enabled: boolean;
            deleted_at: Date | null;
          }>(`SELECT * FROM project_templates WHERE id=ANY($1::uuid[]) ORDER BY id`, [untouched])
        ).rows;
        const subscriptionsBefore = (
          await client.query(
            `SELECT * FROM project_subscriptions WHERE template_id=ANY($1::uuid[]) ORDER BY id`,
            [untouched],
          )
        ).rows;
        await cp(join(MIGRATIONS, retirement), join(prefix, retirement), { recursive: true });
        await migrate(drizzle({ client }), { migrationsFolder: prefix });
        expect(
          (
            await client.query(
              `SELECT id,enabled,deleted_at IS NOT NULL AS retired FROM project_templates WHERE id=ANY($1::uuid[]) ORDER BY id`,
              [retired],
            )
          ).rows,
        ).toEqual([...retired].sort().map((id) => ({ id, enabled: false, retired: true })));
        expect(
          (
            await client.query(
              `SELECT enabled FROM project_subscriptions WHERE template_id=ANY($1::uuid[])`,
              [retired],
            )
          ).rows,
        ).toEqual([{ enabled: false }, { enabled: false }]);
        expect(
          (
            await client.query<{
              id: string;
              name: string;
              enabled: boolean;
              deleted_at: Date | null;
            }>(`SELECT * FROM project_templates WHERE id=ANY($1::uuid[]) ORDER BY id`, [untouched])
          ).rows,
        ).toEqual(headsBefore);
        expect(
          (
            await client.query(
              `SELECT * FROM project_subscriptions WHERE template_id=ANY($1::uuid[]) ORDER BY id`,
              [untouched],
            )
          ).rows,
        ).toEqual(subscriptionsBefore);
        expect(
          (
            await client.query<{ id: string; config: JsonValue }>(
              `SELECT * FROM project_template_revisions ORDER BY id`,
            )
          ).rows,
        ).toEqual(revisionsBefore);
        const ledger = (
          await client.query(`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`)
        ).rows;
        await migrate(drizzle({ client }), { migrationsFolder: prefix });
        expect(
          (await client.query(`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`)).rows,
        ).toEqual(ledger);
        // The unchanged retirement result survives the complete physical rename tail.
        await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
        expect(
          (
            await client.query(
              `SELECT id,enabled,deleted_at IS NOT NULL AS retired FROM project_loops WHERE id=ANY($1::uuid[]) ORDER BY id`,
              [retired],
            )
          ).rows,
        ).toEqual([...retired].sort().map((id) => ({ id, enabled: false, retired: true })));
        expect(
          (
            await client.query(
              `SELECT id,name,enabled,deleted_at FROM project_loops WHERE id=ANY($1::uuid[]) ORDER BY id`,
              [untouched],
            )
          ).rows,
        ).toEqual(
          headsBefore.map((head) => ({
            id: head.id,
            name: head.name,
            enabled: head.enabled,
            deleted_at: head.deleted_at,
          })),
        );
        expect(
          (await client.query(`SELECT id,config FROM project_loop_revisions ORDER BY id`)).rows,
        ).toEqual(
          revisionsBefore.map((revision) => ({ id: revision.id, config: revision.config })),
        );
      } finally {
        await client?.end();
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await admin.end();
        await rm(directory, { recursive: true, force: true });
      }
    },
    180_000,
  );
});

describePostgres("runtime routing migration", () => {
  it("backfills bound and unbound queues on all revisions, bindings and Forge choices", async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    const expand = "20261113130027_routing_runtime_expand";
    const directory = await mkdtemp(join(tmpdir(), "unc-runtime-routing-"));
    const prefix = join(directory, "prefix");
    const name = `${scratchDatabasePrefix()}routing_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const admin = new Client({ connectionString: base });
    let client: Client | undefined;
    await admin.connect();
    try {
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name < expand)
          await cp(join(MIGRATIONS, entry.name), join(prefix, entry.name), { recursive: true });
      }
      await admin.query(`CREATE DATABASE "${name}"`);
      client = new Client({ connectionString: withDatabase(base, name) });
      await client.connect();
      await migrate(drizzle({ client }), { migrationsFolder: prefix });
      await client.query(`
        INSERT INTO users(id,name,email) VALUES ('route-user','Route user','route@example.test');
        INSERT INTO accounts(id,slug,created_at) VALUES ('route-account','route-account',now());
        INSERT INTO members(id,organization_id,user_id,role,created_at)
          VALUES ('route-member','route-account','route-user','owner',now());
        INSERT INTO runtimes(id,owner_type,owner_id,name,api_key_hash,status)
          VALUES ('route-runtime','account','route-account','Route runtime','synthetic-route-hash','disconnected');
      `);
      const expected: { id: string; runtime_id: string | null; runtime_routing: string }[] = [];
      for (const [suffix, runtimeId] of [
        ["bound", "route-runtime"],
        ["unbound", null],
      ] as const) {
        const projectId = `route-${suffix}`;
        const queueId = `queue-${suffix}`;
        const loopId = randomUUID();
        await client.query(
          `INSERT INTO projects(id,slug,account_id) VALUES ($1,$1,'route-account')`,
          [projectId],
        );
        await client.query(
          `INSERT INTO roles(id,project_id,name,description,system_prompt,agent)
          VALUES ($1,$2,'Route role','test','test','{"type":"claude","model":"sonnet"}')`,
          [`role-${suffix}`, projectId],
        );
        await client.query(
          `INSERT INTO workflows(id,project_id,name,coordinator_role_id)
          VALUES ($1,$2,'Route workflow',$3)`,
          [`workflow-${suffix}`, projectId, `role-${suffix}`],
        );
        await client.query(
          `INSERT INTO queues(id,project_id,name,created_by,runtime_id)
          VALUES ($1,$2,'Route queue','route-user',$3)`,
          [queueId, projectId, runtimeId],
        );
        await client.query(
          `INSERT INTO account_integrations(id,account_id,provider,display_name,created_by)
          VALUES ($1,'route-account','slack','Route Slack','route-user')`,
          [`integration-${suffix}`],
        );
        await client.query(
          `INSERT INTO project_integrations(id,account_id,project_id,account_integration_id,queue_id,workflow_id,created_by)
          VALUES ($1,'route-account',$2,$3,$4,$5,'route-user')`,
          [`binding-${suffix}`, projectId, `integration-${suffix}`, queueId, `workflow-${suffix}`],
        );
        await client.query(`UPDATE projects SET forge_automation=$2::jsonb WHERE id=$1`, [
          projectId,
          JSON.stringify({
            queueId,
            implementWorkflowId: `workflow-${suffix}`,
            converseWorkflowId: `workflow-${suffix}`,
            runAsUserId: "route-user",
            provider: "github",
            connectionKey: `pat:${projectId}`,
            host: "github.com",
            repositoryId: "123",
          }),
        ]);
        await client.query(
          `INSERT INTO project_loops(id,account_id,project_id,name,action,created_by)
          VALUES ($1,'route-account',$2,'Route loop','create','route-user')`,
          [loopId, projectId],
        );
        for (const revisionNumber of [1, 2]) {
          const revisionId = randomUUID();
          await client.query(
            `INSERT INTO project_loop_revisions(id,loop_id,project_id,revision_number,action,workflow_id,queue_id,run_as_user_id,workflow_kind,config,created_by)
            VALUES ($1,$2,$3,$4,'create',$5,$6,'route-user','regular','{"action":"create"}','route-user')`,
            [revisionId, loopId, projectId, revisionNumber, `workflow-${suffix}`, queueId],
          );
          expected.push({ id: revisionId, runtime_id: runtimeId, runtime_routing: "runtime" });
          if (revisionNumber === 2)
            await client.query(`UPDATE project_loops SET current_revision_id=$2 WHERE id=$1`, [
              loopId,
              revisionId,
            ]);
        }
      }
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
      expect(
        (
          await client.query(
            `SELECT id,runtime_id,runtime_routing FROM project_loop_revisions WHERE project_id LIKE 'route-%' ORDER BY id`,
          )
        ).rows,
      ).toEqual(expected.sort((a, b) => a.id.localeCompare(b.id)));
      expect(
        (
          await client.query(
            `SELECT id,runtime_id FROM project_integrations WHERE id LIKE 'binding-%' ORDER BY id`,
          )
        ).rows,
      ).toEqual([
        { id: "binding-bound", runtime_id: "route-runtime" },
        { id: "binding-unbound", runtime_id: null },
      ]);
      const choices = (
        await client.query<{
          id: string;
          runtime_id: string | null;
          has_queue: boolean;
          has_runtime: boolean;
        }>(
          `SELECT id,forge_automation->>'runtimeId' AS runtime_id,forge_automation ? 'queueId' AS has_queue,forge_automation ? 'runtimeId' AS has_runtime FROM projects WHERE id LIKE 'route-%' ORDER BY id`,
        )
      ).rows;
      expect(choices).toEqual([
        { id: "route-bound", runtime_id: "route-runtime", has_queue: false, has_runtime: true },
        { id: "route-unbound", runtime_id: null, has_queue: false, has_runtime: true },
      ]);
      expect(
        (
          await client.query(
            `SELECT count(*)::int AS n FROM tasks WHERE auto_start_requested_at IS NOT NULL`,
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
      // Runtime dependencies stay live after the queue column is removed.
      await client.query(`UPDATE runtimes SET name='Renamed runtime' WHERE id='route-runtime'`);
      await client.query(`DELETE FROM runtimes WHERE id='route-runtime'`);
      expect(
        (
          await client.query(
            `SELECT DISTINCT runtime_id FROM project_loop_revisions WHERE project_id LIKE 'route-%'`,
          )
        ).rows,
      ).toEqual([{ runtime_id: null }]);
      expect(
        (
          await client.query(
            `SELECT DISTINCT runtime_id FROM project_integrations WHERE id LIKE 'binding-%'`,
          )
        ).rows,
      ).toEqual([{ runtime_id: null }]);
    } finally {
      await client?.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});

/**
 * Seed through current writers on a historical schema: add the columns later
 * migrations introduce as plain nullable columns, run the seed, then drop them
 * so the pending migrations apply to the historical shape.
 */
async function withLaterColumns<T>(
  client: Client,
  tables: readonly Table[],
  seed: () => Promise<T>,
): Promise<T> {
  const added: [string, string][] = [];
  for (const table of tables) {
    const name = getTableName(table);
    const existing = new Set(
      (
        await client.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
          [name],
        )
      ).rows.map((row) => row.column_name),
    );
    for (const column of Object.values(getColumns(table))) {
      if (existing.has(column.name)) continue;
      await client.query(
        `ALTER TABLE "${name}" ADD COLUMN "${column.name}" ${column.getSQLType()}`,
      );
      added.push([name, column.name]);
    }
  }
  try {
    return await seed();
  } finally {
    for (const [table, column] of added)
      await client.query(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
  }
}

describePostgres("runtime ownership migration", () => {
  it("converts eligible runtimes, retires orphaned hosts and installs the bootstrap trigger", async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    const previous = "20261120151836_dead_letter_failure_owner";
    const directory = await mkdtemp(join(tmpdir(), "unc-runtime-ownership-"));
    const name = `${scratchDatabasePrefix()}ownership_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const url = withDatabase(base, name);
    const admin = new Client({ connectionString: base });
    const observer = new Client({ connectionString: url, application_name: "unc-migrate" });
    const seedPool = new Pool({ connectionString: url, application_name: "unc-migrate" });
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", MASTER);
    vi.stubEnv("APP_SECRETS_KEYRING", TEST_APP_SECRETS_KEYRING);
    await admin.connect();
    try {
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name <= previous)
          await cp(join(MIGRATIONS, entry.name), join(directory, entry.name), { recursive: true });
      }
      await admin.query(`CREATE DATABASE "${name}"`);
      await observer.connect();
      await migrate(drizzle({ client: observer }), { migrationsFolder: directory });
      const db = drizzle({ client: seedPool, relations: appRelations });
      await observer.query(`
        INSERT INTO users(id,name,email) VALUES
          ('retained-user','Retained','retained@example.test'),
          ('departed-user','Departed','departed@example.test');
        INSERT INTO accounts(id,slug,created_at) VALUES ('org','org',now());
        INSERT INTO members(id,organization_id,user_id,role,created_at)
          VALUES ('m','org','retained-user','owner',now());
        INSERT INTO runtimes(id,owner_type,owner_id,scoped_account_id,name,api_key_hash,status)
          VALUES ('shared','account','org',NULL,'Shared','synthetic','disconnected'),
                 ('dedicated','user','retained-user','org','Dedicated','synthetic','disconnected'),
                 ('departed','user','departed-user','org','Departed','synthetic','disconnected'),
                 ('orphan','account','missing-org',NULL,'Orphan','synthetic','disconnected');
        INSERT INTO projects(id,slug,account_id)
          VALUES ('p','p','org');
        INSERT INTO roles(id,project_id,name,description,system_prompt,agent)
          VALUES ('r','p','coordinator','','','{"type":"claude","model":"sonnet"}');
        INSERT INTO workflows(id,project_id,name,coordinator_role_id)
          VALUES ('w','p','Workflow','r');
      `);
      await withLaterColumns(observer, [tasks, taskStates], () =>
        createTaskWithLifecycle(db, {
          commandId: "runtime-ownership-migration",
          ingress: "browser",
          task: withTaskExecutionPolicy({
            id: "t",
            projectId: "p",
            number: 1,
            slug: "t",
            title: "Task",
            content: "",
            createdBy: "departed-user",
            workflowId: "w",
            runtimeId: "departed",
            deliveryCode: "not_required",
            resultRequirement: "optional",
          }),
          receipt: { scope: "project", scopeId: "p" },
        }),
      );
      await observer.query(`
        INSERT INTO agents(id,task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name)
          VALUES (42,'t','departed','r','idle','{"type":"claude","model":"sonnet"}','','','validator');
        INSERT INTO task_plan_cycle_claims(project_id,number,task_id,cycle) VALUES ('p',1,'t',1);
        INSERT INTO plans(id,task_id,content,approval_status,cycle,revision)
          VALUES ('plan','t','','pending',1,1);
        INSERT INTO validation_rounds(id,project_id,task_id,target_kind,plan_id,status)
          VALUES ('round','p','t','plan','plan','cancelled');
        INSERT INTO validations(id,project_id,task_id,number,plan_id,round_id,kind,status,validator_agent_id,reserved_runtime_id)
          VALUES ('v','p','t',1,'plan','round','plan','queued',42,'departed');
        UPDATE projects SET forge_automation = '{"provider":"github","connectionKey":"github_app:seed","runtimeId":"dedicated"}'
          WHERE id='p';
        DELETE FROM integration_loop_seed_demands;
      `);
      const { kid } = await new LocalKbsBroker(db).provisionAccount(db, "org");
      await observer.query(
        `INSERT INTO secrets(id,account_id,scope,scope_id,name,kid,ciphertext,bind_purpose,bind_target,bind_label)
           VALUES ('s','org','runtime','departed','TEST_VALUE',$1,'synthetic','runtime_env','TEST_VALUE','')`,
        [kid],
      );
      const liveApp = new Client({ connectionString: url, application_name: "old-control-plane" });
      await liveApp.connect();
      try {
        await expect(runMigrations({ databaseUrl: url })).rejects.toThrow(
          "runtime ownership cutover",
        );
        expect(
          (
            await observer.query("SELECT 1 FROM drizzle.__drizzle_migrations WHERE name = $1", [
              RUNTIME_OWNERSHIP_BACKFILL_MIGRATION,
            ])
          ).rows,
        ).toEqual([]);
      } finally {
        await liveApp.end();
      }
      await runMigrations({ databaseUrl: url });
      expect(
        (
          await observer.query(
            "SELECT id,account_id,assignee_user_id,agent_idle_timeout_seconds FROM runtimes ORDER BY id",
          )
        ).rows,
      ).toEqual([
        {
          id: "dedicated",
          account_id: "org",
          assignee_user_id: "retained-user",
          agent_idle_timeout_seconds: 120,
        },
        {
          id: "shared",
          account_id: "org",
          assignee_user_id: null,
          agent_idle_timeout_seconds: 120,
        },
      ]);
      expect((await observer.query("SELECT runtime_id FROM tasks WHERE id='t'")).rows).toEqual([
        { runtime_id: null },
      ]);
      expect(
        (
          await observer.query(
            "SELECT runtime_id,stranded_repair_at IS NOT NULL AS repair_armed FROM agents WHERE id=42",
          )
        ).rows,
      ).toEqual([{ runtime_id: null, repair_armed: true }]);
      expect(
        (
          await observer.query(
            "SELECT status,reserved_runtime_id,unavailable_code FROM validations WHERE id='v'",
          )
        ).rows,
      ).toEqual([
        { status: "unavailable", reserved_runtime_id: null, unavailable_code: "runtime_deleted" },
      ]);
      expect((await observer.query("SELECT 1 FROM secrets WHERE id='s'")).rows).toEqual([]);
      expect(
        (
          await observer.query(
            "SELECT DISTINCT project_id,provider,connection_key FROM integration_loop_seed_demands",
          )
        ).rows,
      ).toContainEqual({ project_id: "p", provider: "github", connection_key: "github_app:seed" });
      const trigger = () =>
        observer.query<{ ddl: string; args: string }>(`
        SELECT pg_get_triggerdef(oid) AS ddl, encode(tgargs,'escape') AS args
        FROM pg_trigger WHERE tgrelid = 'runtimes'::regclass
          AND tgname = 'unc_loop_seed_input_changed'
      `);
      const installed = (await trigger()).rows;
      expect(installed).toHaveLength(1);
      expect(installed[0]?.args).toBe("name,account_id,assignee_user_id\\000");
      await observer.query(LOOP_SEED_INVALIDATION_SQL);
      expect((await trigger()).rows).toEqual(installed);
    } finally {
      vi.unstubAllEnvs();
      await seedPool.end();
      await observer.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});

describePostgres("queue seed fingerprint normalization", () => {
  it("matches canonical seed hashes without adopting authored edits or changing seed policy", async () => {
    const { createLoopInput } = await import("@/server/trpc/routers/loop-input");
    const { seedDefinitionHash } = await import("@/server/integrations/routing/loop-publication");
    const { readFile } = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const canonical = (value: JsonValue): string => {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      if (value !== null && typeof value === "object")
        return `{${Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
          .join(",")}}`;
      return JSON.stringify(value);
    };
    const hash = (value: JsonValue) => createHash("sha256").update(canonical(value)).digest("hex");
    const client = new Client({ connectionString: postgresTestUrl() });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        CREATE TEMP TABLE project_loops(id text, project_id text, name text, current_revision_id text, system_key text, seed_definition_hash text, seed_version integer, seed_enabled_override boolean);
        CREATE TEMP TABLE project_loop_revisions(id text, loop_id text, queue_id text, action text, workflow_id text, run_as_user_id text, runtime_id text, runtime_routing text, label_id text, config jsonb);
        CREATE TEMP TABLE project_subscriptions(loop_id text, authority_config jsonb, sample_payload jsonb);
      `);
      const expected = [];
      for (const provider of ["slack", "forge"])
        for (const routing of ["runtime", "initiator"] as const)
          for (const mode of ["legacy", "authored", "current"] as const) {
            const id = `${provider}-${routing}-${mode}`;
            const input = createLoopInput.parse({
              projectId: "project",
              name: id,
              action: "create",
              workflowId: "workflow",
              runAsUserId: "user",
              runtimeId: "runtime",
              runtimeRouting: routing,
              trigger: {
                provider,
                eventTypes: ["event"],
                authorityConfig: { connection: "connection", Z: 1, a: 2, A: 3, é: 4, e: 5 },
                samplePayload: {
                  nested: [{ b: true, a: null }],
                  numbers: [0, -0, 1e-7, 1e-6, 1e20, 1e21, 1.2345678901234567],
                  text: '船\n"雪',
                },
              },
              config: { title: "Seed" },
            });
            if (input.action !== "create") throw new Error("create seed required");
            const { runtimeRouting, ...parsedRest } = input;
            // The default Repeats max is excluded from seed identity.
            const { max, ...repeats } = parsedRest.config.followups.repeats;
            expect(max).toBe(3);
            const rest = {
              ...parsedRest,
              config: {
                ...parsedRest.config,
                followups: { ...parsedRest.config.followups, repeats },
                resultSchema: null,
              },
            };
            const current = seedDefinitionHash(input);
            const legacy = hash(
              JSON.parse(
                JSON.stringify({
                  ...rest,
                  ...(runtimeRouting === "initiator" ? { runtimeRouting } : {}),
                  runtimeId: null,
                  queueId: "queue",
                  labelId: null,
                }),
              ) as JsonValue,
            );
            const stored = mode === "current" ? current : legacy;
            await client.query(
              "INSERT INTO project_loops VALUES ($1,'project',$1,$1,'seed',$2,7,false)",
              [id, stored],
            );
            const config = {
              title: input.config.title,
              ...(mode === "authored" ? { title: "User edit" } : {}),
              action: input.action,
              trigger: { provider: input.trigger.provider, eventTypes: input.trigger.eventTypes },
            };
            await client.query(
              "INSERT INTO project_loop_revisions VALUES ($1,$1,'queue','create','workflow','user','runtime',$2,NULL,$3)",
              [id, routing, config],
            );
            await client.query("INSERT INTO project_subscriptions VALUES ($1,$2,$3)", [
              id,
              input.trigger.authorityConfig,
              input.trigger.samplePayload,
            ]);
            expected.push({
              id,
              seed_definition_hash: mode === "authored" ? legacy : current,
              seed_version: 7,
              seed_enabled_override: false,
            });
          }
      const migration = await readFile(
        process.env.UNC_QUEUE_NORMALIZATION_SQL ??
          join(MIGRATIONS, "20261113130141_normalize_queue_seed_fingerprints", "migration.sql"),
        "utf8",
      );
      await client.query(migration);
      expect(
        (
          await client.query(
            "SELECT id,seed_definition_hash,seed_version,seed_enabled_override FROM project_loops ORDER BY id",
          )
        ).rows,
      ).toEqual(expected.sort((a, b) => a.id.localeCompare(b.id)));
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});

describePostgres("queue-free schema bootstrap", () => {
  it("installs loop invalidation from schema-only tables without a migration journal", async () => {
    const env = await createPostgresTestEnv({
      label: "queue_free_bootstrap",
      schema: { kind: "app" },
    });
    try {
      expect(
        await env.readCommitted(
          "SELECT to_regclass('queues') AS queues, to_regclass('task_scheduler_claims') AS claims, to_regclass('drizzle.__drizzle_migrations') AS journal",
        ),
      ).toEqual([{ queues: null, claims: null, journal: null }]);
      const bootstrap = await env.session("schema-only bootstrap");
      await bootstrap.db.execute(sql.raw(LOOP_SEED_INVALIDATION_SQL));
      await bootstrap.db.execute(sql.raw(LOOP_SEED_INVALIDATION_SQL));
    } finally {
      await env.destroy();
    }
  }, 180_000);
});

describePostgres("collab plan approval backfill", () => {
  it("clears never-effective approval on collab loop revisions and unstarted direct collab drafts only", async () => {
    const { readFile } = await import("node:fs/promises");
    const client = new Client({ connectionString: postgresTestUrl() });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        CREATE TEMP TABLE project_loop_revisions(id text, workflow_kind text, config jsonb);
        CREATE TEMP TABLE tasks(id text, kind text, require_plan_approval boolean, execution_policy jsonb);
        CREATE TEMP TABLE task_states(task_id text, phase text);
      `);
      const revision = (approval: boolean) => ({ title: "Loop", requirePlanApproval: approval });
      await client.query(
        `INSERT INTO project_loop_revisions VALUES
          ('collab-on','collab',$1),('collab-off','collab',$2),('regular-on','regular',$1)`,
        [revision(true), revision(false)],
      );
      const policy = (startMode: "plan" | "direct", planApproval: boolean) => ({
        version: 1,
        startMode,
        planApproval,
        retention: "conversation",
      });
      const rows: [string, string, boolean, ReturnType<typeof policy>, string][] = [
        ["draft-direct-on", "collab", true, policy("direct", true), "setup"],
        ["draft-plan-on", "collab", true, policy("plan", true), "setup"],
        ["started-direct-on", "collab", true, policy("direct", true), "execute"],
        ["regular-draft-on", "regular", true, policy("direct", true), "setup"],
      ];
      for (const [id, kind, approval, executionPolicy, phase] of rows) {
        await client.query("INSERT INTO tasks VALUES ($1,$2,$3,$4)", [
          id,
          kind,
          approval,
          executionPolicy,
        ]);
        await client.query("INSERT INTO task_states VALUES ($1,$2)", [id, phase]);
      }
      const migration = await readFile(
        join(MIGRATIONS, "20261125130404_collab_plan_approval_backfill", "migration.sql"),
        "utf8",
      );
      await client.query(migration);
      expect(
        (
          await client.query(
            "SELECT id, config->>'requirePlanApproval' AS approval FROM project_loop_revisions ORDER BY id",
          )
        ).rows,
      ).toEqual([
        { id: "collab-off", approval: "false" },
        { id: "collab-on", approval: "false" },
        { id: "regular-on", approval: "true" },
      ]);
      expect(
        (
          await client.query(
            `SELECT id, require_plan_approval AS approval, execution_policy->>'planApproval' AS policy,
              execution_policy->>'startMode' AS "startMode" FROM tasks ORDER BY id`,
          )
        ).rows,
      ).toEqual([
        { id: "draft-direct-on", approval: false, policy: "false", startMode: "direct" },
        { id: "draft-plan-on", approval: true, policy: "true", startMode: "plan" },
        { id: "regular-draft-on", approval: true, policy: "true", startMode: "direct" },
        { id: "started-direct-on", approval: true, policy: "true", startMode: "direct" },
      ]);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});

describePostgres("loop Repeats max backfill", () => {
  it("defaults a missing create-revision Repeats max to 3 and leaves explicit and follow_up configs", async () => {
    const { readFile } = await import("node:fs/promises");
    const client = new Client({ connectionString: postgresTestUrl() });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "CREATE TEMP TABLE project_loop_revisions(id text, action text, config jsonb)",
      );
      const create = (repeats: { enabled?: boolean; message?: string; max?: number | null }) => ({
        action: "create",
        followups: { repeats, replies: { enabled: false, message: "" } },
      });
      const followUp = { action: "follow_up", messages: {}, channelReplies: "" };
      await client.query(
        `INSERT INTO project_loop_revisions VALUES
          ('missing','create',$1),('unlimited','create',$2),('explicit','create',$3),('follow-up','follow_up',$4)`,
        [
          create({ enabled: true, message: "Repeat" }),
          create({ enabled: true, message: "Repeat", max: null }),
          create({ enabled: false, message: "", max: 9 }),
          followUp,
        ],
      );
      const migration = await readFile(
        join(MIGRATIONS, "20261128170636_loop_max_repeats_backfill", "migration.sql"),
        "utf8",
      );
      await client.query(migration);
      expect(
        (await client.query("SELECT id, config FROM project_loop_revisions ORDER BY id")).rows,
      ).toEqual([
        { id: "explicit", config: create({ enabled: false, message: "", max: 9 }) },
        { id: "follow-up", config: followUp },
        { id: "missing", config: create({ enabled: true, message: "Repeat", max: 3 }) },
        { id: "unlimited", config: create({ enabled: true, message: "Repeat", max: null }) },
      ]);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });
});

describePostgres("REST API loop removal migration", () => {
  it("deletes API loop rows and archived API tasks and strips typed inputs from surviving revisions", async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    const admin = new Client({ connectionString: base });
    await admin.connect();
    const directory = await mkdtemp(join(tmpdir(), "unc-api-removal-"));
    const name = `${scratchDatabasePrefix()}api_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let client: Client | undefined;
    try {
      const prefix = join(directory, "prefix");
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name <= "20261130112743_large_zuras")
          await cp(join(MIGRATIONS, entry.name), join(prefix, entry.name), { recursive: true });
      }
      await admin.query(`CREATE DATABASE "${name}"`);
      client = new Client({ connectionString: withDatabase(base, name) });
      await client.connect();
      await migrate(drizzle({ client }), { migrationsFolder: prefix });
      const apiLoop = "20000000-0000-4000-8000-000000000001";
      const hookLoop = "20000000-0000-4000-8000-000000000011";
      await client.query(`
        INSERT INTO users(id,name,email) VALUES ('api-user','API user','api-removal@example.test');
        INSERT INTO accounts(id,slug,created_at) VALUES ('api-account','api-account',now());
        INSERT INTO projects(id,slug,account_id) VALUES ('api-project','api-project','api-account');
        INSERT INTO roles(id,project_id,name,description,system_prompt,agent) VALUES ('api-role','api-project','Coordinator','','','{"type":"claude","model":"claude"}');
        INSERT INTO workflows(id,project_id,name,coordinator_role_id) VALUES ('api-workflow','api-project','Default','api-role');
        INSERT INTO project_loops(id,account_id,project_id,name,action,created_by)
          VALUES ('${apiLoop}','api-account','api-project','API','create','api-user'),
            ('${hookLoop}','api-account','api-project','Webhook','create','api-user');
        INSERT INTO project_loop_revisions(id,loop_id,project_id,revision_number,action,workflow_id,run_as_user_id,workflow_kind,config,created_by)
          VALUES ('20000000-0000-4000-8000-000000000002','${apiLoop}','api-project',1,'create','api-workflow','api-user','regular','{"action":"create","title":"{payload.title}","inputs":{"issue":{"key":"{payload.key}"}},"metadata":{"k":"v"}}','api-user'),
            ('20000000-0000-4000-8000-000000000012','${hookLoop}','api-project',1,'create','api-workflow','api-user','regular','{"action":"create","title":"{payload.title}","inputs":{"target":{"branch":"{payload.branch}"}},"metadata":{"m":1}}','api-user');
        UPDATE project_loops SET current_revision_id='20000000-0000-4000-8000-000000000002' WHERE id='${apiLoop}';
        UPDATE project_loops SET current_revision_id='20000000-0000-4000-8000-000000000012' WHERE id='${hookLoop}';
        INSERT INTO project_subscriptions(id,account_id,project_id,loop_id,provider,authority_kind,authority_config,connection_key,event_types,payload_schemas)
          VALUES ('20000000-0000-4000-8000-000000000003','api-account','api-project','${apiLoop}','api','api_key','{}','api_key_scope:api-project','{create}','{}'),
            ('20000000-0000-4000-8000-000000000013','api-account','api-project','${hookLoop}','webhook','webhook_subscription','{}','webhook:hook','{received}','{}');
        INSERT INTO project_api_keys(id,project_id,loop_id,label,token_prefix,token_last_four,token_hash,created_by)
          VALUES ('api-key','api-project','${apiLoop}','Key','unc_api_','abcd',repeat('a',64),'api-user');
        INSERT INTO integration_receipts(id,account_id,provider,connection_key,occurrence_id,payload_hash,project_api_key_id)
          VALUES ('20000000-0000-4000-8000-000000000004','api-account','api','api_key_scope:api-project','["api-key","create","r1"]',repeat('b',64),'api-key'),
            ('20000000-0000-4000-8000-000000000014','api-account','webhook','webhook:hook','hook-1',repeat('c',64),NULL);
        INSERT INTO integration_inbox(id,account_id,provider,connection_key,occurrence_id,payload_hash,event_class,event_type,actor,envelope,payload,access_target,received_at)
          VALUES ('20000000-0000-4000-8000-000000000005','api-account','api','api_key_scope:api-project','["api-key","create","r1"]',repeat('b',64),'fresh','create','{}','{}','{}','{}',now()),
            ('20000000-0000-4000-8000-000000000015','api-account','webhook','webhook:hook','hook-1',repeat('c',64),'fresh','received','{}','{}','{}','{}',now());
        INSERT INTO integration_inbox_deliveries(id,inbox_id,account_id,receipt_id,selected_loop_id,selected_revision_id,selected_subscription_id,status)
          VALUES ('20000000-0000-4000-8000-000000000006','20000000-0000-4000-8000-000000000005','api-account','20000000-0000-4000-8000-000000000004','${apiLoop}','20000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000003','settled'),
            ('20000000-0000-4000-8000-000000000016','20000000-0000-4000-8000-000000000015','api-account','20000000-0000-4000-8000-000000000014','${hookLoop}','20000000-0000-4000-8000-000000000012','20000000-0000-4000-8000-000000000013','settled');
        INSERT INTO analytics_archived_tasks(task_id,project_id,source) VALUES ('archived-api','api-project','api'),('archived-webhook','api-project','webhook');
        INSERT INTO analytics_archived_agents(agent_id,task_id,created_at) VALUES (1,'archived-api',now()),(2,'archived-webhook',now());
        INSERT INTO analytics_archived_memory_calls(event_id,task_id,payload,created_at) VALUES ('mc-api','archived-api','{"tool":"get_memory"}',now()),('mc-webhook','archived-webhook','{"tool":"get_memory"}',now());
        INSERT INTO analytics_archived_dreams(event_id,task_id,created_at) VALUES ('dream-api','archived-api',now()),('dream-webhook','archived-webhook',now());
      `);
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
      const migrated = client;
      const survivors = async (table: string, column: string) =>
        (await migrated.query(`SELECT ${column} AS value FROM ${table} ORDER BY 1`)).rows.map(
          (row: { value: string }) => row.value,
        );
      expect(await survivors("project_loops", "id")).toEqual([hookLoop]);
      expect(await survivors("project_subscriptions", "provider")).toEqual(["webhook"]);
      expect(await survivors("integration_receipts", "provider")).toEqual(["webhook"]);
      expect(await survivors("integration_inbox", "provider")).toEqual(["webhook"]);
      expect(await survivors("integration_inbox_deliveries", "selected_loop_id")).toEqual([
        hookLoop,
      ]);
      for (const table of [
        "analytics_archived_tasks",
        "analytics_archived_agents",
        "memory_calls",
        "analytics_archived_dreams",
      ])
        expect(await survivors(table, "task_id")).toEqual(["archived-webhook"]);
      expect(
        (await client.query("SELECT config FROM project_loop_revisions")).rows.map(
          (row: { config: JsonValue }) => row.config,
        ),
      ).toEqual([{ action: "create", title: "{payload.title}" }]);
      expect(
        (
          await client.query(
            `SELECT to_regclass('project_api_keys') AS keys,
              (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e
                JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='task_source') AS sources`,
          )
        ).rows,
      ).toEqual([{ keys: null, sources: "user,slack,github,gitlab,webhook,schedule" }]);
    } finally {
      await client?.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});

describePostgres("memory_calls backfill migration", () => {
  it("converts live and archived memory calls to the projects whose memories they read", async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    const admin = new Client({ connectionString: base });
    await admin.connect();
    const directory = await mkdtemp(join(tmpdir(), "unc-memory-calls-"));
    const name = `${scratchDatabasePrefix()}mc_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    let client: Client | undefined;
    try {
      const prefix = join(directory, "prefix");
      for (const entry of await readdir(MIGRATIONS, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name < "20261204124433_memory_calls")
          await cp(join(MIGRATIONS, entry.name), join(prefix, entry.name), { recursive: true });
      }
      await admin.query(`CREATE DATABASE "${name}"`);
      const scratch = new Client({ connectionString: withDatabase(base, name) });
      client = scratch;
      await scratch.connect();
      await migrate(drizzle({ client }), { migrationsFolder: prefix });
      const hit = (projectId: string, seq: number | string) => ({
        projectId,
        seq,
        description: "d",
        staged: false,
      });
      const call = (
        id: string,
        tool: string,
        args: object,
        extra: Record<string, JsonValue> = {},
      ) => ({
        id,
        payload: { type: "McpToolCall", tool, args: JSON.stringify(args), ...extra },
      });
      const memoryRef = (memoryId: number | string, projectId?: string) => ({
        entityRef: { kind: "memory", memoryId, ...(projectId ? { projectId } : {}) },
      });
      const calls = [
        call("e01-host-get", "get_memory", { id: 1 }, memoryRef(1)),
        call("e02-linked-get", "get_memory", { id: 7, project: "be" }, memoryRef(7, "p-be")),
        call(
          "e03-linked-empty",
          "memory_search",
          { query: "x", project: "be" },
          { resultSeqs: [], resultHits: [] },
        ),
        // Searched under the slug the target had before its rename.
        call(
          "e04-renamed-hits",
          "memory_search",
          { query: "x", project: "legacy" },
          { resultSeqs: [3, 4], resultHits: [hit("p-old", 3), hit("p-old", "4")] },
        ),
        // Only a project created after the call holds the slug now.
        call(
          "e05-later-slug",
          "memory_search",
          { query: "x", project: "later" },
          { resultSeqs: [] },
        ),
        call(
          "e06-unlinked-slug",
          "memory_search",
          { query: "x", project: "unlinked" },
          { resultSeqs: [] },
        ),
        call("e07-changelog-absent", "memory_changelog", { memoryId: 99, project: "be" }),
        call("e08-changelog-memory", "memory_changelog", { memoryId: 7, project: "be" }),
        call("e09-changelog-task", "memory_changelog", { project: "be" }),
        call(
          "e10-two-projects",
          "memory_search",
          { query: "q" },
          { resultSeqs: [5, 2], resultHits: [hit("p-third", 5), hit("p-be", 2)] },
        ),
        call("e11-host-search", "memory_search", { query: "q" }, { resultSeqs: [1, 2] }),
        call("e12-patch", "patch_memory", { id: 1 }, memoryRef(1)),
        call("e13-other-tool", "submit_plan", {}),
        call("e14-deleted-project", "get_memory", { id: 1 }, memoryRef(1, "p-gone")),
      ];
      await client.query(`
        INSERT INTO users(id,name,email) VALUES ('mc-user','MC user','memory-calls@example.test');
        INSERT INTO accounts(id,slug,created_at) VALUES ('mc-account','mc-account','2026-01-01');
        INSERT INTO projects(id,slug,account_id,created_at) VALUES
          ('p-host','host','mc-account','2026-01-01'),('p-be','be','mc-account','2026-01-01'),
          ('p-old','renamed','mc-account','2026-01-01'),('p-third','third','mc-account','2026-01-01'),
          ('p-unlinked','unlinked','mc-account','2026-01-01'),('p-later','later','mc-account','2026-07-01');
        INSERT INTO project_links(id,account_id,source_project_id,target_project_id) VALUES
          ('l-be','mc-account','p-host','p-be'),('l-old','mc-account','p-host','p-old'),
          ('l-later','mc-account','p-host','p-later');
        INSERT INTO memory_kinds(id,project_id,name,description) VALUES ('k-be','p-be','entity','');
        INSERT INTO memories(id,project_id,seq,description,kind_id,content) VALUES ('m-be-7','p-be',7,'d','k-be','c');
        INSERT INTO tasks(id,slug,project_id,number,title,content,created_by,execution_policy)
          VALUES ('t-host','host-task','p-host',1,'t','c','mc-user',
            '{"version":1,"startMode":"direct","planApproval":false,"retention":"conversation"}');
        INSERT INTO analytics_archived_tasks(task_id,project_id) VALUES ('arch-task','p-host');
        INSERT INTO analytics_archived_memory_calls(event_id,task_id,agent_id,payload,created_at) VALUES
          ('a1-numeric-string','arch-task',NULL,'{"tool":"get_memory","entityRef":{"kind":"memory","memoryId":"17"}}','2026-06-01'),
          ('a2-search','arch-task',NULL,'{"tool":"memory_search","resultSeqs":[1,"2","x"]}','2026-06-01'),
          ('a3-cross','arch-task',NULL,'{"tool":"get_memory","entityRef":{"kind":"memory","memoryId":3,"projectId":"p-be"}}','2026-06-01'),
          ('a4-no-tool','arch-task',NULL,'{}','2026-06-01');
      `);
      // Event ids are ULIDs; rows are compared by the case label.
      const labels = new Map<string, string>();
      for (const { id: label, payload } of calls) {
        const id = ulid();
        labels.set(id, label);
        await client.query(
          `INSERT INTO events(id,task_id,event_type,source,payload,created_at)
           VALUES ($1,'t-host','McpToolCall','agent',$2,'2026-06-01')`,
          [id, payload],
        );
      }

      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
      const rows = async () =>
        (
          await scratch.query<{ event_id: string; project_id: string }>(
            `SELECT event_id, project_id, task_id, tool, memory_seq, result_seqs FROM memory_calls`,
          )
        ).rows
          .map((r) => ({ ...r, event_id: labels.get(r.event_id) ?? r.event_id }))
          .sort((a, b) =>
            a.event_id === b.event_id
              ? a.project_id.localeCompare(b.project_id)
              : a.event_id.localeCompare(b.event_id),
          );
      const row = (
        eventId: string,
        projectId: string,
        tool: string,
        memorySeq: number | null,
        resultSeqs: number[] | null,
        taskId = "t-host",
      ) => ({
        event_id: eventId,
        project_id: projectId,
        task_id: taskId,
        tool,
        memory_seq: memorySeq,
        result_seqs: resultSeqs,
      });
      const expected = [
        row("a1-numeric-string", "p-host", "get_memory", 17, null, "arch-task"),
        row("a2-search", "p-host", "memory_search", null, [1, 2], "arch-task"),
        row("a3-cross", "p-be", "get_memory", 3, null, "arch-task"),
        row("e01-host-get", "p-host", "get_memory", 1, null),
        row("e02-linked-get", "p-be", "get_memory", 7, null),
        row("e03-linked-empty", "p-be", "memory_search", null, []),
        row("e04-renamed-hits", "p-old", "memory_search", null, [3, 4]),
        row("e08-changelog-memory", "p-be", "memory_changelog", null, null),
        row("e09-changelog-task", "p-host", "memory_changelog", null, null),
        row("e10-two-projects", "p-be", "memory_search", null, [2]),
        row("e10-two-projects", "p-host", "memory_search", null, []),
        row("e10-two-projects", "p-third", "memory_search", null, [5]),
        row("e11-host-search", "p-host", "memory_search", null, [1, 2]),
        row("e12-patch", "p-host", "patch_memory", 1, null),
      ];
      expect(await rows()).toEqual(expected);
      expect(
        (await client.query("SELECT to_regclass('analytics_archived_memory_calls') AS old")).rows,
      ).toEqual([{ old: null }]);

      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS });
      expect(await rows()).toEqual(expected);
    } finally {
      await client?.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});
