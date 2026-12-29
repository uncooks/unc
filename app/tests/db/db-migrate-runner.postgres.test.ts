import { ulid } from "ulid";
import { PROVIDER_HOME_ENV_NAMES } from "@/server/runtime/provider-home-env";
import { scaffoldTask } from "../helpers/fixtures";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { resolveOwnedArtifactRef } from "@/server/engine/artifacts";
import { formatArtifactRef } from "@/lib/unc-ref";
import { withProviderEffectDispatch } from "@/server/task-state/effects/provider-dispatch";
import * as runtimeCommands from "@/server/runtime/commands";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { PINNED_PUBLICATION_CAPABILITY } from "@/server/runtime/protocol";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { conversionHookMode, conversionProjects } from "../../scripts/conversion-project";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { retryPushId } from "@/server/engine/persisted-push";
import { agents, projects, runtimes, taskEffects } from "@/server/db/schema";
import { requireRemoteSelection, currentRemoteSelection } from "@/server/git/remote-connection";
import { legacyOriginId } from "@/server/git/legacy-authority";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import { appRelations, members, users, tasks } from "@/server/db/schema";
import { provisionTestAccountKeys, sealTestSecret, seedSecret } from "../helpers/secrets";
import { LOOP_SEED_INVALIDATION_SQL } from "../helpers/db-bootstrap-sql";
import { TEST_APP_SECRETS_KEYRING } from "../fixtures/app-secrets";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sql, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  describePostgres,
  createPostgresTestEnv,
  instrumentPostgresPool,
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

  it("migrates a bare fresh database with only the database URL and both root keys", async () => {
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(0);
    const ledger = await journal();
    expect(ledger.map((row) => row.name)).toEqual(migrations);
    await expectFinalRepositoryModel();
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

  async function expectFinalRepositoryModel() {
    const ledger = await journal();
    const retirement = [
      "20261220201649_retire_scalar_repository_seed_triggers",
      "20261220201653_drop_scalar_project_git_columns",
    ];
    // Everything from the retirement on must have run in order, from the committed SQL.
    const tail = migrations.slice(migrations.findIndex((name) => name === retirement[0]));
    expect(tail.slice(0, retirement.length)).toEqual(retirement);
    expect(ledger.slice(-tail.length).map(({ name, hash }) => ({ name, hash }))).toEqual(
      await Promise.all(
        tail.map(async (name) => {
          const ddl = await readFile(join(MIGRATIONS, name, "migration.sql"));
          return { name, hash: createHash("sha256").update(ddl).digest("hex") };
        }),
      ),
    );
    const columns = (
      await client.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='projects'",
      )
    ).rows.map(({ column_name }) => column_name);
    expect(columns).toContain("branch_name_template");
    expect(columns).toContain("auto_resume_on_quota");
    for (const column of [
      "repo_url",
      "default_branch",
      "git_provider",
      "forge_repo_id",
      "git_token_login",
      "git_token_email",
      "forge_automation",
      "forge_automation_epoch",
      "webhook_secret_ciphertext",
      "webhook_id",
      "webhook_cutover_integration_id",
      "webhook_events_version",
      "webhook_integration_id",
      "webhook_replacement_pending_at",
      "webhook_bot_denied",
      "webhook_setup_failure",
    ]) {
      expect(columns).not.toContain(column);
    }
    const { rows: routines } = await client.query<{ proname: string }>(`
      select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and proname in (
        'unc_dirty_loop_seeds', 'unc_dirty_loop_seed_installation', 'unc_dirty_remote_loop_seeds',
        'unc_dirty_remote_loop_seed_installation', 'unc_dirty_slack_loop_seeds'
      ) order by proname`);
    expect(routines.map(({ proname }) => proname)).toEqual([
      "unc_dirty_remote_loop_seed_installation",
      "unc_dirty_remote_loop_seeds",
      "unc_dirty_slack_loop_seeds",
    ]);
    const { rows: triggers } = await client.query<{ tgname: string }>(
      `select tgname from pg_trigger where tgname like 'task_retention_%'
        or tgname like 'a_task_retention_%'
        or (tgrelid = 'public.projects'::regclass and tgname = 'unc_loop_seed_input_changed')`,
    );
    expect(triggers).toEqual([]);
    const { rows: retentionFunctions } = await client.query(
      `select proname from pg_proc where proname like 'task_retention_%'`,
    );
    expect(retentionFunctions).toEqual([]);
    const { rows: retentionTables } = await client.query(
      `select tablename from pg_tables where schemaname = 'public' and tablename like 'task_retention_%'`,
    );
    expect(retentionTables).toEqual([{ tablename: "task_retention_blocked_witnesses" }]);
    const { rows: keptIndexes } = await client.query<{ relname: string; valid: boolean }>(`
      select c.relname, i.indisvalid as valid from pg_class c join pg_index i on i.indexrelid=c.oid
       where c.relname in ('integration_inbox_deliveries_hold_expiry_idx','task_input_mailbox_repair_idx')
       order by c.relname`);
    expect(keptIndexes).toEqual([
      { relname: "integration_inbox_deliveries_hold_expiry_idx", valid: true },
      { relname: "task_input_mailbox_repair_idx", valid: true },
    ]);
  }

  async function applyBeforeAgentRemovalBackfill() {
    const prefix = join(directory, database);
    await mkdir(prefix);
    const index = migrations.findIndex((name) => name.endsWith("_backfill_agent_data_removals"));
    expect(index).toBeGreaterThan(0);
    for (const name of migrations.slice(0, index)) {
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    }
    await migrate(drizzle({ client }), { migrationsFolder: prefix });
    return drizzle({ client: appPool, relations: appRelations });
  }

  it.each(["project", "runtime", "neither"] as const)(
    "reports %s provider storage settings only on the migration run and never prints values",
    async (which) => {
      const db = await applyBeforeAgentRemovalBackfill();
      const f = await scaffoldTask(db, { repository: false, withWorker: false });
      const runtimeId = "provider-storage-runtime";
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: f.accountId,
        name: "Synthetic runtime",
        apiKeyHash: "fixture-hash",
        status: "disconnected",
      });
      const value = "synthetic-provider-storage-value";
      if (which === "project") {
        await db
          .update(projects)
          .set({
            harnessSettings: {
              version: 1,
              opencode: {
                env: {
                  OPENCODE_DB: value,
                  OPENCODE_DISABLE_CHANNEL_DB: value,
                  XDG_DATA_HOME: value,
                  UNRELATED_PROJECT_ENV: value,
                },
              },
              codex: { native: { sqlite_home: value } },
            },
          })
          .where(eq(projects.id, f.projectId));
      }
      if (which === "runtime") {
        for (const name of [...PROVIDER_HOME_ENV_NAMES, "UNRELATED_RUNTIME_ENV"]) {
          await seedSecret(db, {
            accountId: f.accountId,
            scope: "runtime",
            scopeId: runtimeId,
            name,
            plaintext: value,
          });
        }
      }
      const expected =
        which === "project"
          ? ["OPENCODE_DB", "OPENCODE_DISABLE_CHANNEL_DB", "XDG_DATA_HOME", "sqlite_home"].map(
              (name) => `Provider storage setting: project "${f.projectId}": ${name}`,
            )
          : which === "runtime"
            ? [...PROVIDER_HOME_ENV_NAMES]
                .sort()
                .map((name) => `Provider storage setting: runtime "${runtimeId}": ${name}`)
            : [];
      const first = await cli().done;
      expect(first.code, first.output).toBe(0);
      expect(
        first.stdout
          .split("\n")
          .filter((line) => line.startsWith("Provider storage setting: "))
          .sort(),
      ).toEqual(expected.sort());
      expect(first.output).not.toContain(value);
      expect(first.output).not.toContain("UNRELATED_");
      const second = await cli().done;
      expect(second.code, second.output).toBe(0);
      expect(second.output).not.toContain("Provider storage setting:");
    },
    90_000,
  );

  it("backfills only outstanding legacy agent removal debt in a populated database", async () => {
    const db = await applyBeforeAgentRemovalBackfill();
    const open = await scaffoldTask(db, { repository: false, taskStatus: "running" });
    const runtimeId = "cleanup-runtime";
    const secondRuntime = "other-runtime";
    await db.insert(runtimes).values(
      [runtimeId, secondRuntime].map((id) => ({
        id,
        accountId: open.accountId,
        name: id,
        apiKeyHash: id,
        status: "disconnected" as const,
      })),
    );
    const task = (taskStatus: "completed" | "cancelled" | "failed") =>
      scaffoldTask(db, {
        repository: false,
        accountId: open.accountId,
        userId: open.userId,
        withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
        withoutCheckout: true,
        taskStatus,
      });
    const goal = await task("completed");
    const abandoned = await task("cancelled");
    const exactFailure = await task("failed");
    const unrelatedFailure = await task("failed");
    const archivedFailure = await task("failed");
    const expired = await task("completed");
    const expiredWithReceipts = await task("completed");
    const old = new Date("2025-01-01T00:00:00Z");
    const newer = new Date("2025-01-02T00:00:00Z");
    const later = new Date("2025-01-03T00:00:00Z");

    async function closeFact(
      taskId: string,
      type: "TaskFailed" | "TaskCompleted",
      isExpiry = false,
    ) {
      const result = await client.query<{ id: string; cycle: number }>(
        `SELECT e.id, s.cycle FROM task_states s
         JOIN events e ON e.id = s.last_lifecycle_event_id AND e.event_type = $2
         WHERE s.task_id = $1`,
        [taskId, type],
      );
      const close = result.rows[0];
      if (!close) throw new Error("Missing task closure fact");
      if (isExpiry)
        await client.query("UPDATE events SET dedupe_key = $2 WHERE id = $1", [
          close.id,
          `task-lifecycle-command:retention:${taskId}:episode`,
        ]);
      return { originKey: `lifecycle:${close.id}`, originCycle: close.cycle };
    }

    const goalClose = await closeFact(goal.taskId, "TaskCompleted");
    const failedClose = await closeFact(exactFailure.taskId, "TaskFailed");
    const expiry = await closeFact(expired.taskId, "TaskCompleted", true);
    const settledExpiry = await closeFact(expiredWithReceipts.taskId, "TaskCompleted", true);
    await client.query("UPDATE tasks SET kind = 'goal' WHERE id = $1", [goal.taskId]);
    await client.query("UPDATE tasks SET error_archived_at = $2 WHERE id = $1", [
      archivedFailure.taskId,
      newer,
    ]);
    const { rows: goalTail } = await client.query<{ id: number }>(
      `INSERT INTO agents(task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name)
       SELECT $1, $2, $3, 'unknown', '{"type":"claude","model":"opus"}','', '', 'worker_'||n
       FROM generate_series(1,300) n RETURNING id`,
      [goal.taskId, runtimeId, goal.workerRoleId],
    );

    const workerId = (fixture: typeof open) => {
      if (!fixture.worker) throw new Error("Missing worker");
      return fixture.worker.id;
    };
    const effect = (
      id: string,
      effectKind: string,
      target: string,
      payload: object,
      extra: Partial<typeof taskEffects.$inferInsert> = {},
    ) =>
      ({
        id,
        taskId: open.taskId,
        effectKind,
        target,
        payload,
        originCycle: 1,
        createdAt: old,
        ...extra,
      }) as typeof taskEffects.$inferInsert;
    const cleanup = (
      id: string,
      agentId: number,
      extra: Partial<typeof taskEffects.$inferInsert> = {},
      payload: object = {},
    ) =>
      effect(
        id,
        "worktree_cleanup",
        String(agentId),
        {
          worktreePath: "/checkout",
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: "old-launch",
          ...payload,
        },
        extra,
      );
    const owner = (agentId: number) => ({
      agentId,
      repoUrl: null,
      spawnIncarnationId: "old-launch",
      executionGeneration: 1,
      worktreePath: "/checkout",
    });
    const session = (
      id: string,
      parent: string,
      ids: readonly number[],
      extra: Partial<typeof taskEffects.$inferInsert> = {},
    ) =>
      effect(
        id,
        "agent_session_purge",
        runtimeId,
        {
          parentEffectId: parent,
          cycle: extra.originCycle ?? 1,
          runtimeId,
          sessions: ids.map(owner),
        },
        { originKey: `task_data_purge:${parent}:${runtimeId}`, ...extra },
      );
    const parent = (
      id: string,
      ids: readonly number[],
      extra: Partial<typeof taskEffects.$inferInsert> = {},
    ) => {
      const taskId = extra.taskId ?? open.taskId;
      return effect(
        id,
        "task_data_purge",
        taskId,
        {
          deleteAllUploads: true,
          sessionOwners: ids.map((agentId) => ({ ...owner(agentId), runtimeId })),
        },
        extra,
      );
    };
    const invalidation = (
      id: string,
      agentId: number,
      extra: Partial<typeof taskEffects.$inferInsert> = {},
    ) =>
      effect(
        id,
        "runtime_stop",
        String(agentId),
        {
          reason: "execution scope invalidated",
          executionInvalidationCleanup: {
            supersedingExecutionGeneration: 2,
            worktreePath: "/checkout",
            purgeSession: true,
            repoUrl: null,
          },
        },
        {
          runtimeId,
          agentId: String(agentId),
          executionGeneration: 1,
          spawnIncarnationId: "old-launch",
          ...extra,
        },
      );
    const withOldLaunch = {
      runtimeId,
      executionGeneration: 1,
      turnIncarnationId: "old-launch",
      lastSpawnAt: old,
    };
    const exactFailureWorker = workerId(exactFailure);
    const unrelatedFailureWorker = workerId(unrelatedFailure);
    const expiredWorker = workerId(expired);
    const settledWorker = workerId(expiredWithReceipts);
    await db.update(agents).set(withOldLaunch).where(sql`${agents.id} IN (
      ${exactFailureWorker}, ${unrelatedFailureWorker}, ${expiredWorker}, ${settledWorker})`);
    await db
      .update(agents)
      .set({ ...withOldLaunch, turnIncarnationId: "new-launch", lastSpawnAt: later })
      .where(eq(agents.id, open.coordinator.id));
    await db
      .update(agents)
      .set({
        ...withOldLaunch,
        runtimeId: secondRuntime,
        errorType: "execution_repo_invalidated",
        intentionalStopAt: newer,
        executionGeneration: 2,
      })
      .where(eq(agents.id, workerId(open)));
    await db
      .update(agents)
      .set({ stopReason: "fork_setup_failed", intentionalStopAt: newer })
      .where(eq(agents.id, abandoned.coordinator.id));
    await db
      .update(agents)
      .set({ executionRepo: { kind: "scratch", projectId: goal.projectId, readOnly: false } })
      .where(eq(agents.id, goal.coordinator.id));

    const orphan = {
      checkout: 2001,
      merged: 2002,
      completed: 2003,
      onlyKept: 2004,
      completedKept: 2005,
      sessionPending: 2006,
      parentSucceeded: 2007,
      sessionSettled: 2008,
      parentPending: 2009,
      invalidPending: 2010,
      invalidAmbiguous: 2011,
      runtimeGone: 2012,
      invalidDead: 2013,
      full: 2014,
      changedRun: 2015,
      invalidSucceeded: 2016,
      incompletePayload: 2017,
    };
    await db.insert(taskEffects).values([
      cleanup("checkout", orphan.checkout),
      cleanup("merge-with-purge", orphan.merged),
      cleanup("checkout-settled", orphan.completed, { state: "succeeded", createdAt: newer }),
      cleanup("checkout-duplicate", orphan.completed),
      cleanup("keep", orphan.onlyKept, {}, { keepWorktree: true }),
      cleanup(
        "keep-succeeded",
        orphan.completedKept,
        { state: "succeeded", createdAt: newer },
        { keepWorktree: true },
      ),
      cleanup("still-needed", orphan.completedKept),
      cleanup("runtime-deleted", orphan.runtimeGone, {}, { runtimeId: "deleted" }),
      cleanup("legacy-full", orphan.full, {}, { purgeSessions: true }),
      cleanup("same-run-checkout-done", orphan.full, { state: "succeeded" }),
      cleanup(
        "prior-run-checkout-done",
        orphan.changedRun,
        { state: "succeeded" },
        { spawnIncarnationId: "older-launch" },
      ),
      cleanup("current-run-checkout-due", orphan.changedRun),
      cleanup("new-incarnation", open.coordinator.id),
      cleanup(
        "invalid-generation",
        orphan.incompletePayload,
        {},
        { executionGeneration: 2147483648 },
      ),
      effect("malformed-large-target", "worktree_cleanup", "922337203685477580812", { runtimeId }),
      session("old-child-pending", "missing-parent", [orphan.sessionPending]),
      parent(
        "old-parent-completed",
        [orphan.sessionSettled, orphan.parentSucceeded, orphan.merged],
        { state: "succeeded", createdAt: newer },
      ),
      session("old-child-completed", "old-parent-completed", [orphan.sessionSettled], {
        state: "succeeded",
        createdAt: later,
      }),
      parent("old-parent-pending-uploads", [orphan.parentPending]),
      effect("malformed-purge-list", "task_data_purge", open.taskId, {
        sessionOwners: "unexpected",
      }),
      invalidation("invalid-pending", orphan.invalidPending),
      invalidation("invalid-ambiguous", orphan.invalidAmbiguous, { state: "ambiguous" }),
      invalidation("invalid-dead", orphan.invalidDead, { state: "dead" }),
      invalidation("invalid-succeeded", orphan.invalidSucceeded, { state: "succeeded" }),
      invalidation("invalid-previous-runtime", workerId(open)),
      invalidation("replaced-invalidation", open.coordinator.id, { state: "ambiguous" }),
      effect(
        "ordinary-stop",
        "runtime_stop",
        String(open.coordinator.id),
        { reason: "user stop" },
        {
          runtimeId,
          agentId: String(open.coordinator.id),
          executionGeneration: 1,
          spawnIncarnationId: "new-launch",
        },
      ),
      cleanup("exact-failed-close", exactFailureWorker, {
        taskId: exactFailure.taskId,
        ...failedClose,
      }),
      cleanup("wrong-failed-close", unrelatedFailureWorker, { taskId: unrelatedFailure.taskId }),
      effect(
        "goal-continuation",
        "db_repair",
        goal.taskId,
        { repairKey: `terminal_teardown_backfill:${goal.taskId}` },
        { taskId: goal.taskId, ...goalClose },
      ),
      effect(
        "kept-scratch",
        "runtime_stop",
        String(goal.coordinator.id),
        {
          reason: "successful Other scratch retention",
          workspaceRetention: { worktreePath: "/scratch" },
        },
        {
          taskId: goal.taskId,
          ...goalClose,
          runtimeId,
          agentId: String(goal.coordinator.id),
          executionGeneration: 0,
        },
      ),
      session("expired-session-only", "expiry-parent", [expiredWorker], {
        state: "succeeded",
        originCycle: expiry.originCycle,
        taskId: expired.taskId,
        createdAt: later,
      }),
      cleanup("expired-checkout-complete", settledWorker, {
        taskId: expiredWithReceipts.taskId,
        ...settledExpiry,
        state: "succeeded",
        createdAt: later,
      }),
      session("expired-session-complete", "settled-expiry-parent", [settledWorker], {
        state: "succeeded",
        originCycle: settledExpiry.originCycle,
        taskId: expiredWithReceipts.taskId,
        createdAt: later,
      }),
    ]);
    // Historical spawn proves a relaunch on the old runtime even after the
    // current agent row has moved to another runtime.
    await client.query(
      `INSERT INTO events(id, task_id, agent_id, event_type, source, payload, created_at)
      VALUES ($1, $2, $3, 'AgentLifecycleSpawned', 'runtime', $4, $5)`,
      [
        ulid(),
        open.taskId,
        open.coordinator.id,
        {
          type: "AgentLifecycleSpawned",
          runtimeId: secondRuntime,
          spawnIncarnationId: "later-launch",
          executionGeneration: 1,
        },
        later,
      ],
    );
    await db
      .insert(taskEffects)
      .values(
        cleanup("historical-relaunch", open.coordinator.id, {}, { runtimeId: secondRuntime }),
      );

    await client.query(
      `INSERT INTO task_effects(id, task_id, effect_kind, target, state, origin_cycle)
      SELECT 'other-effect-'||n, $1, 'db_repair', n::text, 'succeeded', 1 FROM generate_series(1,50000) n`,
      [open.taskId],
    );
    await client.query("ANALYZE task_effects");
    const parentBefore = (
      await client.query("SELECT * FROM task_effects WHERE id = 'old-parent-pending-uploads'")
    ).rows;
    const run = await cli().done;
    expect(run.code, run.output).toBe(0);
    expect(run.output).toContain("3 unrecognized legacy owner records skipped");
    const removals = await client.query<{
      agent_id: number;
      runtime_id: string;
      scope: string;
      created_at: Date;
    }>(
      "SELECT agent_id, runtime_id, scope, created_at FROM agent_data_removals ORDER BY agent_id, runtime_id",
    );
    const debts = new Map(removals.rows.map((r) => [`${r.runtime_id}:${r.agent_id}`, r.scope]));
    const expected = new Map<number, string>([
      [orphan.checkout, "checkout"],
      [orphan.merged, "agent"],
      [orphan.completedKept, "checkout"],
      [orphan.sessionPending, "agent"],
      [orphan.parentSucceeded, "agent"],
      [orphan.parentPending, "agent"],
      [orphan.invalidPending, "agent"],
      [orphan.invalidAmbiguous, "agent"],
      [orphan.invalidDead, "agent"],
      [orphan.full, "agent"],
      [orphan.changedRun, "checkout"],
      [workerId(open), "agent"],
      [workerId(goal), "checkout"],
      [abandoned.coordinator.id, "agent"],
      [workerId(abandoned), "checkout"],
      [exactFailureWorker, "checkout"],
      [archivedFailure.coordinator.id, "checkout"],
      [workerId(archivedFailure), "checkout"],
      [expired.coordinator.id, "agent"],
      [expiredWorker, "agent"],
      [expiredWithReceipts.coordinator.id, "agent"],
      ...goalTail.map(({ id }): [number, string] => [id, "checkout"]),
    ]);
    expect(debts).toEqual(
      new Map([
        ...[...expected].map(([id, scope]): [string, string] => [`${runtimeId}:${id}`, scope]),
        [`${secondRuntime}:${workerId(open)}`, "agent"],
      ]),
    );
    expect(removals.rows.find(({ agent_id }) => agent_id === orphan.merged)?.created_at).toEqual(
      old,
    );
    expect(
      (await client.query("SELECT * FROM task_effects WHERE id = 'old-parent-pending-uploads'"))
        .rows,
    ).toEqual(parentBefore);
    expect(
      (
        await client.query(`SELECT id FROM task_effects WHERE effect_kind = 'runtime_stop'
      OR effect_kind IN ('worktree_cleanup','agent_session_purge') ORDER BY id`)
      ).rows,
    ).toEqual(["invalid-succeeded", "kept-scratch", "ordinary-stop"].map((id) => ({ id })));
    const rerun = await cli().done;
    expect(rerun.code, rerun.output).toBe(0);
    expect(rerun.output).not.toContain("unrecognized legacy owner records");
    expect(
      (
        await client.query(
          "SELECT agent_id, runtime_id, scope, created_at FROM agent_data_removals ORDER BY agent_id, runtime_id",
        )
      ).rows,
    ).toEqual(removals.rows);
  }, 120_000);

  async function publishedPrefix(tip: "common" | "dev" = "dev") {
    const prefix = join(directory, database);
    await mkdir(prefix);
    const draftIndex = migrations.findIndex((name) => name.endsWith("_git_pat"));
    expect(draftIndex).toBeGreaterThan(0);
    expect(migrations.slice(draftIndex - 2, draftIndex)).toEqual([
      "20261215134903_task_retention_point_guard_locks",
      "20261219132528_artifact_seq_not_null",
    ]);
    const prefixNames = migrations.slice(0, tip === "dev" ? draftIndex : draftIndex - 1);
    for (const name of prefixNames) {
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    }
    await migrate(drizzle({ client }), { migrationsFolder: prefix });
    const prefixLedger = await journal();
    expect(prefixLedger.map(({ name }) => name)).toEqual(prefixNames);

    return { prefixLedger, draftIndex };
  }

  it.each(["common", "dev"] as const)(
    "copies the %s published prefix once with artifact refs, frozen pins, routing and hook demand",
    rehearsePublishedUpgrade,
    180_000,
  );

  async function rehearsePublishedUpgrade(tip: "common" | "dev") {
    const { prefixLedger } = await publishedPrefix(tip);
    const repoUrl = "https://github.com/team/legacy";
    const column = "webhook_secret_ciphertext";
    const secret = encryptAppSecret({ table: "projects", rowId: "legacy", column }, "hook-secret");
    const automation = {
      provider: "github",
      connectionKey: "pat:legacy",
      host: "github.com",
      repositoryId: "42",
      runtimeId: null,
      implementWorkflowId: "work",
      converseWorkflowId: "chat",
      runAsUserId: "author",
    };
    await client.query(`
      insert into accounts(id,slug,created_at) values ('account','account',now());
      insert into users(id,name,email) values ('author','Author','author@example.org');
      insert into projects(id,slug,account_id,repo_url,default_branch,git_provider,forge_repo_id)
        select name,name,'account','https://github.com/team/'||name,'develop','github',repo
        from (values ('legacy','42'),('selected','43'),('global','44'),('ordinary','45')) p(name,repo);
      insert into tasks(id,project_id,slug,number,title,content,created_by,execution_policy,delivery_code,base_branch)
        values ('current','legacy','current',1,'current','','author','{}','required','stable'),
               ('historical','legacy','historical',2,'historical','','author','{}','required','release');
      insert into project_artifact_serials(project_id,value) values ('legacy',7);
      insert into artifacts(id,task_id,project_id,seq,type,ref_data)
        values ('prior','current','legacy',7,'commit','{}');
      insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,head_sha)
        select id,id,'legacy','runtime',99,'https://github.com/team/'||repo,'github',repo_id,'main','work','manual',60,now(),now(),'succeeded',repeat('a',40)
        from (values ('current','legacy','42'),('historical','old','41')) p(id,repo,repo_id);
      insert into account_integrations(id,account_id,provider,display_name,external_id,access_mode,config,coverage)
        select name,'account','github_app',name,installation,mode::integration_access_mode,
          '{"targetLogin":"team","targetType":"Organization","repositorySelection":"selected","boundByUserId":"author"}',repos::jsonb
        from (values ('all-app','1','all_projects','[{"repoId":"44","key":"team/global"}]'),
                     ('selected-app','2','selected_projects','[{"repoId":"43","key":"team/renamed"},{"repoId":"45","key":"team/ordinary"}]'))
          a(name,installation,mode,repos);
      insert into account_integration_projects(account_id,project_id,account_integration_id) values ('account','selected','selected-app');
      insert into project_branch_rules(project_id,repo_url,git_provider,branch,requires_signed_commits,checked_at)
        select id,repo_url,'github',default_branch,true,now() from projects where id='selected';
      insert into project_webhook_reconciles(project_id,due_at,retry_attempts,retry_last_error)
        select id,'2025-01-01Z',2,'ordinary' from projects;
      insert into project_hook_reconciles(project_id,due_at,demand_generation,retry_attempts,retry_last_error)
        select id,'2025-01-02Z',4,3,'app' from projects;
      insert into webhook_deliveries(id,scope,project_id,delivery_id,event,body_sha256,status,completed_at)
        values ('archive','project','legacy','old','push',repeat('1',64),'done',now());
    `);
    await client.query(
      `update projects set git_token_login='alice',git_token_email='alice@example.org',
      webhook_id='27',webhook_secret_ciphertext=$1,webhook_events_version=2,webhook_cutover_integration_id='gone',
      forge_automation=$2,forge_automation_epoch='epoch' where id='legacy'`,
      [secret, automation],
    );
    const db = drizzle({ client: appPool, relations: appRelations });
    // Restore and waiting both retain App demand, so check the choice before moving the slot.
    const cutoverMode = () =>
      db.transaction(async (tx) => {
        const [project] = await tx
          .select()
          .from(conversionProjects)
          .where(eq(conversionProjects.id, "legacy"));
        if (!project) throw Error("Missing cutover project");
        return conversionHookMode(tx, project);
      });
    expect(await cutoverMode()).toBe("waiting");
    await provisionTestAccountKeys(db, "account");
    const {
      envelope: { kid, enc, ct },
    } = await sealTestSecret(db, "account", "test-project-token");
    await client.query(
      `insert into secrets(id,account_id,scope,scope_id,name,kid,ciphertext,bind_purpose,bind_target,bind_label,updated_at)
      values ('original','account','project','legacy','git_token',$1,$2,'git-token','https://github.com','','2025-01-01T00:00:00.123456Z')`,
      [kid, enc + "." + ct],
    );
    expect(await cutoverMode()).toBe("restore");
    await client.query(`
      insert into integration_connection_defaults values ('account','github','pat:legacy','legacy');
      insert into integration_loop_seed_states(project_id,provider,connection_key,schema_version) values ('legacy','github','pat:legacy',7);
    `);
    const receipts = async () =>
      (
        await client.query<{ receipt: object }>(
          "select to_jsonb(d)-'remote_id' AS receipt from webhook_deliveries d",
        )
      ).rows;
    const history = await receipts();
    const remoteId = legacyOriginId({ accountId: "account", projectId: "legacy" });
    let ledger = prefixLedger;
    for (const pass of [1, 2]) {
      const result = await cli(
        MASTER,
        {
          NODE_ENV: "production",
          UNC_PUBLIC_URL: "https://unc.example.test",
          UNC_ACCOUNT_SUBDOMAINS: "true",
        },
        true,
      ).done;
      expect(result.code, result.output).toBe(0);
      const applied = await journal();
      expect(applied.slice(0, ledger.length)).toEqual(ledger);
      expect(applied.map((row) => row.name)).toEqual(migrations);
      if (pass === 1) ledger = applied;
      const published = migrations.slice(
        0,
        migrations.indexOf("20261219132528_artifact_seq_not_null") + 1,
      );
      expect(applied.slice(0, published.length).map(({ name, hash }) => ({ name, hash }))).toEqual(
        await Promise.all(
          published.map(async (name) => ({
            name,
            hash: createHash("sha256")
              .update(await readFile(join(MIGRATIONS, name, "migration.sql")))
              .digest("hex"),
          })),
        ),
      );
      expect(
        await resolveOwnedArtifactRef(db, "current", formatArtifactRef("legacy", 7)),
      ).toMatchObject({
        id: "prior",
        projectId: "legacy",
        seq: 7,
      });
      expect(
        (await client.query("select value from project_artifact_serials where project_id='legacy'"))
          .rows,
      ).toEqual([{ value: 7 }]);
      expect(await receipts()).toEqual(history);
      expect(
        (await client.query("select project_id from project_webhook_reconciles")).rows,
      ).toEqual([]);
      expect(
        (
          await client.query(
            "select r.project_id,b.requires_signed_commits from project_branch_rules b join project_git_remotes r on r.id=b.remote_id",
          )
        ).rows,
      ).toEqual([{ project_id: "selected", requires_signed_commits: true }]);
      expect(
        (
          await client.query(`select t.id,t.base_branch,r.repo_url,r.forge_repo_id,r.state,r.default_branch
        from tasks t join project_git_remotes r on r.id=t.remote_id order by t.id`)
        ).rows,
      ).toEqual([
        {
          id: "current",
          base_branch: "stable",
          repo_url: repoUrl,
          forge_repo_id: "42",
          state: "attached",
          default_branch: "develop",
        },
        {
          id: "historical",
          base_branch: "release",
          repo_url: "https://github.com/team/old",
          forge_repo_id: "41",
          state: "retired",
          default_branch: "main",
        },
      ]);
      const [remote] = (
        await client.query<{
          webhook_secret_ciphertext: string;
          webhook_installed_generation: string | null;
        }>("select * from project_git_remotes where id=$1", [remoteId])
      ).rows;
      expect(remote).toMatchObject({
        name: "origin",
        is_default: true,
        webhook_id: "27",
        webhook_events_version: 2,
        webhook_cutover_integration_id: "gone",
        webhook_callback_url: "https://unc.example.test/api/webhooks/legacy",
        forge_automation: automation,
        forge_automation_epoch: "epoch",
      });
      if (!remote) throw Error("Missing converted repository");
      expect(remote.webhook_installed_generation).toBeTypeOf("string");
      expect(
        decryptAppSecret(
          { table: "project_git_remotes", rowId: remoteId, column },
          remote.webhook_secret_ciphertext,
        ),
      ).toBe("hook-secret");
      await expectFinalRepositoryModel();
      expect(
        (
          await client.query(`select s.kid,s.ciphertext,s.bind_purpose,s.bind_target,s.bind_label,
        to_char(s.updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') stamp,
        i.config->'verifiedSecret' witness,i.access_mode,i.config->'owner' owner,i.coverage,g.project_id
        from secrets s join account_integrations i on i.id=s.scope_id and i.account_id=s.account_id
        join account_integration_projects g on g.account_integration_id=i.id
        where s.scope='account' and s.name='git_pat_token' and s.id='original' and i.provider='git_pat'`)
        ).rows,
      ).toEqual([
        {
          kid,
          ciphertext: enc + "." + ct,
          bind_purpose: "git-token",
          bind_target: "https://github.com",
          bind_label: "",
          stamp: "2025-01-01T00:00:00.123456Z",
          witness: { id: "original", updatedAt: "2025-01-01T00:00:00.123456Z" },
          access_mode: "selected_projects",
          owner: { login: "alice", email: "alice@example.org" },
          project_id: "legacy",
          coverage: [
            { repoUrl, repoUrlKey: "github.com/team/legacy", forgeRepoId: "42", verifiedAt: null },
          ],
        },
      ]);
      expect(
        (await client.query("select connection_key from integration_connection_defaults")).rows,
      ).toEqual([
        {
          connection_key: JSON.stringify([
            "forge-repository-default-v1",
            "pat:legacy",
            "https://github.com",
            "42",
          ]),
        },
      ]);
      expect(
        (
          await client.query(
            "select connection_key,schema_version from integration_loop_seed_states",
          )
        ).rows,
      ).toEqual([
        {
          connection_key: JSON.stringify(["forge-remote-seed-v1", "pat:legacy", remoteId]),
          schema_version: 7,
        },
      ]);
      expect(
        (
          await client.query(`select project_id,due_at,demand_generation::int,retry_attempts,retry_last_error
        from project_hook_reconciles where remote_id is not null order by project_id`)
        ).rows,
      ).toEqual(
        ["global", "legacy", "ordinary", "selected"].map((project_id) => ({
          project_id,
          demand_generation: 5,
          ...(project_id === "ordinary"
            ? { due_at: new Date("2025-01-01Z"), retry_attempts: 2, retry_last_error: "ordinary" }
            : { due_at: new Date("2025-01-02Z"), retry_attempts: 3, retry_last_error: "app" }),
        })),
      );
    }
    // The trigger lanes on real migrated DDL reach only selected recipients.
    const remoteSeed = {
      project_id: "legacy",
      provider: "github",
      connection_key: JSON.stringify(["forge-remote-seed-v1", "pat:legacy", remoteId]),
    };
    const slackSeed = { project_id: "legacy", provider: "slack", connection_key: "slack-team" };
    const demand = async (expected: object[]) => {
      const { rows } = await client.query(
        "select project_id, provider, connection_key from integration_loop_seed_demands order by provider, project_id, connection_key",
      );
      expect(rows).toEqual(expected);
      await client.query("delete from integration_loop_seed_demands");
    };
    await client.query("delete from integration_loop_seed_demands");
    await client.query(`
      insert into roles(id,project_id,name,description,system_prompt,agent) values ('coord','legacy','coord','','','{}');
      insert into workflows(id,project_id,name,coordinator_role_id) values ('work','legacy','Work','coord');
    `);
    await demand([remoteSeed]);
    await client.query(`
      insert into account_integrations(id,account_id,provider,display_name)
        values ('slack-team','account','slack','Slack');
      insert into project_integrations(id,account_id,project_id,account_integration_id,workflow_id,created_by)
        values ('slack-binding','account','legacy','slack-team','work','author');
    `);
    await demand([slackSeed]);
    await client.query("update workflows set name='Updated' where id='work'");
    await demand([remoteSeed, slackSeed]);
    await client.query("update projects set nudge_on_merge_conflict=false where id='legacy'");
    await demand([]);
    await client.query(
      "update project_git_remotes set forge_automation_epoch='new-epoch' where id=$1",
      [remoteId],
    );
    await demand([remoteSeed]);
    await client.query(`
      insert into account_integrations(id,account_id,provider,display_name,external_id,config,coverage)
        values ('fresh-app','account','github_app','New App','99',
          '{"targetLogin":"team","targetType":"Organization","repositorySelection":"selected","boundByUserId":"author"}',
          '[{"repoId":"42","fullName":"Team/Legacy","key":"team/legacy"}]');
    `);
    await demand([remoteSeed]);
    await client.query(
      "update account_integrations set updated_at=clock_timestamp(), display_name='Renamed' where id='fresh-app'",
    );
    await demand([]);
    await client.query(
      "update account_integrations set disabled_at=now(), disabled_reason='uninstalled' where id='fresh-app'",
    );
    await demand([remoteSeed]);
    await client.query(
      "delete from account_integration_projects where project_id='legacy' and account_integration_id=(select scope_id from secrets where id='original')",
    );
    await demand([remoteSeed]);
    expect(await allocateProjectArtifactSerial(db, "current")).toEqual({
      projectId: "legacy",
      seq: 8,
    });
  }

  it.each([
    "empty",
    "populated",
    "unproved-project",
    "unproved-account",
    "unproved-page-project",
    "unproved-page-account",
  ] as const)(
    "upgrades the %s dev tip offline and reruns unchanged",
    async (fixture) => {
      const { prefixLedger, draftIndex } = await publishedPrefix();
      const repoUrl = fixture.includes("page")
        ? "https://github.com/team/legacy/tree/main"
        : "https://github.com/team/legacy";
      if (fixture.startsWith("unproved")) {
        await client.query(
          "insert into accounts(id,slug,created_at) values ('account','account',now())",
        );
        const secret = encryptAppSecret(
          { table: "projects", rowId: "legacy", column: "webhook_secret_ciphertext" },
          "secret",
        );
        await client.query(
          `insert into projects(id,slug,account_id,repo_url,default_branch,git_provider,webhook_id,webhook_secret_ciphertext)
          values('legacy','legacy','account',$1,'main','github','27',$2)`,
          [repoUrl, secret],
        );
      }
      if (fixture === "populated") {
        await client.query(`
        INSERT INTO accounts (id, slug, created_at) VALUES ('account', 'account', now());
        INSERT INTO projects (id, slug, account_id) VALUES
          ('legacy', 'legacy', 'account'), ('no-git', 'no-git', 'account');
      `);
        await client.query(
          `UPDATE projects SET repo_url=$1, default_branch='main', git_provider='github',
          forge_repo_id='42' WHERE id='legacy'`,
          [repoUrl],
        );
        await client.query(`
          insert into users(id,name,email)values('author','Author','author@example.org');
          insert into tasks(id,project_id,slug,number,title,content,created_by,execution_policy,delivery_code)
          select task,'legacy',task,n,task,'','author','{}','required' from (values('inherited',1),('conflicting',2),('before',3),('push-only',4),('reset',5)) t(task,n);
          insert into roles(id,project_id,name,description,system_prompt,agent) values('coord','legacy','Coordinator','','','{}');
          insert into agents(task_id,role_id,wire_name,worktree_path,branch_name,state,agent_config,execution_generation,execution_project_id,execution_repo)
          select id,'coord','coordinator','/work','work','unknown','{}',case when id='reset' then 1 else 0 end,'legacy',
            '{"kind":"git","readOnly":false,"projectId":"legacy","repoUrl":"https://github.com/team/legacy","defaultBranch":"main","gitProvider":"github"}'
          from tasks where id in ('inherited','before','reset','conflicting');
          insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,head_sha)
          select push,task,'legacy','runtime',coalesce(a.id,99),'https://github.com/team/legacy','github',case when push='new' then '43' else '42' end,base,'work','manual',60,now(),now(),'succeeded',repeat('a',40)
          from (values ('saved','inherited','main'),('missing','push-only','main'),('later','reset','main'),('old','conflicting','main'),('new','conflicting','main')) t(push,task,base) left join agents a on a.task_id=t.task;
          insert into runtimes(id,account_id,name,api_key_hash,status) values('runtime','account','runtime','fixture','offline');
          update agents set runtime_id='runtime',turn_incarnation_id=gen_random_uuid(),worktree_path='/data/worktrees/team-legacy/'||id where task_id in ('inherited','before');
          update tasks set runtime_id='runtime' where id in ('inherited','before');
          insert into events(id,task_id,event_type,source,payload,lifecycle_subject_kind,lifecycle_task_id)
            values(repeat('0',26),'inherited','task_created','system','{}','task','inherited'),
                  (repeat('1',26),'before','task_created','system','{}','task','before');
          insert into task_states(task_id,lifecycle_version,cycle,phase,plan_gate,assess_mode,phase_changed_at,last_lifecycle_event_id,last_lifecycle_subject_kind)
            values('inherited',1,1,'execute','none','none',now(),repeat('0',26),'task'),
                  ('before',1,1,'execute','none','none',now(),repeat('1',26),'task');
          insert into task_effects(id,task_id,effect_kind,target,origin_cycle,payload)
            values('push-effect','inherited','git_push','saved',1,'{"autoRetry":1,"retryOf":"saved","pushId":"${retryPushId("push-effect", 1)}"}');
          update git_push_requests set origin='auto',owner_effect_id='push-effect',state='failed',head_sha=null,error_class='transient',send_attempts=1 where id='saved';
          update projects set default_branch='develop' where id='legacy';
          insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,head_sha)
          select 'after-edit',a.task_id,p.id,'runtime',a.id,p.repo_url,p.git_provider,p.forge_repo_id,p.default_branch,'work','manual',60,now(),now(),'succeeded',repeat('a',40)
          from agents a join projects p on p.id=a.execution_project_id where a.task_id='before';
          insert into task_effects(id,task_id,effect_kind,target,origin_cycle,payload,state)
            values('completed','before','git_push','after-edit',1,'{"pushId":"after-edit"}','succeeded'),
                  ('subsequent','before','git_push','failed-check',1,'{"pushId":"failed-check"}','succeeded');
          update git_push_requests set owner_effect_id='completed',send_attempts=1 where id='after-edit';
          insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,send_attempts,owner_effect_id,created_at)
          select 'failed-check',task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at + interval '2 seconds',completed_at + interval '2 seconds','failed',1,'subsequent',created_at + interval '1 second'
          from git_push_requests where id='after-edit';
        `);
        await client.query(
          `
          insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,head_sha,send_attempts,owner_effect_id)
          select $1,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,60,now(),now(),'succeeded',repeat('b',40),1,owner_effect_id
          from git_push_requests where id='saved'`,
          [retryPushId("push-effect", 1)],
        );
        const db = drizzle({ client: appPool, relations: appRelations });
        await provisionTestAccountKeys(db, "account");
        const { envelope } = await sealTestSecret(db, "account", "test-project-token");
        const { kid, enc, ct } = envelope;
        await client.query(
          `
          update git_push_requests set dispatch_instance_id='original-runtime', command=jsonb_build_object(
            'type','GitPush','pushId',id,'agentId',coordinator_agent_id::text,'repoUrl',repo_url,
            'branch',branch,'prePushHookTimeoutSecs',timeout_seconds,'gitToken',$1::jsonb,
            'authScheme','github_token','credentialExpiresAt',null)
          where id in ($2,'after-edit','failed-check')`,
          [JSON.stringify(envelope), retryPushId("push-effect", 1)],
        );
        await client.query(
          "insert into secrets(id,account_id,scope,scope_id,name,kid,ciphertext,bind_purpose,bind_target,bind_label) values ('original','account','project','legacy','git_token',$1,$2,'git-token','https://github.com','')",
          [kid, enc + "." + ct],
        );
        await client.query(
          `insert into project_webhook_reconciles(project_id,due_at,claim_token,claim_until,retry_attempts,retry_last_error)
           values('legacy',now(),'ordinary','2030-01-02Z',2,'ordinary error'),('no-git',now(),null,null,1,'unmapped');
           insert into project_hook_reconciles(project_id,due_at,claim_token,claim_until,demand_generation)
           values('legacy',now(),'incidental','2030-01-03Z',4)`,
        );
      }
      const ordinaryJobs = async () =>
        (
          await client.query<{ project_id: string; retry_last_error: string | null }>(
            "select project_id,retry_last_error from project_webhook_reconciles order by project_id",
          )
        ).rows;
      const state = async () => ({
        ordinary: await ordinaryJobs(),
        mapped: (
          await client.query(
            "select remote_id,demand_generation::int,claim_token,claim_until,retry_attempts,retry_last_error from project_hook_reconciles where remote_id is not null",
          )
        ).rows,
        receipts: (
          await client.query(
            "SELECT key,value FROM instance_settings WHERE key LIKE 'git_%' ORDER BY key",
          )
        ).rows,
        remotes: (
          await client.query(
            "SELECT id,project_id,repo_url,forge_repo_id,state FROM project_git_remotes ORDER BY id",
          )
        ).rows,
      });
      const migrateDefault = () =>
        cli(
          MASTER,
          {
            NODE_ENV: "production",
            UNC_PUBLIC_URL: "https://unc.example.test",
            UNC_ACCOUNT_SUBDOMAINS: "true",
          },
          true,
        ).done;
      const owner = { accountId: "account", projectId: "legacy" };
      const ref = { ...owner, remoteId: legacyOriginId(owner) };
      const db = drizzle({ client: appPool, relations: appRelations });
      const original = async () =>
        (
          await client.query<Record<string, string>>(
            "select ciphertext,kid,bind_purpose,bind_label,bind_target,updated_at::text from secrets where id='original'",
          )
        ).rows;
      const before = await original();
      const receipts = async () =>
        (
          await client.query<{ to_jsonb: object }>(
            "select to_jsonb(d)-'remote_id' from webhook_deliveries d order by id",
          )
        ).rows;
      if (fixture === "populated") {
        await client.query(`
          insert into project_branch_rules(project_id,repo_url,git_provider,branch,requires_signed_commits,checked_at)
           values('legacy','https://github.com/team/legacy','github','stable',true,'2025-01-01Z'),('legacy','https://github.com/team/legacy','github','topic/off',false,'2025-01-02Z');
          insert into webhook_deliveries(id,scope,project_id,delivery_id,event,body_sha256,status,claim_token,lease_until,completed_at)
           values ('inflight','project','legacy','new','push',repeat('0',64),'claimed','expired',now(),null),
                  ('archive','app',null,'old','push',repeat('1',64),'done',null,null,now());
        `);
        expect((await migrateDefault()).code).not.toBe(0);
        const prefix = await journal();
        expect(prefix.map(({ name }) => name)).toEqual(migrations.slice(0, draftIndex + 2));
        await client.query("update webhook_deliveries set status='failed' where id='inflight'");
        expect((await migrateDefault()).code).not.toBe(0);
        await client.query(`
          update webhook_deliveries set retry_gave_up_at=now() where id='inflight';
          insert into secrets(id,account_id,scope,scope_id,name,kid,ciphertext,bind_purpose,bind_target,bind_label)
           select 'other-token','account','account','other','git_pat_token',kid,ciphertext,bind_purpose,bind_target,bind_label from secrets where id='original';
          insert into account_integrations(id,account_id,provider,display_name,access_mode,config,coverage)
           select 'other','account','git_pat','Existing','selected_projects',
            jsonb_build_object('provider','github','origin','https://github.com','owner',jsonb_build_object('login','existing','email',null),
              'verifiedSecret',jsonb_build_object('id',id,'updatedAt',to_char(updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
              'expiresAt',null,'refreshSeq',0),
            '[{"repoUrl":"https://github.com/team/legacy","repoUrlKey":"github.com/team/legacy","forgeRepoId":"42","verifiedAt":"2026-01-01T00:00:00.000Z"}]'
           from secrets where id='other-token';
          insert into account_integration_projects(account_id,project_id,account_integration_id) values ('account','legacy','other');
          create function interrupt_move() returns trigger language plpgsql as $$begin raise exception 'interrupt conversion';end$$;
          create trigger fail_move after update of repo_url on projects for each row execute function interrupt_move();
        `);
        const interrupted = await migrateDefault();
        expect(interrupted.code).not.toBe(0);
        expect(await journal()).toEqual(prefix);
        expect(await ordinaryJobs()).toMatchObject([
          { project_id: "legacy" },
          { project_id: "no-git" },
        ]);
        expect(
          (
            await client.query(
              "select to_regclass('project_git_remotes') as table_name,scope from secrets where id='original'",
            )
          ).rows,
        ).toEqual([{ table_name: null, scope: "project" }]);
        expect(
          (
            await client.query(
              "select 1 from information_schema.columns where table_name in ('project_branch_rules','project_hook_reconciles') and column_name='remote_id'",
            )
          ).rows,
        ).toEqual([]);
        expect(
          (
            await client.query(
              "select tgenabled from pg_trigger where tgrelid='projects'::regclass and tgname='unc_loop_seed_input_changed'",
            )
          ).rows,
        ).toEqual([{ tgenabled: "O" }]);
        await client.query("drop trigger fail_move on projects;drop function interrupt_move()");
      }
      const history = await receipts();
      const initial = await migrateDefault();
      expect(initial.code, initial.output).toBe(0);
      const ledger = await journal();
      expect(ledger.slice(0, draftIndex)).toEqual(prefixLedger);
      expect(ledger.map(({ name }) => name)).toEqual(migrations);
      const startChecks = async (afterPublication = false) => {
        const { readTaskExecutionRepository, assertPinnedRepositoryReady } =
          await import("@/server/git/task-repository");
        for (const id of ["inherited", "before", "conflicting", "push-only", "reset"]) {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, id));
          if (!task) throw Error("Missing legacy task");
          if (id !== "inherited" && id !== "before") {
            expect(task.remoteId).toBeNull();
            await expect(readTaskExecutionRepository(db, task)).rejects.toThrow(
              "Task repository or base branch is unavailable",
            );
            continue;
          }
          const selection = await readTaskExecutionRepository(db, task);
          if (selection.kind !== "pinned") throw Error("Missing inherited base");
          expect(selection).toMatchObject({ ref, baseBranch: "main", repoUrl });
          await assertPinnedRepositoryReady(db, selection);
          const { legacyParkedResume } = await import("@/server/engine/legacy-park");
          const [agent] = await db.select().from(agents).where(eq(agents.taskId, id));
          if (!agent) throw Error("Missing parked coordinator");
          expect(await legacyParkedResume(db, task, agent, "runtime")).toMatchObject({
            verifiedOwner: selection.verifiedOwner,
            legacyPark: {
              worktreePath: agent.worktreePath,
              spawnIncarnationId: agent.turnIncarnationId,
              localBranch: { branch: "work" },
              publishedHeads: [],
            },
          });
          const reliesOnOriginalPush = id !== "inherited" || !afterPublication;
          for (const mismatch of [
            ...(reliesOnOriginalPush ? [{ branchName: "other" }, { executionGeneration: 1 }] : []),
            { runtimeId: "another-runtime" },
            { worktreePath: "/data/worktrees/team-legacy/another" },
            { turnIncarnationId: null },
          ])
            expect(
              await legacyParkedResume(db, task, { ...agent, ...mismatch }, "runtime"),
            ).toBeNull();
        }
      };
      const converted = await state();
      if (fixture === "populated") {
        await startChecks();
        await client.query(
          "update project_git_remotes set default_branch='trunk' where project_id='legacy'",
        );
        expect(converted.receipts).toEqual([]);
        expect(converted.remotes).toMatchObject([
          { project_id: "legacy", repo_url: repoUrl, forge_repo_id: "42", state: "attached" },
        ]);
      } else if (fixture.startsWith("unproved")) {
        expect(converted.remotes).toMatchObject([
          { project_id: "legacy", state: "quarantined", forge_repo_id: null },
        ]);
      } else expect(converted.remotes).toEqual([]);

      expect(await receipts()).toEqual(history);
      if (fixture === "populated") {
        expect(converted.ordinary).toEqual([
          { project_id: "no-git", retry_last_error: "unmapped" },
        ]);
        expect(converted.mapped).toEqual([
          {
            remote_id: ref.remoteId,
            demand_generation: 5,
            claim_token: "incidental",
            claim_until: new Date("2030-01-03Z"),
            retry_attempts: 2,
            retry_last_error: "ordinary error",
          },
        ]);
        expect(await original()).toEqual(before);
        expect(
          (
            await client.query(
              "select remote_id,branch,requires_signed_commits,checked_at from project_branch_rules order by branch",
            )
          ).rows,
        ).toEqual([
          {
            remote_id: ref.remoteId,
            branch: "stable",
            requires_signed_commits: true,
            checked_at: new Date("2025-01-01Z"),
          },
          {
            remote_id: ref.remoteId,
            branch: "topic/off",
            requires_signed_commits: false,
            checked_at: new Date("2025-01-02Z"),
          },
        ]);
        expect(
          (
            await client.query(
              "select remote_id from project_hook_reconciles where remote_id is not null and due_at is not null",
            )
          ).rows,
        ).toEqual([{ remote_id: ref.remoteId }]);
        const selected = await requireRemoteSelection(db, ref);
        expect(selected.anchor.slot?.secretId).toBe("original");
        await currentRemoteSelection(db, selected.anchor, { branchIndependent: true });
        expect(
          (
            await client.query(
              "select config#>>'{owner,login}' as login,coverage#>>'{0,verifiedAt}' as verified from account_integrations where id=$1",
              [selected.anchor.integrationId],
            )
          ).rows,
        ).toEqual([{ login: null, verified: null }]);
        expect(
          (
            await client.query(
              "select project_id from account_integration_projects where account_integration_id='other'",
            )
          ).rows,
        ).toEqual([{ project_id: "legacy" }]);
        await client.query(
          "delete from account_integration_projects where account_integration_id=$1",
          [selected.anchor.integrationId],
        );
        await expect(currentRemoteSelection(db, selected.anchor)).rejects.toThrow();
        expect((await requireRemoteSelection(db, ref)).anchor.integrationId).toBe("other");
        await client.query("update projects set slug='changed' where id='no-git'");
      }
      const rerun = await migrateDefault();
      expect(rerun.code, rerun.output).toBe(0);
      expect(await journal()).toEqual(ledger);
      expect(await state()).toEqual(converted);
      expect(await receipts()).toEqual(history);
      if (fixture.startsWith("unproved")) {
        const { repositoryDeletionOwner } = await import("@/server/engine/repository-deletion");
        const { createRemoteDeletion } = await import("@/server/engine/remote-deletion");
        await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.org" });
        await db.insert(members).values({
          id: "m",
          userId: "owner",
          organizationId: "account",
          role: "owner",
          createdAt: new Date(),
        });
        expect(
          (await client.query("select webhook_id, webhook_callback_url from project_git_remotes"))
            .rows,
        ).toEqual([{ webhook_id: "27", webhook_callback_url: null }]);
        expect(
          await createRemoteDeletion(db, repositoryDeletionOwner(db)).remove({
            target: fixture.endsWith("project")
              ? { kind: "project", ...owner }
              : { kind: "account", accountId: owner.accountId },
            actorUserId: "owner",
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          }),
        ).toMatchObject({ status: "deleted" });
        expect((await client.query("select id from projects")).rows).toEqual([]);
        expect(
          (await client.query("select abandoned_hooks from hard_deletion_outcomes")).rows,
        ).toMatchObject([
          {
            abandoned_hooks: [
              {
                projectId: "legacy",
                remoteId: ref.remoteId,
                repoUrl,
                hookId: "27",
                reason: "Unproved hook target",
              },
            ],
          },
        ]);
      }
      if (fixture === "populated") {
        const { handleGitPushEffect } = await import("@/server/engine/git-push-requests");
        const [leased] = await db
          .update(taskEffects)
          .set({
            state: "leased",
            leaseToken: randomUUID(),
            leaseExpiresAt: new Date(Date.now() + 120000),
          })
          .where(eq(taskEffects.id, "push-effect"))
          .returning();
        if (!leased?.leaseToken) throw Error("Missing converted retry");
        await connectTestRuntime(db, "runtime", {
          session: registerStubRuntimeSocket("runtime", [PINNED_PUBLICATION_CAPABILITY]),
        });
        const pr = {
          id: "1",
          number: 1,
          webUrl: `${repoUrl}/pull/1`,
          headSha: "b".repeat(40),
          sourceRepositoryId: "42",
          targetRepositoryId: "42",
        };
        const operations: string[] = [];
        const send = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
          async (...args) => {
            const ack = await acceptRuntimeCommand(...args);
            const [runtimeId, command] = args;
            expect(runtimeId).toBe("runtime");
            if (command.type !== "ProviderOp") throw Error("Expected pinned provider operation");
            expect(command).toMatchObject({ repoUrl, pinnedPublication: true });
            operations.push(command.op.type);
            switch (command.op.type) {
              case "findPullRequests":
                expect(command.op).toMatchObject({ baseBranch: "main", headBranch: "work" });
                return { ...ack, result: { ok: true, value: [] } };
              case "createPullRequest":
                expect(command.op).toMatchObject({ baseBranch: "main", headBranch: "work" });
                return { ...ack, result: { ok: true, value: pr } };
              case "getPullRequest":
                return {
                  ...ack,
                  result: {
                    ok: true,
                    value: {
                      ...pr,
                      targetBranch: "main",
                      headBranch: "work",
                      state: "open",
                      mergeable: true,
                      mergeCommitSha: null,
                      mergedAt: null,
                    },
                  },
                };
              default:
                throw Error(`Unexpected provider operation: ${command.op.type}`);
            }
          },
        );
        const trace = instrumentPostgresPool(appPool);
        trace.start();
        try {
          const effectDb = withDispatchCollection(db);
          const push = await withProviderEffectDispatch(
            effectDb,
            { id: leased.id, leaseToken: leased.leaseToken },
            () => handleGitPushEffect(effectDb, leased),
          );
          expect(push, JSON.stringify(push)).toMatchObject({ outcome: "succeeded" });
          expect(operations).toEqual(["findPullRequests", "createPullRequest", "getPullRequest"]);
          const gates = trace.queries.filter(({ sql }) =>
            /^with external_key as/i.test(sql.trimStart()),
          );
          expect(gates).toHaveLength(operations.length);
          expect(gates.every(({ transaction }) => transaction === null)).toBe(true);
          expect(
            trace.queries.filter(({ sql }) =>
              /(?:insert into|update) "?external_failure_/i.test(sql),
            ),
          ).toEqual([]);
        } finally {
          trace.restore();
          send.mockRestore();
        }
        expect(
          (
            await client.query(
              "select ref_data->>'sha' sha from artifacts where task_id='inherited' and type='branch-pushed'",
            )
          ).rows,
        ).toEqual([{ sha: "b".repeat(40) }]);
        expect(
          (
            await client.query(
              "select pr_url, ref_data->>'headSha' head, ref_data#>>'{repository,forgeRepoId}' repo from artifacts where task_id='inherited' and type='pr'",
            )
          ).rows,
        ).toEqual([{ pr_url: pr.webUrl, head: pr.headSha, repo: "42" }]);
        await startChecks(true);
        expect((await requireRemoteSelection(db, ref)).anchor.integrationId).toBe("other");
        expect((await client.query("select slug from projects where id='no-git'")).rows).toEqual([
          { slug: "changed" },
        ]);
      }
    },
    180_000,
  );

  it("upgrades persisted legacy attachments and retries failed classification without SQL replay", async () => {
    const env = {
      NODE_ENV: "production",
      UNC_PUBLIC_URL: "https://unc.example.test",
      UNC_ACCOUNT_SUBDOMAINS: "true",
    };
    const prefix = join(directory, database);
    await mkdir(prefix);
    const copyIndex = migrations.findIndex((name) => name.endsWith("_task_attachments_copy"));
    expect(copyIndex).toBeGreaterThan(0);
    const prefixNames = migrations.slice(0, copyIndex);
    for (const name of prefixNames) {
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    }
    await migrate(drizzle({ client }), { migrationsFolder: prefix });
    expect((await journal()).map((row) => row.name)).toEqual(prefixNames);

    const brief = [
      "https://unrelated.example.test/origin-account/source/documents/doc_2",
      "https://other-account.unc.example.test/source/documents/doc_3",
      "unc://source/document/4-1 unc://source/document/5-99 unc://source/document/6 unc://source/document/7",
      "> Brief background",
    ].join("\n\n");
    const content = [
      "[Setup](https://origin-account.unc.example.test/source/documents/doc_1) [Layout](unc://holder/wireframe/1-1)",
      "`unc://holder/wireframe/2`",
      "> unc://holder/wireframe/3",
      "```text\nunc://holder/wireframe/4\n```",
      "<<<provider-context\nunc://holder/wireframe/5\nprovider-context>>>",
      "unc://holder/wireframe/6",
    ].join("\n\n");
    await client.query(`
      INSERT INTO accounts (id, slug, created_at) VALUES ('account', 'origin-account', now());
      INSERT INTO projects (id, slug, account_id) VALUES
        ('host', 'holder', 'account'), ('source', 'source', 'account');
      INSERT INTO users (id, name, email) VALUES ('member', 'Member', 'member@example.test');
      INSERT INTO document_kinds (id, project_id, name, description)
        VALUES ('kind', 'source', 'test', 'Fixture');
      INSERT INTO documents
        (id, project_id, seq, kind, title, body, version, current_revision_id, placement)
        SELECT 'doc-' || n, 'source', n, 'test', 'Document', '', 1, 'rev-' || n, 'library'
        FROM generate_series(1,7) n;
      INSERT INTO document_revisions
        (id, project_id, document_id, version, canonical_markdown, content_hash, title, rationale, source_kind)
        SELECT 'rev-' || n, 'source', 'doc-' || n, 1, '', 'hash', 'Document', 'Fixture', 'user'
        FROM generate_series(1,7) n;
    `);
    await client.query(
      `INSERT INTO tasks
         (id, project_id, slug, number, title, brief, content, created_by, execution_policy)
       VALUES ('task', 'host', 'task', 1, 'Task', $1, $2, 'member', '{}')`,
      [brief, content],
    );
    await client.query(`
      INSERT INTO document_revisions
        (id, project_id, document_id, version, canonical_markdown, content_hash, title, rationale, source_kind)
        VALUES ('rev-1-v2', 'source', 'doc-1', 2, '', 'hash', 'Document', 'Fixture', 'user');
      UPDATE documents SET current_revision_id = 'rev-1-v2', version = 2 WHERE id = 'doc-1';
      INSERT INTO task_document_attachments
        (id, account_id, task_project_id, task_id, document_project_id,
         document_id, role, agent_access, consumed_revision_id, first_consumed_revision_id,
         granted_by_user_id, created_at, updated_at)
        SELECT 'att-' || n, 'account', 'host', 'task', 'source', 'doc-' || n,
               'reference', 'edit', CASE WHEN n = 1 THEN 'rev-1-v2' ELSE 'rev-' || n END,
               'rev-' || n, 'member', '2025-01-02T03:04:05Z', '2025-04-02T03:04:05Z'
        FROM generate_series(1,6) n;
      INSERT INTO events (id, task_id, event_type, source, payload)
        VALUES ('01AAAAAAAAAAAAAAAAAAAAAAAA', 'task', 'TaskDocumentAttachmentChanged', 'agent',
         '{"type":"TaskDocumentAttachmentChanged","operation":"grant","attachmentId":"att-6",
           "documentId":"doc-6","source":"parent_agent_reference"}');
      INSERT INTO wireframes (id, project_id, seq, title, current_revision_id, current_version)
        SELECT 'wire-' || n, 'host', n, 'Layout', 'wire-rev-' || n, 1
        FROM generate_series(1,6) n;
      INSERT INTO task_wireframe_attachments (project_id, task_id, wireframe_id, first_associated_at)
        SELECT 'host', 'task', 'wire-' || n, '2025-03-04T05:06:07Z'::timestamptz
        FROM generate_series(1,6) n;
      INSERT INTO wireframe_revisions
        (id, project_id, wireframe_id, version, canonical_json, content_hash, appearance_state,
         rationale, command_scope, command_id, command_request_hash, acting_task_id)
        VALUES
          ('wire-rev-1', 'host', 'wire-1', 1, '{}', repeat('0',64), 'neutral',
           'Fixture', 'user:member', 'command-1', repeat('0',64), NULL),
          ('wire-rev-6', 'host', 'wire-6', 1, '{}', repeat('0',64), 'styled',
           'Fixture', 'agent:123', 'command-6', repeat('0',64), 'task');
      INSERT INTO task_document_attachments
        (id, account_id, task_project_id, task_id, document_project_id,
         document_id, role, agent_access, consumed_revision_id, first_consumed_revision_id,
         granted_by_user_id, revoked_by_user_id, revoked_at, created_at, updated_at)
        VALUES ('revoked', 'account', 'host', 'task', 'source',
                'doc-1', 'dependency', 'read', 'rev-1', 'rev-1', 'member', 'member',
                '2024-07-07T04:00:00Z', '2024-06-07T04:00:00Z', '2024-07-07T04:00:00Z');
      CREATE FUNCTION fail_origin_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'attachment origin fixture commit failure';
      END;
      $$;
    `);
    const documentEvidenceColumns = `
      id, account_id, task_project_id, task_id, document_id, role, agent_access,
      consumed_revision_id, first_consumed_revision_id, granted_by_user_id, granted_by_agent_id,
      revoked_at, revoked_by_user_id, revoked_by_agent_id, created_at, updated_at
    `;
    const documentsBefore = await client.query<{ id: string }>(
      `SELECT ${documentEvidenceColumns}, document_project_id AS source_project_id
       FROM task_document_attachments ORDER BY id`,
    );
    const wireframesBefore = await client.query<{ wireframe_id: string }>(
      `SELECT a.project_id AS task_project_id, a.project_id AS source_project_id, p.account_id,
              a.task_id, a.wireframe_id, a.first_associated_at AS created_at,
              a.first_associated_at AS updated_at
       FROM task_wireframe_attachments a JOIN projects p ON p.id = a.project_id
       ORDER BY a.wireframe_id`,
    );
    const installFailure = () =>
      client.query(`CREATE CONSTRAINT TRIGGER fail_origin_fixture
        AFTER UPDATE ON task_attachments DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_origin_fixture()`);
    const origins = async () =>
      (
        await client.query<{
          id: string;
          target: string;
          origin_pending: boolean;
          setup: boolean;
          independent: boolean;
        }>(`SELECT id, coalesce(wireframe_id, id) AS target, origin_pending, setup, independent
            FROM task_attachments ORDER BY target`)
      ).rows;

    await installFailure();
    expect(await origins()).toEqual([]);
    const missingPolicy = await cli(MASTER, { ...env, UNC_PUBLIC_URL: "" }, true).done;
    expect(missingPolicy.code).toBe(1);
    expect(missingPolicy.stderr).toContain("UNC_PUBLIC_URL and UNC_ACCOUNT_SUBDOMAINS");
    const ledger = await journal();
    expect(ledger.map((row) => row.name)).toEqual(migrations);
    expect(
      (
        await client.query(
          `SELECT to_regclass('task_document_attachments') AS documents,
              to_regclass('task_wireframe_attachments') AS wireframes`,
        )
      ).rows,
    ).toEqual([{ documents: null, wireframes: null }]);
    const before = await origins();
    expect(before).toHaveLength(13);
    expect(before.filter((row) => row.origin_pending)).toHaveLength(12);
    expect(before.every((row) => !row.setup && !row.independent)).toBe(true);
    expect(
      (
        await client.query<{ id: string }>(
          `SELECT ${documentEvidenceColumns}, source_project_id
       FROM task_attachments WHERE kind = 'document' ORDER BY id`,
        )
      ).rows,
    ).toEqual(documentsBefore.rows);
    expect(
      (
        await client.query<{ wireframe_id: string }>(
          `SELECT task_project_id, source_project_id, account_id, task_id, wireframe_id, created_at, updated_at
       FROM task_attachments WHERE kind = 'wireframe' AND wireframe_role = 'participation'
       ORDER BY wireframe_id`,
        )
      ).rows,
    ).toEqual(wireframesBefore.rows);

    const failure = await cli(MASTER, env, true).done;
    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain("attachment origin fixture commit failure");
    expect(await origins()).toEqual(before);
    expect(await journal()).toEqual(ledger);

    await client.query("DROP TRIGGER fail_origin_fixture ON task_attachments");
    const retry = await cli(MASTER, env, true).done;
    expect(retry.code, retry.output).toBe(0);
    const after = await origins();
    expect(after.filter((row) => row.origin_pending)).toEqual([]);
    expect(after.filter((row) => row.setup).map((row) => row.target)).toEqual([
      "att-1",
      "att-4",
      "att-6",
      "wire-1",
      "wire-6",
    ]);
    expect(after.filter((row) => row.independent).map((row) => row.target)).toEqual([
      "att-2",
      "att-3",
      "att-5",
      "att-6",
      "wire-2",
      "wire-3",
      "wire-4",
      "wire-5",
      "wire-6",
    ]);
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(await journal()).toEqual(ledger);

    await installFailure();
    const repeat = await cli(MASTER, env, true).done;
    expect(repeat.code, repeat.output).toBe(0);
    expect(await origins()).toEqual(after);
    expect(await journal()).toEqual(ledger);
  }, 180_000);

  it("indexes all attachment foreign keys and purges an exact target through unrelated history", async () => {
    const initial = await cli(MASTER, {}, true).done;
    expect(initial.code, initial.output).toBe(0);
    const foreignKeys = await client.query<{ conname: string; indexed: boolean }>(`
      SELECT f.conname, EXISTS (
        SELECT 1 FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_am am ON am.oid = idx.relam
        WHERE i.indrelid = f.conrelid AND i.indisvalid AND i.indisready AND i.indislive
          AND am.amname = 'btree' AND i.indpred IS NULL
          AND i.indnkeyatts >= cardinality(f.conkey)
          AND ARRAY(SELECT k.col FROM unnest(i.indkey) WITH ORDINALITY AS k(col, pos)
                    WHERE k.pos <= cardinality(f.conkey) ORDER BY k.col)
              = ARRAY(SELECT unnest(f.conkey) ORDER BY 1)
      ) AS indexed
      FROM pg_constraint f WHERE f.contype = 'f' AND f.conrelid = 'task_attachments'::regclass
    `);
    expect(foreignKeys.rows.length).toBeGreaterThan(20);
    expect(foreignKeys.rows.filter((row) => !row.indexed)).toEqual([]);

    await client.query(`
      INSERT INTO accounts (id, slug, created_at) VALUES ('account', 'purge-fixture', now());
      INSERT INTO projects (id, slug, account_id) VALUES ('project', 'project', 'account');
      INSERT INTO users (id, name, email) VALUES ('member', 'Member', 'member@example.test');
      INSERT INTO tasks (id, project_id, slug, number, title, content, created_by, execution_policy)
        VALUES ('holder', 'project', 'holder', 1, 'Holder', '', 'member', '{}'),
               ('source', 'project', 'source', 2, 'Source', '', 'member', '{}');
      INSERT INTO todos (id, task_id, seq, content, kind, target_type, target_user)
        SELECT 'todo-' || n, 'source', n, 'Question', 'question', 'user', 'member'
        FROM generate_series(1,6000) n;
      INSERT INTO task_attachments
        (id, account_id, task_project_id, task_id, source_project_id, kind,
         retention_source_task_id, todo_id, revoked_at)
        SELECT 'old-' || n, 'account', 'project', 'holder', 'project', 'todo',
               'source', 'todo-' || n, now()
        FROM generate_series(1,6000) n;
      INSERT INTO task_attachments
        (id, account_id, task_project_id, task_id, source_project_id, kind,
         retention_source_task_id, todo_id, independent)
        VALUES ('active', 'account', 'project', 'holder', 'project', 'todo', 'source', 'todo-1', true);
      ANALYZE task_attachments;
    `);
    // Match the exact foreign-key cascade lookup, which includes revoked history.
    const plan = await client.query<{ "QUERY PLAN": string }>(`
      EXPLAIN (COSTS OFF) DELETE FROM ONLY task_attachments
      WHERE retention_source_task_id = 'source' AND todo_id = 'todo-1'
    `);
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "task_attachments_todo_fk_idx",
    );
    await client.query("DELETE FROM todos WHERE task_id = 'source' AND id = 'todo-1'");
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS remaining, count(*) FILTER (WHERE todo_id = 'todo-1')::int AS purged_target
       FROM task_attachments`,
        )
      ).rows,
    ).toEqual([{ remaining: 5999, purged_target: 0 }]);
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
