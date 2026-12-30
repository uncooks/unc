import { postgresProfilerRegression } from "../helpers/sql-profile/postgres-regression";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * Proof that the real-Postgres lane works — and, by construction, proof of the
 * three things PGlite structurally cannot show:
 *
 *   1. `FOR UPDATE` genuinely blocks a second session.
 *   2. `FOR UPDATE ... SKIP LOCKED` genuinely SKIPS a row another session holds.
 *   3. A second session's insert genuinely waits on a unique index until the
 *      first session commits, then fails with 23505.
 *
 * On PGlite all three are unobservable: one WASM backend, one connection, and
 * an exclusive mutex around both `query()` and `transaction()`. `SKIP LOCKED`
 * there can never skip anything, because no other session can hold a row lock
 * while your statement runs.
 *
 * This spec also exercises the harness itself end to end: the real app schema
 * in a throwaway database, N independent sessions, `waitUntilBlocked` as the
 * positive proof of blocking (with a negative test that it is not vacuous), and
 * committed-only reads through a connection that took part in no transaction.
 *
 * Runs only in the dedicated lane: `pnpm test:postgres-concurrency`.
 */
import { sql } from "drizzle-orm";
import { MemoryWorkBudget } from "@/server/scheduler/memory-work-budget";
import { flushBackgroundWork, runInBackground } from "@/server/engine/background";
import { createServer, type Socket } from "node:net";
import { attachFixtureRepository, DEFAULT_FIXTURE_REPOSITORY } from "../helpers/fixtures";
import { expectRowLockWait, nowaitProbe } from "../helpers/postgres-lock-probes";
import { Client, Pool } from "pg";
import {
  PostgresAdminQueue,
  closeAllPostgresFilePools,
  registerPostgresFileCleanup,
  trackOwnedPostgresPool,
  expectPostgresPoolEvictions,
  createPostgresCaseGuard,
  postgresCaseGuard,
} from "../helpers/postgres-pool-ownership";
import { ulid } from "ulid";
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { dropRunDatabases } from "../../scripts/postgres-concurrency-cleanup.mjs";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  barrier,
  createFromTemplate,
  closePostgresFilePools,
  postgresAdministrationSnapshot,
  postgresOwnedPoolSnapshot,
  setOrdinaryPostgresTemplateBuild,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  scratchDatabasePrefix,
  postgresTestUrl,
  settleState,
  trackPostgresPoolClosure,
  runPostgresCleanup,
  TEMPLATE_DB_PREFIX,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const SEED = `
  INSERT INTO accounts (id, slug, created_at) VALUES ('acct', 'acct', now());
  INSERT INTO users (id, name, email) VALUES ('user', 'user', 'user@example.com');
  INSERT INTO projects (id, slug, account_id) VALUES ('project', 'project', 'acct');
  INSERT INTO roles (id, project_id, name, description, system_prompt, agent)
    VALUES ('role', 'project', 'Coordinator', '', '', '{"type":"claude","model":"sonnet"}'::jsonb);
  INSERT INTO workflows (id, project_id, name, coordinator_role_id)
    VALUES ('workflow', 'project', 'workflow', 'role');
`;

describePostgres("real-Postgres concurrency harness", () => {
  let env: PostgresTestEnv;

  beforeAll(async () => {
    // `kind: "app"` applies the real app schema (pushSchema + the pgvector /
    // text-search bootstrap) into a throwaway database cloned from a
    // fingerprinted template, so this is the same DDL the PGlite lane sees.
    env = await createPostgresTestEnv({ label: "harness", schema: { kind: "app" } });
    const seeder = await env.session("seeder");
    await seeder.query(SEED);
    await attachFixtureRepository(
      seeder.db,
      { accountId: "acct", projectId: "project" },
      DEFAULT_FIXTURE_REPOSITORY,
    );
    for (const [id, number, title] of [
      ["task-1", 1, "One"],
      ["task-2", 2, "Two"],
    ] as const) {
      await createTaskWithLifecycle(seeder.db, {
        task: withTaskExecutionPolicy({
          id,
          slug: id,
          projectId: "project",
          number,
          workflowId: "workflow",
          title,
          content: title,
          createdBy: "user",
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `harness:create:${id}`,
        ingress: "scheduler",
        receipt: { scope: "project", scopeId: "project" },
      });
    }
    await seeder.end();
  }, 120_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("applies the real app schema, including the vector extension", async () => {
    const [ext] = await env.readCommitted<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname = 'vector'",
    );
    expect(ext?.extname).toBe("vector");
    const tables = await env.readCommitted<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name IN ('tasks', 'projects', 'agents', 'events')
        ORDER BY table_name`,
    );
    expect(tables.map((t) => t.table_name)).toEqual(["agents", "events", "projects", "tasks"]);
  });

  it("pins the waiting tuple even when the same holder locks other rows and relations", async () => {
    const holder = await env.session("exact-target holder");
    const contender = await env.session("exact-target contender");
    let waiting: Promise<object[]> | undefined;
    let observed: Promise<PromiseSettledResult<object[]>[]> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id IN ('task-1','task-2') FOR NO KEY UPDATE");
      await holder.query("SELECT id FROM projects WHERE id='project' FOR UPDATE");
      waiting = contender.query("SELECT id FROM tasks WHERE id='task-1' FOR NO KEY UPDATE");
      observed = Promise.allSettled([waiting]);
      await expectRowLockWait(
        env,
        contender,
        holder,
        { table: "tasks", ids: ["task-1"] },
        { operation: waiting },
      );
      await expect(
        expectRowLockWait(
          env,
          contender,
          holder,
          { table: "tasks", ids: ["task-2"] },
          { operation: waiting },
        ),
      ).rejects.toThrow("expected exact row-lock wait on tasks.id");
      await expect(
        expectRowLockWait(
          env,
          contender,
          holder,
          { table: "projects", ids: ["project"] },
          { operation: waiting },
        ),
      ).rejects.toThrow("expected exact row-lock wait on projects.id");
    } finally {
      await holder.query("ROLLBACK");
      if (observed) await observed;
      await Promise.all([holder.end(), contender.end()]);
    }
    await waiting;
  });

  it("drains both publishers when a lock witness times out behind a one-permit budget", async () => {
    const holder = await env.session("budget holder");
    const contender = await env.session("budget contender");
    const budget = new MemoryWorkBudget(1);
    const entered = barrier();
    const release = barrier();
    const holding = budget.run(() =>
      holder.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE`);
        entered.release();
        await release.wait;
      }),
    );
    const observed = Promise.allSettled([holding]);
    let waiting: Promise<void> | undefined;
    let watched: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await entered.wait;
      waiting = budget.run(async () => {
        await contender.query("SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE");
      });
      watched = Promise.allSettled([waiting]);
      // Intentionally fail the witness: admission, not PostgreSQL, holds the contender.
      await expect(
        env.waitUntilBlocked(contender, { operation: waiting, timeoutMs: 50 }),
      ).rejects.toThrow(/budget contender.*was not blocked on any lock/);
    } finally {
      release.release();
      await observed;
      if (watched) await watched;
    }
    await holding;
    await waiting;
    expect(await contender.query("SELECT 1 AS free")).toEqual([{ free: 1 }]);
    await Promise.all([holder.end(), contender.end()]);
  });

  it("gives each session its own backend, so FOR UPDATE genuinely blocks", async () => {
    const holder = await env.session("holder", { eager: true });
    const waiter = await env.session("waiter", { eager: true });
    expect(holder.pid).not.toBe(waiter.pid);

    const mayCommit = barrier();
    const locked = barrier();

    const holding = holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE`);
      locked.release();
      await mayCommit.wait;
      await tx.execute(sql`UPDATE tasks SET title = 'held' WHERE id = 'task-1'`);
    });
    await locked.wait;

    const contending = waiter.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE`);
      await tx.execute(sql`UPDATE tasks SET content = 'after' WHERE id = 'task-1'`);
    });

    const blockers = await env.waitUntilBlocked(waiter, { operation: contending });
    expect(blockers).toContain(holder.pid);
    expect(await settleState(contending)).toBe("pending");

    mayCommit.release();
    await Promise.all([holding, contending]);
    await env.assertNotBlocked(waiter);

    const [row] = await env.readCommitted<{ title: string; content: string }>(
      "SELECT title, content FROM tasks WHERE id = 'task-1'",
    );
    expect(row).toEqual({ title: "held", content: "after" });

    await Promise.all([holder.end(), waiter.end()]);
  });

  it("releases NOWAIT probe locks without replacing its backend", async () => {
    const keeper = await env.session("nowait-keeper");
    const prober = await env.session("nowait-prober", { eager: true });
    const pid = prober.pid;
    const statement = "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT";
    const assertReleased = async () => {
      const locks = await env.readCommitted<{ pid: number }>(
        `SELECT pid FROM pg_locks
          WHERE pid = $1 AND (relation = 'tasks'::regclass OR locktype = 'transactionid')`,
        [pid],
      );
      expect(locks).toEqual([]);
      expect(await prober.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).toEqual([
        { pid },
      ]);
    };
    try {
      await keeper.query("BEGIN");
      await keeper.query("SELECT id FROM tasks WHERE id = 'task-1' FOR NO KEY UPDATE");
      expect(await nowaitProbe(prober, statement, ["task-1"])).toBe("locked");
      await assertReleased();

      expect(await nowaitProbe(prober, statement, ["task-2"])).toBe("acquired");
      await assertReleased();
    } finally {
      await keeper.query("ROLLBACK");
      await Promise.all([keeper.end(), prober.end()]);
    }
  });

  it("refreshes PID witnesses after raw NOWAIT errors and Drizzle reconnects", async () => {
    const keeper = await env.session("reconnect-keeper");
    const holder = await env.session("reconnect-holder", { eager: true });
    const waiter = await env.session("reconnect-waiter");
    const locked = barrier();
    const release = barrier();
    let holding: Promise<void> | undefined;
    let waiting: Promise<void> | undefined;
    try {
      await keeper.query("BEGIN");
      await keeper.query("SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE");
      const initialPid = holder.pid;
      const conflict = "SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE NOWAIT";
      await expect(holder.query(conflict)).rejects.toMatchObject({ code: "55P03" });

      // The next raw query reconnects without changing the session's identity.
      const [rawBackend] = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      expect(rawBackend?.pid).not.toBe(initialPid);
      expect(holder.pid).toBe(rawBackend?.pid);
      await expect(holder.query(conflict)).rejects.toMatchObject({ code: "55P03" });

      await keeper.query("ROLLBACK");
      // A Drizzle transaction must refresh the same PID witness on checkout.
      holding = holder.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE`);
        locked.release();
        await release.wait;
      });
      void holding.catch(() => undefined);
      await Promise.race([
        locked.wait,
        holding.then(() => {
          throw new Error("holder completed before reaching its gate");
        }),
      ]);

      expect(holder.pid).not.toBe(rawBackend?.pid);
      const [currentBackend] = await env.readCommitted<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1",
        [holder.applicationName],
      );
      expect(holder.pid).toBe(currentBackend?.pid);
      expect(holder.applicationName).not.toBe(waiter.applicationName);

      waiting = waiter.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE`);
      });
      void waiting.catch(() => undefined);
      expect(await env.waitUntilBlocked(waiter, { operation: waiting })).toContain(holder.pid);
      await env.waitUntilBlockedBy([waiter], holder);
      release.release();
      await Promise.all([holding, waiting]);
      await env.assertNotBlocked(waiter);
    } finally {
      release.release();
      try {
        await keeper.query("ROLLBACK");
      } finally {
        await Promise.allSettled([holding, waiting]);
        await Promise.all([keeper.end(), holder.end(), waiter.end()]);
      }
    }
  });

  it("SKIP LOCKED actually skips a row another session holds", async () => {
    const holder = await env.session("skip-holder");
    const claimer = await env.session("skip-claimer");

    const mayCommit = barrier();
    const locked = barrier();

    const holding = holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-1' FOR UPDATE`);
      locked.release();
      await mayCommit.wait;
    });
    await locked.wait;

    // The claim pattern every effect-lease worker uses. On PGlite this returns
    // BOTH rows and the assertion below is unreachable; only a second real
    // session makes SKIP LOCKED mean anything.
    const claimed = await claimer.query<{ id: string }>(
      "SELECT id FROM tasks WHERE project_id = 'project' ORDER BY number FOR UPDATE SKIP LOCKED",
    );
    expect(claimed.map((r) => r.id)).toEqual(["task-2"]);
    // It skipped rather than waited.
    await env.assertNotBlocked(claimer);

    mayCommit.release();
    await holding;

    // Once the holder commits, the same claim sees everything again.
    const afterRelease = await claimer.query<{ id: string }>(
      "SELECT id FROM tasks WHERE project_id = 'project' ORDER BY number FOR UPDATE SKIP LOCKED",
    );
    expect(afterRelease.map((r) => r.id)).toEqual(["task-1", "task-2"]);

    await Promise.all([holder.end(), claimer.end()]);
  });

  it("serializes a duplicate per-project task number on the unique index", async () => {
    const first = await env.session("counter-a");
    const second = await env.session("counter-b");

    const mayCommit = barrier();
    const inserted = barrier();

    // A allocates max(number)+1 and stalls before commit.
    const writerA = first.db.transaction(async (tx) => {
      const next = await tx.execute<{ number: number }>(sql`
        SELECT coalesce(max(number), 0)::integer + 1 AS number
          FROM tasks WHERE project_id = 'project'
      `);
      await createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy({
          id: "task-a",
          slug: "task-a",
          projectId: "project",
          number: next.rows[0]?.number ?? 0,
          workflowId: "workflow",
          title: "A",
          content: "A",
          createdBy: "user",
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "harness:create:task-a",
        ingress: "scheduler",
        receipt: { scope: "project", scopeId: "project" },
      });
      inserted.release();
      await mayCommit.wait;
    });
    await inserted.wait;

    // B allocates the SAME number (A's row is invisible to it) and blocks on
    // `tasks_project_number_uidx` until A resolves.
    const writerB = second.db.transaction(async (tx) => {
      const next = await tx.execute<{ number: number }>(sql`
        SELECT coalesce(max(number), 0)::integer + 1 AS number
          FROM tasks WHERE project_id = 'project'
      `);
      await createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy({
          id: "task-b",
          slug: "task-b",
          projectId: "project",
          number: next.rows[0]?.number ?? 0,
          workflowId: "workflow",
          title: "B",
          content: "B",
          createdBy: "user",
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "harness:create:task-b",
        ingress: "scheduler",
        receipt: { scope: "project", scopeId: "project" },
      });
    });
    const outcomeB = writerB.then(
      () => ({ ok: true as const, code: undefined, constraint: undefined }),
      (err: Error) => {
        const info = pgErrorInfo(err);
        return { ok: false as const, code: info.code, constraint: info.constraint };
      },
    );

    const blockers = await env.waitUntilBlocked(second);
    expect(blockers).toContain(first.pid);
    expect(await settleState(outcomeB)).toBe("pending");

    mayCommit.release();
    await writerA;
    // A committed number 3, so B's duplicate is rejected — the recovery branch
    // every `max(number)+1` creation site needs, and one PGlite cannot stage.
    expect(await outcomeB).toEqual({
      ok: false,
      code: "23505",
      constraint: "tasks_project_number_uidx",
    });

    const rows = await env.readCommitted<{ id: string; number: number }>(
      "SELECT id, number FROM tasks WHERE project_id = 'project' ORDER BY number",
    );
    expect(rows.map((r) => r.id)).toEqual(["task-1", "task-2", "task-a"]);
    expect(rows.at(-1)?.number).toBe(3);

    await Promise.all([first.end(), second.end()]);
  });

  it("readCommitted cannot observe another session's uncommitted write", async () => {
    const writer = await env.session("uncommitted-writer");
    const mayCommit = barrier();
    const written = barrier();

    const tx = writer.db.transaction(async (t) => {
      await t.execute(sql`UPDATE tasks SET title = 'invisible' WHERE id = 'task-2'`);
      written.release();
      await mayCommit.wait;
    });
    await written.wait;

    const [duringTx] = await env.readCommitted<{ title: string }>(
      "SELECT title FROM tasks WHERE id = 'task-2'",
    );
    expect(duringTx?.title).toBe("Two");

    mayCommit.release();
    await tx;

    const [afterTx] = await env.readCommitted<{ title: string }>(
      "SELECT title FROM tasks WHERE id = 'task-2'",
    );
    expect(afterTx?.title).toBe("invisible");

    await writer.end();
  });

  it("waitUntilBlockedBy follows a waiter queued behind another waiter's tuple lock", async () => {
    const holder = await env.session("queue-holder");
    const first = await env.session("queue-first");
    const second = await env.session("queue-second");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = 'task-2' FOR SHARE");
    const lock = (session: typeof first) =>
      session.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-2' FOR NO KEY UPDATE`);
      });
    const a = lock(first);
    const b = lock(second);
    try {
      await env.waitUntilBlockedBy([first, second], holder);
      // Only the waiter owning the tuple lock names the holder directly.
      const direct = [await env.waitUntilBlocked(first), await env.waitUntilBlocked(second)];
      expect(direct.filter((pids) => pids.includes(holder.pid))).toHaveLength(1);
    } finally {
      await holder.query("COMMIT");
    }
    await Promise.all([a, b]);
    await Promise.all([holder.end(), first.end(), second.end()]);
  });

  it("waitUntilBlockedBy is not vacuous — it throws when the waiter waits on another session", async () => {
    const holder = await env.session("wrong-holder");
    const bystander = await env.session("wrong-bystander", { eager: true });
    const waiter = await env.session("wrong-waiter");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = 'task-2' FOR UPDATE");
    const waiting = waiter.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id = 'task-2' FOR UPDATE`);
    });
    try {
      await expect(env.waitUntilBlockedBy([waiter], bystander, { timeoutMs: 250 })).rejects.toThrow(
        /did not wait on "wrong-bystander"/,
      );
    } finally {
      await holder.query("COMMIT");
    }
    await waiting;
    await Promise.all([holder.end(), bystander.end(), waiter.end()]);
  });

  it("waitUntilBlocked is not vacuous — it throws when nothing is blocked", async () => {
    const idle = await env.session("idle", { eager: true });
    await expect(env.waitUntilBlocked(idle, { timeoutMs: 250 })).rejects.toThrow(
      /was not blocked on any lock/,
    );
    await idle.end();
  });

  it("waitUntilBlocked reports an operation rejection instead of a lock timeout", async () => {
    const idle = await env.session("rejected operation");
    const error = new Error("operation failed before reaching the lock");
    try {
      await expect(env.waitUntilBlocked(idle, { operation: Promise.reject(error) })).rejects.toBe(
        error,
      );
    } finally {
      await idle.end();
    }
  }, 5_000);

  it("waitUntilBlocked rejects an operation that succeeds without blocking", async () => {
    const idle = await env.session("completed operation");
    try {
      await expect(env.waitUntilBlocked(idle, { operation: Promise.resolve() })).rejects.toThrow(
        'session "completed operation" operation completed before blocking',
      );
    } finally {
      await idle.end();
    }
  }, 5_000);

  it("retireBackends flushes the statistics a retired idle backend still holds", async () => {
    const ddl = await env.session("retire stats probe ddl");
    await ddl.query("CREATE TABLE retire_stats_probe (id int)");
    await ddl.end();
    const pool = env.pool(1);
    // A second scan within a second of the first flush stays pending in the
    // idle backend until its idle-flush timer or exit.
    await pool.query("SELECT * FROM retire_stats_probe");
    await pool.query("SELECT * FROM retire_stats_probe");
    await env.retireBackends([]);
    const [stats] = await env.readCommitted<{ scans: number }>(
      "SELECT seq_scan::int AS scans FROM pg_stat_user_tables WHERE relname = 'retire_stats_probe'",
    );
    expect(stats?.scans).toBe(2);
    await expect(pool.query("SELECT 1")).rejects.toThrow();
  });
});

describePostgres("template database build lock", () => {
  // pg-pool closes a client idle for 10s by default. A build lock held through
  // an idle pooled client would be released mid-build, a second env would build
  // the same template, and one RENAME would fail with 42P04.
  it("builds a template once for two concurrent envs whose bootstrap outlasts the pool idle timeout", async () => {
    const name = `${TEMPLATE_DB_PREFIX}st_${ulid().slice(-8).toLowerCase()}`;
    const applicationName = `unc-template-test-${ulid()}`;
    const release = barrier();
    let builds = 0;
    const templateBuild = {
      name,
      applicationName,
      bootstrap: async () => {
        builds += 1;
        await release.wait;
      },
    };
    const createdPromise = Promise.allSettled([
      createPostgresTestEnv({ label: "tpl_lock_a", schema: { kind: "app" }, templateBuild }),
      createPostgresTestEnv({ label: "tpl_lock_b", schema: { kind: "app" }, templateBuild }),
    ]);
    // An unrelated administrator must not enter the two-actor witness.
    const admin = new Pool({
      connectionString: postgresTestUrl(),
      max: 1,
      application_name: "unc-template-admin",
    });
    let created: PromiseSettledResult<PostgresTestEnv>[] = [];
    try {
      await admin.query("SELECT 1");
      await expect.poll(() => builds, { timeout: 30_000 }).toBe(1);
      // The holder must survive pg-pool's default idle expiry before we prove
      // that the other independent backend still waits on this holder.
      await new Promise((resolve) => setTimeout(resolve, 11_000));
      await expect
        .poll(
          async () => {
            const result = await admin.query<{ n: number; blocked: number }>(
              `WITH actors AS (
            SELECT pid, wait_event_type, wait_event FROM pg_stat_activity
            WHERE application_name = $1
          )
          SELECT count(*)::int n,
            count(*) FILTER (WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'
              AND EXISTS (SELECT FROM unnest(pg_blocking_pids(actors.pid)) blocker(pid)
                JOIN actors holder ON holder.pid = blocker.pid))::int blocked
          FROM actors`,
              [applicationName],
            );
            return result.rows[0];
          },
          { timeout: 30_000, message: `template lock actors ${applicationName}` },
        )
        .toEqual({ n: 2, blocked: 1 });
      release.release();
      created = await createdPromise;
      for (const result of created) {
        if (result.status === "rejected") throw result.reason;
      }
      expect(builds).toBe(1);
      const templates = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname LIKE $1",
        [`${name}%`],
      );
      expect(templates.rows.map((row) => row.datname)).toEqual([name]);
    } finally {
      release.release();
      created = await createdPromise;
      await Promise.allSettled(
        created.map((result) =>
          result.status === "fulfilled" ? result.value.destroy() : Promise.resolve(),
        ),
      );
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  }, 120_000);

  it("drops only its own run's scratch databases, never another run's idle ones", async () => {
    const runId = `rzz${randomBytes(3).toString("hex")}`;
    const own = `unc_pgtest_${runId}_own`;
    // `LIKE 'unc_pgtest_<run>_%'` would match this: `_` is a single-character wildcard.
    const lookalike = `unc_pgtest_${runId}x_foreign`;
    const foreign = `unc_pgtest_rother${randomBytes(3).toString("hex")}_idle`;
    const admin = new Pool({ connectionString: postgresTestUrl(), max: 1 });
    try {
      for (const name of [own, lookalike, foreign]) await admin.query(`CREATE DATABASE "${name}"`);
      const client = await admin.connect();
      try {
        await expect(dropRunDatabases(client, runId)).resolves.toEqual([own]);
      } finally {
        client.release();
      }
      const left = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname = ANY($1::text[]) ORDER BY datname",
        [[own, lookalike, foreign]],
      );
      expect(left.rows.map((row) => row.datname)).toEqual([foreign, lookalike].sort());
      const runner = process.env.UNC_TEST_POSTGRES_RUN_ID;
      if (runner) expect(scratchDatabasePrefix()).toBe(`unc_pgtest_${runner}_`);
    } finally {
      for (const name of [own, lookalike, foreign])
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  });
});

describePostgres("file-owned PostgreSQL administration", () => {
  it("retires admitted creates before closing administration during file cleanup", async () => {
    const entered = barrier();
    const release = barrier();
    const template = `${TEMPLATE_DB_PREFIX}teardown_${ulid().slice(-8).toLowerCase()}`;
    const observer = new Pool({ connectionString: postgresTestUrl(), max: 1 });
    setOrdinaryPostgresTemplateBuild({
      name: template,
      bootstrap: async () => {
        entered.release();
        await release.wait;
      },
    });
    const first = createPostgresTestEnv({ label: "overlap_live", schema: { kind: "app" } });
    await entered.wait;
    const second = createPostgresTestEnv({ label: "overlap_queue", schema: { kind: "app" } });
    const failing = createPostgresTestEnv({
      label: "overlap_bad",
      schema: { kind: "ddl", sql: "invalid SQL" },
    });
    const creations = Promise.allSettled([first, second, failing]);
    let observedCleanup: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await expect
        .poll(() => postgresAdministrationSnapshot().some((a) => a.pending === 3))
        .toBe(true);
      const closing = closeAllPostgresFilePools(expect.getState().testPath);
      observedCleanup = Promise.allSettled([closing]);
      await expect(
        createPostgresTestEnv({
          label: "after_close",
          schema: { kind: "ddl", sql: "" },
        }),
      ).rejects.toThrow("file pools are closing");
      expect(await settleState(closing)).toBe("pending");
      release.release();
      const results = await creations;
      expect(results[2]).toMatchObject({ status: "rejected", reason: { code: "42601" } });
      const envs: PostgresTestEnv[] = [];
      for (const result of results.slice(0, 2)) {
        if (result.status !== "fulfilled") throw new Error("admitted create did not finish");
        envs.push(result.value);
      }
      const [closed] = await observedCleanup;
      if (closed?.status !== "rejected" || !(closed.reason instanceof AggregateError))
        throw new Error("file cleanup must aggregate creation and abandoned-environment errors");
      const flatten = (error: Error): Error[] =>
        error instanceof AggregateError
          ? error.errors.flatMap((reason) =>
              flatten(reason instanceof Error ? reason : new Error(String(reason))),
            )
          : [error];
      const errors = flatten(closed.reason);
      expect(errors.some((error) => pgErrorInfo(error).code === "42601")).toBe(true);
      expect(errors.map((error) => error.message)).toContain(
        "PostgreSQL file cleanup drained 2 abandoned environment(s)",
      );
      expect(errors.some((error) => error.message.includes("administration is closing"))).toBe(
        false,
      );
      expect(
        (
          await observer.query("SELECT datname FROM pg_database WHERE datname = ANY($1::text[])", [
            envs.map((env) => env.database),
          ])
        ).rows,
      ).toEqual([]);
      expect(
        (
          await observer.query(
            "SELECT nspname FROM pg_namespace WHERE starts_with(nspname,$1) AND nspname LIKE '%overlap_bad%'",
            [scratchDatabasePrefix()],
          )
        ).rows,
      ).toEqual([]);
      for (const env of envs) {
        await expect(env.readCommitted("SELECT 1")).rejects.toThrow(/end/);
        await env.destroy();
      }
    } finally {
      release.release();
      setOrdinaryPostgresTemplateBuild();
      const results = await creations;
      if (observedCleanup) await observedCleanup;
      try {
        for (const result of results) {
          if (result.status !== "fulfilled") continue;
          await result.value.destroy().catch(() => undefined);
          await observer.query(`DROP DATABASE IF EXISTS "${result.value.database}" WITH (FORCE)`);
        }
        const schemas = await observer.query<{ nspname: string }>(
          "SELECT nspname FROM pg_namespace WHERE starts_with(nspname,$1) AND nspname LIKE '%overlap_bad%'",
          [scratchDatabasePrefix()],
        );
        for (const row of schemas.rows)
          await observer.query(`DROP SCHEMA "${row.nspname}" CASCADE`);
        await observer.query(`DROP DATABASE IF EXISTS "${template}" WITH (FORCE)`);
      } finally {
        await observer.end();
      }
    }
  });

  it("drains failed setup resources and isolates other file owners", async () => {
    const env = await createPostgresTestEnv({
      label: "failed_setup",
      schema: { kind: "ddl", sql: "" },
    });
    const pool = env.pool(1);
    const actor = await env.session("failed setup actor");
    const actorPool = actor.db.$client;
    const unused = await env.session("unused failed setup actor");
    await expect(
      (async () => {
        await pool.query("SELECT 1");
        await actor.query("SELECT 1");
        throw new Error("setup failed before server assignment");
      })(),
    ).rejects.toThrow("setup failed");
    await closePostgresFilePools("another-file");
    expect((await pool.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
    expect(await actor.query("SELECT 1 AS alive")).toEqual([{ alive: 1 }]);
    await expect(closeAllPostgresFilePools(expect.getState().testPath)).rejects.toBeInstanceOf(
      AggregateError,
    );
    expect(pool.ended).toBe(true);
    expect(actorPool.ended).toBe(true);
    await expect(actorPool.query("SELECT 1")).rejects.toThrow(/end/);
    await expect(pool.query("SELECT 1")).rejects.toThrow(/end/);
    await expect(actor.query("SELECT 1")).rejects.toThrow(/closed/);
    await expect(unused.query("SELECT 1")).rejects.toThrow(/closed/);
    await env.destroy();
  });

  it("opens lazy actors only on first use and retains independent backends", async () => {
    const env = await createPostgresTestEnv({
      label: "lazy_sessions",
      schema: { kind: "ddl", sql: "" },
    });
    const unused = await env.session("unused");
    const first = await env.session("lazy first");
    const second = await env.session("lazy second");
    try {
      // Drizzle construction alone does not check out a connection.
      void first.db;
      expect(() => first.pid).toThrow(/eager/);
      expect(
        await env.readCommitted(
          "SELECT pid FROM pg_stat_activity WHERE application_name IN ($1,$2,$3)",
          [unused.applicationName, first.applicationName, second.applicationName],
        ),
      ).toEqual([]);
      await Promise.all([first.query("SELECT 1"), second.db.execute(sql`SELECT 1`)]);
      expect(first.pid).not.toBe(second.pid);
      await unused.end();
      expect(
        await env.readCommitted("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [
          unused.applicationName,
        ]),
      ).toEqual([]);
    } finally {
      await env.destroy();
    }
  });

  it("cleans failed DDL creation without closing the shared administrator", async () => {
    await expect(
      createPostgresTestEnv({ label: "failed_ddl", schema: { kind: "ddl", sql: "invalid SQL" } }),
    ).rejects.toThrow();
    const env = await createPostgresTestEnv({
      label: "after_failure",
      schema: { kind: "ddl", sql: "" },
    });
    try {
      const rows = await env.readCommitted(
        "SELECT nspname FROM pg_namespace WHERE starts_with(nspname, $1) AND nspname LIKE '%failed_ddl%'",
        [scratchDatabasePrefix()],
      );
      expect(rows).toEqual([]);
    } finally {
      await env.destroy();
    }
  });
  it("admits slow ordinary creates and overlapping destruction outside the checkout queue", async () => {
    const existing = await createPostgresTestEnv({
      label: "queued_drop",
      schema: { kind: "ddl", sql: "" },
    });
    const name = `${TEMPLATE_DB_PREFIX}queue_${ulid().slice(-8).toLowerCase()}`;
    const entered = barrier();
    const release = barrier();
    setOrdinaryPostgresTemplateBuild({
      name,
      bootstrap: async () => {
        entered.release();
        await release.wait;
      },
    });
    const first = createPostgresTestEnv({ label: "queue_first", schema: { kind: "app" } });
    await entered.wait;
    const second = createPostgresTestEnv({ label: "queue_second", schema: { kind: "app" } });
    const dropping = existing.destroy();
    const settled = Promise.allSettled([first, second]);
    try {
      await expect
        .poll(() => postgresAdministrationSnapshot().some((a) => a.pending === 3))
        .toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 3_200));
      expect(await settleState(second)).toBe("pending");
    } finally {
      release.release();
      setOrdinaryPostgresTemplateBuild();
    }
    const created = await settled;
    await dropping;
    const observer = new Pool({ connectionString: postgresTestUrl(), max: 1 });
    try {
      for (const result of created) {
        if (result.status === "rejected") throw result.reason;
        await result.value.destroy();
      }
      const schemas = await observer.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [
        existing.schema,
      ]);
      expect(schemas.rowCount).toBe(0);
    } finally {
      await observer.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await observer.end();
    }
  });

  it("retains admin and env.pool backends across a gap beyond default idle expiry", async () => {
    const env = await createPostgresTestEnv({
      label: "idle_gap",
      schema: { kind: "ddl", sql: "" },
    });
    const pool = env.pool(1);
    try {
      const first = await pool.query<{ pid: number }>("SELECT pg_backend_pid() pid");
      const before = postgresOwnedPoolSnapshot().map((p) => p.opens);
      await new Promise((resolve) => setTimeout(resolve, 11_000));
      expect((await pool.query("SELECT pg_backend_pid() pid")).rows).toEqual(first.rows);
      const another = await createPostgresTestEnv({
        label: "idle_reuse",
        schema: { kind: "ddl", sql: "" },
      });
      await another.destroy();
      expect(postgresOwnedPoolSnapshot().map((p) => p.opens)).toEqual(before);
    } finally {
      await env.destroy();
    }
  });

  it("retries 55006 on the same healthy admin backend", async () => {
    const pool = new Pool({ connectionString: postgresTestUrl(), max: 1, idleTimeoutMillis: 0 });
    const client = await pool.connect();
    const name = `${scratchDatabasePrefix()}retry_${ulid().slice(-8).toLowerCase()}`;
    const pid = (await client.query("SELECT pg_backend_pid() pid")).rows;
    const query = vi
      .spyOn(client, "query")
      .mockRejectedValueOnce(Object.assign(new Error("template busy"), { code: "55006" }));
    const retries = vi.fn();
    try {
      await createFromTemplate(client, name, "template0", retries);
      expect(retries).toHaveBeenCalledOnce();
      expect((await client.query("SELECT pg_backend_pid() pid")).rows).toEqual(pid);
    } finally {
      query.mockRestore();
      await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      client.release();
      await pool.end();
    }
  });
});

describe("owned PostgreSQL pool guard and admission", () => {
  it("drains every registered cleanup for only the requested file", async () => {
    const failed = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("first closure"));
    const later = vi.fn<() => Promise<void>>().mockResolvedValue();
    const foreign = vi.fn<() => Promise<void>>().mockResolvedValue();
    registerPostgresFileCleanup(failed, "cleanup-owner");
    registerPostgresFileCleanup(later, "cleanup-owner");
    registerPostgresFileCleanup(foreign, "cleanup-foreign");
    await expect(closeAllPostgresFilePools("cleanup-owner")).rejects.toBeInstanceOf(AggregateError);
    expect(failed).toHaveBeenCalledOnce();
    expect(later).toHaveBeenCalledOnce();
    expect(foreign).not.toHaveBeenCalled();
    await closeAllPostgresFilePools("cleanup-foreign");
    expect(foreign).toHaveBeenCalledOnce();
  });

  it("bounds expected replacement while its retired socket finishes closing", () => {
    const pool = new Pool({ max: 1 });
    const guard = trackOwnedPostgresPool(pool, "pending-end");
    const first = new Client();
    const replacement = new Client();
    expectPostgresPoolEvictions(pool, "55006", 1);
    pool.emit("connect", first);
    pool.emit("release", Object.assign(new Error("busy"), { code: "55006" }), first);
    pool.emit("connect", replacement);
    expect(guard.snapshot()).toMatchObject({ live: 2, active: 1, peak: 1, closingExpected: 1 });
    expect(() => {
      guard.assert();
    }).not.toThrow();
    pool.emit("remove", first);
    expect(guard.snapshot()).toMatchObject({
      live: 1,
      active: 1,
      evictions: 1,
      closingExpected: 0,
    });
    expect(() => {
      guard.assert();
    }).not.toThrow();
    pool.emit("connect", new Client());
    expect(() => {
      guard.assert();
    }).toThrow("owned pool invariant");
  });

  it("rejects repeated undeclared XX000 errors and exhausted local budgets", () => {
    for (const code of ["XX000", "55006"]) {
      const pool = new Pool({ max: 1 });
      const guard = trackOwnedPostgresPool(pool, "bounded-errors");
      if (code === "55006") expectPostgresPoolEvictions(pool, code, 1);
      for (let index = 0; index < 6; index++) {
        const client = new Client();
        pool.emit("connect", client);
        pool.emit("release", Object.assign(new Error("probe"), { code }), client);
        pool.emit("remove", client);
        if (code === "55006" && index === 0) {
          expect(() => {
            guard.assert();
          }).not.toThrow();
        } else {
          expect(() => {
            guard.assert();
          }).toThrow("owned pool invariant");
        }
      }
      expect(guard.snapshot().evictions).toBe(code === "55006" ? 1 : 0);
      expect(guard.snapshot().unexpectedErrors).toBe(code === "55006" ? 5 : 6);
    }
  });

  it("rejects unused or invalid eviction declarations", () => {
    const pool = new Pool({ max: 1 });
    const guard = trackOwnedPostgresPool(pool, "unused-budget");
    for (const count of [0, -1, Infinity, 1.5]) {
      expect(() => {
        expectPostgresPoolEvictions(pool, "55006", count);
      }).toThrow("positive finite count");
    }
    expectPostgresPoolEvictions(pool, "55006", 1);
    expect(() => {
      guard.assert();
    }).toThrow("owned pool invariant");
  });

  it("rejects unexplained reconnects but accounts SQL-error replacements", () => {
    for (const supported of [false, true]) {
      const pool = new Pool({ max: 1 });
      const guard = trackOwnedPostgresPool(pool, "guard-test");
      const client = new Client();
      pool.emit("connect", client);
      if (supported) expectPostgresPoolEvictions(pool, "55006", 1);
      if (supported)
        pool.emit("release", Object.assign(new Error("busy"), { code: "55006" }), client);
      pool.emit("remove", client);
      pool.emit("connect", new Client());
      if (supported)
        expect(() => {
          guard.assert();
        }).not.toThrow();
      else
        expect(() => {
          guard.assert();
        }).toThrow("owned pool invariant");
      pool.emit("connect", new Client());
      expect(() => {
        guard.assert();
      }).toThrow("owned pool invariant");
    }
  });

  it("bounds template retries and never hides other errors", async () => {
    vi.useFakeTimers();
    const pool = new Pool();
    const query = vi
      .spyOn(pool, "query")
      .mockRejectedValue(Object.assign(new Error("busy"), { code: "55006" }));
    const retry = vi.fn();
    const result = createFromTemplate(pool, "retry_test", "template0", retry);
    const assertion = expect(result).rejects.toThrow("busy");
    try {
      await vi.runAllTimersAsync();
      await assertion;
      expect(query).toHaveBeenCalledTimes(20);
      expect(retry).toHaveBeenCalledTimes(19);
      query.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "42501" }));
      await expect(createFromTemplate(pool, "retry_test", "template0", retry)).rejects.toThrow(
        "denied",
      );
      expect(query).toHaveBeenCalledTimes(21);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains a failed operation and admitted successors before closing", async () => {
    const releaseClient = vi.fn();
    const client = Object.assign(new Client(), { release: releaseClient });
    const pool = { connect: vi.fn().mockResolvedValue(client) };
    const close = vi.fn().mockResolvedValue(undefined);
    const queue = new PostgresAdminQueue(pool, close);
    const gate = barrier();
    const first = queue.run(async () => {
      await gate.wait;
      throw new Error("failed bootstrap");
    });
    const second = queue.run(() => Promise.resolve(42));
    const results = Promise.allSettled([first, second]);
    const closing = queue.close();
    await expect(queue.run(() => Promise.resolve(0))).rejects.toThrow("closing");
    expect(close).not.toHaveBeenCalled();
    gate.release();
    expect((await results).map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    await closing;
    expect(close).toHaveBeenCalledOnce();
    expect(releaseClient).toHaveBeenCalledTimes(2);
  });
});

describe("pool socket closure tracking", () => {
  it("waits beyond Pool.end for every client, including detached clients", async () => {
    const pool = new Pool();
    const end = vi.spyOn(pool, "end").mockResolvedValue();
    const close = trackPostgresPoolClosure(pool);
    const first = new Client();
    const replacement = new Client();
    pool.emit("connect", first);
    pool.emit("remove", first);
    pool.emit("connect", replacement);
    const closing = close();
    expect(close()).toBe(closing);
    expect(end).toHaveBeenCalledOnce();
    replacement.emit("end");
    expect(await settleState(closing)).toBe("pending");
    first.emit("end");
    await closing;
  });

  it.each(["timeout", "error"])(
    "bounds startup %s and closes both socket endpoints",
    async (mode) => {
      const sockets = new Set<Socket>();
      let accept: (socket: Socket) => void = () => {
        throw new Error("startup server not ready");
      };
      const accepted = new Promise<Socket>((resolve) => {
        accept = resolve;
      });
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => {
          sockets.delete(socket);
        });
        // Consume startup bytes without answering PostgreSQL authentication.
        socket.resume();
        accept(socket);
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("TCP test port required");
      const pool = new Pool({
        host: "127.0.0.1",
        port: address.port,
        user: "startup",
        database: "startup",
        ssl: false,
      });
      const close = trackPostgresPoolClosure(pool);
      expect(pool.options.connectionTimeoutMillis).toBe(3_000);
      const query = pool.query("SELECT 1").then(
        () => {
          throw new Error("startup query must fail");
        },
        (error: Error) => error,
      );
      try {
        const socket = await accepted;
        const started = performance.now();
        const teardown = runPostgresCleanup([
          close,
          async () => {
            throw await query;
          },
        ]);
        if (mode === "error") socket.end();
        await expect(teardown).rejects.toThrow("PostgreSQL cleanup failed");
        expect((await query).message).toMatch(
          mode === "timeout"
            ? /connection timeout|timeout expired/i
            : /Connection terminated unexpectedly/,
        );
        expect(performance.now() - started).toBeLessThan(5_000);
        await expect.poll(() => sockets.size).toBe(0);
        expect(socket.destroyed).toBe(true);
        expect(pool.totalCount).toBe(0);
        // server.close waits for every accepted connection; no test-side socket
        // destruction occurs on the success path.
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      } finally {
        for (const socket of sockets) socket.destroy();
        if (server.listening)
          await new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          });
        await close();
      }
    },
  );

  it("drains a pool that its owner has already ended", async () => {
    const pool = new Pool();
    const close = trackPostgresPoolClosure(pool);
    await pool.end();
    await close();
  });

  it("bounds a never-end client with a diagnostic and destroys its socket", async () => {
    const pool = new Pool();
    vi.spyOn(pool, "end").mockResolvedValue();
    const close = trackPostgresPoolClosure(pool, { timeoutMs: 25 });
    const client = new Client();
    pool.emit("connect", client);
    const started = performance.now();
    await expect(close()).rejects.toThrow(
      /timed out after 25ms during client end events.*client 1.*never emitted end/,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(client.connection.stream.destroyed).toBe(true);
  });

  it("runs later cleanup steps and preserves every error", async () => {
    const first = new Error("pool shutdown");
    const second = new Error("observer shutdown");
    const drop = vi.fn<() => Promise<void>>().mockResolvedValue();
    await expect(
      runPostgresCleanup([
        () => {
          throw first;
        },
        () => {
          throw second;
        },
        drop,
      ]),
    ).rejects.toMatchObject({ errors: [first, second] });
    expect(drop).toHaveBeenCalledOnce();
  });

  it("reports client and pool errors after draining instead of swallowing them", async () => {
    const pool = new Pool();
    vi.spyOn(pool, "end").mockResolvedValue();
    const close = trackPostgresPoolClosure(pool);
    const client = new Client();
    pool.emit("connect", client);
    const error = Object.assign(new Error("admin shutdown"), { code: "57P01" });
    const closing = close();
    const assertion = expect(closing).rejects.toMatchObject({ errors: [error, error] });
    pool.emit("error", error);
    client.emit("error", error);
    client.emit("end");
    await assertion;
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    expect(client.listenerCount("error")).toBeGreaterThan(0);
  });
});

describePostgres("harness socket-close teardown", () => {
  it.each(["never-end", "checked-out"])(
    "bounds %s shutdown and removes live socket handles",
    async (mode) => {
      const pool = new Pool({ connectionString: postgresTestUrl(), max: 1 });
      const close = trackPostgresPoolClosure(pool);
      const client = await pool.connect();
      const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]
        ?.pid;
      if (mode === "never-end") {
        client.release();
        vi.spyOn(client, "end").mockReturnValue(undefined);
      }
      const started = performance.now();
      const diagnostic =
        mode === "checked-out"
          ? /during Pool.end\(\).*checked out; never emitted end/
          : /during client end events.*never emitted end/;
      // Keep real startup timeouts; advance only the shutdown deadline after
      // the connection is established, without spending five wall-clock seconds.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const assertion = expect(close()).rejects.toThrow(diagnostic);
        await vi.advanceTimersByTimeAsync(5_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(client.connection.stream.destroyed).toBe(true);
      if (mode === "checked-out") client.release(true);
      const observer = new Client({ connectionString: postgresTestUrl() });
      await observer.connect();
      try {
        await expect
          .poll(
            async () =>
              (
                await observer.query<{ pid: number }>(
                  "SELECT pid FROM pg_stat_activity WHERE pid=$1",
                  [pid],
                )
              ).rows,
          )
          .toEqual([]);
      } finally {
        await observer.end();
      }
    },
  );

  it("terminates an in-flight pool query without taking ownership of its release", async () => {
    const pool = new Pool({ connectionString: postgresTestUrl(), max: 1 });
    const close = trackPostgresPoolClosure(pool);
    const client = await pool.connect();
    const pid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]
      ?.pid;
    // Let PostgreSQL notice the closed socket during the sleeping query.
    await client.query("SET client_connection_check_interval = '100ms'");
    client.release();
    const observer = new Client({ connectionString: postgresTestUrl() });
    await observer.connect();
    const query = pool.query("SELECT pg_sleep(300)");
    const queryFailure = expect(query).rejects.toThrow(/Connection terminated/);
    try {
      await expect
        .poll(
          async () =>
            (
              await observer.query<{ wait_event: string }>(
                "SELECT wait_event FROM pg_stat_activity WHERE pid=$1",
                [pid],
              )
            ).rows[0]?.wait_event,
        )
        .toBe("PgSleep");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const closing = close();
      const failedClose = expect(closing).rejects.toThrow(/shutdown timed out.*checked out/);
      expect(close()).toBe(closing);
      await vi.advanceTimersByTimeAsync(5_000);
      await failedClose;
      vi.useRealTimers();
      await queryFailure;
      await expect.poll(() => pool.totalCount).toBe(0);
      await expect
        .poll(
          async () =>
            (
              await observer.query<{ pid: number }>(
                "SELECT pid FROM pg_stat_activity WHERE pid=$1",
                [pid],
              )
            ).rows,
        )
        .toEqual([]);
    } finally {
      vi.useRealTimers();
      client.connection.stream.destroy();
      await queryFailure;
      await observer.query(
        "SELECT pg_cancel_backend($1) WHERE EXISTS (SELECT FROM pg_stat_activity WHERE pid=$1)",
        [pid],
      );
      await observer.end();
      await close().catch(() => undefined);
    }
  });

  it("drains evicted, replacement, session and control clients before dropping its database", async () => {
    const env = await createPostgresTestEnv({ label: "socket_close", schema: { kind: "app" } });
    const pool = env.pool(2);
    const closed: boolean[] = [];
    pool.on("connect", (client) => {
      const index = closed.push(false) - 1;
      client.once("end", () => {
        closed[index] = true;
      });
    });
    try {
      expectPostgresPoolEvictions(pool, "42703", 1);
      await expect(pool.query("SELECT missing_socket_close_column")).rejects.toMatchObject({
        code: "42703",
      });
      await pool.query("SELECT 1");
      const session = await env.session("socket-close session");
      await session.query("SELECT 1");
      await env.readCommitted("SELECT 1");
    } finally {
      await env.destroy();
    }
    expect(closed).toEqual([true, true]);
  });
});

interface Backend {
  pid: number;
  started: string;
}
const BACKEND = "SELECT pid, backend_start::text AS started FROM pg_stat_activity";
const OWN_BACKEND = `${BACKEND} WHERE pid = pg_backend_pid()`;
const LEFTOVER_ADMIN = `case-leftover-admin-${String(process.pid)}`;

describePostgres("case-owned resources", () => {
  let env: PostgresTestEnv;
  let shared: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "case_scope",
      schema: {
        kind: "ddl",
        sql: "CREATE TABLE counters (id int PRIMARY KEY, n int); INSERT INTO counters VALUES (1, 0)",
      },
    });
    shared = await env.session("shared");
  });
  afterAll(async () => {
    await env.destroy();
  });

  // The first case leaves its resources open; the second one looks for them.
  describe("lane hook", () => {
    let own: PostgresSession | undefined;
    let leftover: PostgresTestEnv | undefined;
    let sharedBackend: Backend[] = [];
    const caseBackends: Backend[] = [];
    const cleanupReads: string[] = [];
    const readInCleanup = async (hook: string) => {
      if (!own) return;
      await own.query("SELECT 1");
      cleanupReads.push(hook);
    };
    afterEach(() => readInCleanup("afterEach"));

    it("keeps a case's session usable in the case's own cleanup", async ({ onTestFinished }) => {
      onTestFinished(() => readInCleanup("onTestFinished"));
      sharedBackend = await shared.query<Backend>(OWN_BACKEND);
      own = await env.session("case session");
      leftover = await createPostgresTestEnv({
        label: "case_leftover",
        schema: { kind: "ddl", sql: "" },
        // A custom template brings its own administration backend.
        templateBuild: {
          name: "unused_template",
          applicationName: LEFTOVER_ADMIN,
          bootstrap: () => Promise.resolve(),
        },
      });
      caseBackends.push(
        ...(await own.query<Backend>(OWN_BACKEND)),
        ...(await env.pool(1).query<Backend>(OWN_BACKEND)).rows,
        ...(await leftover.readCommitted<Backend>(OWN_BACKEND)),
      );
      expect(new Set(caseBackends.map(({ pid }) => pid)).size).toBe(3);
    });

    it("has closed the previous case's backends and kept the shared one", async () => {
      own = undefined;
      expect(cleanupReads).toEqual(["afterEach", "onTestFinished"]);
      expect(caseBackends).toHaveLength(3);
      // A closed socket only starts the backend's exit.
      await expect
        .poll(() =>
          shared.query(
            `${BACKEND} WHERE (pid, backend_start) IN
               (SELECT * FROM unnest($1::text[]::int[], $2::text[]::timestamptz[]))`,
            [caseBackends.map(({ pid }) => String(pid)), caseBackends.map((b) => b.started)],
          ),
        )
        .toEqual([]);
      await expect
        .poll(() => shared.query(`${BACKEND} WHERE application_name = $1`, [LEFTOVER_ADMIN]))
        .toEqual([]);
      expect(await shared.query<Backend>(OWN_BACKEND)).toEqual(sharedBackend);
      await leftover?.destroy();
    });
  });

  it.each([{ kind: "ddl", sql: "" }, { kind: "app" }] as const)(
    "drops a created $kind environment when closing its template administration fails",
    async (schema) => {
      const label = `admfail_${schema.kind}`;
      const name = `${TEMPLATE_DB_PREFIX}af_${ulid().slice(-8).toLowerCase()}`;
      const close: () => Promise<void> = Reflect.get(PostgresAdminQueue.prototype, "close");
      const spy = vi
        .spyOn(PostgresAdminQueue.prototype, "close")
        .mockImplementation(async function (this: PostgresAdminQueue) {
          if (this.pool instanceof Pool)
            this.pool.emit("error", new Error("injected administration failure"), new Client());
          await close.call(this);
        });
      try {
        const failure = await createPostgresTestEnv({
          label,
          schema,
          templateBuild: { name, bootstrap: () => Promise.resolve() },
        }).then(
          () => null,
          (error: Error) => error,
        );
        expect(failure).toBeInstanceOf(AggregateError);
        expect(inspect(failure, { depth: null })).toContain("injected administration failure");
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        await shared.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
      expect(
        await shared.query(
          `SELECT nspname AS name FROM pg_namespace WHERE starts_with(nspname, $1)
           UNION ALL SELECT datname FROM pg_database WHERE starts_with(datname, $1)`,
          [`${scratchDatabasePrefix()}${label}`],
        ),
      ).toEqual([]);
    },
  );

  it("reports a close error with the case and not again in destroy", async () => {
    const endCase = postgresCaseGuard().begin("inner case");
    const inner = await createPostgresTestEnv({
      label: "case_close_error",
      schema: { kind: "ddl", sql: "" },
    });
    inner.pool(1).emit("error", new Error("injected socket failure"), new Client());
    await expect(endCase()).rejects.toThrow("injected socket failure");
    await inner.destroy();
  });

  it("joins background work that a case's lock was blocking before the next case", async () => {
    const guard = createPostgresCaseGuard({ drainTimeoutMs: 2_000 });
    const endCase = guard.begin("lock holder");
    const holder = await env.session("lock holder");
    guard.register({ flush: flushBackgroundWork, close: () => holder.end() });
    await holder.query("BEGIN");
    await holder.query("UPDATE counters SET n = 100 WHERE id = 1");
    const write = shared.query("UPDATE counters SET n = n + 1 WHERE id = 1");
    runInBackground("blocked write", async () => {
      await write;
    });
    await env.waitUntilBlocked(shared, { operation: write });
    await expect(endCase()).rejects.toThrow(/"lock holder" was still running/);
    expect(await env.readCommitted("SELECT n FROM counters WHERE id = 1")).toEqual([{ n: 1 }]);
    await guard.begin("next case")();
  });

  it("closes everything and starts no further case when work never settles", async () => {
    const guard = createPostgresCaseGuard({ drainTimeoutMs: 10 });
    const endCase = guard.begin("stuck case");
    const session = await env.session("beside stuck work");
    await session.query("SELECT 1");
    guard.register({ flush: () => new Promise(() => undefined), close: () => session.end() });
    await expect(endCase()).rejects.toThrow(/"stuck case" did not settle/);
    await expect(session.query("SELECT 1")).rejects.toThrow(/closed/);
    expect(() => guard.begin("next case")).toThrow(/"stuck case" never settled/);
  });
});

describePostgres("PG profiler driver coexistence", () => {
  it("counts once through pool budget install/restore", postgresProfilerRegression);
});
