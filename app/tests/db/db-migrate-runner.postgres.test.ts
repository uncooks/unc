import { POST as postProjectWebhook } from "@/app/api/webhooks/[projectId]/route";
import { setTestDb } from "@/server/db/client";
import { RuntimeGitProvider } from "@/server/git/provider";
import { offlineSignedPolicy } from "@/server/git/offline-signed-policy";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import { projectRouter } from "@/server/trpc/routers/project";
import { taskActionsContext } from "../helpers/action-envelope";
import { githubWebhookPayload, signGithubWebhook } from "../helpers/fake-forge-webhooks";
import { cp } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { runMigrations } from "../../scripts/db-migrate";
import {
  appRelations,
  projects,
  projectBranchRules,
  remoteBranchRules,
  accountIntegrations,
  users,
  members,
  integrationInbox,
} from "@/server/db/schema";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { encryptAppSecret } from "@/server/app-secrets/aead";
import { resolveGitCredential } from "@/server/git/credentials";
import { LOOP_SEED_INVALIDATION_SQL } from "@/server/db/loop-seed-invalidation";
import { TEST_APP_SECRETS_KEYRING } from "../fixtures/app-secrets";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { Client, Pool } from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  describePostgres,
  createPostgresTestEnv,
  trackPostgresPoolClosure,
  runPostgresCleanup,
  postgresTestUrl,
  withDatabase,
  scratchDatabasePrefix,
} from "../helpers/postgres";

const MASTER = "12".repeat(32);
const MIGRATIONS = resolve("drizzle/migrations");

type SubprocessEnv = Record<string, string | undefined>;

function subprocess(command: string, args: string[], env: SubprocessEnv) {
  // Subprocesses can omit NODE_ENV despite Next augmenting ProcessEnv with a required field.
  const child = spawn(command, args, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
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

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describePostgres("migration runner", () => {
  let admin: Client;
  let appPool: Pool;
  let cleanupDatabase: (() => Promise<void>) | undefined;
  let baseUrl: string;
  let client: Client;
  let database: string;
  let databaseUrl: string;
  let directory: string;
  let migrations: string[];

  const journal = async () =>
    (
      await client.query<{ hash: string; created_at: string; name: string }>(
        "SELECT hash, created_at, name FROM drizzle.__drizzle_migrations ORDER BY id",
      )
    ).rows;
  const journalTable = async () =>
    (
      await client.query<{ journal: string | null }>(
        "SELECT to_regclass('drizzle.__drizzle_migrations')::text AS journal",
      )
    ).rows[0]?.journal ?? null;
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

  beforeAll(async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    baseUrl = base;
    directory = await mkdtemp(join(tmpdir(), "unc-migrate-runner-test-"));
    migrations = (await readdir(MIGRATIONS, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    admin = new Client({ connectionString: base });
    await admin.connect();
  });

  beforeEach(async () => {
    database = `${scratchDatabasePrefix()}migrate_${String(process.pid)}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    databaseUrl = withDatabase(baseUrl, database);
    await admin.query(`CREATE DATABASE "${database}"`);
    client = new Client({ connectionString: databaseUrl, application_name: "unc-migrate" });
    await client.connect();
    appPool = new Pool({ connectionString: databaseUrl, application_name: "unc-migrate" });
    const close = trackPostgresPoolClosure(appPool);
    const observer = client;
    const name = database;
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
    await teardown();
  }, 60_000);
  afterAll(async () => {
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

  it.each([null, "", " ", "x".repeat(64), "ab".repeat(31)])(
    "refuses key %j before creating the migration journal",
    async (key) => {
      const result = await cli(key).done;
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("LOCAL_KBS_MASTER_KEY");
      expect(await journalTable()).toBeNull();
    },
    120_000,
  );

  it("upgrades populated Git storage without changing legacy authority", async () => {
    const prefix = join(directory, "before-remotes");
    const pivot = migrations.indexOf("20261215125225_project_git_remotes");
    expect(pivot).toBeGreaterThan(0);
    for (const name of migrations.slice(0, pivot))
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    await runMigrations({ databaseUrl, migrationsFolder: prefix });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "legacy" });
    const projectId = "legacy-project";
    const ref = { table: "projects", column: "webhook_secret_ciphertext", rowId: projectId };
    const webhookSecret = encryptAppSecret(ref, "legacy-hook");
    await db.insert(projects).values({
      id: projectId,
      accountId,
      slug: "repo",
      gitProvider: "github",
      repoUrl: "https://github.com/team/repo",
      defaultBranch: "main",
      forgeRepoId: "42",
      webhookId: "123",
      webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
      webhookSecret,
    });
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.test" });
    await db.insert(members).values({
      id: randomUUID(),
      organizationId: accountId,
      userId: "owner",
      role: "owner",
      createdAt: new Date(),
    });
    await client.query(
      "INSERT INTO tasks(id,project_id,slug,number,title,content,execution_policy,created_by) VALUES ('task',$1,'work',1,'Work','','{}','owner')",
      [projectId],
    );
    await db
      .insert(accountIntegrations)
      .values({ id: "existing", accountId, provider: "slack", displayName: "Workspace" });
    const token = await seedProjectGitToken(db, { accountId, projectId });
    const snapshot = async () =>
      (
        await client.query<Record<string, object>>(`
      SELECT to_jsonb(p) AS project,to_jsonb(i) AS integration,to_jsonb(s) AS secret,to_jsonb(t)-'remote_id' AS task
      FROM projects p CROSS JOIN account_integrations i CROSS JOIN secrets s CROSS JOIN tasks t
    `)
      ).rows;
    const timestamp = new Date("2025-01-01T00:00:00.000Z");
    const affirmative = {
      accountId,
      projectId,
      gitProvider: "github",
      repoUrl: "https://github.com/team/repo",
      branch: "release/next",
      forgeRepoId: "42",
      checkedAt: "2025-01-01T00:00:00.000000Z",
    } as const;
    await db.insert(projectBranchRules).values({
      ...affirmative,
      requiresSignedCommits: true,
      checkedAt: timestamp,
    });
    const capture = await offlineSignedPolicy(db, [affirmative], "capture");
    const before = await snapshot();
    expect(before).toHaveLength(1);
    await runMigrations({ databaseUrl });
    expect(await snapshot()).toEqual(before);
    expect(await db.select().from(remoteBranchRules)).toEqual([]);
    expect(await offlineSignedPolicy(db, [affirmative], "capture")).toEqual(capture);
    setTestDb(db);
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    const validate = vi
      .spyOn(RuntimeGitProvider.prototype, "validateCredentials")
      .mockResolvedValue({ login: "owner", email: "owner@example.test", repoId: "42" });
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValue({ requiresSignedCommits: false });
    try {
      const caller = projectRouter.createCaller(taskActionsContext(db, "owner", accountId));
      const saved = await caller.update({ id: projectId, defaultBranch: "release/next" });
      expect(validate).toHaveBeenCalledWith("release/next");
      expect(saved).toMatchObject({ defaultBranch: "release/next" });
      const payload = githubWebhookPayload("pull_request", {
        repoId: 42,
        fullName: "team/repo",
        action: "opened",
      });
      const deliver = (secret: string) =>
        postProjectWebhook(
          signGithubWebhook({ event: "pull_request", projectId, payload, secret }).request(),
          { params: Promise.resolve({ projectId }) },
        );
      expect((await deliver("invalid")).status).toBe(401);
      const response = await deliver("legacy-hook");
      expect(response.status).toBe(200);
      expect(
        await db.select({ provider: integrationInbox.provider }).from(integrationInbox),
      ).toContainEqual({ provider: "github" });
    } finally {
      rules.mockRestore();
      validate.mockRestore();
      vi.unstubAllEnvs();
      setTestDb(null);
    }
    expect(
      await resolveGitCredential(db, { projectId, actor: null, op: "webhook_admin" }),
    ).toMatchObject({ envelope: token.envelope, principal: "pat" });
    expect((await client.query("SELECT remote_id FROM tasks")).rows).toEqual([{ remote_id: null }]);
    expect(
      (
        await client.query(
          "SELECT id FROM project_git_remotes UNION ALL SELECT id FROM account_integrations WHERE provider='git_pat'",
        )
      ).rows,
    ).toEqual([]);
  }, 120_000);

  it("preserves exact SSH vetoes when hook storage upgrades an already-attached installation", async () => {
    const prefix = join(directory, "before-hook-storage");
    const pivot = migrations.indexOf("20261215181045_remote_hook_storage");
    expect(pivot).toBeGreaterThan(0);
    for (const name of migrations.slice(0, pivot))
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    await runMigrations({ databaseUrl, migrationsFolder: prefix });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "attached" });
    const projectId = "bound-project";
    const repoUrl = "https://github.com/team/repo";
    await db.insert(projects).values({ id: projectId, accountId, slug: "repo" });
    await client.query(
      `INSERT INTO project_git_remotes
         (id, account_id, project_id, name, repo_url, repo_url_key, default_branch,
          git_provider, origin, forge_repo_id, state, is_default)
       VALUES ('remote',$1,$2,'origin',$3,$3,'main','github','https://github.com','42','attached',true)`,
      [accountId, projectId, repoUrl],
    );
    const branch = "release/stable";
    const checkedAt = "2025-01-01T00:00:00.123456Z";
    await client.query(
      `INSERT INTO project_branch_rules
         (project_id,repo_url,git_provider,branch,requires_signed_commits,checked_at)
       VALUES ($1,$2,'github',$3,true,$4)`,
      [projectId, repoUrl, branch, checkedAt],
    );
    const capture = await offlineSignedPolicy(
      db,
      [
        {
          accountId,
          projectId,
          repoUrl,
          gitProvider: "github",
          forgeRepoId: "42",
          branch,
          checkedAt,
        },
      ],
      "capture",
    );
    await runMigrations({ databaseUrl });
    const transfer = await offlineSignedPolicy(db, { kind: "attached", capture }, "preflight");
    await offlineSignedPolicy(db, transfer, "apply");
    expect(await offlineSignedPolicy(db, transfer, "verify")).toEqual({ verified: 1 });
    expect(
      (
        await client.query(
          `SELECT project_id, remote_id, forge_repo_id, branch, requires_signed_commits,
         to_char(checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
         FROM remote_branch_rules`,
        )
      ).rows,
    ).toEqual([
      {
        project_id: projectId,
        remote_id: "remote",
        forge_repo_id: "42",
        branch,
        requires_signed_commits: true,
        stamp: checkedAt,
      },
    ]);
  }, 120_000);

  it("migrates a bare fresh database with only the database URL and both root keys", async () => {
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(0);
    const ledger = await journal();
    expect(ledger.map((row) => row.name)).toEqual(migrations);
    const hook = "20261215181045_remote_hook_storage";
    const marker = migrations[migrations.indexOf(hook) + 1];
    if (!marker) throw new Error("Missing conflict marker migration");
    expect(marker).toMatch(/_repository_conflict_revision$/);
    const snapshotHeader = z.object({ id: z.string(), prevIds: z.array(z.string()) });
    const hookSnapshot = snapshotHeader.parse(
      JSON.parse(await readFile(join(MIGRATIONS, hook, "snapshot.json"), "utf8")),
    );
    const markerSnapshot = snapshotHeader.parse(
      JSON.parse(await readFile(join(MIGRATIONS, marker, "snapshot.json"), "utf8")),
    );
    expect(markerSnapshot.prevIds).toEqual([hookSnapshot.id]);
    expect(
      (
        await client.query(
          "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name='project_git_remotes' AND column_name='repository_conflict_revision'",
        )
      ).rows,
    ).toEqual([{ data_type: "uuid", is_nullable: "YES" }]);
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
    expect(locators.rows).toEqual([
      { table_name: "artifacts", column_name: "blob_id", is_nullable: "YES" },
      { table_name: "uploads", column_name: "blob_id", is_nullable: "NO" },
    ]);
    await expect(
      client.query(
        "INSERT INTO file_blobs (id,backend,kind,object_key,state) VALUES (gen_random_uuid(),'s3','upload','invalid','pending')",
      ),
    ).rejects.toThrow("file_blobs_pending_expiry_check");

    const rerun = await cli(MASTER, {}, true).done;
    expect(rerun.code, rerun.output).toBe(0);
    expect(await journal()).toEqual(ledger);
  }, 180_000);

  it("serializes two CLI runners on the advisory lock with file hold barriers", async () => {
    const firstBarrier = join(directory, `first-${database}`);
    const secondBarrier = join(directory, `second-${database}`);
    const first = cli(MASTER, { NODE_ENV: "test", UNC_DB_MIGRATE_TEST_LOCK_BARRIER: firstBarrier });
    let second: ReturnType<typeof cli> | undefined;
    try {
      await until(() => exists(`${firstBarrier}.ready`));
      second = cli(MASTER, { NODE_ENV: "test", UNC_DB_MIGRATE_TEST_LOCK_BARRIER: secondBarrier });
      await until(
        async () =>
          (
            await client.query(
              `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='unc-migrate' AND wait_event='advisory' AND cardinality(pg_blocking_pids(pid))>0`,
            )
          ).rowCount === 1,
      );
      expect(await exists(`${secondBarrier}.ready`)).toBe(false);
      expect(await journalTable()).toBeNull();
      await writeFile(`${firstBarrier}.release`, "go");
      expect((await first.done).code).toBe(0);
      await until(() => exists(`${secondBarrier}.ready`));
      const ledger = await journal();
      expect(ledger.map((row) => row.name)).toEqual(migrations);
      await writeFile(`${secondBarrier}.release`, "go");
      expect((await second.done).code).toBe(0);
      expect(await journal()).toEqual(ledger);
    } finally {
      await writeFile(`${firstBarrier}.release`, "cleanup");
      await writeFile(`${secondBarrier}.release`, "cleanup");
      await first.done;
      if (second) await second.done;
    }
  }, 120_000);

  it("prints the redacted PostgreSQL cause when a migration statement fails", async () => {
    await client.query("CREATE TABLE users (synthetic text)");
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain(
      'Database migration failed: relation "users" already exists (SQLSTATE 42P07)',
    );
    expect(result.output).not.toContain("Failed query");
    expect(
      (await client.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows,
    ).toEqual([{ n: 0 }]);
  }, 120_000);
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
