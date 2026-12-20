import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { attachFixtureRepository, DEFAULT_FIXTURE_REPOSITORY } from "../helpers/fixtures";
import type { AppDb } from "@/server/db/client";
/**
 * Real-PostgreSQL concurrency proof for `SessionAuthority.runFenced`.
 *
 * This opt-in lane requires `UNC_TEST_POSTGRES_URL` to point at a real
 * PostgreSQL server (not PGlite), with the current app schema applied via
 * `pnpm db:migrate`. The database role must be able to create and drop schemas;
 * the suite also applies and removes its own small isolated proof schema.
 *
 * PGlite owns one connection and cannot prove that `SELECT ... FOR SHARE`
 * blocks a replacement handshake's UPDATE, so every lock assertion here uses
 * two independent `pg.Pool({ max: 1 })` sessions.
 */
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool, type PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import {
  accounts,
  agents,
  events,
  appRelations,
  projects,
  roles,
  runtimes,
  tasks,
  users,
  workflows,
} from "@/server/db/schema";
import { verifySpawnExecutionGeneration } from "@/server/engine/agent-execution-repo";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

import {
  advanceRuntimeSignalPrefix,
  installActiveAgentsSnapshot,
} from "@/server/runtime/state-stream-order";

const postgresUrl = process.env.UNC_TEST_POSTGRES_URL;

async function replaceSession(db: AppDb, runtimeId: string, connectionId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRuntimeAuthorityGates(tx, [runtimeId], "update");
    await tx
      .update(runtimes)
      .set({ activeConnectionId: connectionId })
      .where(eq(runtimes.id, runtimeId));
  });
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function makeGate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** The server backend behind a `max: 1` pool or a checked-out client. */
async function backendPid(session: Pool | PoolClient): Promise<number> {
  const result = await session.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const pid = result.rows[0]?.pid;
  if (pid === undefined) throw new Error("pg_backend_pid returned no row");
  return pid;
}

/**
 * Wait until `pid` is waiting on a lock another backend holds. A fixed sleep
 * stands in for this only while the server is fast enough to reach the lock
 * inside it; under CI load the session can still be short of its lock and the
 * ordering the test sets up never happens. Polls from its own connection.
 */
async function waitUntilBlocked(pid: number): Promise<void> {
  const observer = new Client({ connectionString: postgresUrl });
  await observer.connect();
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const result = await observer.query<{ blocked: boolean }>(
        "SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked",
        [pid],
      );
      if (result.rows[0]?.blocked) return;
      if (Date.now() > deadline) throw new Error(`backend ${String(pid)} never blocked`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await observer.end();
  }
}

describe("PostgreSQL lock proof configuration", () => {
  it("does not silently skip when PostgreSQL is required", () => {
    // The ordinary suite intentionally includes this opt-in file without a
    // PostgreSQL service. The dedicated proof command sets this requirement.
    if (process.env.UNC_REQUIRE_POSTGRES === "1") {
      expect(
        postgresUrl,
        "UNC_TEST_POSTGRES_URL must be set so the PostgreSQL lock proof executes",
      ).toBeTruthy();
    }
  });
});

async function withSessions(
  label: string,
  run: (sessions: {
    first: Pool;
    second: Pool;
    firstDb: ReturnType<typeof drizzle<typeof appRelations>>;
    secondDb: ReturnType<typeof drizzle<typeof appRelations>>;
    /** Opens an additional independent session against the same proof schema. */
    openSession: () => Pool;
  }) => Promise<void>,
): Promise<void> {
  const schema = `session_authority_${label}_${String(process.pid)}_${String(Date.now())}`;
  const admin = new Pool({ connectionString: postgresUrl, max: 1 });
  const first = new Pool({
    connectionString: postgresUrl,
    max: 1,
    idleTimeoutMillis: 0,
    options: `-c search_path=${schema}`,
  });
  const second = new Pool({
    connectionString: postgresUrl,
    max: 1,
    idleTimeoutMillis: 0,
    options: `-c search_path=${schema}`,
  });

  const extra: Pool[] = [];
  const openSession = () => {
    const pool = new Pool({
      connectionString: postgresUrl,
      max: 1,
      idleTimeoutMillis: 0,
      options: `-c search_path=${schema}`,
    });
    extra.push(pool);
    return pool;
  };

  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`
      CREATE TABLE ${schema}.runtimes (
        id text PRIMARY KEY,
        active_connection_id text,
        active_connection_seq bigint
      );
      CREATE TABLE ${schema}.runtime_state_stream_cursors (
        runtime_id text PRIMARY KEY REFERENCES ${schema}.runtimes(id) ON DELETE CASCADE,
        epoch text,
        sequence bigint NOT NULL DEFAULT 0,
        snapshot_sequence bigint NOT NULL DEFAULT 0
      );
      CREATE TABLE ${schema}.runtime_authority_gates (
        runtime_id text PRIMARY KEY REFERENCES ${schema}.runtimes(id) ON DELETE CASCADE
      );
      CREATE TABLE ${schema}.fenced_writes (
        position bigint GENERATED ALWAYS AS IDENTITY,
        writer text NOT NULL
      );
      CREATE TABLE ${schema}.mutation_order (
        position bigint GENERATED ALWAYS AS IDENTITY,
        actor text NOT NULL
      );
      -- Minimal stand-ins for the three owner-row families. Payload columns
      -- differ from production; what is under test is the LOCK ORDERING
      -- (authority row first, owner row second), which is identical.
      CREATE TABLE ${schema}.agents (
        id text PRIMARY KEY,
        state text NOT NULL
      );
      CREATE TABLE ${schema}.roles (
        id text PRIMARY KEY,
        model text NOT NULL
      );
      INSERT INTO ${schema}.agents (id, state) VALUES ('agent-1', 'working');
      INSERT INTO ${schema}.roles (id, model) VALUES ('role-1', 'opus');
      INSERT INTO ${schema}.runtimes (id, active_connection_id, active_connection_seq)
      VALUES ('runtime-1', 'connection-old', 0);
      INSERT INTO ${schema}.runtime_authority_gates VALUES ('runtime-1');
    `);

    await run({
      first,
      second,
      firstDb: drizzle({ client: first, relations: appRelations }),
      secondDb: drizzle({ client: second, relations: appRelations }),
      openSession,
    });
  } finally {
    await Promise.allSettled([
      ...extra.map((pool) => pool.end()),
      admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`),
      first.end(),
      second.end(),
    ]);
    await admin.end();
  }
}

describe.skipIf(!postgresUrl)("Session authority row lock (PostgreSQL)", () => {
  it("commits the fenced insert before a replacement that was blocked on its lock", async () => {
    await withSessions("fence_first", async ({ first, second, firstDb, secondDb }) => {
      const secondPid = await backendPid(second);
      const authority = sessionAuthority("runtime-1", "connection-old", 0);
      const fenceMayCommit = makeGate();
      const fenceHasInserted = makeGate();

      const fencedInsert = authority.runFenced(firstDb, async (tx) => {
        await tx.execute(sql`INSERT INTO fenced_writes (writer) VALUES ('old-session')`);
        await tx.execute(sql`INSERT INTO mutation_order (actor) VALUES ('fenced-insert')`);
        fenceHasInserted.open();
        await fenceMayCommit.promise;
        return "inserted";
      });
      await fenceHasInserted.promise;

      let replacementCommitted = false;
      const replacement = secondDb
        .transaction(async (tx) => {
          await lockRuntimeAuthorityGates(tx, ["runtime-1"], "update");
          await tx
            .update(runtimes)
            .set({ activeConnectionId: "connection-new" })
            .where(eq(runtimes.id, "runtime-1"));
          await tx.execute(sql`INSERT INTO mutation_order (actor) VALUES ('replacement')`);
        })
        .then(() => {
          replacementCommitted = true;
        });

      // Positive blocking proof: session 2 waits on session 1's FOR SHARE lock.
      await waitUntilBlocked(secondPid);
      const replacementWasBlocked = !replacementCommitted;

      fenceMayCommit.open();
      await expect(fencedInsert).resolves.toBe("inserted");
      await replacement;
      expect(replacementWasBlocked).toBe(true);
      expect(replacementCommitted).toBe(true);

      const writes = await first.query<{ writer: string }>(
        "SELECT writer FROM fenced_writes ORDER BY position",
      );
      expect(writes.rows.map((row) => row.writer)).toEqual(["old-session"]);

      const order = await first.query<{ actor: string }>(
        "SELECT actor FROM mutation_order ORDER BY position",
      );
      expect(order.rows.map((row) => row.actor)).toEqual(["fenced-insert", "replacement"]);
    });
  });

  it("rejects the fenced insert when the replacement UPDATE wins the lock first", async () => {
    await withSessions("replacement_first", async ({ first, firstDb, secondDb }) => {
      const firstPid = await backendPid(first);
      const authority = sessionAuthority("runtime-1", "connection-old", 0);
      const replacementMayCommit = makeGate();
      const replacementHasUpdated = makeGate();

      const replacement = secondDb.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, ["runtime-1"], "update");
        await tx
          .update(runtimes)
          .set({ activeConnectionId: "connection-new" })
          .where(eq(runtimes.id, "runtime-1"));
        await tx.execute(sql`INSERT INTO mutation_order (actor) VALUES ('replacement')`);
        replacementHasUpdated.open();
        await replacementMayCommit.promise;
      });
      await replacementHasUpdated.promise;

      let fenceSettled = false;
      const fencedInsert = authority
        .runFenced(firstDb, async (tx) => {
          await tx.execute(sql`INSERT INTO fenced_writes (writer) VALUES ('old-session')`);
          return "inserted";
        })
        .then((result) => {
          fenceSettled = true;
          return result;
        });

      // The old session's FOR SHARE read waits behind the uncommitted UPDATE.
      await waitUntilBlocked(firstPid);
      const fenceWasBlocked = !fenceSettled;

      replacementMayCommit.open();
      await replacement;
      await expect(fencedInsert).resolves.toBeUndefined();
      expect(fenceWasBlocked).toBe(true);

      const writes = await first.query<{ count: string }>("SELECT count(*) FROM fenced_writes");
      expect(writes.rows[0]?.count).toBe("0");
      const order = await first.query<{ actor: string }>(
        "SELECT actor FROM mutation_order ORDER BY position",
      );
      expect(order.rows.map((row) => row.actor)).toEqual(["replacement"]);
    });
  });

  it("does not insert after authority has already been superseded", async () => {
    await withSessions("already_superseded", async ({ first, firstDb, secondDb }) => {
      await replaceSession(secondDb, "runtime-1", "connection-new");

      const result = await sessionAuthority("runtime-1", "connection-old", 0).runFenced(
        firstDb,
        async (tx) => {
          await tx.execute(sql`INSERT INTO fenced_writes (writer) VALUES ('old-session')`);
          return "inserted";
        },
      );

      expect(result).toBeUndefined();
      const writes = await first.query<{ count: string }>("SELECT count(*) FROM fenced_writes");
      expect(writes.rows[0]?.count).toBe("0");
    });
  });
});

/**
 * Blocked owner-row UPDATE — the case the deleted `predicate()` got wrong.
 *
 * `predicate()` was an uncorrelated `EXISTS` ANDed into the owner-row UPDATE.
 * Under READ COMMITTED, Postgres evaluates such a subquery once as an InitPlan
 * at statement snapshot. When the UPDATE then blocks on a row another
 * transaction holds, EvalPlanQual rechecks the ROW quals against the updated
 * tuple but reuses the cached InitPlan result — so a session could snapshot
 * itself authoritative, block, have the takeover commit, unblock, and write.
 *
 * `runFenced`/`assertHeld` take `SELECT ... FOR SHARE` on the authority row
 * BEFORE any owner-row lock, which genuinely conflicts with the takeover's
 * exclusive lock. These tests prove that with three sessions:
 *
 *   C — holds the owner row (`SELECT ... FOR UPDATE`), so A must block.
 *   A — authority-fenced write; locks authority, then blocks on the owner row.
 *   B — the takeover (`UPDATE runtimes SET active_connection_id = ...`).
 *
 * Assertions here DO depend on real lock semantics and would be meaningless on
 * PGlite: specifically, that B is observably still pending while A holds the
 * shared authority lock, and the committed ordering in `mutation_order`.
 */
describe.skipIf(!postgresUrl)(
  "Blocked owner-row writes under a concurrent takeover (PostgreSQL)",
  () => {
    /** Owner-row write shapes, one per authority-sensitive family. */
    const FAMILIES = [
      {
        name: "ActiveAgents reconciliation",
        label: "active_agents",
        lockOwner: "SELECT id FROM agents WHERE id = 'agent-1' FOR UPDATE",
        write: "UPDATE agents SET state = 'reconciled' WHERE id = 'agent-1'",
        read: "SELECT state AS value FROM agents WHERE id = 'agent-1'",
        before: "working",
        after: "reconciled",
      },
      {
        name: "close cleanup",
        label: "close_cleanup",
        lockOwner: "SELECT id FROM agents WHERE id = 'agent-1' FOR UPDATE",
        write: "UPDATE agents SET state = 'unknown' WHERE id = 'agent-1'",
        read: "SELECT state AS value FROM agents WHERE id = 'agent-1'",
        before: "working",
        after: "unknown",
      },
      {
        name: "handshake role reconciliation",
        label: "role_reconcile",
        lockOwner: "SELECT id FROM roles WHERE id = 'role-1' FOR UPDATE",
        write: "UPDATE roles SET model = 'sonnet' WHERE id = 'role-1'",
        read: "SELECT model AS value FROM roles WHERE id = 'role-1'",
        before: "opus",
        after: "sonnet",
      },
    ] as const;

    for (const family of FAMILIES) {
      it(`holds the takeover behind the authority lock while ${family.name} is blocked on its owner row`, async () => {
        await withSessions(
          family.label,
          async ({ first, second, firstDb, secondDb, openSession }) => {
            const firstPid = await backendPid(first);
            const secondPid = await backendPid(second);
            const third = openSession();
            // C takes the owner row so A's UPDATE must wait on it.
            const holder = await third.connect();
            try {
              await holder.query("BEGIN");
              await holder.query(family.lockOwner);

              const authority = sessionAuthority("runtime-1", "connection-old", 0);
              let fenceSettled = false;
              const fenced = authority
                .runFenced(firstDb, async (tx) => {
                  await tx.execute(sql.raw(family.write));
                  await tx.execute(sql`INSERT INTO mutation_order (actor) VALUES ('fenced-write')`);
                  return "written";
                })
                .then((result) => {
                  fenceSettled = true;
                  return result;
                });

              // A must reach its owner-row UPDATE (and block) before B starts, so
              // that B contends with a lock A already holds rather than racing it.
              await waitUntilBlocked(firstPid);
              expect(fenceSettled).toBe(false);

              let takeoverCommitted = false;
              const takeover = secondDb
                .transaction(async (tx) => {
                  await lockRuntimeAuthorityGates(tx, ["runtime-1"], "update");
                  await tx
                    .update(runtimes)
                    .set({ activeConnectionId: "connection-new" })
                    .where(eq(runtimes.id, "runtime-1"));
                  await tx.execute(sql`INSERT INTO mutation_order (actor) VALUES ('takeover')`);
                })
                .then(() => {
                  takeoverCommitted = true;
                });

              // Positive ordering proof, not an inference from a missing error:
              // B waits on the FOR SHARE lock A holds.
              await waitUntilBlocked(secondPid);
              expect(takeoverCommitted).toBe(false);

              await holder.query("COMMIT");

              await expect(fenced).resolves.toBe("written");
              await takeover;
              expect(takeoverCommitted).toBe(true);

              // Admissible outcome #1: A committed before B's flip.
              const owner = await first.query<{ value: string }>(family.read);
              expect(owner.rows[0]?.value).toBe(family.after);
              const order = await first.query<{ actor: string }>(
                "SELECT actor FROM mutation_order ORDER BY position",
              );
              expect(order.rows.map((row) => row.actor)).toEqual(["fenced-write", "takeover"]);
            } finally {
              holder.release();
            }
          },
        );
      });
    }

    it("lands in exactly one of the two admissible states, and reports which", async () => {
      const outcomes: string[] = [];
      await withSessions("admissible", async ({ first, firstDb, secondDb }) => {
        // B flips first and commits; A's fenced write starts afterwards.
        await replaceSession(secondDb, "runtime-1", "connection-new");

        const result = await sessionAuthority("runtime-1", "connection-old", 0).runFenced(
          firstDb,
          async (tx) => {
            await tx.execute(sql`UPDATE agents SET state = 'reconciled' WHERE id = 'agent-1'`);
            return "written";
          },
        );

        const owner = await first.query<{ value: string }>(
          "SELECT state AS value FROM agents WHERE id = 'agent-1'",
        );
        const authorityRow = await first.query<{ value: string }>(
          "SELECT active_connection_id AS value FROM runtimes WHERE id = 'runtime-1'",
        );

        const aCommitted = result === "written";
        const bIntact = authorityRow.rows[0]?.value === "connection-new";
        const aMutated = owner.rows[0]?.value !== "working";

        // Exactly two admissible states; anything else is a stale write.
        if (aCommitted) {
          outcomes.push("A committed before B's flip");
          expect(aMutated).toBe(true);
        } else {
          outcomes.push("A did not mutate B-era state");
          expect(aMutated).toBe(false);
          expect(bIntact).toBe(true);
        }
      });
      // Reported so the log names which branch ran rather than leaving it implicit.
      expect(outcomes).toEqual(["A did not mutate B-era state"]);
    });

    /**
     * Models the DELETED `predicate()` primitive. This is deliberately an inline
     * statement, NOT production code — the unsafe primitive no longer exists,
     * which is the point. It exists to show the failure the lock now prevents.
     */
    it("MODELS THE OLD BEHAVIOUR: a snapshot-only EXISTS predicate commits a stale write", async () => {
      await withSessions("initplan_model", async ({ first, secondDb, openSession }) => {
        const holder = await openSession().connect();
        const staleWriter = await openSession().connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT id FROM agents WHERE id = 'agent-1' FOR UPDATE");

          // The old shape: no authority lock, just an uncorrelated EXISTS folded
          // into the owner-row UPDATE. Postgres caches it as an InitPlan.
          const stalePid = await backendPid(staleWriter);
          await staleWriter.query("BEGIN");
          let staleSettled = false;
          const staleUpdate = staleWriter
            .query(`
            UPDATE agents SET state = 'stale-write'
            WHERE id = 'agent-1'
              AND EXISTS (
                SELECT 1 FROM runtimes
                WHERE id = 'runtime-1' AND active_connection_id = 'connection-old'
              )
          `)
            .then((res) => {
              staleSettled = true;
              return res;
            });

          await waitUntilBlocked(stalePid);
          expect(staleSettled).toBe(false);

          // Takeover commits while the stale UPDATE is blocked. Nothing stops it:
          // the old shape never locked the authority row.
          await replaceSession(secondDb, "runtime-1", "connection-new");

          await holder.query("COMMIT");

          const res = await staleUpdate;
          await staleWriter.query("COMMIT");

          const owner = await first.query<{ value: string }>(
            "SELECT state AS value FROM agents WHERE id = 'agent-1'",
          );
          // The whole point: authority is now B's, yet the old session's write
          // landed anyway. `runFenced` above makes this impossible.
          expect(res.rowCount).toBe(1);
          expect(owner.rows[0]?.value).toBe("stale-write");
          const authorityRow = await first.query<{ value: string }>(
            "SELECT active_connection_id AS value FROM runtimes WHERE id = 'runtime-1'",
          );
          expect(authorityRow.rows[0]?.value).toBe("connection-new");
        } finally {
          holder.release();
          staleWriter.release();
        }
      });
    });
  },
);

/**
 * The same blocked-owner-row interleaving, but driving the **production**
 * `verifySpawnExecutionGeneration` repo-invalid path against the **real
 * migrated schema**.
 *
 * The proofs above use minimal stand-in owner tables: they establish that the
 * lock mechanism works, but not that a production statement uses it. This
 * closes that gap for the flow fenced this round. Its compensation transaction
 * updates the agent row to `execution_repo_invalidated` and inserts an
 * `AgentStateChanged` event; it accepted a `SessionAuthority` but never
 * asserted it inside the transaction, so a superseded session could commit an
 * invalidation after takeover. It now calls `assertHeld(tx)` first, and its
 * StopAgent/RemoveWorktree dispatches moved after commit.
 *
 * ## Schema strategy
 *
 * These run against `public`, NOT an isolated per-test schema. Applying the
 * full migration set into a `search_path` schema is not something `drizzle-kit
 * migrate` supports, and hand-rolling the ~57 real tables would reintroduce the
 * stand-ins this test exists to remove. CI already does exactly this: the
 * `test-app-postgres-locks` job runs `pnpm db:migrate` against the service
 * database and then `pnpm test:postgres`. Every row seeded here carries a
 * unique id and is deleted afterwards, so the shared schema stays clean.
 *
 * ## Assertions that depend on real lock semantics
 *
 * Only these — everything else is ordinary state:
 *   - `verifyStarted` false after a bounded wait: A actually reached and blocked
 *     on the agent row rather than racing past it.
 *   - `takeoverCommitted` false after a bounded wait: B's flip is observably
 *     pending while A holds the authority `FOR SHARE`. This is the positive
 *     ordering proof, not an inference from a missing error.
 * Neither is reproducible on PGlite.
 */
describe.skipIf(!postgresUrl)(
  "verifySpawnExecutionGeneration under takeover (real schema, PostgreSQL)",
  () => {
    interface RealSchemaFixture {
      runtimeId: string;
      agentId: number;
      taskId: string;
      projectId: string;
      accountId: string;
      connectionId: string;
    }

    async function withRealSchema(
      run: (ctx: {
        fixture: RealSchemaFixture;
        dbA: ReturnType<typeof drizzle<typeof appRelations>>;
        dbB: ReturnType<typeof drizzle<typeof appRelations>>;
        /** Backend pids behind `dbA` and `dbB`, for lock-wait proofs. */
        pidA: number;
        pidB: number;
        holder: Pool;
        read: ReturnType<typeof drizzle<typeof appRelations>>;
      }) => Promise<void>,
    ): Promise<void> {
      const pools = [0, 1, 2, 3].map(
        () => new Pool({ connectionString: postgresUrl, max: 1, idleTimeoutMillis: 0 }),
      );
      const [poolA, poolB, poolHolder, poolRead] = pools as [Pool, Pool, Pool, Pool];
      const dbA = withDispatchCollection(drizzle({ client: poolA, relations: appRelations }));
      const dbB = withDispatchCollection(drizzle({ client: poolB, relations: appRelations }));
      const read = withDispatchCollection(drizzle({ client: poolRead, relations: appRelations }));
      for (const pool of pools) pool.on("error", () => undefined);

      const suffix = `${String(process.pid)}${String(Date.now())}${String(Math.floor(Math.random() * 1e6))}`;
      const accountId = `acct-${suffix}`;
      const userId = `user-${suffix}`;
      const projectId = `proj-${suffix}`;
      const workflowId = `wf-${suffix}`;
      const roleId = `role-${suffix}`;
      const taskId = `task-${suffix}`;
      const runtimeId = `rt-${suffix}`;
      const connectionId = `conn-old-${suffix}`;
      let agentId = 0;

      try {
        // Real tables, real constraints — this is the point of the test.
        await read
          .insert(accounts)
          .values({ id: accountId, slug: `slug-${suffix}`, createdAt: new Date() });
        await read
          .insert(users)
          .values({ id: userId, name: `u-${suffix}`, email: `${suffix}@test.local` });
        await read.insert(projects).values({
          id: projectId,
          slug: `p-${suffix}`,
          accountId,
        });
        const remote = await attachFixtureRepository(
          read,
          { accountId, projectId },
          DEFAULT_FIXTURE_REPOSITORY,
        );
        await read.insert(roles).values({
          id: roleId,
          projectId,
          name: "Worker",
          description: "Worker",
          systemPrompt: "work",
          agent: { type: "claude", model: "opus" },
        });
        await read
          .insert(workflows)
          .values({ id: workflowId, projectId, name: "Default", coordinatorRoleId: roleId });
        await createTaskWithLifecycle(read, {
          task: withTaskExecutionPolicy({
            id: taskId,
            projectId,
            number: 1,
            workflowId,
            slug: `t-${suffix}`,
            title: "Task",
            content: "Task",
            createdBy: userId,

            remoteId: remote.id,
            baseBranch: remote.defaultBranch,
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:session-authority-lock:${suffix}`,
          ingress: "runtime_signal",

          receipt: { scope: "project", scopeId: projectId },
        });
        await installLegacyTaskStatusPreset(read, taskId, "running");
        await read.insert(runtimes).values({
          id: runtimeId,
          accountId: accountId,
          name: "proof-runtime",
          apiKeyHash: "hash",
          status: "connected",
          activeConnectionId: connectionId,
          activeConnectionSeq: 0,
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
          ],
        });
        await seedRuntimeAuthorityGates(read);
        const [agent] = await read
          .insert(agents)
          .values({
            taskId,
            runtimeId,
            roleId,
            state: "working",
            pid: 4242,
            agentConfig: { type: "claude", model: "opus" },
            worktreePath: "/w",
            branchName: "main",
            wireName: "worker",
            instanceIndex: 1,
            executionGeneration: 0,
            turnIncarnationId: "00000000-0000-4000-8000-000000000043",
            executionProjectId: projectId,
            // NULL executionRepo makes the verifier's validity check fail while the
            // generation still matches, which is the repo-invalid compensation path.
            executionRepo: null,
          })
          .returning({ id: agents.id });
        agentId = agent?.id ?? 0;
        expect(agentId).toBeGreaterThan(0);

        await run({
          fixture: { runtimeId, agentId, taskId, projectId, accountId, connectionId },
          dbA,
          dbB,
          pidA: await backendPid(poolA),
          pidB: await backendPid(poolB),
          holder: poolHolder,
          read,
        });
      } finally {
        // Seeded rows only; the shared schema must survive intact.
        await Promise.allSettled([
          read.delete(events).where(eq(events.taskId, taskId)),
          read.delete(agents).where(eq(agents.taskId, taskId)),
        ]);
        await Promise.allSettled([read.delete(tasks).where(eq(tasks.id, taskId))]);
        await Promise.allSettled([
          read.delete(workflows).where(eq(workflows.id, workflowId)),
          read.delete(runtimes).where(eq(runtimes.id, runtimeId)),
        ]);
        await Promise.allSettled([read.delete(roles).where(eq(roles.id, roleId))]);
        await Promise.allSettled([read.delete(projects).where(eq(projects.id, projectId))]);
        await Promise.allSettled([
          read.delete(users).where(eq(users.id, userId)),
          read.delete(accounts).where(eq(accounts.id, accountId)),
        ]);
        await Promise.allSettled(pools.map((pool) => pool.end()));
      }
    }

    function gitSnapshot(projectId: string) {
      return {
        kind: "git" as const,
        projectId,
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github" as const,
        readOnly: false,
      };
    }

    it("holds the takeover behind the authority lock while the invalidation is blocked on the agent row", async () => {
      const outcomes: string[] = [];
      await withRealSchema(async ({ fixture, dbA, dbB, pidA, pidB, holder, read }) => {
        // C pins the agent row so A's compensation UPDATE must wait.
        const pin = await holder.connect();
        try {
          await pin.query("BEGIN");
          await pin.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [fixture.agentId]);

          const authority = sessionAuthority(fixture.runtimeId, fixture.connectionId, 0);
          let verifyStarted = false;
          const verification = verifySpawnExecutionGeneration(dbA, {
            agentId: fixture.agentId,
            runtimeId: fixture.runtimeId,
            generation: 0,
            snapshot: gitSnapshot(fixture.projectId),
            worktreePath: "/w",
            authority,
          }).then(
            (result) => {
              verifyStarted = true;
              return result;
            },
            (error: Error) => {
              verifyStarted = true;
              throw error;
            },
          );
          verification.catch(() => undefined);

          // REAL LOCK ASSERTION: A reached its owner-row UPDATE and is blocked.
          await waitUntilBlocked(pidA);
          expect(verifyStarted).toBe(false);

          let takeoverCommitted = false;
          const takeover = replaceSession(
            dbB,
            fixture.runtimeId,
            `conn-new-${fixture.runtimeId}`,
          ).then(() => {
            takeoverCommitted = true;
          });
          takeover.catch(() => undefined);

          // REAL LOCK ASSERTION: B's flip is observably pending, positively, while
          // A holds FOR SHARE on the authority row.
          await waitUntilBlocked(pidB);
          expect(takeoverCommitted).toBe(false);

          await pin.query("COMMIT");
          const result = await verification;
          await takeover;

          // Admissible outcome #1 — A committed before B's flip.
          outcomes.push("A committed before B's flip");
          expect(result).toBe("stale");

          const [row] = await read
            .select({ errorType: agents.errorType, generation: agents.executionGeneration })
            .from(agents)
            .where(eq(agents.id, fixture.agentId));
          expect(row?.errorType).toBe("execution_repo_invalidated");
          expect(row?.generation).toBe(1);
          const stateEvents = await read
            .select({ id: events.id })
            .from(events)
            .where(
              and(eq(events.taskId, fixture.taskId), eq(events.eventType, "AgentStateChanged")),
            );
          expect(stateEvents).toHaveLength(1);
        } finally {
          pin.release();
        }
      });
      expect(outcomes).toEqual(["A committed before B's flip"]);
    });

    it("mutates no B-era state when the takeover commits before the invalidation starts", async () => {
      const outcomes: string[] = [];
      await withRealSchema(async ({ fixture, dbA, dbB, read }) => {
        await replaceSession(dbB, fixture.runtimeId, `conn-new-${fixture.runtimeId}`);

        // The verifier does not swallow SessionSupersededError — it propagates so
        // callers stop rather than compensate against the replacement's row.
        await expect(
          verifySpawnExecutionGeneration(dbA, {
            agentId: fixture.agentId,
            runtimeId: fixture.runtimeId,
            generation: 0,
            snapshot: gitSnapshot(fixture.projectId),
            worktreePath: "/w",
            authority: sessionAuthority(fixture.runtimeId, fixture.connectionId, 0),
          }),
        ).rejects.toThrow(/superseded|does not match expected session/i);

        // Admissible outcome #2 — A did not mutate B-era state.
        outcomes.push("A did not mutate B-era state");
        const [row] = await read
          .select({
            errorType: agents.errorType,
            generation: agents.executionGeneration,
            state: agents.state,
          })
          .from(agents)
          .where(eq(agents.id, fixture.agentId));
        expect(row?.errorType).toBeNull();
        expect(row?.generation).toBe(0);
        expect(row?.state).toBe("working");
        const stateEvents = await read
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, fixture.taskId), eq(events.eventType, "AgentStateChanged")));
        expect(stateEvents).toHaveLength(0);

        const [runtimeRow] = await read
          .select({ activeConnectionId: runtimes.activeConnectionId })
          .from(runtimes)
          .where(eq(runtimes.id, fixture.runtimeId));
        expect(runtimeRow?.activeConnectionId).toBe(`conn-new-${fixture.runtimeId}`);
      });
      expect(outcomes).toEqual(["A did not mutate B-era state"]);
    });

    it("invalidates normally when the session keeps authority throughout", async () => {
      await withRealSchema(async ({ fixture, dbA, read }) => {
        const result = await verifySpawnExecutionGeneration(dbA, {
          agentId: fixture.agentId,
          runtimeId: fixture.runtimeId,
          generation: 0,
          snapshot: gitSnapshot(fixture.projectId),
          worktreePath: "/w",
          authority: sessionAuthority(fixture.runtimeId, fixture.connectionId, 0),
        });

        expect(result).toBe("stale");
        const [row] = await read
          .select({ errorType: agents.errorType, generation: agents.executionGeneration })
          .from(agents)
          .where(eq(agents.id, fixture.agentId));
        expect(row?.errorType).toBe("execution_repo_invalidated");
        expect(row?.generation).toBe(1);
        const stateEvents = await read
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, fixture.taskId), eq(events.eventType, "AgentStateChanged")));
        expect(stateEvents).toHaveLength(1);
      });
    });
  },
);

describe.skipIf(!postgresUrl)("isolated state-stream cursor lock", () => {
  it("flushes while a runtime FOR SHARE reader holds the owner row", async () => {
    await withSessions("cursor_share", async ({ first, second, secondDb }) => {
      await first.query(
        "INSERT INTO runtime_state_stream_cursors VALUES ('runtime-1', 'epoch-1', 0)",
      );
      const holder = await first.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM runtimes WHERE id='runtime-1' FOR SHARE");
        // A timeout turns a runtime-row lock dependency into a deterministic failure.
        await second.query("SET statement_timeout='2s'");
        await advanceRuntimeSignalPrefix(
          secondDb,
          sessionAuthority("runtime-1", "connection-old", 0),
          "epoch-1",
          7,
        );
        const result = await second.query<{ sequence: string }>(
          "SELECT sequence FROM runtime_state_stream_cursors",
        );
        expect(Number(result.rows[0]?.sequence)).toBe(7);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    });
  });

  it("creates a missing cursor only through an accepted snapshot and refuses stale takeover flushes", async () => {
    await withSessions("cursor_takeover", async ({ first, second, firstDb, secondDb }) => {
      const authority = sessionAuthority("runtime-1", "connection-old", 0);
      await firstDb.transaction(async (tx) => {
        expect(await authority.assertHeld(tx)).toEqual({
          epoch: null,
          sequence: 0,
          snapshotSequence: 0,
        });
        expect(
          await installActiveAgentsSnapshot(tx, authority, {
            type: "ActiveAgents",
            snapshotDigest: "0".repeat(64),
            connectionId: "connection-old",
            agents: [],
            streamEpoch: "epoch-1",
            stateSequenceHighWater: 3,
          }),
        ).toBe(true);
      });
      const holder = await first.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT runtime_id FROM runtime_authority_gates FOR UPDATE");
        const pid = await backendPid(second);
        const flush = advanceRuntimeSignalPrefix(secondDb, authority, "epoch-1", 8);
        await waitUntilBlocked(pid);
        await holder.query(
          "UPDATE runtimes SET active_connection_id='new', active_connection_seq=1",
        );
        await holder.query("COMMIT");
        await flush;
        const result = await second.query<{ sequence: string }>(
          "SELECT sequence FROM runtime_state_stream_cursors",
        );
        expect(Number(result.rows[0]?.sequence)).toBe(3);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    });
  });
});
